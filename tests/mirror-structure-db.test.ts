import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/src/mirror/db/client";
import type { RunCounts } from "@/src/mirror/db/store";
import { backfillStructure } from "@/src/mirror/structure-db";
import { deriveStructure } from "@/src/mirror/structure";

/** `mirror structure` against the real schema (PGlite): what it stores, and whom it leaves to read again. */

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

const NALEZ = "Nález\n\nÚstavního soudu - I. senátu složeného z předsedy senátu A. B. a soudců C. D. a E. F. - ze dne 20. května 2014 sp. zn. I. ÚS 1/14 ve věci ústavní stížnosti G. H. proti rozsudku Nejvyššího soudu.\n\nÚstavní stížnost se zamítá.\n\nOdůvodnění\n\nStěžovatel se domáhal zrušení rozsudku.";
const USNESENI = "Ústavní soud rozhodl o ústavní stížnosti A. B. proti usnesení Nejvyššího soudu, takto:\n\nÚstavní stížnost se odmítá.\n\nOdůvodnění:\n\nStěžovatel se domáhal zrušení usnesení.";

/** A decision stored with `sections` as its structure, read by all three readers at version 1. */
async function stored(sourceId: string, body: string, sections: unknown[]): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO mirror.decision (source, source_id, url, parser_version, text_sha256) VALUES ('us', $1, 'https://example.test/' || $1, 1, repeat('a', 64)) RETURNING id`,
    [sourceId],
  );
  const id = Number(rows[0].id);
  await db.query("INSERT INTO mirror.decision_text (decision_id, body, char_count, text_source) VALUES ($1, $2, $3, 'test')", [id, body, body.length]);
  await db.query("INSERT INTO mirror.decision_structure (decision_id, sections, paragraphs, headings, written_at) VALUES ($1, $2, '[]', '[]', now())", [id, JSON.stringify(sections)]);
  await db.query("INSERT INTO mirror.decision_outcome (decision_id, codes, label, via, text_sha256, version) VALUES ($1, '{}', NULL, NULL, repeat('a', 64), 1)", [id]);
  for (const table of ["judge_state", "contested_state"]) await db.query(`INSERT INTO mirror.${table} (decision_id, text_sha256, version) VALUES ($1, repeat('a', 64), 1)`, [id]);
  return id;
}

async function versions(id: number): Promise<number[]> {
  const out: number[] = [];
  for (const table of ["decision_outcome", "judge_state", "contested_state"]) {
    const { rows } = await db.query<{ version: number }>(`SELECT version FROM mirror.${table} WHERE decision_id = $1`, [id]);
    out.push(Number(rows[0].version));
  }
  return out;
}

describe("mirror structure", () => {
  it("stores the parts anew and leaves to their readers only the decisions that came out otherwise", async () => {
    // Stored by the rules that found no výrok in a nález worded as in the Sbírka.
    const odduv = NALEZ.indexOf("Odůvodnění");
    const changed = await stored("nalez", NALEZ, [
      { kind: "zahlavi", start: 0, end: odduv - 2 },
      { kind: "oduvodneni", start: odduv, end: NALEZ.length },
    ]);
    const same = await stored("usneseni", USNESENI, deriveStructure(USNESENI).sections);

    const counts: RunCounts = { fetched: 0, changed: 0, failed: 0 };
    await backfillStructure({ db, log: () => undefined }, "us", counts);

    expect(counts.fetched).toBe(2);
    expect(counts.changed).toBe(1);
    const { rows } = await db.query<{ body: string }>("SELECT body FROM mirror.decision_verdict WHERE decision_id = $1", [changed]);
    expect(rows[0].body).toBe("Ústavní stížnost se zamítá.");
    expect(await versions(changed)).toEqual([0, 0, 0]);
    expect(await versions(same)).toEqual([1, 1, 1]);
  });
});
