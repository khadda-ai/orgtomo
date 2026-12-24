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
| Salesforce skills inventory (0.4) | Stand-in installs built from derived facts (names, versions, paths, licence, file identities): installed, absent and incompatible, for the pinned pair and for the candidate pair; another marketplace, version or commit, a changed skill file, a skill nobody reviewed, a declared dependency, two installs and a bare folder of skills are each named; a workspace's own mapping and own skills are reported and left alone; reading installs nothing and changes no file; a pin that is a branch name is refused. |
| Effective plugin settings (0.4) | Telemetry, skills-first and the Headless 360 opt-in read from the settings files by their precedence; a value in a project file that the host ignores is ignored; a text value of the older plugin version is not consent for the newer one; a file that cannot be read gives "unknown", not "off"; the read repairs nothing. |
| Skill routing (0.4) | A read query through the engine, recorded for the role and the org that answered; approved test data through the engine, and the wrong role, production, no org, an address outside the allow list and a missing e-mail check each refused before the org; the Headless 360 route unavailable with reasons and its tools denied for every role; another target (a second org in one request, an alias that answers as another org, a default org that is not the build org) refused and never run another way; no setting or host file changed by any request. |
| Skill controls (0.4) | One control for each of the 23 mapped skills, run against the shell policy, the MCP guard, the write guard and the org layer. These are controls of Orgtomo's routing and guards, not runs of the upstream skills: no skill text is loaded, no agent is started and no org is contacted. A control turns red when the guard it runs is weakened. |
| Hook order (0.4) | With a stand-in for the plugin's own skills-first hook (written from its changelog and configuration page for 2.8 and 2.11), a deny from either side stands in either order, and a production call is denied whatever the stand-in says. The stand-in is a test double; it was not compared with a real run of the plugin. |
| Typed MCP tools (0.4) | Seven read tools: unknown, missing, mistyped and out-of-range arguments are refused with the argument named; a ticket or an org that is not of this workspace is refused; answers are structured; a list and a long saved result are cut at the limit, say so and give the argument for the next part, and the parts add up to the whole; user names are masked; nothing is written. |
| MCP strict mode (0.4) | The role of a call is the one whose turn it is on the ticket; another stated role is refused; the generic tool takes only listed commands; a host with no recorded "guarded sandbox verified" level is read-only, with no org call and no ticket change after a refused command; a server that does not know its host is treated as unverified; the default mode still behaves as in 0.3. |
| Host fixtures and levels (0.4) | A fixture per host with a version and a digest; four sample hook calls per host replayed through the engine's hook code in that host's payload shape; every host stays at "generated" after sync, checks and replays; a higher level is recorded only through the human action, with a build, a command and every check of the level; it is refused for an agent and a tool call; it lapses when the generated files or the fixture change. |
| Guards (0.4) | About 610 more shell commands, in three rounds. After the first round a second agent, which had not seen how the guards were written, judged commands against them in a throwaway workspace (about 700 by its own count) and found ways around: a comment that hid the next line, a subshell, a quoted or spliced path in a redirect, a role stamp set or dropped in front of an engine command, a script run directly or written and run in one line, a "read" tool with a write option, a pattern or another letter case for a protected folder, other spellings of the home folder. Each one that was fixed is a test case now (275 denied, 47 allowed, also run with the temp folder on a path without links). The third round came from reading those results again: a command inside `"$(...)"`, backticks or an unquoted here-document is now judged as a command of its own; a `cd` inside a subshell, a pipe or to a folder that is not there no longer moves the commands after it; a file a command writes to must be readable from the text; and with the other guards off a script, an inline program or piped text is still read for production and protected state (76 denied, 31 allowed, 12 denied and 5 allowed with guards off). This was a review by an AI agent, not a penetration test by a person, and not a run on a real host. Denied: the Salesforce CLI under a link, a hard link or a copy, as a package name, behind another command, in a variable, alias or function, in a script that starts it as a list of words, in text piped into a shell; engine state through a script, a glob, a brace list or a link; the Salesforce CLI login folders by any command, also through a walk of the home folder; a plugin install, a telemetry switch or a host session started by an agent; a "local" CLI command that names production. Each list has a list of commands that must stay allowed. |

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
| Where Claude Code keeps the answers to a plugin's options (`pluginConfigs`, user and managed settings only), the order of its settings files, the managed settings path, `Read(~/...)` deny rules | Claude Code settings, settings reference and permissions pages, read 2026-12-24 | `orgtomo skills settings` next to `/status` and `/config` in a session |
| How each plugin version reads the Headless 360 opt-in (2.8: several text values; 2.11: only the boolean true), where its telemetry consent is kept, which raw calls its skills-first hook watches | The plugin's manifest, opt-in script, telemetry script and configuration page at the two reviewed commits | Plugin start-up output with each value |
| MCP `tools/list` paging (`nextCursor`), `structuredContent`, `outputSchema` and tool annotations | MCP specification | A real host listing and calling the typed tools |
| Org-naming flags of "local" CLI commands (`sf project generate manifest --from-org`, `sf code-analyzer run --target-org`) and the CLI login folders (`~/.sfdx` with `key.json`, `~/.sf`) | The installed Salesforce CLI 2.159.7 (command manifests, `@salesforce/core` 9.4.5) | Not needed for the deny; a live run would only confirm what the CLI does with them |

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
| The MCP server with a real host as its client | The way to the org on sandboxed hosts | Tested with the suite's own client only |
| The typed MCP tools and strict mode with a real host as the client | Whether a host lists the typed tools (in the default mode they are on the second page of the list), shows structured answers and passes the engine's refusals on | Tested with the suite's own client only |
| The candidate pair of Salesforce plugins (2.11.0 and 0.3.0) | Whether Orgtomo can move its pin | Not qualified. It was reviewed from upstream files only. The pin stays at 2.8.0 and 0.2.0; an installed candidate pair keeps the plugins' tools closed. Moving the pin needs one ticket run in a real sandbox with the new pair. `orgtomo skills candidate` lists what is open, change by change |
| The plugin's skills-first hook together with Orgtomo's hook on 2.10 or later | Two hook sets judge the same call; the newer plugin blocks raw data writes | Tested against a stand-in written from the plugin's documentation. Not observed in a session |
| The `Skill` and `PowerShell` tools reaching Orgtomo's hook | The role check for plugin skills, and the refusal of a PowerShell command that names the CLI, run only when the host calls the hook for those tools | The code and its tests exist; the hook matcher shipped with the plugin has to name both tools. Not observed in a session |
| The deny rules for the CLI login folders in a Claude Code session | Whether `Read`, `Grep` and `Glob` are really stopped at `~/.sf` and `~/.sfdx` | The rules are written by `orgtomo sync` in the documented form. Not observed in a session |
| A Code Analyzer scan with the candidate skills, with one custom rule that must fire and one that must not | Part of qualifying the candidate | Not run. No scanner was started for this release |
| The guards with the other guards switched off (`ORGTOMO_GUARDS=off`) | Production and protected state must hold then too | Direct CLI calls in every spelling the tests know, direct calls to the production host, writes to protected state and reads of the CLI logins are refused with guards off. A shell script, a package script and text piped into a shell are read command by command. Another program (Node, Python, awk) is refused when its text starts the CLI and names the production org, or names engine state. A program that builds the org name or a path from pieces is not seen |
| What reading the text of a command cannot see | A guard that reads text judges what is written, not what happens | Not closed, by design of this layer: a path or an org name that a program puts together from pieces (`'.org' + 'tomo'`); a list of files that one command prints and another one uses (`find ... \| xargs`, `while read f`); a module or a binary the command starts that is not a text file here. The operating system's own sandbox of the host is the control for these, and no host sandbox was run in this build |
| A role-bound engine command that arrives with no role | The hook stamps the role on an engine command; the shell guard refuses the known ways to drop or replace the stamp (another command in front, the variable set or cleared, a program that only carries the engine's name, the MCP entry point fed by a pipe) | Guarded at the shell. The ticket runner itself still accepts a command with no role as "not an agent"; closing that belongs in the runner and is not done in this part |
| Commands the shell guard refuses although they are harmless | Friction for agents | Known: a command that has `$(...)` or backticks anywhere and also calls `sf` or `orgtomo`; a write to a file whose name is a variable the guard cannot fill in (`> "$OUT"`); a command whose name is a variable; a script or inline program that only reads a protected file (use `cat` or `jq`); `git stash`, `git reset --hard` or `git clean` on the whole workspace (give a path); a pattern with a parenthesis inside a word; a note that names `~/.sfdx`. The message says what to do instead. In a probe of 73 ordinary agent commands, 72 were allowed and one was refused by a rule that was already there (a raw `sf data query` on a sandbox; the engine's masked query is the way) |
| The Headless 360 route | Orgtomo does not support it | Closed by design in 0.4: its tools are denied and the route answers "unavailable". Nothing about the service itself was tested |
| `brain sync` retrieving one type per call against a real org | Speed and limits on a large org | Ran against the stand-in CLI only; the map itself was built from an existing retrieve |
| The save order against a debug log of a real save | Whether the steps match what the org does | Not automated. The steps follow the published order |
| Agents using the org map and the `explain` block in a live ticket | Whether answers get better and cheaper | No live ticket was run on 0.3.0. Token cost is not measured |
| Node 24 | The org map uses the SQLite built into Node | The suite ran on Node 22 on the test machine; CI runs 22 and 24 |
| Windows | Paths and shell analysis were written and tested on Linux and macOS | Untested |

## Known limits by design

See [SAFETY.md](SAFETY.md#limits). In short: guards inspect what an agent asks to run; they are not an operating-system sandbox. The strongest protections are the ones that do not depend on inspection: a production login that is itself read-only (recommended in setup), the engine asking the org whether it is a sandbox before any write, and target orgs being deployed by you.
