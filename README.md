# Orgtomo

A team of AI coding agents that takes a Salesforce ticket from "what is being asked" to a verified deploy pack, with proof at every step. It reads the whole org first, so the agents work from a map and not from guesses.

[![CI](https://github.com/khadda-ai/orgtomo/actions/workflows/ci.yml/badge.svg)](https://github.com/khadda-ai/orgtomo/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/package-json/v/khadda-ai/orgtomo?label=version)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 22.16 or newer](https://img.shields.io/badge/node-%E2%89%A5%2022.16-brightgreen.svg)](package.json)
[![Runtime dependencies: none](https://img.shields.io/badge/runtime%20dependencies-none-brightgreen.svg)](package.json)
[![Conventional Commits](https://img.shields.io/badge/commits-conventional-fe5196.svg)](https://www.conventionalcommits.org)

[Try the demo](#try-it-in-two-minutes-no-org-needed) · [Quick start](#quick-start) · [How it works](#how-a-ticket-moves) · [Documentation](docs/README.md) · [Safety](docs/SAFETY.md) · [What is verified](docs/VERIFICATION.md) · [Changelog](CHANGELOG.md)

*Org* + *tomo* (友, Japanese for friend, companion).

## At a glance

| Question | Short answer |
|---|---|
| **What it does** | Takes a Salesforce bug, feature or configuration ticket through understand, reproduce, plan, build, test, review and hand-over |
| **Who does the work** | 12 agents with one job each, and a Lead that delegates and verifies and never builds |
| **What keeps it honest** | 36 gates. The engine checks each claim against a result it stored itself: PASS, FAIL or HOLD |
| **What it knows** | A typed map of your org: who reads and writes each field and what runs on a save, with file and line |
| **What it never does** | Write to production, deploy to a target org, send a message, or approve its own work |
| **Where it runs** | On your machine, inside your coding agent. No server, no account, no runtime dependency |
| **How it is tested** | 528 offline tests in 31 files, on Node.js 22 and 24, on every pull request |
| **Licence** | MIT |

## Try it in two minutes (no org needed)

```bash
npm install -g github:khadda-ai/orgtomo
orgtomo demo ./orgtomo-demo
cd orgtomo-demo
orgtomo ui
```

The demo is a project with two simulated orgs and four tickets that the real engine ran. One ticket is done. One is held because the test org runs another version of a flow. One waits for your approval. One was blocked after a login expired. The control panel opens on it: what waits for you today, why a release is held and who owns it, and who reads and writes a field. Every screen and every receipt says DEMO, and nothing outside your machine is contacted ([docs/UI.md](docs/UI.md)).

## What it is

Orgtomo runs inside your coding agent. It is written for [Claude Code](https://code.claude.com/docs): the files for it are generated and tested offline, and no real session is on record (what was observed on a real install is listed with its date in [docs/VERIFICATION.md](docs/VERIFICATION.md)). Since 0.3.0 it also writes the files for OpenAI Codex, Cursor, GitHub Copilot and Google Antigravity; those four are built from the vendors' documentation and are not yet run on the real host ([docs/HOSTS.md](docs/HOSTS.md)). You give it a ticket key. A lead agent hands the work to specialists, one stage at a time, and an engine decides after each stage whether the result is good enough to continue.

It is built for Salesforce developers, admins and consultants who already do this work with an AI assistant by hand: paste the ticket, ask for an explanation, ask for a reproduction, ask for a plan, build, test, write the update. Orgtomo makes that sequence a system, and adds the parts that are easy to skip when doing it by hand.

**Nothing is guessed.** Every claim an agent makes must cite evidence that the engine itself recorded: a query result, a test run, a deploy, a fresh fact from the org map, or a sentence from official Salesforce documentation. Wording such as "probably" fails a gate.

**It knows the org before it touches a ticket.** At setup the engine reads the retrieved metadata into a graph: who reads and writes each field, what calls what, what runs when a record is saved and in what order. Every link carries the file and line it was seen on and how sure it is. Where the map cannot see, it says so; it never calls something unused. Agents ask the map instead of opening files one by one ([docs/ORG-MAP.md](docs/ORG-MAP.md)).

**You see what was done.** Every stage result becomes a page built by the engine from the stage's own record: plain words, one worked example, pictures, and a table of every claim next to its evidence. One story page per ticket shows the whole journey ([docs/PAGES.md](docs/PAGES.md)).

**The engine checks claims itself.** Since 0.4 a statement like "the reason stays empty" is checked by the engine against the result it stored: PASS, FAIL or HOLD. A passing test report needs one such check for every case of a test matrix the engine derived from the ticket, and a second look at what the reproduction showed failing. After a stage passes its gates, the Lead still re-runs the proof of one claim and compares.

**Production is never written.** By default it is not even contacted: after your deploy you get a checklist, and the ticket says "delivered to you, not verified by Orgtomo". With a setting, production can be read, masked, to compare it with the build. There is no setting that allows a write.

**Humans deploy.** Agents build and test in your dev sandbox. For every other org, Orgtomo prepares a deploy pack for your tool (Blue Canvas, change sets, Git and the CLI, or a generic checklist) with a manifest of every file and its hash, waits for you, records your deploy, then reads the org: do the files match, and is the right version of each flow the active one. If the org is not ready the ticket waits; nothing is rebuilt.

**You can look before you connect anything.** `orgtomo demo <folder>` makes a demo project with two simulated orgs and four tickets that the real engine ran; `orgtomo ui` in that folder opens the control panel on it. No org, no login and no network is used, and every screen says DEMO ([docs/UI.md](docs/UI.md)).

**You can just ask.** `orgtomo ask "Who can change Case.Escalation_Reason__c?"` answers from the org map without a ticket: facts with the file and line behind each, and what the map cannot show ([docs/ANSWERS.md](docs/ANSWERS.md)).

**Test data is safe.** Only the e-mail addresses and phone numbers you allow may appear in test records, scripts, browser input and drafts. In the default mode, agents write data only while the sandbox cannot send e-mail.

**It learns from what really happened.** Failed gates, rejected plans, reviewer findings and your own feedback are recorded as observations. Lessons must cite them. Approved lessons are loaded by the agent they concern.

## The team

| Agent | Role |
|---|---|
| Tomo Lead | Architect and manager. Delegates, verifies, reports. Never builds. |
| Analyst | Business analyst, functional consultant and product owner: plain and technical understanding, acceptance criteria, examples. |
| Reproducer | Proves a bug with data in a sandbox. Never by reading code. |
| Planner | Smallest correct design, grounded in the org map and official documentation. |
| Builder | Implements the approved plan in the build org: backup first, your naming and comment style. |
| Tester | Tests every criterion with proof, reruns the reproduction, bulk and regression. |
| Reviewer | Independent review against a rubric, on a different model from the Builder. |
| Cartographer, Baseline, Scribe, Coach, Notetaker | Org map, before-state, message drafts, lessons, meeting notes. Optional ones have a switch. |

## How a ticket moves

```mermaid
flowchart TB
  subgraph S1["1 · Understand and plan"]
    direction LR
    open --> understand --> repro --> plan
  end
  subgraph S2["2 · Build and check"]
    direction LR
    build --> test --> review
  end
  subgraph S3["3 · Hand over"]
    direction LR
    handoff --> close --> done
  end
  S1 == "you approve the plan" ==> S2
  S2 == "you approve the result" ==> S3
```

A failed test or a change the reviewer asks for sends the ticket back to `plan`: twice at most, then it stops and asks you. In the hand-over you deploy, one org at a time, and Orgtomo checks each org after you. A ticket that only asks a question takes a route of its own: the stage `ask` answers it with its sources, and nothing is built or changed.

Stages, gates and contracts are data (`spec/stages.yaml`, `spec/gates.yaml`, `spec/schemas/`). The engine interprets them.

## Architecture in one picture

```mermaid
flowchart TB
  You(["You: ticket, approvals, deploys"])
  subgraph Host["Your coding agent"]
    direction LR
    Lead["Tomo Lead"] --> Team["Analyst · Reproducer · Planner<br/>Builder · Tester · Reviewer"]
  end
  Guards["Hooks and guards: every tool call passes here"]
  Panel["Control panel in your browser"]
  subgraph Engine["Engine on your machine"]
    direction LR
    Runner["Stages<br/>and gates"]
    Claims["Receipts<br/>and claims"]
    Map["Org map<br/>and snapshots"]
    Access["Org access<br/>layer"]
  end
  Store[("Workspace store")]
  Vault[("Vault: Markdown<br/>and pages")]
  Sandbox[("Dev sandbox:<br/>build and test")]
  Prod[("Production: read only,<br/>and only if you allow it")]
  Pack[/"Deploy pack for you"/]
  You --> Host
  Host --> Guards
  Guards --> Engine
  Panel --> Engine
  Engine --> Store
  Engine --> Vault
  Engine -- "Salesforce CLI" --> Sandbox
  Engine -. "Salesforce CLI" .-> Prod
  Engine --> Pack
```

Orgtomo has no server and no account. The engine, its store, the vault and the control panel are on your machine. Your coding agent talks to its model provider as it always does. By default, what agents read from an org is masked before they see it. The building blocks, file by file, are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Requirements

- Claude Code, or one of the other hosts in [docs/HOSTS.md](docs/HOSTS.md)
- Node.js 22.16 or newer (the org map uses the SQLite that ships inside Node)
- Salesforce CLI (`sf`), logged in to each org under an alias
- Optional: [Obsidian](https://obsidian.md) to browse the vault (the control panel shows the org map too); a tracker connector (Atlassian by default); the Playwright MCP server for browser steps

Orgtomo has no runtime dependencies to install. The one third-party library it uses is vendored.

## Quick start

```bash
npm install -g github:khadda-ai/orgtomo

mkdir my-company && cd my-company
orgtomo setup            # asks for your orgs, deploy tools and allowed test data
orgtomo doctor --orgs    # checks the CLI, each org, and whether it is really a sandbox

orgtomo brain sync uat   # read the whole org: the map, its self-checks and the Org X-ray page
orgtomo discover run uat --retrieve   # optional: study how the business uses the org
orgtomo ui               # review agents, safety and features, browse the org map
```

Install the three plugins for this folder only, so that they load here and nowhere else:

```bash
claude plugin marketplace add khadda-ai/orgtomo
claude plugin install orgtomo@orgtomo --scope project
claude plugin install salesforce-development@orgtomo --scope project
claude plugin install salesforce-code-quality@orgtomo --scope project
```

Then start a session with the Lead and give it a ticket:

```bash
orgtomo start
```

```
/orgtomo:ping
/orgtomo:ticket ABC-123
```

Full walkthrough: [docs/SETUP.md](docs/SETUP.md).

Another host: run `orgtomo hosts add codex` (or `cursor`, `copilot`, `antigravity`) in your own terminal. It writes that host's instruction, skill, MCP, role and hook files and prints the next steps and the known limits.

## The org map

```bash
orgtomo brain find uat escalation               # the exact API name
orgtomo brain card uat CustomField:Case.Priority # what it is, link counts in and out
orgtomo brain links uat CustomField:Case.Priority --dir in --kind writes   # who writes it, with file and line
orgtomo brain impact uat ApexClass:CaseService   # what a change touches, level by level, and the tests that cover it
orgtomo brain runs-on uat Case update            # what runs when a Case is saved, in the order Salesforce publishes
orgtomo brain unknowns uat                       # where the map is blind
orgtomo brain health uat                         # the map's own checks
```

Every answer starts with counts. A link is `proven` (one reader, exact file and line) or `inferred` (a weaker signal). A third kind, `confirmed` (the source and the org's own dependency data agree), appears only when you switch the experimental dependency witness on (`brain.dependency_witness: true`, or `--dependencies`); it is off by default. The same answers are pictures in the control panel under **Org map**, and `Org-Xray.html` in the vault is a one-page report on the org.

## What you type

| You type | What happens |
|---|---|
| `/orgtomo:ticket ABC-123` | The team starts or continues the ticket |
| `/orgtomo:approve` / `/orgtomo:reject <reason>` | Your decision at a gate |
| `/orgtomo:answer Q1 <text>` | Answer a blocking question |
| `/orgtomo:deployed uat` | You finished a deploy; parity check and retest follow |
| `/orgtomo:feedback bad planner <what you saw>` | Recorded as evidence for lessons |
| `/orgtomo:rule builder <rule>` | A rule in your words; applies at once |
| `/orgtomo:models planner opus xhigh` | Model and effort per agent |
| `/orgtomo:restore ABC-123` | Put the backed-up versions back into the build org |
| `/orgtomo:status`, `/orgtomo:lessons`, `/orgtomo:brain`, `/orgtomo:doctor` | Look around |

All commands: [docs/COMMANDS.md](docs/COMMANDS.md).

## Configuration

Everything about your setup lives in `orgtomo.config/` in your workspace. Agents cannot write there.

| File | Holds |
|---|---|
| `orgs.yaml` | Your orgs, their CLI aliases and roles (build, test, reference, production) |
| `pipeline.yaml` | Build org, deploy targets and tools, loop limit, autonomy, lite path |
| `safety.yaml` | E-mail mode, allowed test addresses and numbers, masking, browser rules |
| `agents.yaml` | Model, effort and on/off per agent |
| `features.yaml` | Lite path, self-learning, meetings, people profiles, Flow generator, telemetry |
| `conventions.yaml` | Your naming, comment and format rules, and forbidden patterns |
| `capabilities.yaml` | Which tool provides which capability; add your own MCP servers here |

Change them in the files, in the control panel (`orgtomo ui`), or with the slash commands. Details: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## The vault

Knowledge is kept as Markdown in `vault/`, which opens as an Obsidian vault:

- `orgs/<org>/`: the org map. One generated note per component with what it uses and what uses it, a hub page per object, a "what runs on this object" note in save order, a canvas map, the Org X-ray page and the `Org-map` note. The typed graph itself is a file under `.orgtomo/graph/`.
- `orgs/<org>/business/`: how the business uses the org (optional). Areas and their objects, one process note per area with a fact behind every statement, and the questions only a person can answer.
- `tickets/<KEY>/`: every stage output with its page, the ticket story page, gate reports, evidence and the deploy pack.
- `learning/`: observations and lessons.
- `meetings/`, `people/`: optional features.

## Built on

- [forcedotcom/sf-skills](https://github.com/forcedotcom/sf-skills) (Apache-2.0) for Salesforce skills, the Apex and SOQL language server and Code Analyzer. Orgtomo installs it as separate plugins pinned to one commit (`sf-skills.lock`); nothing from it is copied into this repository.
- The Salesforce CLI for all org access.
- [Playwright MCP](https://github.com/microsoft/playwright-mcp) for browser steps (optional).

## Project status

Version 0.4.1. Coming from 0.3: upgrade the workspace once, see [docs/MIGRATION.md](docs/MIGRATION.md). Every released version keeps its own branch (`release/v0.1.0` to `release/v0.4.1`), so any of them can be installed by name. The engine, guards and gates are covered by an offline test suite that includes a complete ticket and adversarial cases. What has and has not yet been exercised against live orgs and a live Claude Code session is listed plainly in [docs/VERIFICATION.md](docs/VERIFICATION.md). Read it before relying on Orgtomo for real work.

| Area | State in 0.4.1 |
|---|---|
| Engine, gates, guards, org map, control panel | Covered by the offline suite: 528 tests on Node.js 22 and 24, run on every pull request |
| Independent review | Four reviewers who had not written the code tried to break 0.4.0 before release. Every finding was repaired or is written down as a limit ([CHANGELOG.md](CHANGELOG.md)) |
| A real Salesforce org | What 0.4 adds was not run against a real org. The read-only checks of earlier versions are listed with their dates |
| A real coding-agent session | Not yet. The files for every host are generated and tested offline |
| A real browser | Not yet for the 0.4 screens |

The full list, with what each item was tested with and what could differ, is [docs/VERIFICATION.md](docs/VERIFICATION.md).

### Versions

| Version | Date | Install it by name |
|---|---|---|
| 0.4.1 | 2026-12-26 | `npm install -g github:khadda-ai/orgtomo#release/v0.4.1` |
| 0.4.0 | 2026-12-25 | `npm install -g github:khadda-ai/orgtomo#release/v0.4.0` |
| 0.3.0 | 2026-12-22 | `npm install -g github:khadda-ai/orgtomo#release/v0.3.0` |
| 0.2.0 | 2026-11-21 | `npm install -g github:khadda-ai/orgtomo#release/v0.2.0` |
| 0.1.0 | 2026-11-20 | `npm install -g github:khadda-ai/orgtomo#release/v0.1.0` |

Orgtomo follows [Semantic Versioning](https://semver.org). Before 1.0 a minor version may change behaviour; every such change is listed under "Changed" in the [changelog](CHANGELOG.md) and in the upgrade guide. How a version is cut is in [docs/RELEASING.md](docs/RELEASING.md).

## Questions people ask

**Does Orgtomo deploy to production?** No. It builds and tests in your dev sandbox. For every other org it prepares a deploy pack and waits for you. By default production is not even contacted.

**Can I try it without a Salesforce org?** Yes. `orgtomo demo <folder>` makes a demo project on two simulated orgs. See above.

**Does it need Claude Code?** It is written for Claude Code. It also writes the files for Codex, Cursor, GitHub Copilot and Antigravity from each vendor's documentation. No host was run in a real session for this release; [docs/HOSTS.md](docs/HOSTS.md) says exactly what was tested.

**Where does my org data go?** The engine stores what it reads in your workspace folder, on your machine. It has no server. Your coding agent sends what it works on to its own model provider, as it does without Orgtomo; by default, query results are masked before an agent sees them ([docs/SAFETY.md](docs/SAFETY.md)).

**What does it cost?** Nothing. Orgtomo is MIT-licensed. The usage of your coding agent is your own.

**How do I know what it really checked?** Every ticket has a story page with each claim next to its evidence, and the engine's own checks say PASS, FAIL or HOLD. For Orgtomo itself, [docs/VERIFICATION.md](docs/VERIFICATION.md) lists what was tested and what was not.

## Documentation

Start with the [documentation index](docs/README.md): it groups the pages by what you want to do.

- [Setup](docs/SETUP.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Safety model and its limits](docs/SAFETY.md)
- [Agents](docs/AGENTS.md)
- [The org map](docs/ORG-MAP.md)
- [Hosts: Claude Code, Codex, Cursor, Copilot, Antigravity](docs/HOSTS.md)
- [Pages: what the human sees](docs/PAGES.md)
- [Knowledge: learning, meetings, people, sources, reader views](docs/KNOWLEDGE.md)
- [Answers without a ticket](docs/ANSWERS.md)
- [The control panel: Today, explorer, delivery console, Ask, demo](docs/UI.md)
- [Browser journeys](docs/BROWSER.md)
- [Operations: measuring, cost, retention, export](docs/OPERATIONS.md)
- [Upgrading from 0.3](docs/MIGRATION.md)
- [Configuration](docs/CONFIGURATION.md)
- [Commands](docs/COMMANDS.md)
- [Verification status](docs/VERIFICATION.md)
- [How a version is released](docs/RELEASING.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Pull requests target `develop`. Everyone who takes part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Support

Questions, bug reports and ideas go through the issue forms of this repository. [SUPPORT.md](SUPPORT.md) says where each kind belongs and what to include.

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability, and [docs/SAFETY.md](docs/SAFETY.md) for what the guards do and do not protect against.

## Maintainers

Orgtomo is built and maintained by Khadda AI Labs.

## License

MIT. Copyright (c) 2026 Khadda AI Labs. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
