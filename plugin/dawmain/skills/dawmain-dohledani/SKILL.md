---
name: dawmain-dohledani
description: Use when the user already identifies the one thing they want from Dawmain — the wording of a § or article of a named act („jak zní § 52 zákoníku práce“, „čl. 6 GDPR“), one decision by its spisová značka, ECLI or case number („najdi 23 Cdo 3375/2011“, „nález Pl. ÚS 24/10“, „C-311/18“), the state of one court case by its spisová značka („je 16 C 220/2020 pravomocné?“), or one sněmovní tisk by its number. Not when the user asks what the law says about a problem, how courts decide or what applies to their situation — that is dawmain-reserse.
---

# One known thing from Dawmain

The user named the provision, the decision or the case. Fetch it in one or two
calls and answer. Run no research around it.

| The user gives | Call |
|---|---|
| a § or article of a Czech act with its number | `esbirka_get_text {number: 262, year: 2006, section: "§ 52"}`. Several sections go in one call as a range („§ 2288-2291“) or a list. `date` gives the wording in force on that day. |
| a Czech act by its name only | `esbirka_search` with the name, then `esbirka_get_text` |
| the spisová značka of a Czech decision | `caselaw_get_decision {source, case_number}`. `source` is the court's database: `ns` (Nejvyšší soud, „31 Cdo 2273/2022“), `nss` (Nejvyšší správní soud, „1 Afs 25/2024“), `us` (Ústavní soud, „Pl. ÚS 24/10“), `justice` (okresní, krajské and vrchní soudy). |
| a CJEU case number or ECLI | `sdeu_get_document {case_number: "C-311/18", language: "cs"}` or `{ecli}`. `doc_type: "opinion"` reads the Advocate General instead of the judgment. |
| an EU act by its CELEX | `eurlex_get_document {celex: "32016R0679", article: "6", language: "cs"}`. Known by name or number only: `eurlex_search` first. |
| the state of one case, právní moc | `infosoud_get_case {case_number, court}`. `court` is the court's name as the decision writes it; a case at the Nejvyšší soud needs none. |
| a sněmovní tisk by its number | `psp_get_tisk {period, number}` (`number` is the 1234 of „1234/0“) |

## Rules

- Quote only what the tool returned in this conversation, never the provision or the
  decision from memory.
- For a provision say which version you quote (in force from–to, as the tool
  states it). A statute is cited by § and number, without a link.
- A decision you name carries its link on the spisová značka:
  `[sp. zn.](the address the tool gave)`.
- Several decisions under one značka come back as a list. Show it and let the user
  choose, or pick by the date the user gave.
- When the tool finds nothing, say so with the call you made. Do not fill the gap
  from memory or from the web.
- If the user then asks what the provision means, how courts apply it or what
  follows for their situation, that is a research: continue with dawmain-reserse.
