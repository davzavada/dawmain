import path from "node:path";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { factsOfDecisions } from "@/src/mirror/api/citations";
import { metaPredicates } from "@/src/mirror/api/filters";
import { getDecision } from "@/src/mirror/api/queries";
import type { Db } from "@/src/mirror/db/client";
import type { OutcomeCode } from "@/src/mirror/outcome";
import { outcomesSource } from "@/src/mirror/outcome-db";
import type { MirrorSource } from "@/src/mirror/types";

/** `mirror outcomes` and the outcome filter against the real schema (PGlite). */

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

async function decision(source: MirrorSource, sourceId: string, verdict: string | null, extra: { meta?: unknown; raw?: unknown } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO mirror.decision (source, source_id, url, parser_version, text_sha256, source_meta)
     VALUES ($1, $2, 'https://example.test/' || $2, 1, repeat('a', 64), $3) RETURNING id`,
    [source, sourceId, extra.meta ? JSON.stringify(extra.meta) : null],
  );
  const id = Number(rows[0].id);
  await db.query("INSERT INTO mirror.decision_text (decision_id, body, char_count, text_source) VALUES ($1, 'text', 4, 'test')", [id]);
  if (verdict !== null) await db.query("INSERT INTO mirror.decision_verdict (decision_id, body) VALUES ($1, $2)", [id, verdict]);
  if (extra.raw) {
    const gz = gzipSync(Buffer.from(JSON.stringify(extra.raw)));
    await db.query("INSERT INTO mirror.decision_raw (decision_id, url, status, bytes, gz) VALUES ($1, 'https://example.test/raw', 200, $2, $3)", [id, gz.length, gz]);
  }
  return id;
}

const outcomeOfDecision = async (id: number) => {
  const { rows } = await db.query<{ codes: string[]; label: string | null; via: string | null }>("SELECT codes, label, via FROM mirror.decision_outcome WHERE decision_id = $1", [id]);
  return rows[0] ? `${rows[0].codes.join("+")}/${rows[0].via ?? "-"}${rows[0].label ? `/${rows[0].label}` : ""}` : null;
};

const run = async (source: MirrorSource, limit?: number) => {
  const counts = { fetched: 0, changed: 0, failed: 0 };
  await outcomesSource({ db, log: () => undefined }, source, counts, limit);
  return counts;
};

describe("mirror outcomes", () => {
  let rejected: number;
  let quashed: number;
  let silent: number;
  let partly: number;

  it("reads the výrok, and the court's word where there is none", async () => {
    rejected = await decision("ns", "o1", "I. Dovolání se odmítá. II. Žádný z účastníků nemá právo na náhradu nákladů dovolacího řízení.");
    silent = await decision("ns", "o2", null);
    quashed = await decision("nss", "o3", null, { meta: { "Výrok rozhodnutí NSS": "zrušeno a vráceno" } });
    expect(await run("ns")).toMatchObject({ fetched: 2, changed: 1, failed: 0 });
    expect(await run("nss")).toMatchObject({ fetched: 1, changed: 1 });
    expect(await outcomeOfDecision(rejected)).toBe("odmitnuto/vyrok");
    expect(await outcomeOfDecision(quashed)).toBe("zruseno/metadata/zrušeno a vráceno");
    // Read, nothing found: an empty row, so it is not read again.
    expect(await outcomeOfDecision(silent)).toBe("/-");
    expect(await run("ns")).toMatchObject({ fetched: 0 });
  });

  it("takes the justice.cz result from the kept document, behind the výrok", async () => {
    partly = await decision("justice", "o4", "I. Žalovaná je povinna zaplatit žalobkyni 22 620 Kč.\nII. Co do částky 4 080 Kč se žaloba zamítá.", {
      raw: { metadata: { caseResultType: ["ZAMITNUTI"] } },
    });
    const adopted = await decision("justice", "o5", "I. Zletilá A. B. se osvojuje C. D.\nII. Žádný z účastníků nemá právo na náhradu nákladů řízení.", {
      raw: { metadata: { caseResultType: ["VYHOVENI"] } },
    });
    expect(await run("justice")).toMatchObject({ fetched: 2, changed: 2 });
    expect(await outcomeOfDecision(partly)).toBe("vyhoveno+zamitnuto/vyrok/ZAMITNUTI");
    expect(await outcomeOfDecision(adopted)).toBe("vyhoveno/metadata/VYHOVENI");
  });

  it("reads a decision again when its text changes, and stops at the limit", async () => {
    await db.query("UPDATE mirror.decision SET text_sha256 = repeat('b', 64) WHERE source = 'ns'");
    await db.query("UPDATE mirror.decision_verdict SET body = 'Dovolání se zamítá.' WHERE decision_id = $1", [rejected]);
    expect(await run("ns", 1)).toMatchObject({ fetched: 1 });
    expect(await run("ns")).toMatchObject({ fetched: 1 });
    expect(await run("ns")).toMatchObject({ fetched: 0 });
    expect(await outcomeOfDecision(rejected)).toBe("zamitnuto/vyrok");
  });

  it("finds decisions by any of the outcomes asked", async () => {
    const find = async (...outcomes: OutcomeCode[]) => {
      const params: unknown[] = [];
      const where = metaPredicates({ outcomes }, "d", params);
      const { rows } = await db.query<{ source_id: string }>(`SELECT d.source_id FROM mirror.decision d WHERE ${where.join(" AND ")} ORDER BY d.id`, params);
      return rows.map((r) => r.source_id);
    };
    expect(await find("zamitnuto")).toEqual(["o1", "o4"]);
    expect(await find("vyhoveno")).toEqual(["o4", "o5"]);
    expect(await find("zruseno", "zamitnuto")).toEqual(["o1", "o3", "o4"]);
    expect(await find("vina")).toEqual([]);
  });

  it("gives the outcome with the decision, none where nothing was found", async () => {
    expect((await getDecision(db, "justice", "o4"))?.outcome).toEqual({ codes: ["vyhoveno", "zamitnuto"], label: "ZAMITNUTI" });
    expect((await getDecision(db, "ns", "o2"))?.outcome).toBeNull();
  });

  it("gives the outcome with a hit of a list too, none where nothing was found", async () => {
    const facts = await factsOfDecisions(db, [
      { source: "justice", id: "o4" },
      { source: "ns", id: "o2" },
      { source: "nss", id: "o3" },
    ]);
    expect(facts.get("justice:o4")).toMatchObject({ outcome: ["vyhoveno", "zamitnuto"], chars: 4, citedBy: 0 });
    expect(facts.get("ns:o2")?.outcome).toBeNull();
    expect(facts.get("nss:o3")?.outcome).toEqual(["zruseno"]);
  });
});
