import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildInstructions } from "@/src/mcp/server";

/**
 * Pre-launch audit 2026-12, the texts (items 10 and 13).
 * The instructions' own tests (length, order, the three paths) are in
 * tests/guide.test.ts; here is what the texts around them must keep saying.
 */

const read = (file: string): string => readFileSync(path.join(process.cwd(), file), "utf8");

describe("item 13 — the texts no longer say everything is searched live (C-4)", () => {
  it("the directory listing says what is served from Dawmain's copy, within the form's limits", () => {
    const listing = read("docs/connector-listing.md");
    expect(listing).not.toMatch(/live search in official legislation|answers from them live/);
    const oneLiner = /\*\*One-liner\*\* \(≤ 200\): (.*)$/m.exec(listing)?.[1] ?? "";
    expect(oneLiner).toContain("with a public source link for every hit");
    expect(oneLiner.length).toBeLessThanOrEqual(200);
    const description = listing.slice(listing.indexOf("**Description** (≤ 2 000):"), listing.indexOf("- **Categories**"));
    expect(description).toContain("are served from Dawmain's own copy of the official databases, refreshed daily (guidance weekly)");
    expect(description).toContain("EU law, infoSoud, Slovak law and the doctrine catalogue are read live");
    // The form takes 2 000 characters; the heading line and the indentation are counted in, so this is the safe side.
    expect(description.length).toBeLessThanOrEqual(2_000);
  });

  it("README names what is copied and what is read live", () => {
    const readme = read("README.md");
    expect(readme).not.toContain("V oficiálních databázích server hledá živě");
    expect(readme).not.toContain("Jen judikaturu českých soudů si pravidelně kopíruje");
    const how = readme.slice(readme.indexOf("## Jak to funguje?"), readme.indexOf("Konkrétně je server napojený"));
    for (const copied of ["České předpisy (e-Sbírka)", "judikaturu českých soudů", "sněmovní tisky", "katalog\nODok", "metodiky úřadů"]) expect(how, copied).toContain(copied);
    expect(how).toContain("co v kopii chybí nebo když\nkopie neodpoví, čte ze zdroje živě");
    expect(how).toMatch(/Živě se čte i právo EU .*infoSoud, slovenské právo/s);
  });

  it("the developer notes describe the § scan over the copy and list the revision's fixes", () => {
    const notes = read("docs/development.md");
    expect(notes).toContain("Stránky fragmentů dnes dává zrcadlo, tedy kopie e-Sbírky v databázi");
    // SPARQL_TIMEOUT_MS is 4 s and the fast path runs only without the mirror (src/sources/esbirka.ts).
    expect(notes).not.toContain("e-Sbírka SPARQL 20 s");
    const revision = notes.slice(notes.indexOf("## Revize 2026-12"));
    expect(notes).toContain("## Revize 2026-12");
    for (const fix of ["hledání fráze", "označení účinnosti", "poznámky pod čarou", "čísla Sbírky", "odlišném stanovisku", "`us_search`", "Hlavička jednou", "Instrukce pro Clauda", "Zastaralé texty", "Restart webu"]) {
      expect(revision, fix).toContain(fix);
    }
  });

  it("what the texts say about the copy's refresh is what the timers do", () => {
    // "refreshed daily (guidance weekly)" in the instructions, the listing and README.
    const calendar = (timer: string): string => /^OnCalendar=(.*)$/m.exec(read(`deploy/mirror/${timer}.timer`))?.[1] ?? "";
    for (const daily of ["mirror-sync", "mirror-esbirka", "mirror-psp", "mirror-odok"]) expect(calendar(daily), daily).toMatch(/^\*-\*-\* \d\d:\d\d:\d\d$/);
    expect(calendar("mirror-guidance")).toMatch(/^Sun \*-\*-\* /);
    for (const zotero of [true, false]) expect(buildInstructions(zotero)).toContain("refreshed daily (guidance weekly)");
  });
});
