/**
 * The databases the home page lists, with the shape of their status and the
 * time format the badges use. Pure data and formatting, no I/O: the client
 * components that render the badges (app/_ui/sources.tsx) import it, the
 * checks themselves stay on the server (./status.ts, GET /api/status).
 */

export interface DatabaseStatus {
  /** The canary id - a stable key the page hangs its icon on. */
  id: string;
  /** Display name of the database. */
  label: string;
  group: DatabaseGroup;
  /** Where a human can verify the source themselves. */
  href: string;
  ok: boolean | null;
  /** Epoch ms of the observation behind `ok`, null when unknown. */
  at: number | null;
  /** "kontrola" = canary, null = unknown. */
  via: "kontrola" | null;
  detail?: string;
}

/**
 * The headings the home page sorts the public databases under, in this order
 * (Slovensko = the slov-lex.sk sources, shown with the Slovak flag; the home
 * page puts it last, below the Pro group).
 * A "Pro" database (UKAŽ, switched on per account) is listed in the Pro group
 * instead, beside Vlastní soubory and Zotero (app/_ui/pro-sources.tsx).
 */
export const DATABASE_GROUPS = ["Judikatura", "Předpisy", "Slovensko"] as const;
export type DatabaseGroup = (typeof DATABASE_GROUPS)[number] | "Pro";

/**
 * The courts the case-law mirror holds (src/sources/mirror.ts), by the
 * source id its /v1/status reports them under. The home page lists them
 * apart, as "Interní databáze", with how many decisions each holds.
 */
export type MirrorSourceId = "ns" | "nss" | "us" | "justice";

/**
 * The authorities whose guidance the mirror holds (guidance_doc.source),
 * under the field the home page sorts them by. Spelled out, not imported
 * from src/mirror/guidance: this module goes to the browser.
 * tests/guidance-web.test.ts pins the ids to GUIDANCE_SOURCES.
 */
export type GuidanceSourceId = "edpb" | "uoou" | "euipo" | "upv_cz" | "upv_sk" | "nukib" | "nbu_sk";

export interface GuidanceAuthority {
  source: GuidanceSourceId;
  /** The name the row shows. */
  label: string;
  /** The authority's full name, for the tooltip and screen readers. */
  name: string;
  /** Where the authority publishes the documents. */
  href: string;
}

export const GUIDANCE_FIELDS: Array<{ field: string; authorities: GuidanceAuthority[] }> = [
  {
    field: "Osobní údaje",
    authorities: [
      { source: "edpb", label: "EDPB", name: "Evropský sbor pro ochranu osobních údajů", href: "https://www.edpb.europa.eu/documents_en" },
      {
        source: "uoou",
        label: "ÚOOÚ",
        name: "Úřad pro ochranu osobních údajů",
        href: "https://uoou.gov.cz/profesional/metodiky-a-doporuceni-pro-spravce",
      },
    ],
  },
  {
    field: "Duševní vlastnictví",
    authorities: [
      { source: "euipo", label: "EUIPO Guidelines", name: "Úřad Evropské unie pro duševní vlastnictví", href: "https://guidelines.euipo.europa.eu" },
      {
        source: "upv_cz",
        label: "ÚPV",
        name: "Úřad průmyslového vlastnictví",
        href: "https://upv.gov.cz/informacni-zdroje/prakticka-pomucka-pro-rizeni-pred-uradem",
      },
      {
        source: "upv_sk",
        label: "ÚPV SR",
        name: "Úrad priemyselného vlastníctva Slovenskej republiky",
        href: "https://www.indprop.gov.sk/Dokumenty-a-formulare/metodiky",
      },
    ],
  },
  {
    field: "Kybernetická bezpečnost",
    authorities: [
      { source: "nukib", label: "NÚKIB", name: "Národní úřad pro kybernetickou a informační bezpečnost", href: "https://portal.nukib.gov.cz" },
      { source: "nbu_sk", label: "NBÚ SR", name: "Národný bezpečnostný úrad", href: "https://www.nbu.gov.sk" },
    ],
  },
];

/** Documents per authority; one the mirror did not report is missing. */
export type GuidanceCounts = Partial<Record<GuidanceSourceId, number>>;

/**
 * What GET /api/status/mirror answers: decisions per mirrored court and, under
 * `guidance`, documents per authority. A court the mirror did not report is
 * missing; so is `guidance` when the mirror did not answer for it.
 */
export type MirrorCounts = Partial<Record<MirrorSourceId, number>> & { guidance?: GuidanceCounts };

/**
 * The databases shown on the page, each tied to the SOURCE constant its
 * client reports under and to the probe canary that can stand in for it.
 *
 * Not every source has a row: the first screen of the home page holds this
 * list, the way down and the rising sun, and one row more pushes the sun
 * under the edge of a 1080p window. infoSoud (the infosoud_get_case tool)
 * is therefore not listed; dawmain_probe_sources still checks it.
 */
export const DATABASES: Array<{
  label: string;
  group: DatabaseGroup;
  href: string;
  source: string;
  canaryId: string;
  /**
   * Further canaries behind the same row: the row is one database to the
   * reader, read from more than one site. Its light is green only when all
   * of them answer, and the failing site is named when one does not.
   */
  alsoCanaryIds?: string[];
  /** Set for a court the case-law mirror holds. */
  mirror?: MirrorSourceId;
}> = [
  {
    label: "Nejvyšší soud",
    group: "Judikatura",
    href: "https://rozhodnuti.nsoud.cz",
    source: "Nejvyšší soud",
    canaryId: "ns",
    mirror: "ns",
  },
  {
    label: "Nejvyšší správní soud",
    group: "Judikatura",
    href: "https://vyhledavac.nssoud.cz",
    source: "Nejvyšší správní soud",
    canaryId: "nss",
    mirror: "nss",
  },
  {
    label: "Ústavní soud",
    group: "Judikatura",
    href: "https://nalus.usoud.cz",
    source: "Ústavní soud (NALUS)",
    canaryId: "nalus",
    mirror: "us",
  },
  {
    label: "Obecné soudy",
    group: "Judikatura",
    href: "https://rozhodnuti.justice.cz",
    source: "rozhodnuti.justice.cz",
    canaryId: "justice",
    mirror: "justice",
  },
  {
    label: "Soudní dvůr EU",
    group: "Judikatura",
    href: "https://infocuria.curia.europa.eu",
    source: "CJEU (InfoCuria)",
    canaryId: "curia",
  },
  {
    label: "e-Sbírka",
    group: "Předpisy",
    href: "https://www.e-sbirka.cz",
    source: "e-Sbírka",
    canaryId: "esbirka-api",
  },
  {
    label: "Poslanecká sněmovna",
    group: "Předpisy",
    href: "https://www.psp.cz/sqw/tisky.sqw",
    source: "Poslanecká sněmovna (psp.cz)",
    canaryId: "psp",
  },
  {
    label: "EUR-Lex",
    group: "Předpisy",
    href: "https://eur-lex.europa.eu",
    source: "EUR-Lex (Cellar)",
    canaryId: "cellar-sparql",
  },
  // The SOURCE strings are spelled out, not imported from slovlex-base: this
  // module goes to the browser (app/_ui/sources.tsx) and the clients do
  // network I/O. tests/slovlex-integration.test.ts pins them to the constants.
  {
    label: "Zbierka zákonov SR",
    group: "Slovensko",
    href: "https://www.slov-lex.sk/ezbierky/vyhladavanie-pravnych-predpisov",
    source: "Slov-Lex (Zbierka zákonov SR)",
    canaryId: "slovlex-zbierka",
  },
  {
    label: "eLegislatíva",
    group: "Slovensko",
    href: "https://www.slov-lex.sk/elegislativa/legislativne-procesy",
    source: "Slov-Lex (eLegislatíva)",
    canaryId: "slovlex-lp",
  },
  {
    label: "Súdne rozhodnutia SR",
    group: "Slovensko",
    href: "https://www.slov-lex.sk/sudne-rozhodnutia/vseobecne-sudy-sr",
    source: "Slov-Lex (súdne rozhodnutia)",
    canaryId: "slovlex-sudy",
    // The Ústavný súd SR is read from its own site (ustavnysud.sk): one row with the other Slovak courts.
    alsoCanaryIds: ["ussr"],
  },
  {
    label: "UKAŽ",
    group: "Pro",
    href: "https://cuni.primo.exlibrisgroup.com/discovery/search?vid=420CKIS_INST:UKAZ",
    source: "UKAŽ (Univerzita Karlova, Primo)",
    canaryId: "primo",
  },
];

/** "14:07" in Prague time - what the light is as of. */
export function formatTime(at: number): string {
  return new Intl.DateTimeFormat("cs-CZ", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Prague",
  }).format(new Date(at));
}
