"use server";

import { requireAdmin } from "@/src/admin/server";
import { loadUsage, type UsageResult } from "@/src/admin/usage";
import { rangeSpec } from "@/src/admin/usage-model";

/**
 * Server Function of the Využití tab: one range of the timeline, for a
 * change of range and the automatic refresh. Re-checks the admin each time
 * (a Server Function is a public endpoint); the range is validated here.
 */
export async function usageAction(range: unknown): Promise<UsageResult> {
  const me = await requireAdmin();
  if (!me) return { ok: false, error: "Nemáš oprávnění správce." };
  return loadUsage(rangeSpec(range).id);
}
