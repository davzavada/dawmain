import type { MirrorSource } from "./types";

/**
 * The court's own record of a decision, in the shape of decision.source_meta.
 * justice.cz gives it inside the finaldoc kept in decision_raw (the judge, the
 * result of the case), and the mirror stores source_meta for few of its
 * decisions — so for justice the kept document is read. Pure.
 */
export function courtRecord(source: MirrorSource, sourceMeta: Record<string, unknown> | null, raw: Uint8Array | null): Record<string, unknown> | null {
  if (source !== "justice" || !raw?.length) return sourceMeta;
  try {
    const doc = JSON.parse(Buffer.from(raw).toString("utf8")) as { metadata?: unknown };
    return doc.metadata && typeof doc.metadata === "object" ? { ...sourceMeta, document: doc.metadata } : sourceMeta;
  } catch {
    return sourceMeta;
  }
}
