import type { Db } from "../db/client";
import { ODOK_FIRST_YEAR, newest, odokYearUrl, readYear, type MaterialRow } from "./opendata";
import { finishOdokRun, materialCount, startOdokRun, upsertMaterials } from "./store";

/**
 * `mirror odok sync` (./cli.ts): ODok's catalogue of government materials
 * into the mirror, from the yearly open-data files (./opendata.ts).
 *
 * A material changed is written to the file of the year of the change, so
 * after the first load (every year, 2007 on) a run reads this year's file
 * and the last one's (a change on 31 December is seen in January) — two
 * requests a night. A record older than the stored one is not written.
 */

export interface OdokSyncOptions {
  /** Read every year from 2007, not only this and the last one. */
  all?: boolean;
  /** GET of a yearly file → its JSON (default: fetch). */
  fetchYear?: (year: number) => Promise<unknown>;
  /** The current year (tests). */
  now?: Date;
  log?: (line: string) => void;
}

const BATCH = 1_000;

async function fetchYear(year: number): Promise<unknown> {
  const response = await fetch(odokYearUrl(year), { headers: { "user-agent": "dawmain-mirror", accept: "application/json" }, signal: AbortSignal.timeout(300_000) });
  // A year the catalogue has no file for yet (1 January): nothing to read.
  if (response.status === 404) return { requests: [] };
  if (!response.ok) throw new Error(`ODok open data answered HTTP ${response.status} for ${odokYearUrl(year)}`);
  const body = await response.text();
  // Its planned maintenance answers every address with HTTP 200 and an HTML page (24.–28. 12. 2026).
  if (body.trimStart().startsWith("<")) {
    const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1]?.trim();
    throw new Error(`ODok open data answered with a web page instead of JSON${title ? ` („${title}“)` : ""} for ${odokYearUrl(year)}`);
  }
  return JSON.parse(body);
}

export async function syncOdok(db: Db, options: OdokSyncOptions = {}): Promise<{ materials: number; changed: number }> {
  const log = options.log ?? (() => {});
  const thisYear = (options.now ?? new Date()).getUTCFullYear();
  const all = options.all || (await materialCount(db)) === 0;
  const years: number[] = [];
  for (let y = all ? ODOK_FIRST_YEAR : thisYear - 1; y <= thisYear; y++) years.push(y);
  const label = years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : String(years[0]);
  const run = await startOdokRun(db, label);
  const counts = { materials: 0, changed: 0 };
  try {
    const rows: MaterialRow[] = [];
    for (const year of years) {
      const read = readYear(await (options.fetchYear ?? fetchYear)(year));
      log(`odok: ${year}: ${read.length} materiálů`);
      rows.push(...read);
    }
    const materials = newest(rows);
    counts.materials = materials.length;
    for (let i = 0; i < materials.length; i += BATCH) counts.changed += await upsertMaterials(db, materials.slice(i, i + BATCH));
    await finishOdokRun(db, run, counts, null);
    return counts;
  } catch (error) {
    await finishOdokRun(db, run, counts, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
}
