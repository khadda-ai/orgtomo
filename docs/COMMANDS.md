# Command reference

Orgtomo has two kinds of commands.

- **Slash commands** (`/orgtomo:...`) are typed by the human inside Claude Code.
- **Engine commands** (`orgtomo ...`) are run by agents through Bash, or by the human in a terminal. They print JSON.

Some actions are **human only**: approve, reject, hold, resume, answer, deployed, feedback, rule, and every change to configuration. The engine records them from the slash command, the UI, or `orgtomo human ...` in a real terminal. An agent that tries them is refused.

## Slash commands

| Command | Purpose |
|---|---|
| `/orgtomo:ticket <KEY>` | Start or continue a ticket |
| `/orgtomo:status [KEY]` | Where tickets stand and what waits for you |
| `/orgtomo:approve [KEY] [note]` | Approve the stage that waits (human) |
| `/orgtomo:reject [KEY] <reason>` | Reject it with a reason (human) |
| `/orgtomo:answer [KEY] [Q1\|repro] <text>` | Answer a blocking question (human) |
| `/orgtomo:deployed <org> [KEY]` | You finished a deploy to that org (human) |
| `/orgtomo:hold <KEY>` / `/orgtomo:resume [KEY] [direction]` | Park, continue, redirect after a stop, or continue after a block (human) |
| `/orgtomo:feedback [KEY] good\|bad <agent> <text>` | Record feedback as learning evidence (human) |
| `/orgtomo:rule <agent> <rule>` | State a rule; it becomes a lesson at once (human) |
| `/orgtomo:lessons [approve\|retire <L-id>]` | Lessons and recurring patterns |
| `/orgtomo:models [<agent> <model> [effort]]` | Model and effort per agent |
| `/orgtomo:features <name> on\|off` | Feature and support-agent switches (human) |
| `/orgtomo:autonomy low\|medium\|high` | How often the team stops for approval (human) |
| `/orgtomo:brain [status\|sync\|build\|map\|find\|card\|impact\|runs-on\|unknowns\|health\|drift\|search\|object]` | Org Brain and the typed org map |
| `/orgtomo:discover [<org>\|status\|answer <org> <Q id> <text>]` | Study how the business uses an org; answering a question is a human action |
| `/orgtomo:meetings [sync\|confirm <M-id>\|reject <M-id>]` | Meeting notes and ticket links |
| `/orgtomo:people [set ...\|confirm <P-id>\|remove <Name>]` | Reader profiles |
| `/orgtomo:restore <KEY>` | Put the ticket's backed-up versions back into the build org (human) |
| `/orgtomo:canary <org> blocked\|enabled` | State a sandbox's e-mail deliverability (human) |
| `/orgtomo:doctor [--orgs]`, `/orgtomo:sync`, `/orgtomo:ping`, `/orgtomo:setup`, `/orgtomo:help` | Health, regenerate, hook check, setup help |

## Terminal (human)

| Command | Purpose |
|---|---|
| `orgtomo setup [folder]` | Create a workspace (asks questions; `--yes` takes defaults) |
| `orgtomo start` | Open Claude Code with the Lead (`claude --agent tomo-lead`) |
| `orgtomo ui [--port 4310]` | Local control panel |
| `orgtomo doctor [--orgs]` | Health check; `--orgs` also contacts every org and runs one real retrieve from the build org |
| `orgtomo human approve\|reject\|hold\|resume\|answer\|deployed\|feedback\|restore\|canary\|lesson\|model ...` | Human actions without Claude Code |
| `orgtomo human org-changed <org>` | Confirm that an alias now points to a different org (refreshed sandbox, new login) |
| `orgtomo human discover-answer <org> <Q id> <text>` | Answer a business discovery question |
| `orgtomo models refresh` | Read the model list of your own account (needs `ANTHROPIC_API_KEY`) |
| `orgtomo obsidian install` | Install Obsidian when a package manager can do it; otherwise say where to get it |
| `orgtomo migrate apply` | Upgrade a workspace made by Orgtomo 0.3: back up the old state, build the store, switch over. Safe to run again |
| `orgtomo migrate rollback` | Put the state from before the upgrade back. The 0.4 history is kept aside; org changes are listed, not undone |
| `orgtomo project adopt` | Give a copied workspace its own identity |
| `orgtomo org login <org>` | Log in to one org in the login folder of this project and org (only with `credentials.isolation: per-org`) |
| `orgtomo project forget <project id>` | Remove a workspace from the registry of this machine (the folder is not touched) |

### Human actions since 0.4

Actions that only a person may take and that have no slash command of their own. In Claude Code type `/orgtomo:do <action> <arguments>`; in a terminal `orgtomo human <action> <arguments>`. Both are closed to agents.

| Action | Purpose |
|---|---|
| `orgtomo human host-verified <host> <level> build=<client build> command=<what you ran> checks=<a,b,c> [note=<text>]` | Record how far a coding tool was really tried in this workspace: `client-connected`, `read-verified` or `guarded-sandbox-verified`. It needs the exact client build, the command you ran and every check of that level (`orgtomo hosts conformance` lists them). `orgtomo human host-verified <host> withdraw [reason]` takes a record back. See [HOSTS.md](HOSTS.md#conformance-levels) |

## Engine commands (agents)

### Tickets

| Command | Purpose |
|---|---|
| `orgtomo ticket open <KEY> [--lite]` | Create the ticket |
| `orgtomo ticket import <KEY> --file -` | Store the tracker content (redacted). The ticket JSON comes on standard input; pass it in a quoted here-document (`<<'ORGTOMO_TICKET'`) so that quotes and backticks stay plain text. `--file <path>` and `--json '<text>'` also work. |
| `orgtomo contract show <name>` | Every field of a contract: required or optional, allowed values |
| `orgtomo block <KEY> --reason "<text>"` | Stop the ticket because a tool, a login or an org is broken. Not a failure; the human resumes it. |
| `orgtomo next <KEY>` | What happens now, and who does it |
| `orgtomo submit <KEY> <stage>` | Run the stage's gates on your output |
| `orgtomo verify <KEY> <stage> --claim C1 --evidence E012 --result match\|mismatch [--note ...]` | The Lead's re-check |
| `orgtomo status [KEY]` | Summary |
| `orgtomo baseline check <KEY>` | Validate `00-baseline.json` |

### Orgs

| Command | Purpose |
|---|---|
| `orgtomo org info <org>` | Sanitised facts; asks the org whether it is a sandbox |
| `orgtomo org query <org> "<SELECT ... LIMIT n>" [--ticket KEY] [--tooling]` | Read-only, masked, recorded |
| `orgtomo org retrieve <org> "<Type:Name>" ... [--ticket KEY]` | Read metadata |
| `orgtomo org backup <KEY> "<Type:Name>" ...` | Back up build-org components before a change |
| `orgtomo org deploy <KEY> <paths...> [--check] [--test <Class>]` | Deploy to the build org (Builder, build stage, backup required) |
| `orgtomo org apex-run <org> --file <f> [--ticket KEY]` | Anonymous Apex after data guard and e-mail gate |
| `orgtomo org test <org> --class <C> [--test <C.m>] [--ticket KEY]` | Run named Apex tests |
| `orgtomo org canary <org>` | Can this sandbox send e-mail right now |
| `orgtomo browser status` / `orgtomo browser login <org>` | How the agent browser signs in; ask for a fresh sign-in on the next page of that org |

### Claims (0.4)

`orgtomo org read <org> <Object> <record id> --field <A,B> --ticket <KEY> [--as <persona>] [--before <E###>]` reads one record and stores what it holds as a structured observation.  
`orgtomo claim assert <KEY> --ac <AC id> --subject <record id | Test.method | Type:Name> [--field <name>] --op <operator> [--expected <JSON>] --evidence <E###> [--org <org>] [--persona <name>] [--depends-on <Type:Name>]` checks one statement. The engine reads the actual value from the receipt and answers `PASS`, `FAIL` (the tool worked, the value is another one) or `HOLD` (the receipt cannot stand behind this claim, with the reason).  
`orgtomo claim list <KEY> [--ac <id>] [--current]`, `orgtomo claim show <KEY> <CL-n>`, `orgtomo claim status <KEY> [--org <org>]`.

Operators: `equals`, `not_equals`, `is_null`, `not_null`, `contains`, `not_contains`, `in`, `gte`, `lte`, `count_equals`, `count_gte`, `changed`, `unchanged`. A claim is asserted by the Tester, the Lead, the Reviewer or a human; never by the Builder.

### Effects (0.4)

Before the engine deploys, runs or clicks something that cannot be taken back, it writes the action down; afterwards it writes down how it ended.  
`orgtomo effects list [--ticket <KEY>] [--open]` shows the actions and their state: `intended`, `committed`, `failed`, `uncertain`, `absent`. `orgtomo effects show <id>` shows one.  
`orgtomo effects interrupted` marks actions that were cut off (still `intended` after a restart) as `uncertain`.  
`orgtomo effects reconcile <id> --observed committed|absent --evidence <E###>` records what a look at the target showed. The evidence must be newer than the action. Only `absent` allows the action to be tried again. An action whose end is not known is never repeated without that look.

### Evidence

| Command | Purpose |
|---|---|
| `orgtomo evidence list <KEY>` / `show <KEY> <E#>` | The ledger |
| `orgtomo evidence brain <KEY> <Type:Name> [--org <org>]` | Cite a fresh Brain fact |
| `orgtomo evidence doc <KEY> --url <official url> --quote "<text>"` | Cite official documentation |
| `orgtomo evidence file <KEY> --path <file> [--kind browser\|analyzer] [--note ...]` | Record a capture or report |

### Org Brain

`orgtomo brain sync <org>` (retrieve type by type, ask the org for the second witness, then build; `--all` does every org except production), `retrieve <org>`, `build <org>`, `status [org]`, `search <org> <words>`, `fact <org> <Type:Name>`, `object <org> <Object>`, `tests <org> <Type:Name> ...`, `drift <base> <other>`, `pack <KEY> [words]`.

### Org map (the typed graph)

Built by `brain build` and `brain sync`. The org can be left out (the build org's map is used). Every answer starts with counts. See [ORG-MAP.md](ORG-MAP.md).

| Command | Purpose |
|---|---|
| `orgtomo brain find [org] <words>` | Find a component by name or label |
| `orgtomo brain card [org] <Type:Name>` | What it is, link counts in and out, what the map could not see |
| `orgtomo brain links [org] <Type:Name> [--dir in\|out] [--kind <kind>] [--limit n]` | Its links, each with confidence, file and line |
| `orgtomo brain impact [org] <Type:Name> [--depth n] [--kind <kinds>] [--detail]` | What a change touches, level by level, and the tests that cover it |
| `orgtomo brain runs-on [org] <Object> [insert\|update\|delete]` | What runs when a record is saved, in the order Salesforce publishes |
| `orgtomo brain graph-tests [org] <Type:Name> ...` | Test classes that exercise the components |
| `orgtomo brain unknowns [org] [Type:Name]` | Where the map is blind |
| `orgtomo brain map [org]` | Size, confidence, coverage and health of the map |
| `orgtomo brain health [org]` | Run the map's self-checks again |
| `orgtomo brain witness [org]` | Ask the org (read-only) for active flow versions and its own dependency data |
| `orgtomo brain xray [org]` | Write the Org X-ray page again |

Add `--ticket <KEY>` to `card`, `links`, `impact` or `runs-on` to store the answer as evidence.

### Business discovery

`orgtomo discover run <org> [--retrieve] [--no-counts]` builds the areas, their pages and the questions. `discover status [org]`, `discover next <org>` (the next area to write a process note for), `discover check <org> <area>` (every statement linked or marked).

### Pages

`orgtomo story <KEY>` builds every stage page and the story page of a ticket again and prints their paths. The engine also does this whenever the ticket changes. See [PAGES.md](PAGES.md).

### Hosts

| Command | Purpose |
|---|---|
| `orgtomo hosts` | Every known host: enabled or not, CLI found or not, files present or missing |
| `orgtomo hosts add <id>` / `hosts remove <id>` | Human only. Turn a host on or off (`codex`, `cursor`, `copilot`, `antigravity`) and sync |
| `orgtomo hosts conformance [host] [--history]` | How far each host was really tried in this workspace: generated, client connected, read verified, guarded sandbox verified. A level above "generated" is recorded by a person |
| `orgtomo hosts fixture <host>` | The integration fixture of one host: what it is given, sample hook calls replayed offline (our side only), who enforces each rule there, and the steps to verify it on the real client |
| `orgtomo mcp` | Start the engine as an MCP server on standard input and output (hosts start it; you do not) |
| `orgtomo hook --host <id>` | The before-tool hook of a non-Claude host (hosts call it; you do not) |

See [HOSTS.md](HOSTS.md).

### Salesforce skills (0.4)

These commands read. They install nothing and change no setting.

| Command | Purpose |
|---|---|
| `orgtomo skills inventory [--plugin-dir <plugin>=<folder>] [--quick]` | The two Salesforce plugins as they are really installed for this workspace: installed, absent or incompatible, with version, commit, path, licence, missing skills and skill files that are not the reviewed text. `--quick` skips the text check. `--plugin-dir` names a plugin folder on a host that keeps no install record |
| `orgtomo skills owners` | For each skill of the role mapping: the plugin that owns it, version, pin, path, licence, the roles it is given to, and whether it can be used |
| `orgtomo skills settings` | What is in force for the Salesforce plugin: telemetry, Headless 360, skills-first, and the tools each role is granted, with the settings file each value comes from |
| `orgtomo skills route <operation> [org] --role <role>` | How a request would go: through an engine command, not at all, or refused, with the reasons. Operations: `data.query`, `data.setup`, `apex.anonymous`, `apex.test`, `metadata.retrieve`, `metadata.deploy`, `flow.generate`, `flow.remote`, `code.scan` |
| `orgtomo skills run <operation> <org> [--query <SOQL>] [--file <f>] [--ref <Type:Name>] [--class <C>] [--ticket KEY]` | For agents: carry a request out through the engine's org layer, as the role the engine knows. A refusal is final; nothing is tried another way |
| `orgtomo skills controls [skill]` | Run the control of each of the 23 mapped skills against the guards: who may use it, where its org work goes, what is refused. These are controls of Orgtomo's routing, not runs of the upstream skills |
| `orgtomo skills candidate` | The compatibility report for the candidate pair of Salesforce plugins: each upstream change, what Orgtomo does about it, and what is not qualified |

### Handoff

`orgtomo handoff pack <KEY>` builds the deploy pack for the next target. `orgtomo handoff parity <KEY>` compares the target with the build after the human confirmed the deploy.

### Learning, people, meetings

`orgtomo learn list | patterns | observations [KEY] | propose <KEY>`  
`orgtomo people list | show <Name> | brief <Name> ... | propose --person <Name> --note <text> --basis <where>`  
`orgtomo meetings plan | list | pending | ingest --file <contract.json>` (`--file -` reads standard input)

### Workspace and project

`orgtomo migrate plan` says what an upgrade from Orgtomo 0.3 will do and changes nothing: tickets, evidence numbers, what blocks the upgrade and what is only a warning.  
`orgtomo migrate status` shows the layout of the workspace, the backups and any history that was kept.  
`orgtomo project show` prints the identity of this workspace (an opaque id, never a name). `orgtomo project list` lists the workspaces this machine knows.

`orgtomo scope status` shows, per org name, which org id and which user answered last, whether the org is suspended, how production and logins are set, and the leases in force. `orgtomo scope receipts [org]` lists the last checks, allowed and refused.  
`orgtomo jobs list [--state <state>] [--ticket <KEY>]` lists work on an org that is running, waiting for a login or a human, done, failed or uncertain. `orgtomo jobs reconcile` marks running work whose lease ran out as uncertain: its effect has to be looked up before anything is tried again.

A workspace of Orgtomo 0.3 can be read before it is upgraded (`status`, `evidence list`, `brain` questions). Anything that changes a ticket answers `MIGRATION_NEEDED` until a human runs `orgtomo migrate apply`. See [MIGRATION.md](MIGRATION.md).

### Other

`orgtomo sync`, `orgtomo config show`, `orgtomo models`, `orgtomo models catalogue`, `orgtomo obsidian status`, `orgtomo version`.

A command that fails prints one line of JSON with `error` and `code`. Set `ORGTOMO_DEBUG=1` to see a stack trace for an internal error.
