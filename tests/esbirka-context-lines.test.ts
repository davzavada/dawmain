import { describe, expect, it } from "vitest";
import {
  amendingActName,
  contextClause,
  contextLines,
  elsewhereNote,
  groupedContextLines,
  implementingLines,
  originLegend,
  originSentence,
  repealLine,
  sameProvision,
  transitionalLines,
  wordingOriginSuffix,
  type ContextOptions,
} from "@/src/mcp/tools/esbirka-context";
import { notInForceNote, placeSentence } from "@/src/mcp/tools/esbirka";
import type { AmendingAct, SectionChange, SectionContext, WordingOrigin } from "@/src/sources/esbirka";

/**
 * The lines esbirka_get_text and esbirka_get_act build from the copy's
 * context (src/mcp/tools/esbirka-context.ts), each where it must stand and
 * where it must not. The same lines over stored wordings, end to end, are in
 * tests/mirror-esbirka-context.test.ts; here are the cases those wordings do
 * not hold.
 */

const TODAY = "2026-12-17";
const act = (number: number, year: number, subtype: string | null = "ZAKON", transitional?: AmendingAct["transitional"]): AmendingAct => ({
  id: `sb/${year}/${number}`,
  citation: `${number}/${year} Sb.`,
  subtype,
  ...(transitional ? { transitional } : {}),
});
const one = (a: AmendingAct): WordingOrigin => ({ acts: [a], doubtful: 0 });
const change = (from: string, kind: SectionChange["kind"] = "changed"): SectionChange => ({ from, key: from, kind });
const parts = [{ cite: "§ 52", kind: "Paragraf", xhtml: "<var>§ 52</var>" }];
/** Today's wording is the one read, and it is the act's last. */
const current: ContextOptions = { today: TODAY, version: { from: "2025-06-01" }, lastFrom: "2025-06-01" };
const section = (over: Partial<SectionContext>): SectionContext => ({ segment: "par_52", parts, earlier: [], after: [], ...over });
const since = (from: string, over: Partial<NonNullable<SectionContext["since"]>> = {}): NonNullable<SectionContext["since"]> => ({ key: from, from, to: null, first: false, inserted: false, ...over });

describe("which acts made a wording", () => {
  it("cites an act by e-Sbírka's subtype, and by its number alone where the subtype has no name here", () => {
    expect(amendingActName(act(120, 2025))).toBe("zákon č. 120/2025 Sb.");
    expect(amendingActName(act(395, 2001, "ZAKONUST"))).toBe("ústavní zákon č. 395/2001 Sb.");
    expect(amendingActName(act(116, 2008, "NALEZ"))).toBe("nález Ústavního soudu č. 116/2008 Sb.");
    expect(amendingActName(act(5, 2020, "SDELENI"))).toBe("č. 5/2020 Sb.");
    expect(amendingActName(act(5, 2020, null))).toBe("č. 5/2020 Sb.");
  });

  it("says one act made the wording only when it is the only one, and never which of several changed the §", () => {
    // The link is to the wording: § 41 of 269/2021 Sb. changed on 2025-01-01 by the act's own delayed effectiveness,
    // and the one act linked to that wording (123/2024 Sb.) touched § 36 — so even one act is not said to have changed the §.
    expect(originSentence(one(act(120, 2025)), "§ 52")).toBe("That wording of the act was created by zákon č. 120/2025 Sb. (e-Sbírka links the act to the wording, not to § 52).");
    const four = originSentence({ acts: [act(341, 2011), act(364, 2011), act(365, 2011), act(367, 2011)], doubtful: 0 }, "§ 52");
    expect(four).toBe(
      "That wording of the act was created by 4 amending acts — which of them changed § 52, if any, e-Sbírka does not say: zákon č. 341/2011 Sb., zákon č. 364/2011 Sb., zákon č. 365/2011 Sb., zákon č. 367/2011 Sb.",
    );
    expect(four).not.toContain("created by zákon");
    // A link left out: the act that remains is one of the makers, not the maker.
    const doubtful = originSentence({ acts: [act(159, 2026)], doubtful: 1 }, "§ 1840");
    expect(doubtful).toContain("Among the acts that created that wording of the act: zákon č. 159/2026 Sb.");
    expect(doubtful).toContain("e-Sbírka links 1 more to it that its own dates do not confirm (left out)");
    expect(doubtful).toContain("which act changed § 1840 is not certain");
    expect(doubtful).not.toContain("was created by");
    // No act known: no sentence.
    expect(originSentence(undefined, "§ 52")).toBeNull();
    expect(originSentence({ acts: [], doubtful: 2 }, "§ 52")).toBeNull();
  });

  it("gives the call for the transitional provisions, the article only where e-Sbírka marks it", () => {
    expect(transitionalLines(one(act(120, 2025)))).toEqual([]);
    expect(transitionalLines(undefined)).toEqual([]);
    expect(transitionalLines(one(act(303, 2013, "ZAKON", { articles: ["čl. II"], exact: true })))).toEqual([
      'Zákon č. 303/2013 Sb. carries transitional provisions to this act, in its čl. II: esbirka_get_text {year: 2013, number: 303, section: "čl. II"}.',
    ]);
    const listed = transitionalLines(one(act(120, 2025, "ZAKON", { articles: ["čl. II", "čl. IV"], exact: false })))[0];
    expect(listed).toContain("its transitional articles are čl. II, čl. IV (which of them concerns this act the data do not say)");
    expect(listed).not.toContain("in its čl. II");
    const unmarked = transitionalLines(one(act(155, 2000, "ZAKON", { articles: [], exact: false })))[0];
    expect(unmarked).toBe("Zákon č. 155/2000 Sb. carries transitional provisions to this act (e-Sbírka does not mark where in it): esbirka_get_text {year: 2000, number: 155}.");
    // More than three such acts: the rest are named in one line.
    const many = transitionalLines({ acts: [1, 2, 3, 4, 5].map((n) => act(n, 2011, "ZAKON", { articles: [], exact: false })), doubtful: 0 });
    expect(many).toHaveLength(4);
    expect(many[3]).toBe("Transitional provisions to this act are also in zákon č. 4/2011 Sb., zákon č. 5/2011 Sb.");
    // An act of another collection is read with its collection; one whose number the tool cannot take gets no call.
    expect(transitionalLines(one({ id: "sm/2020/3", citation: "3/2020 Sb. m. s.", subtype: null, transitional: { articles: [], exact: false } }))[0]).toContain('esbirka_get_text {collection: "sm", year: 2020, number: 3}');
    expect(transitionalLines(one({ id: "sb/1950/1a", citation: "1a/1950 Sb.", subtype: "ZAKON", transitional: { articles: [], exact: false } }))[0]).not.toContain("esbirka_get_text");
  });
});

describe("the lines over one provision", () => {
  it("has no lines for a provision the copy did not follow", () => {
    expect(contextLines(section({}), "§ 52", current)).toEqual({ lines: [], future: false });
    expect(contextClause(section({}), current)).toBeNull();
  });

  it("uses the context only for the very text read", () => {
    const followed = section({ parts: [...parts, { cite: "§ 52 písm. a)", kind: "Pismeno_Lb", xhtml: "<var>a)</var> ruší-li se zaměstnavatel," }] });
    expect(sameProvision(followed, "§ 52\na) ruší-li se zaměstnavatel,")).toBe(true);
    expect(sameProvision(followed, "§ 52\na) ruší-li se zaměstnavatel nebo jeho část,")).toBe(false);
    expect(sameProvision(section({ parts: null }), "§ 52")).toBe(false);
  });

  it("today's wording, the act's last: since when, the earlier changes — and not a word about the future", () => {
    const { lines } = contextLines(section({ since: since("2025-06-01"), origin: one(act(120, 2025)), earlier: [change("2008-01-01"), change("2012-01-01"), change("2012-04-01")] }), "§ 52", current);
    expect(lines).toEqual([
      "§ 52 has read this way since 2025-06-01. That wording of the act was created by zákon č. 120/2025 Sb. (e-Sbírka links the act to the wording, not to § 52). Earlier changes: 2008-01-01, 2012-01-01, 2012-04-01.",
    ]);
    // No earlier change: no such clause.
    expect(contextLines(section({ since: since("2025-06-01") }), "§ 52", current).lines).toEqual(["§ 52 has read this way since 2025-06-01."]);
  });

  it("counts the oldest changes of a § changed more than fifteen times", () => {
    const earlier = Array.from({ length: 18 }, (_, i) => change(`${2000 + i}-01-01`));
    const [line] = contextLines(section({ since: since("2025-06-01"), earlier }), "§ 6", current).lines;
    expect(line).toContain("Earlier changes: 3 before 2003-01-01, then 2003-01-01, 2004-01-01");
    expect(line).not.toContain("2002-01-01");
  });

  it("says of a § the wordings did not have before that the wordings have it from a day — never that it came into the act", () => {
    // § 5 of zákon č. 12/2020 Sb.: in the promulgated wording, out of the wordings from the act's effectiveness, back on
    // its own delayed day with the same text. It never "came into" or "left" the act; the wordings did not show it.
    const [line] = contextLines(section({ since: since("2014-01-01", { inserted: true }), earlier: [change("2008-01-01", "inserted"), change("2012-01-01", "removed")] }), "§ 52", current).lines;
    expect(line).toBe(
      "§ 52 is in the act's wordings from 2014-01-01 — the wording before that day does not have it — and has read this way since. Earlier changes: 2008-01-01 (enters the wordings), 2012-01-01 (leaves the wordings).",
    );
    expect(line).not.toMatch(/came into the act|left the act|\(inserted\)|\(removed\)/);
  });

  it("of a wording that has ended says where its text dates from — no tense that reaches to today", () => {
    const past: ContextOptions = { today: TODAY, version: { from: "2012-01-01", to: "2012-03-31" }, lastFrom: "2025-06-01" };
    const changed = contextLines(section({ since: since("2012-01-01"), after: [change("2012-04-01")], today: "differs" }), "§ 52", past).lines;
    expect(changed[0]).toBe("This text of § 52 dates from the wording of 2012-01-01.");
    const first = contextLines(section({ since: since("2006-06-07", { first: true }), today: "same" }), "§ 1", past).lines;
    expect(first[0]).toBe("§ 1 reads here as in the act's first wording in e-Sbírka (2006-06-07): no wording up to this one changed it.");
    const inserted = contextLines(section({ since: since("2011-01-01", { inserted: true }) }), "§ 12a", past).lines;
    expect(inserted[0]).toBe("§ 12a is in the act's wordings from 2011-01-01 — the wording before that day does not have it — and reads here as in that wording.");
    for (const lines of [changed, first, inserted]) expect(lines[0]).not.toMatch(/has read|since/);
    // The wording in force today, and one to come, keep their own words.
    expect(contextLines(section({ since: since("2012-01-01") }), "§ 52", current).lines[0]).toBe("§ 52 has read this way since 2012-01-01.");
    // The same in the clause of a read of several §§.
    expect(contextClause(section({ since: since("2012-01-01"), after: [change("2012-04-01")], today: "differs" }), past)).toBe("this text from the wording of 2012-01-01; DIFFERENT today (changed 2012-04-01)");
    expect(contextClause(section({ since: since("2006-06-07", { first: true }), today: "same" }), past)).toBe("as in the act's first wording in e-Sbírka (2006-06-07); the same today");
    expect(contextClause(section({ since: since("2011-01-01", { inserted: true }), today: "same" }), past)).toBe("in the act's wordings from 2011-01-01; the same today");
    expect(contextClause(section({ since: since("2011-01-01", { inserted: true }) }), current)).toBe("in the act's wordings and unchanged since 2011-01-01");
  });

  it("of a repealed act's last wording that e-Sbírka left open says the same — it is not today's law", () => {
    // zákon č. 218/2002 Sb.: repealed 2014-11-06, its wording from 2015-01-01 has no end in e-Sbírka.
    const open: ContextOptions = { today: TODAY, version: { from: "2015-01-01", to: null }, lastFrom: "2015-01-01", repealed: true };
    const changed = contextLines(section({ since: since("2012-01-01") }), "§ 52", open);
    expect(changed).toEqual({ lines: ["This text of § 52 dates from the wording of 2012-01-01."], future: true });
    expect(contextLines(section({ since: since("2002-05-28", { first: true }) }), "§ 1", open).lines).toEqual([
      "§ 1 reads here as in the act's first wording in e-Sbírka (2002-05-28): no wording up to this one changed it.",
    ]);
    expect(contextClause(section({ since: since("2012-01-01") }), open)).toBe("this text from the wording of 2012-01-01");
    // The same wording of an act that is law: the tense stands.
    expect(contextLines(section({ since: since("2012-01-01") }), "§ 52", { ...open, repealed: false }).lines).toEqual(["§ 52 has read this way since 2012-01-01."]);
  });

  it("today's wording with wordings to come: left alone, changed, or gone — one of the three", () => {
    const ahead: ContextOptions = { ...current, lastFrom: "2027-01-01" };
    const base = { since: since("2014-01-01", { first: true }) };
    const alone = contextLines(section(base), "§ 2235", ahead).lines;
    expect(alone[1]).toBe("The future wordings already published (the last takes effect 2027-01-01) leave § 2235 as it is.");
    const changed = contextLines(section({ ...base, after: [change("2027-01-01"), change("2028-01-01")], nextOrigin: one(act(159, 2026)) }), "§ 1840", ahead).lines;
    expect(changed[1]).toBe(
      '⚠ § 1840 changes on 2027-01-01 (a wording already published) — read the new wording with date: "2027-01-01". That wording of the act was created by zákon č. 159/2026 Sb. (e-Sbírka links the act to the wording, not to § 1840). It changes again on 2028-01-01.',
    );
    expect(changed.join("\n")).not.toContain("leave § 1840 as it is");
    const inline = contextLines(
      section({ ...base, after: [change("2027-01-01")], nextParts: [{ cite: "§ 1840 písm. f)", kind: "Pismeno_Lb", xhtml: "<var>f)</var> o finanční službě s výjimkou § 1830a," }], nextDropped: ["§ 1840 písm. g)"] }),
      "§ 1840",
      ahead,
    ).lines;
    expect(inline[1]).toBe(
      "⚠ § 1840 changes on 2027-01-01 (a wording already published). From 2027-01-01 its changed parts read (the rest stays as below):\n  § 1840 písm. f): f) o finanční službě s výjimkou § 1830a,\n  No longer there: § 1840 písm. g).",
    );
    expect(inline[1]).not.toContain("read the new wording with date");
    const gone = contextLines(section({ ...base, after: [change("2027-01-01", "removed")] }), "§ 2240", ahead).lines;
    expect(gone[1]).toBe("⚠ The wording from 2027-01-01 (already published) no longer has § 2240.");
    expect(contextClause(section({ ...base, after: [change("2027-01-01", "removed")] }), ahead)).toContain("⚠ not in the wording from 2027-01-01 (already published)");
  });

  it("a past wording: against today's, and nothing against today for an act with no wording in force", () => {
    const past: ContextOptions = { today: TODAY, version: { from: "2012-01-01", to: "2012-03-31" }, lastFrom: "2025-06-01" };
    const base = { since: since("2012-01-01"), after: [change("2012-04-01"), change("2025-06-01")] };
    expect(contextLines(section({ ...base, today: "differs" }), "§ 52", past).lines[1]).toBe(
      "§ 52 reads DIFFERENTLY today: after this wording it changed on 2012-04-01, 2025-06-01. Omit 'date' to read today's wording.",
    );
    expect(contextLines(section({ since: since("2012-01-01"), today: "same" }), "§ 52", past).lines[1]).toBe("§ 52 reads the same in the wording in force today.");
    expect(contextLines(section({ since: since("2012-01-01"), after: [change("2020-07-01", "removed")], today: "gone" }), "§ 2240", past).lines[1]).toBe(
      "§ 2240 is NOT in the wording in force today: the wordings from 2020-07-01 on do not have it.",
    );
    expect(contextClause(section({ since: since("2012-01-01"), after: [change("2020-07-01", "removed")], today: "gone" }), past)).toContain("NOT in the wording in force today (after this wording: 2020-07-01 (leaves the wordings))");
    // A repealed act: no wording is in force today, so only what came after this wording is said.
    const repealed = contextLines(section(base), "§ 409", past).lines;
    expect(repealed[1]).toBe("After this wording § 409 changed on 2012-04-01, 2025-06-01.");
    expect(repealed.join("\n")).not.toMatch(/today/i);
    expect(contextLines(section({ since: since("2012-01-01") }), "§ 409", past).lines).toHaveLength(1);
  });

  it("a wording to come, read by its date: from when, and against today's", () => {
    const coming: ContextOptions = { today: TODAY, version: { from: "2027-01-01" }, lastFrom: "2027-01-01" };
    const lines = contextLines(section({ since: since("2027-01-01", { inserted: true }), origin: one(act(159, 2026)), today: "gone" }), "§ 1830a", coming).lines;
    expect(lines).toEqual([
      "§ 1830a is in the act's wordings from 2027-01-01 — the wording before that day does not have it. That wording of the act was created by zákon č. 159/2026 Sb. (e-Sbírka links the act to the wording, not to § 1830a).",
      "§ 1830a is not in the wording in force today.",
    ]);
    const same = contextLines(section({ since: since("2014-01-01", { first: true }), today: "same" }), "§ 2235", coming).lines;
    expect(same[1]).toBe("§ 2235 reads the same in the wording in force today.");
    expect(same.join("\n")).not.toMatch(/differently|⚠/);
  });

  it("several provisions: one clause each, shared by those with the same history", () => {
    const ahead: ContextOptions = { ...current, lastFrom: "2027-01-01" };
    const first = contextClause(section({ since: since("2014-01-01", { first: true }) }), ahead)!;
    const changed = contextClause(section({ since: since("2020-07-01"), origin: one(act(163, 2020, "ZAKON", { articles: ["čl. II"], exact: true })), after: [change("2027-01-01")] }), ahead)!;
    expect(changed).toBe(
      'this wording since 2020-07-01 (that wording of the act was created by zákon č. 163/2020 Sb. — a link to the wording, not to the provision); transitional provisions to this act in zákon č. 163/2020 Sb., čl. II; ⚠ changes on 2027-01-01 (a wording already published — read it with date: "2027-01-01")',
    );
    expect(
      groupedContextLines([
        { shown: "§ 2235", clause: first },
        { shown: "§ 2236", clause: first },
        { shown: "§ 2237", clause: changed },
      ]),
    ).toEqual([`§ 2235, § 2236: ${first}.`, `§ 2237: ${changed}.`]);
    // A clause that ends with "Sb." gets no second full stop.
    const several = contextClause(section({ since: since("2012-01-01"), origin: { acts: [act(341, 2011), act(364, 2011)], doubtful: 0 } }), { today: TODAY, version: { from: "2012-01-01", to: "2012-03-31" }, lastFrom: "2025-06-01" })!;
    expect(several).toContain("the data do not say which changed the provision, if any");
    expect(groupedContextLines([{ shown: "§ 52", clause: "x zákon č. 1/2011 Sb." }])).toEqual(["§ 52: x zákon č. 1/2011 Sb."]);
  });
});

describe("a provision that is not there", () => {
  const context = { today: TODAY, version: { key: "2026-01-01", from: "2026-01-01", to: "2026-12-31" }, wordings: { count: 40, firstFrom: "2012-03-22", lastFrom: "2027-01-01" } };
  const missing = (runs: NonNullable<SectionContext["runs"]>): SectionContext => ({ segment: "par_2240", parts: null, runs });

  it("names the last wording that has it, the first that will, or that none does — of the wordings, never of the act", () => {
    expect(elsewhereNote(missing([{ from: "2012-03-22", to: "2020-06-30", lastKey: "2018-12-01" }]), "§ 2240", context)).toEqual({
      message: "Of the act's wordings in e-Sbírka, the last before this one that has it is the wording in force until 2020-06-30; no later wording has it.",
      hint: 'Read it with date: "2020-06-30".',
    });
    expect(elsewhereNote(missing([{ from: "2027-01-01", to: null, lastKey: "2027-01-01" }]), "§ 1830a", context)).toEqual({
      message: "It is first in the wording from 2027-01-01, published and not yet in force.",
      hint: 'Read it with date: "2027-01-01".',
    });
    expect(elsewhereNote(missing([]), "§ 9999", context)?.message).toBe("No consolidated wording of this act in e-Sbírka has a § 9999 (40 wordings, the first from 2012-03-22).");
    expect(elsewhereNote(missing([]), "§ 9", { ...context, wordings: { count: 1, firstFrom: "2021-12-23", lastFrom: "2021-12-23" } })?.message).toContain("(1 wording, the first from 2021-12-23)");
  });

  it("does not say of a § the wordings leave out for a time that it is not in the act", () => {
    // § 5 of zákon č. 12/2020 Sb. read for 2021: its effectiveness was put off to 2022-02-01, and e-Sbírka's wordings
    // leave it out from the act's effectiveness until then. It was in the act all the while.
    const delayed = { ...context, version: { key: "2021-01-01", from: "2021-01-01", to: "2021-07-09" } };
    const note = elsewhereNote(
      missing([
        { from: "2020-01-17", to: "2020-01-31", lastKey: "2020-01-17" },
        { from: "2022-02-01", to: null, lastKey: "2026-11-01" },
      ]),
      "§ 5",
      delayed,
    );
    expect(note?.message).toBe("Of the act's wordings in e-Sbírka, the last before this one that has it is the wording in force until 2020-01-31. It is again in the wordings from 2022-02-01.");
    expect(note?.message).not.toMatch(/not in the act|the act had it|comes? back|comes into the act/i);
  });

  it("read before it existed, or between two spells of it, says which", () => {
    const early = { ...context, version: { key: "2014-01-01", from: "2014-01-01", to: "2014-12-31" } };
    expect(elsewhereNote(missing([{ from: "2016-01-01", to: null, lastKey: "2026-01-01" }]), "§ 5a", early)).toEqual({ message: "It is first in the wordings from 2016-01-01.", hint: 'Read it with date: "2016-01-01".' });
    const between = elsewhereNote(
      missing([
        { from: "2012-03-22", to: "2015-12-31", lastKey: "2015-01-01" },
        { from: "2027-01-01", to: null, lastKey: "2027-01-01" },
      ]),
      "§ 5a",
      context,
    );
    expect(between?.message).toBe("Of the act's wordings in e-Sbírka, the last before this one that has it is the wording in force until 2015-12-31. It is again in the wording from 2027-01-01, published and not yet in force.");
    expect(between?.hint).toBe('Read it with date: "2015-12-31" (or "2027-01-01" for the later one).');
  });

  it("says nothing without the copy's answer, or for a provision the wording does have", () => {
    expect(elsewhereNote(undefined, "§ 2240", context)).toBeNull();
    expect(elsewhereNote({ segment: "par_52", parts, since: since("2025-06-01") }, "§ 52", context)).toBeNull();
    expect(elsewhereNote({ segment: "par_52", parts: null }, "§ 52", context)).toBeNull();
  });
});

describe("the group heading in the place sentence", () => {
  const place = { path: "část 4, hlava 2, díl 2", unit: "díl 2", heading: "Nájem", first: "§ 2201", last: "§ 2331" };
  it("stands after the place, by the § it stands over — or not at all", () => {
    expect(placeSentence(place, { heading: "Odevzdání bytu", over: "§ 2242" })).toBe(" It sits in část 4, hlava 2, díl 2 „Nájem“ (§ 2201 – § 2331). The group heading nearest above it: „Odevzdání bytu“ (it stands over § 2242).");
    expect(placeSentence(place, null)).toBe(" It sits in část 4, hlava 2, díl 2 „Nájem“ (§ 2201 – § 2331).");
    expect(placeSentence(place)).not.toContain("group heading");
    expect(placeSentence(null, { heading: "Odevzdání bytu", over: "§ 2242" })).toBe(" The group heading nearest above it: „Odevzdání bytu“ (it stands over § 2242).");
  });
});

describe("esbirka_get_act's lines", () => {
  it("says a repeal, and a repeal to come as one to come", () => {
    expect(repealLine("2014-01-01", "89/2012 Sb.", TODAY)).toBe("⚠ This act is REPEALED (by 89/2012 Sb.) — no longer law since 2014-01-01.");
    expect(repealLine("2027-01-01T00:00:00", undefined, TODAY)).toBe("⚠ This act WILL BE REPEALED on 2027-01-01 — it is law until then.");
    expect(repealLine("2027-01-01", undefined, TODAY, "2001-01-01")).toContain("it is law until then");
    // An act for a set time that has not begun (nařízení vlády č. 212/2026 Sb.) is not law "until then".
    expect(repealLine("2029-01-01", undefined, TODAY, "2027-01-01")).toBe("⚠ This act WILL BE REPEALED on 2029-01-01.");
    expect(repealLine(undefined, "89/2012 Sb.", TODAY)).toBeNull();
    // Repealed today: no longer law today.
    expect(repealLine(TODAY, undefined, TODAY)).toContain("is REPEALED");
  });

  it("a text read of an act whose repeal is still to come does not call it repealed", () => {
    const version = { staleUrl: "/sb/2006/111/2026-01-01", type: "AKTUALNI", from: "2026-01-01", repealed: "2027-01-01", repealedBy: "151/2026 Sb." };
    expect(notInForceNote(version, undefined, TODAY)).toBe("⚠ This act WILL BE REPEALED on 2027-01-01 (by 151/2026 Sb.) — it is law until then.");
    const notYet = notInForceNote({ ...version, actEffectiveFrom: "2027-01-01", repealed: "2029-01-01", repealedBy: undefined }, undefined, TODAY);
    expect(notYet).toContain("⚠ This act is not in force yet (effective 2027-01-01)");
    expect(notYet).toContain("⚠ This act WILL BE REPEALED on 2029-01-01.");
    expect(notYet).not.toContain("it is law until then");
    expect(notInForceNote({ ...version, repealed: "2014-01-01" }, undefined, TODAY)).toContain("⚠ This act is REPEALED (by 151/2026 Sb.) — no longer law since 2014-01-01.");
    expect(notInForceNote({ staleUrl: "/sb/2006/111/2026-01-01", type: "AKTUALNI", from: "2026-01-01" }, undefined, TODAY)).toBeNull();
  });

  it("puts the acts behind a wording after its line, with the links left out counted, and explains the arrow once", () => {
    expect(wordingOriginSuffix({ acts: [act(341, 2011), act(364, 2011)], doubtful: 0 })).toBe(" ← 341/2011 Sb., 364/2011 Sb.");
    expect(wordingOriginSuffix({ acts: [act(159, 2026)], doubtful: 2 })).toBe(" ← 159/2026 Sb. (+2 links left out: not confirmed by e-Sbírka's dates)");
    // A wording with only links that are not confirmed names no act — and still shows it has links: the legend
    // says a wording without an arrow has none.
    expect(wordingOriginSuffix({ acts: [], doubtful: 1 })).toBe(" ← (1 link left out: not confirmed by e-Sbírka's dates)");
    expect(wordingOriginSuffix({ acts: [], doubtful: 0 })).toBe("");
    expect(wordingOriginSuffix(undefined)).toBe("");
    const origins = { "2025-06-01": one(act(120, 2025)), "2001-01-01": { acts: [], doubtful: 1 } };
    expect(originLegend(origins, ["2025-06-01", "2024-01-01"])).toContain("← the amending acts that created the wording");
    expect(originLegend(origins, ["2025-06-01", "2024-01-01"])).toContain("to a wording without an arrow e-Sbírka links no amending act");
    expect(originLegend(origins, ["2024-01-01", "2001-01-01"])).toContain("←");
    expect(originLegend(origins, ["2024-01-01", "2023-01-01"])).toBeNull();
    expect(originLegend(undefined, ["2025-06-01"])).toBeNull();
  });

  it("counts the implementing regulations and lists the newest, promising no call that lists the rest", () => {
    expect(implementingLines(undefined)).toEqual([]);
    expect(implementingLines(null)).toEqual([]);
    expect(implementingLines({ total: 4, notRepealed: 0, own: 0, newest: [] })).toEqual(["Prováděcí předpisy (e-Sbírka's links to this act): 4, of them 0 not repealed."]);
    const lines = implementingLines({ total: 173, notRepealed: 94, own: 60, newest: [{ citation: "465/2025 Sb.", title: "Nařízení vlády o minimální mzdě" }] });
    expect(lines).toEqual([
      "Prováděcí předpisy (e-Sbírka's links to this act): 173, of them 94 not repealed. Not repealed, leaving aside those whose title opens as an amendment or a repeal of another (the 1 newest of 60):",
      "  • 465/2025 Sb. — Nařízení vlády o minimální mzdě",
    ]);
    expect(lines.join("\n")).not.toMatch(/esbirka_search|to list/);
  });
});
