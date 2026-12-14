import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { listAdminUsers, requireAdmin } from "@/src/admin/server";
import { loadUsage } from "@/src/admin/usage";
import { rangeSpec } from "@/src/admin/usage-model";
import { AdminTabs } from "../_tabs";
import { UsageConsole } from "./console";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Využití – Správa – Dawmain", robots: { index: false, follow: false } };

/**
 * The Využití tab: tool calls over time — the last hours in 5- and 15-minute
 * slots, a week by the hour, a month by the day — split by account, with
 * each account's busiest 5 minutes. Counts only, never the content of a
 * call. Admins only — anyone else gets the same 404 as a page that does not
 * exist. ?rozsah=6h|24h|7d|30d picks the range, ?ucet=<user id> one account.
 */
export default async function AdminUsagePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const me = await requireAdmin();
  if (!me) notFound();
  const params = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const spec = rangeSpec(one(params.rozsah));
  const focus = one(params.ucet) ?? null;

  const [usage, names] = await Promise.all([
    loadUsage(spec.id),
    listAdminUsers()
      .then((users) => Object.fromEntries(users.map((u) => [u.id, { name: u.name, email: u.email }])))
      .catch(() => ({}) as Record<string, { name: string; email: string }>),
  ]);

  return (
    <div className="adm">
      <Link href="/" className="back">
        ← Hlavní stránka
      </Link>
      <header className="adm-head">
        <h1>Správa</h1>
        <p className="muted">Volání nástrojů v čase, po účtech. Časy jsou pražské.</p>
      </header>
      <AdminTabs active="usage" />
      <UsageConsole initial={usage} names={names} initialFocus={focus} />
    </div>
  );
}
