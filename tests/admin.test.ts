import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The admin page's rules: the model (roles, switches, dates), who is an
 * admin, which changes are refused, and the UKAŽ gate. Clerk is mocked.
 */

const clerk = vi.hoisted(() => ({
  userId: null as string | null,
  getUser: vi.fn(),
  updateUserMetadata: vi.fn(),
  getUserList: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: clerk.userId }),
  clerkClient: async () => ({ users: { getUser: clerk.getUser, updateUserMetadata: clerk.updateUserMetadata, getUserList: clerk.getUserList } }),
}));

import { dayBefore, formatDay, metadataPatch, roleFrom, toAdminUser } from "@/src/admin/model";
import { applyChange, isEnvAdmin, listAdminUsers, requireAdmin, resetAdminLookups } from "@/src/admin/server";
import { LOOKUP_BURST, resetClerkBudget } from "@/src/mcp/clerk-budget";
import { __setAccessLoaderForTests, buildAccess, emptyAccess, ukazOn } from "@/src/files/access";
import { doctrineRefusal } from "@/src/mcp/doctrine-gate";
import { changeUserAction } from "@/app/sprava/actions";

const ME = "user_admin1";
const OTHER = "user_other2";
const ctxOf = (userId: string) => ({ http: { authInfo: { clientId: "client", scopes: [], extra: { userId } } } });

beforeEach(() => {
  resetAdminLookups();
  resetClerkBudget();
  clerk.userId = null;
  clerk.getUser.mockReset();
  clerk.updateUserMetadata.mockReset();
  clerk.getUserList.mockReset();
  delete process.env.ADMIN_USER_IDS;
  delete process.env.FILES_OPERATOR_IDS;
});
afterEach(() => __setAccessLoaderForTests(null));

describe("model", () => {
  it("reads the role strictly", () => {
    expect(roleFrom({ role: "admin" })).toBe("admin");
    for (const v of [{ role: "Admin" }, { role: true }, { role: ["admin"] }, {}, null, undefined, "admin"]) expect(roleFrom(v)).toBe("user");
  });

  it("builds the account view: switches as the access code reads them", () => {
    const u = toAdminUser(
      {
        id: OTHER,
        firstName: "Petra",
        lastName: "Horáková",
        primaryEmailAddressId: "e2",
        emailAddresses: [
          { id: "e1", emailAddress: "old@x.cz" },
          { id: "e2", emailAddress: "petra@x.cz" },
        ],
        publicMetadata: { pro: true, features: { zotero: false, ukaz: true } },
        createdAt: 1,
      },
      false,
    );
    expect(u).toMatchObject({ name: "Petra Horáková", email: "petra@x.cz", role: "user", pro: true, banned: false });
    expect(u.features).toEqual({ files: true, zotero: false, ukaz: true });
    // Not Pro "true" strictly; UKAŽ only on a strict true.
    expect(toAdminUser({ id: OTHER, publicMetadata: { pro: "true", features: { ukaz: "yes" } } }, false)).toMatchObject({ pro: false, features: { ukaz: false } });
    expect(toAdminUser({ id: OTHER, locked: true }, false).banned).toBe(true);
    expect(toAdminUser({ id: OTHER }, true)).toMatchObject({ role: "admin", envAdmin: true });
    expect(toAdminUser({ id: OTHER }, false).name).toBe(OTHER);
  });

  it("turns a change into metadata and keeps the other feature switches", () => {
    expect(metadataPatch({}, { kind: "role", admin: true })).toEqual({ role: "admin" });
    expect(metadataPatch({}, { kind: "role", admin: false })).toEqual({ role: "user" });
    expect(metadataPatch({}, { kind: "pro", on: true })).toEqual({ pro: true });
    expect(metadataPatch({ features: { files: false } }, { kind: "feature", feature: "ukaz", on: true })).toEqual({ features: { files: false, ukaz: true } });
    expect(metadataPatch({ features: "junk" }, { kind: "feature", feature: "zotero", on: false })).toEqual({ features: { zotero: false } });
  });

  it("writes dates as 12. března 2026", () => {
    expect(formatDay("2026-03-12")).toBe("12. března 2026");
    expect(formatDay(Date.UTC(2026, 10, 11, 12))).toBe("11. listopadu 2026");
    expect(formatDay(null)).toBe("nikdy");
    expect(formatDay("garbage")).toBe("nikdy");
    expect(dayBefore("2026-03-01", 1)).toBe("2026-02-28");
  });
});

describe("who is an admin", () => {
  it("takes the ids in ADMIN_USER_IDS and FILES_OPERATOR_IDS", () => {
    process.env.ADMIN_USER_IDS = ` ${ME}, nonsense `;
    process.env.FILES_OPERATOR_IDS = OTHER;
    expect(isEnvAdmin(ME)).toBe(true);
    expect(isEnvAdmin(OTHER)).toBe(true);
    expect(isEnvAdmin("user_nobody")).toBe(false);
    expect(isEnvAdmin(null)).toBe(false);
  });

  it("admits an env id without a Clerk call, a Clerk admin by role, nobody else", async () => {
    process.env.ADMIN_USER_IDS = ME;
    clerk.userId = ME;
    expect(await requireAdmin()).toBe(ME);
    expect(clerk.getUser).not.toHaveBeenCalled();

    clerk.userId = OTHER;
    clerk.getUser.mockResolvedValue({ id: OTHER, publicMetadata: { role: "admin" } });
    expect(await requireAdmin()).toBe(OTHER);
    resetAdminLookups();
    clerk.getUser.mockResolvedValue({ id: OTHER, publicMetadata: { role: "admin" }, banned: true });
    expect(await requireAdmin()).toBeNull();
    resetAdminLookups();
    clerk.getUser.mockResolvedValue({ id: OTHER, publicMetadata: { pro: true } });
    expect(await requireAdmin()).toBeNull();
    resetAdminLookups();
    clerk.getUser.mockRejectedValue(new Error("down"));
    expect(await requireAdmin()).toBeNull();
    clerk.userId = null;
    expect(await requireAdmin()).toBeNull();
  });

  it("asks Clerk about an account once a minute for a no, every 15 s for a yes, and within the account's budget", async () => {
    vi.useFakeTimers();
    try {
      clerk.userId = OTHER;
      clerk.getUser.mockResolvedValue({ id: OTHER, publicMetadata: { pro: true } });
      // A free account looping the admin pages: one call to Clerk, then answers from memory.
      const answers = await Promise.all(Array.from({ length: 50 }, () => requireAdmin()));
      expect(answers.every((a) => a === null)).toBe(true);
      expect(clerk.getUser).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60_001);
      await requireAdmin();
      expect(clerk.getUser).toHaveBeenCalledTimes(2);

      clerk.userId = ME;
      clerk.getUser.mockResolvedValue({ id: ME, publicMetadata: { role: "admin" } });
      expect(await requireAdmin()).toBe(ME);
      expect(await requireAdmin()).toBe(ME);
      expect(clerk.getUser).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(15_001);
      expect(await requireAdmin()).toBe(ME);
      expect(clerk.getUser).toHaveBeenCalledTimes(4);

      // Over the account's budget Clerk is not asked, and the answer is no.
      resetAdminLookups();
      resetClerkBudget();
      clerk.userId = "user_looper3";
      clerk.getUser.mockRejectedValue(new Error("down"));
      for (let i = 0; i < LOOKUP_BURST + 5; i++) await requireAdmin();
      expect(clerk.getUser).toHaveBeenCalledTimes(4 + LOOKUP_BURST);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists every page of accounts", async () => {
    clerk.getUserList
      .mockResolvedValueOnce({ data: Array.from({ length: 500 }, (_, i) => ({ id: `user_a${i}` })), totalCount: 501 })
      .mockResolvedValueOnce({ data: [{ id: "user_last" }], totalCount: 501 });
    const users = await listAdminUsers();
    expect(users).toHaveLength(501);
    expect(clerk.getUserList).toHaveBeenCalledTimes(2);
  });
});

describe("changes", () => {
  it("refuses to take your own admin role, or an env admin's, and a malformed id", async () => {
    process.env.ADMIN_USER_IDS = OTHER;
    expect((await applyChange(ME, ME, { kind: "role", admin: false })).ok).toBe(false);
    expect((await applyChange(ME, OTHER, { kind: "role", admin: false })).ok).toBe(false);
    expect((await applyChange(ME, "nope", { kind: "pro", on: true })).ok).toBe(false);
    expect(clerk.updateUserMetadata).not.toHaveBeenCalled();
  });

  it("sends the merged metadata to Clerk and returns the account as Clerk answered", async () => {
    clerk.getUser.mockResolvedValue({ id: OTHER, publicMetadata: { pro: true, features: { files: false } } });
    clerk.updateUserMetadata.mockResolvedValue({ id: OTHER, publicMetadata: { pro: true, features: { files: false, ukaz: true } } });
    const result = await applyChange(ME, OTHER, { kind: "feature", feature: "ukaz", on: true });
    expect(clerk.updateUserMetadata).toHaveBeenCalledWith(OTHER, { publicMetadata: { features: { files: false, ukaz: true } } });
    expect(result.ok && result.user.features).toEqual({ files: false, zotero: true, ukaz: true });
  });

  it("forgets the cached answer on a role change: a demoted admin cannot promote themself back", async () => {
    const roles: Record<string, string> = { [ME]: "admin", [OTHER]: "admin" };
    clerk.getUser.mockImplementation(async (id: string) => ({ id, publicMetadata: { role: roles[id] } }));
    clerk.updateUserMetadata.mockImplementation(async (id: string, { publicMetadata }: { publicMetadata: { role?: string } }) => {
      roles[id] = publicMetadata.role ?? roles[id];
      return { id, publicMetadata: { role: roles[id] } };
    });
    clerk.userId = OTHER;
    expect(await requireAdmin()).toBe(OTHER);
    clerk.userId = ME;
    expect((await changeUserAction(OTHER, { kind: "role", admin: false })).ok).toBe(true);
    clerk.userId = OTHER;
    expect(await requireAdmin()).toBeNull();
    expect((await changeUserAction(OTHER, { kind: "role", admin: true })).ok).toBe(false);
    expect(roles[OTHER]).toBe("user");
    // And a promoted account does not wait out its cached "no".
    clerk.userId = ME;
    expect((await changeUserAction(OTHER, { kind: "role", admin: true })).ok).toBe(true);
    clerk.userId = OTHER;
    expect(await requireAdmin()).toBe(OTHER);
  });

  it("answers a Clerk failure with a message, not a throw", async () => {
    clerk.getUser.mockRejectedValue(new Error("down"));
    const result = await applyChange(ME, OTHER, { kind: "pro", on: true });
    expect(result.ok).toBe(false);
  });

  it("the Server Function refuses non-admins and malformed changes before any Clerk write", async () => {
    clerk.userId = OTHER;
    clerk.getUser.mockResolvedValue({ id: OTHER, publicMetadata: {} });
    expect((await changeUserAction(OTHER, { kind: "pro", on: true })).ok).toBe(false);

    process.env.ADMIN_USER_IDS = ME;
    clerk.userId = ME;
    for (const bad of [null, { kind: "pro", on: "yes" }, { kind: "feature", feature: "__proto__", on: true }, { kind: "x" }]) {
      expect((await changeUserAction(OTHER, bad as never)).ok).toBe(false);
    }
    expect(clerk.updateUserMetadata).not.toHaveBeenCalled();
  });
});

describe("UKAŽ switch and gate", () => {
  it("is off until strictly true, only under Pro, and off for banned accounts", () => {
    expect(ukazOn({ features: { ukaz: true } })).toBe(true);
    for (const v of [{}, null, { features: { ukaz: "true" } }, { features: { ukaz: 1 } }, { features: [] }]) expect(ukazOn(v)).toBe(false);
    expect(buildAccess({ id: OTHER, publicMetadata: { pro: true } }).ukaz).toBe(false);
    expect(buildAccess({ id: OTHER, publicMetadata: { features: { ukaz: true } } }).ukaz).toBe(false); // no Pro
    expect(buildAccess({ id: OTHER, publicMetadata: { pro: true, features: { ukaz: true } } }).ukaz).toBe(true);
    expect(buildAccess({ id: OTHER, banned: true, publicMetadata: { pro: true, features: { ukaz: true } } }).ukaz).toBe(false);
    expect(emptyAccess(OTHER).ukaz).toBe(false);
  });

  it("lets the shared code and a call without identity through, holds back an unconfirmed account", async () => {
    expect(await doctrineRefusal({ http: { authInfo: { clientId: "shared-token", scopes: [], extra: {} } } })).toBeNull();
    expect(await doctrineRefusal(undefined)).toBeNull();

    __setAccessLoaderForTests(async (id) => buildAccess({ id, publicMetadata: {} }));
    const refused = await doctrineRefusal(ctxOf(OTHER));
    expect(refused?.isError).toBe(true);
    expect(refused?.structuredContent.error.kind).toBe("NOT_ENTITLED");

    __setAccessLoaderForTests(async (id) => buildAccess({ id, publicMetadata: { pro: true, features: { ukaz: true } } }));
    expect(await doctrineRefusal(ctxOf("user_confirmed3"))).toBeNull();
  });

  it("fails closed, with its own text, when Clerk cannot be asked", async () => {
    __setAccessLoaderForTests(async () => {
      throw new Error("clerk down");
    });
    const refused = await doctrineRefusal(ctxOf("user_unlucky4"));
    expect(refused?.isError).toBe(true);
    expect(refused?.structuredContent.error.kind).toBe("UPSTREAM_UNREACHABLE");
  });
});

describe("per-account storage quota (publicMetadata.filesQuota.mb)", () => {
  it("an account without its own quota shows null; a valid one is read as the access code reads it", async () => {
    const { toAdminUser } = await import("@/src/admin/model");
    const { quotaFrom } = await import("@/src/files/access");
    expect(toAdminUser({ id: "user_a" }, false).quotaMb).toBeNull();
    expect(toAdminUser({ id: "user_a", publicMetadata: { filesQuota: { mb: 250 } } }, false).quotaMb).toBe(250);
    for (const bad of [{ mb: "250" }, { mb: 0 }, { mb: -5 }, { mb: Infinity }, { pages: 25000 }, null, 7]) {
      expect(toAdminUser({ id: "user_a", publicMetadata: { filesQuota: bad } }, false).quotaMb).toBeNull();
      expect(quotaFrom({ filesQuota: bad }, 10_000)).toBe(10_000);
    }
    expect(quotaFrom({ filesQuota: { mb: 250 } }, 10_000)).toBe(250 * 1024 * 1024);
  });

  it("the patch sets the quota in MB (dropping the former page quota), and null removes it", async () => {
    const { metadataPatch } = await import("@/src/admin/model");
    expect(metadataPatch({ pro: true, filesQuota: { pages: 5 } }, { kind: "quota", mb: 400 })).toEqual({ filesQuota: { mb: 400, pages: null } });
    expect(metadataPatch({ filesQuota: { mb: 5 } }, { kind: "quota", mb: null })).toEqual({ filesQuota: null });
  });

  it("only whole numbers of MB from 1 to 100 000 are valid", async () => {
    const { validQuotaMb, MAX_QUOTA_MB } = await import("@/src/admin/model");
    expect(MAX_QUOTA_MB).toBe(100_000);
    for (const ok of [1, 100, MAX_QUOTA_MB]) expect(validQuotaMb(ok)).toBe(true);
    for (const bad of [0, -1, 1.5, MAX_QUOTA_MB + 1, NaN, "100", null, undefined]) expect(validQuotaMb(bad)).toBe(false);
  });
});

describe("guard caps the own server can raise", () => {
  it("FILES_DB_CAP_MB and FILES_COMPUTE_HOURS_PER_MONTH override the defaults; nonsense falls back", async () => {
    const { LIMITS } = await import("@/src/files/config");
    expect(LIMITS.dbBytesCap).toBe(400 * 1024 * 1024);
    expect(LIMITS.computeHoursPerMonth).toBe(100);
    vi.stubEnv("FILES_DB_CAP_MB", "10240");
    vi.stubEnv("FILES_COMPUTE_HOURS_PER_MONTH", "100000");
    try {
      expect(LIMITS.dbBytesCap).toBe(10240 * 1024 * 1024);
      expect(LIMITS.computeHoursPerMonth).toBe(100000);
      vi.stubEnv("FILES_DB_CAP_MB", "abc");
      expect(LIMITS.dbBytesCap).toBe(400 * 1024 * 1024);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
