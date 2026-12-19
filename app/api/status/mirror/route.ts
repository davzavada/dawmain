import { GUIDANCE_FIELDS, type GuidanceCounts, type GuidanceSourceId, type MirrorCounts, type MirrorSourceId } from "@/src/mcp/databases";
import { mirrorApiStatus, mirrorConfigured, mirrorGuidanceSources } from "@/src/sources/mirror";

/**
 * GET /api/status/mirror → MirrorCounts: how many decisions the mirror holds
 * per court, acts of e-Sbírka, tisky of the Chamber and materials of ODok
 * and, under `guidance`, how many documents of each authority, for the
 * "Interní databáze" panels on the home page.
 * `{}` where the deployment has no mirror or it does not answer; the two
 * counts are asked apart, so one failing leaves the other.
 *
 * Static like /api/status: regenerated in the background at most once an
 * hour, so the cached answer serves every visitor and no check runs for them; also
 * outside proxy.ts's matcher (public, the same for everyone).
 */
export const revalidate = 3600;

const COURTS: readonly MirrorSourceId[] = ["ns", "nss", "us", "justice"];
const AUTHORITIES: readonly GuidanceSourceId[] = GUIDANCE_FIELDS.flatMap((f) => f.authorities.map((a) => a.source));

export async function GET(): Promise<Response> {
  const counts: MirrorCounts = {};
  if (mirrorConfigured()) {
    try {
      const status = await mirrorApiStatus();
      for (const s of status?.sources ?? []) {
        if ((COURTS as readonly string[]).includes(s.source) && typeof s.decisions === "number") counts[s.source as MirrorSourceId] = s.decisions;
      }
      const held = (part: unknown, field: string): number | undefined => {
        const value = part && typeof part === "object" ? (part as Record<string, unknown>)[field] : undefined;
        return typeof value === "number" ? value : undefined;
      };
      const esbirka = held(status?.esbirka, "acts");
      const psp = held(status?.psp, "tisky");
      const odok = held(status?.odok, "materials");
      if (esbirka !== undefined) counts.esbirka = esbirka;
      if (psp !== undefined) counts.psp = psp;
      if (odok !== undefined) counts.odok = odok;
    } catch {
      // No counts this hour: the panel shows the status lights instead.
    }
    try {
      const guidance: GuidanceCounts = {};
      for (const s of await mirrorGuidanceSources()) {
        if ((AUTHORITIES as readonly string[]).includes(s.source) && typeof s.docs === "number") guidance[s.source as GuidanceSourceId] = s.docs;
      }
      if (Object.keys(guidance).length > 0) counts.guidance = guidance;
    } catch {
      // No counts this hour: the authorities are listed without them.
    }
  }
  return Response.json(counts);
}
