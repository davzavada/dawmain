---
name: dawmain-metodiky
description: What an authority's own guidance says — EDPB guidelines, opinions and recommendations, ÚOOÚ metodiky, doporučení and Q&A (GDPR, personal data), the EUIPO Trade mark and Design Guidelines, ÚPV and ÚPV SR on how the office examines and decides trade marks, patents and designs (Praktická pomůcka, Metodika konania), NÚKIB and NBÚ SR on cybersecurity (NIS2, zákon o kybernetické bezpečnosti). Use when the user asks "co na to EDPB / ÚOOÚ", "stanovisko ÚOOÚ k", "guidelines k souhlasu", "EUIPO Guidelines k popisnosti", "metodika ÚPV", "co požaduje NÚKIB", "podle metodiky", or wants a guidance document found, read or cited. Needs the Dawmain connector (guidance_search, guidance_get_document).
---

# Guidance of the authorities — guidance_search, guidance_get_document

Metodiky, stanoviska, doporučení, guidelines and Q&A that seven authorities publish, kept in
Dawmain as weekly copies of the authorities' own sites and searched in full text.

| Authority | `source` | `area` | What it holds | Language |
|---|---|---|---|---|
| EDPB | `edpb` | `osobni-udaje` | Guidelines, Recommendations, Opinions of the Board (Art. 64), Binding Decisions, Statements, reports | English; part of the documents also in Czech |
| ÚOOÚ | `uoou` | `osobni-udaje` | Metodiky a doporučení pro správce, Q&A (otázky a odpovědi) | Czech |
| EUIPO | `euipo` | `dusevni-vlastnictvi` | Trade mark Guidelines and Design Guidelines, the edition in force — each one document of about 2 000 topics | English and Czech |
| ÚPV | `upv_cz` | `dusevni-vlastnictvi` | Praktická pomůcka pro řízení před Úřadem — one part per kind of right and procedure | Czech |
| ÚPV SR | `upv_sk` | `dusevni-vlastnictvi` | Metodika konania — one per kind of right | Slovak |
| NÚKIB | `nukib` | `kyberneticka-bezpecnost` | Podpůrné materiály and FAQ to the cybersecurity act, NIS2, CRA, EU certification | Czech |
| NBÚ SR | `nbu_sk` | `kyberneticka-bezpecnost` | Metodiky a výklady to the Slovak cybersecurity act | Slovak |

Not held: decisions of EUIPO (eSearch Case Law) and of ÚPV, fines and inspections of ÚOOÚ.
Point the user to the authority's site.

## What guidance is worth

Guidance is the authority's reading of the law. It does not bind a court. EDPB Binding
Decisions (Art. 65 GDPR) bind the supervisory authorities they address; the rest binds no
one and shows how the authority will decide, so it weighs most before that authority. In an answer keep
three layers apart: the provision (`esbirka_*`, `eurlex_*`), the case law (`caselaw_search`,
`sdeu_search`) and the guidance. Say which one a statement comes from. A guideline older
than a judgment on the same point yields to the judgment.

## Finding

`guidance_search {query}` searches every part of every document and the documents' titles.

- Write the query in the document's language and in the authority's own terms: `oprávněný
  zájem kamery` for ÚOOÚ, `legitimate interest video surveillance` for EDPB, `pravdepodobnosť
  zámeny` for ÚPV SR. Czech and Slovak word forms and missing diacritics are matched; Czech
  words do not find English text. For EDPB run the English and the Czech query in one turn.
- All words must occur in one passage (about a page). Three or four words that name the
  issue work best; a phrase goes in quotes. When no passage holds them all, the answer says
  so and lists passages holding some.
- Narrow with `source` (several allowed), `area`, `lang`, `date_from` / `date_to`, and
  `doc_type` — text contained in the type as the source names it (`Guidelines`, `Opinion`,
  `Q&A`, `Metodiky`).
- Without `query` the call lists documents by the filters, newest first, and opens with each
  source's document types and counts — the way to see what exists or what is new.
- A document by its number: put the number in the query (`05/2020`, `01/2025`).

A hit is one document: its title, type, number, date and status as the source states them,
its link (`Odkaz`), and up to two passages from different sections (five in the EUIPO
Guidelines), each with the heading path, the page and the call that opens that section.

## Reading

`guidance_get_document {id, part, section}` — copy the three values from the call under the
passage. A document has parts (the text of its page, each attached file, each language
version); a part has numbered sections, one per heading, and a section includes its
subsections.

- `id` alone reads the document's main part: a short one whole, a long one as its outline
  (headings with section numbers, pages and sizes). Where no part is the main one — an EDPB
  guideline in English and in Czech — the parts are listed; choose by language.
- `section` takes a number from the outline or words of the heading. `pages: "12-18"` reads
  pages of a PDF instead. `outline: true` gives the headings of any part.
- Long ranges come in pages of about 45 000 characters: follow `page: 2` as the answer says.
- The EUIPO Guidelines are one document of topics, a part each. `id` alone gives the
  contents; `id` with `section: "Chapter 3 Non-distinctive trade marks"` gives that chapter,
  whole when it is short, its contents otherwise. Where a heading repeats, lead with the one
  above it: `section: "Chapter 3 › 1 General remarks"`. A topic read by its `part` names the
  topics before and after it. Trade marks and designs, English and Czech, are four
  documents: pick by `lang`.
- In the text `[s. N]` marks where page N begins, `#` lines are headings and `[^n]` are the
  document's footnotes.

Read the section before you rely on it: an excerpt is one passage out of its context, and
guidance often states the rule in one paragraph and its exceptions in the next.

## Citing

Cite the document as the authority names it: authority, title, number, date, and the version
or status when the source gives one (EDPB: "version 2.0", "Final version", "Public
consultation closed" — a text still in consultation is a draft; say so). Add the section
heading or the page and the `Odkaz` from the header of what you read. Quote in the language
you read; when you read the Czech version of an EDPB document, cite that version.

The copy is at most a week old. For a document issued in the last days, or when the user
needs the wording as of today, say that the authority's site is the place to confirm it.
