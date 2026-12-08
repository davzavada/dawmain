import path from "node:path";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { instancesOf } from "@/src/mirror/api/instances";
import { ownKeys, writeKeys } from "@/src/mirror/citations";
import { contestedSource } from "@/src/mirror/contested-db";
import type { Db } from "@/src/mirror/db/client";
import type { MirrorSource } from "@/src/mirror/types";

/** `mirror contested` and the chain of instances of the decision view against the real schema (PGlite). */

interface Migrator {
  migrate(
    client: { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> },
    options?: { dir?: string; rlsCheck?: boolean; log?: (line: string) => void },
  ): Promise<unknown>;
}

let pg: PGlite;
let db: Db;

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
  db = {
    query: (text, params) => pg.query(text, params) as never,
    transaction: (fn) => pg.transaction((tx) => fn({ query: (text, params) => tx.query(text, params) as never })),
  };
});
afterAll(async () => {
  await pg.close();
});

interface Stored {
  source: MirrorSource;
  sourceId: string;
  court: string;
  caseNumber: string;
  date: string;
  body: string;
  type?: string;
  outcome?: string[];
  raw?: unknown;
}

async function store(d: Stored): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO mirror.decision (source, source_id, url, parser_version, text_sha256, court, case_number, case_numbers, decided_on, decision_type)
     VALUES ($1, $2, 'https://example.test/' || $2, 1, repeat(md5($3), 2), $4, $5, ARRAY[$5], $6::date, $7) RETURNING id`,
    [d.source, d.sourceId, d.body, d.court, d.caseNumber, d.date, d.type ?? "rozsudek"],
  );
  const id = Number(rows[0].id);
  await db.query("INSERT INTO mirror.decision_text (decision_id, body, char_count, text_source) VALUES ($1, $2, $3, 'test')", [id, d.body, d.body.length]);
  await writeKeys(db, id, ownKeys({ caseNumbers: [d.caseNumber], ecli: null }));
  if (d.outcome) await db.query("INSERT INTO mirror.decision_outcome (decision_id, codes, via, version) VALUES ($1, $2, 'vyrok', 1)", [id, d.outcome]);
  if (d.raw) {
    const gz = gzipSync(Buffer.from(JSON.stringify(d.raw)));
    await db.query("INSERT INTO mirror.decision_raw (decision_id, url, status, bytes, gz) VALUES ($1, 'https://example.test/raw', 200, $2, $3)", [id, gz.length, gz]);
  }
  return id;
}

const run = async (source: MirrorSource, limit?: number) => {
  const counts = { fetched: 0, changed: 0, failed: 0 };
  await contestedSource({ db, log: () => undefined }, source, counts, limit);
  return counts;
};

const rowsOf = async (id: number) =>
  (
    await db.query<{ ord: number; keys: string[]; reference: string; court: string; decided_on: string | null; kind: string | null; relation: string; via: string }>(
      "SELECT ord, keys, reference, court, decided_on::text, kind, relation, via FROM mirror.decision_contested WHERE decision_id = $1 ORDER BY ord",
      [id],
    )
  ).rows.map((r) => `${r.ord}|${r.keys.join(" ")}|${r.reference}|${r.court}|${r.decided_on}|${r.kind}|${r.relation}|${r.via}`);

describe("mirror contested", () => {
  let district: number;
  let namesake: number;
  let regional: number;
  let supreme: number;
  let constitutional: number;
  let correction: number;

  beforeAll(async () => {
    district = await store({
      source: "justice",
      sourceId: "os-1",
      court: "Okresní soud v Kolíně",
      caseNumber: "9 C 56/2022",
      date: "2022-03-31",
      body: "Okresní soud v Kolíně rozhodl ve věci žalobce proti žalované o zaplacení 10 000 Kč, takto:\n\nI. Žaloba se zamítá.",
      outcome: ["zamitnuto"],
    });
    // The same file number decided on the same day by another okresní soud.
    namesake = await store({
      source: "justice",
      sourceId: "os-2",
      court: "Okresní soud v Písku",
      caseNumber: "9 C 56/2022",
      date: "2022-03-31",
      body: "Okresní soud v Písku rozhodl ve věci žalobce proti žalované, takto:\n\nI. Žalovaná je povinna zaplatit.",
    });
    regional = await store({
      source: "justice",
      sourceId: "ks-1",
      court: "Krajský soud v Praze",
      caseNumber: "27 Co 183/2022",
      date: "2022-09-15",
      body: "Krajský soud v Praze rozhodl ve věci žalobce proti žalované o zaplacení 10 000 Kč, k odvolání žalobce proti rozsudku Okresního soudu v Kolíně ze dne datum rozhodnutí, č. j. 9 C 56/2022-79, takto:\n\nI. Rozsudek se potvrzuje.",
      outcome: ["potvrzeno"],
      raw: {
        metadata: {
          affectedDocs: [{ caseNumber: { senate: 9, registry: "C", index: 56, year: 2022, pageNumber: 79 }, affectedDate: "2022-03-31", courtCode: "OSKO", affectedTypes: ["CONFIRM"], url: null }],
        },
      },
    });
    supreme = await store({
      source: "ns",
      sourceId: "ns-1",
      court: "Nejvyšší soud",
      caseNumber: "33 Cdo 100/2023",
      date: "2023-05-10",
      type: "usneseni",
      body: "Nejvyšší soud rozhodl ve věci žalobce proti žalované o zaplacení 10 000 Kč, vedené u Okresního soudu v Kolíně pod sp. zn. 9 C 56/2022, o dovolání žalobce proti rozsudku Krajského soudu v Praze ze dne 15. 9. 2022, č. j. 27 Co 183/2022-120, takto:\n\nDovolání se odmítá.\n\nOdůvodnění: Okresní soud v Kolíně rozsudkem ze dne 31. 3. 2022, č. j. 9 C 56/2022-79, žalobu zamítl.",
      outcome: ["odmitnuto"],
    });
    constitutional = await store({
      source: "us",
      sourceId: "II-1-24_1",
      court: "Ústavní soud – II. senát",
      caseNumber: "II. ÚS 1/24",
      date: "2024-02-01",
      type: "usneseni",
      body: "Ústavní soud rozhodl o ústavní stížnosti stěžovatele proti usnesení Nejvyššího soudu ze dne 10. 5. 2023, č. j. 33 Cdo 100/2023-150, rozsudku Krajského soudu v Praze ze dne 15. 9. 2022, č. j. 27 Co 183/2022-120, a rozsudku Okresního soudu v Kolíně ze dne 31. 3. 2022, č. j. 9 C 56/2022-79, takto:\n\nÚstavní stížnost se odmítá.",
      outcome: ["odmitnuto"],
    });
    correction = await store({
      source: "justice",
      sourceId: "os-3",
      court: "Okresní soud v Kolíně",
      caseNumber: "9 C 56/2022",
      date: "2022-04-20",
      type: "usneseni",
      body: "Okresní soud v Kolíně rozhodl ve věci žalobce proti žalované, takto:\n\nRozsudek ze dne 31. 3. 2022 se opravuje.",
      raw: {
        metadata: {
          affectedDocs: [{ caseNumber: { senate: 9, registry: "C", index: 56, year: 2022, pageNumber: 79 }, affectedDate: "2022-03-31", courtCode: "OSKO", affectedTypes: ["CORRECT"], url: null }],
        },
      },
    });
  });

  it("reads the záhlaví and, for justice, the court's record", async () => {
    expect(await run("justice")).toEqual({ fetched: 4, changed: 2, failed: 0 });
    expect(await run("ns")).toEqual({ fetched: 1, changed: 1, failed: 0 });
    expect(await run("us")).toEqual({ fetched: 1, changed: 1, failed: 0 });
    expect(await rowsOf(district)).toEqual([]);
    // The date from the record (the text has it anonymised), the kind from the záhlaví.
    expect(await rowsOf(regional)).toEqual(["1|sz:9c56-2022|9 C 56/2022-79|Okresní soud v Kolíně|2022-03-31|rozsudek|prezkum|metadata"]);
    // The first instance from the reasoning: the file the záhlaví names, the decision the reasoning tells.
    expect(await rowsOf(supreme)).toEqual([
      "1|sz:27co183-2022|27 Co 183/2022-120|Krajský soud v Praze|2022-09-15|rozsudek|prezkum|zahlavi",
      "2|sz:9c56-2022|9 C 56/2022-79|Okresní soud v Kolíně|2022-03-31|rozsudek|predchozi|oduvodneni",
    ]);
    expect(await rowsOf(constitutional)).toEqual([
      "1|sz:33cdo100-2023|33 Cdo 100/2023-150|Nejvyšší soud|2023-05-10|usneseni|prezkum|zahlavi",
      "2|sz:27co183-2022|27 Co 183/2022-120|Krajský soud v Praze|2022-09-15|rozsudek|prezkum|zahlavi",
      "3|sz:9c56-2022|9 C 56/2022-79|Okresní soud v Kolíně|2022-03-31|rozsudek|prezkum|zahlavi",
    ]);
    expect(await rowsOf(correction)).toEqual(["1|sz:9c56-2022|9 C 56/2022-79|Okresní soud v Kolíně|2022-03-31|null|oprava|metadata"]);
  });

  it("reads nothing twice, and again what changed", async () => {
    expect(await run("justice")).toEqual({ fetched: 0, changed: 0, failed: 0 });
    await db.query("UPDATE mirror.decision SET text_sha256 = repeat('b', 64) WHERE id = $1", [supreme]);
    expect(await run("ns")).toEqual({ fetched: 1, changed: 1, failed: 0 });
    await db.query("UPDATE mirror.contested_state SET version = 0 WHERE decision_id = $1", [constitutional]);
    expect(await run("us", 1)).toEqual({ fetched: 1, changed: 1, failed: 0 });
    expect(await rowsOf(constitutional)).toHaveLength(3);
  });

  it("gives the chain downwards: the reviewed decision where the mirror holds it", async () => {
    const chain = await instancesOf(db, "ns", "ns-1");
    expect(chain?.contested).toEqual([
      {
        reference: "27 Co 183/2022-120",
        court: "Krajský soud v Praze",
        date: "2022-09-15",
        kind: "rozsudek",
        relation: "prezkum",
        decisions: [
          { source: "justice", id: "ks-1", caseNumber: "27 Co 183/2022", court: "Krajský soud v Praze", date: "2022-09-15", form: "rozsudek", url: "https://example.test/ks-1", outcome: ["potvrzeno"] },
        ],
      },
      {
        reference: "9 C 56/2022-79",
        court: "Okresní soud v Kolíně",
        date: "2022-03-31",
        kind: "rozsudek",
        relation: "predchozi",
        // Kolín only, not Písek with the same file number and day.
        decisions: [
          { source: "justice", id: "os-1", caseNumber: "9 C 56/2022", court: "Okresní soud v Kolíně", date: "2022-03-31", form: "rozsudek", url: "https://example.test/os-1", outcome: ["zamitnuto"] },
        ],
      },
    ]);
    // Only the Kolín decision: Písek decided the same file number on the same day.
    const appeal = await instancesOf(db, "justice", "ks-1");
    expect(appeal?.contested[0].decisions.map((d) => d.id)).toEqual(["os-1"]);
    const complaint = await instancesOf(db, "us", "II-1-24_1");
    expect(complaint?.contested.map((c) => c.decisions.map((d) => d.id))).toEqual([["ns-1"], ["ks-1"], ["os-1"]]);
  });

  it("gives the chain upwards: who reviewed it and how that ended", async () => {
    const first = await instancesOf(db, "justice", "os-1");
    expect(first?.contested).toEqual([]);
    expect(first?.reviewedBy.map((r) => `${r.relation}|${r.source}|${r.id}|${r.date}|${r.outcome?.join("+") ?? "-"}`)).toEqual([
      "oprava|justice|os-3|2022-04-20|-",
      "prezkum|justice|ks-1|2022-09-15|potvrzeno",
      "predchozi|ns|ns-1|2023-05-10|odmitnuto",
      "prezkum|us|II-1-24_1|2024-02-01|odmitnuto",
    ]);
    expect((await instancesOf(db, "justice", "os-2"))?.reviewedBy).toEqual([]);
    expect((await instancesOf(db, "justice", "ks-1"))?.reviewedBy.map((r) => r.id)).toEqual(["ns-1", "II-1-24_1"]);
    expect((await instancesOf(db, "us", "II-1-24_1"))?.reviewedBy).toEqual([]);
    expect(await instancesOf(db, "ns", "none")).toBeNull();
  });

  it("does not join a decision of another date or one the court withdrew", async () => {
    await db.query("UPDATE mirror.decision SET decided_on = '2022-09-16' WHERE id = $1", [regional]);
    expect((await instancesOf(db, "ns", "ns-1"))?.contested[0].decisions).toEqual([]);
    expect((await instancesOf(db, "justice", "ks-1"))?.reviewedBy).toEqual([]);
    await db.query("UPDATE mirror.decision SET decided_on = '2022-09-15', gone_at = now() WHERE id = $1", [regional]);
    expect((await instancesOf(db, "ns", "ns-1"))?.contested[0].decisions).toEqual([]);
    expect((await instancesOf(db, "justice", "os-1"))?.reviewedBy.map((r) => r.id)).toEqual(["os-3", "ns-1", "II-1-24_1"]);
  });
});
