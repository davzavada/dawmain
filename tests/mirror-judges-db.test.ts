import path from "node:path";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { metaPredicates } from "@/src/mirror/api/filters";
import { getDecision } from "@/src/mirror/api/queries";
import type { Db } from "@/src/mirror/db/client";
import { judgesSource, refreshJudgeNames } from "@/src/mirror/judges-db";
import type { MirrorSource } from "@/src/mirror/types";

/** `mirror judges` and the judge filter against the real schema (PGlite). */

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

async function decision(source: MirrorSource, sourceId: string, body: string, extra: { meta?: unknown; raw?: unknown } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO mirror.decision (source, source_id, url, parser_version, text_sha256, source_meta)
     VALUES ($1, $2, 'https://example.test/' || $2, 1, repeat('a', 64), $3) RETURNING id`,
    [source, sourceId, extra.meta ? JSON.stringify(extra.meta) : null],
  );
  const id = Number(rows[0].id);
  await db.query("INSERT INTO mirror.decision_text (decision_id, body, char_count, text_source) VALUES ($1, $2, $3, 'test')", [id, body, body.length]);
  if (extra.raw) {
    const gz = gzipSync(Buffer.from(JSON.stringify(extra.raw)));
    await db.query("INSERT INTO mirror.decision_raw (decision_id, url, status, bytes, gz) VALUES ($1, 'https://example.test/raw', 200, $2, $3)", [id, gz.length, gz]);
  }
  return id;
}

const judgesOfDecision = async (id: number) =>
  (await db.query<{ name: string; role: string; rapporteur: boolean; via: string; resolved: boolean }>(
    "SELECT name, role, rapporteur, via, resolved FROM mirror.decision_judge WHERE decision_id = $1 ORDER BY ord",
    [id],
  )).rows.map((j) => `${j.name}/${j.role}${j.rapporteur ? "+z" : ""}/${j.via}${j.resolved ? "" : "?"}`);

const ctx = () => ({ db, log: () => undefined });
const run = async (source: MirrorSource, pending = false) => {
  const { dictionary } = await refreshJudgeNames(db);
  const counts = { fetched: 0, changed: 0, failed: 0 };
  await judgesSource(ctx(), source, dictionary, counts, { pending });
  return counts;
};

describe("mirror judges", () => {
  let first: number;
  let second: number;
  let district: number;

  it("reads a bench against its own signature, then against every name the mirror has seen sign", async () => {
    // Kůrka sits in the first decision and signs the second.
    first = await decision(
      "ns",
      "a1",
      "Nejvyšší soud České republiky rozhodl v senátě složeném z předsedy JUDr. Pavla Krbka a soudců JUDr. Vladimíra Kůrky a JUDr. Jany Hráchové v exekuční věci oprávněného … V Brně dne 30. června 2003 JUDr. Pavel Krbek, v. r. předseda senátu",
    );
    second = await decision(
      "ns",
      "a2",
      "Nejvyšší soud České republiky rozhodl v senátě složeném z předsedy JUDr. Vladimíra Kůrky a soudců JUDr. Pavla Krbka a JUDr. Jany Hráchové ve věci výkonu rozhodnutí … V Brně dne 30. září 2004 JUDr. Vladimír Kůrka, v. r. předseda senátu",
    );
    expect(await run("ns")).toMatchObject({ fetched: 2, failed: 0 });
    // The first decision was read before anyone had seen Kůrka sign.
    expect(await judgesOfDecision(first)).toEqual(["Pavel Krbek/predseda/podpis", "Vladimíra Kůrky/clen/zahlavi?", "Jany Hráchové/clen/zahlavi?"]);

    // Nothing is stale; --pending reads again what a fuller dictionary may resolve.
    expect(await run("ns")).toMatchObject({ fetched: 0 });
    expect(await run("ns", true)).toMatchObject({ fetched: 2 });
    expect(await judgesOfDecision(first)).toEqual(["Pavel Krbek/predseda/podpis", "Vladimír Kůrka/clen/zahlavi", "Jany Hráchové/clen/zahlavi?"]);
    expect(await judgesOfDecision(second)).toEqual(["Vladimír Kůrka/predseda/podpis", "Pavel Krbek/clen/zahlavi", "Jany Hráchové/clen/zahlavi?"]);

    const { rows } = await db.query<{ name: string; seen: number }>("SELECT name, seen FROM mirror.judge_name ORDER BY name");
    expect(rows).toEqual([
      { name: "Pavel Krbek", seen: 1 },
      { name: "Vladimír Kůrka", seen: 1 },
    ]);
  });

  it("takes the justice.cz solver from the kept document", async () => {
    district = await decision("justice", "j1", "Okresní soud v Chrudimi rozhodl samosoudkyní JUDr. Janou Profousovou ve věci žalobkyně …", {
      raw: { header: "…", metadata: { solver: { titlesBefore: "JUDr.", firstName: "Jana", lastName: "Profousová", function: "" } } },
    });
    expect(await run("justice")).toMatchObject({ fetched: 1, changed: 1 });
    expect(await judgesOfDecision(district)).toEqual(["Jana Profousová/samosoudce/metadata"]);
  });

  it("reads a decision again when its text changes", async () => {
    await db.query("UPDATE mirror.decision SET text_sha256 = repeat('b', 64) WHERE id = $1", [district]);
    expect(await run("justice")).toMatchObject({ fetched: 1 });
    expect(await run("justice")).toMatchObject({ fetched: 0 });
  });

  it("finds decisions by judge, a bench member kept as written included", async () => {
    const find = async (judge: string, judgeRole?: "predseda" | "zpravodaj" | "samosoudce") => {
      const params: unknown[] = [];
      const where = metaPredicates({ judge, judgeRole }, "d", params);
      const { rows } = await db.query<{ source_id: string }>(`SELECT d.source_id FROM mirror.decision d WHERE ${where.join(" AND ")} ORDER BY d.id`, params);
      return rows.map((r) => r.source_id);
    };
    expect(await find("Kůrka")).toEqual(["a1", "a2"]);
    expect(await find("Vladimír Kůrka", "predseda")).toEqual(["a2"]);
    expect(await find("kurka vladimir")).toEqual(["a1", "a2"]);
    // Hráchová never signed: stored as the záhlaví wrote her, found by her declined forms.
    expect(await find("Hráchová")).toEqual(["a1", "a2"]);
    expect(await find("Jana Hráchová")).toEqual(["a1", "a2"]);
    expect(await find("JUDr. Jana Profousová", "samosoudce")).toEqual(["j1"]);
    expect(await find("Novák")).toEqual([]);
  });

  it("gives the judges with the decision", async () => {
    const view = await getDecision(db, "ns", "a2");
    expect(view?.judges).toEqual([
      { name: "Vladimír Kůrka", role: "predseda", rapporteur: false, resolved: true },
      { name: "Pavel Krbek", role: "clen", rapporteur: false, resolved: true },
      { name: "Jany Hráchové", role: "clen", rapporteur: false, resolved: false },
    ]);
  });
});
