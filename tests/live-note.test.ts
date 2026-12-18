import { describe, expect, it } from "vitest";
import { liveNote } from "@/src/mcp/tools/index";
import { eurlexUrl } from "@/src/sources/eurlex";

describe("the line in front of a live answer", () => {
  it("says why the court was asked, and never that it answered when it did not", () => {
    const missing = { fallback: 'the Dawmain database holds no NS decision with the spisová značka "23 Cdo 1/2026"', why: "missing" as const };
    expect(liveNote(missing, false)).toBe('[The Dawmain database holds no NS decision with the spisová značka "23 Cdo 1/2026" (new, or not mirrored yet) — answered live from the court.]');
    expect(liveNote(missing, true)).toContain("asked the court instead — it did not answer either:");
    expect(liveNote(missing, true)).not.toContain("answered live");
    expect(liveNote({ fallback: "the CJEU is not in the Dawmain database", why: "live-only" }, false)).toBe("[The CJEU is not in the Dawmain database — answered live from the court.]");
    expect(liveNote({ fallback: "the Dawmain database did not answer (503)", why: "outage" }, false)).toBe("[The Dawmain database did not answer (503) — answered live from the court.]");
    expect(liveNote({ fallback: "the Dawmain database does not hold sb/2025/999", why: "missing" }, false, "e-Sbírka")).toBe(
      "[The Dawmain database does not hold sb/2025/999 (new, or not mirrored yet) — answered live from e-Sbírka.]",
    );
  });
});

describe("eurlexUrl", () => {
  it("opens the language version the text was read in", () => {
    expect(eurlexUrl("32004L0048", "cs")).toBe("https://eur-lex.europa.eu/legal-content/CS/TXT/?uri=CELEX:32004L0048");
    expect(eurlexUrl("32016R0679")).toBe("https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679");
  });
});
