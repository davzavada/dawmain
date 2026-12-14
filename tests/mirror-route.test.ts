import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIRROR_TOOLS } from "@/src/mcp/tools/mirror-route";
import { JUSTICE_COURT_CODES } from "@/src/sources/justice";
import {
  markedExcerpt,
  MIRROR_ACCOUNT_SLOTS,
  MIRROR_SLOT_WAIT_MS,
  mirrorApiStatus,
  mirrorConfig,
  MirrorRefusal,
  mirrorProvisions,
  resetMirrorBreaker,
  searchMirror,
  withMirrorAccount,
} from "@/src/sources/mirror";

const HIT = {
  source: "ns",
  id: "CD001AB3CD24B0BFC12582390057DA50",
  caseNumber: "7 Tdo 1517/2017",
  court: "Nejvyšší soud",
  form: "usneseni",
  category: "C",
  date: "2017-12-13",
  published: null,
  ecli: null,
  url: "https://rozhodnuti.nsoud.cz/x",
  score: 1,
  excerpt: "o náhradě újmy",
  highlights: [[2, 9]],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("MIRROR_API_URL", "https://mirror.test/");
  vi.stubEnv("MIRROR_API_TOKEN", "t0ken");
  vi.stubEnv("MIRROR_CF_ACCESS_CLIENT_ID", "id");
  vi.stubEnv("MIRROR_CF_ACCESS_CLIENT_SECRET", "secret");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  resetMirrorBreaker();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function textOf(answer: unknown): string {
  expect(answer).not.toHaveProperty("fallback");
  return (answer as { content: Array<{ text: string }> }).content[0].text;
}

describe("mirror client", () => {
  it("needs both URL and token; sends the Access pair only when complete", () => {
    expect(mirrorConfig({ MIRROR_API_URL: "https://x" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(mirrorConfig({ MIRROR_API_URL: "https://x/", MIRROR_API_TOKEN: "t", MIRROR_CF_ACCESS_CLIENT_ID: "a" } as unknown as NodeJS.ProcessEnv)).toEqual({
      url: "https://x",
      token: "t",
    });
  });

  it("briefExcerpt: one line around the first match, cut at words", async () => {
    const { briefExcerpt } = await import("@/src/mcp/tools/mirror-route");
    expect(briefExcerpt({ excerpt: "o náhradě újmy", highlights: [[2, 9]] })).toBe("o «náhradě» újmy");
    const long = `${"úvodní slova ".repeat(40)}výpověď z nájmu bytu ${"další text ".repeat(40)}`;
    const at = long.indexOf("výpověď");
    const brief = briefExcerpt({ excerpt: long, highlights: [[at, at + 7]] });
    expect(brief.length).toBeLessThanOrEqual(222);
    expect(brief).toContain("«výpověď» z nájmu bytu");
    expect(brief.startsWith("…")).toBe(true);
    expect(brief.endsWith("…")).toBe(true);
  });

  it("briefExcerpt: the stretch with the most different query words, not the first marked one", async () => {
    const { briefExcerpt } = await import("@/src/mcp/tools/mirror-route");
    // The parties' addresses come first ("bytem" = residing at); the passage on the question sits further on.
    const head = "žalobců a) R. R., b) T. R., všech bytem XY, zastoupených advokátem se sídlem v Podbořanech, ";
    const filler = "proti žalované o určení neplatnosti a o zaplacení částky s příslušenstvím, o dovolání žalobců proti rozsudku krajského soudu ".repeat(3);
    const passage = "výpověď z nájmu bytu pro neplacení nájemného je oprávněná";
    const excerpt = `${head}${filler}${passage} a dále`;
    const mark = (word: string, from = 0): [number, number] => [excerpt.indexOf(word, from), excerpt.indexOf(word, from) + word.length];
    const at = excerpt.indexOf(passage);
    const brief = briefExcerpt({ excerpt, highlights: [mark("bytem"), mark("výpověď", at), mark("nájmu", at), mark("bytu", at), mark("nájemného", at)] });
    expect(brief).toContain("«výpověď» z «nájmu» «bytu» pro neplacení «nájemného»");
    expect(brief).not.toContain("«bytem»");
  });

  it("courtLabel, sizeNote, citedByLine: what a line says beside the značka", async () => {
    const { courtLabel, sizeNote, citedByLine, citedByCourts } = await import("@/src/mcp/tools/mirror-route");
    expect(courtLabel({ source: "ns", court: "Nejvyšší soud" })).toBeNull();
    expect(courtLabel({ source: "us", court: "Ústavní soud – plénum" })).toBeNull();
    expect(courtLabel({ source: "nss", court: "Nejvyšší správní soud (tříčlenný senát NSS)" })).toBeNull();
    expect(courtLabel({ source: "nss", court: "Nejvyšší správní soud (7členný RS NSS)" })).toBe("rozšířený senát");
    expect(courtLabel({ source: "nss", court: "Krajský soud v Brně" })).toBe("Krajský soud v Brně");
    expect(courtLabel({ source: "justice", court: "Okresní soud v Kolíně" })).toBe("Okresní soud v Kolíně");
    expect(sizeNote(12_000)).toBe("1 str.");
    expect(sizeNote(45_000)).toBe("1 str.");
    expect(sizeNote(100_000)).toBe("~3 str.");
    expect(sizeNote(null)).toBeNull();
    expect(sizeNote(undefined)).toBeNull();
    expect(citedByCourts({ justice: 32, ns: 4, us: 1 })).toBe("ÚS 1, NS 4, obecné soudy 32");
    expect(citedByLine({ total: 37, bySource: { justice: 32, ns: 4, us: 1 }, top: 1 }, "ns", "AB")).toBe(
      "Citováno: 37× (ÚS 1, NS 4, obecné soudy 32; of them 1 stanovisko / plénum ÚS / velký senát NS / rozšířený senát NSS) → caselaw_citations source: ns, id: AB",
    );
    expect(citedByLine({ total: 0, bySource: {}, top: 0 }, "ns", "AB")).toContain("necituje");
  });

  it("instanceLines: the chain of instances, each decision with the call that reads it", async () => {
    const { instanceLines } = await import("@/src/mcp/tools/mirror-route");
    const held = { source: "justice" as const, id: "ks-1", caseNumber: "27 Co 183/2022", court: "Krajský soud v Praze", date: "2022-09-15", form: "rozsudek", url: "https://x/ks-1", outcome: ["potvrzeno"] };
    expect(
      instanceLines({
        contested: [
          { reference: "27 Co 183/2022-120", court: "Krajský soud v Praze", date: "2022-09-15", kind: "rozsudek", relation: "prezkum", decisions: [held] },
          { reference: "9 C 56/2022-79", court: "Okresní soud v Kolíně", date: null, kind: null, relation: "oprava", decisions: [] },
        ],
        reviewedBy: [
          { source: "ns", id: "AB12", caseNumber: "33 Cdo 100/2023", court: "Nejvyšší soud", date: "2023-05-10", form: "usneseni", url: "https://x/ns", outcome: ["odmitnuto"], relation: "prezkum" },
          { source: "us", id: "II-1-24_1", caseNumber: "II. ÚS 1/24", court: "Ústavní soud – II. senát", date: "2024-02-01", form: "nalez", url: "https://x/us", outcome: ["vyhoveno", "zruseno"], relation: "prezkum" },
          { source: "justice", id: "os-3", caseNumber: "9 C 56/2022", court: "Okresní soud v Kolíně", date: "2022-04-20", form: "usneseni", url: "https://x/os", outcome: ["jine"], relation: "oprava" },
        ],
      }),
    ).toEqual([
      "Napadené rozhodnutí: rozsudek, Krajský soud v Praze, 2022-09-15, č. j. 27 Co 183/2022-120 → caselaw_get_decision source: justice, id: ks-1",
      "Opravuje: Okresní soud v Kolíně, č. j. 9 C 56/2022-79 (v zrcadle není)",
      "Přezkoumáno: [NS] 33 Cdo 100/2023 (usnesení, 2023-05-10), výsledek: odmítnuto → caselaw_get_decision source: ns, id: AB12",
      "Přezkoumáno: [US] II. ÚS 1/24 (nález, 2024-02-01), výsledek: vyhověno, zrušeno → caselaw_get_decision source: us, id: II-1-24_1",
      "Opraveno: [JUSTICE] 9 C 56/2022 (usnesení, 2022-04-20) — Okresní soud v Kolíně → caselaw_get_decision source: justice, id: os-3",
    ]);
    const many = Array.from({ length: 10 }, (_, i) => ({ reference: `1 C ${i + 1}/2020`, court: "Okresní soud v Kolíně", date: null, kind: null, relation: "prezkum" as const, decisions: [] }));
    expect(instanceLines({ contested: many, reviewedBy: [] })).toHaveLength(9);
    expect(instanceLines({ contested: many, reviewedBy: [] })[8]).toBe("… a dalších 2 napadených rozhodnutí");
  });

  it("a refused call (400, 504) is a MirrorRefusal and leaves the breaker shut", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "provision must be like par:2913/o1 or § 2913 odst. 1" }, 400));
    const refused = await mirrorProvisions({ act: "89/2012", provision: "???" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MirrorRefusal);
    expect((refused as MirrorRefusal).status).toBe(400);
    expect((refused as MirrorRefusal).message).toContain("provision must be like");
    fetchMock.mockResolvedValueOnce(json({ error: "query timed out" }, 504));
    expect(await mirrorProvisions({ act: "89/2012", provision: "§ 237" }).catch((error: unknown) => error)).toBeInstanceOf(MirrorRefusal);
    // The mirror is still asked: neither refusal paused it.
    fetchMock.mockResolvedValueOnce(json({ hits: [], channel: null, terms: [] }));
    await searchMirror({ q: "újma" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a 500 on one query is that call's failure, answered live; a 503 pauses the mirror", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "internal error" }, 500));
    const failed = await searchMirror({ q: "x", court: "Nejvyšší\u0000soud" }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(MirrorRefusal);
    expect((failed as MirrorRefusal).message).toContain("failed on this query (internal error)");
    fetchMock.mockResolvedValueOnce(json({ hits: [], channel: null, terms: [] }));
    await searchMirror({ q: "újma" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(new Response("", { status: 503 }));
    await searchMirror({ q: "újma" }).catch(() => null);
    expect(await searchMirror({ q: "újma" }).catch((error: unknown) => (error as Error).message)).toContain("paused");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("one account has at most 9 requests at the mirror; the next waits for one of them, another account does not", async () => {
    const answers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => answers.push(resolve)));
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    const first = Array.from({ length: MIRROR_ACCOUNT_SLOTS }, () => withMirrorAccount("user_a", () => mirrorApiStatus()));
    await settle();
    expect(answers).toHaveLength(MIRROR_ACCOUNT_SLOTS);
    const waiting = withMirrorAccount("user_a", () => mirrorApiStatus());
    const other = withMirrorAccount("user_b", () => mirrorApiStatus());
    await settle();
    expect(answers).toHaveLength(MIRROR_ACCOUNT_SLOTS + 1);
    answers[0](json({ ok: true }));
    await first[0];
    await settle();
    expect(answers).toHaveLength(MIRROR_ACCOUNT_SLOTS + 2);
    for (const answer of answers.slice(1)) answer(json({ ok: true }));
    await Promise.all([...first, waiting, other]);
  });

  it("refuses an account's request when none of its own ends in time — that call only, the mirror is not paused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
      for (let i = 0; i < MIRROR_ACCOUNT_SLOTS; i++) void withMirrorAccount("user_c", () => mirrorApiStatus()).catch(() => null);
      const late = withMirrorAccount("user_c", () => searchMirror({ q: "újma" })).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(MIRROR_SLOT_WAIT_MS + 10);
      const refused = await late;
      expect(refused).toBeInstanceOf(MirrorRefusal);
      expect((refused as MirrorRefusal).message).toContain(`already has ${MIRROR_ACCOUNT_SLOTS} mirror requests running`);
      fetchMock.mockImplementation(async () => json({ hits: [], channel: null, terms: [] }));
      await expect(withMirrorAccount("user_d", () => searchMirror({ q: "újma" }))).resolves.toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a query too long for the mirror (414, 431) is refused for that call only; 401 still pauses", async () => {
    for (const status of [414, 431]) {
      fetchMock.mockResolvedValueOnce(new Response("", { status }));
      const refused = await searchMirror({ q: "x".repeat(9_000) }).catch((error: unknown) => error);
      expect(refused, String(status)).toBeInstanceOf(MirrorRefusal);
      expect((refused as MirrorRefusal).message).toContain(`HTTP ${status}`);
    }
    fetchMock.mockResolvedValueOnce(json({ hits: [], channel: null, terms: [] }));
    await searchMirror({ q: "újma" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockResolvedValueOnce(json({ error: "unauthorized" }, 401));
    expect(await searchMirror({ q: "újma" }).catch((error: unknown) => error)).not.toBeInstanceOf(MirrorRefusal);
    expect(await searchMirror({ q: "újma" }).catch((error: unknown) => (error as Error).message)).toContain("paused");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("marks highlights", () => {
    expect(markedExcerpt({ excerpt: "o náhradě újmy", highlights: [[2, 9]] })).toBe("o «náhradě» újmy");
  });
});

describe("mirror routing", () => {
  it("caselaw_search: one request per court and variant, Access headers on each, ids in the live get_* form", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    const out = textOf(await MIRROR_TOOLS.caselaw_search({ queries: ["újma", "náhrada újmy"], per_source_limit: 2, read_top: 1 }));
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url.startsWith("https://mirror.test/v1/search?")).toBe(true);
    expect(init.headers).toMatchObject({ authorization: "Bearer t0ken", "cf-access-client-id": "id", "cf-access-client-secret": "secret" });
    expect(out).toContain("caselaw_get_decision source: ns, id: CD001AB3CD24B0BFC12582390057DA50");
    expect(out).toContain("«náhradě»");
  });

  it("a hit line: no court that goes without saying, the length and the citing count, the link under it, and the legend once", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [{ ...HIT, chars: 100_000, citedBy: 37 }], channel: "and", terms: [] }));
    const out = textOf(await MIRROR_TOOLS.ns_search({ query: "náhrada újmy" }));
    // The link that opens the decision rides under the hit: an answer names decisions it met only in a list, too.
    expect(out).toContain(
      "1. 7 Tdo 1517/2017 [C] (usnesení, 2017-12-13) · ~3 str. · cit. 37× → caselaw_get_decision source: ns, id: CD001AB3CD24B0BFC12582390057DA50\n   https://rozhodnuti.nsoud.cz/x\n   ",
    );
    expect(out).toContain("The address under a hit opens that decision");
    expect(out).not.toContain("— Nejvyšší soud");
    expect(out.match(/str\. = pages/g)).toHaveLength(1);
    // An API that predates the facts: the line simply has none.
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    expect(textOf(await MIRROR_TOOLS.ns_search({ query: "újma" }))).toContain("(usnesení, 2017-12-13) → caselaw_get_decision source: ns");
  });

  it("a hit line says how the case came out, so a dovolání rejected is told from a judgment set aside", async () => {
    const { outcomeNote } = await import("@/src/mcp/tools/mirror-route");
    expect(outcomeNote(["zruseno", "odmitnuto"])).toBe("zrušeno, odmítnuto");
    // Procedural, or nothing the rules read: no word rather than "jiný výsledek" on every eighth NS hit.
    expect(outcomeNote(["jine"])).toBeNull();
    expect(outcomeNote([])).toBeNull();
    expect(outcomeNote(null)).toBeNull();
    fetchMock.mockImplementation(async () => json({ hits: [{ ...HIT, chars: 100_000, citedBy: 37, outcome: ["odmitnuto"] }], channel: "and", terms: [] }));
    const out = textOf(await MIRROR_TOOLS.ns_search({ query: "náhrada újmy" }));
    expect(out).toContain("1. 7 Tdo 1517/2017 [C] (usnesení, 2017-12-13) · odmítnuto · ~3 str. · cit. 37× → caselaw_get_decision source: ns");
    expect(out).toContain("how the case came out, read from its výrok");
    // caselaw_search and a list by spisová značka carry it the same way.
    expect(textOf(await MIRROR_TOOLS.caselaw_search({ query: "újma", per_source_limit: 1 }))).toContain("(usnesení, 2017-12-13) · odmítnuto · ~3 str.");
    fetchMock.mockImplementation(async () =>
      json({ hits: [{ ...HIT, id: "AB", caseNumber: "26 Cdo 4249/2016", category: null, form: "rozsudek", date: "2017-01-18", chars: 5400, citedBy: 12, outcome: ["zruseno"] }], channel: "ident", terms: [], total: 1 }),
    );
    expect(textOf(await MIRROR_TOOLS.ns_search({ case_number: "26 Cdo 4249/2016" }))).toContain("(rozsudek, 2017-01-18) · zrušeno · 1 str. · cit. 12× →");
  });

  it("says when no decision held all the words of any variant, and when the list is full", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "or", terms: [] }));
    const loose = textOf(await MIRROR_TOOLS.caselaw_search({ query: "výpověď z nájmu bytu neplacení nájemného", per_source_limit: 1 }));
    expect(loose).toContain("✓ NS: the best 1 (there may be more — narrow rather than page) ⚠ no decision holds ALL the words");
    fetchMock.mockImplementation(async (url: string) => json({ hits: [HIT], channel: url.includes("q=%C3%BAjma") ? "and" : "or", terms: [] }));
    const mixed = textOf(await MIRROR_TOOLS.caselaw_search({ queries: ["újma", "náhrada nemajetkové újmy pozůstalých"], per_source_limit: 5 }));
    expect(mixed).toContain("✓ NS: 1 (per variant: 1 · 1 any-word)");
    expect(mixed).not.toContain("no decision holds ALL");
  });

  const PROVISION_HIT = {
    source: "ns",
    id: "ABAC1831AC9B92B5C125824E0041B784",
    caseNumber: "26 Cdo 4848/2016",
    court: "Nejvyšší soud",
    form: "rozsudek",
    category: "B",
    date: "2017-12-13",
    url: "https://rozhodnuti.nsoud.cz/y",
    mentions: 3,
    excerpt: "než je tomu u výpovědního důvodu podle § 2291 odst. 1, 2 o. z. (výpověď bez výpovědní doby)",
    citedBy: 37,
    chars: 20_000,
  };

  it("caselaw_search by provision: one request per court, the most cited first, no query needed", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      json({ act: "zak:89/2012", provision: "par:2291", total: url.includes("source=ns&") ? 412 : 0, sortedBy: "cited", hits: url.includes("source=ns&") ? [PROVISION_HIT] : [] }),
    );
    const out = textOf(await MIRROR_TOOLS.caselaw_search({ applies_act: "89/2012", applies_provision: "§ 2291", date_from: "2014-01-01" }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.every((url) => url.startsWith("https://mirror.test/v1/provisions?") && url.includes("sort=cited") && url.includes("from=2014-01-01"))).toBe(true);
    expect(urls.map((url) => new URL(url).searchParams.get("source")).sort()).toEqual(["ns", "nss", "us"]);
    expect(out).toContain("Decisions citing § 2291 of 89/2012 (decided 2014-01-01 – …):");
    expect(out).toContain("✓ NS: 412 decisions cite it — most cited first");
    expect(out).toContain(
      "1. [NS] 26 Cdo 4848/2016 [B] (rozsudek, 2017-12-13) · 1 str. · cit. 37× · names the provision 3× → caselaw_get_decision source: ns, id: ABAC1831AC9B92B5C125824E0041B784\n   https://rozhodnuti.nsoud.cz/y\n   …než je tomu u výpovědního důvodu podle § 2291",
    );
    expect(out).not.toContain("NOT applied");
  });

  it("caselaw_search: a provision WITH words narrows the search to the decisions citing it; half a pair and an unreadable § are input errors", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    const out = textOf(await MIRROR_TOOLS.caselaw_search({ query: "neplacení nájemného", applies_act: "89/2012", applies_provision: "2291", sources: ["ns"] }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    // One search: the words, with the cited provision as its filter — not a list of every citing decision.
    expect(url.pathname).toBe("/v1/search");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ q: "neplacení nájemného", act: "89/2012", provision: "§ 2291", source: "ns" });
    expect(out).toContain('"neplacení nájemného" — among the decisions citing § 2291 of 89/2012');
    expect(out).toContain("7 Tdo 1517/2017");
    // EU law by name goes as one citation the mirror reads.
    fetchMock.mockClear();
    textOf(await MIRROR_TOOLS.caselaw_search({ query: "oprávněný zájem", applies_act: "GDPR", applies_provision: "čl. 6", sources: ["nss"] }));
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("cite")).toBe("čl. 6 GDPR");
    fetchMock.mockClear();
    for (const args of [{ applies_act: "89/2012" }, { query: "nájem", applies_act: "89/2012" }]) {
      const half = (await MIRROR_TOOLS.caselaw_search(args)) as { isError?: boolean; content: Array<{ text: string }> };
      expect(half.isError).toBe(true);
      expect(half.content[0].text).toContain("go together");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async () => json({ error: "provision must be like par:2913/o1 or § 2913 odst. 1" }, 400));
    const bad = (await MIRROR_TOOLS.caselaw_search({ applies_act: "89/2012", applies_provision: "???" })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("provision must be like");
  });

  it("provisionRequest: Sbírka numbers and CELEX are ids, EU law and treaties by name go as a citation", async () => {
    const { provisionRequest } = await import("@/src/mcp/tools/mirror-route");
    expect(provisionRequest("89/2012", "2291")).toEqual({ act: "89/2012", provision: "§ 2291" });
    expect(provisionRequest(" 89/2012 Sb. ", "§ 2291 odst. 2")).toEqual({ act: "89/2012", provision: "§ 2291 odst. 2" });
    expect(provisionRequest("2/1993", "čl. 36")).toEqual({ act: "2/1993", provision: "čl. 36" });
    expect(provisionRequest("sm:12/2005", "3")).toEqual({ act: "sm:12/2005", provision: "čl. 3" });
    expect(provisionRequest("32016R0679", "6")).toEqual({ act: "eu:32016R0679", provision: "čl. 6" });
    expect(provisionRequest("eu:12016E/TXT", "článek 267")).toEqual({ act: "eu:12016E/TXT", provision: "čl. 267" });
    expect(provisionRequest("GDPR", "6 odst. 1 písm. f)")).toEqual({ cite: "čl. 6 odst. 1 písm. f) GDPR" });
    expect(provisionRequest("SFEU", "art. 267")).toEqual({ cite: "čl. 267 SFEU" });
    expect(provisionRequest("Listina EU", "čl. 47")).toEqual({ cite: "čl. 47 Listina EU" });
    expect(provisionRequest("směrnice 2004/48/ES", "8")).toEqual({ cite: "čl. 8 směrnice 2004/48/ES" });
    expect(provisionRequest("nařízení (EU) 2016/679", "čl. 6")).toEqual({ cite: "čl. 6 nařízení (EU) 2016/679" });
    // The parser reads the official form only: "(EU)" is added where the caller left it out.
    expect(provisionRequest("nařízení 2016/679", "čl. 6")).toEqual({ cite: "čl. 6 nařízení (EU) 2016/679" });
    expect(provisionRequest("směrnice 2016/1148", "14")).toEqual({ cite: "čl. 14 směrnice (EU) 2016/1148" });
    expect(provisionRequest("o. z.", "2291")).toEqual({ cite: "§ 2291 o. z." });
    // An EU number alone: never read as "act 2016 of the year 1148", and the kind cannot be guessed.
    expect(provisionRequest("2016/1148", "čl. 14")).toEqual(expect.stringContaining("does not say which act"));
    expect(provisionRequest("2016/679", "čl. 6")).toEqual(expect.stringContaining("nařízení (EU) 2016/679"));
  });

  it("caselaw_search by provision takes EU law by name: one citation for the mirror to read, the resolved act in the answer", async () => {
    fetchMock.mockImplementation(async () => json({ act: "eu:32016R0679", provision: "cl:6", total: 12, sortedBy: "cited", hits: [{ ...PROVISION_HIT, source: "nss", id: "7", caseNumber: "1 As 1/2020", court: "Nejvyšší správní soud" }] }));
    const out = textOf(await MIRROR_TOOLS.caselaw_search({ applies_act: "GDPR", applies_provision: "čl. 6", sources: ["nss"] }));
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get("cite")).toBe("čl. 6 GDPR");
    expect(url.searchParams.has("act")).toBe(false);
    expect(out).toContain("Decisions citing čl. 6 GDPR (CELEX 32016R0679):");
    expect(out).toContain("caselaw_get_decision source: nss, id: 7");
    // include_eu beside a provision: the CJEU is not in the index — said, not dropped silently.
    expect(out).not.toContain("SDEU");
    expect(textOf(await MIRROR_TOOLS.caselaw_search({ applies_act: "GDPR", applies_provision: "čl. 6", sources: ["nss", "sdeu"] }))).toContain(
      "SDEU: not searched by provision",
    );
    fetchMock.mockClear();
    const refused = (await MIRROR_TOOLS.caselaw_search({ applies_act: "2016/1148", applies_provision: "čl. 14" })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("does not say which act");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caselaw_search by provision: a count that runs out of time is asked again newest first", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("sort=cited") ? json({ error: "query timed out" }, 504) : json({ act: "a", provision: "p", total: 90_000, hits: [PROVISION_HIT] }),
    );
    const out = textOf(await MIRROR_TOOLS.caselaw_search({ applies_act: "99/1963", applies_provision: "§ 237", sources: ["ns"] }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain("sort=newest");
    expect(out).toContain("✓ NS: 90000 decisions cite it — newest first (too many to order by citations — narrow with dates)");
  });

  it("justice_search: applies_act + applies_section is the mirror's cited-provision filter — alone a counted list, with words a search", async () => {
    const hit = { ...HIT, source: "justice", id: "u-1", caseNumber: "17 C 82/2026", court: "Okresní soud ve Vsetíně", category: null, form: "rozsudek", chars: 20_000, citedBy: 37 };
    fetchMock.mockImplementation(async () => json({ hits: [hit], channel: "ident", terms: [], total: 956 }));
    const out = textOf(await MIRROR_TOOLS.justice_search({ applies_act: "89/2012", applies_section: "§ 2291", limit: 1, page: 2, match: "all_words", sort: "published" }));
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe("/v1/search");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ act: "89/2012", provision: "§ 2291", source: "justice", sort: "newest", newest_by: "published", limit: "1", offset: "2" });
    expect(url.searchParams.has("q")).toBe(false);
    expect(out).toContain("JUSTICE: 956 decisions, newest first by the day of publication — 3–3");
    expect(out).toContain("3. 7 Tdo 1517/2017".replace("7 Tdo 1517/2017", "17 C 82/2026") + " (rozsudek, 2017-12-13) — Okresní soud ve Vsetíně · 1 str. · cit. 37× → caselaw_get_decision source: justice, id: u-1");
    expect(out).toContain("More: page: 3 (same arguments).");
    // With words: the same filter on a search by relevance.
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ hits: [hit], channel: "and", terms: [] }));
    textOf(await MIRROR_TOOLS.justice_search({ query: "výpověď", applies_act: "89/2012", applies_section: "§ 2291", court_codes: ["KSBR"], types: ["JUDGEMENT", "RESOLUTION"], match: "phrase" }));
    expect(Object.fromEntries(new URL(String(fetchMock.mock.calls[0][0])).searchParams)).toMatchObject({
      q: "výpověď",
      act: "89/2012",
      provision: "§ 2291",
      court_code: "KSBR",
      type: "rozsudek,usneseni",
      match: "phrase",
      sort: "relevance",
    });
    // The act alone: every decision citing any provision of it.
    fetchMock.mockClear();
    textOf(await MIRROR_TOOLS.justice_search({ applies_act: "262/2006" }));
    const actOnly = new URL(String(fetchMock.mock.calls[0][0])).searchParams;
    expect(actOnly.get("act")).toBe("262/2006");
    expect(actOnly.has("provision")).toBe(false);
  });

  it("caselaw_search notes the CJEU instead of dropping it silently; CJEU alone goes live", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [], channel: null, terms: [] }));
    expect(textOf(await MIRROR_TOOLS.caselaw_search({ query: "újma", include_eu: true }))).toContain("sdeu_search");
    expect(await MIRROR_TOOLS.caselaw_search({ query: "újma", sources: ["sdeu"] })).toHaveProperty("fallback");
  });

  it("include_eu: the CJEU lane is asked of the court in the same call, beside the mirror's lanes", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    const live = vi.fn(async (_args: Record<string, unknown>) => ({ content: [{ type: "text", text: "✓ SDEU: 12 matches\n1. [SDEU] C-311/18 (judgment, 2020-07-16) → sdeu_get_document ecli: ECLI:EU:C:2020:559" }] }));
    const out = textOf(await MIRROR_TOOLS.caselaw_search({ query: "předávání osobních údajů", include_eu: true, eu_court: "C", per_source_limit: 3 }, live));
    // The live tool is asked for the CJEU alone, with the call's own arguments.
    expect(live).toHaveBeenCalledTimes(1);
    expect(live.mock.calls[0][0]).toMatchObject({ query: "předávání osobních údajů", sources: ["sdeu"], include_eu: true, eu_court: "C", per_source_limit: 3 });
    expect(out).toContain("✓ NS:");
    expect(out).toContain("── SDEU — answered live by the court");
    expect(out).toContain("sdeu_get_document ecli: ECLI:EU:C:2020:559");
    expect(out).not.toContain("did not answer");
    // The court failing costs the lane, not the answer.
    const failing = vi.fn(async () => ({ isError: true, content: [{ type: "text", text: "InfoCuria is down" }] }));
    const partial = textOf(await MIRROR_TOOLS.caselaw_search({ query: "újma", include_eu: true }, failing));
    expect(partial).toContain("– SDEU: did not answer just now — search it with sdeu_search.");
    expect(partial).toContain("✓ NS:");
    // Without include_eu nobody asks the court.
    const untouched = vi.fn();
    await MIRROR_TOOLS.caselaw_search({ query: "újma" }, untouched);
    expect(untouched).not.toHaveBeenCalled();
  });

  it("a query with search operators is the mirror's too: it is sent on as written, never to the live court", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    const out = textOf(await MIRROR_TOOLS.ns_search({ query: '"smluvní pokuta" NOT nájem' }));
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("q")).toBe('"smluvní pokuta" NOT nájem');
    expect(out).toContain("7 Tdo 1517/2017");
    fetchMock.mockClear();
    textOf(await MIRROR_TOOLS.caselaw_search({ queries: ["nájem AND (výpověď OR odstoupení)", "promlč* NEAR námitka"], sources: ["ns"] }));
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("q")).sort()).toEqual(["nájem AND (výpověď OR odstoupení)", "promlč* NEAR námitka"]);
    // An expression that does not parse is the reader's to correct: the answer says what is wrong.
    // It never goes to the live court (the NS box guessed and answered "≥1000 matches").
    fetchMock.mockImplementation(async () => json({ error: "the query could not be read: a bracket is not closed" }, 400));
    for (const call of [MIRROR_TOOLS.ns_search({ query: "nájem AND (výpověď" }), MIRROR_TOOLS.caselaw_search({ query: "nájem AND (výpověď" })]) {
      const refused = (await call) as { isError?: boolean; content: Array<{ text: string }> };
      expect(refused).not.toHaveProperty("fallback");
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("The query could not be read — a bracket is not closed.");
      expect(refused.content[0].text).toContain("Correct the expression and call again");
    }
    // One unreadable variant among good ones costs only itself: the rest answer, and the line names it.
    fetchMock.mockImplementation(async (url: string) =>
      new URL(url).searchParams.get("q") === "újma" ? json({ hits: [HIT], channel: "and", terms: [] }) : json({ error: "the query could not be read: a bracket is not closed" }, 400),
    );
    const partial = textOf(await MIRROR_TOOLS.ns_search({ queries: ["újma", "nájem AND (výpověď"] }));
    expect(partial).toContain("7 Tdo 1517/2017");
    expect(partial).toContain("a bracket is not closed");
    // Something the mirror cannot do (not a mistake in the query) still goes to the court with the reason.
    fetchMock.mockImplementation(async () => json({ error: "search operators and the case filter do not combine" }, 400));
    expect(await MIRROR_TOOLS.ns_search({ query: "nájem NOT družstvo" })).toMatchObject({ fallback: expect.stringContaining("do not combine") });
    // And none of these refusals paused the mirror.
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    textOf(await MIRROR_TOOLS.ns_search({ query: "újma" }));
  });

  it("a spisová značka given in part lists that senát's or rejstřík's own decisions, newest first, from the mirror", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "ident", terms: [], total: 1 }));
    const sent = async (call: Promise<unknown>): Promise<Record<string, string>> => {
      fetchMock.mockClear();
      expect(textOf(await call)).toContain("NS: 1 decision, newest first");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      return Object.fromEntries(new URL(String(fetchMock.mock.calls[0][0])).searchParams);
    };
    const dated = await sent(MIRROR_TOOLS.ns_search({ case_number: "23 Cdo", date_from: "2026-09-01" }));
    expect(dated).toMatchObject({ source: "ns", senate: "23", registry: "Cdo", from: "2026-09-01" });
    expect(dated).not.toHaveProperty("own_case");
    // Alone it is no longer one značka to look up (nor handed to the court as the phrase "23 Cdo").
    const alone = await sent(MIRROR_TOOLS.ns_search({ case_number: "23 Cdo" }));
    expect(alone).toMatchObject({ senate: "23", registry: "Cdo" });
    expect(String(fetchMock.mock.calls[0][0])).toContain("/v1/search?");
    expect(await sent(MIRROR_TOOLS.ns_search({ case_number: "23" }))).not.toHaveProperty("registry");
    fetchMock.mockImplementation(async () => json({ hits: [{ ...HIT, source: "us" }], channel: "ident", terms: [], total: 1 }));
    fetchMock.mockClear();
    textOf(await MIRROR_TOOLS.us_search({ case_number: "Pl. ÚS", date_from: "2026-01-01" }));
    expect(Object.fromEntries(new URL(String(fetchMock.mock.calls[0][0])).searchParams)).toMatchObject({ senate: "Pl", registry: "ÚS" });
    // Reading one decision by a part of a značka says where to list them, without asking anyone.
    fetchMock.mockClear();
    expect(textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", case_number: "23 Cdo" }))).toContain("ns_search {case_number: \"23 Cdo\"}");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the mirror answers the courts' own filters and any page — the live court only what the mirror holds no data for", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "and", terms: [] }));
    const sent = async (call: Promise<unknown>): Promise<Record<string, string>> => {
      fetchMock.mockClear();
      textOf(await call);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      return Object.fromEntries(new URL(String(fetchMock.mock.calls[0][0])).searchParams);
    };
    // NS: a later page, the form, a lower court of its database, the web date.
    expect(await sent(MIRROR_TOOLS.ns_search({ query: "x", offset: 20, type: "usnesení", court: "Vrchní soud v Praze", published_from: "2026-11-01" }))).toMatchObject({
      offset: "20",
      type: "usneseni",
      court: "Vrchní soud v Praze",
      published_from: "2026-11-01",
    });
    // A list without words pages past the live form's 900 documents; a search with words is narrowed past 2000.
    expect(await sent(MIRROR_TOOLS.ns_search({ category: "A", offset: 1500 }))).toMatchObject({ offset: "1500" });
    expect(textOf(await MIRROR_TOOLS.ns_search({ query: "x", offset: 2500 }))).toContain("narrow it");
    // NSS: the kind of court, the registry, the area, the applied provision in each of its four kinds.
    expect(await sent(MIRROR_TOOLS.nss_search({ query: "x", court: "rozsireny-senat", registry: "Afs", page: 3 }))).toMatchObject({
      court_class: "rozsireny",
      regional: "1",
      registry: "Afs",
      offset: "40",
    });
    expect(await sent(MIRROR_TOOLS.nss_search({ applies_act: "150/2002", applies_provision: "82" }))).toMatchObject({ act: "150/2002", provision: "§ 82" });
    expect(await sent(MIRROR_TOOLS.nss_search({ applies_act: "280/2009", applies_provision: "17(2)(a)" }))).toMatchObject({ provision: "§ 17 odst. 2 písm. a)" });
    expect(await sent(MIRROR_TOOLS.nss_search({ query: "x", applies_eu_regulation: "2016/679", applies_provision: "čl. 6 odst. 1" }))).toMatchObject({ act: "32016R0679", provision: "čl. 6 odst. 1" });
    expect(await sent(MIRROR_TOOLS.nss_search({ applies_eu_regulation: "1049/2001" }))).toMatchObject({ act: "32001R1049" });
    expect(await sent(MIRROR_TOOLS.nss_search({ applies_eu_directive: "2004/48/ES", applies_provision: "8" }))).toMatchObject({ act: "32004L0048", provision: "čl. 8" });
    expect(await sent(MIRROR_TOOLS.nss_search({ applies_treaty: "209/1992" }))).toMatchObject({ act: "209/1992" });
    expect(await sent(MIRROR_TOOLS.nss_search({ applies_treaty: "10/2010", applies_provision: "3" }))).toMatchObject({ act: "sm:10/2010", provision: "čl. 3" });
    // ÚS: several forms, the collection, the web date, a later page.
    expect(await sent(MIRROR_TOOLS.us_search({ query: "x", types: ["nález", "stanovisko"], include_dissents: true, published_to: "2026-01-31", page: 2 }))).toMatchObject({
      type: "nalez,stanovisko",
      published_to: "2026-01-31",
      offset: "40",
    });
    // justice: how the words combine, the forms, a later page.
    expect(await sent(MIRROR_TOOLS.justice_search({ query: "x y", match: "any_word", types: ["ORDER_T"], limit: 10, page: 4 }))).toMatchObject({ match: "any", type: "jine", offset: "40", limit: "10" });
    // Who decided and how it came out: every court tool, with or without words.
    expect(await sent(MIRROR_TOOLS.us_search({ judge: "Vojtěch Šimíček", judge_role: "zpravodaj", outcome: ["vyhoveno", "zruseno"] }))).toMatchObject({
      source: "us",
      judge: "Vojtěch Šimíček",
      judge_role: "zpravodaj",
      outcome: "vyhoveno,zruseno",
    });
    expect(await sent(MIRROR_TOOLS.ns_search({ query: "náhrada újmy", judge: "Kůrka" }))).toMatchObject({ q: "náhrada újmy", judge: "Kůrka" });
    expect(await sent(MIRROR_TOOLS.nss_search({ outcome: ["zruseno"], date_from: "2026-01-01" }))).toMatchObject({ outcome: "zruseno", from: "2026-01-01" });
    expect(await sent(MIRROR_TOOLS.justice_search({ query: "výpověď z nájmu", outcome: ["vyhoveno"] }))).toMatchObject({ outcome: "vyhoveno" });
    const lone = (await MIRROR_TOOLS.ns_search({ query: "x", judge_role: "predseda" })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(lone.isError).toBe(true);
    expect(lone.content[0].text).toContain("judge_role needs judge");
    // What the mirror never downloaded: the NALUS číselník fields. Those go to the court, before any request.
    fetchMock.mockClear();
    expect(await MIRROR_TOOLS.us_search({ query: "x", popular_name: "Data retention" })).toEqual({ fallback: 'the Dawmain database does not hold the data of the "popular_name" filter yet', why: "live-only" });
    expect(await MIRROR_TOOLS.us_search({ contested_act_number: "106/1999" })).toEqual({ fallback: 'the Dawmain database does not hold the data of the "contested_act_number" filter yet', why: "live-only" });
    expect(await MIRROR_TOOLS.us_search({ query: "x", dissenting_judge: "Šimíček" })).toEqual({ fallback: 'the Dawmain database does not hold the data of the "dissenting_judge" filter yet', why: "live-only" });
    // And two filters whose metadata the mirror holds for part of the decisions only, or not current
    // (a SbNU reference comes with the volume): answering them from it would silently leave the rest out.
    expect(await MIRROR_TOOLS.nss_search({ query: "x", area: "Pobyt cizinců" })).toEqual({ fallback: 'the Dawmain database does not hold the data of the "area" filter yet', why: "live-only" });
    expect(await MIRROR_TOOLS.us_search({ query: "x", only_published: true })).toEqual({ fallback: 'the Dawmain database does not hold the data of the "only_published" filter yet', why: "live-only" });
    // A call with nothing to search for and nothing to filter by: said here, nobody is asked.
    expect(textOf(await MIRROR_TOOLS.ns_search({ limit: 20, offset: 0 }))).toContain("ns_search needs a query, a case_number or a filter");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a filter-only call is a counted list, newest first, with the call for the next page", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [HIT, { ...HIT, id: "B".repeat(32), caseNumber: "31 Cdo 1/2024" }], channel: "ident", terms: [], total: 352 }));
    const out = textOf(await MIRROR_TOOLS.ns_search({ category: "A", date_from: "2024-01-01", limit: 2, offset: 4 }));
    const qs = new URL(String(fetchMock.mock.calls[0][0])).searchParams;
    expect(qs.has("q")).toBe(false);
    expect(Object.fromEntries(qs)).toMatchObject({ category: "A", from: "2024-01-01", limit: "2", offset: "4" });
    expect(out).toContain("NS: 352 decisions, newest first — 5–6");
    expect(out).toContain("5. 7 Tdo 1517/2017");
    expect(out).toContain("6. 31 Cdo 1/2024");
    expect(out).toContain("More: offset: 6 (same arguments).");
    // The last page says nothing of a next one; an empty one says the list ended.
    fetchMock.mockImplementation(async () => json({ hits: [HIT], channel: "ident", terms: [], total: 5 }));
    expect(textOf(await MIRROR_TOOLS.ns_search({ category: "A", limit: 2, offset: 4 }))).not.toContain("More:");
    fetchMock.mockImplementation(async () => json({ hits: [], channel: "ident", terms: [], total: 5 }));
    expect(textOf(await MIRROR_TOOLS.ns_search({ category: "A", limit: 2, offset: 6 }))).toContain("No further hits");
  });

  it("case_number finds THAT decision (its own značka), never the ones citing it — with its link and výrok", async () => {
    fetchMock.mockImplementation(async () =>
      json({ hits: [{ ...HIT, id: "BD87C5D0B5398F19C12580FF00256234", caseNumber: "26 Cdo 4249/2016", category: null, form: "rozsudek", date: "2017-01-18", url: "https://nsoud.cz/BD87", excerpt: "Rozsudek se zrušuje." }], channel: "ident", terms: [], total: 1 }),
    );
    const out = textOf(await MIRROR_TOOLS.ns_search({ case_number: "26 Cdo 4249/2016", limit: 20, offset: 0, read_top: 0 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/v1/search");
    expect(url.searchParams.get("own_case")).toBe("26 Cdo 4249/2016");
    expect(url.searchParams.has("case")).toBe(false);
    expect(url.searchParams.getAll("source")).toEqual(["ns"]);
    expect(out).toContain("1. 26 Cdo 4249/2016 (rozsudek, 2017-01-18)");
    expect(out).toContain("→ caselaw_get_decision source: ns, id: BD87C5D0B5398F19C12580FF00256234\n   https://nsoud.cz/BD87");
    expect(out).toContain("se zrušuje.");
  });

  it("caselaw_get_decision reads by spisová značka: one decision is read at once, several are listed, none goes to the court", async () => {
    const decision = { source: "ns", id: "AB", caseNumber: "31 Cdo 2273/2022", court: "Nejvyšší soud", form: "rozsudek", date: "2023-01-11", chars: 9000, citedBy: 417 };
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/by-case") return json({ decisions: [decision] });
      if (url.pathname === "/v1/decisions/ns/AB") {
        return json({ source: "ns", id: "AB", caseNumbers: ["31 Cdo 2273/2022"], court: "Nejvyšší soud", form: "rozsudek", category: null, date: "2023-01-11", published: null, ecli: null, legalSentence: null, url: "https://nsoud.cz/x", goneAt: null, text: { text: "Soud moderuje smluvní pokutu.", page: 1, total_pages: 1 } });
      }
      return json({ error: "not found" }, 404);
    });
    const read = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", case_number: "31 Cdo 2273/2022", page: 1 }));
    expect(read).toContain("Soud moderuje smluvní pokutu.");
    const paths = fetchMock.mock.calls.map((c) => new URL(String(c[0])));
    expect(paths[0].pathname).toBe("/v1/by-case");
    expect(paths[0].searchParams.get("case")).toBe("31 Cdo 2273/2022");
    expect(paths[0].searchParams.getAll("source")).toEqual(["ns"]);
    // Two decisions under one značka: the reader chooses, with the length and the citing count of each.
    fetchMock.mockImplementation(async () => json({ decisions: [decision, { ...decision, id: "CD", form: "usneseni", date: "2022-09-01", chars: 1500, citedBy: 0 }] }));
    const list = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", case_number: "31 Cdo 2273/2022" }));
    expect(list).toContain('2 NS decisions carry the spisová značka "31 Cdo 2273/2022"');
    expect(list).toContain("· cit. 417× → caselaw_get_decision source: ns, id: AB");
    expect(list).toContain("→ caselaw_get_decision source: ns, id: CD");
    // None: the live tool answers (it says how to look the značka up at the court).
    fetchMock.mockImplementation(async () => json({ decisions: [] }));
    expect(await MIRROR_TOOLS.caselaw_get_decision({ source: "nss", case_number: "1 As 1/2099" })).toEqual({
      fallback: 'the Dawmain database holds no NSS decision with the spisová značka "1 As 1/2099"',
      why: "missing",
    });
    expect(textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns" }))).toContain("Name the decision: id");
  });

  it("a značka looked up by a search carries the length and the citing count", async () => {
    fetchMock.mockImplementation(async () =>
      json({ hits: [{ ...HIT, id: "AB", caseNumber: "26 Cdo 4249/2016", category: null, form: "rozsudek", date: "2017-01-18", chars: 5400, citedBy: 12 }], channel: "ident", terms: [], total: 1 }),
    );
    const out = textOf(await MIRROR_TOOLS.ns_search({ case_number: "26 Cdo 4249/2016" }));
    expect(out).toContain("1. 26 Cdo 4249/2016 (rozsudek, 2017-01-18) · 1 str. · cit. 12× → caselaw_get_decision source: ns, id: AB");
  });

  it("an ÚS ecli is looked up the same way; a značka the mirror lacks, or one with other filters, goes to the court", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [{ ...HIT, source: "us", id: "Pl-24-10_1", caseNumber: "Pl. ÚS 24/10", category: null, form: "nalez", date: "2011-03-22" }], channel: "ident", terms: [], total: 1 }));
    expect(textOf(await MIRROR_TOOLS.us_search({ ecli: "ECLI:CZ:US:2011:Pl.US.24.10.1", page: 0 }))).toContain("caselaw_get_decision source: us, id: Pl-24-10_1");
    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("own_case")).toBe("ECLI:CZ:US:2011:Pl.US.24.10.1");
    // A značka the mirror holds no decision of: the court is asked (new, or missed by the sync).
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ hits: [], channel: "ident", terms: [], total: 0 }));
    expect(await MIRROR_TOOLS.nss_search({ case_number: "1 As 113/2012", page: 1 })).toEqual({ fallback: 'the Dawmain database holds no NSS decision with the spisová značka "1 As 113/2012"', why: "missing" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // With a date beside it: none passing the date, but the značka is held — an empty list, nobody else asked.
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (input) =>
      new URL(String(input)).pathname === "/v1/by-case"
        ? json({ decisions: [{ source: "nss", id: "9", caseNumber: "1 As 113/2012", court: null, form: "rozsudek", date: "2012-08-01" }] })
        : json({ hits: [], channel: "ident", terms: [], total: 0 }),
    );
    expect(textOf(await MIRROR_TOOLS.nss_search({ case_number: "1 As 113/2012", date_from: "2020-01-01" }))).toContain("No decision in the mirror passes these filters.");
    // Not held at all, even with the date: the court.
    fetchMock.mockImplementation(async (input) => (new URL(String(input)).pathname === "/v1/by-case" ? json({ decisions: [] }) : json({ hits: [], channel: "ident", terms: [], total: 0 })));
    expect(await MIRROR_TOOLS.nss_search({ case_number: "1 As 113/2012", date_from: "2020-01-01" })).toMatchObject({ why: "missing" });
    // A značka WITH words or filters stays in the mirror: it becomes the search's own-case filter.
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ hits: [{ ...HIT, source: "justice", id: "u-9", caseNumber: "8 Co 60/2025", court: "Krajský soud v Brně" }], channel: "and", terms: [] }));
    const narrowed = textOf(await MIRROR_TOOLS.justice_search({ case_number: "8 Co 60/2025", query: "sazebník", date_from: "2025-01-01", page: 0 }));
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe("/v1/search");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ q: "sazebník", own_case: "8 Co 60/2025", from: "2025-01-01", source: "justice" });
    expect(url.searchParams.has("case")).toBe(false);
    expect(narrowed).toContain("8 Co 60/2025");
    // An ÚS ECLI with words: the same.
    fetchMock.mockClear();
    textOf(await MIRROR_TOOLS.us_search({ ecli: "ECLI:CZ:US:2011:Pl.US.24.10.1", query: "data retention" }));
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("own_case")).toBe("ECLI:CZ:US:2011:Pl.US.24.10.1");
  });

  it("justice_search: court_codes go to the mirror, with the other filters", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [{ ...HIT, source: "justice", id: "d2965a2d-ec0d-476b-983f-75e716972829", court: "Krajský soud v Brně" }], channel: "and", terms: [] }));
    const out = textOf(
      await MIRROR_TOOLS.justice_search({ query: "sazebník", match: "all_words", court_codes: ["ksbr", "KSBRJI", "KSBR"], date_from: "2025-01-01", date_to: "2025-06-30", page: 0 }),
    );
    expect(out).toContain("caselaw_get_decision source: justice, id: d2965a2d-ec0d-476b-983f-75e716972829");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const qs = new URL(fetchMock.mock.calls[0][0] as string).searchParams;
    expect(qs.get("court_code")).toBe("KSBR,KSBRJI");
    expect(qs.getAll("source")).toEqual(["justice"]);
    expect(qs.get("q")).toBe("sazebník");
    expect(qs.get("case")).toBeNull();
    expect(qs.get("from")).toBe("2025-01-01");
    expect(qs.get("to")).toBe("2025-06-30");
    // No codes, no parameter.
    await MIRROR_TOOLS.justice_search({ query: "sazebník", court_codes: [] });
    expect(new URL(fetchMock.mock.calls[1][0] as string).searchParams.has("court_code")).toBe(false);
  });

  it("justice_search: an unknown court code answers with the whole list, as live — no request, no fallback", async () => {
    const answer = (await MIRROR_TOOLS.justice_search({ query: "sazebník", court_codes: ["KSBR", "KSBRNO"] })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(answer).not.toHaveProperty("fallback");
    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toContain('"KSBRNO" is not a justice.cz court code.');
    expect(answer.content[0].text).toContain(`Valid codes: ${JUSTICE_COURT_CODES.join(", ")}.`);
    expect(fetchMock).not.toHaveBeenCalled();
    // applies_section without its act is an input error too — said here, not by the court.
    const lone = (await MIRROR_TOOLS.justice_search({ query: "x", applies_section: "§ 2201" })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(lone.isError).toBe(true);
    expect(lone.content[0].text).toContain("applies_section needs applies_act");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("euCelex reads the numbers the courts write: year/number, number/year before 2015, a community suffix", async () => {
    const { euCelex } = await import("@/src/mcp/tools/mirror-route");
    expect(euCelex("R", "2016/679")).toBe("32016R0679");
    expect(euCelex("R", "1049/2001")).toBe("32001R1049");
    expect(euCelex("R", "1907/2006")).toBe("32006R1907");
    expect(euCelex("R", "2015/2283")).toBe("32015R2283");
    expect(euCelex("L", "2004/48/ES")).toBe("32004L0048");
    expect(euCelex("L", "95/46/ES")).toBe("31995L0046");
    expect(euCelex("L", "12/34")).toBeNull();
    expect(euCelex("R", "GDPR")).toBeNull();
  });

  it("schema defaults do not count as filters", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [], channel: null, terms: [] }));
    const answer = await MIRROR_TOOLS.us_search({ query: "x", only_published: false, include_dissents: false, sort: "date", page: 0, read_top: 0 });
    expect(answer).not.toHaveProperty("fallback");
  });

  it("get_decision: joins the pages; a decision the mirror lacks goes live", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v1/decisions/nss/1")) {
        const page = url.includes("page=2") ? 2 : 1;
        return json({
          source: "nss",
          id: "1",
          caseNumber: "1 As 1/2020",
          caseNumbers: ["1 As 1/2020"],
          court: "Nejvyšší správní soud",
          form: "rozsudek",
          category: null,
          date: "2020-01-01",
          published: null,
          ecli: null,
          legalSentence: null,
          url: "https://vyhledavac.nssoud.cz/DokumentDetail/Index/1",
          goneAt: null,
          text: { text: page === 1 ? "první " : "druhá", page, total_pages: 2 },
        });
      }
      return json({ error: "not found" }, 404);
    });
    const out = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "nss", id: "1", page: 1 }));
    expect(out).toContain("první druhá");
    // An API that predates the citing counts: the header has no such line.
    expect(out).not.toContain("Citováno");
    expect(await MIRROR_TOOLS.caselaw_get_decision({ source: "nss", id: "2", page: 1 })).toEqual({
      fallback: "the Dawmain database does not hold this decision (yet)",
      why: "missing",
    });
    // A page past the end: said so, not page 2 again.
    const past = (await MIRROR_TOOLS.caselaw_get_decision({ source: "nss", id: "1", page: 5 })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(past.isError).toBe(true);
    expect(past.content[0].text).toContain("page 5 does not exist");
  });

  it("get_decision: the header says who cites the decision; outline returns its parts instead of the text", async () => {
    const body = [
      "Nejvyšší soud rozhodl ve věci žalobce proti žalované o zaplacení, takto:",
      "",
      "I. Dovolání se zamítá.",
      "II. Žádný z účastníků nemá právo na náhradu nákladů.",
      "",
      "Odůvodnění:",
      "",
      "I. Dosavadní průběh řízení",
      "1. Žalobce se domáhal zaplacení nájemného.",
      "2. Soud prvního stupně žalobě vyhověl.",
      "II. Posouzení věci",
      "3. Dovolání není důvodné.",
      "4. Nezaplacení nájemného je hrubým porušením povinnosti.",
      "",
      "Poučení: Proti tomuto rozsudku není opravný prostředek přípustný.",
    ].join("\n");
    fetchMock.mockImplementation(async () =>
      json({
        source: "ns",
        id: "AB",
        caseNumber: "26 Cdo 1/2020",
        caseNumbers: ["26 Cdo 1/2020"],
        court: "Nejvyšší soud",
        form: "rozsudek",
        category: "B",
        date: "2020-01-01",
        published: null,
        ecli: null,
        legalSentence: null,
        url: "https://rozhodnuti.nsoud.cz/z",
        goneAt: null,
        citedBy: { total: 5, bySource: { ns: 2, justice: 3 }, top: 0 },
        text: { text: body, page: 1, total_pages: 1 },
      }),
    );
    const read = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", id: "AB", page: 1 }));
    expect(read).toContain("Citováno: 5× (NS 2, obecné soudy 3) → caselaw_citations source: ns, id: AB");
    // The link to cite is labelled and sits right under the značka it belongs on.
    expect(read).toContain("Spisová značka: 26 Cdo 1/2020\nOdkaz: https://rozhodnuti.nsoud.cz/z\nSoud: Nejvyšší soud");
    // With find, the NS link opens at the found passage — and only when the term is there.
    const found = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", id: "AB", page: 1, find: "dovolání" }));
    expect(found).toContain("Odkaz: https://rozhodnuti.nsoud.cz/z&Highlight=0,dovol%C3%A1n%C3%AD (opens at the found passage)");
    const missed = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", id: "AB", page: 1, find: "směnka" }));
    expect(missed).toContain("Odkaz: https://rozhodnuti.nsoud.cz/z\n");
    const outline = textOf(await MIRROR_TOOLS.caselaw_get_decision({ source: "ns", id: "AB", page: 1, outline: true }));
    expect(outline).toContain("■ výrok");
    expect(outline).toContain("I. Dovolání se zamítá.");
    expect(outline).toMatch(/■ odůvodnění — \d+ znaků, body 1–4/);
    expect(outline).toContain("· I. Dosavadní průběh řízení — body 1–2");
    expect(outline).toContain("· II. Posouzení věci — body 3–4");
    expect(outline).toContain("An outline, not a reading");
    expect(outline).not.toContain("Dovolání není důvodné");
  });

  it("get_decision: an obecný soud's outline shows the výrok the mirror stores — its text alone does not mark it", async () => {
    const { deriveStructure, justiceParts } = await import("@/src/mirror/structure");
    // justice.cz gives the parts as fields; the mirrored text is those joined, with no "takto:" and no "Odůvodnění:".
    const parts = {
      header: "Okresní soud v Mostě rozhodl samosoudkyní Mgr. Janou Čermákovou ve věci\nžalobkyně: A\nproti\nžalovanému: B\no 1 215 Kč s příslušenstvím",
      verdict: "I. Žalovaný je povinen zaplatit žalobkyni částku 1 215 Kč.\nII. Žalovaný je povinen zaplatit žalobkyni náhradu nákladů řízení.",
      justification: "1. Žalobkyně se domáhala zaplacení jízdného.\n2. Soud vzal za prokázané, že žalovaný cestoval bez platné jízdenky.",
      information: "Proti tomuto rozsudku není odvolání přípustné.",
    };
    const body = [parts.header, parts.verdict, parts.justification, parts.information].join("\n\n");
    const sections = justiceParts(body, parts);
    expect(sections?.map((section) => section.kind)).toEqual(["zahlavi", "vyrok", "oduvodneni", "pouceni"]);
    const structure = deriveStructure(body, sections ?? undefined);
    const decision = {
      source: "justice",
      id: "11111111-2222-3333-4444-555555555555",
      caseNumber: "61 C 99/2021",
      caseNumbers: ["61 C 99/2021"],
      court: "Okresní soud v Mostě",
      form: "rozsudek",
      category: null,
      date: "2021-07-15",
      published: null,
      ecli: null,
      legalSentence: null,
      url: "https://rozhodnuti.justice.cz/rozhodnuti/?id=11111111-2222-3333-4444-555555555555",
      goneAt: null,
    };
    const call = { source: "justice", id: decision.id, page: 1 };
    fetchMock.mockImplementation(async () => json({ ...decision, structure, text: { text: body, page: 1, total_pages: 1, total_chars: body.length } }));
    const outline = textOf(await MIRROR_TOOLS.caselaw_get_decision({ ...call, outline: true }));
    expect(outline).toContain("■ záhlaví");
    expect(outline).toContain("■ výrok — 125 znaků\nI. Žalovaný je povinen zaplatit žalobkyni částku 1 215 Kč.\nII. Žalovaný je povinen zaplatit žalobkyni náhradu nákladů řízení.");
    expect(outline).toMatch(/■ odůvodnění — \d+ znaků, body 1–2/);
    expect(outline).toContain("■ poučení");
    expect(textOf(await MIRROR_TOOLS.caselaw_get_decision({ ...call, paragraphs: "2" }))).toContain("2. Soud vzal za prokázané");
    // An API that predates the stored parts: the lines are read, and they do not show a výrok here.
    fetchMock.mockImplementation(async () => json({ ...decision, text: { text: body, page: 1, total_pages: 1 } }));
    expect(textOf(await MIRROR_TOOLS.caselaw_get_decision({ ...call, outline: true }))).not.toContain("■ výrok");
    // Stored parts that do not fit the text that came (a page lost on the way) are not used either.
    fetchMock.mockImplementation(async () => json({ ...decision, structure, text: { text: body.slice(0, 200), page: 1, total_pages: 1, total_chars: body.length } }));
    expect(textOf(await MIRROR_TOOLS.caselaw_get_decision({ ...call, outline: true }))).not.toContain("■ výrok");
    const beyond = { ...structure, sections: structure.sections.map((section) => ({ ...section, end: section.end + body.length })) };
    fetchMock.mockImplementation(async () => json({ ...decision, structure: beyond, text: { text: body, page: 1, total_pages: 1 } }));
    expect(textOf(await MIRROR_TOOLS.caselaw_get_decision({ ...call, outline: true }))).not.toContain("■ výrok");
  });

  it("an Access refusal reads as such and goes live", async () => {
    fetchMock.mockImplementation(async () => new Response("<html>login</html>", { status: 403, headers: { "content-type": "text/html" } }));
    const answer = await MIRROR_TOOLS.ns_search({ query: "x" });
    expect((answer as { fallback: string }).fallback).toContain("Cloudflare Access");
  });
});

describe("breaker", () => {
  it("after a failure the mirror is skipped (no request) until the pause ends", async () => {
    fetchMock.mockImplementation(async () => new Response("<html>login</html>", { status: 403, headers: { "content-type": "text/html" } }));
    await expect(searchMirror({ q: "x" })).rejects.toThrow("Cloudflare Access");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const answer = await MIRROR_TOOLS.ns_search({ query: "x" });
    expect((answer as { fallback: string }).fallback).toContain("paused");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("every caller reads the mirror (no per-account switch)", () => {
  async function nsSearch(): Promise<(args: unknown, ctx?: unknown) => Promise<{ content: Array<{ text: string }> }>> {
    const { registerAllTools } = await import("@/src/mcp/tools");
    let handler: ((args: unknown, ctx?: unknown) => Promise<{ content: Array<{ text: string }> }>) | undefined;
    registerAllTools(
      {
        registerTool(name: string, _config: unknown, h: typeof handler) {
          if (name === "ns_search") handler = h;
        },
      } as never,
      { zotero: false },
    );
    return handler!;
  }

  it("a call with no signed-in user at all is answered from the mirror, not the court", async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      expect(String(url)).toContain("mirror.test");
      return json({ total: 1, hits: [HIT] });
    });
    const result = await (await nsSearch())({ query: "náhrada újmy" }, {});
    const text = result.content.map((c) => c.text).join("\n");
    expect(text).toContain("Dawmain mirror");
    expect(text).toContain("7 Tdo 1517/2017");
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("mirror.test"))).toBe(true);
  });

  it("without MIRROR_API_URL the live tool answers and the mirror is never asked", async () => {
    vi.stubEnv("MIRROR_API_URL", "");
    fetchMock.mockImplementation(async () => new Response("<html></html>", { status: 200 }));
    await (await nsSearch())({ query: "náhrada újmy" }, {});
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("mirror.test"))).toBe(false);
  });
});
