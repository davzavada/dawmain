import { describe, expect, it } from "vitest";
import { mirrorOnlyRefusal, mirrorOnlySet } from "@/src/mcp/tools/decided";

/** The filters only the mirror answers are never handed to a live court. */
describe("judge and outcome filters", () => {
  it("names the ones a call sets", () => {
    expect(mirrorOnlySet({ query: "x", judge: "Šimíček", outcome: ["zruseno"] })).toEqual(["judge", "outcome"]);
    expect(mirrorOnlySet({ query: "x", judge: "  ", outcome: [], judge_role: undefined })).toEqual([]);
    expect(mirrorOnlySet(undefined)).toEqual([]);
  });

  it("refuses with the reason instead of an unfiltered list", () => {
    const refusal = mirrorOnlyRefusal(["judge"], "the mirror did not answer (timeout)");
    expect(refusal.isError).toBe(true);
    expect(refusal.content[0].text).toContain("judge: answered from the Dawmain case-law mirror only");
    expect(refusal.content[0].text).toContain("timeout");
    expect(mirrorOnlyRefusal(["outcome"], "x").content[0].text).toContain("cannot filter by the outcome");
  });
});
