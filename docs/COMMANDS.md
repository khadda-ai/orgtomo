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
| `/orgtomo:hold <KEY>` / `/orgtomo:resume [KEY] [direction]` | Park, continue, redirect after a stop, or continue after a block (human). After the second repair a redirect is refused: take the ticket over, or use `new-line` if the requirement changed |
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
| `orgtomo setup [folder]` | Create a workspace in this folder or in the one you name (asks questions and checks each answer; `--yes` takes defaults and asks nothing). Refuses the home folder |
| `orgtomo start` | Open Claude Code with the Lead (`claude --agent tomo-lead`) |
| `orgtomo ui [--port 4310]` | Local control panel. It opens on Today and shows one project at a time; see [UI.md](UI.md) |
| `orgtomo demo <folder>` | Make the demo project in a new folder: two simulated orgs and four tickets, run by the real engine. No org, no login and no network is used. `orgtomo demo status [folder]` says whether a folder is a demo and whether it is usable. See [UI.md](UI.md#the-demo) |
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
| `orgtomo project export <folder>` | Write everything Orgtomo holds about this project into an empty folder, with a manifest of SHA-256 digests. Never a login, a login folder or a browser profile. See [OPERATIONS.md](OPERATIONS.md#export) |

### Human actions since 0.4

Actions that only a person may take and that have no slash command of their own. In Claude Code type `/orgtomo:do <action> <arguments>`; in a terminal `orgtomo human <action> <arguments>`. Both are closed to agents.

| Action | Purpose |
|---|---|
| `orgtomo human accept-change <KEY> "<change id>" <why>` | Accept one change of behaviour that the approved plan did not list (an added e-mail, a changed recipient, a grant, a removal ...). The change id is shown in the gate report of the build. The decision holds for exactly the files as they are now |
| `orgtomo human settle-flake <KEY> <CL-n> <why>` | Decide that one failing check was a false alarm, because the same check passed on the same build. The failing check stays in the list, marked as settled. Refused for a failure that never passed |
| `orgtomo human reroute <KEY> <question\|bug\|feature\|config> <why>` | Move a ticket to another route. The work starts again at the first stage of the new route; earlier approvals and checks do not carry over |
| `orgtomo human new-line <KEY> <what changed>` | Open a new line of work after an adopted change of the requirement. Its repair count starts at zero; the old line and its repairs stay on record. Refused when the requirement has not changed |
| `orgtomo human browser-signed-in <job id>` | Confirm that you finished a sign-in (for example a second step) for a paused journey job. Only then may it resume |
| `orgtomo human browser-approve-image <sha256> [note]` | Approve one picture, named by its digest, so that an export of a journey run may name it |
| `orgtomo human host-verified <host> <level> build=<client build> command=<what you ran> checks=<a,b,c> [note=<text>]` | Record how far a coding tool was really tried in this workspace: `client-connected`, `read-verified` or `guarded-sandbox-verified`. It needs the exact client build, the command you ran and every check of that level (`orgtomo hosts conformance` lists them). `orgtomo human host-verified <host> withdraw [reason]` takes a record back. See [HOSTS.md](HOSTS.md#conformance-levels) |
| `orgtomo human source-bind <kind> <ids> [label="..."]` | Bind one outside source to this project by ids, never by a name. `orgtomo connectors kinds` shows what each kind needs |
| `orgtomo human source-revoke <source id> <reason>` | Stop a source: nothing more is taken from it, and what came from it is removed |
| `orgtomo human source-retention <source id> days=<n> \| ephemeral` | Approve how long the text of a source may be kept, or go back to short-lived |
| `orgtomo human source-remove-item <source id> <item id> <reason>` | Remove one imported item, its text and everything that was made from it |
| `orgtomo human import-file <source id> <file>` | Bring a hand-over file into a source yourself (files and trackers without a read tool) |
| `orgtomo human intent-adopt <IP-id> [final-decision] [note]` | Adopt a proposed change of acceptance criteria or of who receives something. The checks of the changed criteria are withdrawn and the affected work is planned again. `final-decision`: a tentative note has become a decision |
| `orgtomo human intent-dismiss <IP-id> <reason>` | Dismiss a proposed change, with the reason |
| `orgtomo human person-prefs <Name> [role=...] [language=...] [detail=...] [glossary="word=>their word;..."]` | Set how results are shown to one person: the role they read as (`ba`, `developer`, `qa`, `lead`, `manager`), language (`en`, `hi`, `hinglish`), detail and their own words for things |
| `orgtomo human rule-approve <RL-id> [v<n>] [shadow\|enforce] [anyway] [note]` | Approve a rule the engine checks. It is tried on its samples and on the project first. `v<n>`: the version you read (another one waiting is refused). `shadow`: it watches and holds nothing. `enforce`: let the watching version hold. `anyway`: approve although it would have stopped a stage that passed |
| `orgtomo human rule-reject <RL-id> <reason>` | Reject the proposed version of a rule |
| `orgtomo human rule-rollback <RL-id> <reason>` | Take back the version of a rule that is in force. The version before it applies again; other rules are not touched |
| `orgtomo human rule-false-positive <hold number> <reason>` | Say that a hold of a rule was wrong. At the limit (`self_learning.false_positive_limit`) the version is taken back |
| `orgtomo human policy-approve <RL-id> [v<n>] [shadow\|enforce] [anyway] [note]` | The separate decision for a policy: a rule meant for more than this project |
| `orgtomo human policy-export <RL-id>` | Write an approved policy to a file with nothing identifying in it. A person carries the file; nothing is sent |
| `orgtomo human policy-adopt <file> owner=<name>` | Take a policy file into this project as a proposal |
| `orgtomo human preference <agent> owner=<name> <sentence>` | State a private preference for how an agent works for you. Advice only: never a policy, never about safety |
| `orgtomo human changed <org> [<Type:Name> ...] [what was done]` | Say that something was changed in an org by hand (a deploy, an activated flow version). The named components are marked as possibly out of date at once; with no component named, the whole org is. The next `snapshot refresh` reads them again |
| `orgtomo human checked <org> <Type:Name \| *> ... [what was found]` | Say that something was looked at and is in order, where reading the org cannot answer: a persona or a component of a type the snapshot does not cover; a component the org did not hand out when it was asked again; or, with `*`, the whole org once a snapshot was taken after the report. Its mark is closed. A component the snapshot holds keeps its mark: for it only `snapshot refresh` counts. |
| `orgtomo human budget-extend <KEY> <sf_calls\|browser_seconds\|tokens> <how many more> <why>` | Let one ticket use more than its budget limit, with the reason. The limit of every other ticket stays as it is. A budget never changes a model |
| `orgtomo human retention-apply <digest>` | Remove what the retention plan with this digest lists. Refused when the workspace changed since the plan was shown. See the plan first: `orgtomo retention plan` |
| `orgtomo human project-revoke <project id> [force]` | Remove what gives a project access to its orgs on this machine: its login folders, its browser profiles, its org locks, its entry in the registry. The workspace folder is not touched. Also removes the leftovers of a project that is not on this machine any more |
| `orgtomo human project-delete-data <project id> export=<folder>` or `... without-export` | Remove the store, the engine state and the vault of this project. Needs an export that is still complete and current, or the word `without-export`. Access is revoked first. Refused while an action on an org has no known end |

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
| `orgtomo org apex-run <org> --file <f> --ticket <KEY>` | Anonymous Apex after data guard and e-mail gate. The run is written down before it is sent. When its answer is lost the same code is refused until someone looked at the org (`orgtomo effects reconcile`) |
| `orgtomo org test <org> --class <C> [--test <C.m>] [--ticket KEY]` | Run named Apex tests |
| `orgtomo org canary <org>` | Can this sandbox send e-mail right now |
| `orgtomo browser status` / `orgtomo browser login <org>` | How the agent browser signs in; ask for a fresh sign-in on the next page of that org |

### Claims (0.4)

`orgtomo org read <org> <Object> <record id> --field <A,B> --ticket <KEY> [--as <persona>] [--before <E###>]` reads one record and stores what it holds as a structured observation.  
`orgtomo claim assert <KEY> --ac <AC id> --subject <record id | Test.method | Type:Name> [--field <name>] --op <operator> [--expected <JSON>] --evidence <E###> [--org <org>] [--persona <name>] [--depends-on <Type:Name>]` checks one statement. The engine reads the actual value from the receipt and answers `PASS`, `FAIL` (the tool worked, the value is another one) or `HOLD` (the receipt cannot stand behind this claim, with the reason).  
`orgtomo claim assert <KEY> --ac <AC id> --subject query:<Object> [--where "<filter>"] --op count_equals|count_gte --expected <n> --evidence <E###> [--control <E###>]` checks how many rows a query found (see "Count claims" below).  
`orgtomo claim list <KEY> [--ac <id>] [--current]`, `orgtomo claim show <KEY> <CL-n>`, `orgtomo claim status <KEY> [--org <org>]`.

Operators: `equals`, `not_equals`, `is_null`, `not_null`, `contains`, `not_contains`, `in`, `gte`, `lte`, `count_equals`, `count_gte`, `changed`, `unchanged`. A claim is asserted by the Tester, the Lead, the Reviewer or a human; never by the Builder.

Every operator except `is_null`, `not_null`, `changed` and `unchanged` needs `--expected`. `--expected null` is a value; no `--expected` at all is refused (`BAD_CLAIM`), and so is an empty text for `contains` and `not_contains`. A refused claim is not stored.

**A pass rests on its receipt.** `claim status` counts a stored `PASS` only while the receipt behind it is still the one that was recorded. When the saved result was edited or is gone, the check is a `HOLD` for its criterion and is listed under `not_standing` with the reason; `claim list` and `claim show` mark it `no_longer_counts`. Observe again and assert again: the new check takes its place. A failing check stays a failure whatever happens to its receipt. A saved result that retention removed from a closed ticket is history (`history` in `claim status`): the closed ticket reads as it ended, and the same check passes nothing on a ticket that is open.

**Count claims.** A count says what was counted, and the receipt has to be exactly that query.

- `--subject query:<Object>` names the object of the query (`query:Case`). `--where "<filter>"` repeats the filter of the query, word for word (letter case and spacing do not matter). A query without a filter is claimed without `--where`. A receipt whose query reads another object, or has another filter, is a `HOLD`.
- A result that reached the `LIMIT` of its query may be cut. For `count_equals` that is a `HOLD`. For `count_gte` it passes only when the rows that came back already reach the number. To count exactly, use `SELECT COUNT() FROM <Object> WHERE ...` (it needs no `LIMIT`), or a `LIMIT` above the number you expect.
- A result of zero rows needs a control: `--control <E###>` names a query on the same object, in the same org, on the same build, that does find rows. Without it the zero is a `HOLD`: nobody knows whether the filter matched nothing or the query could not see anything.
- A query that groups or sums (`COUNT(Id)`, `SUM(...)`, `GROUP BY`) gives result lines, not a number of records, and a query with `OFFSET` or `USING SCOPE` leaves rows out. Both are a `HOLD` for a count.

**Test runs.** The subject `Class.method` asks about one test method; the subject `Class` asks how the whole class ended. A run that did not complete (a time-out, a run that was cut), that did not return something it was asked for, or that was asked for single methods only, does not show how the whole class ended: `HOLD`. A method that did report its result can still be asserted by its own name.

`changed` and `unchanged` compare two readings of one field. They work only on a record read that was made with `--before <E###>` (or a journey that read the record before and after). A query row, a test run or a record read once holds one reading: the answer is `HOLD`.

### Effects (0.4)

Before the engine deploys, runs or clicks something that cannot be taken back, it writes the action down; afterwards it writes down how it ended.  
`orgtomo effects list [--ticket <KEY>] [--open]` shows the actions and their state: `intended`, `committed`, `failed`, `uncertain`, `absent`. `orgtomo effects show <id>` shows one.  
`orgtomo effects interrupted` marks actions that were cut off (still `intended` after a restart) as `uncertain`.  
`orgtomo effects reconcile <id> --observed committed|absent --evidence <E###>` records what a look at the target showed. Only `absent` allows the action to be tried again. An action whose end is not known is never repeated without that look.  
The evidence has to be that look: a receipt of a read of the org the action was sent to (a record read, a query, a journey with its read-back, a flow version, the status of a deploy job, a retrieve, a describe, a parity check), which succeeded, was not made by the Builder, still has its saved result unchanged, and is newer than the action. When the action was tried a second time, a look from before that attempt does not count. A note, a picture, a test run, a failed read or a read of another org is refused (`BAD_RECONCILE`), and so is every receipt for an action that belongs to no ticket.

### Deploy to the build org (0.4)

`orgtomo org deploy <KEY> <paths>` now does, in this order: check that the backups are unchanged; write the deploy down (an effect, keyed by the exact files); validate with a check-only run; send the deploy as a job; ask for its status until it ended; read the components back from the org and compare them with what was sent. The evidence carries the job id, the statuses and the digests of the files.  
It stops with `DEPLOY_UNCERTAIN` (no known end), `DEPLOY_PARTIAL` (some components landed), `READBACK_MISMATCH` (the org holds something else) or `BACKUP_MISMATCH`, and blocks the ticket. Running the same command again looks at the job that exists first and sends nothing new while its end is unknown. The same files are never deployed twice.

### The test matrix (0.4)

`orgtomo qa matrix <KEY>` prints the cases the engine derived for the ticket: per acceptance criterion `positive`, and as far as they apply `negative`, `boundary`, `denied`, `repeat`, `rollback`; once per ticket `bulk`; and one `preserved` row for each thing the ticket says must not change. Each row says why it is there.  
`orgtomo qa coverage <KEY> [--org <org>]` shows, for the last QA report of that org, which rows are covered by a check of the engine, which are not, which were set aside and why, and which kinds of probe the change needs.  
`orgtomo qa delta <KEY> <org>` compares the QA run in a target org with the one in the build org: same plan, same build, same cases, same tests.  
`orgtomo qa jest <KEY> [test file ...]` runs the component (Jest) tests of the build org's source folder on this machine and stores what the runner reported as evidence of kind `jest`. The command it runs is `local_tests.jest` in `pipeline.yaml`.

In the QA contract, `matrix` maps each row to its own check: `{ "row": "M2", "check": "CL-7" }`, or sets it aside: `{ "row": "M4", "status": "not-applicable", "reason": "..." }`. A positive row cannot be set aside.

A passing report also needs the kind of probe the change calls for (a saved record for a trigger, a flow or a validation rule; Jest and the real page for a component; a named test user for an access change), a second look at every failing check of the reproduction, and a result for every planned test. A check that failed and then passed on the same build stays a failure until a human settles it.

### Repairs and target failures (0.4)

`orgtomo repair status <KEY>` shows how many repairs the ticket used, the limit, every decision the engine took about a failure, and the lines of work.  
`orgtomo handoff confirm-failure <KEY>` after a failed retest in a target org: the build org shows the same failure on the same build (a claim there says FAIL). One repair is used and the work goes back to the plan, or the ticket stops when none is left.  
`orgtomo handoff target-only <KEY> --reason "<what is different>" [--kind parity_drift|missing_fixture|infra]`: the build org behaves correctly, so the failure is a difference between the orgs. The ticket waits for a human; no repair is used and no code is changed.  
`orgtomo block <KEY> --reason "..." [--kind infra|missing_fixture|parity_drift|customer_decision|acceptance_change|confirmed_defect|needs_evidence]` says what kind of block it is (read from the reason when not given).

### Browser journeys (0.4)

A journey is a pinned list of steps that the engine replays in its own checked browser session. It ends with a read of the saved record, stored as a receipt of kind `ui-journey` that a claim can be checked against. See [BROWSER.md](BROWSER.md).

| Command | Purpose |
|---|---|
| `orgtomo journey validate <file>` | Check a journey file. Prints every problem in plain words; changes nothing |
| `orgtomo journey run <file or id> --ticket <KEY> --org <org> [--as <persona>] [--param name=value ...] [--version n]` | Run a journey. Answers `PASS`, `FAIL` (the org holds another value), `HOLD` (nothing was observed, with the reason) or `PAUSED` (the login ran out). Run by the Tester, the Reproducer, the Lead or a person; never by the Builder; never on production |
| `orgtomo journey resume <run id>` | Continue a paused run, or a run whose process died. The engine first checks that the browser is signed in to the right org as the right user, and it never repeats a click before it looked up how that click ended |
| `orgtomo journey list` / `orgtomo journey show <id> [--version n]` | The pinned journeys; one journey with its steps, what it reads back and what it asserts |
| `orgtomo journey runs [--ticket <KEY>] [--state <state>]` | Runs and how they ended |
| `orgtomo journey sessions` | The browser profile of each org and test user, whether a session uses it now, and the jobs that wait for a login |
| `orgtomo journey heal <id> --file <repair.json>` | Pin a repaired version in which only locators changed. Refused when it would change anything that decides pass or fail, or make a locator weaker |
| `orgtomo journey export <run id> [--trace <events.json>] [--image <file> ...]` | Write the safe summary of a run to the ticket folder. A cookie, a session address, a token, inbox content or a picture nobody approved stops the export |
| `orgtomo journey login <org> [--as <persona>]` | Human only. Open the dedicated profile in a visible window so that you can finish a sign-in; jobs that waited for it are confirmed |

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
| `orgtomo brain runs-on [org] <Object> [insert\|update\|delete]` | What runs when a record is saved, in the order Salesforce publishes. `steps` holds only what is active; `does_not_run` lists what is switched off (a draft, an obsolete version, an inactive rule or trigger) with the reason; `not_known` lists what has no stated status |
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
| `orgtomo brain consumers [org] <Type:Name> [--limit N] [--offset N]` | Who uses a component, grouped by label. Versions that do not run are listed apart. The answer always says where the map could not look. A long list comes in parts: `held` is how many links the map has, `truncated` says that this is a part, and `--offset` reads on |
| `orgtomo brain trace [org] <Type:Name> [--kind calls,enqueues] [--depth n]` | Follow calls from a component. A walk that comes back to where it was stops with `CYCLE_TRUNCATED` |
| `orgtomo brain access [org] <Object.Field> [--action read\|edit] --persona <name>` | May a persona of `orgs.yaml` read or edit a field: `ALLOW`, `DENY`, `CHECK_OTHER_GRANTS`, `UNKNOWN` or `HOLD`. Or describe the persona: `--profile <name> --permission-set <name> --group <name> [--complete]` |
| `orgtomo brain behaviour [org] <Object> [insert\|update\|delete] [--run <id>] [--steps <KEY>]` | A save in three separate answers: what may run, what was observed running in the run, which assertion failed. `--steps` joins the acceptance criteria of a ticket |
| `orgtomo brain versions [org] [Flow]` | The active and the latest version of each flow as the current snapshot saw them |
| `orgtomo brain freshness [org] <Type:Name> ... [--ticket <KEY>]` | Local match, parity with the org, when the org was last checked, the active flow version, and why a component may be out of date |
| `orgtomo brain timeline [org] <Type:Name \| run id>` | What happened to a component or in a run: structural events and observed events on two separate tracks |
| `orgtomo brain semantics` | The vocabulary of labels, each with its meaning |

### Questions without a ticket (0.4)

`orgtomo ask "<question>" [--org <org>] [--limit n] [--cursor <id>] [--live] [--save]` answers a read-only question about one org of the project: who writes or reads a field, who can see or change it, what runs when a record is saved, what a component is. The answer holds a status (`ANSWERED`, `PARTIAL`, `UNKNOWN`, `CONFLICT`, `NEEDS_SCOPE`, `REFUSED`), facts with the file and line or the org read each one rests on, what it cannot show, candidates when the question is not exact, and a cursor when it was cut. `--live` first asks the org whether something changed (a read; never production). `--save` also writes the answer as a page to `vault/answers/`.  
`orgtomo ask accept <answer id>` records that an answer was used as it is. `orgtomo ask stats` shows how many answers were given and accepted, and the measured size per accepted answer.  
A question that asks for a change is refused. See [ANSWERS.md](ANSWERS.md).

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

#### The pack (0.4)

A pack is made only from work that still stands. `orgtomo handoff pack` stops with `PACK_BLOCKED` and says why when:

- the plan or the review was changed after a human approved it;
- a report the pack rests on is missing (plan, build, test, review), or the test report does not say pass;
- a source file changed after the build was deployed to the build org and tested;
- the test run on record belongs to another build or another version of the plan.

It stops with `SCOPE_CHANGED` when the build no longer matches what was approved.

Next to the instructions and checklists, the pack holds `manifest.json` and `MANIFEST.md`: every component with its full name, namespace and the SHA-256 of each file; the source commit of the workspace (and what is not committed); the approved plan and review; the build and the test run it rests on; deletions, flows and their activation, access for new components and prerequisites as things a person looks at; the tests to run; the rollback; and one content digest over the deployable files. The same build gives the same digest.

Orgtomo deploys nothing to a target org. There is no command for it.

#### The human deploy (0.4)

`/orgtomo:deployed <org> <KEY>` (or `orgtomo human deployed <KEY> <org> [--ref "<your tool's reference>"]`) records who confirmed the deploy, when, the reference of their own tool, the digest of the pack and the build it carries. It is refused (`HUMAN_ONLY`) from anything that is not a human's own channel, with `PACK_CHANGED` when the pack is not the one that was made, and with `STALE_APPROVAL` when the work the pack carries no longer stands.

`orgtomo handoff parity <KEY>` then reads the target: the files of every component, which version of each flow is the **active** one, and the prerequisites the plan names (`prerequisites` in the plan contract). When the files match and the org is still not ready (another flow version is active, no version is active, the versions cannot be read, a prerequisite is missing) the result is `PARITY_HOLD`: the ticket waits for the person who deployed, nothing is rebuilt and no repair is used. After the correction the human confirms again.

`orgtomo handoff status <KEY>` shows, per target, three things kept apart: the human's deploy record, what Orgtomo itself checked there, and whether a person confirmed that it works (`orgtomo human confirm-delivery <KEY> <org> <what you looked at>`). For a production org that is not connected the second one is always "nothing".

### Learning, people, meetings

`orgtomo learn list | patterns | observations [KEY] | propose <KEY>`  
`orgtomo people list | show <Name> | brief <Name> ... | propose --person <Name> --note <text> --basis <where>`  
`orgtomo meetings plan | list | pending | ingest --file <contract.json>` (`--file -` reads standard input)

### Source adapters (0.4)

Read-only. The engine has no network client: a read tool of the host, or a file of yours, hands the engine a hand-over (contract `import-batch`). See [KNOWLEDGE.md](KNOWLEDGE.md#source-adapters).

`orgtomo connectors kinds` lists the kinds of source and what a binding of each needs. `orgtomo connectors sources` lists the bound sources.  
`orgtomo connectors import --file <hand-over.json>` (`--file -` reads standard input) takes one hand-over. All of it is checked before any of it is stored; the same hand-over twice changes nothing.  
`orgtomo connectors items [--source <id>] [--ticket <KEY>] [--all]` lists stored items. `orgtomo connectors context <KEY>` gives what outside sources hold about a ticket, marked as untrusted, with a count of what was held back and why. Of an item only some people may see, nothing but its existence is kept; it is counted and never shown.  
`orgtomo connectors purge` removes text whose time has passed. `orgtomo connectors policy` prints the one-way rule (nothing is sent, no tracker is edited, no whole inbox is read).

### Decisions from notes (0.4)

`orgtomo meetings propose --file <proposal.json>` (`--file -` reads standard input; contract `intent-proposal`) turns what a note says about a ticket into a proposal: a link and a before/after difference of the acceptance criteria. The engine reads the "before" from the ticket itself and answers `REVIEW` (waits for the owner), `PRESERVE_NEW` (the note is older than the approval in force; it cannot be adopted) or `DATA_ONLY` (the note asks for an action; it is kept as information). `orgtomo meetings ingest` makes the same proposals from the links of a meeting.  
`orgtomo intent list [KEY] [--status review]`, `orgtomo intent show <IP-id>`, `orgtomo intent criteria <KEY>` (the criteria in force, with every adopted decision applied), `orgtomo intent check --text "<text>"` (does a text read like an instruction).  
Only a person adopts or dismisses a proposal: see the human actions above.

### Reader views and languages (0.4)

`orgtomo views fact <KEY>` builds the result of a ticket from the ticket's own records (contract `result`); what is not on record is marked unknown with the reason.  
`orgtomo views render <KEY> --for "<Name>"` shows it to one person, in the role, language, detail and words that were verified for them. `--lang` and `--detail` can be chosen for one call; a view of another role under a person's name is refused. `orgtomo views render <KEY> --role <ba|developer|qa|lead|manager> [--lang en|hi|hinglish] [--detail short|medium|detailed]` shows it by role. `orgtomo views all <KEY>` gives all five. Add `--file <result.json>` to show a result that was written by hand.  
`orgtomo views check <KEY> (--for "<Name>" | --role <role>) --draft <file>` checks a text somebody wrote for that reader: identifiers exact, numbers unchanged, unknowns named, nothing of another role in it.  
`orgtomo views draft <KEY> (--for "<Name>" | --role <role>) [--draft <file>] [--channel tracker|chat|email]` stores the view, or a checked text, as a local draft file. Nothing is sent.  
`orgtomo views langs` lists the languages and how many words each one still lacks.  
`orgtomo people prefer --person "<Name>" --field <view_role|language|detail_level|glossary> --value <value> --basis "<where>"` proposes a reader preference; it counts only after a person confirmed it (`/orgtomo:people confirm <P-id>`).

### Rules and controlled learning (0.4)

`orgtomo learn observe --agent <agent> --signature <kind of thing> --fact "<what happened>" [--ticket <KEY>] [--kind mistake|good|feedback]` keeps a report of an agent as an untrusted observation. `orgtomo learn clusters` shows mistakes grouped by rule, intent and root cause.  
`orgtomo learn rule propose --file <rule.json>` (contract `rule`) proposes a rule the engine can check: when it applies, what it asks for, its exceptions, its owner and samples. The answer carries the backtest: how the rule did on its samples and on the project's own stage results. `orgtomo learn rule list`, `orgtomo learn rule show <RL-id>`, `orgtomo learn rule backtest <RL-id>`, `orgtomo learn rule hits <RL-id>`.  
`orgtomo learn check <KEY> <stage>` checks a stage result against the approved rules before it is submitted. A hold names the rule and what is missing. A pass is not proof of anything in the org.  
Approving, rejecting, taking back, marking a wrong hold and everything about policies are human actions (above).
### Measuring, cost and retention (0.4)

See [OPERATIONS.md](OPERATIONS.md).

| Command | Purpose |
|---|---|
| `orgtomo eval journeys --routes <module> [--runs n] [--seed n] [--route <id> ...] [--out <file>]` | Play every route of a routes module five times, each run in its own process and workspace, and judge it. Writes one result file with every run. Verdict `pass`, `below_target`, `incomplete` or `blocked` (one wrong-target action, one leaked secret or one duplicate save blocks, whatever the success rate). Exit code 1 unless `pass`. Not for agents: it runs code from the module |
| `orgtomo eval grounding --cases <file> --org <org> [--rows]` | Answer the labelled questions of a cases file three ways (a search in the files, the org map, `orgtomo ask`) and score them against the labels. A locked set needs its lock file next to it. `orgtomo eval grounding --runs` lists earlier runs. See [ANSWERS.md](ANSWERS.md) |
| `orgtomo eval hosts` | How far each host was really tried. A host whose files were only generated is never shown as verified |
| `orgtomo eval release` | What stops a release of this installation: a failed or half-done upgrade, a store or layout file that cannot be read, a login folder, profile or lock nobody owns, an action on an org whose end is not known. Each with what to do. Exit code 1 while there is one |
| `orgtomo eval rank --file <candidates.json> [--provider <module>] [--ticket <KEY>] [--fallback pause]` | Order candidates with the help of a provider, or with the engine's own fixed order when the provider is off, fails, answers with other candidates, or the budget has no room. The answer says which way was used. With `--provider` not for agents |
| `orgtomo usage report [--ticket <KEY>]` | Usage per ticket: CLI calls, failures, retries and wall time; journey runs; human reviews; answers given; tokens as a host reported them (`not reported` otherwise) |
| `orgtomo usage record --ticket <KEY> --source <name> [--stage <stage>] [--agent <agent>] [--tokens-in n] [--tokens-out n] [--cache-read n] [--cache-write n]` | Store token numbers that a host reported. Without `--source` nothing is stored. Refused for an agent: an agent does not report numbers about itself |
| `orgtomo usage budget <KEY>` | Where a ticket stands against its limits: used, left, `ok`, `warning`, `reached`, or `cannot be checked` |
| `orgtomo usage allow <KEY> --work <name> [--optional]` | Ask before work. `run`; `pause` or `refuse` for optional work at a limit; `wait_for_human` for mandatory work at a limit (the ticket is then blocked; nothing is skipped) |
| `orgtomo retention plan` | What a retention run would remove and why, and what it keeps and why. Changes nothing. `orgtomo retention apply` prints the same plan and how a person applies it; it removes nothing itself |
| `orgtomo retention history` | Earlier retention runs |
| `orgtomo retention receipt <KEY> <E###>` | Whether an evidence entry can still stand behind a claim, and why not (for example: its saved result was removed by retention) |
| `orgtomo project verify-export <folder>` | Read an export back: every file as its manifest says |
| `orgtomo project orphans` | Login folders, browser profiles and locks under the machine-level folder that belong to no project of this machine, with the command that removes them |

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
