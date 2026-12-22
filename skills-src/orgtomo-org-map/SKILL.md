---
name: orgtomo-org-map
description: "How to ask the org map (the typed graph of the org) instead of opening files: find, card, links, impact, runs-on, unknowns. Use it before you name, plan, change or review any component."
user-invocable: false
---
# Asking the org map

The engine reads the whole org once and keeps a graph of it: every component, and every link between two components with its kind (reads, writes, calls, runs on, shows, grants, tests ...), the file and line where it was seen, and how sure it is. You cannot write into it. Ask it before you open files: the answer is short and it comes with proof.

## The questions

| You want to know | Ask |
|---|---|
| The exact API name of something | `orgtomo brain find <org> <words>` |
| What a component is and how connected it is | `orgtomo brain card <org> <Type:Name>` |
| Who reads or writes a field, who calls a class | `orgtomo brain links <org> <Type:Name> --dir in --kind writes` |
| What a change touches (the blast radius) | `orgtomo brain impact <org> <Type:Name>` |
| What runs when a record is saved, in order | `orgtomo brain runs-on <org> <Object> insert\|update\|delete` |
| Which tests exercise a component | `orgtomo brain graph-tests <org> <Type:Name> ...` |
| Where the map could not see | `orgtomo brain unknowns <org> [Type:Name]` |
| Whether the map itself is healthy | `orgtomo brain health <org>` |

The org may be left out; the build org's map is used. Add `--ticket <KEY>` to `card`, `links`, `impact` or `runs-on` and the answer is stored as evidence and its id is returned: cite that id.

## How to read an answer

- **Counts come first.** Read the counts, then ask for the part you need (`--kind`, `--dir`, `--limit`, `--detail`). Do not ask for everything.
- **Confidence.** `confirmed` = the source file and the org's own dependency data agree. `proven` = one reader found it at an exact file and line. `inferred` = a weaker signal (an assumed relationship target, a name match, a rule of thumb). You may cite `confirmed` and `proven` links. Before you rely on an `inferred` link, open the cited file or check the org.
- **No link is not proof of no use.** The map cannot see integrations, reports, run-time names or managed packages. Every `impact` answer lists what it could not see. Never write that something is unused, safe to delete or has no other writer because the map shows nothing. Say what the map shows and what it cannot see.
- **Not retrieved.** A component marked `not_retrieved` is named by others but its own file is not in the source. The map knows who points at it and nothing about what it does.
- **A class is taken as a whole.** `runs-on` lists what a trigger's handler classes do, three calls deep, for the whole class. It can list more than one save really does. Check the method before you state it as fact.
- **Order.** Steps follow the order Salesforce publishes. Where Salesforce gives no order (two triggers on one event, Process Builder, flows with no trigger order value) the step says so. Do not invent an order.
- **Age.** Every answer carries `built_at`. If the source changed since, rebuild: `orgtomo brain build <org>`.

## A wrong name

If a name is not in the map the engine says so and suggests close names. Do not continue with a name the map does not know: find the right one, or record that the component does not exist.
