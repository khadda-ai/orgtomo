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
| `orgtomo human changed <org> [<Type:Name> ...] [what was done]` | Say that something was changed in an org by hand (a deploy, an activated flow version). The named components are marked as possibly out of date at once; with no component named, the whole org is. The next `snapshot refresh` reads them again |
| `orgtomo human checked <org> <Type:Name \| *> ... [what was found]` | Say that something was looked at and is in order, where reading the org cannot answer: a persona or a component of a type the snapshot does not cover; a component the org did not hand out when it was asked again; or, with `*`, the whole org once a snapshot was taken after the report. Its mark is closed. A component the snapshot holds keeps its mark: for it only `snapshot refresh` counts. |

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

`orgtomo brain sync <org>` (retrieve type by type into `source/<org>`, ask the org which flow versions are active, then build; `--all` does every org except production; the experimental dependency witness runs only with `--dependencies` or `brain.dependency_witness: true`), `retrieve <org>`, `build <org>`, `status [org]`, `search <org> <words>`, `fact <org> <Type:Name>`, `object <org> <Object>`, `tests <org> <Type:Name> ...`, `drift <base> <other>`, `pack <KEY> [words]`.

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
| `orgtomo brain witness [org] [--dependencies]` | Ask the org (read-only) which flow versions are active. With `--dependencies` (or `brain.dependency_witness: true`) also for its own dependency data, which is experimental |
| `orgtomo brain xray [org]` | Write the Org X-ray page again |

Add `--ticket <KEY>` to `card`, `links`, `impact` or `runs-on` to store the answer as evidence.

Exact answers (0.4). Every link has a label from one vocabulary; where there is no link the answer says why. Add `--snapshot head` (or `previous`, or a snapshot id) to ask a snapshot of the org instead of the local source tree.

| Command | Purpose |
|---|---|
| `orgtomo brain explain [org] <Type:Name> <Type:Name> [--ticket <KEY>]` | What the first component does with the second, by label (`READS`, `MAY_WRITE`, `ASSIGNS`, ...), with file, line, method and condition. With no link: `NO_STATIC_EDGE`, `UNKNOWN`, `RESTRICTED`, `INDIRECT` or `DRAFT_ONLY`, and the reason |
| `orgtomo brain consumers [org] <Type:Name>` | Who uses a component, grouped by label. Versions that do not run are listed apart. The answer always says where the map could not look |
| `orgtomo brain trace [org] <Type:Name> [--kind calls,enqueues] [--depth n]` | Follow calls from a component. A walk that comes back to where it was stops with `CYCLE_TRUNCATED` |
| `orgtomo brain access [org] <Object.Field> [--action read\|edit] --persona <name>` | May a persona of `orgs.yaml` read or edit a field: `ALLOW`, `DENY`, `CHECK_OTHER_GRANTS`, `UNKNOWN` or `HOLD`. Or describe the persona: `--profile <name> --permission-set <name> --group <name> [--complete]` |
| `orgtomo brain behaviour [org] <Object> [insert\|update\|delete] [--run <id>] [--steps <KEY>]` | A save in three separate answers: what may run, what was observed running in the run, which assertion failed. `--steps` joins the acceptance criteria of a ticket |
| `orgtomo brain versions [org] [Flow]` | The active and the latest version of each flow as the current snapshot saw them |
| `orgtomo brain freshness [org] <Type:Name> ... [--ticket <KEY>]` | Local match, parity with the org, when the org was last checked, the active flow version, and why a component may be out of date |
| `orgtomo brain timeline [org] <Type:Name \| run id>` | What happened to a component or in a run: structural events and observed events on two separate tracks |
| `orgtomo brain semantics` | The vocabulary of labels, each with its meaning |

### Snapshots of the org (0.4)

A snapshot is what the org itself said, read into a mirror folder under `.orgtomo/` (never into `source/<org>`), and kept as a generation. See [ORG-MAP.md](ORG-MAP.md).

| Command | Purpose |
|---|---|
| `orgtomo snapshot status [org]` | The current snapshot: when it was read, what it covers, the gaps, and how many components are marked as possibly out of date |
| `orgtomo snapshot refresh <org> [--full]` | Read the org again and publish a new generation. The answer is `published`, `hold`, `busy`, `unstable` or `discarded`, with the reason |
| `orgtomo snapshot list [org]` | Every generation, newest first |
| `orgtomo snapshot inventory [org] [--snapshot <id>]` | Per metadata type: planned, visible, retrieved, parsed, denied, failed, not supported, unknown, namespaces, API version, gaps |
| `orgtomo snapshot inbox [org]` | The change events that were recorded, and what is marked dirty now |
| `orgtomo snapshot poll <org>` | A cheap look at the org: did a flow version or a listing change? A look that fails moves no "checked" time |
| `orgtomo snapshot change <org> --kind <kind> [--ref <Type:Name>] [--note <text>] [--job <id>]` | Write a change event into the inbox (a local save, an admin hint, a deployment). `--kind human_confirmed` is a human action |
| `orgtomo snapshot deploy-job <org> <0Af...> [--ref <Type:Name>]` | Ask the org where a deployment job stands. Not ended (also `Finalizing`): `PENDING` |

### Business discovery

`orgtomo discover run <org> [--retrieve] [--no-counts]` builds the areas, their pages and the questions. `discover status [org]`, `discover next <org>` (the next area to write a process note for), `discover check <org> <area>` (every statement linked or marked).

### Pages

`orgtomo story <KEY>` builds every stage page and the story page of a ticket again and prints their paths. The engine also does this whenever the ticket changes. See [PAGES.md](PAGES.md).

### Hosts

| Command | Purpose |
|---|---|
| `orgtomo hosts` | Every known host: enabled or not, CLI found or not, files present or missing |
| `orgtomo hosts add <id>` / `hosts remove <id>` | Human only. Turn a host on or off (`codex`, `cursor`, `copilot`, `antigravity`) and sync |
| `orgtomo mcp` | Start the engine as an MCP server on standard input and output (hosts start it; you do not) |
| `orgtomo hook --host <id>` | The before-tool hook of a non-Claude host (hosts call it; you do not) |

See [HOSTS.md](HOSTS.md).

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
