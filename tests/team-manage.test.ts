import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Spravovat tým" asks Clerk once per action: a manager adding members one
 * after another is not refused after four, and a saved change is not
 * reported as failed because the panel's reload drew a second time (the
 * 12/2026 security review).
 */

const clerk = vi.hoisted(() => ({
  userId: null as string | null,
  members: [] as Array<{ userId: string; role: string }>,
  memberships: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: clerk.userId }),
  clerkClient: async () => ({
    users: {
      getUser: async (id: string) => ({ id, publicMetadata: {} }),
      getUserList: async ({ emailAddress }: { emailAddress: string[] }) => ({
        data: [{ id: `user_${emailAddress[0].split("@")[0]}`, emailAddresses: [{ emailAddress: emailAddress[0] }] }],
      }),
    },
    organizations: { getOrganizationMembershipList: clerk.memberships },
  }),
}));
vi.mock("@/src/admin/teams", () => ({
  applyTeamChange: async (_actor: string, _team: string, change: { kind: string; userId: string; role: string }) => {
    clerk.members.push({ userId: change.userId, role: change.role });
    return { ok: true };
  },
}));

const { manageTeam, teamPanel } = await import("@/src/admin/team-manage");
const { resetAdminLookups } = await import("@/src/admin/server");
const { LOOKUP_BURST, resetClerkBudget } = await import("@/src/mcp/clerk-budget");

const TEAM = "org_team1";
const MANAGER = "user_manager1";

beforeEach(() => {
  resetAdminLookups();
  resetClerkBudget();
  delete process.env.ADMIN_USER_IDS;
  clerk.userId = MANAGER;
  clerk.members = [{ userId: MANAGER, role: "org:admin" }];
  clerk.memberships.mockReset();
  clerk.memberships.mockImplementation(async () => ({
    data: clerk.members.map((m) => ({ role: m.role, publicUserData: { userId: m.userId, identifier: `${m.userId}@x.cz` } })),
  }));
});

describe("team manager's budget", () => {
  it("lets a manager make as many quick changes as the account's budget, each reported with the new members", async () => {
    expect(await teamPanel(TEAM)).toMatchObject({ canManage: true });
    for (let i = 0; i < LOOKUP_BURST - 1; i++) {
      const result = await manageTeam(TEAM, { kind: "addByEmail", email: `clen${i}@x.cz`, role: "org:member" });
      expect(result.ok, `change ${i}`).toBe(true);
      expect(result.ok && result.panel.members).toHaveLength(i + 2);
    }
    // Over the budget the answer says to wait, not that the manager has no rights.
    const refused = await manageTeam(TEAM, { kind: "addByEmail", email: "navic@x.cz", role: "org:member" });
    expect(refused).toEqual({ ok: false, error: expect.stringContaining("Zkuste to za pár sekund") });
  });

  it("does not draw for a site admin", async () => {
    process.env.ADMIN_USER_IDS = "user_owner1";
    clerk.userId = "user_owner1";
    for (let i = 0; i < LOOKUP_BURST + 5; i++) expect(await teamPanel(TEAM), `panel ${i}`).toMatchObject({ canManage: true, canRename: true });
  });
});
