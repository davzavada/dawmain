import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDmd } from "@/src/files/dmd/parse";
import { Pacer } from "@/src/mirror/http";
import { convertFile } from "@/src/mirror/guidance/convert";
import { GuidanceHttpError, createFetcher } from "@/src/mirror/guidance/fetch";
import { htmlLine, htmlToDmd } from "@/src/mirror/guidance/html-dmd";
import { edpbCrawler, edpbFileLang, edpbNumber, parseEdpbListing, parseEdpbPage } from "@/src/mirror/guidance/sources/edpb";
import { euipoPageHtml, euipoTopicId, pickEuipoPublications, readEuipoToc, type EuipoPublication } from "@/src/mirror/guidance/sources/euipo";
import { nbuAttachments, nbuLinkedPaths, nbuListedIds, nbuLocUrl, type NbuArticle } from "@/src/mirror/guidance/sources/nbu";
import { nukibDoc, nukibFiles, nukibItemHtml, nukibLabel, NUKIB_COLLECTIONS } from "@/src/mirror/guidance/sources/nukib";
import { parseUoouPage, parseUoouSitemap } from "@/src/mirror/guidance/sources/uoou";
import { parseUpvPage, UPV_CZ, UPV_SK } from "@/src/mirror/guidance/sources/upv";
import type { GuidanceContext } from "@/src/mirror/guidance/types";

/** Parsers of the guidance sources over markup and JSON captured from the live sites (2026-12-17), shortened. */

afterEach(() => {
  vi.unstubAllGlobals();
});

const bytes = (text: string) => new TextEncoder().encode(text);

describe("htmlToDmd", () => {
  it("keeps headings, paragraphs, lists, tables and quotes as DMD that parses into sections", () => {
    const dmd = htmlToDmd(`
      <h1 class="title">3 Likelihood of confusion</h1>
      <div class="body"><p>The Office’s <a href="/x">practice</a> is<br>reflected here.</p>
        <ul><li>first <strong>item</strong></li><li>second<ul><li>nested</li></ul></li></ul>
        <ol start="3"><li>third</li></ol>
        <h2>3.1 Signs</h2>
        <table><tr><th>Earlier mark</th><th>Contested | sign</th></tr><tr><td>ALPHA</td><td>ALFA</td></tr></table>
        <blockquote><p>Quoted wording.</p></blockquote>
        <p># not a heading</p><p>see [s. 12] and [^1] here</p>
        <script>alert(1)</script><img src="a.png" alt="x">
      </div>`);
    expect(dmd.split("\n\n")).toEqual([
      "# 3 Likelihood of confusion",
      "The Office’s practice is\nreflected here.",
      "– first item\n– second\n– – nested",
      "3. third",
      "## 3.1 Signs",
      "| Earlier mark | Contested \\| sign |\n| ALPHA | ALFA |",
      "> Quoted wording.",
      "\\# not a heading",
      "see \\[s. 12] and \\[^1] here",
    ]);
    const parsed = parseDmd(dmd);
    expect(parsed.sections.map((s) => [s.level, s.heading])).toEqual([
      [1, "3 Likelihood of confusion"],
      [2, "3.1 Signs"],
    ]);
    expect(parsed.pages).toHaveLength(0);
  });

  it("shifts heading levels within 1–6, drops what it is told to, and reads bare text", () => {
    expect(htmlToDmd("<h5>A</h5><h6>B</h6>", { headingShift: 1 })).toBe("###### A\n\n###### B");
    // A line break of the source is a space; <br> and a line of <pre> are line breaks.
    expect(htmlToDmd("<p>jedna\n   dvě<br>tři</p><pre>a\nb</pre>")).toBe("jedna dvě\ntři\n\na\nb");
    expect(htmlToDmd('<nav>menu</nav><div class="share">x</div><p>Text</p>', { drop: [".share"] })).toBe("Text");
    expect(htmlToDmd("jen text <em>bez</em> odstavce")).toBe("jen text bez odstavce");
    expect(htmlToDmd("")).toBe("");
    expect(htmlLine("<p>Souhrn <b>materiálu</b></p>\n<p>dál</p>")).toBe("Souhrn materiálu dál");
  });

  it("makes a paragraph of a heading longer than a DMD heading may be", () => {
    const long = "x".repeat(320);
    expect(htmlToDmd(`<h2>${long}</h2>`)).toBe(long);
  });
});

describe("convertFile", () => {
  it("reads HTML, and keeps a spreadsheet or an unknown binary without text", async () => {
    expect(await convertFile({ url: "https://x.test/a.html", bytes: bytes("<html><body><h1>Nadpis</h1><p>Text</p></body></html>") })).toMatchObject({
      format: "html",
      status: "ok",
      dmd: "# Nadpis\n\nText",
    });
    // A ZIP container that is not a DOCX by name (XLSX) is not sent to the DOCX reader.
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    expect(await convertFile({ url: "https://x.test/priloha-6.xlsx", bytes: zip })).toMatchObject({ format: "xlsx", status: "unsupported", dmd: null });
    expect(await convertFile({ url: "https://x.test/file", bytes: new Uint8Array([1, 2, 3]) })).toMatchObject({ format: "bin", status: "unsupported" });
  });

  it("reports a broken PDF instead of throwing", async () => {
    const result = await convertFile({ url: "https://x.test/a.pdf", bytes: bytes("%PDF-1.7 not a pdf at all") });
    expect(result.format).toBe("pdf");
    expect(result.status).toBe("broken");
    expect(result.dmd).toBeNull();
  });
});

describe("createFetcher", () => {
  it("asks the source once, then answers from the cache; offline it asks nothing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "guidance-cache-"));
    try {
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        asked.push(url);
        if (url.endsWith("/missing")) return new Response("", { status: 404 });
        return new Response("tělo", { status: 200, headers: { "content-type": "text/plain" } });
      });
      const fetcher = createFetcher({ label: "test – guidance", pacer: new Pacer(0), cacheDir: dir });
      const first = await fetcher("https://x.test/a");
      const second = await fetcher("https://x.test/a");
      expect(new TextDecoder().decode(first.bytes)).toBe("tělo");
      expect(second.contentType).toBe("text/plain");
      expect(asked).toEqual(["https://x.test/a"]);
      await expect(fetcher("https://x.test/missing")).rejects.toThrow("HTTP 404");
      const offline = createFetcher({ label: "test – guidance", pacer: new Pacer(0), cacheDir: dir, offline: true });
      expect(new TextDecoder().decode((await offline("https://x.test/a")).bytes)).toBe("tělo");
      await expect(offline("https://x.test/b")).rejects.toThrow("not in the cache");
      expect(asked).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads again a file whose connection broke, three times at most", async () => {
    let calls = 0;
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("terminated"));
          },
        }),
        { status: 200 },
      );
    vi.stubGlobal("fetch", async () => (++calls < 3 ? broken() : new Response("celé", { status: 200 })));
    const fetcher = createFetcher({ label: "test – guidance", pacer: new Pacer(0), retryPauseMs: 0 });
    expect(new TextDecoder().decode((await fetcher("https://x.test/a.pdf")).bytes)).toBe("celé");
    expect(calls).toBe(3);
    calls = -10;
    await expect(fetcher("https://x.test/b.pdf")).rejects.toThrow("terminated");
    expect(calls).toBe(-7);
  });
});

describe("EDPB", () => {
  const listing = `
    <div class="view-documents-overview-documents__row">
      <div class="document-card document-card--opinion_board"><div class="document-card__content">
        <h3 class="document-card__title"><div class="document-card__title">
          Opinion 38/2026 on the processing of personal data under Article 10 GDPR </div></h3>
        <div class="document-card__document-type">Opinion of the Board (Art. 64)</div>
        <div class="document-card__date"><div class="document-opinion-board-card__document-date">
          <time datetime="2026-12-15T12:00:00Z">15 December 2026</time></div></div>
        <div class="document-card__topics"><span>#Legal basis</span> <span>#Law enforcement</span></div>
        <a class="document-card__link" href="/documents/opinion-of-the-board-art-64/opinion-382026-on-the-processing-of-personal-data-under_en">Read more about<div class="document-card__title">
          Opinion 38/2026 on the processing of personal data under Article 10 GDPR </div></a>
      </div></div>
    </div>
    <div class="view-documents-overview-documents__row">
      <div class="document-card document-card--guidance"><div class="document-card__content">
        <h3 class="document-card__title"><div class="document-card__title"> Template for Cross-Regulatory Cooperation Agreements </div></h3>
        <div class="document-card__document-type">Other guidance</div>
        <a class="document-card__link" href="/documents/other-guidance/template-for-cross-regulatory-cooperation-agreements-0_en">Read more</a>
      </div></div>
    </div>`;

  it("reads the cards of a listing page", () => {
    expect(parseEdpbListing(listing)).toEqual([
      {
        path: "/documents/opinion-of-the-board-art-64/opinion-382026-on-the-processing-of-personal-data-under",
        title: "Opinion 38/2026 on the processing of personal data under Article 10 GDPR",
        docType: "Opinion of the Board (Art. 64)",
        issuedOn: "2026-12-15",
        topics: ["Legal basis", "Law enforcement"],
      },
      {
        path: "/documents/other-guidance/template-for-cross-regulatory-cooperation-agreements-0",
        title: "Template for Cross-Regulatory Cooperation Agreements",
        docType: "Other guidance",
        issuedOn: null,
        topics: [],
      },
    ]);
    expect(parseEdpbListing("<main><p>No results</p></main>")).toEqual([]);
  });

  it("reports a listed document whose page fails as unreadable and reads the rest", async () => {
    const origin = "https://www.edpb.europa.eu";
    const opinion = "/documents/opinion-of-the-board-art-64/opinion-382026-on-the-processing-of-personal-data-under";
    const template = "/documents/other-guidance/template-for-cross-regulatory-cooperation-agreements-0";
    const ctx = {
      pacer: new Pacer(0),
      log: () => undefined,
      fetch: async (url: string) => {
        if (url === `${origin}/documents_en?page=0`) return { url, contentType: "text/html", bytes: bytes(listing) };
        if (url === `${origin}/documents_en?page=1`) return { url, contentType: "text/html", bytes: bytes("<html></html>") };
        if (url === `${origin}${opinion}_en`) throw new GuidanceHttpError(500, url);
        if (url === `${origin}${template}_en`) return { url, contentType: "text/html", bytes: bytes("<html><body><main><p>Text.</p></main></body></html>") };
        throw new GuidanceHttpError(404, url);
      },
    } satisfies GuidanceContext;
    const listed = [];
    for await (const doc of edpbCrawler.discover(ctx)) listed.push(doc);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({ source: "edpb", sourceId: opinion, unreadable: expect.stringContaining("500") });
    expect(listed[1]).toMatchObject({ source: "edpb", sourceId: template, title: "Template for Cross-Regulatory Cooperation Agreements" });
    expect("unreadable" in listed[1]).toBe(false);
    expect(edpbCrawler.recheckFiles).toBe(true);
  });

  it("reads a document page: state, current files, the group of earlier ones, text beside them", () => {
    const page = parseEdpbPage(`
      <article class="document-full"><div class="document-full__content">
        <div class="document-full__header"><h1 class="document-full__title"><div class="document-full__title">Guidelines 1/2024</div></h1>
          <ul class="document-full__meta"><li><div class="document-full__document-type">Guidelines</div></li>
          <li class="document-full__meta-item"><div class="document-full__version document-full__version__consultation_closed"> Public consultation closed </div></li></ul></div>
        <div class="document-full__public-consultation"><a class="document-full__public-consultation-link" href="/public-consultations/guidelines-12024_en">Go to the related public consultation</a></div>
        <p>The Board adopted the final version after public consultation.</p>
        <div class="document-full__files"><h2>Downloadable documents</h2>
          <div class="document-full__files-item document-full__files-item--latest-version"><article class="file">
            <div class="file__title"><a href="/system/files/2026-11/edpb_guidelines_202401_legitimateinterest_v2_en.pdf" type="application/pdf">Guidelines 1/2024 - Version 2.0</a></div>
            <div class="file__meta">PDF, 550.9 KB</div>
            <div class="file__actions"><a href="/system/files/2026-11/edpb_guidelines_202401_legitimateinterest_v2_en.pdf" class="file__link">Download Guidelines 1/2024 - Version 2.0</a></div></article></div>
          <details class="document-full__files-group document-full__files-group--details"><summary class="document-full__files-group--summary">
            <h4 class="document-full__files-group--title"> Previous versions and public consultation </h4></summary>
            <div class="document-full__files-items"><div class="document-full__files-item"><article class="file">
              <div class="file__title"><a href="/system/files/2024-10/edpb_guidelines_202401_legitimateinterest_en.pdf">Guidelines 1/2024 - Version 1.0</a></div>
              <div class="file__meta">PDF, 705.01 KB</div></article></div></div></details>
        </div>
        <div class="document-full__relevant-topics"><span>Related topics:</span> #Legal basis</div>
      </div></article>`);
    expect(page.status).toBe("Public consultation closed");
    expect(page.consultationUrl).toBe("https://www.edpb.europa.eu/public-consultations/guidelines-12024_en");
    expect(page.files).toEqual([
      { href: "/system/files/2026-11/edpb_guidelines_202401_legitimateinterest_v2_en.pdf", title: "Guidelines 1/2024 - Version 2.0", meta: "PDF, 550.9 KB", group: null },
      { href: "/system/files/2024-10/edpb_guidelines_202401_legitimateinterest_en.pdf", title: "Guidelines 1/2024 - Version 1.0", meta: "PDF, 705.01 KB", group: "Previous versions and public consultation" },
    ]);
    expect(htmlToDmd(page.bodyHtml)).toBe("The Board adopted the final version after public consultation.");
    expect(parseEdpbPage('<article class="document-full"><div class="document-full__content"><h1>X</h1></div></article>')).toEqual({ status: null, consultationUrl: null, files: [], bodyHtml: "" });
  });

  it("takes the number from the title and the language from the file name, or neither", () => {
    expect(edpbNumber("Guidelines 1/2024 on processing of personal data based on Article 6(1)(f) GDPR")).toBe("1/2024");
    expect(edpbNumber("Guidelines 05/2020 on consent under Regulation 2016/679")).toBe("05/2020");
    expect(edpbNumber("Template for Cross-Regulatory Cooperation Agreements")).toBeNull();
    expect(edpbFileLang("/system/files/2026-11/edpb_guidelines_202401_legitimateinterest_v2_en.pdf")).toBe("en");
    expect(edpbFileLang("/system/files/2021-04/edpb_guidelines_202005_consent_cs.pdf")).toBe("cs");
    expect(edpbFileLang("/system/files/2026-11/edpb_guidelines_202401_v1_v2_en_tc.docx")).toBe("en");
    expect(edpbFileLang("/system/files/2026-12/edpb_opinion_202638_art10.pdf")).toBeNull();
    expect(edpbFileLang("/system/files/2021-04/edpb_guidelines_202005_consent_de.pdf")).toBeNull();
  });
});

describe("ÚOOÚ", () => {
  it("takes the pages of the kept sections from the sitemap, without the section pages", () => {
    const xml = `<?xml version="1.0"?><urlset>
      <url><loc>https://uoou.gov.cz</loc></url>
      <url><loc>https://uoou.gov.cz/profesional/metodiky-a-doporuceni-pro-spravce</loc><lastmod>2024-01-01T00:00:00+00:00</lastmod></url>
      <url><loc>https://uoou.gov.cz/profesional/metodiky-a-doporuceni-pro-spravce/metodika-ke-kamerovym-systemum</loc>
        <lastmod>2025-06-02T08:00:00+00:00</lastmod><changefreq>weekly</changefreq></url>
      <url><loc>https://uoou.gov.cz/verejnost/qa-otazky-a-odpovedi/kamerove-systemy</loc></url>
      <url><loc>https://uoou.gov.cz/novinky/vse/neco</loc></url>
      <url><loc>https://uoou.gov.cz/en/information-on-data-protection</loc></url></urlset>`;
    expect(parseUoouSitemap(xml)).toEqual([
      { path: "/profesional/metodiky-a-doporuceni-pro-spravce/metodika-ke-kamerovym-systemum", lastmod: "2025-06-02T08:00:00+00:00" },
      { path: "/verejnost/qa-otazky-a-odpovedi/kamerove-systemy", lastmod: null },
    ]);
  });

  it("reads a page: heading, the section above it, text, linked files and pages", () => {
    const url = "https://uoou.gov.cz/profesional/metodiky-a-doporuceni-pro-spravce/metodika-ke-kamerovym-systemum";
    const page = parseUoouPage(
      `<html><body><nav>menu</nav><main id="mainblock"><div class="u-section-bg-pattern"><div class="container">
        <div class="u-breadcrumb-box"><ol class="u-breadcrumb"><li><a href="/">Úvod</a></li><li><a href="/profesional">Profesionál</a></li>
          <li><a href="/profesional/metodiky-a-doporuceni-pro-spravce">Metodiky a doporučení pro správce</a></li><li>Metodika ke kamerovým systémům</li></ol></div>
        <div class="u-info-box"><h1 class="u-h u-h--primary">Metodika ke kamerovým systémům</h1>
          <p>Metodika je snahou Úřadu zajistit lepší orientaci správců.</p>
          <p><a href="/media/clanky/dokumenty/metodika-kamerove-systemy-webpdf.pdf"><strong>Metodika k návrhu a provozování kamerových systémů</strong></a></p>
          <p>Viz též <a href="/profesional/qa-otazky-a-odpovedi/kamery-a-kamerove-systemy#x">Q&amp;A</a> a <a href="https://www.edpb.europa.eu/x">pokyny Sboru</a>.</p>
        </div></div></div></main><footer>patička</footer></body></html>`,
      url,
    );
    expect(page.title).toBe("Metodika ke kamerovým systémům");
    expect(page.breadcrumbs).toEqual(["Profesionál", "Metodiky a doporučení pro správce"]);
    expect(page.files).toEqual([{ url: "https://uoou.gov.cz/media/clanky/dokumenty/metodika-kamerove-systemy-webpdf.pdf", title: "Metodika k návrhu a provozování kamerových systémů" }]);
    expect(page.links).toEqual(["https://uoou.gov.cz/profesional/qa-otazky-a-odpovedi/kamery-a-kamerove-systemy"]);
    expect(htmlToDmd(page.bodyHtml)).toBe(
      "Metodika je snahou Úřadu zajistit lepší orientaci správců.\n\nMetodika k návrhu a provozování kamerových systémů\n\nViz též Q&A a pokyny Sboru.",
    );
  });
});

describe("EUIPO Guidelines", () => {
  const publication = (over: Partial<EuipoPublication>): EuipoPublication => ({
    Id: "1",
    Title: "Trade mark guidelines",
    ProductFamily: ["Trade mark Guidelines"],
    ProductReleaseVersion: ["Edition 2026"],
    Language: "en",
    CreatedOn: "2025-05-06T12:19:08",
    Version: "2",
    EntryIntoForce: "2026-07-01T00:00:00",
    EditionVersion: "1.2",
    AprpovalStatus: "FINAL",
    IsPubObsolete: null,
    ...over,
  });

  it("keeps the newest publication per family and language that is not marked obsolete", () => {
    const picked = pickEuipoPublications([
      publication({ Id: "2319054" }),
      publication({ Id: "2100000", ProductReleaseVersion: ["Edition 2025"], EntryIntoForce: "2025-03-31T00:00:00", IsPubObsolete: "Yes" }),
      publication({ Id: "2319140", Language: "cs", Title: "Metodické pokyny k ochranným známkám" }),
      publication({ Id: "2319336", Language: "sk" }),
      // The portal leaves this superseded Czech edition unmarked: the newer one wins.
      publication({ Id: "2058510", Language: "cs", ProductFamily: ["Design Guidelines"], ProductReleaseVersion: ["Edition 2023"], EntryIntoForce: "2023-03-31T00:00:00" }),
      publication({ Id: "2318737", Language: "cs", ProductFamily: ["Design Guidelines"] }),
      publication({ Id: "2330038", ProductFamily: ["Craft GI Guidelines"] }),
      publication({ Id: "9", ProductFamily: null, EntryIntoForce: null }),
    ]);
    expect(picked.map((p) => p.Id)).toEqual(["2319054", "2319140", "2318737"]);
  });

  it("reads a topic id from its address and the topic's HTML from the page answer", () => {
    expect(euipoTopicId("/2319054/2445755/trade-mark-guidelines/1-introduction")).toBe("2445755");
    expect(euipoTopicId("/2319054")).toBeNull();
    expect(
      euipoPageHtml({ Regions: [{ Entities: [{ topicBody: { Fragments: [{ Html: "<h1>1 Introduction</h1>" }, { Html: "<p>Text</p>" }] } }, {}] }, {}] }),
    ).toBe("<h1>1 Introduction</h1>\n<p>Text</p>");
    expect(euipoPageHtml({})).toBe("");
    // Text the edition removed (class "deleted") is dropped, its replacement ("inserted") stays.
    expect(
      euipoPageHtml({
        Regions: [
          {
            Entities: [
              {
                topicBody: {
                  Fragments: [
                    {
                      Html: '<h1 class="title topictitle1"><span class="keyword deleted">5.13 </span><span class="keyword inserted">5.12 </span>Důvody neplatnosti</h1> <div class="body conbody"><p class="p"><span class="keyword deleted">The application must be <strong>signed</strong>.</span> <span class="keyword inserted">For signatures, see 3.4.</span></p></div>',
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ).toBe(
      '<h1 class="title topictitle1"><span class="keyword inserted">5.12 </span>Důvody neplatnosti</h1> <div class="body conbody"><p class="p"> <span class="keyword inserted">For signatures, see 3.4.</span></p></div>',
    );
    // The navigation under a topic (its subtopics, its parent) is not its text.
    expect(
      euipoPageHtml({
        Regions: [
          {
            Entities: [
              {
                topicBody: {
                  Fragments: [
                    {
                      Html: '<h1 class="title topictitle1">Section 1 Means of communication</h1> <div class="body conbody"><p class="p">Text.</p></div> <div class="related-links"> <ul class="ullinks"><li class="link ulchildlink"><strong><a href="/7/1/x">1 Introduction</a></strong><br/></li></ul> <div class="familylinks"><div class="parentlink"><strong>Parent topic:</strong> <a href="/7/0/y">Part A</a></div></div> </div>',
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    ).toBe('<h1 class="title topictitle1">Section 1 Means of communication</h1> <div class="body conbody"><p class="p">Text.</p></div>');
  });

  it("walks the table of contents in reading order, with the headings above each topic", async () => {
    const toc: Record<string, unknown[]> = {
      "/api/toc/7": [
        { Id: "t1", Title: "Trade mark guidelines", Url: null, HasChildNodes: true },
        { Id: "t9", Title: " ", Url: null, HasChildNodes: false },
      ],
      "/api/toc/7/t1": [
        { Id: "t1-k2", Title: "1 Introduction", Url: "/7/100/trade-mark-guidelines/1-introduction", HasChildNodes: false },
        { Id: "t1-k8", Title: "Part C Opposition", Url: "/7/200/trade-mark-guidelines/part-c-opposition", HasChildNodes: true },
      ],
      "/api/toc/7/t1-k8": [{ Id: "t1-k9", Title: "Section 2  Double identity", Url: "/7/300/trade-mark-guidelines/section-2", HasChildNodes: false }],
    };
    const asked: string[] = [];
    const ctx = {
      fetch: async (url: string) => {
        const key = new URL(url).pathname;
        asked.push(key);
        return { url, contentType: "application/json", bytes: bytes(JSON.stringify(toc[key])) };
      },
    } as unknown as GuidanceContext;
    expect(await readEuipoToc(ctx, "7")).toEqual([
      { topicId: "100", title: "1 Introduction", path: ["Trade mark guidelines"], url: "https://guidelines.euipo.europa.eu/7/100/trade-mark-guidelines/1-introduction" },
      { topicId: "200", title: "Part C Opposition", path: ["Trade mark guidelines"], url: "https://guidelines.euipo.europa.eu/7/200/trade-mark-guidelines/part-c-opposition" },
      { topicId: "300", title: "Section 2 Double identity", path: ["Trade mark guidelines", "Part C Opposition"], url: "https://guidelines.euipo.europa.eu/7/300/trade-mark-guidelines/section-2" },
    ]);
    expect(asked).toEqual(["/api/toc/7", "/api/toc/7/t1", "/api/toc/7/t1-k8"]);
  });
});

describe("ÚPV ČR a ÚPV SR", () => {
  it("reads the Czech table: the part beside each link names the document", () => {
    const page = parseUpvPage(
      `<html><head><title>Praktická pomůcka pro řízení před Úřadem | Úřad průmyslového vlastnictví</title></head><body>
       <h1>Úřad průmyslového vlastnictví</h1><a href="/informacni-zdroje/prakticka-pomucka-pro-rizeni-pred-uradem">Praktická pomůcka pro řízení před Úřadem</a>
       <table><tr><td>ČÁST F</td><td><span class="tdu"><a title="Metodické pokyny - ochranné známky" href="/files/uploads/PDF_Dokumenty/prakticka_pomucka_rizeni_upv/2025/F_ochranne-znamky_2025.pdf">OCHRANNÉ ZNÁMKY</a></span> (pdf, 822 kB)</td></tr>
       <tr><td>ČÁST G1</td><td><a href="/files/uploads/PDF_Dokumenty/prakticka_pomucka_rizeni_upv/2024/G1_sporna_rizeni_technicka_reseni_2024B.pdf"><span class="tdu">SPORNÁ ŘÍZENÍ (ve věci technických řešení</span></a> (pdf, 443 kB)</td></tr></table></body></html>`,
      UPV_CZ,
    );
    expect(page.heading).toBe("Praktická pomůcka pro řízení před Úřadem");
    expect(page.links).toEqual([
      { title: "OCHRANNÉ ZNÁMKY", label: "ČÁST F", fileUrl: "https://upv.gov.cz/files/uploads/PDF_Dokumenty/prakticka_pomucka_rizeni_upv/2025/F_ochranne-znamky_2025.pdf" },
      { title: "SPORNÁ ŘÍZENÍ (ve věci technických řešení", label: "ČÁST G1", fileUrl: "https://upv.gov.cz/files/uploads/PDF_Dokumenty/prakticka_pomucka_rizeni_upv/2024/G1_sporna_rizeni_technicka_reseni_2024B.pdf" },
    ]);
  });

  it("reads the Slovak list: the link text is the name", () => {
    const page = parseUpvPage(
      `<html><head><title>Metodiky | Úrad priemyselného vlastníctva Slovenskej republiky</title></head><body><ul>
       <li><a href="https://www.indprop.gov.sk/swift_data/source/pdf/metodika_konania/Mk_02_2017_V12_Patenty.pdf" target="_blank">Metodika konania – Patenty</a> (PDF, 1,7 MB)</li>
       <li><a href="https://www.indprop.gov.sk/swift_data/source/pdf/metodika_konania/Mk_02_2017_V12_Patenty.pdf">znovu</a></li>
       <li><a href="/swift_data/source/pdf/jine/formular.pdf">Formulár</a></li></ul></body></html>`,
      UPV_SK,
    );
    expect(page.heading).toBe("Metodiky");
    expect(page.links).toEqual([{ title: "Metodika konania – Patenty", label: null, fileUrl: "https://www.indprop.gov.sk/swift_data/source/pdf/metodika_konania/Mk_02_2017_V12_Patenty.pdf" }]);
  });
});

describe("NÚKIB", () => {
  const item = {
    _id: "6a144cd6c46736b250041952",
    _modified: 1779715379,
    _published: "2026-05-25 15:00",
    title: " Bezpečná likvidace informací a dat: režim vyšších povinností ",
    status: "READY: Připraveno k publikaci",
    tlp: "TLP:CLEAR",
    author: "Národní úřad pro kybernetickou a informační bezpečnost",
    summary: "<p>Pravidla likvidace musí být nastavena <strong>přiměřeně</strong>.</p>",
    content: "",
    content_sections: '[{"title": "Unijní notifikace <oznámení>", "content": "<p>Oznámení je formální krok.</p>"}, {"title": "", "content": "<ul><li>bod</li></ul>"}]',
    tags: ["Zákon o kybernetické bezpečnosti:blue", "Bezpečnostní opatření:blue"],
    category: "Metodiky a doporučení:blue",
    files: [
      { _id: "6a144c71bca8b5c07c0f7e8c", path: "/storage/uploads/2026/05/25/bezpecna likvidace_v1.pdf", title: "Bezpecna likvidace v1", mime: "application/pdf", size: 4029602, _hash: "f83526cb0fdbfff866faa532d3833f05" },
      { _id: "x2", path: "/2026/10/07/priloha-6.xlsx", title: "" },
      { _id: "x3" },
    ],
  };

  it("drops the colour of a label and joins summary, body and sections into one text", () => {
    expect(nukibLabel("Metodiky a doporučení:blue")).toBe("Metodiky a doporučení");
    expect(nukibLabel("Akt o kybernetické odolnosti (CRA):teal")).toBe("Akt o kybernetické odolnosti (CRA)");
    expect(htmlToDmd(nukibItemHtml(item))).toBe("Pravidla likvidace musí být nastavena přiměřeně.\n\n## Unijní notifikace <oznámení>\n\nOznámení je formální krok.\n\n– bod");
  });

  it("builds file addresses from either shape of the path", () => {
    expect(nukibFiles(item)).toEqual([
      { key: "6a144c71bca8b5c07c0f7e8c", title: "Bezpecna likvidace v1", fileUrl: "https://portal.nukib.gov.cz/storage/uploads/2026/05/25/bezpecna%20likvidace_v1.pdf", fingerprint: "f83526cb0fdbfff866faa532d3833f05" },
      { key: "x2", title: "priloha-6.xlsx", fileUrl: "https://portal.nukib.gov.cz/storage/uploads/2026/10/07/priloha-6.xlsx", fingerprint: null },
    ]);
  });

  it("describes the document in the portal's own words", async () => {
    const raw = { url: "https://portal.nukib.gov.cz/api/v1/cockpit/content/materialy/6a144cd6c46736b250041952", contentType: "application/json", bytes: bytes("{}") };
    const doc = nukibDoc(item, NUKIB_COLLECTIONS[0], raw);
    expect(doc).toMatchObject({
      source: "nukib",
      sourceId: "materialy:6a144cd6c46736b250041952",
      url: "https://portal.nukib.gov.cz/informacni-servis/podpurne-materialy/6a144cd6c46736b250041952",
      title: "Bezpečná likvidace informací a dat: režim vyšších povinností",
      docType: "Metodiky a doporučení",
      issuedOn: "2026-05-25",
      topics: ["Zákon o kybernetické bezpečnosti", "Bezpečnostní opatření"],
      fingerprint: "1779715379",
      meta: { collection: "materialy", tlp: "TLP:CLEAR", portalStatus: "READY: Připraveno k publikaci" },
    });
    const parts = await doc.parts();
    expect(parts.map((p) => [p.kind, p.key, p.lang])).toEqual([
      ["text", "body", "cs"],
      ["file", "6a144c71bca8b5c07c0f7e8c", null],
      ["file", "x2", null],
    ]);
  });
});

describe("NBÚ SR", () => {
  const hub: NbuArticle = {
    basic: { ID: "617", name: "Metodiky", link: "/metodiky/", chan: "2026-12-14 07:13:26" },
    vars: {
      obsah:
        '<p>Úvod.</p><ul><li><a href="/som-pzs/">Som PZS?</a></li><li><a href="https://nis2.nbu.gov.sk/pomocka/?x=1">Pomôcka</a></li>' +
        '<li><a href="/riadenie-rizik/#kotva">Riadenie rizík</a></li><li><a href="/data/att/1.pdf">súbor</a></li><li><a href="/som-pzs/">znovu</a></li><li><a href="/subor.pdf">pdf</a></li></ul>',
    },
    comps: {
      www_1: { temp1: "<header>Metodiky</header>", filter1: { pars: { artpro: "5" }, data: { items: ["648", "649", "648"] } }, filter3: { pars: {}, data: { items: [] } } },
      "www.sidebar_1": [],
    },
  };
  const file: NbuArticle = {
    basic: { ID: "648", name: "Identifikácia prevádzkovateľa základnej služby ", link: "/identifikacia/", chan: "2025-01-15 14:58:34" },
    vars: { ID: "648", nazov: "Identifikácia", ART_EDIT: "" },
    comps: {
      "www.list_1": {
        if3: '<div><a href="/data/att/3024.pdf" download="identifikacia.pdf" class="link">\r\n Identifikácia prevádzkovateľa základnej služby\r\n</a><span class="text-sm">(pdf, 568.71 kB)<span class="sr-only">. Kliknutím stiahnete súbor.</span></span></div>',
      },
      www_1: { cond2: '<div><a href="/data/att/3024.pdf" download="" class="link mr-1">\r\n Stiahnuť súbor\r\n</a></div>' },
    },
  };

  it("finds what a page lists and links, and where an address is looked up", () => {
    expect(nbuListedIds(hub)).toEqual(["648", "649"]);
    expect(nbuLinkedPaths(hub)).toEqual(["som-pzs", "riadenie-rizik"]);
    expect(nbuListedIds(file)).toEqual([]);
    // sha256("metodiky") = 5bd…: the site's table is split by the first three hex digits.
    expect(nbuLocUrl("metodiky")).toMatch(/^https:\/\/www\.nbu\.gov\.sk\/data\/stat\/loc\/[0-9a-f]{3}\.json$/);
  });

  it("finds a file entry's attachment once, under its name", () => {
    expect(nbuAttachments(file)).toEqual([{ fileUrl: "https://www.nbu.gov.sk/data/att/3024.pdf", title: "Identifikácia prevádzkovateľa základnej služby", note: "pdf, 568.71 kB" }]);
    expect(nbuAttachments({ ...file, comps: { www_1: file.comps!.www_1 } })).toEqual([{ fileUrl: "https://www.nbu.gov.sk/data/att/3024.pdf", title: "Identifikácia prevádzkovateľa základnej služby", note: null }]);
    expect(nbuAttachments(hub)).toEqual([{ fileUrl: "https://www.nbu.gov.sk/data/att/1.pdf", title: "súbor", note: null }]);
  });
});
