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
| `brain sync` retrieving one type per call against a real org | Speed and limits on a large org | Ran against the stand-in CLI only; the map itself was built from an existing retrieve |
| The save order against a debug log of a real save | Whether the steps match what the org does | Not automated. The steps follow the published order |
| Agents using the org map and the `explain` block in a live ticket | Whether answers get better and cheaper | No live ticket was run on 0.3.0. Token cost is not measured |
| Node 24 | The org map uses the SQLite built into Node | The suite ran on Node 22 on the test machine; CI runs 22 and 24 |
| Windows | Paths and shell analysis were written and tested on Linux and macOS | Untested |

## Known limits by design

See [SAFETY.md](SAFETY.md#limits). In short: guards inspect what an agent asks to run; they are not an operating-system sandbox. The strongest protections are the ones that do not depend on inspection: a production login that is itself read-only (recommended in setup), the engine asking the org whether it is a sandbox before any write, and target orgs being deployed by you.
