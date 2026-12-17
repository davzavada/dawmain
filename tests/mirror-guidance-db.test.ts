import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@/src/mirror/db/client";
import { Pacer, SourceStopped } from "@/src/mirror/http";
import { parseFileHead } from "@/src/mirror/guidance/fetch";
import { finishGuidanceRun, guidanceRunStatus, guidanceStatus, startGuidanceRun } from "@/src/mirror/guidance/store";
import { MAX_UNREADABLE_IN_A_ROW, RECHECK_WEEKS, headSaysChanged, recheckDue, syncGuidance, tooManyFailed, type DocReport, type SyncGuidanceOptions } from "@/src/mirror/guidance/sync";
import type { GuidanceContext, GuidanceCrawler, GuidanceDocInput, GuidanceListed, GuidancePartInput } from "@/src/mirror/guidance/types";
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

function crawler(docs: () => GuidanceListed[], recheckFiles = false): GuidanceCrawler {
  return {
    source: "nukib",
    label: "test – guidance",
    rps: 1,
    recheckFiles,
    async *discover(ctx) {
      let n = 0;
      for (const d of docs()) {
        if (ctx.limit !== undefined && n++ >= ctx.limit) return;
        yield d;
      }
    },
  };
}

/** A listed document whose page could not be read, as a crawler reports it. */
const unreadable = (sourceId: string): GuidanceListed => ({ source: "nukib", sourceId, unreadable: "HTTP 500" });

async function run(
  docs: GuidanceListed[],
  options: { ctx?: Partial<GuidanceContext>; db?: Db | null; recheckFiles?: boolean } & Pick<SyncGuidanceOptions, "refetch" | "acceptGone" | "now"> = {},
) {
  asked = [];
  const counts = { docs: 0, changed: 0, failed: 0 };
  const reports: DocReport[] = [];
  // Earlier than every statement of the run, as the run row's started_at is.
  const startedAt = new Date((await pg.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now);
  const result = await syncGuidance(
    crawler(() => docs, options.recheckFiles),
    context(options.ctx),
    options.db === undefined ? db : options.db,
    { refetch: options.refetch, acceptGone: options.acceptGone, now: options.now, report: (r) => reports.push(r) },
    counts,
    startedAt,
  );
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

  it("marks documents the source no longer lists — after a run that read the whole listing", async () => {
    files = { "https://x.test/a.html": "<p>A</p>" };
    await run([doc("d1", [text("Jedna.")]), doc("d2", [text("Dva.")]), doc("d3", [file("a.html")])]);
    const gone = async () => (await pg.query<{ source_id: string }>(`SELECT source_id FROM mirror.guidance_doc WHERE gone_at IS NOT NULL ORDER BY 1`)).rows.map((r) => r.source_id);

    // A pilot run sees a part of the listing: nothing is gone.
    expect((await run([doc("d1", [text("Jedna.")])], { ctx: { limit: 1 } })).complete).toBe(false);
    expect(await gone()).toEqual([]);

    // A file that cannot be read does not hide what the listing says: the document it belongs to is listed and stays,
    // its stored part stays its part, and the document the source dropped is marked.
    delete files["https://x.test/a.html"];
    const failed = await run([doc("d1", [text("Jedna.")]), doc("d3", [file("a.html")])]);
    expect(failed.counts.failed).toBe(1);
    expect(failed).toMatchObject({ complete: true, gone: 1, heldBack: null });
    expect(await gone()).toEqual(["d2"]);
    expect((await partRows()).filter((p) => p.key === "a.html").map((p) => p.gone)).toEqual([false]);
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

  it("keeps a listed document whose page could not be read, and ends the run when it keeps happening", async () => {
    files = {};
    await run([doc("d1", [text("Jedna.")]), doc("d2", [text("Dva.")]), doc("d3", [text("Tři.")])]);
    const seenBefore = (await pg.query<{ t: string }>(`SELECT last_seen_at::text AS t FROM mirror.guidance_doc WHERE source_id = 'd2'`)).rows[0].t;
    // d2 is listed but its page answers 500; d3 is not listed any more.
    const result = await run([doc("d1", [text("Jedna.")]), unreadable("d2")]);
    expect(result.counts).toEqual({ docs: 2, changed: 0, failed: 1 });
    expect(result).toMatchObject({ complete: true, gone: 1 });
    const rows = (await pg.query<{ source_id: string; gone: boolean; t: string }>(`SELECT source_id, gone_at IS NOT NULL AS gone, last_seen_at::text AS t FROM mirror.guidance_doc ORDER BY 1`)).rows;
    expect(rows.map((r) => [r.source_id, r.gone])).toEqual([
      ["d1", false],
      ["d2", false],
      ["d3", true],
    ]);
    expect(rows[1].t > seenBefore).toBe(true);
    // A document never stored and unreadable leaves no row.
    await run([doc("d1", [text("Jedna.")]), unreadable("d2"), unreadable("d9")]);
    expect((await pg.query(`SELECT 1 FROM mirror.guidance_doc WHERE source_id = 'd9'`)).rows).toHaveLength(0);

    // The source is down: every page fails. The run ends as an error and nothing is marked gone.
    const down = Array.from({ length: MAX_UNREADABLE_IN_A_ROW + 3 }, (_, i) => unreadable(`x${i}`));
    await expect(run(down)).rejects.toThrow(/in a row could not be read/);
    expect((await pg.query(`SELECT 1 FROM mirror.guidance_doc WHERE gone_at IS NOT NULL AND source_id IN ('d1','d2')`)).rows).toHaveLength(0);
    // Failures scattered among documents that were read do not end it.
    const scattered = Array.from({ length: 12 }, (_, i) => (i % 2 ? unreadable(`y${i}`) : doc(`y${i}`, [text(`Text ${i}.`)])));
    expect((await run(scattered, { acceptGone: true })).counts.failed).toBe(6);
  });

  it("marks nothing gone when a large part of the source would go at once, until someone confirms it", async () => {
    files = {};
    const all = Array.from({ length: 10 }, (_, i) => doc(`d${i}`, [text(`Text ${i}.`)]));
    await run(all);
    const goneCount = async () => Number((await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM mirror.guidance_doc WHERE gone_at IS NOT NULL`)).rows[0].n);
    // The listing page changed and the reader finds two documents of ten.
    const held = await run(all.slice(0, 2));
    expect(held).toMatchObject({ complete: true, gone: 0, heldBack: { unseen: 8, live: 10 } });
    expect(await goneCount()).toBe(0);
    // A few documents leaving is the ordinary case.
    expect(await run(all.slice(0, 8))).toMatchObject({ gone: 2, heldBack: null });
    // After a look at the source: --accept-gone.
    expect(await run(all.slice(0, 1), { acceptGone: true })).toMatchObject({ gone: 7, heldBack: null });
    expect(await goneCount()).toBe(9);
  });

  it("reads again a kept file that the server says was replaced under the same address", async () => {
    const url = "https://x.test/a.html";
    files = { [url]: "<p>První vydání.</p>" };
    const docs = () => [doc("d1", [file("a.html", "a.html|120 kB")])];
    await run(docs());
    // The week in which this file has its turn, and one in which it has not.
    const week = 7 * 86_400_000;
    const base = Date.parse("2026-12-20T04:30:00Z");
    const weeks = Array.from({ length: RECHECK_WEEKS }, (_, i) => new Date(base + i * week));
    const due = weeks.filter((w) => recheckDue("a.html", w));
    expect(due).toHaveLength(1);
    const notDue = weeks.find((w) => !recheckDue("a.html", w))!;
    const headAsked: string[] = [];
    let head: { lastModified: Date | null; contentLength: number | null } | null = null;
    const ctx = {
      head: async (u: string) => {
        headAsked.push(u);
        return head;
      },
    };
    const body = async () => (await partRows()).filter((p) => !p.superseded).map((p) => p.dmd);

    // The same marker, not its week: neither asked nor downloaded.
    files[url] = "<p>Druhé vydání.</p>";
    await run(docs(), { ctx, recheckFiles: true, now: notDue });
    expect([headAsked, asked]).toEqual([[], []]);
    // Its week, and the headers match what is stored: kept.
    await pg.exec(`UPDATE mirror.guidance_original SET fetched_at = now() - interval '30 days'`);
    head = { lastModified: new Date(Date.now() - 60 * 86_400_000), contentLength: bytes("<p>První vydání.</p>").byteLength };
    await run(docs(), { ctx, recheckFiles: true, now: due[0] });
    expect([headAsked, asked]).toEqual([[url], []]);
    expect(await body()).toEqual(["První vydání."]);
    // A crawler that does not ask for the check is never asked.
    head = { lastModified: new Date(Date.now() - 86_400_000), contentLength: null };
    await run(docs(), { ctx, now: due[0] });
    expect(headAsked).toHaveLength(1);
    // Changed after it was last read: downloaded again and the new text is the document's.
    const replaced = await run(docs(), { ctx, recheckFiles: true, now: due[0] });
    expect(asked).toEqual([url]);
    expect(replaced.counts.changed).toBe(1);
    expect(await body()).toEqual(["Druhé vydání."]);
    // Read a moment ago: the same header no longer says "changed".
    await run(docs(), { ctx, recheckFiles: true, now: due[0] });
    expect(asked).toEqual([]);
    // Bytes that come from the response cache are as old as the cache entry: storing them again does not hide a later change.
    const cachedAt = new Date(Date.now() - 10 * 86_400_000);
    const fromCache = { fetch: async (u: string) => ({ url: u, contentType: "text/html", bytes: bytes(files[u]), fetchedAt: cachedAt }) };
    await pg.exec(`UPDATE mirror.guidance_original SET fetched_at = now() - interval '30 days'`);
    await run(docs(), { ctx: fromCache, refetch: true });
    const fetchedAt = (await pg.query<{ t: Date }>(`SELECT o.fetched_at AS t FROM mirror.guidance_original o JOIN mirror.guidance_part p ON p.original_sha256 = o.sha256 WHERE p.superseded_at IS NULL`)).rows[0].t;
    expect(Math.abs(new Date(fetchedAt).getTime() - cachedAt.getTime())).toBeLessThan(1_000);
    await run(docs(), { ctx, refetch: true });
    // A server that does not answer the question leaves the file as it is.
    await run(docs(), { ctx: { head: async () => Promise.reject(new Error("timeout")) }, recheckFiles: true, now: due[0] });
    expect(asked).toEqual([]);
    await expect(run(docs(), { ctx: { head: async () => Promise.reject(new SourceStopped(429, url)) }, recheckFiles: true, now: due[0] })).rejects.toBeInstanceOf(SourceStopped);
  });

  it("reports each source's last finished run", async () => {
    files = {};
    await run([doc("d1", [text("Jedna.")]), doc("d2", [text("Dva.")])]);
    const first = await startGuidanceRun(db, "nukib");
    await finishGuidanceRun(db, first.id, { docs: 2, changed: 2, failed: 0 }, true, null);
    const second = await startGuidanceRun(db, "nukib");
    await finishGuidanceRun(db, second.id, { docs: 0, changed: 0, failed: 5 }, false, "5 documents in a row could not be read");
    // A run still going is not the last finished one.
    await startGuidanceRun(db, "nukib");
    const status = await guidanceRunStatus(db, ["edpb", "nukib"]);
    expect(status.map((s) => [s.source, s.docs])).toEqual([
      ["edpb", 0],
      ["nukib", 2],
    ]);
    expect(status[0].lastRun).toBeNull();
    expect(status[1].lastRun).toMatchObject({ docs: 0, changed: 0, failed: 5, complete: false, error: "5 documents in a row could not be read" });
    expect(Date.parse(status[1].lastRun!.finishedAt)).toBeGreaterThan(0);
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

describe("the checks of an update (pure)", () => {
  it("gives each file one week in RECHECK_WEEKS, and not all files the same one", () => {
    const week = 7 * 86_400_000;
    const base = Date.parse("2026-12-20T04:30:00Z");
    const turns = (key: string) => Array.from({ length: RECHECK_WEEKS * 2 }, (_, i) => recheckDue(key, new Date(base + i * week)));
    const keys = Array.from({ length: 40 }, (_, i) => `file-${i}.pdf`);
    for (const key of keys) {
      const t = turns(key);
      expect(t.filter(Boolean)).toHaveLength(2);
      expect(t.slice(0, RECHECK_WEEKS)).toEqual(t.slice(RECHECK_WEEKS));
    }
    expect(new Set(keys.map((key) => turns(key).indexOf(true))).size).toBe(RECHECK_WEEKS);
    // The timer's delay within the night does not move a file into another week.
    expect(recheckDue("file-1.pdf", new Date(base))).toBe(recheckDue("file-1.pdf", new Date(base + 20 * 60_000)));
  });

  it("calls a file changed by a later Last-Modified or another length, and by nothing less", () => {
    const stored = { originalBytes: 1_000, fetchedAt: new Date("2026-12-01T00:00:00Z") };
    expect(headSaysChanged({ lastModified: new Date("2026-11-01T00:00:00Z"), contentLength: 1_000 }, stored)).toBe(false);
    expect(headSaysChanged({ lastModified: new Date("2026-12-05T00:00:00Z"), contentLength: 1_000 }, stored)).toBe(true);
    expect(headSaysChanged({ lastModified: new Date("2026-11-01T00:00:00Z"), contentLength: 1_200 }, stored)).toBe(true);
    expect(headSaysChanged({ lastModified: null, contentLength: null }, stored)).toBe(false);
    expect(headSaysChanged({ lastModified: new Date("2026-12-05T00:00:00Z"), contentLength: 1_200 }, { originalBytes: null, fetchedAt: null })).toBe(false);
  });

  it("reads a HEAD answer: no length from a compressed or an empty one", () => {
    const head = (h: Record<string, string>) => parseFileHead(new Headers(h));
    expect(head({ "last-modified": "Tue, 03 Nov 2026 10:00:00 GMT", "content-length": "2048" })).toEqual({ lastModified: new Date("2026-11-03T10:00:00Z"), contentLength: 2048 });
    // EDPB: "content-length: 0" on a HEAD.
    expect(head({ "last-modified": "Tue, 03 Nov 2026 10:00:00 GMT", "content-length": "0" })).toEqual({ lastModified: new Date("2026-11-03T10:00:00Z"), contentLength: null });
    expect(head({ "content-length": "512", "content-encoding": "gzip" })).toBeNull();
    expect(head({})).toBeNull();
  });

  it("counts a run as failed whole only when a large part of it failed", () => {
    expect(tooManyFailed({ docs: 560, failed: 2 })).toBe(false);
    expect(tooManyFailed({ docs: 560, failed: 100 })).toBe(false);
    expect(tooManyFailed({ docs: 560, failed: 113 })).toBe(true);
    expect(tooManyFailed({ docs: 9, failed: 5 })).toBe(false);
    expect(tooManyFailed({ docs: 9, failed: 6 })).toBe(true);
  });
});
