import "server-only";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { adminEnvIds, USER_ID_RE } from "@/src/files/config";
import { clerkStatus } from "@/src/files/errors";
import { mayLookUpAccount } from "@/src/mcp/clerk-budget";
import { TtlCache } from "@/src/sources/shared/cache";
import { metadataPatch, roleFrom, toAdminUser, type AdminChange, type AdminUser } from "./model";

/**
 * Server side of the admin page: who is an admin, the account list, one change.
 *
 * An admin is an account in ADMIN_USER_IDS / FILES_OPERATOR_IDS (the server's
 * env file: the first admin and the way back), or one whose `publicMetadata.role` is
 * "admin" and that is not banned. Every page load and every action asks
 * again (Clerk's answer is kept 15 s, a "no" a minute — clerkSaysAdmin);
 * a Server Function is a public endpoint.
 */

/** Accounts listed on the page (Clerk answers up to 500 per request). */
const MAX_USERS = 2000;

export function isEnvAdmin(userId: string | null | undefined): boolean {
  return typeof userId === "string" && USER_ID_RE.test(userId) && adminEnvIds().includes(userId);
}

export async function currentUserId(): Promise<string | null> {
  try {
    return (await auth()).userId;
  } catch {
    return null;
  }
}

/**
 * Clerk's answer on whether an account is an admin, for a while: every look
 * is a call to Clerk's Backend API (1 000 per 10 s for the whole instance,
 * sign-ins included), and any free account could loop the admin pages or
 * their Server Functions (the 12/2026 security review). A "no" is kept a
 * minute, a "yes" 15 s; a role change made here forgets both at once. A look
 * Clerk is not asked for (over the account's budget) is a "no" this time.
 * An account Clerk confirmed as an admin in the last day looks on its own
 * budget only (mayLookUpAccount).
 */
let admins = new TtlCache<true>(15_000, 100);
let notAdmins = new TtlCache<true>(60_000, 10_000);
let provenAdmins = new TtlCache<true>(24 * 60 * 60 * 1000, 100);
const looking = new Map<string, Promise<boolean>>();

async function clerkSaysAdmin(userId: string): Promise<boolean> {
  if (admins.get(userId)) return true;
  if (notAdmins.get(userId)) return false;
  const running = looking.get(userId);
  if (running) return running;
  if (!mayLookUpAccount(userId, Date.now(), { provenAdmin: provenAdmins.get(userId) === true })) return false;
  const look: Promise<boolean> = askClerkIfAdmin(userId, () => looking.get(userId) === look);
  looking.set(userId, look);
  return look;
}

/** One look at Clerk; `current()` turns false once a change to the account (forgetAdminAnswer) came in meanwhile, and the answer is then not kept. */
async function askClerkIfAdmin(userId: string, current: () => boolean): Promise<boolean> {
  try {
    const client = await clerkClient();
    const user = await client.users.getUser(userId);
    const admin = roleFrom(user.publicMetadata) === "admin" && !user.banned && !user.locked;
    if (current()) {
      (admin ? admins : notAdmins).set(userId, true);
      if (admin) provenAdmins.set(userId, true);
      else provenAdmins.delete(userId);
    }
    return admin;
  } catch {
    return false;
  } finally {
    if (current()) looking.delete(userId);
  }
}

/** Forget what Clerk said about the account (its role or block just changed here): the next look asks again. */
export function forgetAdminAnswer(userId: string): void {
  admins.delete(userId);
  notAdmins.delete(userId);
  provenAdmins.delete(userId);
  looking.delete(userId);
}

/** Tests: forget every answer. */
export function resetAdminLookups(): void {
  admins = new TtlCache<true>(15_000, 100);
  notAdmins = new TtlCache<true>(60_000, 10_000);
  provenAdmins = new TtlCache<true>(24 * 60 * 60 * 1000, 100);
  looking.clear();
}

/** The signed-in admin's user id, or null for everyone else (and for a Clerk failure). */
export async function requireAdmin(): Promise<string | null> {
  const userId = await currentUserId();
  if (!userId || !USER_ID_RE.test(userId)) return null;
  if (isEnvAdmin(userId)) return userId;
  return (await clerkSaysAdmin(userId)) ? userId : null;
}

export async function listAdminUsers(): Promise<AdminUser[]> {
  const client = await clerkClient();
  const users: AdminUser[] = [];
  for (let offset = 0; offset < MAX_USERS; offset += 500) {
    const { data, totalCount } = await client.users.getUserList({ limit: 500, offset, orderBy: "-created_at" });
    for (const u of data) users.push(toAdminUser(u, isEnvAdmin(u.id)));
    if (offset + data.length >= totalCount || data.length === 0) break;
  }
  return users;
}

export type ChangeResult = { ok: true; user: AdminUser } | { ok: false; error: string };

/** Apply one change to one account as `actor` (already verified as admin). */
export async function applyChange(actor: string, targetId: string, change: AdminChange): Promise<ChangeResult> {
  if (!USER_ID_RE.test(targetId)) return { ok: false, error: "Neplatný účet." };
  if (change.kind === "role" && !change.admin && targetId === actor) {
    return { ok: false, error: "Vlastní roli správce si tady odebrat nejde. Udělá to jiný správce." };
  }
  if (change.kind === "role" && !change.admin && isEnvAdmin(targetId)) {
    return { ok: false, error: "Tento účet je správce z nastavení serveru, roli tady odebrat nejde." };
  }
  try {
    const client = await clerkClient();
    const target = await client.users.getUser(targetId);
    const updated = await client.users.updateUserMetadata(targetId, { publicMetadata: metadataPatch(target.publicMetadata, change) });
    // A demoted admin must not keep the pages (and re-promote themself) on a cached "yes", nor a promoted one wait out a "no".
    forgetAdminAnswer(targetId);
    // Who changed what, never anything from the account's data.
    console.info("admin change", JSON.stringify({ actor, target: targetId, change }));
    return { ok: true, user: toAdminUser(updated, isEnvAdmin(targetId)) };
  } catch (error) {
    if (clerkStatus(error) === 404) return { ok: false, error: "Účet už neexistuje." };
    console.warn("admin change failed", clerkStatus(error));
    return { ok: false, error: "Změnu se nepodařilo uložit, Clerk neodpověděl. Zkus to za chvíli." };
  }
}
