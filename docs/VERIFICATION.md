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
| Salesforce skills inventory (0.4) | Stand-in installs built from derived facts (names, versions, paths, licence, file identities): installed, absent and incompatible, for the pinned pair and for the candidate pair; another marketplace, version or commit, a changed skill file, a skill nobody reviewed, a declared dependency, two installs and a bare folder of skills are each named; a workspace's own mapping and own skills are reported and left alone; reading installs nothing and changes no file; a pin that is a branch name is refused. |
| Effective plugin settings (0.4) | Telemetry, skills-first and the Headless 360 opt-in read from the settings files by their precedence; a value in a project file that the host ignores is ignored; a text value of the older plugin version is not consent for the newer one; a file that cannot be read gives "unknown", not "off"; the read repairs nothing. |
| Skill routing (0.4) | A read query through the engine, recorded for the role and the org that answered; approved test data through the engine, and the wrong role, production, no org, an address outside the allow list and a missing e-mail check each refused before the org; the Headless 360 route unavailable with reasons and its tools denied for every role; another target (a second org in one request, an alias that answers as another org, a default org that is not the build org) refused and never run another way; no setting or host file changed by any request. |
| Skill controls (0.4) | One control for each of the 23 mapped skills, run against the shell policy, the MCP guard, the write guard and the org layer. These are controls of Orgtomo's routing and guards, not runs of the upstream skills: no skill text is loaded, no agent is started and no org is contacted. A control turns red when the guard it runs is weakened. |
| Hook order (0.4) | With a stand-in for the plugin's own skills-first hook (written from its changelog and configuration page for 2.8 and 2.11), a deny from either side stands in either order, and a production call is denied whatever the stand-in says. The stand-in is a test double; it was not compared with a real run of the plugin. |
| Typed MCP tools (0.4) | Seven read tools: unknown, missing, mistyped and out-of-range arguments are refused with the argument named; a ticket or an org that is not of this workspace is refused; answers are structured; a list and a long saved result are cut at the limit, say so and give the argument for the next part, and the parts add up to the whole; user names are masked; nothing is written. |
| MCP strict mode (0.4) | The role of a call is the one whose turn it is on the ticket; another stated role is refused; the generic tool takes only listed commands; a host with no recorded "guarded sandbox verified" level is read-only, with no org call and no ticket change after a refused command; a server that does not know its host is treated as unverified; the default mode still behaves as in 0.3. |
| Host fixtures and levels (0.4) | A fixture per host with a version and a digest; four sample hook calls per host replayed through the engine's hook code in that host's payload shape; every host stays at "generated" after sync, checks and replays; a higher level is recorded only through the human action, with a build, a command and every check of the level; it is refused for an agent and a tool call; it lapses when the generated files or the fixture change. |
| Guards (0.4) | About 170 more shell commands. Denied: the Salesforce CLI under a link, a hard link or a copy, as a package name, behind another command, in a variable, alias or function, in a script that starts it as a list of words, in text piped into a shell; engine state through a script, a glob, a brace list or a link; the Salesforce CLI login folders by any command, also through a walk of the home folder; a plugin install, a telemetry switch or a host session started by an agent; a "local" CLI command that names production. Each list has a list of commands that must stay allowed. |
| Source adapters (0.4) | With invented hand-overs only: a binding needs ids and refuses names; an import keeps revision, origin, access list, times, retention and cursor; the same hand-over twice changes nothing; a late older revision does not replace a newer one; a revoked account, another project, an unbound channel, a channel the account is not in and a direct message store nothing; mail bound to the whole inbox, an unscoped read and a hand-over that names a sending tool are refused; text expires, and a deletion removes the meeting note, the ticket update, the proposal and the file made from the item; a file import is signed or brought in by a person. |
| Decisions from notes (0.4) | A note becomes a proposal with a before/after difference read from the ticket; only the human door adopts; adoption withdraws the checks of the changed criteria only, sends the ticket back to the plan and makes the plan gate ask for the new criterion; a tentative note waits; a note older than the approval in force cannot be adopted; a change of recipients forces a new plan; a note that asks for an approval or a tool is kept as data and changes nothing. |
| Reader views and languages (0.4) | One result as five role views; no view holds a token of another role, in every language and level of detail; identifiers and numbers are the same in English, Hindi and Hinglish; unknown values are shown and listed; the three word lists have the same keys; a fall-back to English is reported; a draft with a changed identifier, a changed number, another role's identifier or a missing "unknown" is refused; a draft is a local file. |
| Controlled learning (0.4) | A rule is tried on its samples and on the project's results, approved by a person, versioned and taken back without touching another rule; an approved rule holds the next result with the same omission; a wrong rule and a rule that would have stopped a passed stage are not approved silently; untrusted reports and feedback worded by an agent never apply a lesson by themselves; a lesson or rule that grants, waives or declares proof is refused; two workspaces share nothing; a policy is exported without anything identifying and arrives elsewhere as a proposal. |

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

### Added for 0.4.0 (2026-12-24, read-only, no session started)

| Item | Result |
|---|---|
| `orgtomo skills inventory` against one real install record of Claude Code 2.1.331 (the engine's own code, reading only) | The pinned pair at project scope was reported as installed: both plugins at the pinned commit, 38 and 4 skill files, every skill file, both manifests and the MCP file with the identity recorded in `spec/sf-skills/reviewed.json`. For another folder on the same machine both plugins were reported absent. The install record was not changed. Not checked: any other install, any other host. |
| The reviewed facts in `spec/sf-skills/reviewed.json` | Read from `forcedotcom/sf-skills` through the GitHub API at the pinned commit and at the candidate commit: the two plugin manifests, the two changelogs, the MCP file and the full file tree. 42 skills in the two plugins at both commits; of the 23 the roles use, 13 differ and 10 are the same file. |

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
| Where Claude Code keeps the answers to a plugin's options (`pluginConfigs`, user and managed settings only), the order of its settings files, the managed settings path, `Read(~/...)` deny rules | Claude Code settings, settings reference and permissions pages, read 2026-12-24 | `orgtomo skills settings` next to `/status` and `/config` in a session |
| How each plugin version reads the Headless 360 opt-in (2.8: several text values; 2.11: only the boolean true), where its telemetry consent is kept, which raw calls its skills-first hook watches | The plugin's manifest, opt-in script, telemetry script and configuration page at the two reviewed commits | Plugin start-up output with each value |
| MCP `tools/list` paging (`nextCursor`), `structuredContent`, `outputSchema` and tool annotations | MCP specification | A real host listing and calling the typed tools |
| Org-naming flags of "local" CLI commands (`sf project generate manifest --from-org`, `sf code-analyzer run --target-org`) and the CLI login folders (`~/.sfdx` with `key.json`, `~/.sf`) | The installed Salesforce CLI 2.159.7 (command manifests, `@salesforce/core` 9.4.5) | Not needed for the deny; a live run would only confirm what the CLI does with them |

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
| Codex, Cursor, GitHub Copilot and Antigravity on the real host | Whether the generated files load and the hook stops a call there | Built from the vendors' documentation and fixture tests only. Only Claude Code was installed on the test machine. Nothing in the 0.4 work ran a real host client, so no host has a level above "generated" from this release. See [HOSTS.md](HOSTS.md#conformance-levels) |
| Source adapters against the real services (Jira, another tracker, Granola, Gmail, Slack) | An adapter only checks what it is handed. Whether a real read tool returns the fields the hand-over needs was not tried | **No adapter was run against the real service.** No real account, mailbox, channel or tracker was read. Each adapter is written against the hand-over contract (`spec/schemas/import-batch.schema.json`) and tested with invented data. Mapping a real tool's answer into a hand-over is the job of the agent or script that calls the tool, and is not tested |
| Id forms the bindings ask for | A wrong form would refuse a correct binding (never accept a wrong one) | Slack team ids starting with `T` and channel ids starting with `C` or `G`, the Jira cloud id as a UUID, and the Gmail system label names (`INBOX`, `SENT`, `CATEGORY_...`) follow the vendors' documentation as the builder knows it. Not checked against a live account |
| Signed file imports | Decides whether a file from another system is accepted without a person | Ed25519 over the hand-over with sorted keys, checked with the public key given to the binding. Tested against the suite's own signer only; no real exporting system was used, and no key made by another tool was tried |
| Hindi and Hinglish wording | Readers must understand it | Written by the builder. Not reviewed by a translator or by native speakers. The tests check that keys are complete and that identifiers and numbers are untouched, not that the wording is good |
| Reader views with real agents | Whether the Scribe writes good drafts from a view | No live run. `orgtomo views check` finds changed identifiers and numbers; it cannot judge meaning, and it cannot find another role's prose retold in other words |
| A person adopting a decision or approving a rule in a real Claude Code session | The human door for the new actions | `/orgtomo:do ...` was driven through the hook function in tests, and `orgtomo human ...` through the function behind it. Not typed in a live session |
| The wording filter on lessons and rules | Decides what may apply itself and what is refused | Patterns over English sentences, tried on the sentences in the test suite. It was not tried on lessons written by real agents, and not on other languages. It can miss a waiver in new words and refuse a harmless sentence. It is not the safety boundary: gates and guards do not read lessons |
| The check that a policy tells nothing about its origin | Decides what may be exported | Looks for ticket keys, ids, links, host names, addresses, the company name and org aliases of this workspace. It cannot know every name that identifies a customer |
| The rule check as a gate of a stage | Whether an approved rule stops a stage without anybody running a command | Not wired. `orgtomo learn check <KEY> <stage>` and the function `ruleGate` exist and are tested; no stage runs them by itself yet |
| Criteria that drift from an adopted decision | Whether an understanding that goes back to the old wording is stopped | Not wired. `orgtomo intent criteria <KEY>` reports it and the function `criteriaGate` exists and is tested; no stage runs it by itself yet |
| Codex, Cursor, GitHub Copilot and Antigravity on the real host | Whether the generated files load and the hook stops a call there | Built from the vendors' documentation and fixture tests only. Only Claude Code was installed on the test machine. See [HOSTS.md](HOSTS.md) |
| The MCP server with a real host as its client | The way to the org on sandboxed hosts | Tested with the suite's own client only |
| The typed MCP tools and strict mode with a real host as the client | Whether a host lists the typed tools (in the default mode they are on the second page of the list), shows structured answers and passes the engine's refusals on | Tested with the suite's own client only |
| The candidate pair of Salesforce plugins (2.11.0 and 0.3.0) | Whether Orgtomo can move its pin | Not qualified. It was reviewed from upstream files only. The pin stays at 2.8.0 and 0.2.0; an installed candidate pair keeps the plugins' tools closed. Moving the pin needs one ticket run in a real sandbox with the new pair. `orgtomo skills candidate` lists what is open, change by change |
| The plugin's skills-first hook together with Orgtomo's hook on 2.10 or later | Two hook sets judge the same call; the newer plugin blocks raw data writes | Tested against a stand-in written from the plugin's documentation. Not observed in a session |
| The `Skill` and `PowerShell` tools reaching Orgtomo's hook | The role check for plugin skills, and the refusal of a PowerShell command that names the CLI, run only when the host calls the hook for those tools | The code and its tests exist; the hook matcher shipped with the plugin has to name both tools. Not observed in a session |
| The deny rules for the CLI login folders in a Claude Code session | Whether `Read`, `Grep` and `Glob` are really stopped at `~/.sf` and `~/.sfdx` | The rules are written by `orgtomo sync` in the documented form. Not observed in a session |
| A Code Analyzer scan with the candidate skills, with one custom rule that must fire and one that must not | Part of qualifying the candidate | Not run. No scanner was started for this release |
| The Headless 360 route | Orgtomo does not support it | Closed by design in 0.4: its tools are denied and the route answers "unavailable". Nothing about the service itself was tested |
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

## Org snapshots and semantic readers (0.4)

### Verified by the automated tests (offline, against the stand-in CLI)

`tests/v040-snapshot.test.mjs` and `tests/v040-readers.test.mjs`. The stand-in keeps an org as a folder of invented metadata. For 0.4 it also answers a metadata listing, a retrieve of every type into a snapshot mirror, flow version queries and a deployment job report.

| Area | What the tests prove |
|---|---|
| Inventory | Per metadata type: planned, visible, retrieved, parsed, denied, failed, not supported, unknown, namespaces, API version, the reason of a gap and the number of calls. A report folder the org refuses leaves Apex usable and is named. A count that is not known is `null`, never zero. |
| Lost access | A type the org no longer lists for the connected user: its components become "restricted", not deleted. Nothing is read from an older snapshot in their place. "Who uses this field" says that it could not look everywhere. |
| Mirror | A refresh writes under `.orgtomo/snapshots/` only. Not one file under `source/` is touched, with a local edit in place. |
| Publication | A stop just before publication keeps the earlier head; the next run leaves exactly one published head. A build that started earlier, a build published twice, a second writer and a writer whose lease ran out cannot move the head. An org that changes while it is read is read again at most three times, then the answer is UNSTABLE. |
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
| `sf org list metadata` for a real org: the folder `unfiled$public`, standard objects in the CustomObject listing, `lastModifiedDate` of types that report 1970 | What is listed | A component that is listed and not handed out is "unknown", not deleted; a date of 1970 or none makes the component count as changed |
| A full refresh on a large org (thousands of components, the 10,000 file limit of one retrieve) | Time, and a type that exceeds the limit | A retrieve that fails makes its type "failed"; the other types are published. Splitting one type over several calls is done for named members (60 per call), not for a whole type |
| Column names inside a real report file | Only `Object.Field` and `Object$Field` are read as fields | Other names are counted as "column tokens" and listed as an unknown of that report |
| Error names the org uses for refused access and for a used-up request limit | `INSUFFICIENT_ACCESS`, `REQUEST_LIMIT_EXCEEDED` are matched in the message | Another message counts as "failed" instead of "denied" or "quota": still a gap, still not a deletion, with no waiting time for quota |
| `sf project deploy report --job-id` outside a ticket | Whether the CLI needs the project folder | It is run in the project folder of the build org |

## The control panel workbench (0.4)

Run offline by `tests/v040-workbench.test.mjs`, against the real request handler and against the screens as plain data. One test also runs the files that touch the page (`dom.js`, `workbench.js`, `app.js`) against a small stand-in for the page (`tests/fixtures/workbench/fake-page.mjs`). No test opens a browser. See [UI.md](UI.md).

| Area | What the tests show |
|---|---|
| Demo | `createDemo` makes a project with no external service. The real stage machine ran its four tickets: every gate report says pass, every receipt is intact, and the check of the reproduced record failed before the fix and passes after it. One ticket is done, one is held with `parity_hold` and its owner, one waits for an approval, one is blocked on a login. Two snapshots hold different active flow versions. |
| Demo marks | The layout mark, the banner on every screen in every language, `DEMO` in the vault copy, org ids that are not Salesforce ids on every binding and on every receipt that came from an org. The simulation refuses a folder without the mark (also with copied simulation state), a login and a browser. A project that is not a demo is not given the simulation by the panel. A demo with a foreign org id is shown as broken and takes no action. The wizard cannot change the orgs of a demo. A demo is not made inside another workspace. |
| Set up | A missing answer, one alias for two orgs, an alias that names another org, one address twice, two build orgs and a credential each give a named problem; nothing is written and the journal of the stand-in CLI shows no call. An org that answers "not a sandbox" stops the first reading and the next org is not contacted. The report lists visible, skipped, restricted and unreadable kinds of metadata with numbers. |
| Today | Five projects on one machine: five summaries with numbers only; the same ticket key opens the ticket of the selected project only; an unknown id, a label and a folder select nothing; an unreadable project says why. A paused sign-in job is listed with the running job and the running ticket. A cost that was not recorded has no number. An org that was never read is "unknown". |
| Who may act | No token: 401. No origin, another origin, another port: 403. Not JSON: 415. The source in the request is ignored; the engine records `ui`. |
| Stale tab | An approval with an older revision, with an older digest, or without either is refused with 409 and nothing is recorded. The fresh screen can approve. On the stand-in page the refusal is shown and the ticket is loaded again. |
| Explorer | Readers, writers, grants, file and line (the line named is the line that writes the field), observed values with their receipts, the active flow version per org and the difference between two orgs. Filtered and cut lists carry their numbers. Each row of the answer is one box of the picture and one line of the table with the same words. The blind spots are on the screen for every component. |
| Console | Why a ticket waits, the owner, the one action that is right; criteria with checks per org, the matrix with what was set aside and why, the reproduction before and after, the changed lines, the pack with its hashes, the decisions, the receipts. The copy for the vault is redacted. |
| Text | A title, a criterion, a reason and a receipt summary that hold markup, a script, a link and a `javascript:` address stay text in every screen: no element, no attribute, no link and no control is made from them. A tree that asks for more than text is refused before it reaches the page. |
| Language | Every key a screen asks for exists in English, Hindi and Hinglish. Component names, ids and numbers are the same in all three. A missing wording is shown in English with a mark. The language is kept per project. |
| Without a mouse or sight | Every control of every screen has a name; what reacts to a click has a role and a place in the tab order; tables name their columns; the picture has a title and a text alternative; a state always carries a word. On the stand-in page, Enter on a box of the picture opens that component. |

Each rule in this table was broken on purpose once (45 single changes to the code, one at a time). Every one of them turns at least one test red. Two were not caught at first (an API name translated inside the picture, and a vault copy written without redaction); the tests were made stronger until they were.

### Not run against the real thing

| Item | What was done instead | What could differ |
|---|---|---|
| A browser | The screens are checked as data, and the page files run against a stand-in that keeps elements, attributes and listeners and draws nothing | Layout, colours and contrast, the focus order a browser computes, what a screen reader really says, how `<details>`, `<select>` and the SVG picture behave in a given browser, and anything the stand-in does not model |
| The `Origin` header | The tests send it by hand, as a browser does for a POST from the page | A browser or an extension that strips or rewrites it: the action is then refused |
| The demo and the real Salesforce CLI | The simulation is the only program the tests start. The real CLI was never started for a demo | What the real CLI does when another `orgtomo` command is typed in a demo folder. The engine gives it the login folder of that demo org, which the demo left empty. If a real org ever answered, its org id would differ from the simulated one: the engine suspends the org, and the panel shows the demo as broken |
| The first reading of a real org through the wizard | Run against the stand-in CLI only | Time (minutes on a large org), and the cases listed under "Not run against a real org" above |
| Hindi and Hinglish wording | Written by the engineers | Not reviewed by a native speaker |
| The question service behind `/api/ask` | The route answers 501 with a code, and the box is tested against the agreed shape of an answer | Everything the service does, once it is plugged in |
| Recorded cost on Today | The reader of usage is a parameter; the tests pass a stand-in | The numbers of the real usage records, once that part of the engine is connected to the panel |
| The screens that came with 0.3 | Not changed, except that their decisions carry what the screen showed. They are English only and show the project the panel was started in | Nothing new was tested for them beyond `tests/ui.test.mjs` |

## Known limits by design

See [SAFETY.md](SAFETY.md#limits). In short: guards inspect what an agent asks to run; they are not an operating-system sandbox. The strongest protections are the ones that do not depend on inspection: a production login that is itself read-only (recommended in setup), the engine asking the org whether it is a sandbox before any write, and target orgs being deployed by you.
