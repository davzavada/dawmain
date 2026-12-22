import { AsyncLocalStorage } from "node:async_hooks";
import type { Structure } from "@/src/mirror/structure";
import type { GuidanceContents, GuidanceDoc, GuidancePartRead, GuidanceSearchResult, GuidanceSourceSummary } from "@/src/mirror/api/guidance";
import type { OdokMaterial, OdokMaterialSummary } from "@/src/mirror/api/odok";
import { SourceError } from "./shared/errors";
import { fetchUpstream } from "./shared/http";

/**
 * Client of the home mirror's API v1 (src/mirror/api/server.ts). The web
 * server reaches it over the LAN (MIRROR_API_URL=http://192.168.0.52:8080,
 * no Access headers, docs/infra/proxmox.md); from outside the LAN through
 * the Cloudflare Tunnel `dawmain-databaze`, behind Cloudflare Access
 * (service token) — both with the API's own bearer token.
 *
 *   MIRROR_API_URL                   http://192.168.0.52:8080 (else https://dawmain-databaze.davidzavada.cz)
 *   MIRROR_API_TOKEN                 the API's bearer token (/etc/mirror/env on `app`)
 *   MIRROR_CF_ACCESS_CLIENT_ID       Access service token (only through the tunnel)
 *   MIRROR_CF_ACCESS_CLIENT_SECRET
 *
 * The mirror's ids are the courts' own (NS UNID, NSS numeric id, ÚS sz,
 * justice UUID), so a hit from here is readable by the live *_get_* tools
 * and the other way round.
 */

export const MIRROR_SOURCE_LABEL = "Zrcadlo judikatury";
export type MirrorCourt = "ns" | "nss" | "us" | "justice";
export const MIRROR_COURTS: readonly MirrorCourt[] = ["ns", "nss", "us", "justice"];

// One attempt: the live tool answers when the mirror does not, and the
// call's whole budget is 54 s (src/mcp/tools/index.ts). Each is longer than
// the API's own deadline for the route (14 s, 8 s — src/mirror/api/server.ts),
// so a slow query comes back as a 504 about itself; only a mirror that does
// not answer at all runs into these and pauses.
export const MIRROR_SEARCH_TIMEOUT_MS = 16_000;
export const MIRROR_READ_TIMEOUT_MS = 10_000;
/** After a failure the mirror is skipped for this long (every account goes straight live). */
export const MIRROR_PAUSE_MS = 60_000;

/**
 * The breaker, per instance: a mirror that failed (home connection down,
 * the laptop asleep, Access refusing) is not asked again for MIRROR_PAUSE_MS,
 * so the accounts switched to it do not each wait out a timeout before
 * their live answer. A 404 (decision not there) is an answer, not a failure.
 */
let pausedUntil = 0;
let pauseReason = "";

/**
 * The mirror answered and refused this one call: HTTP 400 (a parameter it
 * cannot read — the message says which), 504 (this query ran past its
 * statement timeout) or 500 (it failed on this query). The mirror is up, so
 * the breaker stays shut: one unreadable §, one heavy query or one value
 * that trips the mirror must not send every account live for a minute.
 */
export class MirrorRefusal extends SourceError {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(
      MIRROR_SOURCE_LABEL,
      status === 400 ? "INPUT_INVALID" : "UPSTREAM_ERROR",
      status === 400
        ? `The case-law mirror could not read the request: ${reason}.`
        : status === 504
          ? "The case-law mirror ran out of time on this query."
          : `The case-law mirror failed on this query (${reason}).`,
      status === 400
        ? "Correct the parameter and call again."
        : status === 504
          ? "Narrow the call (a date range, one court) and call again."
          : "The live court tools answer it.",
    );
  }
}

/**
 * Requests to the mirror one account may have running at once. The mirror
 * API has 8 Postgres connections a worker; one account's calls in parallel
 * (one caselaw_search sends up to 9 requests) could hold them all, and every
 * other account then waited 3 s for a 504 for as long as it kept on (the
 * 12/2026 security review). A request over the limit waits for one of the
 * account's own to end, at most MIRROR_SLOT_WAIT_MS, and is otherwise that
 * call's refusal. Requests outside a tool call (the status page) are not
 * counted.
 */
export const MIRROR_ACCOUNT_SLOTS = 9;
export const MIRROR_SLOT_WAIT_MS = 10_000;
const mirrorAccount = new AsyncLocalStorage<string>();
const slots = new Map<string, { running: number; waiting: Array<() => void> }>();

/** Run `fn` (a tool call's mirror requests) as `account`'s. */
export function withMirrorAccount<T>(account: string, fn: () => Promise<T>): Promise<T> {
  return mirrorAccount.run(account, fn);
}

/** A slot for one request of the current account: its release, or null when none came free in time. */
async function takeSlot(): Promise<(() => void) | null> {
  const account = mirrorAccount.getStore();
  if (account === undefined) return () => {};
  let entry = slots.get(account);
  if (!entry) slots.set(account, (entry = { running: 0, waiting: [] }));
  const own = entry;
  const release = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      // The slot passes straight to the next request waiting, else is given back.
      const next = own.waiting.shift();
      if (next) next();
      else if (--own.running === 0) slots.delete(account);
    };
  };
  if (own.running < MIRROR_ACCOUNT_SLOTS) {
    own.running += 1;
    return release();
  }
  const handed = await new Promise<boolean>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      const at = own.waiting.indexOf(wake);
      if (at >= 0) own.waiting.splice(at, 1);
      resolve(false);
    }, MIRROR_SLOT_WAIT_MS);
    own.waiting.push(wake);
  });
  return handed ? release() : null;
}

/** Tests only. */
export function resetMirrorBreaker(): void {
  pausedUntil = 0;
  pauseReason = "";
  slots.clear();
}

export interface MirrorConfig {
  url: string;
  token: string;
  accessId?: string;
  accessSecret?: string;
}

export function mirrorConfig(env: NodeJS.ProcessEnv = process.env): MirrorConfig | null {
  const url = env.MIRROR_API_URL?.trim().replace(/\/+$/, "");
  const token = env.MIRROR_API_TOKEN?.trim();
  if (!url || !token || !/^https?:\/\//.test(url)) return null;
  const accessId = env.MIRROR_CF_ACCESS_CLIENT_ID?.trim() || undefined;
  const accessSecret = env.MIRROR_CF_ACCESS_CLIENT_SECRET?.trim() || undefined;
  return { url, token, ...(accessId && accessSecret ? { accessId, accessSecret } : {}) };
}

export function mirrorConfigured(): boolean {
  return mirrorConfig() !== null;
}

function headers(config: MirrorConfig): Record<string, string> {
  return {
    accept: "application/json",
    authorization: `Bearer ${config.token}`,
    ...(config.accessId && config.accessSecret
      ? { "cf-access-client-id": config.accessId, "cf-access-client-secret": config.accessSecret }
      : {}),
  };
}

async function getJson<T>(path: string, timeoutMs: number, opts: { probe?: boolean } = {}): Promise<T | null> {
  if (!opts.probe && Date.now() < pausedUntil) {
    throw new SourceError(
      MIRROR_SOURCE_LABEL,
      "UPSTREAM_UNREACHABLE",
      `The case-law mirror is paused after a failure (${pauseReason}).`,
      "The live court tools answer meanwhile.",
    );
  }
  const release = await takeSlot();
  if (!release) throw new MirrorRefusal(429, `this account already has ${MIRROR_ACCOUNT_SLOTS} mirror requests running`);
  try {
    const result = await fetchJson<T>(path, timeoutMs);
    // A probe that got through ends a pause early.
    if (opts.probe) pausedUntil = 0;
    return result;
  } catch (error) {
    if (error instanceof MirrorRefusal) throw error;
    pausedUntil = Date.now() + MIRROR_PAUSE_MS;
    pauseReason = error instanceof Error ? error.message.replace(/^The case-law mirror did not answer: /, "").replace(/\.$/, "") : String(error);
    throw error;
  } finally {
    release();
  }
}

async function fetchJson<T>(path: string, timeoutMs: number): Promise<T | null> {
  const config = mirrorConfig();
  if (!config) {
    throw new SourceError(
      MIRROR_SOURCE_LABEL,
      "UPSTREAM_UNREACHABLE",
      "The case-law mirror is not configured on this deployment (MIRROR_API_URL / MIRROR_API_TOKEN).",
      "Use the live court tools.",
    );
  }
  const response = await fetchUpstream(MIRROR_SOURCE_LABEL, `${config.url}${path}`, {
    headers: headers(config),
    timeoutMs,
    retry: false,
    // 400, 500 and 504 are answers about this one call (MirrorRefusal), read below.
    passStatus: (status) => status === 400 || status === 500 || status === 504,
  });
  // A 404 is an answer (no such decision), not the mirror being down.
  if (response.status === 404) return null;
  if (response.status === 400 || response.status === 500 || response.status === 504) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new MirrorRefusal(response.status, typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
  }
  // Every other 4xx but the locks (401, 403) and the rate limit (429) is about this call too — a query too
  // long for the URL (414) or its headers (431) — and must not pause the mirror for every account.
  if (response.status > 400 && response.status < 500 && ![401, 403, 429].includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw new MirrorRefusal(400, `HTTP ${response.status}`);
  }
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !type.includes("application/json")) {
    // Cloudflare Access answers a missing/wrong service token with its own
    // HTML login page (302/403) — say which lock refused, not "bad JSON".
    const why =
      response.status === 401
        ? "the API refused the bearer token (MIRROR_API_TOKEN)"
        : response.status === 403 || response.redirected || type.includes("text/html")
          ? "Cloudflare Access refused the request (MIRROR_CF_ACCESS_CLIENT_ID / _SECRET)"
          : `HTTP ${response.status}`;
    throw new SourceError(
      MIRROR_SOURCE_LABEL,
      "UPSTREAM_ERROR",
      `The case-law mirror did not answer: ${why}.`,
      "The live court tools still work; an admin switches the source per account on the Správa page.",
    );
  }
  return (await response.json()) as T;
}

export interface MirrorSearchParams {
  q?: string;
  caseNumber?: string;
  sources?: MirrorCourt[];
  from?: string;
  to?: string;
  categories?: string[];
  /** rozhodnuti.justice.cz court codes, any of them; with sources: ["justice"] only. */
  courtCodes?: string[];
  /** rozsudek | usneseni | nalez | stanovisko | jine */
  type?: string;
  /** Several forms at once. */
  types?: string[];
  regional?: boolean;
  sort?: "relevance" | "newest";
  /** With sort "newest": by the decision date (default) or by the day it was put on the web. */
  newestBy?: "decided" | "published";
  /** How bare words combine: every word (default), any word, the words as one phrase. */
  match?: "all" | "any" | "phrase";
  limit?: number;
  /** Hits to skip (paging). */
  offset?: number;
  /** The court's name, a substring (NS database: "Vrchní soud v Praze"). */
  court?: string;
  /** NSS index: nss | rozsireny | krajske | karne. */
  courtClass?: "nss" | "rozsireny" | "krajske" | "karne";
  /** Docket registry: "Afs", "Cdo". */
  registry?: string;
  /** Senát: "23" (of "23 Cdo 2474/2026"). */
  senate?: string;
  /** NSS oblast úpravy, a substring. */
  area?: string;
  publishedFrom?: string;
  publishedTo?: string;
  /** The decision's own spisová značka or ECLI (caseNumber also finds the decisions citing it). */
  ownCase?: string;
  /** ÚS: published in a Sbírka only. */
  inCollection?: boolean;
  /** A judge who decided it ("Šimáčková", "Kateřina Šimáčková"), and optionally in what role. */
  judge?: string;
  judgeRole?: "predseda" | "zpravodaj" | "samosoudce";
  /** How it came out, any of: vyhoveno, zamitnuto, odmitnuto, zastaveno, potvrzeno, zmeneno, zruseno, vina, zprosteni, jine. */
  outcomes?: string[];
  /** A cited provision: the act ("89/2012", "32016R0679") with an optional provision ("§ 2291"), or one citation the mirror reads ("čl. 6 GDPR"). */
  act?: string;
  provision?: string;
  cite?: string;
}

export interface MirrorHit {
  source: MirrorCourt;
  id: string;
  caseNumber: string | null;
  court: string | null;
  form: string | null;
  category: string | null;
  date: string | null;
  published: string | null;
  ecli: string | null;
  url: string;
  score: number;
  excerpt: string;
  highlights: Array<[number, number]>;
  inDissent?: boolean;
  /** Length of the text and how many mirrored decisions cite it — absent from an API that predates them. */
  chars?: number | null;
  citedBy?: number;
  /** How it came out, as outcome codes (absent or null: not known). */
  outcome?: string[] | null;
}

export interface MirrorSearchResult {
  hits: MirrorHit[];
  channel: "and" | "or" | "ident" | null;
  terms: string[];
  /** How many decisions pass the filters — given for a listing without words. */
  total?: number;
  /** Words in quotation marks were required as a phrase and nothing was loosened (absent from an API that predates it). */
  phrase?: boolean;
}

function searchQuery(params: MirrorSearchParams): URLSearchParams {
  const qs = new URLSearchParams();
  if (params.q?.trim()) qs.set("q", params.q.trim());
  if (params.caseNumber?.trim()) qs.set("case", params.caseNumber.trim());
  for (const source of params.sources ?? []) qs.append("source", source);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.categories?.length) qs.set("category", params.categories.join(","));
  if (params.courtCodes?.length) qs.set("court_code", params.courtCodes.join(","));
  const types = [...(params.types ?? []), ...(params.type ? [params.type] : [])];
  if (types.length) qs.set("type", [...new Set(types)].join(","));
  if (params.regional) qs.set("regional", "1");
  if (params.sort) qs.set("sort", params.sort);
  if (params.newestBy) qs.set("newest_by", params.newestBy);
  if (params.match && params.match !== "all") qs.set("match", params.match);
  qs.set("limit", String(Math.min(50, Math.max(1, params.limit ?? 20))));
  if (params.offset) qs.set("offset", String(Math.max(0, Math.floor(params.offset))));
  if (params.court?.trim()) qs.set("court", params.court.trim());
  if (params.courtClass) qs.set("court_class", params.courtClass);
  if (params.registry?.trim()) qs.set("registry", params.registry.trim());
  if (params.senate?.trim()) qs.set("senate", params.senate.trim());
  if (params.area?.trim()) qs.set("area", params.area.trim());
  if (params.publishedFrom) qs.set("published_from", params.publishedFrom);
  if (params.publishedTo) qs.set("published_to", params.publishedTo);
  if (params.ownCase?.trim()) qs.set("own_case", params.ownCase.trim());
  if (params.inCollection) qs.set("collection", "1");
  if (params.outcomes?.length) qs.set("outcome", params.outcomes.join(","));
  if (params.judge?.trim()) {
    qs.set("judge", params.judge.trim());
    if (params.judgeRole) qs.set("judge_role", params.judgeRole);
  }
  if (params.cite?.trim()) qs.set("cite", params.cite.trim());
  if (params.act?.trim()) qs.set("act", params.act.trim());
  if (params.provision?.trim()) qs.set("provision", params.provision.trim());
  return qs;
}

export async function searchMirror(params: MirrorSearchParams): Promise<MirrorSearchResult> {
  const result = await getJson<MirrorSearchResult>(`/v1/search?${searchQuery(params)}`, MIRROR_SEARCH_TIMEOUT_MS);
  return result ?? { hits: [], channel: null, terms: [] };
}

export interface MirrorDecision {
  source: MirrorCourt;
  id: string;
  caseNumber: string | null;
  caseNumbers: string[];
  court: string | null;
  form: string | null;
  category: string | null;
  date: string | null;
  published: string | null;
  ecli: string | null;
  legalSentence: string | null;
  url: string;
  goneAt: string | null;
  /** Who cites it, by court (page 1 of the API's answer; absent from an API that predates it). */
  citedBy?: MirrorCitedBySummary;
  /** Who decided it, the presiding judge first (absent from an API that predates it). */
  judges?: MirrorJudge[];
  /** How it came out (absent or null: unknown), with the court's own label where it gives one. */
  outcome?: { codes: string[]; label: string | null } | null;
  /** The chain of instances: what it reviews and who reviewed it (absent when the mirror knows of neither). */
  instances?: MirrorInstances;
  /**
   * Its parts, numbered paragraphs and headings as the mirror stores them — offsets into `text`. For the
   * obecné soudy they come from the court's own fields, which the text alone no longer shows. Null before
   * they are derived, and when the text did not come whole (the offsets would not fit it).
   */
  structure?: Structure | null;
  /** The whole text, every page joined; null = the mirror has no text. */
  text: string | null;
}

export interface MirrorJudge {
  /** "Jan Novák"; with resolved false the záhlaví's declined form as written. */
  name: string;
  role: "predseda" | "samosoudce" | "clen";
  rapporteur: boolean;
  resolved: boolean;
}

/** "Jan Novák (předseda); Eva Malá (zpravodajka); Petr Svoboda" — the bench on one line. */
export function judgesLine(judges: MirrorJudge[]): string {
  return judges
    .map((j) => {
      // "Nováková", and the declined "Novákové" / "Novákovou" of a name kept as the záhlaví wrote it.
      const woman = /(?:á|é|ou)$/u.test(j.name);
      const roles = [
        j.role === "predseda" ? (woman ? "předsedkyně" : "předseda") : j.role === "samosoudce" ? (woman ? "samosoudkyně" : "samosoudce") : null,
        j.rapporteur ? (woman ? "zpravodajka" : "zpravodaj") : null,
      ].filter(Boolean);
      return `${j.name}${j.resolved ? "" : " [tvar ze záhlaví]"}${roles.length ? ` (${roles.join(", ")})` : ""}`;
    })
    .join("; ");
}

const OUTCOME_NAMES: Record<string, string> = {
  vyhoveno: "vyhověno",
  zamitnuto: "zamítnuto",
  odmitnuto: "odmítnuto",
  zastaveno: "řízení zastaveno",
  potvrzeno: "potvrzeno",
  zmeneno: "změněno",
  zruseno: "zrušeno",
  vina: "uznání viny",
  zprosteni: "zproštění",
  jine: "jiný výsledek",
};

/** "zrušeno, odmítnuto (soud uvádí: zrušeno a vráceno)" — the outcome on one line. */
export function outcomeLine(outcome: { codes: string[]; label: string | null }): string {
  const names = outcomeNames(outcome.codes);
  // justice.cz labels are the same codes in capitals; only a label that says more is shown.
  const own = outcome.label && !/^[A-Z_, ]+$/.test(outcome.label) && outcome.label.toLowerCase() !== names ? ` (soud uvádí: ${outcome.label})` : "";
  return `${names}${own}`;
}

/** A decision of the chain of instances as the mirror holds it. */
export interface MirrorInstanceDecision {
  source: MirrorCourt;
  id: string;
  caseNumber: string | null;
  court: string | null;
  date: string | null;
  form: string | null;
  url: string;
  outcome: string[] | null;
}

export interface MirrorInstances {
  /** What the decision reviews, corrects or completes; `decisions` empty = the mirror does not hold it. */
  contested: Array<{
    reference: string;
    court: string;
    date: string | null;
    kind: string | null;
    relation: "prezkum" | "oprava" | "doplneni" | "predchozi";
    decisions: MirrorInstanceDecision[];
  }>;
  /** The decisions that review, correct or complete it, oldest first. */
  reviewedBy: Array<MirrorInstanceDecision & { relation: "prezkum" | "oprava" | "doplneni" | "predchozi" }>;
}

/** "zrušeno, odmítnuto" — outcome codes in Czech. */
export function outcomeNames(codes: string[]): string {
  return codes.map((code) => OUTCOME_NAMES[code] ?? code).join(", ");
}

export interface MirrorCitedBySummary {
  total: number;
  bySource: Partial<Record<MirrorCourt, number>>;
  /** Of them: stanoviska, plenum ÚS, velký senát NS, rozšířený senát NSS — less those naming it in an odlišné stanovisko only. */
  top: number;
  /** Of them: decisions that name it in their odlišné stanovisko only (absent from an API that predates it). */
  dissentOnly?: number;
}

interface DecisionPageJson extends Omit<MirrorDecision, "text"> {
  text: { text: string; page: number; total_pages: number; total_chars?: number } | null;
}

/** One decision with its whole text (the API pages it by 45k; the pages are fetched in parallel). */
export async function getMirrorDecision(source: MirrorCourt, id: string): Promise<MirrorDecision | null> {
  const base = `/v1/decisions/${source}/${encodeURIComponent(id)}`;
  const first = await getJson<DecisionPageJson>(base, MIRROR_READ_TIMEOUT_MS);
  if (!first) return null;
  const { text: firstPage, ...meta } = first;
  if (!firstPage) return { ...meta, text: null };
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, firstPage.total_pages - 1) }, (_, i) =>
      getJson<DecisionPageJson>(`${base}?page=${i + 2}`, MIRROR_READ_TIMEOUT_MS),
    ),
  );
  const text = [firstPage.text, ...rest.map((page) => page?.text?.text ?? "")].join("");
  // The stored offsets count from the start of the whole text: with a page missing they would point elsewhere.
  const whole = typeof firstPage.total_chars === "number" ? text.length === firstPage.total_chars : rest.every((page) => page?.text);
  return { ...meta, structure: whole ? (meta.structure ?? null) : null, text };
}

/** One decision as the links name it (GET /v1/decisions/:source/:id/citations). */
export interface MirrorLinkedDecision {
  source: MirrorCourt;
  id: string;
  caseNumber: string | null;
  court: string | null;
  form: string | null;
  date: string | null;
  /** Given by /v1/by-case (absent from an API that predates them, and from citation links). */
  chars?: number | null;
  citedBy?: number;
  outcome?: string[] | null;
}

export interface MirrorCitations {
  /** Decisions of another court carrying the same spisová značka (absent when none, and from an API that predates it). */
  sameCaseNumber?: { total: number; decisions: MirrorLinkedDecision[] };
  /** What the decision cites: each cited sp. zn. / ECLI with the mirrored decisions carrying it (none = a court the mirror does not hold). */
  cites: Array<{ key: string; display: string; mentions: number; firstAt: number; decisions: MirrorLinkedDecision[] }>;
  /** Who cites it; `total` counts all, `hits` is the page asked for. bySource, top, order and the excerpts are absent from an API that predates them (then newest first). */
  citedBy: {
    total: number;
    bySource?: Partial<Record<MirrorCourt, number>>;
    top?: number;
    /** How many of `total` name it in their odlišné stanovisko only; such a hit carries dissentOnly (both absent from an API that predates them). */
    dissentOnly?: number;
    order?: "newest" | "courts";
    hits: Array<MirrorLinkedDecision & { mentions: number; excerpt?: string; dissentOnly?: boolean }>;
  };
}

/** The decisions carrying `caseNumber` (sp. zn. or ECLI) as their own — exact, newest first. */
export async function mirrorDecisionsByCase(caseNumber: string, sources?: MirrorCourt[]): Promise<MirrorLinkedDecision[]> {
  const qs = new URLSearchParams({ case: caseNumber.trim() });
  for (const court of sources ?? []) qs.append("source", court);
  const result = await getJson<{ decisions: MirrorLinkedDecision[] }>(`/v1/by-case?${qs}`, MIRROR_READ_TIMEOUT_MS);
  return result?.decisions ?? [];
}

/** The citation links of one decision; null = the mirror does not hold it. */
export async function getMirrorCitations(
  source: MirrorCourt,
  id: string,
  options: { limit?: number; offset?: number; citedBySources?: MirrorCourt[]; order?: "newest" | "courts" } = {},
): Promise<MirrorCitations | null> {
  const qs = new URLSearchParams();
  if (options.order) qs.set("order", options.order);
  qs.set("limit", String(Math.min(100, Math.max(1, options.limit ?? 20))));
  if (options.offset) qs.set("offset", String(Math.max(0, options.offset)));
  for (const court of options.citedBySources ?? []) qs.append("source", court);
  return getJson<MirrorCitations>(`/v1/decisions/${source}/${encodeURIComponent(id)}/citations?${qs}`, MIRROR_READ_TIMEOUT_MS);
}

export interface MirrorProvisionHit {
  source: MirrorCourt;
  id: string;
  caseNumber: string | null;
  court: string | null;
  form: string | null;
  category: string | null;
  date: string | null;
  url: string;
  /** How often the decision names the provision. */
  mentions: number;
  /** The text around the first citation of it. */
  excerpt: string;
  citedBy?: number;
  chars?: number | null;
  outcome?: string[] | null;
}

export interface MirrorProvisionResult {
  act: string;
  provision: string;
  total: number;
  /** Absent from an API that predates the order: newest first. */
  sortedBy?: "newest" | "cited";
  hits: MirrorProvisionHit[];
}

/**
 * The decisions citing one provision (GET /v1/provisions): `act` as "89/2012",
 * `provision` as the user writes it ("§ 2291 odst. 2"). A citation the API
 * cannot parse is a SourceError (HTTP 400) — the caller tells the model.
 */
export async function mirrorProvisions(
  params: (
    | { act: string; provision: string }
    /** A whole citation the API reads itself: "čl. 6 odst. 1 GDPR", "čl. 17 směrnice 2004/48/ES", "§ 2291 o. z.". */
    | { cite: string }
  ) & {
    sources?: MirrorCourt[];
    categories?: string[];
    from?: string;
    to?: string;
    sort?: "newest" | "cited";
    limit?: number;
    offset?: number;
  },
): Promise<MirrorProvisionResult> {
  const qs = new URLSearchParams("cite" in params ? { cite: params.cite.trim() } : { act: params.act.trim(), provision: params.provision.trim() });
  for (const court of params.sources ?? []) qs.append("source", court);
  if (params.categories?.length) qs.set("category", params.categories.join(","));
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.sort) qs.set("sort", params.sort);
  qs.set("limit", String(Math.min(50, Math.max(1, params.limit ?? 20))));
  if (params.offset) qs.set("offset", String(Math.max(0, params.offset)));
  const result = await getJson<MirrorProvisionResult>(`/v1/provisions?${qs}`, MIRROR_SEARCH_TIMEOUT_MS);
  return result ?? { act: "act" in params ? params.act : "", provision: "provision" in params ? params.provision : "", total: 0, hits: [] };
}

// ── Guidance documents (metodiky a stanoviska úřadů) — /v1/guidance/* ─────────────────────

export type { GuidanceContents, GuidanceDoc, GuidancePartRead, GuidanceSearchResult, GuidanceSourceSummary };

export interface GuidanceSearchParams {
  query?: string;
  sources?: string[];
  area?: string;
  docType?: string;
  lang?: string;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  offset?: number;
}

export async function searchMirrorGuidance(params: GuidanceSearchParams): Promise<GuidanceSearchResult> {
  const qs = new URLSearchParams();
  if (params.query?.trim()) qs.set("q", params.query.trim());
  for (const source of params.sources ?? []) qs.append("source", source);
  if (params.area) qs.set("area", params.area);
  if (params.docType?.trim()) qs.set("type", params.docType.trim());
  if (params.lang) qs.set("lang", params.lang);
  if (params.dateFrom) qs.set("from", params.dateFrom);
  if (params.dateTo) qs.set("to", params.dateTo);
  qs.set("limit", String(params.limit ?? 10));
  if (params.offset) qs.set("offset", String(params.offset));
  return (await getJson<GuidanceSearchResult>(`/v1/guidance/search?${qs}`, MIRROR_SEARCH_TIMEOUT_MS)) ?? { total: 0, relaxed: false, hits: [] };
}

/** What the library holds, per source. */
export async function mirrorGuidanceSources(): Promise<GuidanceSourceSummary[]> {
  return (await getJson<{ sources: GuidanceSourceSummary[] }>("/v1/guidance/sources", MIRROR_READ_TIMEOUT_MS))?.sources ?? [];
}

/** A document with its parts; null = the library does not hold it. */
export async function getMirrorGuidanceDoc(id: string): Promise<GuidanceDoc | null> {
  return getJson<GuidanceDoc>(`/v1/guidance/docs/${encodeURIComponent(id)}`, MIRROR_READ_TIMEOUT_MS);
}

/** The contents of a publication of topics, or of the chapter `under` names; null = the library does not hold the document. */
export async function mirrorGuidanceContents(id: string, under?: string): Promise<GuidanceContents | null> {
  const query = under ? `?${new URLSearchParams({ under }).toString()}` : "";
  return getJson<GuidanceContents>(`/v1/guidance/docs/${encodeURIComponent(id)}/contents${query}`, MIRROR_READ_TIMEOUT_MS);
}

/** One part: its outline, or text by section, by pages or from the start; null = no such part. */
export async function readMirrorGuidancePart(part: string, options: { section?: string; pages?: string; page?: number; outline?: boolean } = {}): Promise<GuidancePartRead | null> {
  const qs = new URLSearchParams();
  if (options.section) qs.set("section", options.section);
  if (options.pages) qs.set("pages", options.pages);
  if (options.page && options.page > 1) qs.set("page", String(options.page));
  if (options.outline) qs.set("outline", "1");
  const query = qs.toString();
  return getJson<GuidancePartRead>(`/v1/guidance/parts/${encodeURIComponent(part)}${query ? `?${query}` : ""}`, MIRROR_READ_TIMEOUT_MS);
}

// ── Czech legislation (e-Sbírka) — /v1/esbirka/*, in the JSON shapes of e-Sbírka's REST API ─────

/**
 * One read of the e-Sbírka copy: the path after /v1/esbirka (built by
 * src/sources/esbirka.ts from the REST request it stands in for). The JSON as
 * e-Sbírka's API would answer it, or null when the copy does not hold it.
 */
export async function getMirrorEsbirka(path: string, search = false): Promise<unknown | null> {
  return getJson<unknown>(`/v1/esbirka${path}`, search ? MIRROR_SEARCH_TIMEOUT_MS : MIRROR_READ_TIMEOUT_MS);
}

// ── Sněmovní tisky (psp.cz) — /v1/psp/*, in the shapes src/sources/psp.ts reads the site in ─────

/** A historie.sqw / tiskt.sqw page as psp.cz served it (status 404 kept as such), or null when the copy does not hold it. */
export async function getMirrorPspPage(url: string): Promise<{ status: number; html: string | null } | null> {
  return getJson(`/v1/psp/page?${new URLSearchParams({ url })}`, MIRROR_READ_TIMEOUT_MS);
}

export type MirrorPspDocument =
  | { url: string; format: string; text: string; pdf?: { pages: number; range: [number, number]; warnings: string[] } }
  | { error: { kind: string; message: string; hint: string } };

/** An attached file's text (a PDF by the pages asked, at most 60), its refusal, or null when the copy does not hold it. */
export async function getMirrorPspDocument(id: number, range: [number, number]): Promise<MirrorPspDocument | null> {
  return getJson(`/v1/psp/documents/${id}?from=${range[0]}&to=${range[1]}`, MIRROR_READ_TIMEOUT_MS);
}

export interface MirrorPspSearchParams {
  query?: string;
  number?: number;
  part?: number;
  act?: string;
  period: number;
  types?: string[];
  onlyPending?: boolean;
  needed: number;
}

export interface MirrorPspSearchResult {
  total: number;
  hits: Array<{ period: number; number: number; part: number; title: string; cells: string[]; url: string }>;
}

/** Tisky as the site's search lists them, from the copy. */
export async function searchMirrorPsp(params: MirrorPspSearchParams): Promise<MirrorPspSearchResult | null> {
  const qs = new URLSearchParams({ period: String(params.period), needed: String(params.needed) });
  if (params.query?.trim()) qs.set("q", params.query.trim());
  if (params.number !== undefined) qs.set("number", String(params.number));
  if (params.part !== undefined) qs.set("part", String(params.part));
  if (params.act?.trim()) qs.set("act", params.act.trim());
  if (params.types?.length) qs.set("types", params.types.join(","));
  if (params.onlyPending) qs.set("pending", "1");
  return getJson(`/v1/psp/search?${qs}`, MIRROR_SEARCH_TIMEOUT_MS);
}

// ── Government materials (ODok / eKLEP catalogue) — /v1/odok/* ─────

export type { OdokMaterial, OdokMaterialSummary, OdokTiskLink } from "@/src/mirror/api/odok";

export interface MirrorOdokSearchParams {
  query?: string;
  types?: string[];
  statuses?: string[];
  author?: string;
  act?: string;
  openOn?: string;
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

/** The catalogue searched; null when the mirror is not configured. */
export async function searchMirrorOdok(params: MirrorOdokSearchParams): Promise<{ total: number; hits: OdokMaterialSummary[] } | null> {
  const qs = new URLSearchParams({ limit: String(params.limit), offset: String(params.offset) });
  if (params.query?.trim()) qs.set("q", params.query.trim());
  if (params.types?.length) qs.set("type", params.types.join(","));
  if (params.statuses?.length) qs.set("status", params.statuses.join(","));
  if (params.author?.trim()) qs.set("author", params.author.trim());
  if (params.act?.trim()) qs.set("act", params.act.trim());
  if (params.openOn) qs.set("open", params.openOn);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  return getJson(`/v1/odok/search?${qs}`, MIRROR_SEARCH_TIMEOUT_MS);
}

/** One material of the catalogue; null when the catalogue does not hold it. */
export async function getMirrorOdokMaterial(pid: string): Promise<OdokMaterial | null> {
  return getJson(`/v1/odok/materials/${encodeURIComponent(pid)}`, MIRROR_READ_TIMEOUT_MS);
}

/** The government materials of one sněmovní tisk. */
export async function mirrorOdokForTisk(period: number, number: number): Promise<OdokMaterialSummary[]> {
  return (await getJson<{ materials: OdokMaterialSummary[] }>(`/v1/odok/tisk?period=${period}&number=${number}`, MIRROR_READ_TIMEOUT_MS))?.materials ?? [];
}

interface NightlyCopyJson {
  lastRun?: { finishedAt?: string | null; error?: string | null } | null;
  completeAt?: string | null;
}

export interface MirrorStatusJson {
  asOf: string;
  sources?: Array<{
    source: string;
    decisions?: number;
    newestDecidedOn?: string | null;
    lastRun?: { mode?: string; finishedAt?: string | null; error?: string | null } | null;
    /** The nightly sync by itself, without the reindex runs after it. Absent on a mirror older than the field. */
    lastSync?: { finishedAt?: string | null; error?: string | null; completeAt?: string | null } | null;
  }>;
  /** The nightly copies of e-Sbírka, the Chamber's tisky and ODok: how the last run ended, when one last ended whole. */
  esbirka?: NightlyCopyJson;
  psp?: NightlyCopyJson;
  odok?: NightlyCopyJson;
  /** The guidance sources with their last finished weekly run. Absent on a mirror older than the field. */
  guidance?: Array<{
    source: string;
    docs?: number;
    lastRun?: { finishedAt?: string | null; docs?: number; changed?: number; failed?: number; complete?: boolean; error?: string | null } | null;
  }>;
  [key: string]: unknown;
}

export async function mirrorApiStatus(): Promise<MirrorStatusJson | null> {
  // The status page asks even while paused: it is how the operator sees why.
  return getJson<MirrorStatusJson>("/v1/status", 8_000, { probe: true });
}

/** The excerpt with its matches marked «…» (the API sends char ranges). */
export function markedExcerpt(hit: Pick<MirrorHit, "excerpt" | "highlights">): string {
  const ranges = [...(hit.highlights ?? [])].sort((a, b) => b[0] - a[0]);
  let text = hit.excerpt;
  for (const [start, end] of ranges) {
    if (start < 0 || end > text.length || start >= end) continue;
    text = `${text.slice(0, start)}«${text.slice(start, end)}»${text.slice(end)}`;
  }
  return text.replace(/\s+/g, " ").trim();
}
