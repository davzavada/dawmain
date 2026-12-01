import { SourceError } from "./shared/errors";
import { fetchUpstream } from "./shared/http";
import { recordSourceResult } from "./shared/health";
import { TtlCache, memoKey } from "./shared/cache";
import {
  ATTRIBUTE_LABELS,
  ATTRIBUTE_LABELS_KS,
  ATTRIBUTE_LABELS_NS,
  EVENT_LABELS,
  EVENT_LABELS_NS,
  INFOSOUD_COURTS,
  INFOSOUD_REGISTERS,
  type InfosoudCourt,
} from "./infosoud-data";

/**
 * infoSoud — the Ministry of Justice's record of the course of court
 * proceedings (infosoud.gov.cz): for ONE spisová značka at ONE court the
 * state of the case and its dated events — zahájení, jednání, rozhodnutí,
 * opravné prostředky, the značka under which a higher court deals with
 * them, právní moc. Okresní, krajské and vrchní soudy and the Nejvyšší soud;
 * no NSS, no ÚS, no insolvency. No decision texts and no parties.
 *
 * The site is an Angular application over a public JSON API; this client
 * speaks to that API (docs/research/cz-sources.json has the captured shapes,
 * tests/fixtures/infosoud/ the answers). Nothing can be listed or searched —
 * a lookup needs the značka and the court — so there is nothing to mirror:
 * the source is read live and an answer is kept for half an hour.
 *
 * The parser's tolerance, the pobočka rule and the reading of hearings from
 * the events follow pravnikovo-info/infosoud (MIT, © its authors), a Python
 * client of the same API; every rule kept here was checked against the live
 * API on 2026-12-01.
 */

export const SOURCE = "infoSoud";

const API = "https://infosoud.gov.cz/api/v1";
const SITE = "https://infosoud.gov.cz";

/** The state changes at most once a day (each court exports overnight — `platneK`). */
const CASE_TTL_MS = 30 * 60 * 1000;
let cases = new TtlCache<InfosoudCase>(CASE_TTL_MS, 200);

/** Event details fetched by default, and with `full`. One request each. */
export const DETAILS_DEFAULT = 14;
export const DETAILS_FULL = 30;

/* ───────────────────────────── spisová značka ───────────────────────────── */

export interface InfosoudCaseNumber {
  /** 0 where the značka has none (EPR) or it was not given (the Nejvyšší soud ignores it). */
  senate: number;
  /** The register as the API spells it: upper case, no diacritics, 'P A NC'. */
  register: string;
  number: number;
  year: number;
}

/** Registers only the Nejvyšší soud keeps: such a značka needs no court. */
const NS_REGISTERS: ReadonlySet<string> = new Set(["CDO", "ODO", "TDO", "TZ", "NCU", "NSCR", "ICDO"]);

/** The usual Czech spelling of the registers that are not written in capitals. */
const REGISTER_DISPLAY: Readonly<Record<string, string>> = {
  AD: "Ad", AF: "Af", AZ: "Az", CA: "Ca", CAD: "Cad", CDO: "Cdo", CM: "Cm", CMO: "Cmo", CO: "Co",
  ECM: "ECm", ERO: "ERo", EVCM: "EVCm", ICDO: "ICdo", ICM: "ICm", KO: "Ko", KV: "Kv", NA: "Na",
  NC: "Nc", NCD: "Ncd", NCO: "Nco", NCP: "Ncp", NCU: "Ncu", NSCR: "NSČR", NT: "Nt", NTD: "Ntd",
  ODO: "Odo", "P A NC": "P a Nc", RO: "Ro", SM: "Sm", TDO: "Tdo", TO: "To", TZ: "Tz",
};

function plain(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * A spisová značka as lawyers write it — '21 Cdo 1000/2023', '1T64/2024',
 * 'sp. zn. 16 C 220/2020', 'č. j. 74 Cm 72/2020-166' (the číslo listu is
 * dropped), '3 P a Nc 53/2026', 'EPR 172039/2020', a two-digit year — into
 * the four fields the API takes. Throws INPUT_INVALID for anything else and
 * for a register infoSoud does not keep. Pure.
 */
export function parseCaseNumber(text: string, today: Date = new Date()): InfosoudCaseNumber {
  const cleaned = plain(text)
    .replace(/[   ]/g, " ")
    .replace(/^\s*(?:sp\.?\s*zn\.?|c\.?\s*j\.?|cj\.?)\s*:?\s*/i, "")
    .trim();
  const match = /^(\d{1,4})?\s*([a-z]{1,5}(?:[ .]+[a-z]{1,3}){0,2})\.?\s*(\d{1,7})\s*\/\s*(\d{4}|\d{2})(?:\s*[-–]\s*\d+)?\.?$/i.exec(cleaned);
  if (!match) {
    throw new SourceError(
      SOURCE,
      "INPUT_INVALID",
      `"${text.trim()}" is not a spisová značka infoSoud can look up.`,
      "Pass senate, register, number and year as the decision writes them: '16 C 220/2020', '28 Co 207/2021', '21 Cdo 1000/2023'. The court goes in `court`, not here.",
    );
  }
  const register = match[2].toUpperCase().replace(/[ .]+/g, " ").trim();
  if (!INFOSOUD_REGISTERS.includes(register)) {
    throw new SourceError(
      SOURCE,
      "INPUT_INVALID",
      `infoSoud keeps no register "${match[2].trim()}".`,
      `Registers it keeps: ${INFOSOUD_REGISTERS.map(displayRegister).join(", ")}. The Nejvyšší správní soud (As, Afs, Ads, Azs…) and the Ústavní soud (ÚS) are not in infoSoud at all.`,
    );
  }
  let year = Number(match[4]);
  if (match[4].length === 2) year += year <= today.getUTCFullYear() % 100 ? 2000 : 1900;
  return { senate: match[1] ? Number(match[1]) : 0, register, number: Number(match[3]), year };
}

export function displayRegister(register: string): string {
  return REGISTER_DISPLAY[register] ?? register;
}

/** '28 Co 207/2021'; a značka without a senate ('EPR 172039/2020') drops the zero. */
export function formatCaseNumber(cn: InfosoudCaseNumber): string {
  return `${cn.senate ? `${cn.senate} ` : ""}${displayRegister(cn.register)} ${cn.number}/${cn.year}`;
}

/* ───────────────────────────────── courts ───────────────────────────────── */

export type InfosoudCourtRef = { kind: "ns" } | { kind: "court"; court: InfosoudCourt };

export const NS_NAME = "Nejvyšší soud";

/**
 * Codes the API recognises for a court's pobočka. Its cases are filed under
 * the main court: '69 Co 147/2022' of KS Ostrava, pobočka Olomouc, is found
 * under KSSEMOS and answers "neexistuje" under KSSEMOC (verified).
 */
const BRANCH_CODES: Readonly<Record<string, string>> = {
  KSSEMOC: "KSSEMOS",
  KSVYCPA: "KSVYCHK",
  KSSCELB: "KSSCEUL",
  OSSEMHA: "OSSEMKA",
  OSSEMKR: "OSSEMBR",
  OSSEMVM: "OSSEMVS",
};

const TYPE_WORDS: Readonly<Record<string, readonly string[]>> = {
  okresni: ["okresni"],
  obvodni: ["obvodni"],
  mestsky: ["mestsky"],
  krajsky: ["krajsky"],
  vrchni: ["vrchni"],
  os: ["okresni", "obvodni"],
  ms: ["mestsky"],
  ks: ["krajsky"],
  vs: ["vrchni"],
};
const FILLER = new Set(["soud", "soudu", "v", "ve", "pro", "u", "cr"]);

interface NameForm {
  type: string | undefined;
  place: string[];
}

function nameForm(name: string): NameForm {
  const words = plain(name).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let type: string | undefined;
  const place: string[] = [];
  for (const word of words) {
    if (FILLER.has(word)) continue;
    if (!type && place.length === 0 && TYPE_WORDS[word]) type = word;
    else place.push(word);
  }
  return { type, place };
}

/** 'Berouně' ~ 'Beroun', 'Prahu' ~ 'Praha'; numbers must be equal. A stem the two do not share ('Písku' / 'Písek') is what `locative` is for. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d+$/.test(a) || /^\d+$/.test(b)) return false;
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  return shared >= Math.max(3, Math.min(a.length, b.length) - 1);
}

function samePlace(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((word, i) => sameWord(word, b[i]));
}

const COURT_FORMS: ReadonlyArray<{ court: InfosoudCourt; forms: NameForm[] }> = INFOSOUD_COURTS.map((court) => ({
  court,
  forms: [court.name, ...court.locative].map(nameForm),
}));

function courtByCode(code: string): InfosoudCourt | undefined {
  const wanted = BRANCH_CODES[code] ?? code;
  return INFOSOUD_COURTS.find((court) => court.code === wanted) ?? INFOSOUD_COURTS.find((court) => court.justice.includes(code));
}

/**
 * The court a caller named — its infoSoud code ('OSSCEDC'), its
 * rozhodnuti.justice.cz code ('OSDC', as a justice_search hit carries it) or
 * its name in either case ('Okresní soud v Děčíně', 'OS Děčín', 'Krajský
 * soud v Ostravě, pobočka Olomouc') — as the court infoSoud files the case
 * under. No court: the Nejvyšší soud when the register is one only it keeps.
 * Throws INPUT_INVALID, naming the candidates, when the name fits none or
 * several. Pure.
 */
export function resolveCourt(input: string | undefined, register: string): InfosoudCourtRef {
  const raw = input?.trim() ?? "";
  if (!raw) {
    if (NS_REGISTERS.has(register)) return { kind: "ns" };
    throw new SourceError(
      SOURCE,
      "INPUT_INVALID",
      "infoSoud looks a spisová značka up at one court, and none was given.",
      "Pass `court`: the court's name as the decision writes it ('Okresní soud v Břeclavi', 'Krajský soud v Brně') or the court code of a justice_search hit ('OSBV', 'KSBR').",
    );
  }
  const folded = plain(raw).toLowerCase().replace(/\s+/g, " ");
  if (/^(ns|ns cr|nejvyssi soud( cr| ceske republiky)?|nejvyssi soud brno|nsjimbm)$/.test(folded)) return { kind: "ns" };
  if (/^(nss|us)$|nejvyssi spravni|ustavni soud/.test(folded)) {
    throw new SourceError(
      SOURCE,
      "INPUT_INVALID",
      `infoSoud does not keep the proceedings of ${raw}.`,
      "It covers okresní, krajské and vrchní soudy and the Nejvyšší soud. For the Nejvyšší správní soud and the Ústavní soud read the decision itself (caselaw_get_decision) — their own sites record the course of proceedings.",
    );
  }
  const byCode = courtByCode(raw.toUpperCase().replace(/\s+/g, ""));
  if (byCode) return { kind: "court", court: byCode };

  // A pobočka is filed under its main court.
  const wanted = nameForm(folded.replace(/[,–-]?\s*poboc\w*.*$/, ""));
  const allowed = wanted.type ? TYPE_WORDS[wanted.type] : undefined;
  const typed = COURT_FORMS.filter(({ forms }) => !allowed || forms.some((form) => form.type !== undefined && allowed.includes(form.type)));
  const exact = typed.filter(({ forms }) => forms.some((form) => samePlace(form.place, wanted.place)));
  if (exact.length === 1) return { kind: "court", court: exact[0].court };

  const near = exact.length
    ? exact
    : typed.filter(({ forms }) => wanted.place.length > 0 && forms.some((form) => wanted.place.every((word) => form.place.some((other) => sameWord(word, other)))));
  const menu = near.slice(0, 12).map(({ court }) => `${court.name} (${court.code})`);
  throw new SourceError(
    SOURCE,
    "INPUT_INVALID",
    exact.length > 1 ? `"${raw}" fits ${exact.length} courts.` : `No court in infoSoud is called "${raw}".`,
    menu.length
      ? `Name the kind of court too, or pass the code: ${menu.join("; ")}.`
      : "Pass the court's full name ('Okresní soud v Břeclavi', 'Obvodní soud pro Prahu 5', 'Krajský soud v Brně', 'Vrchní soud v Praze') or the court code of a justice_search hit.",
  );
}

export function courtRefName(ref: InfosoudCourtRef): string {
  return ref.kind === "ns" ? NS_NAME : ref.court.name;
}

/** The court as `court:` takes it back — the code, or 'NS'. */
export function courtRefCode(ref: InfosoudCourtRef): string {
  return ref.kind === "ns" ? "NS" : ref.court.code;
}

/* ─────────────────────────────── the request ────────────────────────────── */

/** The body every endpoint takes: the four fields of the značka as strings and ONE court selector. Pure. */
export function requestBody(cn: InfosoudCaseNumber, ref: InfosoudCourtRef): Record<string, string> {
  const body: Record<string, string> = {
    cisloSenatu: String(cn.senate),
    druhVeci: cn.register,
    bcVec: String(cn.number),
    rocnik: String(cn.year),
  };
  if (ref.kind === "ns") body.typOrganizace = "NEJVYSSI";
  else if (ref.court.code.startsWith("OS")) body.okresniSoud = ref.court.code;
  else body.druhOrganizace = ref.court.code;
  return body;
}

/** The page of the case on infosoud.gov.cz — what a person opens to check the answer. Pure. */
export function caseUrl(cn: InfosoudCaseNumber, ref: InfosoudCourtRef): string {
  return `${SITE}/InfoSoud/detail-rizeni?${new URLSearchParams(requestBody(cn, ref)).toString()}`;
}

type ApiAnswer = { ok: true; data: Record<string, unknown> } | { ok: false; code: string; message: string };

/**
 * One POST. The API answers a lookup that finds nothing, and every input it
 * does not accept, with HTTP 400 and a code in `message`
 * ('RIZENI_0000#16 C 330 / 2026#Okresní soud Břeclav') — an answer, not an
 * outage, so it is returned and the source is recorded as up.
 */
async function post(path: string, body: Record<string, string>): Promise<ApiAnswer> {
  const response = await fetchUpstream(SOURCE, `${API}${path}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    // A lookup changes nothing upstream: a transient failure may be retried once.
    retry: true,
    timeoutMs: 10_000,
  });
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = undefined;
  }
  const record = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  if (response.status === 400 && typeof record?.message === "string") {
    recordSourceResult(SOURCE, true);
    return { ok: false, code: record.message.split("#")[0], message: record.message };
  }
  if (!response.ok) {
    throw new SourceError(SOURCE, "UPSTREAM_ERROR", `infoSoud answered HTTP ${response.status}.`, "Try again in a minute; dawmain_probe_sources tells whether infoSoud is reachable.");
  }
  if (!record) {
    throw new SourceError(SOURCE, "PARSE_DRIFT", "infoSoud answered something that is not the JSON object its API returned on 2026-12-01.", "The API has probably changed — run dawmain_probe_sources and check the case by hand on infosoud.gov.cz.");
  }
  return { ok: true, data: record };
}

/* ──────────────────────────────── the model ─────────────────────────────── */

export interface InfosoudAttribute {
  code: string;
  label: string;
  value: string;
}

export interface InfosoudEvent {
  code: string;
  /** The label the infoSoud page shows for the event. */
  label: string;
  /** `poradi` — the event's number within the case (not its position in time). */
  order: number;
  /** ISO date. For a hearing (NAR_JED) the day it takes place. */
  date: string;
  cancelled: boolean;
  /** The značka under which ANOTHER court deals with this step (odvolání, dovolání). */
  other?: { caseNumber: string; court: string; courtCode: string };
  /** Present when the event's detail was fetched; empty when the court filled nothing in. */
  attributes?: InfosoudAttribute[];
}

export interface InfosoudCase {
  caseNumber: string;
  court: string;
  /** What `court:` takes to ask again: the infoSoud code, or 'NS'. */
  courtCode: string;
  superiorCourt?: string;
  /** 'os' | 'ks' | 'ns' as the API reports it (vrchní soudy and MS Praha report 'ks'). */
  courtType: string;
  /** Undefined at the Nejvyšší soud, which reports none. */
  state?: string;
  stateSince?: string;
  /** 'Druh nápadu' where the court filled it in. */
  intake?: string;
  events: InfosoudEvent[];
  related: string[];
  /** ISO timestamp of the court's last export — how fresh the answer is. */
  validAt?: string;
  url: string;
  /** Events whose detail was not fetched (the cap, or `full` not asked for). */
  detailsLeft: number;
  /** Events whose detail the API failed to return. */
  detailsFailed: number;
}

function text(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim() && value.trim() !== "-" ? value.trim() : undefined;
}

function courtNameOfCode(code: string): string {
  if (code.startsWith("NS")) return NS_NAME;
  return courtByCode(code)?.name ?? code;
}

/** The answer of /rizeni/vyhledej as events, each with the other court's značka where it names one. Pure. */
export function parseEvents(data: Record<string, unknown>, cn: InfosoudCaseNumber): InfosoudEvent[] {
  const list = data.udalosti;
  if (!Array.isArray(list)) {
    throw new SourceError(SOURCE, "PARSE_DRIFT", "infoSoud's answer has no list of events (udalosti).", "The API has probably changed — run dawmain_probe_sources and check the case by hand on infosoud.gov.cz.");
  }
  const ns = data.typOrganizace === "ns";
  const events: InfosoudEvent[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const code = text(raw.udalost);
    const date = text(raw.datum);
    if (!code || !date) continue;
    const event: InfosoudEvent = {
      code,
      label: (ns ? EVENT_LABELS_NS[code] : undefined) ?? EVENT_LABELS[code] ?? code,
      order: typeof raw.poradi === "number" ? raw.poradi : Number(raw.poradi) || 0,
      date,
      cancelled: raw.zruseno === true,
    };
    const mark = raw.znackaId !== null && typeof raw.znackaId === "object" ? (raw.znackaId as Record<string, unknown>) : undefined;
    const register = text(mark?.druhVeci)?.toUpperCase();
    if (mark && register && (Number(mark.bcVec) !== cn.number || Number(mark.rocnik) !== cn.year || register !== cn.register)) {
      const courtCode = text(mark.organizace) ?? "";
      event.other = {
        caseNumber: formatCaseNumber({ senate: Number(mark.cisloSenatu) || 0, register, number: Number(mark.bcVec), year: Number(mark.rocnik) }),
        court: courtNameOfCode(courtCode),
        courtCode: courtCode.startsWith("NS") ? "NS" : courtCode,
      };
    }
    events.push(event);
  }
  return events;
}

/** The answer of /udalost/vyhledej as labelled attributes; '-' and empty values are dropped. Pure. */
export function parseAttributes(data: Record<string, unknown>): InfosoudAttribute[] {
  const list = Array.isArray(data.atributy) ? data.atributy : [];
  const type = data.typOrganizace;
  const out: InfosoudAttribute[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object") continue;
    const code = text((item as Record<string, unknown>).typ);
    const value = text((item as Record<string, unknown>).hodnota);
    if (!code || !value) continue;
    const label =
      (type === "ns" ? ATTRIBUTE_LABELS_NS[code] : type === "ks" ? ATTRIBUTE_LABELS_KS[code] : undefined) ?? ATTRIBUTE_LABELS[code] ?? code;
    out.push({ code, label, value: code === "SLOZENI_SENATU" ? value.split("|").map((name) => name.trim()).join(", ") : value });
  }
  return out;
}

/**
 * Which events' details to fetch, most telling first, at most `cap`. By
 * default: the start (předmět řízení), every rozhodnutí and every podaný
 * opravný prostředek from the newest back (their details carry the result,
 * the date of právní moc and how the appeal ended), and the hearings still
 * ahead. With `full`: every event. An EPR case has no details at all (the
 * API fails each one). Pure.
 */
export function detailPlan(events: InfosoudEvent[], cn: InfosoudCaseNumber, full: boolean, today: Date = new Date()): InfosoudEvent[] {
  if (cn.register === "EPR") return [];
  if (full) return events.slice(0, DETAILS_FULL);
  const day = today.toISOString().slice(0, 10);
  const newestFirst = [...events].reverse();
  const picked = [
    ...events.filter((event) => event.code === "ZAHAJ_RIZ").slice(0, 1),
    ...newestFirst.filter((event) => event.code === "VYD_ROZH").slice(0, 5),
    ...newestFirst.filter((event) => event.code === "POD_OP_PR").slice(0, 5),
    // „Způsob vyřízení“ — at krajské and vrchní soudy and the Nejvyšší soud the outcome is written here.
    ...newestFirst.filter((event) => event.code === "ST_VEC_VYR").slice(0, 1),
    ...events.filter((event) => event.code === "NAR_JED" && !event.cancelled && event.date >= day).slice(0, 3),
  ];
  return [...new Set(picked)].slice(0, DETAILS_DEFAULT);
}

/**
 * The course of one case. `court` as resolveCourt reads it; `full` fetches
 * the detail of every event (up to DETAILS_FULL) instead of the telling ones.
 * NOT_FOUND when the court has no such značka.
 */
export async function getInfosoudCase(input: { caseNumber: string; court?: string; full?: boolean }, today: Date = new Date()): Promise<InfosoudCase> {
  const cn = parseCaseNumber(input.caseNumber, today);
  const ref = resolveCourt(input.court, cn.register);
  const full = input.full === true;
  return cases.through(memoKey("case", [cn, courtRefCode(ref), full]), () => loadCase(cn, ref, full, today));
}

async function loadCase(cn: InfosoudCaseNumber, ref: InfosoudCourtRef, full: boolean, today: Date): Promise<InfosoudCase> {
  const body = requestBody(cn, ref);
  const answer = await post("/rizeni/vyhledej", body);
  if (!answer.ok) throw lookupError(answer, cn, ref);
  const data = answer.data;
  const events = parseEvents(data, cn);

  const plan = detailPlan(events, cn, full, today);
  let failed = 0;
  // Sent together; the source's limiter (shared/limits.ts) lets them out two at a time, paced.
  await Promise.all(
    plan.map(async (event) => {
      try {
        const detail = await post("/udalost/vyhledej", { ...body, druhUdalosti: event.code, poradiUdalosti: String(event.order) });
        if (detail.ok) event.attributes = parseAttributes(detail.data);
        else failed++;
      } catch {
        // One detail lost is a thinner answer, not a failed lookup.
        failed++;
      }
    }),
  );

  const related = Array.isArray(data.navazneVeci)
    ? data.navazneVeci
        .map((item) => (item !== null && typeof item === "object" ? (item as Record<string, unknown>) : undefined))
        .filter((item): item is Record<string, unknown> => item !== undefined && text(item.druhVeci) !== undefined)
        .map((item) => {
          const mark = formatCaseNumber({ senate: Number(item.cisloSenatu) || 0, register: String(item.druhVeci).toUpperCase(), number: Number(item.bcVec), year: Number(item.rocnik) });
          const code = text(item.organizace);
          return code ? `${mark} (${courtNameOfCode(code)})` : mark;
        })
    : [];

  return {
    caseNumber: formatCaseNumber(cn),
    court: text(data.organizace) ?? courtRefName(ref),
    courtCode: courtRefCode(ref),
    superiorCourt: text(data.nadrizenaOrganizace),
    courtType: text(data.typOrganizace) ?? "",
    state: text(data.stav),
    stateSince: text(data.stavDatum),
    intake: text(data.napad),
    events,
    related,
    validAt: text(data.platneK),
    url: caseUrl(cn, ref),
    detailsLeft: events.length - plan.length,
    detailsFailed: failed,
  };
}

function lookupError(answer: { code: string; message: string }, cn: InfosoudCaseNumber, ref: InfosoudCourtRef): SourceError {
  const mark = formatCaseNumber(cn);
  const where = courtRefName(ref);
  if (answer.code === "RIZENI_0000") {
    return new SourceError(
      SOURCE,
      "NOT_FOUND",
      `infoSoud has no case ${mark} at ${where}.`,
      [
        "Check the senate number, the register and the court — the same značka at another court is another case.",
        cn.senate === 0 && ref.kind !== "ns" && cn.register !== "EPR" ? "The značka was read without a senate number; add it ('16 C 220/2020')." : "",
        "infoSoud shows okresní soudy from ročník 2007 (or cases not yet final), krajské and vrchní soudy only what ended after 2007, the Nejvyšší soud from ročník 2008; insolvency (INS) is in the insolvenční rejstřík, not here.",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  if (answer.code.startsWith("RIZENI_VALIDATION")) {
    return new SourceError(SOURCE, "INPUT_INVALID", `infoSoud refused the lookup of ${mark} at ${where} (${answer.code}).`, "Check the značka's four parts and the court.");
  }
  return new SourceError(SOURCE, "UPSTREAM_ERROR", `infoSoud failed to load ${mark} at ${where} (${answer.code}).`, "Try again in a minute, or check the case by hand on infosoud.gov.cz.");
}

/* ─────────────────────────── what the events say ────────────────────────── */

function attribute(event: InfosoudEvent, code: string): string | undefined {
  return event.attributes?.find((item) => item.code === code)?.value;
}

/** '14.09.2022' → '2022-09-14' (with a time: '2026-04-10 09:00'); anything else as it is. */
export function isoOfCzechDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{1,2}:\d{2}))?$/.exec(value.trim());
  return match ? `${match[3]}-${match[2]}-${match[1]}${match[4] ? ` ${match[4]}` : ""}` : value;
}

export interface InfosoudRemedy {
  filed: string;
  /** 'Odvolání proti rozhodnutí', 'Stížnost proti usnesení'… — undefined when the detail was not fetched. */
  kind?: string;
  /** The decision it attacks: its type and date. */
  against?: string;
  sentUp?: string;
  result?: string;
  resolvedOn?: string;
  /** False = filed and, by its own detail, not yet dealt with. Undefined = the detail was not read. */
  resolved?: boolean;
}

export interface InfosoudDecision {
  date: string;
  type?: string;
  result?: string;
  /** 'Rozhodnutí vyřizuje věc' — the decision that ends the case at this court. */
  final?: boolean;
  /** Datum právní moci of THIS decision, where the court recorded it. */
  legalForce?: string;
  /** The decision was later set aside. */
  setAside: boolean;
  detailRead: boolean;
}

export interface InfosoudSummary {
  /** Dates of 'pravomocné ukončení věci' (ST_VEC_PUK), oldest first. Empty = infoSoud records none. */
  legalForce: string[];
  /** The case came back to life after that (ST_VEC_OBZ later than the last ST_VEC_PUK). */
  reopenedOn?: string;
  decisions: InfosoudDecision[];
  remedies: InfosoudRemedy[];
  /** Counts over ALL events, details or not. */
  remediesFiled: number;
  remediesResolved: number;
  /** Proceedings at other courts the events name. */
  elsewhere: Array<{ label: string; caseNumber: string; court: string; courtCode: string; since: string }>;
  /** Hearings not cancelled, on `today` or later. */
  hearings: Array<{ date: string; kind?: string; room?: string }>;
  subject?: string;
  previousCase?: string;
  /** „Způsob vyřízení“ of the newest „Vyřízení věci“ (Odmítnuto, Rozhodnutí soudu I. stupně potvrzeno…). */
  disposal?: string;
}

/**
 * What a lawyer asks of the record: is it final, was it challenged and how
 * did that end, where is it now, when is the next hearing. Read from the
 * events alone — the top-level `stav` does not say "pravomocné": a final
 * case usually reads "Odškrtnutá - evidenčně ukončená věc". Pure.
 */
export function summarize(record: InfosoudCase, today: Date = new Date()): InfosoudSummary {
  const live = record.events.filter((event) => !event.cancelled);
  const day = today.toISOString().slice(0, 10);
  const legalForce = live.filter((event) => event.code === "ST_VEC_PUK").map((event) => event.date).sort();
  const lastForce = legalForce[legalForce.length - 1];
  const reopened = live.filter((event) => event.code === "ST_VEC_OBZ" && (!lastForce || event.date > lastForce)).map((event) => event.date).sort();

  const decisions = live
    .filter((event) => event.code === "VYD_ROZH")
    .map((event): InfosoudDecision => ({
      date: event.date,
      type: attribute(event, "ROZH_DR_RO"),
      result: attribute(event, "ROZH_VYS"),
      final: event.attributes ? attribute(event, "ROZH_KON") === "Ano" : undefined,
      legalForce: isoOfCzechDate(attribute(event, "ROZH_D_PM")),
      setAside: attribute(event, "ROZH_ZRUS") === "Ano",
      detailRead: event.attributes !== undefined,
    }));

  const remedies = live
    .filter((event) => event.code === "POD_OP_PR")
    .map((event): InfosoudRemedy => {
      if (!event.attributes) return { filed: event.date };
      const againstDate = isoOfCzechDate(attribute(event, "OP_D_VYD"));
      const againstType = attribute(event, "OP_D_ROZH");
      const result = attribute(event, "OP_VYSL");
      const resolvedOn = isoOfCzechDate(attribute(event, "OP_V_2ST") ?? attribute(event, "OP_D_VYR") ?? attribute(event, "OP_D_VYD_O"));
      return {
        filed: event.date,
        kind: attribute(event, "OP_DRUH"),
        against: [againstType?.toLowerCase(), againstDate ? `ze dne ${againstDate}` : undefined].filter(Boolean).join(" ") || undefined,
        sentUp: isoOfCzechDate(attribute(event, "OP_D_P2")),
        result,
        resolvedOn,
        resolved: Boolean(result || resolvedOn),
      };
    });

  const elsewhere = live
    .filter((event) => event.other)
    .map((event) => ({ label: event.label, caseNumber: event.other!.caseNumber, court: event.other!.court, courtCode: event.other!.courtCode, since: event.date }));

  const start = record.events.find((event) => event.code === "ZAHAJ_RIZ");
  return {
    legalForce,
    reopenedOn: reopened[0],
    decisions,
    remedies,
    remediesFiled: live.filter((event) => event.code === "POD_OP_PR").length,
    remediesResolved: live.filter((event) => event.code === "VYR_OP_PR").length,
    elsewhere,
    hearings: live
      .filter((event) => event.code === "NAR_JED" && event.date >= day)
      .map((event) => ({ date: isoOfCzechDate(attribute(event, "JED_D_ZAC")) ?? event.date, kind: attribute(event, "JED_DRUH"), room: attribute(event, "JED_SIN") })),
    subject: start ? attribute(start, "PREDM_RIZ") : undefined,
    previousCase: start ? (attribute(start, "PRED_VEC") ?? attribute(start, "PR_VEC_NS"))?.replace(/\s*\/\s*/, "/") : undefined,
    disposal: [...live].reverse().map((event) => (event.code === "ST_VEC_VYR" ? attribute(event, "ST_VEC_ZVR") : undefined)).find(Boolean),
  };
}

/** For tests: forget cached cases. */
export function resetInfosoudCache(): void {
  cases = new TtlCache<InfosoudCase>(CASE_TTL_MS, 200);
}
