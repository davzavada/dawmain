import { describe, expect, it } from "vitest";
import { GUIDANCE_FIELDS } from "@/src/mcp/databases";
import { GUIDANCE_SOURCES } from "@/src/mirror/guidance/types";

describe("the authorities the home page lists", () => {
  it("are the sources the mirror reads, each once", () => {
    const listed = GUIDANCE_FIELDS.flatMap((f) => f.authorities.map((a) => a.source));
    expect([...listed].sort()).toEqual([...GUIDANCE_SOURCES].sort());
  });

  it("carry a name and an https address", () => {
    for (const { authorities } of GUIDANCE_FIELDS) {
      for (const a of authorities) {
        expect(a.label.length).toBeGreaterThan(0);
        expect(a.name.length).toBeGreaterThan(a.label.length);
        expect(a.href).toMatch(/^https:\/\//);
      }
    }
  });
});
