---
description: Build, refresh, check, compare or ask the Org Brain and its typed org map
argument-hint: "[status] | [sync <org>] | [build <org>] | [map <org>] | [find <words>] | [card <Type:Name>] | [impact <Type:Name>] | [runs-on <Object> [insert|update|delete]] | [unknowns] | [health <org>] | [drift <base> <other>] | [search <org> <words>] | [object <org> <Object>]"
---
Org Brain task: `$ARGUMENTS`

- `status` (default): run `orgtomo brain status` and report per org: built when, how many components, how many notes are out of date.
- `sync <org>`: spawn the cartographer to run `orgtomo brain sync <org>` (retrieve type by type, ask the org which flow versions are active and for its own dependency data, then build). Report counts, the change list from `vault/log.md`, what was not retrieved, and the result of every self-check of the map (`graph.health`, then `orgtomo brain health <org>` for the detail). Never summarise a check that says "look at this" or "not run" as fine.
- `build <org>`: rebuild the notes from the metadata that is already in `source/<org>/`.
- `object <org> <Object>`: run `orgtomo brain object` and show everything on that object: counts, automation, tests, tickets.
- `drift <base> <other>`: spawn the cartographer to compare and summarise.
- `search <org> <words>`: run `orgtomo brain search` and list the matches with their note paths.
- `map <org>`: run `orgtomo brain map <org>` and report size, how sure the links are (confirmed, proven, inferred), the coverage table and the health checks.
- `find <words>`, `card <Type:Name>`, `impact <Type:Name>`, `runs-on <Object> [event]`, `unknowns`, `health <org>`: run the same `orgtomo brain` command and show the answer. Start with the counts. For `impact` and `runs-on` always repeat what the answer says the map cannot see. Never say a component is unused because the map shows no link.

The vault is the folder `vault/`. The human can browse it in the control panel (`orgtomo ui`: **Org map** for the typed graph and its pictures, **Org Brain** for the notes) or open it in Obsidian. `vault/orgs/<org>/Org-Xray.html` is a one-page report on the org.
