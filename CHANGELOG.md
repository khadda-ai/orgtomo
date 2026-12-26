# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.1] - 2026-12-26

The first install of 0.4.0 on a real machine found two faults in `orgtomo setup`. Each one left a person with a workspace that the next command refused. This version repairs them. No stage, gate, agent or command changed.

It was tested offline, as 0.4.0 was. Two things were also done outside the test suite, on one Mac: the wizard was driven once through a pseudo-terminal with typed answers, and a home-folder workspace was made with the library code of 0.4.0 in a throwaway home folder and moved with the steps of the setup guide. `orgtomo setup` as a command was not run by a test: it runs only when a person types it.

### Fixed

- **The setup wizard took an org name that the configuration check refuses** (`setup.js`). A name with a space, such as `my dev`, went into `orgs.yaml`, and the next command failed with `BAD_CONFIG`. The wizard now checks each answer when it is given and asks again: an org name the rule does not take (it names one it would take, when there is one), an alias used twice, an alias that is the name of another org, a list of orgs with no build org, and an e-mail pattern that allows every address. The wizard, the control panel and the configuration check now use one rule for an org name (`ORG_NAME` in `config.js`): lowercase letters, digits, `-` or `_`, starting with a letter, 64 characters at most.
- **`orgtomo setup` made the home folder the workspace** when the terminal was in the home folder. Every folder below it then resolved to that workspace, its `.orgtomo` folder was the one Orgtomo keeps for the machine, and with a valid configuration the agent files and settings went into the person's own `~/.claude`. Setup now refuses the home folder, a folder above it and the machine folder (`BAD_WORKSPACE_FOLDER`), before the first question and before anything is written. The library call that the control panel uses refuses them too, and so does `orgtomo demo`.
- **The wizard offered the production org for business discovery.** A new workspace does not contact production, so that study could not run. Only sandboxes are offered now, and `-` leaves the choice for later. Before, an empty answer took the default, so "later" could not be chosen.

### Added

- The wizard names the folder it will use, and asks before it takes a folder that already holds other files.
- A wrong entry can be entered again: the name of an org typed a second time replaces what was entered for it.
- `orgtomo doctor` reports a workspace that sits in the home folder (check `workspace`). [docs/SETUP.md](docs/SETUP.md#a-workspace-in-the-wrong-folder) says how to move one that 0.4.0 made.

### Found by an independent review and fixed before release

A reviewer who had not written the change tried to break it. These came out of that, and each is covered by a test.

- `orgtomo setup --yes <folder>` used the folder the terminal was in: the folder was read as a value of `--yes`. This fault is older than this version. The folder is now taken as the folder.
- The home folder was only refused under its usual spelling. A folder is now compared by what the disk says it is, so a link, another letter case and the second name macOS gives every folder (`/System/Volumes/Data/...`) are refused as well. A machine folder that does not exist yet is compared by name, without regard to letter case.
- The wizard had no way back from a wrong answer: one sandbox entered with the role `test` could only be left by inventing a second org.
- An org name of more than 64 characters passed the wizard and the check, and the first command then refused it.
- An e-mail pattern such as `*@*.*` allows every address as `*` does, and passed the wizard and the configuration check. Both now refuse a pattern that takes two addresses that have nothing in common.
- The wizard could suggest a name that was already added, and it took words such as `constructor` for names of orgs when they were typed as an alias. The configuration check had the same fault for aliases.
- `orgtomo demo` made its folder before the refusal, and left it empty.
- The steps for moving a home-folder workspace: a warning about a `source` or `vault` folder that was there before, the folder to run `orgtomo project forget` in, and the one setting 0.4.0 removed.

### Known limits

- `orgtomo setup` as a typed command was not run end to end by a test. Its parts are tested: what it was asked for, the check of the folder, the wizard with typed answers, and the files it writes.
- Setup still allows a new workspace inside another workspace, and a workspace whose `.claude` folder is a link to another folder. Neither was looked at in this version.
- Nothing here was run on Windows or Linux by hand. The tests run on Linux in CI.

## [0.4.0] - 2026-12-25

The engine now checks claims itself instead of reading reports, knows which org it is talking to before every call, keeps what it knows about an org as dated snapshots, and holds the hand-over to a target org to the same standard as the work in the build org. A workspace of 0.3 has to be upgraded once (`orgtomo migrate plan`, then `apply`); see [docs/MIGRATION.md](docs/MIGRATION.md).

Everything in this release was tested offline, against stand-ins for the Salesforce CLI, the browser and the hosts. The tests used no real org, no real browser, no host client and no outside service. Some things were read for reference while it was built, and nothing was run against them: vendor documentation, the upstream plugin repository through the GitHub API, the files of the installed Salesforce CLI, and one install record of Claude Code. What that means for each part is listed in [docs/VERIFICATION.md](docs/VERIFICATION.md).

### Added

- **A workspace store and an upgrade** (`engine/lib/store.js`, `migrate.js`). Ticket state, evidence, claims, decisions and effects live in one local database per workspace. `orgtomo migrate plan | apply | status | rollback` upgrades a 0.3 workspace with a backup and one switch at the end, and takes it back.
- **The engine knows the org before every call** (`binding.js`, `sfcli.js`, `prodread.js`, `leases.js`). An org name is bound to the org id and user the org itself answers with; a changed org stops work until a human confirms it. Optional login folders per project and org (`credentials.isolation: per-org`). One writer per org at a time. `orgtomo scope`, `orgtomo project`, `orgtomo jobs`.
- **Actions are written down before they are taken** (`effects.js`, `orgtomo effects`). An action whose end is not known is never repeated without a look at the org.
- **Claims the engine checks itself** (`claims.js`, `orgtomo claim assert | list | show`). A claim names a subject, a field, an expectation and a receipt; the engine reads the value from the stored result and answers PASS, FAIL or HOLD. A claim rests on the build, the requirement and the org it was made for and is withdrawn when one of them changes. Gate `claim-proof`.
- **Routes** (`routes.js`): a question is answered and closed (`ask` stage); a bug must be reproduced with a failing check of the engine; a feature or a configuration change records today's behaviour. `orgtomo human reroute`, `new-line`.
- **One repair count per ticket** (`repair.js`, `orgtomo repair status`): at most two repairs, shared by the test stage, the review and the retest in a target org. A failure that is not a failed expectation is a hold and costs nothing.
- **A changed requirement** ends the approvals and withdraws the checks that rested on the old text (`acceptance.js`, `decisions.js`). An approval is bound to the text it was given for.
- **The build is compared with what was approved** (`behavior.js`, gate `behavior-scope`, `orgtomo human accept-change`): an added e-mail, callout, deletion, grant, or a weakened test needs a decision. Positive rules of the project (`conventions.js`, gate `conventions-check`) and platform rules by API version (`sfchecks.js`, gates `platform-checks`, `plan-platform`, `review-findings`).
- **A guarded deploy to the build org** (`org.js`): unchanged backups, a check-only run, a job, status until it ended, then a read-back compared with what was sent.
- **A test matrix from the ticket** (`qamatrix.js`, `orgtomo qa matrix | coverage | delta | jest`, gates `qa-matrix`, `false-green`): one check of the engine per case, the kind of probe each kind of change needs, a second look at what the reproduction showed failing, every planned test reported. `orgtomo human settle-flake`. Component (Jest) tests run through the engine (`localtests.js`).
- **The hand-over** (`deploypack.js`, `orgtomo handoff status`): a pack is made only from work that still stands and carries a manifest with file hashes, the source commit and what a person must look at. A human's deploy is recorded with who, the reference of their tool and the pack digest. After it the engine reads the target, including which version of each flow is active; a target that is not ready gives `PARITY_HOLD`. `orgtomo human confirm-delivery`.
- **Org map: labelled links, exact answers, access and snapshots** (`engine/lib/graph/`, `snapshots.js`, [docs/ORG-MAP.md](docs/ORG-MAP.md)). Every link says what was really seen. `orgtomo brain explain | consumers | trace | access | behaviour | semantics | versions | freshness | timeline`. What the org said is kept as generations with a change inbox (`orgtomo snapshot ...`, `orgtomo human changed | checked`).
- **Questions without a ticket** (`answers.js`, `orgtomo ask`, MCP tool `orgtomo_ask`, [docs/ANSWERS.md](docs/ANSWERS.md)): facts with their sources, candidates when a name fits several components, UNKNOWN where the map cannot see, a refusal for a request to change something.
- **Browser journeys** (`engine/lib/browser/`, `orgtomo journey ...`, [docs/BROWSER.md](docs/BROWSER.md)): one browser identity per project, org and user; pinned journeys with role-and-name locators; a read of the saved record as the proof; recovery from a lost answer without a second click; a filter that keeps login links and cookies out of every file.
- **Salesforce skills and hosts** (`skills*.js`, `engine/lib/hosts/`, [docs/HOSTS.md](docs/HOSTS.md)): an inventory of the Salesforce plugins that are really installed, eight typed read tools on the MCP server, a strict MCP mode, a fixture per host, and recorded levels of how far a host was really tried (`orgtomo hosts conformance`, `orgtomo human host-verified`). More shell guards.
- **Sources, decisions, readers and rules** (`connectors/`, `intent.js`, `views.js`, `i18n/`, `learning.js`, [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md)): read-only source adapters with bindings and removal; decisions from meeting notes that only the owner adopts; one result shown per reader in English, Hindi and Hinglish; rules that are tried, approved by a person, versioned and taken back (gates `lesson-rules`, `adopted-criteria`).
- **Measuring, cost and the end of a project** (`usage.js`, `budget.js`, `retention.js`, `export.js`, `engine/lib/evals/`, [docs/OPERATIONS.md](docs/OPERATIONS.md)): usage counters, a budget per ticket that never buys a weaker check, `orgtomo eval journeys | hosts | release | rank | grounding`, retention, `orgtomo project export | verify-export | orphans`, and human actions to revoke access and delete the data of a project.
- **The control panel workbench** (`orgtomo ui`, `engine/ui/`, `engine/lib/ui/`, [docs/UI.md](docs/UI.md)): a first-run wizard, a Today view per project (what waits for you, what is blocked, what is stale, what was counted as cost), an explorer for one component of the org map (who reads it, who writes it, who may see it, from which file and line), a delivery console that says why a release waits and who owns it, and an Ask box that uses the question service. Several projects are kept apart in one panel. The new screens speak English, Hindi and Hinglish; ids, API names and numbers are never translated. The screens of 0.3 stay English.
- **A demo project** (`orgtomo demo <folder>`, `engine/demo/`): a workspace with two simulated orgs and four tickets that the real engine ran. It uses no org, no login and no network, every screen and every receipt says DEMO, and the simulation answers only inside a demo project.
- **Pages for people who arrive at the repository**: a [documentation index](docs/README.md) by what you want to do, [how a version is released](docs/RELEASING.md), a [code of conduct](CODE_OF_CONDUCT.md), a [support page](SUPPORT.md), and groups for the automatic release notes. The README gained an overview table, the demo, an architecture picture, the state of the project and the list of versions.
- `npm run preflight`: checks a branch before it is pushed for review. Release tests for versions, package contents and a tarball run outside the checkout.

### Changed

- **A workspace of 0.3 must be upgraded once.** Until then `orgtomo status`, `orgtomo evidence list`, the pages and the org map work as before. Any command that would change a ticket, evidence or an org answers `MIGRATION_NEEDED` and changes none of them. A command that only writes generated files again (`orgtomo sync`, `orgtomo story`) still runs.
- **Production is not connected by default** (`safety.production.access: disconnected`). 0.3 read it masked. Set `read-parity` or `masked-read` to allow reads again. It is never written, in any mode. The agent and skill texts name this setting next to every read of production and say that a refused read is correct. `orgtomo brain drift <base> <production org>` has nothing to compare until a read is allowed.
- The loop limit is at most 2 whatever `loop.max` says.
- **A resume no longer resets the repair count.** In 0.3 a resume with a direction set the count back to zero. Now the count belongs to the ticket. After the limit a resume with a direction is refused (`REPAIR_LIMIT`): you take the ticket over, or, when the requirement changed and the change was adopted, you open a new line of work with `orgtomo human new-line <KEY> <what changed>`.
- **`brain.witness: true` no longer asks the org for its dependency data.** The 0.3 setting is still read, and now means normal discovery only: active flow versions, component counts and record totals. A dependency query is sent only with `brain.dependency_witness: true` in `pipeline.yaml` or with `--dependencies` on the command. Without it no link is `confirmed`; links are `proven` or `inferred` ([docs/ORG-MAP.md](docs/ORG-MAP.md)).
- **A lesson the Coach words from your feedback waits for your approval.** 0.3 applied it at once. So does a lesson about safety or policy, a lesson that makes less of something, and a lesson backed only by what agents or notes reported. A rule you state yourself (`/orgtomo:rule`) still applies at once ([docs/KNOWLEDGE.md](docs/KNOWLEDGE.md)).
- **The hook also judges the `Skill` and `PowerShell` tools of Claude Code.** A role may use only the Salesforce plugin skills on its list (`capabilities.yaml`, `sf_skills`). A PowerShell command that names the Salesforce CLI, the engine or protected files is refused. When the installed Salesforce plugins are not the pinned pair, their tools stay closed. This is tested offline with made-up hook calls and was not seen in a real session.
- Contracts: a passing QA report names the engine's checks (`checks`) and maps the test matrix (`matrix`); a reproduction of a bug names its failing checks; a plan for automation says how the platform rules are met and plans a bulk test.
- A flow whose newest version is not the active one in a target org now holds the ticket. 0.3 reported it as a warning.
- `/orgtomo:deployed` takes the reference of your deploy tool and is refused for a pack that changed or whose approvals no longer stand.
- An agent command that sets any `ORGTOMO_*` variable is refused (0.3 refused four of them).
- The CI job has 30 minutes.
- **Checks and claims ask for more.** A comparison names the value it expects (`--expected`). `changed` and `unchanged` need a receipt with two readings. A count names what was counted (`--subject query:<Object>`, with `--where` when the query has a filter), holds when the result reached its LIMIT, and needs a control query (`--control`) for zero rows. A bare `--subject query` is refused.
- **A reproduction check belongs to a criterion.** A failing check that names no acceptance criterion of the ticket (`--ac`) does not reproduce the bug.
- **Regression tests are judged from the engine's own runs.** A test that passed before the change counts when a test run of the engine, in that org and since the build that is there now, holds it as passed. What the report writes about it does not count.
- **An Apex run needs a ticket** (`orgtomo org apex-run ... --ticket <KEY>`) and is written down before it is sent. When nobody knows how a run ended, the same code is refused until someone looked at the org (`orgtomo effects reconcile`).
- **`orgtomo effects reconcile` takes only a look at the org**: a read of the target, from the org of the action, made after the action, by someone other than the builder.
- **A read for a ticket asks the org which org it is** (one more query per read). A name that answers as another org stops there.
- **Raw `sf` writes, Apex runs and test runs from an agent's shell pass the engine's live check of the org first.** The engine's own commands stay the way the agent texts describe.
- **An approval or a rejection is recorded only from a person's own channel** (a terminal, the panel, the slash command). The panel sends a decision with what the screen showed; its older action route takes no decision.
- **"What runs on a save" lists only what is active.** Draft, invalid and obsolete flows, inactive rules and triggers are listed apart with the reason, and a component whose status nobody stated is "not known".
- **An answer calls a definition `local-only`** when only the local files hold it (it was `verified`), and reads a long list of grants or users to its end or says that it is a part.
- In a reader's view, object names of the test data stand between backticks.
- A stop between the new store and its pointer during an upgrade is no longer finished by the next `migrate apply`. It is refused, and `orgtomo migrate status` says what to write back.

### Removed

- `baseline.max_test_classes` from the default `pipeline.yaml` and from the configuration page. No part of the engine ever read it, in 0.3 or in 0.4, so it limited nothing. A workspace that still has the key loses nothing.

### Fixed

- `orgtomo hosts`, `orgtomo doctor`, the README and [docs/HOSTS.md](docs/HOSTS.md) no longer say that Claude Code was run on the real host. 0.3 said so. No real session is on record: the files for Claude Code are generated and tested offline, and what was observed on a real install is listed with its date in [docs/VERIFICATION.md](docs/VERIFICATION.md).
- The contract check no longer accepts an unknown field that is named like a built-in (`constructor`, `toString`).
- The package holds `SECURITY.md` and `CONTRIBUTING.md`. The README and the safety page link to them, and after an install those links led nowhere.
- A store file that is not a database and a configuration file that cannot be read are reported in words, not as an internal error.
- Seven points that the code scan of the release found in the engine: two patterns in the Apex reader that could take very long on a source file made to hit them (the reader now skips leading comments with a plain scan), the root name of an XML file and the bar of a table cell that were escaped in part only, comments in an XML file that were taken out in a way that could leave a new comment start, and a screen name from the address of the control panel that was looked up without a check that such a screen exists. The tests got one helper that escapes a text for a pattern whole.

### Found by an independent review and fixed before release

Four reviewers who had not written the code tried to break it. Each point below now has a test that fails when the repair is taken out.

- **A green result without proof.** The regression gate believed the report. A plan, a reproduction or a build file could be changed or removed after it was approved, and later stages read the changed file. A check kept counting after the saved result behind it was edited or deleted. `unchanged` passed on one reading, a count of zero passed on any query, and a test run that returned only part of its tests passed a whole class. The Lead's own check accepted a failed run.
- **A failure that could be set aside.** After a failed retest in a target org the pack could be made again and the failure was gone, with no repair counted. A retest report could be handed in without end. A ticket held for missing data could not go on after a person resumed it.
- **A side effect made wider inside approved files.** An e-mail that went to another recipient, lost its guard, or sat in a flow that now starts on every update was "no change" for the scope check. It is now a fact of the kind `recipient-change` or `effect-condition` that the approved plan has to list.
- **Actions that were not on record.** Anonymous Apex was never written down as an action, so a run whose answer was lost could be sent again. A second deploy could be sent while the first had no known end. `effects reconcile` accepted any receipt as "the look at the org".
- **The wrong org.** A read after an org name began to answer as another org went through and was stored as evidence under the old org id. An org name that was a path reached the Org Brain of another project. A session of one workspace could run the engine in another one.
- **The guards.** An agent could record a human approval by starting the hook entry itself. A CLI call that the shell puts together (`{sf,}`, `${HOME:+sf}`), a command line given as text to `trap`, `tmux`, `crontab` and others, and the body of `function name { }` were not judged. With Claude in Chrome switched on, page scripts, uploads and typing were open.
- **What left the engine.** The text of a failed CLI call was stored and shown as it came. The login user name was shown unmasked to an MCP caller.
- **The map and the answers.** Draft and obsolete flows were listed as running. A stored answer was handed out after its subject was marked out of date. A fact could be stated without a source. A long list was cut without a word.
- **The documents.** A workspace that kept its own stage machine from 0.3 ran without the new gates and nobody said so; the upgrade plan and `doctor` now name the missing gates. After the last repair the engine told the person to resume, which it always refuses. The pack never named a new component that travels without access.

Limits that remain are in [docs/SAFETY.md](docs/SAFETY.md) and [docs/VERIFICATION.md](docs/VERIFICATION.md). The three that matter most: whether a prompt really came from a person is checked by the stamp of the hook and by the shell guard, because how a real host starts its hook process was not observed; the shell guard knows the common ways to run a command given as text, not every program that can; the login user name is still in full in the stored receipt files and in an export.

### Not changed

- The pinned Salesforce plugins (`sf-skills.lock`). A newer pair was read and compared and is described next to the pin; it is not in force.

## [0.3.0] - 2026-12-22

The org is read into a typed map before any ticket is touched, every stage result becomes a page a person can read, and the same team can be set up on four more hosts. The agents, the stages and the rule that a human deploys are unchanged.

### Added

- **Org map: a typed graph of the org** (`engine/lib/graph/`, [docs/ORG-MAP.md](docs/ORG-MAP.md)). Built by `orgtomo brain build` and `brain sync` from the retrieved source, by the engine only.
  - Links have a kind (`reads`, `writes`, `queries`, `dml`, `calls`, `enqueues`, `runs_on`, `shows`, `grants`, `tests`, `lookup` and more), the file and line they were seen on, and a confidence: `confirmed`, `proven` or `inferred`.
  - A token reader for Apex that understands comments, strings and queries, follows declared variable types and relationship paths, and reports what is only known at run time (dynamic SOQL, field names built as text, classes created by name) as an unknown instead of guessing.
  - Readers for flows (entry conditions, reads, writes, saves, subflows, Apex actions, fault paths), fields (lookups, formulas, roll-up summaries), validation rules, layouts, Lightning pages, compact layouts, field sets, list views, quick actions, permission sets and profiles, permission set groups, workflow, assignment, auto-response, escalation and duplicate rules, approval and entitlement processes, sharing rules, Lightning and Aura components, Visualforce, tabs, apps, custom metadata records, labels, report types and queues.
  - **A coverage table and a list of unknowns.** Per metadata type the map says how much was read and what it cannot see. A component with no link is never reported as unused.
  - **What runs when a record is saved** (`orgtomo brain runs-on`): the org's components placed into the steps Salesforce publishes, with the documented order between flows, no claimed order where Salesforce gives none, and the other objects each step saves.
  - **Questions with counts first**: `brain find`, `card`, `links`, `impact`, `graph-tests`, `unknowns`, `map`. A wrong name gives close names. `--ticket <KEY>` stores an answer as evidence.
  - **A second witness** (`orgtomo brain witness`, part of `brain sync`): read-only questions to the org for the active version of every flow, the org's own dependency data, component counts and record totals per object. Links both sources agree on become `confirmed`; dependencies only the org lists are added and show where the readers are blind; flows whose retrieved version is not the active one are flagged.
  - **Self-checks** (`orgtomo brain health`): everything retrieved was read, links point at components that exist, the two witnesses agree, flow versions, and a sample of links opened again at the cited line. Each check has its own numbers; a check that could not run says so.
  - **Org X-ray** (`vault/orgs/<org>/Org-Xray.html`): one page on size, where the automation sits, several triggers on one event, fields with many writers, flows without a fault path, record Ids in code, how the org is built, and where the map is blind.
  - The context pack of a ticket now carries link counts from the map; `brain tests` also uses the map's `tests` links.
- **A page for every stage and a story page per ticket** (`engine/lib/pages/`, [docs/PAGES.md](docs/PAGES.md)). Built by the engine from the contracts and the evidence ledger: plain words, one worked example, timelines, test matrix, review checklist, the blast radius from the org map, and every claim next to its evidence. `orgtomo story <KEY>` builds them again. Contracts for repro, plan, build, test and review accept an optional `explain` block, and the agents are told to fill it from real evidence.
- **Control panel refresh.** Clear navigation, a ticket list that shows what waits for you, a ticket view with the stage timeline and one primary action, and a new **Org map** view: search, component card, a picture of what points at a component and what it points at, links with proof, the save order of an object, coverage and health.
- **More hosts** (`engine/lib/hosts/`, [docs/HOSTS.md](docs/HOSTS.md)): `orgtomo hosts`, `hosts add <id>`, `hosts remove <id>` for `codex`, `cursor`, `copilot` and `antigravity`, next to `claude-code`. `orgtomo sync` writes each enabled host's instructions (one short `AGENTS.md`), skills in the open Agent Skills format, MCP registration, role files and a before-tool hook. **Only Claude Code has been run on the real host; the other four are built from the vendors' documentation and checked by fixture tests.**
- **The engine as an MCP server** (`orgtomo mcp`): four tools that run the same command line, so every refusal of the engine applies. This is the way to the org on hosts whose shell is sandboxed.
- **Hook adapter** (`orgtomo hook --host <id>`): turns another host's before-tool payload into the shape the existing guards know and answers in that host's format. It never rewrites tool input and fails open on a payload it cannot read.
- Skill `orgtomo-org-map` for every agent that reasons about components.

### Changed

- **Node 22.16 or newer is required** (was 20; Node 20 is past its end of life). On an older Node the Brain notes are still built and the graph is skipped with a clear message.
- `brain.types` in the default `pipeline.yaml` now covers layouts, Lightning pages, quick actions, tabs, apps, workflow and rules, approval processes, sharing rules, custom metadata, queues and more. Existing workspaces keep their own list; add the types you want mapped.
- `orgtomo brain sync` and `brain retrieve` retrieve one metadata type per call, so one large or failing type does not lose the others. Types that could not be retrieved are listed.
- `CLAUDE.md` in a workspace is now a few lines that import `AGENTS.md`.
- The write guard protects the hook, MCP, role and skill files of every host the way it protects `.claude/`, and the generated pages of a ticket.
- The XML reader records the line of every element.

### Fixed

- The stand-in Salesforce CLI of the test suite could cut a large answer short; it now ends only after its output is written.

### Known limits

- The map takes an Apex class as a whole: it does not know which method a caller uses, so `runs-on` can list more than one save really does.
- The Apex reader follows the declared type of a variable inside its method and of a class field. It does not follow a value returned by a method, and a standard name used in an unusual way can be read as a field when it is a child relationship.
- Outside Claude Code, a tool call the hook adapter cannot recognise is allowed. A shell tool is recognised by its command field whatever the tool is called; anything else unknown passes.
- The org's dependency data is a Beta API, is cut at 2,000 rows per query and does not cover every kind of link. The engine reports which lists were cut.
- Reports, dashboards and e-mail templates are not read. Profiles are not retrieved by default.
- Comparing the save order with a debug log of a real save is not automated.
- Outside Claude Code the caller states its own role, the browser sign-in by one-time link does not work, and model per role is not applied. See the table in [docs/HOSTS.md](docs/HOSTS.md).
- The Salesforce skills plugins stay pinned to the same commit as in 0.2.0.

## [0.2.0] - 2026-11-21

Fixes from the first day of real use, a way to study how a business uses its org, and four new playbooks.

### Added

- **Blocked status.** A broken tool, login or org stops the ticket with the reason (`orgtomo block`, or the engine after the same command fails twice). It is not counted as an attempt or a mistake, and the human resumes it.
- **Business discovery** (`orgtomo discover`, `/orgtomo:discover`). The engine sorts every object into one area and writes a page per area from metadata and record totals; the Cartographer writes one process note per area, checked statement by statement; questions only a person can answer are collected and answered by the human.
- **Hub page per object** in the Org Brain, `orgtomo brain object`, `orgtomo brain tests` and `orgtomo brain sync` (retrieve and build in one step).
- **Org Brain browser** in the control panel: search, component view, object view, and a Business view.
- **Understanding page** for each ticket, written by the engine from the Analyst's contract and shown in the control panel.
- **Sign-in for the agent browser** through a single-use link made by the Salesforce CLI, plus a mode that attaches to a browser you already run. `orgtomo browser status|login`.
- **Model catalogue** (`spec/models.json`, `orgtomo models catalogue|refresh`): the control panel shows which version an alias stands for and which effort levels a model offers.
- **Obsidian helper** (`orgtomo obsidian status|install`) and an optional question in setup.
- **Playbooks** `orgtomo-intake`, `orgtomo-self-review`, `orgtomo-ship`, `orgtomo-discover`, and an `org-standards` skill generated from `conventions.yaml`.
- **Gates** `intake-check` (understand) and `self-review` (plan), and review rubric point R12.
- `orgtomo contract show <name>`; `--file -` reads a contract or a ticket from standard input.
- Deploy packs now include `AFTER-DEPLOY.md` and, when the plan changes data, `DATA-CHANGES.md`.
- Generic reader for process, access and app metadata (approval processes, assignment and escalation rules, paths, roles, permission set groups, installed packages and more).
- `doctor --orgs` runs one real retrieve from the build org, reports the scope each plugin is installed in, and notices telemetry switched on outside the workspace.

### Changed

- Retrieves are staged inside the Salesforce project and copied out, so backups, the Lead's verification and the parity check work with the real CLI's rule that the output folder must be inside the project.
- The ticket is imported through a quoted here-document, so quotes and backticks in a ticket stay plain text.
- The data guard compares against the backed-up copy: text a component already contained is allowed, new addresses are not. It also recognises malformed addresses, and masking keeps the shape of an address.
- Shell commands that write a file follow the same ownership rules as the Write and Edit tools. The body of a quoted here-document is treated as data.
- The context pack looks up API names from the whole ticket first, weights other words by how rare they are, says why each component matched, and is rebuilt after the Analyst names the affected components.
- "The org says it is a sandbox" is tied to the org id and trusted for a limited time; an alias that answers as another org stops writes until a human confirms.
- The evidence gate asks for a control next to a query that returned no rows, and claims carry a basis (measured, carried or inferred).
- A missing, invalid or failed baseline is told apart, and a plan that touches components with known tests must name its regression tests.
- A parity check warns when the newest version of a flow in the target org is not the active one.
- Tooling API results are masked like other reads.
- "Reviewer differs from Builder" compares the models behind the names.
- The browser fence also covers Claude in Chrome; the Playwright browser is started with production origins blocked and with a profile inside the workspace.
- Setup recommends installing the plugins for the workspace only (`--scope project`) and ends with the next commands to run.
- A failing command prints one line of JSON; a stack trace needs `ORGTOMO_DEBUG=1`.
- Reading a missing or broken JSON file reports which file, instead of failing with an internal error.

### Fixed

- Three findings of the code scanner: the documentation check now strips script blocks whose end tag carries spaces or attributes; a backslash in a fact value is escaped in the fact table; a ticket key in a meeting link is matched as text, never as a pattern.

### Removed

- `max_turns.lite` in `agents.yaml`; `max_turns.default` applies to both paths.

### Upgrade notes

- `orgtomo models` now prints `{ agents, catalogue }` instead of the agents alone.
- The understanding contract needs an `intake` block and the plan contract a `self_review` block; `orgtomo contract show understanding` lists every field.
- Run `orgtomo sync` after updating. Workspace configuration is not overwritten; new settings take their default.

## [0.1.0] - 2026-11-20

First version.

### Added

- Engine that interprets the stage machine (`spec/stages.yaml`): open, understand, repro, plan, build, test, review, handoff, close.
- Twenty-three gates of seven types, including contract validation, the evidence gate, reproduction proof, plan grounding against the org map, convention lints, deploy check, the test referee and the review rubric.
- Evidence ledger written only by the engine; claims must cite it.
- Lead verification step after gated stages, with mismatch handling.
- Loop control: failing test or review returns to plan, configurable limit with a hard cap of three, then a written stop report.
- Guards as Claude Code hooks: shell policy, write guard, data guard, MCP guard with browser fence, stage gate on agent spawns, and recording of human-only actions.
- Org access layer: masked bounded reads, backup-enforced deploys to the build org, restore from backup, anonymous Apex and tests with data and e-mail checks, a live sandbox check before any write.
- Org Brain: generated fact notes, dependency links, automation-per-object notes, JSON Canvas maps, Obsidian Base views, staleness and drift.
- Deploy packs for Blue Canvas, change sets, Git with the CLI, and a generic checklist; read-only parity check after the human deploy.
- Self-learning from recorded observations, with lessons that cite them and recurrence tracking.
- Optional features: lite path, meeting notes, people profiles.
- Twelve agent templates, sixteen playbook skills, twenty-four slash commands.
- Local control panel (`orgtomo ui`), doctor and setup wizard.
- Offline test suite with a stand-in Salesforce CLI, a complete ticket and adversarial guard cases.

[Unreleased]: https://github.com/khadda-ai/orgtomo/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/khadda-ai/orgtomo/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/khadda-ai/orgtomo/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/khadda-ai/orgtomo/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/khadda-ai/orgtomo/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/khadda-ai/orgtomo/releases/tag/v0.1.0
