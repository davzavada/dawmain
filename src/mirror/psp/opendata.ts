import { createHash } from "node:crypto";

/**
 * The Chamber's open data on its tisky: https://www.psp.cz/eknih/cdrom/opendata/tisky.zip
 * (documented at https://www.psp.cz/sqw/hp.sqw?k=1303), one ZIP of Informix
 * UNL tables — Windows-1250 text, one row a line, fields ended by "|".
 *
 *   tisky        every tisk: id, druh, stav, číslo, název, předloženo …
 *   tisky_za     the following tisky ("11/1" stanovisko vlády, usnesení výborů,
 *                pozměňovací návrhy, zákon ze Senátu …)
 *   hist         every step of every tisk's process; on the step that records
 *                the publication, zaver_sb_cislo is the Sbírka number and
 *                zaver_publik the day it came out (publishedActs below: on
 *                other steps the column holds other things)
 *   tisk_eklep   the government material (eKLEP / ODok pid) a tisk came from
 *   druh_tisku, stavy, typ_stavu, typ_zakon, vysledek   their code lists
 *
 * The tables also list the tisky of the Federal Assembly and the Czech
 * National Council; only the Chamber's periods 1–10 are kept (its organs
 * 165–174 in id_org_obd).
 */

export const PSP_OPENDATA_URL = "https://www.psp.cz/eknih/cdrom/opendata/tisky.zip";

/** id_org_obd of the Chamber's periods: 165 = 1st (1993–1996) … 174 = 10th (2025–). */
export const PERIOD_ORGANS: Readonly<Record<number, number>> = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [165 + i, i + 1]));

// ---------- ZIP: src/sources/shared/zip.ts (the attached Office files are ZIPs too) ----------

export { unzip } from "@/src/sources/shared/zip";

// ---------- UNL ----------

/** The rows of a UNL table: Windows-1250, "|" after every field, "\" escaping "|", "\" and a line break. Pure. */
export function parseUnl(bytes: Uint8Array): string[][] {
  const text = new TextDecoder("windows-1250").decode(bytes);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      field += text[++i];
    } else if (ch === "|") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      if (row.length || field) rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (row.length) rows.push(row);
  return rows;
}

const int = (value: string | undefined): number | null => (value && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : null);
const str = (value: string | undefined): string | null => (value?.trim() ? value.replace(/\s+/g, " ").trim() : null);

/** "03.08.1995" or "1995-08-03 10:00" → "1995-08-03" (and the time when there is one). Pure. */
export function unlDate(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  const cz = /^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}:\d{2}))?/.exec(v);
  if (cz) return `${cz[3]}-${cz[2]}-${cz[1]}${cz[4] ? ` ${cz[4]}` : ""}`;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/.exec(v);
  return iso ? `${iso[1]}${iso[2] ? ` ${iso[2]}` : ""}` : null;
}

/** Lower case, without diacritics, one space between words: what the site's title filter compares. Pure. */
export function foldTitle(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// ---------- the tables, read ----------

export interface TiskRow {
  id: number;
  period: number;
  number: number;
  kind: number;
  kindName: string | null;
  title: string;
  fullTitle: string | null;
  submitted: string | null;
  distributed: string | null;
  stateId: number | null;
  state: string | null;
  done: boolean;
  acts: string[];
  meta: Record<string, unknown>;
  mark: string;
}

export interface PartRow {
  tiskId: number;
  part: number;
  suffix: string;
  kind: number | null;
  kindName: string | null;
  title: string;
  fullTitle: string | null;
  distributed: string | null;
  result: string | null;
}

export interface PspCatalogue {
  tisky: TiskRow[];
  parts: PartRow[];
  /** tisk_eklep: the ODok material (pid) of a tisk — the government's bills, treaties and reports. */
  eklep: Array<{ pid: string; tiskId: number }>;
}

/** The proposer of a bill the way the listing names its kind ("Poslanecký návrh zákona"). Pure. */
function billKind(kind: number, proposer: number | null, fallback: string | null): string | null {
  if (kind === 1) return "Vládní návrh zákona";
  if (kind !== 2) return fallback;
  if (proposer === 2 || proposer === 3) return "Poslanecký návrh zákona";
  if (proposer === 4) return "Senátní návrh zákona";
  if (proposer !== null && proposer >= 6) return "Návrh zákona zastupitelstva kraje";
  return fallback;
}

/** "-1" → "Z", "-2" → "Z1", "-3" → "Z2"; cislo_za_post 1 → "a". Pure. */
function partSuffix(cisloZa: number, post: number | null): { part: number; suffix: string } {
  if (cisloZa < 0) return { part: 0, suffix: cisloZa === -1 ? "Z" : `Z${-cisloZa - 1}` };
  return { part: cisloZa, suffix: post && post > 0 ? String.fromCharCode(96 + post) : "" };
}

/** The Chamber of Deputies has sat since 1993: an earlier year of publication is a slip in the data ("28.08.0202" at 3/1127). */
const FIRST_YEAR = 1993;

/**
 * The Sbírka numbers a tisk was published under ("222/2026"), from its hist rows. Pure.
 *
 * zaver_sb_cislo (h[13]) is a Sbírka number only on the step that records the
 * publication, and that step alone carries zaver_publik (h[11], "Datum vydání
 * Sbírky"). The Chamber's description warns that the zaver_* columns hold
 * "v určitých případech i jiná data", and they do: on "změna lhůty pozmň.
 * návrhu" the column is the new deadline in days — the 7 that made a bill
 * still in the Senate (10/300) read "7/2026 Sb." — and under the 1st period's
 * rules of procedure it is the number of another tisk (společná zpráva,
 * zásady, an interpelace). In the open data of 12/2026 all 3 683 rows with
 * zaver_publik are publication steps (odeslán → KONEC, "Sbirka zakonu",
 * "vydano") and none of the 1 178 other rows with a number is.
 *
 * The year is that of the publication, not of the step (hist:datum, which the
 * description names, is 1900-01-01 through the 1st period, and a treaty comes
 * out years after the vote on it). The row does not say which Sbírka: a
 * treaty's number of 2000–2023 is one of the Sbírka mezinárodních smluv.
 */
export function publishedActs(hist: string[][]): string[] {
  const acts: string[] = [];
  for (const h of hist) {
    const sb = int(h[13]);
    const year = unlDate(h[11])?.slice(0, 4);
    if (!sb || sb < 0 || !year || Number(year) < FIRST_YEAR) continue;
    if (!acts.includes(`${sb}/${year}`)) acts.push(`${sb}/${year}`);
  }
  return acts;
}

/** Every tisk of the Chamber's periods 1–10 with its following tisky, read from tisky.zip's files. Pure. */
export function readCatalogue(files: Map<string, Uint8Array>): PspCatalogue {
  const table = (name: string) => {
    const bytes = files.get(`${name}.unl`);
    if (!bytes) throw new Error(`tisky.zip has no ${name}.unl`);
    return parseUnl(bytes);
  };
  const kinds = new Map(table("druh_tisku").map((r) => [int(r[0]), str(r[2])]));
  const stateTypes = new Map(table("typ_stavu").map((r) => [int(r[0]), str(r[1])]));
  const states = new Map(table("stavy").map((r) => [int(r[0]), { type: int(r[1]), text: str(r[3]) }]));
  const results = new Map(table("vysledek").map((r) => [int(r[0]), str(r[1])]));

  const histByTisk = new Map<number, string[][]>();
  for (const r of table("hist")) {
    const id = int(r[1]);
    if (id === null) continue;
    const list = histByTisk.get(id) ?? [];
    list.push(r);
    histByTisk.set(id, list);
  }
  const partsByTisk = new Map<number, string[][]>();
  for (const r of table("tisky_za")) {
    const id = int(r[0]);
    if (id === null) continue;
    const list = partsByTisk.get(id) ?? [];
    list.push(r);
    partsByTisk.set(id, list);
  }

  const tisky: TiskRow[] = [];
  const parts: PartRow[] = [];
  for (const r of table("tisky")) {
    const id = int(r[0]);
    const period = PERIOD_ORGANS[int(r[7]) ?? -1];
    const number = int(r[3]);
    if (id === null || !period || number === null || number <= 0) continue;
    const kind = int(r[1]) ?? 0;
    const stateId = int(r[2]);
    const state = stateId !== null ? states.get(stateId) : undefined;
    const hist = (histByTisk.get(id) ?? []).sort((a, b) => (int(a[0]) ?? 0) - (int(b[0]) ?? 0));
    const acts = publishedActs(hist);
    const own = partsByTisk.get(id) ?? [];
    const title = str(r[10]) ?? str(r[15]) ?? `Sněmovní tisk ${number}`;
    tisky.push({
      id,
      period,
      number,
      kind,
      kindName: billKind(kind, int(r[5]), kinds.get(kind) ?? null),
      title,
      fullTitle: str(r[15]),
      submitted: unlDate(r[11])?.slice(0, 10) ?? null,
      distributed: unlDate(r[21]) ?? unlDate(r[12]),
      stateId,
      state: (state?.type !== undefined && state.type !== null ? stateTypes.get(state.type) : null) ?? state?.text ?? null,
      done: state?.type === 6,
      acts,
      meta: {
        proposer: str(r[9]),
        eu: int(r[20]) === 1 || [41, 45, 46, 47].includes(kind),
        revoked: [1, 2].includes(int(r[23]) ?? 0),
        ...(str(r[19]) ? { url: str(r[19]) } : {}),
      },
      mark: createHash("sha256")
        .update(JSON.stringify([r, own, hist]))
        .digest("hex")
        .slice(0, 32),
    });
    for (const p of own) {
      const { part, suffix } = partSuffix(int(p[1]) ?? 0, int(p[12]));
      const kindZa = int(p[3]);
      parts.push({
        tiskId: id,
        part,
        suffix,
        kind: kindZa,
        kindName: kindZa !== null ? (kinds.get(kindZa) ?? null) : null,
        title: str(p[4]) ?? str(p[5]) ?? `Sněmovní tisk ${number}/${part}`,
        fullTitle: str(p[5]),
        distributed: unlDate(p[14]) ?? unlDate(p[6]),
        result: results.get(int(p[11])) ?? null,
      });
    }
  }
  // tisk_eklep: pid | č. j. | year | ? | id_tisk | ? (no documentation; the pid and id_tisk agree with ODok's own psp field, 12/2026).
  const eklepRows = files.has("tisk_eklep.unl") ? table("tisk_eklep") : [];
  const eklep = eklepRows.flatMap((r) => {
    const pid = str(r[0]);
    const tiskId = int(r[4]);
    return pid && tiskId !== null ? [{ pid, tiskId }] : [];
  });
  return onePerNumber(tisky, parts, eklep);
}

/**
 * The open data hold a few tisky twice under one period and number (seven
 * pairs in 12/2026: a bill sent again — 8/74 — a reworked report, an
 * interpelace entered four times), while psp.cz has one address a number
 * (historie.sqw?o=&t=). The row entered last stands for the number; the
 * Sbírka numbers and the following tisky of the others are kept with it. Pure.
 */
function onePerNumber(tisky: TiskRow[], parts: PartRow[], eklep: PspCatalogue["eklep"]): PspCatalogue {
  const byNumber = new Map<string, TiskRow[]>();
  for (const t of tisky) {
    const key = `${t.period}/${t.number}`;
    byNumber.set(key, [...(byNumber.get(key) ?? []), t]);
  }
  const standsFor = new Map<number, number>();
  const kept: TiskRow[] = [];
  for (const rows of byNumber.values()) {
    if (rows.length === 1) {
      kept.push(rows[0]);
      continue;
    }
    rows.sort((a, b) => b.id - a.id);
    const [last, ...earlier] = rows;
    for (const t of earlier) standsFor.set(t.id, last.id);
    kept.push({
      ...last,
      acts: [...new Set(rows.flatMap((t) => t.acts))],
      mark: createHash("sha256")
        .update(rows.map((t) => t.mark).join(""))
        .digest("hex")
        .slice(0, 32),
    });
  }
  // A following tisk once a tisk: the kept row's own before those of the rows it stands for.
  const seen = new Set<string>();
  const ownFirst = [...parts].sort((a, b) => Number(standsFor.has(a.tiskId)) - Number(standsFor.has(b.tiskId)));
  const keptParts: PartRow[] = [];
  for (const p of ownFirst) {
    const tiskId = standsFor.get(p.tiskId) ?? p.tiskId;
    const key = `${tiskId}/${p.part}/${p.suffix}`;
    if (seen.has(key)) continue;
    seen.add(key);
    keptParts.push({ ...p, tiskId });
  }
  // A material's link to a tisk kept (or to the one standing for it); one link a pid.
  const keptIds = new Set(kept.map((t) => t.id));
  const links = new Map<string, number>();
  for (const e of eklep) {
    const tiskId = standsFor.get(e.tiskId) ?? e.tiskId;
    if (keptIds.has(tiskId) && !links.has(e.pid)) links.set(e.pid, tiskId);
  }
  return { tisky: kept, parts: keptParts, eklep: [...links].map(([pid, tiskId]) => ({ pid, tiskId })) };
}
