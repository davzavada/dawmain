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
 * The countries the home page sorts the public databases under, in this
 * order, each card with its flag: Czech sources, the EU's, Slovak ones
 * (asked only when the question is about Slovakia).
 * A "Pro" database (UKAŽ, switched on per account) is listed in the Pro group
 * instead, beside Vlastní soubory and Zotero (app/_ui/pro-sources.tsx).
 */
export const DATABASE_GROUPS = ["Česko", "EU", "Slovensko"] as const;
export type DatabaseGroup = (typeof DATABASE_GROUPS)[number] | "Pro";
export type Country = (typeof DATABASE_GROUPS)[number];

/**
 * The courts the case-law mirror holds (src/sources/mirror.ts), by the
 * source id its /v1/status reports them under.
 */
export type MirrorSourceId = "ns" | "nss" | "us" | "justice";

/**
 * What the home page counts in the mirror: decisions per court, the acts of
 * e-Sbírka, the Chamber's tisky and ODok's materials. Each row of
 * "Interní databáze" shows its count; MIRROR_UNIT names what is counted.
 */
export type MirrorCountId = MirrorSourceId | "esbirka" | "psp" | "odok";

export const MIRROR_UNIT: Record<MirrorCountId, string> = {
  ns: "rozhodnutí",
  nss: "rozhodnutí",
  us: "rozhodnutí",
  justice: "rozhodnutí",
  esbirka: "předpisů",
  psp: "tisků",
  odok: "materiálů",
};

/**
 * The authorities whose guidance the mirror holds (guidance_doc.source),
 * under the field the home page sorts them by. Spelled out, not imported
 * from src/mirror/guidance: this module goes to the browser.
 * tests/guidance-web.test.ts pins the ids to GUIDANCE_SOURCES.
 */
export type GuidanceSourceId = "edpb" | "uoou" | "euipo" | "upv_cz" | "upv_sk" | "nukib" | "nbu_sk";

export interface GuidanceAuthority {
  source: GuidanceSourceId;
  /** The card it is listed in. */
  country: Country;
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
      { source: "edpb", country: "EU", label: "EDPB", name: "Evropský sbor pro ochranu osobních údajů", href: "https://www.edpb.europa.eu/documents_en" },
      {
        source: "uoou", country: "Česko",
        label: "ÚOOÚ",
        name: "Úřad pro ochranu osobních údajů",
        href: "https://uoou.gov.cz/profesional/metodiky-a-doporuceni-pro-spravce",
      },
    ],
  },
  {
    field: "Duševní vlastnictví",
    authorities: [
      { source: "euipo", country: "EU", label: "EUIPO Guidelines", name: "Úřad Evropské unie pro duševní vlastnictví", href: "https://guidelines.euipo.europa.eu" },
      {
        source: "upv_cz", country: "Česko",
        label: "ÚPV",
        name: "Úřad průmyslového vlastnictví",
        href: "https://upv.gov.cz/informacni-zdroje/prakticka-pomucka-pro-rizeni-pred-uradem",
      },
      {
        source: "upv_sk", country: "Slovensko",
        label: "ÚPV SR",
        name: "Úrad priemyselného vlastníctva Slovenskej republiky",
        href: "https://www.indprop.gov.sk/Dokumenty-a-formulare/metodiky",
      },
    ],
  },
  {
    field: "Kybernetická bezpečnost",
    authorities: [
      { source: "nukib", country: "Česko", label: "NÚKIB", name: "Národní úřad pro kybernetickou a informační bezpečnost", href: "https://portal.nukib.gov.cz" },
      { source: "nbu_sk", country: "Slovensko", label: "NBÚ SR", name: "Národný bezpečnostný úrad", href: "https://www.nbu.gov.sk" },
    ],
  },
];

/** Documents per authority; one the mirror did not report is missing. */
export type GuidanceCounts = Partial<Record<GuidanceSourceId, number>>;

/**
 * What GET /api/status/mirror answers: the count of each mirrored database
 * (MirrorCountId) and, under `guidance`, documents per authority. One the
 * mirror did not report is missing; so is `guidance` when the mirror did not
 * answer for it.
 */
export type MirrorCounts = Partial<Record<MirrorCountId, number>> & { guidance?: GuidanceCounts };

/**
 * The databases shown on the page, each tied to the SOURCE constant its
 * client reports under and to the probe canary that can stand in for it.
 *
 * A row the mirror holds (`mirror`) shows its count inside "Interní
 * databáze", under its `kind`; the others show their status light.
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
  /** Set for a database the mirror holds: what its count is. */
  mirror?: MirrorCountId;
  /** The heading it is listed under inside "Interní databáze". */
  kind?: "Judikatura" | "Předpisy a legislativa";
  /**
   * No canary watches it (ODok: its portal forbids robots, the open data are
   * a file of megabytes): without its count the row says "neověřeno".
   */
  unchecked?: true;
}> = [
  {
    label: "Nejvyšší soud",
    group: "Česko",
    href: "https://rozhodnuti.nsoud.cz",
    source: "Nejvyšší soud",
    canaryId: "ns",
    mirror: "ns",
    kind: "Judikatura",
  },
  {
    label: "Nejvyšší správní soud",
    group: "Česko",
    href: "https://vyhledavac.nssoud.cz",
    source: "Nejvyšší správní soud",
    canaryId: "nss",
    mirror: "nss",
    kind: "Judikatura",
  },
  {
    label: "Ústavní soud",
    group: "Česko",
    href: "https://nalus.usoud.cz",
    source: "Ústavní soud (NALUS)",
    canaryId: "nalus",
    mirror: "us",
    kind: "Judikatura",
  },
  {
    label: "Obecné soudy",
    group: "Česko",
    href: "https://rozhodnuti.justice.cz",
    source: "rozhodnuti.justice.cz",
    canaryId: "justice",
    mirror: "justice",
    kind: "Judikatura",
  },
  {
    label: "Soudní dvůr EU",
    group: "EU",
    href: "https://infocuria.curia.europa.eu",
    source: "CJEU (InfoCuria)",
    canaryId: "curia",
  },
  {
    label: "e-Sbírka",
    group: "Česko",
    href: "https://www.e-sbirka.cz",
    source: "e-Sbírka",
    canaryId: "esbirka-api",
    mirror: "esbirka",
    kind: "Předpisy a legislativa",
  },
  {
    label: "Poslanecká sněmovna",
    group: "Česko",
    href: "https://www.psp.cz/sqw/tisky.sqw",
    source: "Poslanecká sněmovna (psp.cz)",
    canaryId: "psp",
    mirror: "psp",
    kind: "Předpisy a legislativa",
  },
  {
    label: "ODok (Úřad vlády)",
    group: "Česko",
    href: "https://odok.gov.cz/portal/veklep/",
    source: "ODok / eKLEP (Úřad vlády)",
    canaryId: "odok",
    mirror: "odok",
    kind: "Předpisy a legislativa",
    unchecked: true,
  },
  {
    label: "infoSoud",
    group: "Česko",
    href: "https://infosoud.justice.cz",
    source: "infoSoud",
    canaryId: "infosoud",
  },
  {
    label: "EUR-Lex",
    group: "EU",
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
