import type { McpServer } from "@modelcontextprotocol/server";
import { CALL_BUDGET_MS, callStartedAt, runWithCallClock } from "@/src/sources/shared/clock";
import { registerPing } from "./ping";
import { registerProbe } from "./probe";
import { registerGuide } from "./guide";
import { registerEsbirka } from "./esbirka";
import { registerNs } from "./ns";
import { registerNalus } from "./nalus";
import { registerNss } from "./nss";
import { registerCzCaselaw } from "./cz-caselaw";
import { registerCaselawGet } from "./caselaw-get";
import { registerCitations } from "./citations";
import { registerGuidance } from "./guidance";
import { registerCuria } from "./curia";
import { registerEurlex } from "./eurlex";
import { registerPsp } from "./psp";
import { registerOdok } from "./odok";
import { registerSkPredpisy } from "./sk-predpisy";
import { registerSkLp } from "./sk-lp";
import { registerSkJudikatura } from "./sk-judikatura";
import { registerJustice } from "./justice";
import { registerInfosoud } from "./infosoud";
import { registerDoctrine } from "./doctrine";
import { registerFiles } from "./files";
import { registerZotero } from "./zotero";
import { zoteroConfigured } from "@/src/zotero/config";
import { HIDDEN_FROM_CHATGPT, PROBE_TOOL, isSearchTool, withoutProbeHints, readsOfficialSource, styled, type DescriptionStyle } from "../guide-hint";
import { GATED_SECTIONS, sourcesFor, type GatedSource } from "./guide";
import { withInvocationStatus } from "../tool-status";
import { trackToolCall } from "../usage";
import { admitToolCall, dailyLimitRefusal } from "../daily-limit";
import { mirrorConfigured, withMirrorAccount } from "@/src/sources/mirror";
import { callerFromCtx } from "../caller";
import { MIRROR_TOOLS, type FallbackWhy, type MirrorAnswer } from "./mirror-route";
import { mirrorOnlyRefusal, mirrorOnlySet } from "./decided";
import { withMirrorRoute } from "@/src/sources/shared/mirror-route";

/**
 * Every tool the server exposes. To add one: create `./<name>.ts` exporting a
 * `register<Name>(server)` function and append it here.
 *
 * Two sources are deliberately NOT covered, and no code for them is kept:
 * EUIPO eSearchCLW, whose legal notices reserve and opt out of
 * "text or data mining, web scraping or similar reproductions … by any means,
 * including bots" outside scientific research — volume-agnostic, so even a few
 * interactive queries a day sit outside it (the EUIPO Guidelines are read into
 * the mirror since 2026-12-17 on the operator's explicit instruction, who
 * holds that reading covered by the research purpose — docs/development.md);
 * and ÚPV (isdv.upv.gov.cz), which
 * drops TCP connections from datacenter IPs, verified live from fra1. Clients
 * for both used to sit here dormant; they were unreachable code aging against
 * sites nobody was checking, so they went. Git history has them if either
 * source ever opens up, but by then they would want rewriting anyway.
 * InfoSoud was left out with them until 2026-12: the message "Požadavek
 * nebude zpracován. Vypadá jako odeslán robotem." turned out to be the web
 * form's own reaction to the Enter key, not the server's — the JSON API
 * behind the page answers plainly (./infosoud.ts).
 */
const registrars: Array<(server: McpServer) => void> = [
  registerPing,
  registerProbe,
  registerGuide,
  registerEsbirka,
  registerNs,
  registerNalus,
  registerNss,
  registerCzCaselaw,
  registerCaselawGet,
  registerCitations,
  registerJustice,
  registerInfosoud,
  registerCuria,
  registerEurlex,
  registerPsp,
  // ODok / eKLEP (Úřad vlády): the government's stage of a bill — catalogue in the mirror, versions and files live.
  registerOdok,
  // Slovensko (slov-lex.sk): předpisy, legislativní proces, judikatura — docs/research/slovlex.md.
  registerSkPredpisy,
  registerSkLp,
  registerSkJudikatura,
  registerDoctrine,
  // Metodiky a stanoviska úřadů (EDPB, ÚOOÚ, ÚPV, ÚPV SR, NÚKIB, NBÚ SR) — kept in the mirror, src/mirror/guidance.
  registerGuidance,
  // Vlastní zdroje — the user's own uploads; gated per call (registration does no I/O).
  registerFiles,
];

type ToolConfig = Record<string, unknown> & { outputSchema?: unknown };
type ToolResult = Record<string, unknown> & { structuredContent?: unknown };
type ToolHandler = (...args: unknown[]) => Promise<ToolResult>;

/**
 * The whole invocation's budget. A call has a 60 s ceiling (the tools were
 * built for it on the former host and it stays; Cloudflare in front cuts any
 * request off at 100 s), and every upstream timeout is set per request:
 * chains of them add up past it (measured with every fetch hanging until its
 * own timeout: eurlex_search 61.5 s — a 30 s SPARQL POST retried at full
 * length; nss_search past page 1 ~71 s). A request cut off mid-stream — the
 * legacy transport has already answered 200 text/event-stream — leaves the
 * client a transport error with no text, no hint and none of the parts
 * that did finish. Answering at 54 s leaves the response time to be written
 * and flushed. Counted from the HTTP request's arrival (runWithCallClock in
 * the route), so the auth round trip counts too; outside it (tests,
 * scripts) from the handler's start. The clock lives in
 * src/sources/shared/clock.ts, where the per-source budgets read it too
 * (callDeadline) and so end before this boundary answers for them.
 */
export { CALL_BUDGET_MS, runWithCallClock };

function overBudget(name: string): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `${name}: no answer within the ${Math.round(CALL_BUDGET_MS / 1000)} s one call may take here (the deployment's hard limit is 60 s) — ` +
          "an upstream database is answering very slowly or not at all. Narrow the call (filters, a date range, fewer query variants or pages) and call again; " +
          "dawmain_probe_sources tells whether the source is down.",
      },
    ],
  };
}

/**
 * Bound one handler by what is left of the call's budget. The handler keeps
 * running in the background (nothing here can cancel its fetches) — the
 * point is that the model gets a text answer instead of a killed stream.
 */
async function withinBudget(name: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
  const left = callStartedAt() + CALL_BUDGET_MS - Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ToolResult>((resolve) => {
    timer = setTimeout(() => resolve(overBudget(name)), Math.max(0, left));
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Clients get the TEXT of every answer and nothing else. A result carrying
 * both halves is read differently by different clients: Claude Code hands
 * the model the structuredContent instead of the text (measured — the ping's
 * pretty-printed text arrived as compact JSON), so every hint that lives only
 * in the text (the justice.cz date window, continuation, variant failures)
 * never reached the model, and the JSON cost 14–160 % more tokens than the
 * curated text. Stripping here, at the one registration boundary, keeps the
 * handlers' structured output as their internal, unit-tested contract while
 * every client reads the same text. outputSchema goes with it: the spec
 * requires structuredContent wherever one is declared. Every handler is also
 * bounded by the call's budget here (CALL_BUDGET_MS).
 */
/**
 * The case-law tools (MIRROR_TOOLS) read the home mirror for EVERY caller
 * wherever the deployment has one configured (MIRROR_API_URL + token):
 * every search is answered from the mirror. The live tool answers only what
 * the mirror does not have — a decision or značka it does not hold (new, or a
 * gap of the sync: logged as "mirror miss"), the CJEU, a filter whose data it
 * does not hold yet — and an outage, with the reason in front (liveNote). An
 * input error is said by the mirror route itself, nobody is asked. There is no
 * per-account switch any more (removed 11/2026). Every other tool, and a
 * deployment without the mirror, goes straight to the live handler.
 */
/** Whose share of the mirror a call spends: the signed-in account, else the kind of caller. */
function mirrorAccountOf(ctx: unknown): string {
  const caller = callerFromCtx(ctx);
  return caller.kind === "user" ? caller.userId : caller.kind;
}

async function routed(name: string, handler: ToolHandler, args: unknown[]): Promise<ToolResult> {
  const readByRead = READ_BY_READ.find(([prefix]) => name.startsWith(prefix));
  if (readByRead && mirrorConfigured()) return readByReadRouted(name, handler, args, readByRead[1]);
  const viaMirror = MIRROR_TOOLS[name];
  // Filters only the mirror can answer: the live court would ignore them and answer unfiltered.
  const mirrorOnly = name in MIRROR_TOOLS ? mirrorOnlySet(args[0]) : [];
  if (!viaMirror || !mirrorConfigured()) return mirrorOnly.length ? mirrorOnlyRefusal(mirrorOnly, "this deployment has no mirror") : handler(...args);
  let answer: MirrorAnswer;
  try {
    // The live tool is handed along for what the mirror does not hold (the CJEU lane of caselaw_search).
    answer = await viaMirror((args[0] ?? {}) as Record<string, unknown>, (liveArgs) => handler(liveArgs, ...args.slice(1)));
  } catch (error) {
    answer = { fallback: `the Dawmain database failed (${error instanceof Error ? error.message : String(error)})`, why: "outage" };
  }
  if (!("fallback" in answer)) return answer;
  if (mirrorOnly.length) return mirrorOnlyRefusal(mirrorOnly, answer.fallback);
  // A decision the mirror should hold and does not is a gap of its sync: logged to be fixed.
  if (answer.why === "missing") console.warn(`mirror miss ${name}: ${answer.fallback}`);
  const live = await handler(...args);
  const content = Array.isArray(live.content) ? (live.content as Array<{ type: string; text?: string }>) : [];
  return { ...live, content: [{ type: "text", text: liveNote(answer, live.isError === true) }, ...content] };
}

/**
 * The e-Sbírka, psp.cz and ODok tools read the Dawmain database's copy first, read
 * by read (src/sources/esbirka.ts, src/sources/psp.ts): the live source
 * answers only what the copy does not hold, or everything while it does not
 * answer. Why it was asked heads the answer, as for the courts.
 */
const READ_BY_READ: ReadonlyArray<[prefix: string, live: string]> = [
  ["esbirka_", "e-Sbírka"],
  ["psp_", "psp.cz"],
  ["odok_", "the ODok portal"],
];

async function readByReadRouted(name: string, handler: ToolHandler, args: unknown[], live: string): Promise<ToolResult> {
  const { result, route } = await withMirrorRoute(() => handler(...args));
  if (!route.fallbacks.length) return result;
  const [first] = route.fallbacks;
  if (first.why === "missing") console.warn(`mirror miss ${name}: ${route.fallbacks.map((f) => f.reason).join("; ")}`);
  const fallback = route.fallbacks.map((f) => f.reason).join("; ");
  const content = Array.isArray(result.content) ? (result.content as Array<{ type: string; text?: string }>) : [];
  return {
    ...result,
    content: [{ type: "text", text: liveNote({ fallback, why: first.why }, result.isError === true, live) }, ...content],
  };
}

/** The line in front of a live answer: why the court was asked, and whether it answered. Pure — exported for the tests. */
export function liveNote(answer: { fallback: string; why: FallbackWhy }, failed: boolean, live = "the court"): string {
  const asked = failed ? `asked ${live} instead — it did not answer either:` : `answered live from ${live}.`;
  const why = answer.fallback.charAt(0).toUpperCase() + answer.fallback.slice(1);
  return `[${why}${answer.why === "missing" ? " (new, or not mirrored yet)" : ""} — ${asked}]`;
}

/**
 * The tool's title repeated as annotations.title. The spec allows the title
 * in both places; the Claude connector directory reads the annotation one
 * (its review flags every tool without it), older clients the top-level one.
 * Copied at this boundary so no tool file has to restate its title. Pure.
 */
export function withAnnotationTitle<T extends { title?: unknown; annotations?: unknown }>(config: T): T {
  if (typeof config.title !== "string") return config;
  const annotations = (config.annotations ?? {}) as Record<string, unknown>;
  if (typeof annotations.title === "string") return config;
  return { ...config, annotations: { title: config.title, ...annotations } };
}

/** The search tool a research opens an own source with. */
const OWN_SEARCH: Record<GatedSource, string> = { files: "files_search", zotero: "zotero_search", ukaz: "doctrine_search" };

/**
 * The last line of a search answer for an account that has own sources
 * (Vlastní soubory, Zotero, UKAŽ), or null for one that has none. Pure.
 *
 * Most accounts have none of the three, and a model that does not know calls
 * all of them in every research, to be refused three times. dawmain_guide
 * says which the account has in its first lines — but ChatGPT reads its
 * manual from the plugin's skill, the same text for every account, and a
 * Claude that skipped the manual for a quick question never saw the note.
 * The server knows the caller on every call, so the searches of the official
 * sources say it themselves: one line, and only where there is something to
 * say. Without it the model is told to leave those tools alone.
 */
export function ownSourcesLine(off: readonly GatedSource[]): string | null {
  const on = (Object.keys(GATED_SECTIONS) as GatedSource[]).filter((source) => !off.includes(source));
  if (!on.length) return null;
  const named = on.map((source) => `${GATED_SECTIONS[source].label.replace(/\s*\(.*\)$/, "")} (${OWN_SEARCH[source]})`).join(", ");
  return `[Own sources on this account: ${named} — search ${on.length > 1 ? "them" : "it"} too, in your next turn.]`;
}

/** Whether `name` is a search of an official source: the answers that carry the own-sources line. */
export function carriesOwnSourcesLine(name: string): boolean {
  return isSearchTool(name) && readsOfficialSource(name) && !name.startsWith("sk_");
}

/** The own-sources line for this call, looked up while the tool runs (one lookup a minute per account, shared with the sources' own gates); null where none belongs. */
function ownSourcesFor(name: string, ctx: unknown): Promise<string | null> | null {
  if (!carriesOwnSourcesLine(name)) return null;
  // The answer itself matters more than the line: a failed lookup leaves it out.
  return sourcesFor(ctx).then(
    (sources) => ownSourcesLine(sources.off),
    () => null,
  );
}

/** The result with the line as its last text; an error, or a result without a line, as it is. */
export async function withOwnSources(result: ToolResult, pending: Promise<string | null> | null): Promise<ToolResult> {
  if (!pending || result.isError || !Array.isArray(result.content)) return result;
  const line = await pending;
  return line ? { ...result, content: [...result.content, { type: "text", text: line }] } : result;
}

/** The result with withoutProbeHints applied to its text items. Pure. */
export function withoutProbeHintsIn(result: ToolResult): ToolResult {
  if (!Array.isArray(result.content) || !JSON.stringify(result.content).includes(PROBE_TOOL)) return result;
  return {
    ...result,
    content: result.content.map((item) =>
      item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string"
        ? { ...item, text: withoutProbeHints((item as { text: string }).text).trimEnd() }
        : item,
    ),
  };
}

function textOnly(server: McpServer, style: DescriptionStyle): McpServer {
  return {
    registerTool(name: string, config: ToolConfig, handler: ToolHandler) {
      const { outputSchema: _structured, ...bare } = config;
      const described = withAnnotationTitle(styled(name, bare, style));
      // ChatGPT alone reads the status lines it shows while a tool runs (../tool-status.ts).
      const rest = style === "hinted" ? withInvocationStatus(name, described) : described;
      // A method call on the real server — registerTool relies on `this`.
      return (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool(
        name,
        rest,
        async (...args: unknown[]) => {
          // args[1] is the request ctx (the caller's identity). An account over its daily limit is
          // answered here, before anything upstream is asked (src/mcp/daily-limit.ts) — not counted.
          if (!(await admitToolCall(name, args[1]))) return dailyLimitRefusal();
          // Counted once per call that runs, whatever its outcome.
          void trackToolCall(name, args[1]);
          // One line per call in the service log: how long the request waited before the tool started
          // (auth, the transport's handshake) and how long the tool took. "It is slow" could not be
          // placed without it — the sources answer in under a second, yet a call takes seconds end to end.
          const startedAt = Date.now();
          const waited = startedAt - callStartedAt();
          // Every tool's requests to the mirror (caselaw_citations too) count against the account's share of its connections.
          const ownSources = ownSourcesFor(name, args[1]);
          const { structuredContent: _dropped, ...answered } = await withinBudget(name, () =>
            withMirrorAccount(mirrorAccountOf(args[1]), () => routed(name, handler, args)),
          );
          const owned = await withOwnSources(answered, ownSources);
          // ChatGPT's list has no dawmain_probe_sources: its answers do not send it there (../guide-hint.ts).
          const result = style === "hinted" && HIDDEN_FROM_CHATGPT.includes(PROBE_TOOL) ? withoutProbeHintsIn(owned) : owned;
          console.info(`mcp tool ${name}: ${Date.now() - startedAt} ms (waited ${waited} ms before it)${result.isError ? " error" : ""}`);
          return result;
        },
      );
    },
  } as unknown as McpServer;
}

type Registration = [name: string, config: Record<string, unknown>, handler: ToolHandler];

/**
 * The text-only registrations, recorded once per zotero flag. mcp-handler
 * builds a new McpServer for every HTTP request (the SDK's stateless model) —
 * initialize, notifications/initialized, tools/list and each tools/call —
 * and re-running every register* function rebuilt all tools' zod input and
 * output schemas each time: ~20 ms of CPU per request (measured, 29 tools),
 * on an event loop the server shares between concurrent requests, against
 * ~2.5 ms for replaying the recorded ones. Safe because the register
 * functions do nothing but call registerTool with constant configs (env is
 * read only inside handlers), and the SDK never mutates the config or schema
 * objects it is handed.
 */
const recorded = new Map<string, Registration[]>();

function registrations(zotero: boolean, style: DescriptionStyle): Registration[] {
  const key = `${zotero}:${style}`;
  let list = recorded.get(key);
  if (!list) {
    const acc: Registration[] = [];
    const recorder = textOnly({
      registerTool: (name: string, config: Record<string, unknown>, handler: ToolHandler) =>
        void acc.push([name, config, handler]),
    } as unknown as McpServer, style);
    for (const register of registrars) register(recorder);
    if (zotero) registerZotero(recorder);
    // ChatGPT reads its manual from the plugin's skill: dawmain_guide is not in its list (../guide-hint.ts).
    list = style === "hinted" ? acc.filter(([name]) => !HIDDEN_FROM_CHATGPT.includes(name)) : acc;
    recorded.set(key, list);
  }
  return list;
}

/**
 * `zotero`: whether to offer the zotero_* tools (the user's own cloud Zotero
 * library — read, plus zotero_save that only creates — gated per call like
 * files_*). Only a deployment with the Zotero OAuth app and
 * CREDENTIALS_SECRET can connect a library at all;
 * elsewhere the tools stay out of tools/list, as their lines stay out of the
 * server instructions (buildInstructions in src/mcp/server.ts).
 * `style`: the wording of the descriptions (src/mcp/guide-hint.ts) — "plain"
 * unless the caller is ChatGPT.
 */
export function registerAllTools(
  server: McpServer,
  opts: { zotero: boolean; style?: DescriptionStyle } = { zotero: zoteroConfigured() },
): void {
  for (const [name, config, handler] of registrations(opts.zotero, opts.style ?? "plain")) {
    // A method call on the real server — registerTool relies on `this`.
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool(name, config, handler);
  }
}
