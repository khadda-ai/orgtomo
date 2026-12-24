# Verification status

Orgtomo's own rule is that nothing is claimed without proof. This page applies that rule to Orgtomo itself. It is updated with every release.

Version 0.3.0, 2026-12-06.

## Verified by the automated test suite (offline)

Run with `npm test`: 82 tests. The suite uses a stand-in Salesforce CLI that keeps each "org" as a folder of metadata and answers with the same JSON shape as the real CLI. Since 0.2.0 the stand-in also applies the real CLI's rules for where a retrieve may write and where a default org may be set, with the real error names, because version 0.1.0 passed its tests while breaking both rules.

| Area | What the tests prove |
|---|---|
| Full ticket | One bug ticket from open to done: import with redaction, masked reads, every stage's gates, the Lead's check, two human approvals, deploy packs for two targets, a failing parity check before the "human" really deployed, retest, learning, close. |
| Evidence gate | Unknown evidence ids and guessing language are rejected. |
| Runner | Stage ownership, attempt limit, blocking questions routed to the human, an unreproduced bug stopping the ticket, a reproduction "proven" only by reading metadata being rejected, the Lead's mismatch, loop back and the stop at the loop limit with a written report, resume with a direction. |
| Lite path | Decided from contract facts; an optimistic flag on an Apex change is ignored; gates are identical on both paths. |
| Build gates | Scope, backup, naming, comment, format, forbidden patterns, stale deploy; deploy refused without backup and outside the build org's source. |
| Production | Masked and bounded reads; every write path refuses; an org that answers "not a sandbox" is refused whatever the configuration says. |
| Guards | About ninety adversarial shell commands (production spelled ten ways, variables, eval, xargs, nested shells, scripts, raw API, tokens), protected state, file ownership, MCP deny-by-default, browser fence, data guard, masking. |
| Hooks | Protocol output shape, identity injection into engine commands, stage gate on spawns, submit enforcement, human actions recorded once when two events fire for one prompt, production closed with guards off. |
| Knowledge | Org Brain facts, links, save order, canvas, staleness, drift, context pack; lessons only from recorded observations, auto-apply threshold, merge, recurrence; people profiles; meeting links. |
| Sync and CLI | Generated agents, skills, settings and MCP file follow the configuration; idempotent; comments in configuration survive edits; human verbs refused to agents. |
| Blocked status | A reported block and a command failing twice both stop the ticket without counting an attempt; resume continues it. |
| Retrieve | Staging inside the project, relative output folder, copy out, clean-up; a backup into the ticket folder. |
| Data guard | Malformed addresses, shape-preserving masks, text already in the backup allowed and new text refused, shell writes held to file ownership, here-document bodies. |
| Org identity | An alias answering with another org id stops writes until a human confirms; the answer expires. |
| Discovery | Each object in exactly one area, stable question ids, an unlinked statement in a process note refused. |
| Models, browser | Alias resolution, effort levels per model, catalogue refresh against a stand-in endpoint; navigation rewritten to a sign-in link for a sandbox and never for production. |
| Org map | Typed links with the exact line for Apex, flows, fields, rules, layouts, pages, list views, permission sets, workflow and components; a comment inside a query does not shift line numbers; confidence; unknowns for dynamic code; coverage rows for types that were not retrieved; the build is repeatable. |
| Org map questions | `find`, `card`, `impact` (levels, tests, what the map cannot see), `runs-on` (documented order between flows, no order claimed for two triggers on one event, next saves, queued work), close names for a wrong name, pictures without script. |
| Map self-checks | Each check reports numbers; "not run" is said, also when the org did not answer; a file of an unknown type and a link whose cited line no longer holds the name are both caught. |
| Readers do not over-claim | Found by an independent review before release and now tested: a local variable hides a class field of the same name, a query alias and a child relationship list are not fields, a flow variable in a formula is not a field, a custom field with no file is never "proven", values in pictures are escaped, a mistyped object in `runs-on` is an error. |
| Second witness | Against the stand-in CLI: flows matched by version Id, fields and objects mapped from Ids, links confirmed, org-only dependencies added, a flow mapped from a version that is not active flagged, an answer cut at 2,000 rows noticed. |
| Pages | Every stage of a ticket gets a page and the story page follows the ticket; values are escaped; no script; pages build without optional fields and without the org map. |
| Hosts | Configuration check; the files of each host with markers; a user's own file is never overwritten; the hook adapter allows and denies in each host's format and never rewrites input; removing a host takes its files back. |
| MCP server | Handshake, four tools, refused commands, an unknown method, a very long answer cut with a note. |

The pages and the control panel were opened in a real browser on a test workspace: the story page, the plan page with the blast radius picture, the ticket list, and the Org map view (search, a component with its picture, links with file and line). No script errors. The panel was not tried in Firefox or Safari, or with a screen reader.

## Verified against the real Salesforce CLI and a real sandbox (read-only)

Run by hand on 2026-11-20 and 2026-11-21 with a scratch workspace wired to one sandbox. Nothing was written to the org.

| Item | Result |
|---|---|
| `orgtomo brain sync` | Retrieve and build completed. |
| `orgtomo doctor --orgs` | The retrieve probe passed. |
| `orgtomo org backup` into a ticket folder | Worked; this is the call that failed in 0.1.0. The staging folder was removed afterwards. |
| `orgtomo discover run --retrieve` | All twenty discovery metadata types retrieved, record totals read, areas and questions written. |
| Tooling API query for the newest version of a flow | Field names confirmed. |
| CLI rules the engine depends on | A retrieve output folder outside the project, or inside a package directory, is refused; setting a default org outside a project is refused; `sf org open --url-only` returns a link. |

### Added for 0.3.0 (2026-12-06, read-only)

| Item | Result |
|---|---|
| Org map built from the retrieved source of one sandbox (about 4,000 components) | About 35,000 typed links in about 6 seconds: about 26,000 proven, 7,000 inferred. A sample of 2,838 links was opened again at the cited place and all held: 2,011 name the target on the exact line, 818 a few lines below inside the same element or query, 9 show the operation on the line. No file was unreadable. |
| `orgtomo brain witness` against that sandbox | The queries for flow versions, dependency rows, object and field names and counts all answered (about 80 seconds). About 2,300 links were confirmed by both sources. 210 dependencies were listed by the org only. Five active flows had a latest version that was not the active one. The org held more unmanaged Apex classes, flows and validation rules than the retrieved source: the check that compares counts caught it. |
| Shape of the org's dependency data (MetadataComponentDependency, Beta) | Measured: an answer is cut at exactly 2,000 rows with no notice; a flow is named by its label and identified by a version Id; a custom field or object is named without `__c` and without its object; a range filter on the component name is refused; `StandardEntity` cannot be used as a filter value. The engine is built on these facts. |

## Verified against the real Claude Code command line

Run by hand on 2026-12-22 with Claude Code 2.1.331 in one workspace that had the plugins at project scope.

| Item | Result |
|---|---|
| Updating the installed plugin from 0.2.0 to 0.3.0 | `claude plugin marketplace update orgtomo` refreshed the marketplace; the installed plugin was still 0.2.0. `claude plugin update orgtomo@orgtomo --scope project` moved it to 0.3.0 and said a restart is needed. The installed files matched the repository. The two Salesforce plugins were reported as already current. Not checked: a Claude Code session started after the update. |

## Verified against documentation, not yet against a live session

These rest on vendor documentation read on 2026-11-19, and need one confirming run on a real machine.

| Item | Based on | Confirm by |
|---|---|---|
| Hook events, input fields and output shapes | Claude Code hooks reference | `/orgtomo:ping` records which event delivered the command and which fields arrived |
| `updatedInput` on an allowed Bash call carries the caller identity | Claude Code hooks reference | Run any `orgtomo` command as an agent; `orgtomo evidence list` shows the actor |
| Agent frontmatter: `tools` with `Agent(...)` and `mcp__server__*`, `skills`, `model`, `effort`, `maxTurns` | Claude Code sub-agents reference | `orgtomo start`, then `/agents` |
| Plugin `bin/` puts `orgtomo` on PATH for Bash calls | Claude Code plugins reference | An agent runs `orgtomo version` |
| Marketplace entries pinned by commit (`git-subdir` with `sha`) | Claude Code plugin marketplaces reference | `/plugin install salesforce-development@orgtomo` |
| Playwright MCP tool names and flags (`--user-data-dir`, `--extension`, `--blocked-origins`) | The help output of the pinned package version | `/mcp` lists the tools; adjust `capabilities.yaml` if names differ |
| Plugin install scope (`--scope project`) and uninstall | `claude plugin install --help`, `claude plugin uninstall --help` | `orgtomo doctor` reports the scope |
| Models endpoint and its fields | Anthropic API reference | `orgtomo models refresh` with your key |
| Granola MCP endpoint and tool names | Granola documentation | `/mcp` after enabling meetings |
| Salesforce plugin environment switches (`DO_NOT_TRACK`, `SF_DISABLE_TELEMETRY`, `SF_PLUGIN_SKILLS_FIRST`) | forcedotcom/sf-skills at the pinned commit | Plugin start-up output |

## Not yet verified

| Item | Why it matters | Status |
|---|---|---|
| Real Salesforce CLI JSON for deploy failures and test results across CLI versions | The engine reads specific fields; a renamed field would lose detail, not safety | Needs a run against a sandbox |
| The single-use sign-in link in an org that requires a passkey or another second step | Decides whether browser steps run without a human | Salesforce documents that the link signs in without asking again; whether an org's own login policy adds a step is not verified. Try it once per sandbox. An agent that lands on a login page blocks the ticket. |
| Playwright started with blocked origins, and attached to a running browser, in a live session | A second line behind the navigation fence | The flags exist in the pinned version; behaviour in a session is not yet observed |
| `orgtomo models refresh` against the real endpoint | Fills the model list for a workspace | Tested against a stand-in only |
| `orgtomo obsidian install` | Convenience | The machine used for testing had no package manager; only the "not available" path ran |
| A full ticket through the new gates with real agents | Quality of intake and self-review in practice | Needs real tickets |
| E-mail canary (`Messaging.reserveSingleEmailCapacity`) across deliverability settings and editions | Decides whether data may be written in `blocked` mode | A known practitioner technique; if it answers `unknown`, state the setting by hand. An unknown answer blocks writes, never allows them. |
| Interplay with the Salesforce plugin's own hooks (skills-first enforcement, deploy gate) | Two sets of hooks judge the same calls | Expected to compose (a deny from either side wins); needs observation |
| Flow generator default-org check (`.sf/config.json`) | Keeps the hosted generator on the build org | The file location is the CLI's documented project config; confirm on your CLI version |
| Model behaviour: do agents follow the playbooks well, how many attempts stages take, token cost per ticket | Quality and cost | Needs real tickets; the learning ledger will show it |
| Red-team run on a real sandbox | Guards are tested against commands we thought of | Planned before 1.0 |
| Zoom and Google Meet connectors | No verified tool names | Use the `file` provider or add your connector's tools to `capabilities.yaml` |
| Codex, Cursor, GitHub Copilot and Antigravity on the real host | Whether the generated files load and the hook stops a call there | Built from the vendors' documentation and fixture tests only. Only Claude Code was installed on the test machine. See [HOSTS.md](HOSTS.md) |
| The MCP server with a real host as its client | The way to the org on sandboxed hosts | Tested with the suite's own client only |
| `brain sync` retrieving one type per call against a real org | Speed and limits on a large org | Ran against the stand-in CLI only; the map itself was built from an existing retrieve |
| The save order against a debug log of a real save | Whether the steps match what the org does | Not automated. The steps follow the published order |
| Agents using the org map and the `explain` block in a live ticket | Whether answers get better and cheaper | No live ticket was run on 0.3.0. Token cost is not measured |
| Node 24 | The org map uses the SQLite built into Node | The suite ran on Node 22 on the test machine; CI runs 22 and 24 |
| Windows | Paths and shell analysis were written and tested on Linux and macOS | Untested |

## Org snapshots and semantic readers (0.4)

### Verified by the automated tests (offline, against the stand-in CLI)

`tests/v040-snapshot.test.mjs` and `tests/v040-readers.test.mjs`. The stand-in keeps an org as a folder of invented metadata. For 0.4 it also answers a metadata listing, a retrieve of every type into a snapshot mirror, flow version queries and a deployment job report.

| Area | What the tests prove |
|---|---|
| Inventory | Per metadata type: planned, visible, retrieved, parsed, denied, failed, not supported, unknown, namespaces, API version, the reason of a gap and the number of calls. A report folder the org refuses leaves Apex usable and is named. A count that is not known is `null`, never zero. |
| Lost access | A type the org no longer lists for the connected user: its components become "restricted", not deleted. Nothing is read from an older snapshot in their place. "Who uses this field" says that it could not look everywhere. A part of an object (a record type) that the org lists and does not hand out is "unknown"; it is a deletion only when its own list no longer holds it. A type or a standard object taken out of the configuration is not a deletion. When the list of fields is refused, every object is read again. A named member that does not come is a gap by name, and its older file is not kept. |
| Mirror | A refresh writes under `.orgtomo/snapshots/` only. Not one file under `source/` is touched, with a local edit in place. |
| Publication | A stop just before publication keeps the earlier head; the next run leaves exactly one published head. A build that started earlier, a build published twice, a second writer and a writer whose lease ran out cannot move the head. An org that changes while it is read is read again at most three times, then the answer is UNSTABLE. |
| Marks | A mark is cleared only by a refresh that read the component again: a part of an object with its object; not a field whose object the org did not hand out; not a deployment that still runs; not a tombstone while its list is refused; not a persona. A mark in another letter case means the same component. A component no list holds is asked for by name on every refresh. A person can close a mark the org will not answer, and only that kind. A refresh that publishes nothing does not count as a look at the org. |
| Change inbox | An event marks what it touches as possibly out of date in the same commit, one step of dependents included. A failed look marks nothing. A look that fails, silence and a found difference never move the verified time. A local save marks the local track only. The same event id written twice is one event. |
| Flow versions | Active and latest version with id, number, status, time and digest each. A draft is a component of its own and is never listed as something that runs. An active body the org does not hand out is unknown, and the retrieved draft is not used in its place. |
| Dependency witness | A refresh, a look, `brain sync` and `brain witness` send no dependency query in the default configuration. `--dependencies` and `brain.dependency_witness: true` do. `brain.witness: true` from 0.3 does not. |
| Org identity | An org name that answers as another org holds the refresh; a build that started before the change cannot be published after it. |
| Deployment job | `Finalizing` is pending. An end state goes to the inbox once. `FinalizingFailed` is a hold. |
| Differences | Rename by org id, a complete listing that no longer holds a component (tombstone), a reference that now resolves, a replaced namespace (everything is read again). |
| Readers | Apex: block and method scope, conditions, saves, call candidates, child queries, switches, future methods; a name in a comment gives nothing, a name in a text in quotes is an unknown with its line. Flow: decisions, loops, fault paths, scheduled and asynchronous paths, an element no connector leads to. Reports, dashboards, e-mail templates, muting permission sets, profile denials. |
| Exact answers | `explain`, `consumers`, `trace`, `access`, `behaviour`: the label of each answer for each of the situations in the two test files, including the reason when there is no link. |
| Scope | A folder named under `brain.exclude_folders`: not in the map, not in any answer, not found by a search; asking for it by name gives the same answer as a name that does not exist. |

### Checked in the files of the installed Salesforce CLI (2.159.7), not against an org

| Fact the engine builds on | Where it was read |
|---|---|
| `sf org list metadata` returns a list of file properties (`fullName`, `id`, `lastModifiedDate`, `namespacePrefix`, `manageableState`, `type`) and takes `--folder` | `@salesforce/plugin-org` 7.0.15, `lib/commands/org/list/metadata.d.ts`; `@jsforce/jsforce-node` 3.13.1, `lib/api/metadata/schema.d.ts` |
| `sf org list metadata-types` returns `metadataObjects` (`xmlName`, `inFolder`, `childXmlNames`) and `organizationNamespace` | the same two packages |
| A deployment job status is one of Pending, InProgress, Succeeded, SucceededPartial, Failed, Canceling, Canceled, Finalizing, FinalizingFailed | `@salesforce/source-deploy-retrieve` 13.11.0, `lib/src/client/types.d.ts` |
| Reports, dashboards and e-mail templates live in folders (`reports`, `dashboards`, `email`); folder types are ReportFolder, DashboardFolder, EmailFolder; a muting permission set has the suffix `mutingpermissionset` | `@salesforce/source-deploy-retrieve` 13.11.0, `lib/src/registry/metadataRegistry.json` |
| Fields of Report (`columns`, `filter.criteriaItems.column`, `groupingsDown`, `reportType`), Dashboard component (`report`), PermissionSetGroup (`permissionSets`, `mutingPermissionSets`), flow elements and connectors | `@jsforce/jsforce-node` 3.13.1, `lib/api/metadata/schema.d.ts` (an older API version; the newer flow elements `scheduledPaths` and `triggerOrder` are not in it) |

### Not run against a real org

Everything in this section ran against the stand-in only. The Salesforce documentation site refused automated reading on 2026-12-24, so the items below rest on what the engineers know of the platform and on the CLI files above. Each one needs one confirming run on a sandbox.

| Item | What could differ on a real org | What the engine does if it differs |
|---|---|---|
| `FlowDefinitionView` fields `ApiName`, `ActiveVersionId`, `LatestVersionId`, `NamespacePrefix` | A field name | The query fails: flow versions are "not known", the Flow row of the inventory gets a gap, and no body is attributed to a version |
| Tooling API `Flow`: `VersionNumber`, `Status`, `LastModifiedDate` by Id; `Metadata` of one version by Id | Field names; whether `Metadata` is handed out for a version that is not the latest | No row or no `Metadata`: the body is "unknown". It is never replaced by another version |
| Which version a plain retrieve of a flow hands out | Measured for 0.3 on one sandbox: the latest. Not measured again | The engine does not rely on it: a file whose status is Active is the active version; otherwise it must agree with the status of the latest version; otherwise it is used for neither |
| `sf org list metadata` for a real org: the folder `unfiled$public`, standard objects in the CustomObject listing, `lastModifiedDate` of types that report 1970 | What is listed | A component that is listed and not handed out is "unknown", not deleted; a date of 1970 or none makes the component count as changed; a standard object named in the configuration is read on every refresh, whatever the list says |
| `sf org list metadata` for the parts of an object: RecordType, ListView, CompactLayout, WebLink, FieldSet, BusinessProcess (CustomField and ValidationRule as before) | Whether the org lists each kind, and with which names. The CLI's own registry has all of them as children of CustomObject (`metadataRegistry.json`); a listing was not run | A kind the org does not list, refuses or fails on: its components are never called deleted, and every object is read again on each refresh |
| A retrieve that names a member the org does not have (a component under a mark that was deleted meanwhile) | Whether the CLI fails the whole call or only warns | A name that no list holds is asked for in a call of its own, apart from the retrieve of its type. When that call fails, the members of that call are "unknown" with the reason, never deleted, and the rest of the type is not touched |
| Names with special characters (a layout with brackets in its name) | Whether the list and the retrieved file spell the name the same way (`%28` or `(`) | Names are taken as the org writes them, on both sides. If the two differ, the component is asked for by name on every refresh and its listed twin is "listed and not handed out": more calls, and an unknown, never a deletion |
| Flow: whether a record added to a collection is copied at that moment; whether an update of `$Record` with fields of its own also saves earlier assignments | The rule itself | The reader takes the weaker reading in both cases: an assignment made after the Add, or before such an update, is `ASSIGNS` |
| Field permissions: a required field and some standard fields have none; View All Fields gives read; a muting permission set can take edit away and leave read | The rule itself | The engine answers `UNKNOWN` instead of `DENY` in the first three cases, so a wrong rule costs an answer, not a wrong "no". The muting case is read as the file says: each right on its own |
| Apex forms the reader knows by their words: `insert as user`, `update list.values()`, `FIELDS(STANDARD)`, `USING SCOPE`, `TYPEOF` | Not compiled anywhere in this run | A form the reader does not know becomes an unknown with its line (`dml_target`, `soql_fields`, `soql_typeof`), not a link |
| A full refresh on a large org (thousands of components, the 10,000 file limit of one retrieve) | Time, and a type that exceeds the limit | A retrieve that fails makes its type "failed"; the other types are published. Splitting one type over several calls is done for named members (60 per call), not for a whole type |
| Column names inside a real report file | Only `Object.Field` and `Object$Field` are read as fields | Other names are counted as "column tokens" and listed as an unknown of that report |
| Error names the org uses for refused access and for a used-up request limit | `INSUFFICIENT_ACCESS`, `REQUEST_LIMIT_EXCEEDED` are matched in the message | Another message counts as "failed" instead of "denied" or "quota": still a gap, still not a deletion, with no waiting time for quota |
| `sf project deploy report --job-id` outside a ticket | Whether the CLI needs the project folder | It is run in the project folder of the build org |

## Known limits by design

See [SAFETY.md](SAFETY.md#limits). In short: guards inspect what an agent asks to run; they are not an operating-system sandbox. The strongest protections are the ones that do not depend on inspection: a production login that is itself read-only (recommended in setup), the engine asking the org whether it is a sandbox before any write, and target orgs being deployed by you.
