# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-06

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

[Unreleased]: https://github.com/khadda-ai/orgtomo/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/khadda-ai/orgtomo/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/khadda-ai/orgtomo/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/khadda-ai/orgtomo/releases/tag/v0.1.0
