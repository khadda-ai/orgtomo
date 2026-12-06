# The org map

The org map is a graph of one Salesforce org: every component, and every link between two components. The engine builds it from the retrieved metadata. A model cannot write into it. Agents and people ask it questions instead of opening files one by one.

It answers questions like these:

- Who writes this field? Who reads it?
- What does a change to this class touch?
- What runs when a Case is saved, and in what order?
- Which tests exercise this flow?
- Where could the map not see?

## How it is built

```
orgtomo brain sync <org>     retrieve the metadata, ask the org for a second opinion, build everything
orgtomo brain build <org>    build again from the files already on disk (no org call)
```

One build does four things:

1. **Read.** Each file is read by a reader for its type. Apex is read as tokens, with comments and strings understood and the declared type of each variable followed. Flows, fields, rules, layouts, pages, permission sets, list views, workflow and components are read from their XML.
2. **Link.** Every relation becomes a typed link with the file and line where it was seen.
3. **Check.** The map checks itself (see "Health").
4. **Write.** The graph goes to `.orgtomo/graph/<org>.db` (the SQLite that ships inside Node; no install). The vault gets `Org-Xray.html` (a page for people) and `Org-map.md` (the same facts as a note).

The same input always gives the same graph. On a sandbox with about 4,000 retrieved components the build takes a few seconds.

## Kinds of links

| Link | Meaning | Read from |
|---|---|---|
| `reads` | uses the value of a field | Apex, SOQL, flow conditions and lookups, formulas, rule criteria |
| `writes` | sets the value of a field | Apex, flow assignments and updates, workflow field updates, quick action defaults |
| `queries` | selects records of an object | SOQL in Apex, Get Records in a flow |
| `dml` | saves or deletes records of an object | `insert` / `update` / `delete` in Apex, create / update / delete in a flow |
| `calls` | runs another component | class to class, trigger to class, flow to Apex or subflow, component to Apex |
| `enqueues` | starts asynchronous work | `System.enqueueJob`, `Database.executeBatch`, `System.schedule` |
| `runs_on` | runs when records of an object are saved | triggers, record-triggered flows, validation rules, workflow and other rules |
| `shows` | displays a field | layouts, Lightning pages, compact layouts, field sets, list views, report types |
| `grants` | gives access | permission sets and profiles: object, field, class, flow, record type, tab, app |
| `tests` | a test class exercises it | a test that calls a class; a test that saves records of an object automation runs on |
| `lookup` | a field points at an object | lookup and master-detail fields |
| `uses`, `includes`, `extends`, `implements`, `instance_of`, `part_of`, `refers` | structure and plain references | pages, apps, groups, class headers, custom metadata records |

## How sure a link is

| Confidence | Meaning |
|---|---|
| `confirmed` | Two independent sources agree: the source file and the org's own dependency data. |
| `proven` | One reader found it and cites the file and line: the line of the statement in Apex, the line of each field in a query, the line of the element in XML. The target exists in the source, or is a standard field (Salesforce hands out no file for those). |
| `inferred` | A weaker signal: the target of a standard relationship was assumed, a custom field is not in the retrieved source (wherever it is named), a name was only matched as text (this can also catch a name inside a string), or a rule of thumb was used. |

Agents may cite `confirmed` and `proven` links. An `inferred` link must be checked (open the cited file, or ask the org) before it is relied on.

## The second witness

```
orgtomo brain witness <org>
```

This asks the org itself, read-only, and stores the answers next to the graph. `brain sync` does it for you unless `brain.witness` is `false` in `pipeline.yaml`.

- **Flow versions.** A plain retrieve returns the *latest* version of a flow, which is not always the *active* one. The witness reads which version is active. A flow whose retrieved version is not the active one is flagged in the map.
- **Dependencies.** The org's own dependency rows (MetadataComponentDependency, a Beta API). A link both sources agree on becomes `confirmed`. A dependency the org lists and the readers did not find is added with the org as its only witness: these show where the readers are blind.
- **Counts.** How many unmanaged components of the main types the org holds, to compare with what was retrieved.
- **Record totals.** About how many records each object holds (the totals Setup shows). No record is read. How full each single field is, is not measured in this version.

Three facts about that dependency data were measured on a real sandbox and are handled in the code:

- one query returns at most 2,000 rows and does not say that it was cut. The engine asks again per kind of target and reports any list that is still cut;
- a flow is named there by its label and identified by a version Id, so flows are matched by Id;
- a custom field or object there has no `__c` and no object name. The engine looks the Id up to get the API name.

## The map never says "unused"

A component with no link is **not** proven unused. The map cannot see:

- integrations and API clients (they leave no trace in metadata);
- reports, dashboards and e-mail templates (not read yet);
- names that only exist at run time: dynamic SOQL, a field name built as text, a class created by name;
- what happens inside a managed package;
- private list views and standard column tokens.

Every place a reader could not follow is recorded as an **unknown** with its file and line, and the coverage table says per metadata type how much was read. Every `impact` answer repeats what it could not see.

```
orgtomo brain unknowns <org>              all blind spots, grouped by kind
orgtomo brain unknowns <org> <Type:Name>  the blind spots of one component
```

## Asking the map

```
orgtomo brain find <org> <words>             find a component by name or label
orgtomo brain card <org> <Type:Name>         what it is, link counts in and out, unknowns
orgtomo brain links <org> <Type:Name>        its links with file and line   (--dir in|out, --kind writes, --limit n)
orgtomo brain impact <org> <Type:Name>       what a change touches, level by level   (--depth n, --detail)
orgtomo brain runs-on <org> <Object> update  what runs when a record is saved   (insert | update | delete)
orgtomo brain graph-tests <org> <Type:Name>  test classes that exercise it
orgtomo brain map <org>                      size, confidence, coverage, health
orgtomo brain health <org>                   run the checks again
orgtomo brain xray <org>                     write the X-ray page again
```

- The org can be left out; the build org's map is used.
- Every answer starts with counts. Long lists are cut and say how many are left.
- Add `--ticket <KEY>` to `card`, `links`, `impact` or `runs-on` to store the answer as evidence. The evidence id is returned.
- A name that is not in the map gives a clear error with close names. Letter case does not matter. A bare name works when it is unique.

In the control panel (`orgtomo ui`), the **Org map** view shows the same answers as pictures: a component with what points at it and what it points at, the save order of an object, and the coverage table.

## What runs when a record is saved

`runs-on` places the org's components into the steps Salesforce publishes in the Apex Developer Guide ("Triggers and Order of Execution"): before-save flows, before triggers, validation rules, duplicate rules, after triggers, assignment, auto-response and workflow rules, escalation rules, processes, after-save flows, entitlement processes, roll-up summaries on the parent, and work that starts after the commit.

Read it with these rules:

- **Order inside a step.** Flows follow the documented rule: trigger order 1 to 1,000 first, then flows with no value, then 1,001 to 2,000, ties by API name. Two triggers on one event, Process Builder, and two or more active flows with no trigger order value have **no** order the map can state. The step says so.
- **Next saves.** Each entry lists the other objects it saves, so you can follow the chain: `runs-on` for the next object.
- **A class is taken as a whole.** For a trigger, the answer includes its handler classes, three calls deep. The map does not know which method a caller uses, so a step can list more than one save really does. Check the method before stating it as fact.
- **Not covered.** The order for delete and undelete is not published. Approval processes, platform events and managed-package automation are not placed in steps.

## Health

The map checks itself after every build. Each check has its own numbers. There is no single score, because a good area must not hide a weak one. A check that could not run says "not run" and why.

| Check | What it does |
|---|---|
| Everything retrieved was read | Files that no reader could read; files of types the map does not know; types where the org holds more than was retrieved. |
| Links point at components that exist | Targets that are standard (no file to check), managed, or custom but missing from the source. |
| The org's own dependency data agrees | How many links both witnesses see, how many only the org lists, how many only the source shows. |
| The retrieved flow version is the active one | Flows mapped from a version that is not running. |
| A sample of links, opened again | A sample of links is checked against the cited file and line. |
| The built order matches a real save | Not automated in this version. |

## Limits

- The graph needs Node 22.16 or newer. On an older Node the Brain notes are still built and the graph is skipped with a clear message.
- Apex is read by a token reader, not by a full compiler. It follows the declared type of a variable inside its method and of a class field, and a local hides a field of the same name. It does not follow a value returned by a method, it does not know blocks inside a method, and it takes a class as a whole. A standard name used as a list (`acc.Contacts.size()`, a for-each over `acc.Contacts`) is taken as a child relationship and not linked; used in another way it can be read as a field.
- In a flow formula only `$Record` paths, record variables and globals such as `$Setup` are followed. Other names there are flow resources.
- Profiles are not retrieved by default. Reports, dashboards and e-mail templates are not read.
- The dependency API is Beta and incomplete. "Only in the source" is expected to be a large number.

Limits in numbers:

| What | Limit |
|---|---|
| Places kept per link | The first 6; the link says how often it was seen |
| `impact` | 4 levels at most (default 2), 400 components per level; the answer says how many were left out |
| `find` | Ranks the exact name first, then up to 4,000 other matches; the answer gives the total |
| `runs-on` | Follows a trigger's calls 3 levels deep, 60 classes at most |
| Self-check "a sample of links" | 200 links by default. A link holds when its target is named on the cited line, or within 30 lines below it (80 for XML: inside the same element), or when the line shows the operation and the target comes from the variable's declared type |
