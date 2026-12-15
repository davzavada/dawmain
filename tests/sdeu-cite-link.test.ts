import { afterEach, describe, expect, it, vi } from "vitest";
import { curiaCiteUrl, curiaDecisionDocId, getCuriaDocument, type CuriaHit } from "@/src/sources/curia";
import { eurlexEcliUrl, getEurlexDocument } from "@/src/sources/eurlex";

/**
 * The address a read CJEU text is cited from (2026-12-15: a memo linked
 * five judgments to publications.europa.eu/resource/ecli/…, which answers a
 * browser "Resource not found"). The text still comes from Cellar; the link
 * goes to the document's own curia.europa.eu page.
 */

const LONG_HTML = (word: string) => `<html><body><p>${`${word} judgment text paragraph. `.repeat(30)}</p></body></html>`;
const hit = (docType: string, logicDocId: string, ecli: string): CuriaHit => ({ docType, logicDocId, ecli, url: null });

function stub(answer: (url: string) => Response) {
  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      sent.push(url);
      return answer(url);
    }),
  );
  return sent;
}
const listing = (ecli: string, docs: Array<[string, string]>) =>
  new Response(
    JSON.stringify({
      totalHits: 1,
      searchHits: [
        {
          content: { publishedId: "F-144/15" },
          innerHits: { document: { searchHits: docs.map(([docTypeCode, logicDocId]) => ({ document: { docTypeCode, logicDocId, ecli } })) } },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

afterEach(() => vi.unstubAllGlobals());

describe("curiaCiteUrl", () => {
  it("links the document's own Curia page when its docid is known", () => {
    expect(curiaCiteUrl({ docId: "id_180829", ecli: "ECLI:EU:F:2016:139" }, "en")).toBe(
      "https://curia.europa.eu/juris/document/document.jsf?text=&docid=180829&doclang=EN",
    );
  });
  it("links Curia's documents under the ECLI when only the ECLI is known", () => {
    expect(curiaCiteUrl({ ecli: "ECLI:EU:F:2016:139", celex: "62015FJ0144" }, "cs")).toBe(
      "https://curia.europa.eu/juris/documents.jsf?critereEcli=ECLI%3AEU%3AF%3A2016%3A139&language=cs",
    );
  });
  it("links the EUR-Lex page of a CELEX, never Cellar's resource address", () => {
    const url = curiaCiteUrl({ celex: "62018CJ0311" }, "en");
    expect(url).toBe("https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:62018CJ0311");
    expect(url).not.toContain("publications.europa.eu");
  });
});

describe("curiaDecisionDocId", () => {
  const ecli = "ECLI:EU:F:2016:139";
  it("takes the decision itself, not its summary", () => {
    expect(curiaDecisionDocId([hit("ARRET_SOM", "id_184630", ecli), hit("ARRET", "id_180829", ecli)], ecli)).toBe("180829");
    expect(curiaDecisionDocId([hit("RES", "id_261283", ecli), hit("ARRET", "id_261282", ecli)], ecli)).toBe("261282");
    expect(curiaDecisionDocId([hit("CONCL", "id_221826", ecli)], ecli)).toBe("221826");
    // A judgment not published in the Reports: ARRET_NP is its text, ARRET_DR the information notice.
    expect(curiaDecisionDocId([hit("ARRET_NP", "id_282545", ecli), hit("ARRET_DR", "id_293339", ecli)], ecli)).toBe("282545");
  });
  it("does not pick among several versions, nor a document of another ECLI", () => {
    expect(curiaDecisionDocId([hit("ARRET_EXT", "id_5", ecli), hit("ARRET_DR", "id_6", ecli)], ecli)).toBeUndefined();
    expect(curiaDecisionDocId([hit("ARRET", "id_1", ecli), hit("ARRET", "id_2", ecli)], ecli)).toBeUndefined();
    expect(curiaDecisionDocId([hit("ARRET", "id_1", "ECLI:EU:C:2020:559")], ecli)).toBeUndefined();
    expect(curiaDecisionDocId([hit("ARRET", "id_null", ecli)], ecli)).toBeUndefined();
  });
});

describe("getCuriaDocument: the link of a text read from Cellar", () => {
  it("by ECLI: the Curia page of the judgment, looked up by its ECLI", async () => {
    const ecli = "ECLI:EU:F:2098:1";
    const sent = stub((url) =>
      url.includes("elastic-connector")
        ? listing(ecli, [["ARRET_SOM", "id_184630"], ["ARRET", "id_180829"]])
        : new Response(LONG_HTML("lorenzet"), { status: 200, headers: { "content-language": "en" } }),
    );
    const document = await getCuriaDocument({ ecli });
    expect(document.via).toBe("cellar");
    expect(document.url).toBe("https://curia.europa.eu/juris/document/document.jsf?text=&docid=180829&doclang=EN");
    expect(sent.filter((url) => url.includes("elastic-connector"))).toHaveLength(1);
  });

  it("by ECLI, lookup failing: Curia's ECLI link — the read does not fail", async () => {
    const ecli = "ECLI:EU:F:2098:2";
    stub((url) =>
      url.includes("elastic-connector")
        ? new Response("no", { status: 503 })
        : new Response(LONG_HTML("lookupdown"), { status: 200, headers: { "content-language": "en" } }),
    );
    const document = await getCuriaDocument({ ecli });
    expect(document.url).toBe("https://curia.europa.eu/juris/documents.jsf?critereEcli=ECLI%3AEU%3AF%3A2098%3A2&language=en");
  });

  it("with a logic_doc_id: its page, without a lookup", async () => {
    const sent = stub(() => new Response(LONG_HTML("withdocid"), { status: 200, headers: { "content-language": "en" } }));
    const document = await getCuriaDocument({ ecli: "ECLI:EU:C:2098:3", logicDocId: "id_990301" });
    expect(document.url).toBe("https://curia.europa.eu/juris/document/document.jsf?text=&docid=990301&doclang=EN");
    expect(sent.some((url) => url.includes("elastic-connector"))).toBe(false);
  });

  it("by CELEX alone: the EUR-Lex page, without a lookup", async () => {
    const sent = stub(() => new Response(LONG_HTML("celexonly"), { status: 200, headers: { "content-language": "en" } }));
    const document = await getCuriaDocument({ celex: "62098CJ0004" });
    expect(document.url).toBe("https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:62098CJ0004");
    expect(sent.some((url) => url.includes("elastic-connector"))).toBe(false);
  });

  it("from the InfoCuria blob: the document's page, not the download address", async () => {
    stub(() => new Response(LONG_HTML("blobpage"), { status: 200 }));
    const document = await getCuriaDocument({ logicDocId: "id_990305" });
    expect(document.via).toBe("infocuria-blob");
    expect(document.url).toBe("https://curia.europa.eu/juris/document/document.jsf?text=&docid=990305&doclang=EN");
  });
});

describe("eurlex_get_document by ECLI", () => {
  it("links the EUR-Lex page of the ECLI", async () => {
    expect(eurlexEcliUrl("ECLI:EU:F:2016:139", "en")).toBe(
      "https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=ecli:ECLI%3AEU%3AF%3A2016%3A139",
    );
    stub(() => new Response(LONG_HTML("eurlexecli"), { status: 200, headers: { "content-language": "en" } }));
    const document = await getEurlexDocument({ ecli: "ECLI:EU:C:2098:6" });
    expect(document.url).toBe("https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=ecli:ECLI%3AEU%3AC%3A2098%3A6");
  });
});
