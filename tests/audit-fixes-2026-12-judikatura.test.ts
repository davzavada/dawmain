import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { Db } from "@/src/mirror/db/client";
import { saveDecision } from "@/src/mirror/db/store";
import { createMirrorApi } from "@/src/mirror/api/server";
import type { DecisionRecord } from "@/src/mirror/types";
import { quotedAsPhrase } from "@/src/mcp/tools/justice";
import { MIRROR_TOOLS, citedByLine } from "@/src/mcp/tools/mirror-route";
import { decisionPageStarts, readDecision } from "@/src/mcp/tools/reading";
import { resetMirrorBreaker } from "@/src/sources/mirror";
import { DOC_PAGE_CHARS, pageStarts } from "@/src/sources/shared/text";

/**
 * Case-law fixes of the pre-launch audit (12/2026), items 1, 7 and 12: a
 * "quoted phrase" is searched as a phrase and says so, the citator tells a
 * mention in an odlišné stanovisko from the court's own, us_search does not
 * call its newest hits "the best", and a decision's long header comes once.
 * The statement a quoted query puts to the index is pinned in
 * tests/mirror-boolean.test.ts, the citator's text in tests/citations-tool.test.ts.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function textOf(answer: unknown): string {
  expect(answer).not.toHaveProperty("fallback");
  return (answer as { content: Array<{ text: string }> }).content[0].text;
}

const HIT = {
  source: "ns",
  id: "AB01",
  caseNumber: "27 Cdo 1/2020",
  court: "Nejvyšší soud",
  form: "rozsudek",
  category: null,
  date: "2020-05-05",
  published: null,
  ecli: null,
  url: "https://rozhodnuti.nsoud.cz/x",
  score: 1,
  excerpt: "pravidlo podnikatelského úsudku",
  highlights: [],
};

describe("the mirror route (MCP side)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv("MIRROR_API_URL", "https://mirror.test/");
    vi.stubEnv("MIRROR_API_TOKEN", "t0ken");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    resetMirrorBreaker();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("item 1 — a quoted phrase", () => {
    it("an empty answer to a phrase says it was searched exactly and not loosened — never 'broaden the query'", async () => {
      fetchMock.mockImplementation(async () => json({ hits: [], channel: "and", terms: [], phrase: true }));
      const out = textOf(await MIRROR_TOOLS.ns_search({ query: '"pravidlo podnikatelského úsudku"' }));
      expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("q")).toBe('"pravidlo podnikatelského úsudku"');
      expect(out).toContain('No decision in the mirror holds the "phrase" in quotation marks');
      expect(out).toContain("the search was NOT loosened to the separate words");
      expect(out).not.toContain("broaden the query");
      const wide = textOf(await MIRROR_TOOLS.caselaw_search({ query: '"pravidlo podnikatelského úsudku"', sources: ["ns", "us"] }));
      expect(wide).toContain("the search was NOT loosened to the separate words");
    });

    it("hits of a phrase carry one line saying how it was read; a mirror that does not say so is not spoken for", async () => {
      fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [], phrase: true }));
      const out = textOf(await MIRROR_TOOLS.ns_search({ query: '"pravidlo podnikatelského úsudku" jednatel' }));
      expect(out).toContain("NS: 1\nWords in quotation marks were searched as a phrase — side by side, in that order, in any inflection — with the query's other words beside it; nothing was loosened to the separate words.");
      const wide = textOf(await MIRROR_TOOLS.caselaw_search({ query: '"pravidlo podnikatelského úsudku"', sources: ["ns", "us"] }));
      expect(wide.match(/Words in quotation marks were searched as a phrase/g)).toHaveLength(1);
      // An API deployed before the fix answers without `phrase`: the old lines, no claim.
      fetchMock.mockImplementation(async () => json({ hits: [], channel: "or", terms: [] }));
      const old = textOf(await MIRROR_TOOLS.ns_search({ query: '"pravidlo podnikatelského úsudku"' }));
      expect(old).toContain("No hits in the mirror — broaden the query or add variants.");
      expect(old).not.toContain("quotation marks");
    });

    it("the live obecné soudy are asked for a wholly quoted query in their phrase mode; anything else goes as written", () => {
      expect(quotedAsPhrase('"smluvní pokuta"', "all_words")).toEqual({ query: "smluvní pokuta", match: "phrase" });
      expect(quotedAsPhrase(" „smluvní pokuta“ ", "all_words")).toEqual({ query: "smluvní pokuta", match: "phrase" });
      expect(quotedAsPhrase('"smluvní pokuta" moderace', "all_words")).toEqual({ query: '"smluvní pokuta" moderace', match: "all_words" });
      expect(quotedAsPhrase('"smluvní" "pokuta"', "all_words")).toEqual({ query: '"smluvní" "pokuta"', match: "all_words" });
      expect(quotedAsPhrase('"smluvní pokuta"', "any_word")).toEqual({ query: '"smluvní pokuta"', match: "any_word" });
      expect(quotedAsPhrase("smluvní pokuta", "all_words")).toEqual({ query: "smluvní pokuta", match: "all_words" });
      expect(quotedAsPhrase('""', "all_words")).toEqual({ query: '""', match: "all_words" });
      expect(quotedAsPhrase(undefined, "all_words")).toEqual({ query: undefined, match: "all_words" });
    });
  });

  describe("item 7b — us_search with words", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ ...HIT, source: "us", id: `I-${i + 1}-20_1`, caseNumber: `I. ÚS ${i + 1}/20`, court: "Ústavní soud" }));

    it("ordered by date (the schema's default) it says so, and names the call that ranks — not 'the best 20'", async () => {
      fetchMock.mockImplementation(async () => json({ hits: twenty, channel: "and", terms: [] }));
      const out = textOf(await MIRROR_TOOLS.us_search({ query: "zajišťovací příkaz", sort: "date", page: 0 }));
      expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("sort")).toBe("newest");
      expect(out).toContain('US: the newest 20 of the decisions that match — by date, NOT by relevance (sort: "relevance" puts the best match first');
      expect(out).not.toContain("the best 20");
      // A short list makes no claim of rank either.
      fetchMock.mockImplementation(async () => json({ hits: twenty.slice(0, 3), channel: "and", terms: [] }));
      expect(textOf(await MIRROR_TOOLS.us_search({ query: "zajišťovací příkaz", sort: "date", page: 0 }))).toContain('US: 3, newest first (sort: "relevance" ranks them)');
    });

    it("by relevance — asked for at the ÚS, the only order of the other courts — the best N stay the best N", async () => {
      fetchMock.mockImplementation(async () => json({ hits: twenty, channel: "and", terms: [] }));
      const ranked = textOf(await MIRROR_TOOLS.us_search({ query: "zajišťovací příkaz", sort: "relevance", page: 0 }));
      expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("sort")).toBe("relevance");
      expect(ranked).toContain("US: the best 20 (there may be more");
      const ns = textOf(await MIRROR_TOOLS.ns_search({ query: "zajišťovací příkaz" }));
      expect(ns).toContain("NS: the best 20 (there may be more");
    });
  });

  describe("item 12 — the header of a decision", () => {
    // Lines without a blank one between them: the answer is header, blank line, text, blank line, hint.
    const body = Array.from({ length: 1400 }, (_, i) => `${i + 1}. Odstavec odůvodnění číslo ${i + 1} o daňovém řízení a zajišťovacím příkazu.`).join("\n");
    const sentence = `Zajišťovací příkaz ${"je předběžným opatřením, které musí obstát v testu proporcionality. ".repeat(40)}`.trim();
    const decision = (legalSentence: string | null) => ({
      source: "us",
      id: "III-808-22_1",
      caseNumber: "III. ÚS 808/22",
      caseNumbers: ["III. ÚS 808/22"],
      court: "Ústavní soud",
      form: "nalez",
      category: null,
      date: "2023-01-17",
      published: null,
      ecli: "ECLI:CZ:US:2023:3.US.808.22.1",
      legalSentence,
      url: "https://nalus.usoud.cz/x",
      goneAt: null,
      citedBy: { total: 5, bySource: { us: 5 }, top: 0 },
      text: { text: body, page: 1, total_pages: 1 },
    });
    const read = async (args: Record<string, unknown>) => textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "us", id: "III-808-22_1", page: 1, ...args }));
    const SHORT = "Spisová značka: III. ÚS 808/22 — Ústavní soud, 2023-01-17 — Odkaz: https://nalus.usoud.cz/x";

    it("page 1 of a plain read has the whole header with the právní věta; a later page, find, paragraphs and outline one line", async () => {
      expect(body.length).toBeGreaterThan(DOC_PAGE_CHARS);
      expect(sentence.length).toBeGreaterThan(2_000);
      fetchMock.mockImplementation(async () => json(decision(sentence)));
      const first = await read({});
      expect(first).toContain(`Právní věta: ${sentence}`);
      expect(first).toContain("Soud: Ústavní soud");
      expect(first).toContain("Citováno: 5×");
      expect(first).not.toContain("Short header");
      for (const args of [{ page: 2 }, { find: "proporcionality" }, { find: "odstavec" }, { paragraphs: "20" }, { outline: true }]) {
        const out = await read(args);
        const label = JSON.stringify(args);
        expect(out, label).toContain(SHORT);
        expect(out, label).not.toContain(sentence);
        expect(out, label).not.toContain("Soud: Ústavní soud");
        expect(out, label).not.toContain("Citováno:");
        // A client that starts here still learns where the whole header is.
        expect(out, label).toMatch(/\(Short header\. The full one — .* comes with page: 1 alone, without find, paragraphs or outline\.\)/);
      }
      // One bod: the answer is the bod and a short header, not the bod under two thousand characters of header.
      const bod = await read({ paragraphs: "20" });
      expect(bod).toContain("20. Odstavec odůvodnění číslo 20");
      expect(bod.length).toBeLessThan(900);
    });

    it("the outline gives the start of the právní věta and says where the whole of it is", async () => {
      fetchMock.mockImplementation(async () => json(decision(sentence)));
      const outline = await read({ outline: true });
      const line = outline.split("\n").find((l) => l.startsWith("Právní věta"))!;
      const shown = /^Právní věta \(first (\d+) of (\d+) characters — whole in the header of page: 1\): (.*)…$/.exec(line)!;
      expect(shown).not.toBeNull();
      expect(Number(shown[2])).toBe(sentence.length);
      expect(shown[3].length).toBe(Number(shown[1]));
      expect(shown[3].length).toBeLessThanOrEqual(600);
      expect(sentence.startsWith(shown[3])).toBe(true);
      // A short one is given whole, without the note.
      fetchMock.mockImplementation(async () => json(decision("Krátká právní věta.")));
      expect(await read({ outline: true })).toContain("\nPrávní věta: Krátká právní věta.\n");
    });

    it("the právní věta counts into page 1's limit, and the pages still join to the text", async () => {
      const long = "Velmi dlouhá právní věta o zajišťovacím příkazu. ".repeat(560).trim();
      expect(long.length).toBeGreaterThan(25_000);
      fetchMock.mockImplementation(async () => json(decision(long)));
      // The text between the header's blank line and the continuation hint (a page may end in a line break).
      const pageText = (out: string) => out.slice(out.indexOf("\n\n") + 2).replace(/\n\n\(page \d+\/\d+ — continue[^]*$/, "");
      const first = await read({});
      expect(first).toContain(`Právní věta: ${long}`);
      const one = pageText(first);
      // It was a full page under the věta: 45 000 characters of text and 27 000 of header in one answer.
      expect(one.length + long.length).toBeLessThanOrEqual(DOC_PAGE_CHARS);
      const total = Number(/\(page 1\/(\d+) — continue/.exec(first)![1]);
      const rest: string[] = [];
      for (let page = 2; page <= total; page++) rest.push(pageText(await read({ page })));
      expect(rest.every((text) => text.length <= DOC_PAGE_CHARS)).toBe(true);
      expect([one, ...rest].join("")).toBe(body);
      const past = (await MIRROR_TOOLS.caselaw_get_decision({ source: "us", id: "III-808-22_1", page: total + 1 })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(past.isError).toBe(true);
      expect(past.content[0].text).toContain(`This decision has ${total} pages only`);
      // The outline counts the same pages.
      expect(await read({ outline: true })).toContain(`${total} pages`);
      // Without a právní věta the pages are the plain ones.
      fetchMock.mockImplementation(async () => json(decision(null)));
      expect(pageText(await read({}))).toBe(body.slice(0, pageStarts(body)[1]));
    });

    it("decisionPageStarts: page 1 shorter by the header, never below a fifth of a page; no header, the plain pages", () => {
      expect(decisionPageStarts(body)).toEqual(pageStarts(body));
      expect(decisionPageStarts("krátký text", 30_000)).toEqual([0]);
      const starts = decisionPageStarts(body, 30_000);
      expect(starts[1]).toBeLessThanOrEqual(DOC_PAGE_CHARS - 30_000);
      expect(starts[1]).toBeGreaterThan((DOC_PAGE_CHARS - 30_000) * 0.8);
      expect(starts[2] - starts[1]).toBeLessThanOrEqual(DOC_PAGE_CHARS);
      // A header longer than the page itself still leaves page 1 a fifth of a page of text.
      const floor = decisionPageStarts(body, 80_000)[1];
      expect(floor).toBeLessThanOrEqual(DOC_PAGE_CHARS / 5);
      expect(floor).toBeGreaterThan(DOC_PAGE_CHARS / 5 * 0.8);
      const view = readDecision(body, { page: 2, headChars: 30_000 });
      expect(view).toMatchObject({ mode: "page", page: 2, total_pages: starts.length, has_more: starts.length > 2 });
      expect(view.text).toBe(body.slice(starts[1], starts[2]));
    });
  });

  it("item 7a — the header's citing line says how many name the decision in an odlišné stanovisko only", () => {
    expect(citedByLine({ total: 12, bySource: { nss: 12 }, top: 1, dissentOnly: 2 }, "nss", "7")).toBe(
      "Citováno: 12× (NSS 12; of them 1 stanovisko / plénum ÚS / velký senát NS / rozšířený senát NSS; 2 of the 12 only in an odlišné stanovisko) → caselaw_citations source: nss, id: 7",
    );
    expect(citedByLine({ total: 12, bySource: { nss: 12 }, top: 0 }, "nss", "7")).toBe("Citováno: 12× (NSS 12) → caselaw_citations source: nss, id: 7");
  });
});

// ── item 7a: the citator over the real schema (PGlite) ───────────────────────

interface Migrator {
  migrate(
    client: { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> },
    options?: { dir?: string; rlsCheck?: boolean; log?: (line: string) => void },
  ): Promise<unknown>;
}

describe("item 7a — a decision named in an odlišné stanovisko only (mirror API)", () => {
  const TOKEN = "t".repeat(40);
  let pg: PGlite;
  let app: Hono;
  const get = async (url: string) => (await app.request(url, { headers: { authorization: `Bearer ${TOKEN}` } })).json();

  const record = (o: Partial<DecisionRecord>): DecisionRecord => ({
    source: "us",
    sourceId: "x",
    url: "https://nalus.usoud.cz/Search/GetText.aspx?sz=x",
    court: "Ústavní soud",
    caseNumber: null,
    caseNumbers: [],
    decisionType: "nalez",
    decidedOn: "2021-01-01",
    legalSentence: null,
    ecli: null,
    publishedOn: null,
    parserVersion: 2,
    text: null,
    ...o,
  });
  const reasoning = "Obecné soudy porušily právo stěžovatele na spravedlivý proces, když nepřihlédly k námitce promlčení. ".repeat(70);
  const dissent = (mention: string) => `\n\nOdlišné stanovisko soudce Jana Nováka\n\n${"Nesouhlasím s většinou pléna, promlčení nenastalo. ".repeat(80)}${mention}`;
  const CITE = "Většina přehlédla nález sp. zn. IV. ÚS 296/24, podle něhož se promlčení posuzuje jinak.";

  beforeAll(async () => {
    pg = await PGlite.create();
    const m = (await import(/* @vite-ignore */ path.resolve(__dirname, "..", "scripts", "db-migrate.mjs"))) as Migrator;
    await m.migrate(
      {
        async query(text, params) {
          if (params) return (await pg.query(text, params)) as { rows: Record<string, unknown>[] };
          const results = await pg.exec(text);
          return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
        },
      },
      { dir: path.resolve(__dirname, "..", "src", "mirror", "db", "migrations"), rlsCheck: false, log: () => undefined },
    );
    const db: Db = {
      query: (text, params) => pg.query(text, params) as never,
      transaction: (fn) => pg.transaction((tx) => fn({ query: (text, params) => tx.query(text, params) as never })),
    };
    const save = (o: Partial<DecisionRecord> & { body: string }) => saveDecision(db, record({ ...o, caseNumbers: [o.caseNumber as string], text: { body: o.body, source: "us:gettext-hidden" } }));
    await save({ sourceId: "4-296-24_1", caseNumber: "IV. ÚS 296/24", decidedOn: "2020-01-01", body: "Ústavní soud rozhodl o promlčení. Výrok a odůvodnění nálezu." });
    // The plenum, whose dissenting judge alone names the nález — the newest of the three.
    await save({ sourceId: "Pl-5-21_1", caseNumber: "Pl. ÚS 5/21", decidedOn: "2022-01-01", body: `Plénum Ústavního soudu rozhodlo takto. ${reasoning}${dissent(CITE)}` });
    // The plenum naming it in its own reasoning — and again in the dissent.
    await save({ sourceId: "Pl-7-21_1", caseNumber: "Pl. ÚS 7/21", decidedOn: "2021-03-01", body: `Plénum vychází z nálezu sp. zn. IV. ÚS 296/24. ${reasoning}${dissent(CITE)}` });
    // A senate's usnesení naming it in its reasoning; no dissent at all.
    await save({ sourceId: "1-10-21_1", caseNumber: "I. ÚS 10/21", decisionType: "usneseni", decidedOn: "2021-06-01", body: `Stěžovatel odkazuje na nález sp. zn. IV. ÚS 296/24 o promlčení. ${reasoning}` });
    app = createMirrorApi({ db, token: TOKEN });
  });
  afterAll(async () => {
    await pg.close();
  });

  it("the fixture is what it says: the plenary nález's first mention starts inside its odlišné stanovisko", async () => {
    const { rows } = await pg.query<{ source_id: string; first_at: number; dissent_at: number | null }>(
      `SELECT d.source_id, c.first_at, (SELECT min(x.char_start) FROM mirror.decision_dissent x WHERE x.decision_id = d.id) AS dissent_at
       FROM mirror.decision_citation c JOIN mirror.decision d ON d.id = c.citing_id WHERE c.key = 'sz:4us296-2024'`,
    );
    const of = (id: string) => rows.find((r) => r.source_id === id)!;
    expect(of("Pl-5-21_1").first_at).toBeGreaterThanOrEqual(of("Pl-5-21_1").dissent_at as number);
    expect(of("Pl-7-21_1").first_at).toBeLessThan(of("Pl-7-21_1").dissent_at as number);
    expect(of("1-10-21_1").dissent_at).toBeNull();
  });

  it("it is marked, left out of the 'top' count and listed after the citations in the reasoning — in either order", async () => {
    const byCourts = (await get("/v1/decisions/us/4-296-24_1/citations?order=courts")).citedBy;
    // Two plenary nálezy cite it, one of them in a dissent alone: one took it up, not two.
    expect(byCourts).toMatchObject({ total: 3, bySource: { us: 3 }, top: 1, dissentOnly: 1 });
    expect(byCourts.hits.map((h: { id: string }) => h.id)).toEqual(["Pl-7-21_1", "1-10-21_1", "Pl-5-21_1"]);
    expect(byCourts.hits.map((h: { dissentOnly?: boolean }) => h.dissentOnly)).toEqual([undefined, undefined, true]);
    // Newest first: the newest of them is the dissent-only one, and still comes last.
    const newest = (await get("/v1/decisions/us/4-296-24_1/citations")).citedBy;
    expect(newest.hits.map((h: { id: string }) => h.id)).toEqual(["1-10-21_1", "Pl-7-21_1", "Pl-5-21_1"]);
    // Paging keeps that order.
    const second = (await get("/v1/decisions/us/4-296-24_1/citations?order=courts&limit=1&offset=2")).citedBy;
    expect(second.hits.map((h: { id: string }) => h.id)).toEqual(["Pl-5-21_1"]);
    // The summary in the decision's own header counts the same.
    expect((await get("/v1/decisions/us/4-296-24_1")).citedBy).toMatchObject({ total: 3, top: 1, dissentOnly: 1 });
  });
});
