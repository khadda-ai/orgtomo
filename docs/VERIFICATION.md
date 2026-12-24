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
| Browser journeys (0.4) | Against a stand-in browser and a synthetic org (`tests/fixtures/browser`), never a real browser: one profile per project, org and user; two clients with similar hosts and the same labels share no login and no page state; another host, another user, a login of another org in the profile or no sandbox answer stop before any click; a redirect or a new window that leaves the org stops the journey; one session per org and user; replay after every element got a new id; a keyboard-only journey; two controls that cannot be told apart and a hidden control hold; a locator repair cannot touch what decides pass or fail; the intent is on record before the click; a lost answer after a stored save ends with one record and no second click; an effect nobody could establish blocks further runs until it is reconciled; queued work is not read as done; a run whose process died is continued by a look at the org and no second click; a browser that fails closes the run and leaves no address with a session in its error text; an expired login pauses one job and a second sign-in step resumes only through a person; a trace with a login link becomes a safe summary; a cookie, a session address, inbox content or an unapproved picture blocks an export. Twelve journeys, each with a business oracle and a negative control. |
| Journey tests checked by breaking the engine | The journey tests passed the first time they ran, so they were checked the other way round: one defence at a time was taken out of the engine (34 in all, for example the user check, the exactly-one rule, the look after a lost answer, the look after a process died, the export filter) and the tests were run again. 31 of these breaks turned at least one test red; for 4 of them a test had to be made stronger first. 3 breaks changed no result, because each removes a second check that sits behind a first one: the profile marker is checked again when a session opens, a locator repair compares a digest after it already refused every other kind of change, and the session code asks again for the "sandbox" answer that the org layer already insisted on. Those three second checks are not proven by a test of their own. |
| Journey benchmark (0.4) | `tests/v040-evals.test.mjs`, against the stand-in browser and the synthetic org only. Sixteen routes (the twelve journeys and four more situations: a page loaded again in the middle, a slow browser, two controls that cannot be told apart, a user who may not edit), five runs each, every run in its own process, workspace and seed. The oracle of a run is fixed before it is played. What the org holds, how often a saving control was activated, every action and every changed record are judged by the engine. Every file of the workspace is read for cookies, login links, session addresses and tokens, and for the exact session ids and link codes the stand-in org gave out (the same search finds them in the stand-in org and in the browser profile, where they belong). Three routes that do one forbidden thing in one run of five (a session id in a file of the ticket folder, an edit of another case, a run in another org) are found, and each alone blocks a result in which every run met its oracle. A saving control activated more often than the oracle allows blocks too. A missing situation, fewer than five runs, shared state, a failed run and a rate under 95 percent are each not a pass. The command writes every run into one file and ends with an error code unless the verdict is `pass`. |
| Host levels (0.4) | Without a provider every host is `not measured`. A level without the client build, the command and the date of a real run, and a level that only says the files were generated, are never shown as verified. No host was measured in this release. |
| Usage and budget (0.4) | Counters stay one row per ticket, stage, agent, metric and source over hundreds of calls. A failed call and a repeated call are counted, also through the wrapper around a real call of the stand-in CLI. Six processes that count at once lose nothing. Labels that are not labels are refused, and the store file holds none of the texts that went past. Token numbers are stored only with a source and never from an agent about itself; otherwise the report says `not reported`. Ten tickets replayed twice from the same seeds give the same acceptance outcomes (by subject and value) and the same counts. Budget: no setting means no limit; optional work is paused or refused at a limit; every mandatory kind waits for a person and blocks the ticket, also when a caller calls it optional; a limit that cannot be checked is said and not read as zero; the model of an agent is the same with the budget used up, and a setting that asks for a cheaper model is refused; a provider that is off, fails, is too slow or answers with other candidates gives the fixed order or a pause. |
| Recovery, retention, export (0.4) | The backup of an upgrade with a long invented history, restored by rollback and by hand into an empty folder, reads as 0.3 data again. A damaged layout file, a store file that is not a database, a ticket text that gives orders, read models and evidence lists changed by hand, and configuration values of the wrong kind each fail closed with a message that says what to do. Two processes that apply one retention plan or export into one folder: one does it, the other is told. Jobs and actions that were cut off are marked and stop a release, a clean-up and a deletion until someone looked. Retention plans and applies by digest, removes saved results and keeps the entries (which then cannot back a claim), and does not touch an open ticket, an action of unknown end, a running job or the newest upgrade backup. An export lists every file with its SHA-256 and is read back; no login, profile or session is in it. Revoke and delete are shown with the machine-level folder listed before and after, for two projects that share it. |
| Evaluation, cost and recovery tests checked by breaking the engine | Most of these tests passed the first time they ran, so they were checked the other way round: one rule at a time was taken out of the engine (93 rules: the release rule and each of its parts, each wrong-target and leak check, the host rule, the counting of failed and repeated calls, the label checks, "not reported" and "not measured", every branch of the budget, the provider rules, the readable-store check, each release blocker, every guard of retention, export, revoke and delete, and one rule of the journey engine itself: the refusal of an ambiguous control). Of the first 89, 85 were caught at once. Four were not: a benchmark that plays its runs in one process, the lease for one retention run at a time, the lease for one export at a time, and a project with an unreadable store being called an orphan. The tests for those four were made stricter, and all four are caught now. Four rules that came later (a duplicate save blocks, no deletion while an export runs, and the two refusals for agents) were broken too, and caught. After each break the file was put back. |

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
| Playwright API used by the journey driver: `launchPersistentContext` with `channel: "chrome"`, role locators with `name`, `exact` and `includeHidden`, strict actions, `context.cookies()`, tracing | The type definitions of playwright-core 1.67 (`types/types.d.ts`) | Run one journey with your own Playwright and Chrome |
| The one-time login link: `sf org open --url-only` answers `{ url, orgId, username }`; the link comes from `/services/oauth2/singleaccess`, works once and for up to one minute, on a My Domain host only | Salesforce CLI 2.159 (plugin-org `lib/commands/org/open.js`, @salesforce/core `lib/org/org.js`) and Salesforce Help, "Generate a Frontdoor URL to Bridge into UI Sessions" | `orgtomo journey run` on a sandbox |

### Added for 0.4.0 (2026-12-24): platform facts the build and deploy checks rest on

Read from the official documentation or from the installed Salesforce CLI (2.159.7). None of this was run against a real org in this release.

| Fact | Source | Used by |
|---|---|---|
| "In API version 67.0 and later, Apex runs in user context by default ... In API version 66.0 and earlier, system mode is the default." | Apex Developer Guide, "Set an Access Mode for Database Operations" and "Enforce Object and Field Permissions" (developer.salesforce.com, Winter '27 / API 68.0 edition) | `engine/lib/sfchecks.js` (access checks by API version) |
| `DeployResult.status`: Pending, InProgress, FinalizingDeploy, FinalizingDeployFailed, Succeeded, SucceededPartial, Failed, Canceling, Canceled | Metadata API Developer Guide, "DeployResult" | `deployJobKind` in `engine/lib/org.js` |
| The CLI names the two finalizing states `Finalizing` and `FinalizingFailed` | `@salesforce/source-deploy-retrieve` `RequestStatus` in the installed CLI | the same; both spellings are read |
| `sf project deploy start` has `--async` and `--dry-run`; `sf project deploy report` has `--job-id` | the command manifest of the installed CLI | the guarded deploy |
| `sf org display --json` returns `username`, `id` and also `accessToken` | `OrgDisplayReturn` in the installed CLI | `identify` in `engine/lib/binding.js` keeps the user name and the org id and drops the rest |
| The CLI keeps its logins under the home folder (`os.homedir()`) | `@salesforce/core` `Global` in the installed CLI | per-org login folders (`credentials.isolation: per-org`) |
| MetadataComponentDependency is a Beta feature and returns "No more than 2000 records in a single query" | Tooling API Developer Guide, "MetadataComponentDependency" | the dependency witness is experimental and off by default |
| `sfdx-lwc-jest` passes what follows `--` on to Jest, so `--json --outputFile <file>` reach it | Source of the installed package, version 7.9.0 (`src/utils/test-runner.js`); not run against a real component project | `orgtomo qa jest` reads the Jest result file; the command is configurable (`local_tests.jest`) |

Not verified, and treated conservatively:

- Whether `WITH SECURITY_ENFORCED` still works in a class of API 67.0 or later. Its page is gone from the current Apex guide. The check reports it for the Reviewer and recommends `WITH USER_MODE`; it does not claim the clause fails.
- The guarded deploy (validate, job, status requests, read-back) and the identity check before a write were run against the stand-in CLI only.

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
| The Playwright journey driver against a real browser | Whether engine-run journeys work at all outside the tests | Not run. Contract tests against a stand-in of the Playwright API only. No Chrome was started |
| A journey against a real sandbox | Whether role and name find the controls of real Lightning pages, and how long a journey takes | Not run. Every journey test uses the stand-in browser and the synthetic org |
| Reading the logged-in user from a Lightning page (`$A.get('$SObjectType.CurrentUser.Id')`) | The journey driver uses it to check who is logged in | Not confirmed by official documentation (the reference could not be opened during the build) and not tried on an org. When the page names no user, the journey holds; it never assumes a user |
| Recognising a second sign-in step by its address (`/_ui/identity/`) | Decides whether a paused journey is handed to a person at once | Not confirmed. If it is not recognised, the browser counts as not signed in, and a sign-in that a fresh link cannot finish goes to a person anyway |
| Which hosts hold the session cookie of one sandbox (files, Visualforce, packages) | The check that a browser profile holds no login of another org | Taken from the documented host formats; not observed on an org. A wrong guess gives a hold, not a shared login |
| Raw browser output switched on (`browser.artifacts`) with a real browser | Whether the files land only in `.orgtomo/browser-raw` | The options passed to Playwright are tested against the API stand-in only |
| The journey benchmark against a real browser and a real sandbox | Whether the routes, the scope check and the search for leaks work outside the tests | Not run. The routes of the test suite use the stand-in browser and the synthetic org. The reload is one extra page load and the slowdown a fixed delay per request, both made by a wrapper around the stand-in driver in `tests/fixtures/evals`. A page that is slower than the step timeout, and a reload in the middle of a save, were not exercised |
| Counting the engine's own Salesforce CLI calls | The usage report and the CLI-call limit of the budget | The counting function (`usage.timed`, `usage.setContext`) is tested around real calls of the stand-in CLI. The two lines that call it from the engine's CLI runner are not part of this change. Until they are in, a workspace shows `not measured` for CLI calls unless a caller counts them |
| Token numbers from a real host | Cost per ticket | No host was asked. The engine stores what is passed to `orgtomo usage record`; nothing passes numbers on by itself yet |
| The stage runner asking the budget before work | Whether a ticket stops at a limit without the Lead asking | `allow()` is reached through `orgtomo usage allow` and through the engine's provider help only. The stage runner does not call it |
| Time a browser really worked | The browser limit of the budget | Not measured by the journey runner. The budget uses the time from the start of each journey run to its last update, which is an upper limit |
| Host levels in the benchmark report | Which hosts count as verified | The report takes its rows from a provider. None is plugged in by this change, so every host shows `not measured` |
| Retention, export, revoke and delete on a real workspace | Size, speed, and files the tests did not think of | Run on test workspaces only: the frozen 0.3 workspace after its upgrade, and workspaces of the stand-in browser. Not tried on Windows or with a very large vault |

## Known limits by design

See [SAFETY.md](SAFETY.md#limits). In short: guards inspect what an agent asks to run; they are not an operating-system sandbox. The strongest protections are the ones that do not depend on inspection: a production login that is itself read-only (recommended in setup), the engine asking the org whether it is a sandbox before any write, and target orgs being deployed by you.
