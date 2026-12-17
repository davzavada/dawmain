import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@/src/mirror/db/client";
import { Pacer, SourceStopped } from "@/src/mirror/http";
import { guidanceStatus } from "@/src/mirror/guidance/store";
import { syncGuidance, type DocReport } from "@/src/mirror/guidance/sync";
import type { GuidanceContext, GuidanceCrawler, GuidanceDocInput, GuidancePartInput } from "@/src/mirror/guidance/types";
import { createMirrorTestDb } from "./helpers/mirror-db";

/** `mirror guidance sync` over the real schema (migration 0028), with a crawler and files made up here. */

let pg: PGlite;
let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ pg, db, close } = await createMirrorTestDb());
});
afterAll(async () => {
  await close();
});
beforeEach(async () => {
  await pg.exec("TRUNCATE mirror.guidance_doc, mirror.guidance_original, mirror.guidance_run CASCADE");
});

const bytes = (text: string) => new TextEncoder().encode(text);

/** What the made-up source serves: address → body (HTML files, so no PDF reader is needed). */
let files: Record<string, string>;
let asked: string[];

function context(over: Partial<GuidanceContext> = {}): GuidanceContext {
  return {
    pacer: new Pacer(0),
    log: () => undefined,
    fetch: async (url) => {
      asked.push(url);
      if (url.endsWith("/blocked")) throw new SourceStopped(403, url);
      const body = files[url];
      if (body === undefined) throw new Error(`HTTP 404 from ${url}`);
      return { url, contentType: "text/html", bytes: bytes(body) };
    },
    ...over,
  };
}

function doc(sourceId: string, parts: GuidancePartInput[], over: Partial<GuidanceDocInput> = {}): GuidanceDocInput {
  return {
    source: "nukib",
    sourceId,
    url: `https://x.test/${sourceId}`,
    title: `Dokument ${sourceId}`,
    docType: "Metodiky a doporučení",
    number: null,
    lang: "cs",
    issuedOn: "2026-05-25",
    version: null,
    status: null,
    topics: ["Bezpečnostní opatření"],
    meta: { collection: "materialy" },
    parts: async () => parts,
    ...over,
  };
}

const text = (dmd: string): GuidancePartInput => ({
  kind: "text",
  key: "body",
  title: "Text stránky",
  url: "https://x.test/page",
  lang: "cs",
  dmd,
  converter: "html@1",
  original: { url: "https://x.test/api/item", contentType: "application/json", bytes: bytes(JSON.stringify({ dmd })) },
});

const file = (name: string, fingerprint: string | null = null): GuidancePartInput => ({
  kind: "file",
  key: name,
  title: `Příloha ${name}`,
  url: `https://x.test/${name}`,
  lang: null,
  fingerprint,
  fileUrl: `https://x.test/${name}`,
});

function crawler(docs: () => GuidanceDocInput[]): GuidanceCrawler {
  return {
    source: "nukib",
    label: "test – guidance",
    rps: 1,
    async *discover(ctx) {
      let n = 0;
      for (const d of docs()) {
        if (ctx.limit !== undefined && n++ >= ctx.limit) return;
        yield d;
      }
    },
  };
}

async function run(docs: GuidanceDocInput[], options: { ctx?: Partial<GuidanceContext>; refetch?: boolean; db?: Db | null } = {}) {
  asked = [];
  const counts = { docs: 0, changed: 0, failed: 0 };
  const reports: DocReport[] = [];
  // Earlier than every statement of the run, as the run row's started_at is.
  const startedAt = new Date((await pg.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now);
  const result = await syncGuidance(crawler(() => docs), context(options.ctx), options.db === undefined ? db : options.db, { refetch: options.refetch, report: (r) => reports.push(r) }, counts, startedAt);
  return { counts, reports, ...result };
}

const partRows = async () =>
  (
    await pg.query<{ key: string; ord: number; text_status: string; format: string; char_count: number; superseded: boolean; gone: boolean; dmd: string | null }>(
      `SELECT p.key, p.ord, p.text_status, p.format, p.char_count, p.superseded_at IS NOT NULL AS superseded, p.gone_at IS NOT NULL AS gone, t.dmd
       FROM mirror.guidance_part p LEFT JOIN mirror.guidance_part_text t ON t.part_id = p.id ORDER BY p.id`,
    )
  ).rows;

describe("syncGuidance", () => {
  it("stores a document with its text, its files and their originals", async () => {
    files = { "https://x.test/a.html": "<h1>Metodika</h1><p>Text metodiky.</p>", "https://x.test/tabulka.xlsx": "PK binary" };
    const { counts, complete, reports } = await run([doc("d1", [text("# Úvod\n\nShrnutí."), file("a.html"), file("tabulka.xlsx")])]);
    expect(counts).toEqual({ docs: 1, changed: 1, failed: 0 });
    expect(complete).toBe(true);
    expect(reports[0].parts.map((p) => [p.key, p.status, p.headings])).toEqual([
      ["body", "ok", 1],
      ["a.html", "ok", 1],
      ["tabulka.xlsx", "unsupported", 0],
    ]);

    const docs = (await pg.query<Record<string, unknown>>(`SELECT source, source_id, area, title, doc_type, lang, issued_on::text, topics, meta, gone_at FROM mirror.guidance_doc`)).rows;
    expect(docs).toEqual([
      { source: "nukib", source_id: "d1", area: "kyberneticka-bezpecnost", title: "Dokument d1", doc_type: "Metodiky a doporučení", lang: "cs", issued_on: "2026-05-25", topics: ["Bezpečnostní opatření"], meta: { collection: "materialy" }, gone_at: null },
    ]);
    expect(await partRows()).toEqual([
      { key: "body", ord: 0, text_status: "ok", format: "html", char_count: 16, superseded: false, gone: false, dmd: "# Úvod\n\nShrnutí." },
      { key: "a.html", ord: 1, text_status: "ok", format: "html", char_count: 26, superseded: false, gone: false, dmd: "# Metodika\n\nText metodiky." },
      { key: "tabulka.xlsx", ord: 2, text_status: "unsupported", format: "xlsx", char_count: 0, superseded: false, gone: false, dmd: null },
    ]);
    const originals = (await pg.query<{ url: string; bytes: number; encoding: string; body: Uint8Array }>(`SELECT url, bytes, encoding, body FROM mirror.guidance_original ORDER BY url`)).rows;
    expect(originals.map((o) => [o.url, o.encoding])).toEqual([
      ["https://x.test/a.html", "gzip"],
      ["https://x.test/api/item", "gzip"],
      ["https://x.test/tabulka.xlsx", "identity"],
    ]);
    expect(gunzipSync(originals[0].body).toString("utf8")).toBe(files["https://x.test/a.html"]);
    expect(Buffer.from(originals[2].body).toString("utf8")).toBe("PK binary");

    const status = await guidanceStatus(db);
    expect(status).toMatchObject([{ source: "nukib", docs: 1, gone: 0, parts: 3, with_text: 2, chars: 42 }]);
    const runs = (await pg.query<Record<string, unknown>>(`SELECT count(*)::int AS n FROM mirror.guidance_run`)).rows;
    expect(runs[0].n).toBe(0); // the run row is the CLI's (startGuidanceRun), not the sync's
  });

  it("changes nothing on a second run, and reads nothing of a document whose marker stands", async () => {
    files = { "https://x.test/a.html": "<p>A</p>" };
    const marked = () => [doc("d1", [text("Text."), file("a.html", "hash-1")], { fingerprint: "1779715379" }), doc("d2", [file("a.html")])];
    expect((await run(marked())).counts).toEqual({ docs: 2, changed: 2, failed: 0 });
    const again = await run(marked());
    expect(again.counts).toEqual({ docs: 2, changed: 0, failed: 0 });
    expect(again.reports.map((r) => r.unchanged)).toEqual([true, false]);
    // d1 is skipped whole; d2 has no marker, so its file is read and compared.
    expect(asked).toEqual(["https://x.test/a.html"]);
    expect((await pg.query(`SELECT 1 FROM mirror.guidance_original`)).rows).toHaveLength(2); // the same file of both documents is stored once

    // The document changed (new marker) but the file's own marker did not: the file is not downloaded.
    const third = await run([doc("d1", [text("Nový text."), file("a.html", "hash-1")], { fingerprint: "1779999999" }), doc("d2", [file("a.html")])]);
    expect(third.counts.changed).toBe(1);
    expect(asked).toEqual(["https://x.test/a.html"]);
    expect(third.reports[0].parts.map((p) => [p.key, p.kept])).toEqual([
      ["body", false],
      ["a.html", true],
    ]);
  });

  it("keeps the earlier content of a changed file, and marks a part the source dropped", async () => {
    files = { "https://x.test/metodika.html": "<p>Verze 1.</p>", "https://x.test/priloha.html": "<p>Příloha.</p>" };
    await run([doc("d1", [file("metodika.html"), file("priloha.html")])]);
    files["https://x.test/metodika.html"] = "<p>Verze 2.</p>";
    const second = await run([doc("d1", [file("metodika.html")])]);
    expect(second.counts.changed).toBe(1);
    expect((await partRows()).map((p) => [p.key, p.dmd, p.superseded, p.gone])).toEqual([
      ["metodika.html", "Verze 1.", true, false],
      ["priloha.html", "Příloha.", false, true],
      ["metodika.html", "Verze 2.", false, false],
    ]);
    // The first version comes back: its row is the current one again, nothing is duplicated.
    files["https://x.test/metodika.html"] = "<p>Verze 1.</p>";
    await run([doc("d1", [file("metodika.html")])]);
    expect((await partRows()).map((p) => [p.dmd, p.superseded])).toEqual([
      ["Verze 1.", false],
      ["Příloha.", false],
      ["Verze 2.", true],
    ]);
  });

  it("records a changed field of the document as a change", async () => {
    files = {};
    await run([doc("d1", [text("Text.")])]);
    const before = (await pg.query<{ t: string }>(`SELECT last_changed_at::text AS t FROM mirror.guidance_doc`)).rows[0].t;
    expect((await run([doc("d1", [text("Text.")])])).counts.changed).toBe(0);
    expect((await pg.query<{ t: string }>(`SELECT last_changed_at::text AS t FROM mirror.guidance_doc`)).rows[0].t).toBe(before);
    expect((await run([doc("d1", [text("Text.")], { status: "Public consultation closed" })])).counts.changed).toBe(1);
    expect((await pg.query<{ status: string }>(`SELECT status FROM mirror.guidance_doc`)).rows[0].status).toBe("Public consultation closed");
  });

  it("marks documents the source no longer lists — only after a whole, clean run", async () => {
    files = { "https://x.test/a.html": "<p>A</p>" };
    await run([doc("d1", [text("Jedna.")]), doc("d2", [text("Dva.")]), doc("d3", [file("a.html")])]);
    const gone = async () => (await pg.query<{ source_id: string }>(`SELECT source_id FROM mirror.guidance_doc WHERE gone_at IS NOT NULL ORDER BY 1`)).rows.map((r) => r.source_id);

    // A pilot run sees a part of the listing: nothing is gone.
    expect((await run([doc("d1", [text("Jedna.")])], { ctx: { limit: 1 } })).complete).toBe(false);
    expect(await gone()).toEqual([]);

    // A file that cannot be read: the run is not clean, the stored part stays the document's part.
    delete files["https://x.test/a.html"];
    const failed = await run([doc("d1", [text("Jedna.")]), doc("d3", [file("a.html")])]);
    expect(failed.counts.failed).toBe(1);
    expect(failed.complete).toBe(false);
    expect(await gone()).toEqual([]);
    expect((await partRows()).filter((p) => p.key === "a.html").map((p) => p.gone)).toEqual([false]);

    files["https://x.test/a.html"] = "<p>A</p>";
    const clean = await run([doc("d1", [text("Jedna.")]), doc("d3", [file("a.html")])]);
    expect(clean).toMatchObject({ complete: true, gone: 1 });
    expect(await gone()).toEqual(["d2"]);
    // Listed again: back among the current documents.
    await run([doc("d1", [text("Jedna.")]), doc("d2", [text("Dva.")]), doc("d3", [file("a.html")])]);
    expect(await gone()).toEqual([]);
  });

  it("goes on after a document that fails, and stops the source on a refusal", async () => {
    files = {};
    const broken = doc("d1", [], {
      parts: async () => {
        throw new Error("stránka se změnila");
      },
    });
    const result = await run([broken, doc("d2", [text("Dva.")])]);
    expect(result.counts).toEqual({ docs: 2, changed: 1, failed: 1 });
    expect((await pg.query<{ source_id: string }>(`SELECT source_id FROM mirror.guidance_doc`)).rows).toEqual([{ source_id: "d2" }]);
    await expect(run([doc("d3", [file("blocked")]), doc("d4", [text("Čtyři.")])])).rejects.toBeInstanceOf(SourceStopped);
    expect((await pg.query(`SELECT 1 FROM mirror.guidance_doc WHERE source_id IN ('d3','d4')`)).rows).toHaveLength(0);
  });

  it("stores nothing in a dry run and still reports what it read", async () => {
    files = { "https://x.test/a.html": "<h2>Oddíl</h2><p>Text.</p>" };
    const dry = await run([doc("d1", [text(""), file("a.html")])], { db: null });
    expect(dry.counts).toEqual({ docs: 1, changed: 0, failed: 0 });
    expect(dry.reports[0].parts.map((p) => [p.key, p.status, p.chars])).toEqual([
      ["body", "empty", 0],
      ["a.html", "ok", 15],
    ]);
    expect((await pg.query(`SELECT 1 FROM mirror.guidance_doc`)).rows).toHaveLength(0);
  });
});
