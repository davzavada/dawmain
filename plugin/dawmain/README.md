# Dawmain

Dawmain is a free, non-commercial research tool for Czech and EU law. It gives
Claude access to the official sources:

- case law of the Supreme Court, the Supreme Administrative Court and the
  Constitutional Court in one query, plus the general courts and the Court of
  Justice of the EU; also by judge or by outcome,
- Czech statutes from e-Sbírka and EU law from EUR-Lex, in today's wording or
  as in force on a given date,
- bills and explanatory reports of the Chamber of Deputies, and before them
  the government's drafts from the inter-ministerial comment procedure (ODok),
- the state of a case from infoSoud,
- Slovak statutes and case law when you ask about Slovakia.

Every decision comes with a link to the official database, so the answer can
be checked and cited.

The plugin contains the **Dawmain connector** (remote MCP server at
`https://dawmain.davidzavada.cz/api/mcp`, sign-in by e-mail) and the
**dawmain-reserse** skill with the basic rules of a research: cite only what
was found, read the decisions you rely on.

Website: https://dawmain.davidzavada.cz

Terms: https://dawmain.davidzavada.cz/podminky

Privacy: https://dawmain.davidzavada.cz/soukromi

## Install

In Claude (claude.ai, the desktop app or Cowork), add Dawmain from the
directory, or add the connector in one click from https://dawmain.davidzavada.cz.

In Claude Code:

```
/plugin install dawmain --marketplace davzavada/dawmain
```
