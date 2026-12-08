import { describe, expect, it } from "vitest";
import { parseMnRange, resolvePages, type PageLite } from "@/src/mcp/tools/files";
import { expandCompactProvision, provisionRequest } from "@/src/mcp/tools/mirror-route";
import { normalizeProvision, parseCitation } from "@/src/mirror/api/provisions";
import { judgeQuery } from "@/src/mirror/judges";
import { nsFullText } from "@/src/sources/ns";
import { buildJusticeQuery } from "@/src/sources/justice";
import { parseNssActRef } from "@/src/sources/nss";
import { parseInput, stripEdges } from "@/src/sources/shared/text";
import { compactCaseNumber, predpisReference } from "@/src/sources/slovlex-judikatura";
import { parseLpNumber } from "@/src/sources/slovlex-lp";

/**
 * The input parsers against what froze the server in the 12/2026 security
 * review: a short start, a long run of whitespace, and a character that makes
 * the match fail at the end. A pattern with two \s* side by side tries every
 * split of the run — cubic time, minutes for a few thousand spaces. Each call
 * here must stay linear: 20 000 spaces in well under a second.
 */
const RUN = 20_000;
const LIMIT_MS = 500;

function hostile(start: string, fill: string, end: string): string {
  return start + fill.repeat(Math.ceil(RUN / fill.length)).slice(0, RUN) + end;
}

const STARTS = ["1", "§ 1", "1/2000", "čl. 1", "40/1964", "LP", "30 Ek", "14", "1 odst. 1"];
const FILLS = [" ", "\n", "\t ", " a", " ,", "-", ".", ", "];
const ENDS = ["x", ")", "§", "/"];

function inputs(): string[] {
  return STARTS.flatMap((start) => FILLS.flatMap((fill) => ENDS.map((end) => hostile(start, fill, end))));
}

function slowest(run: (input: string) => unknown): { ms: number; input: string } {
  let worst = { ms: 0, input: "" };
  for (const input of inputs()) {
    const t = performance.now();
    try {
      run(input);
    } catch {
      /* a refusal is an answer */
    }
    const ms = performance.now() - t;
    if (ms > worst.ms) worst = { ms, input: `${JSON.stringify(input.slice(0, 12))}… (${input.length})` };
  }
  return worst;
}

const pages: PageLite[] = ["1", "2", "3"].map((label, i) => ({ ord: i + 1, label, start: i * 10, end: i * 10 + 10, flags: 0 }));

const PARSERS: Array<[string, (input: string) => unknown]> = [
  ["nss_search applies_provision", (s) => expandCompactProvision(s)],
  ["caselaw_search applies_act / applies_provision", (s) => provisionRequest(s, s)],
  ["mirror API provision", (s) => normalizeProvision(s)],
  ["mirror API cite", (s) => parseCitation(s, null)],
  ["justice_search applies_act", (s) => buildJusticeQuery({ appliesAct: s }, 0, 20)],
  ["nss_search act reference", (s) => [parseNssActRef(s, false), parseNssActRef(s, true)]],
  ["sk_judikatura applies_section", (s) => predpisReference("40/1964", s)],
  ["sk_judikatura case number", (s) => compactCaseNumber(s)],
  ["sk_lp number", (s) => parseLpNumber(s)],
  ["files mn", (s) => parseMnRange(s)],
  ["files at", (s) => resolvePages(pages, s)],
  ["judge (mirror API)", (s) => judgeQuery(s)],
  ["ns_search query", (s) => nsFullText(s)],
];

describe("input parsers stay linear on long whitespace", () => {
  for (const [name, run] of PARSERS) {
    it(name, () => {
      const worst = slowest(run);
      expect(worst.ms, `slowest input ${worst.input}`).toBeLessThan(LIMIT_MS);
    });
  }
});

describe("parseInput", () => {
  it("collapses whitespace, trims and bounds the length", () => {
    expect(parseInput("  § 2913 \n odst.\t1  ")).toBe("§ 2913 odst. 1");
    expect(parseInput("x".repeat(500))).toHaveLength(200);
    expect(parseInput("x".repeat(500), 50)).toHaveLength(50);
  });

  it("stripEdges trims to the characters kept, as /^[^…]+|[^…]+$/g did", () => {
    const letter = /\p{L}/u;
    for (const token of ["„Šimáček“,", "(x)", "--", "", "a", "1a1", "…Ústava…", "x--x"]) {
      expect(stripEdges(token, letter), token).toBe(token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ""));
    }
    expect(stripEdges("*?§x*", /[\p{L}\p{N}*?]/u)).toBe("*?§x*");
  });

  it("leaves the parsers' answers to ordinary input as they were", () => {
    expect(expandCompactProvision(" 17(2)(a) ")).toBe("17 odst. 2 písm. a)");
    expect(expandCompactProvision("17 (2) (a)")).toBe("17 odst. 2 písm. a)");
    expect(expandCompactProvision("§  2913   odst. 1")).toBe("§ 2913 odst. 1");
    expect(parseMnRange(" 14  –  16 ")).toEqual({ from: "14", to: "16" });
    expect(parseLpNumber(" LP / 2025 / 300 ")).toEqual({ prefix: "LP", year: 2025, number: 300 });
    expect(predpisReference("40/1964", "§  420  ods. 1")).toBe("/SK/ZZ/1964/40/#paragraf-420.odsek-1");
    expect(normalizeProvision("§  2913\n odst. 1")).toBe(normalizeProvision("§ 2913 odst. 1"));
    expect(judgeQuery("JUDr.  Kateřina\n Šimáčková, Ph.D.")).toEqual(judgeQuery("Kateřina Šimáčková"));
  });
});
