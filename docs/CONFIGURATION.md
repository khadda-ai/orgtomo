# Configuration

All configuration is YAML in `orgtomo.config/` in your workspace. Defaults ship in `spec/defaults/`; your files override them key by key (lists are replaced whole). `orgs.yaml` is yours alone and has no defaults merged in.

Three ways to change a value: edit the file, use the control panel (`orgtomo ui`), or a slash command. The engine validates every change before saving and keeps your comments. After a change that affects agents, `orgtomo sync` regenerates their files; the UI and slash commands do this for you.

Agents cannot write configuration.

## orgs.yaml

```yaml
company: "Acme"
orgs:
  dev:  { alias: acme-dev,  role: build,      host: "acme--dev.sandbox.my.salesforce.com", data_write: true }
  uat:  { alias: acme-uat,  role: test,       host: "acme--uat.sandbox.my.salesforce.com", data_write: true }
  prod: { alias: acme-prod, role: production }
```

| Key | Meaning |
|---|---|
| `alias` | Salesforce CLI alias |
| `role` | `build` (one org), `test`, `reference`, `production` |
| `host` | My Domain host; needed only for browser steps. Lightning, Setup and site domains are derived from it. |
| `data_write` | Whether agents may create test data there. Ignored for production. |

Two orgs, three or more: add as many entries as you have. Exactly one has role `build`.

## pipeline.yaml

| Key | Default | Meaning |
|---|---|---|
| `build_org` | `dev` | Where agents build |
| `brain_base` | `uat` | The org the Org Brain is built from |
| `drift_check` | `[prod]` | A list for you: the orgs to compare with the base, with `orgtomo brain drift <base> <org>`. The engine does not run the comparison by itself. A production org can be compared only after `production.access` in `safety.yaml` allows reading it; by default it is not connected and has no Brain |
| `targets` | uat, prod | Ordered list of `{ org, tool, retest }`. Tools: `blue-canvas`, `change-set`, `git-cli`, `generic` |
| `loop.max` | 2 | How often the team may go back and fix one ticket by itself: 0, 1 or 2. One count for a failed test, changes asked by the Reviewer and a confirmed failure after your deploy. A value above 2 is treated as 2, and `orgtomo doctor` warns. |
| `attempts.max` | 2 | Times one agent may redo a stage whose gates fail |
| `autonomy` | `medium` | `low`: approve every stage. `medium`: plan and review. `high`: review only. Review approval cannot be removed. |
| `lite` | on | `max_components`, `allowed_types` for the lite path |
| `brain.types`, `brain.standard_objects` | see file | What `orgtomo brain sync` pulls |
| `brain.flow_versions` | `true` | Ask the org which version of each flow is active (read-only). `false`: the org is asked nothing beyond the retrieve. A workspace of 0.3 that has `brain.witness: true` or `false` is read the same way |
| `brain.dependency_witness` | `false` | Experimental. Also ask the org for its own dependency rows (a Beta API of Salesforce). Off in the standard product: no dependency query is sent unless this is `true` or a command is given `--dependencies` |
| `brain.exclude_folders` | `[]` | Folders of reports, dashboards and e-mail templates that are left out on purpose. Names or patterns. What sits in them is not read, not shown and not counted |
| `brain.snapshots.keep` | 3 | Generations of an org snapshot whose files are kept |
| `brain.snapshots.race_retries` | 2 | Times a refresh reads the org again when flow versions change while it reads |
| `brain.snapshots.flow_bodies` | `true` | Ask the org for the body of an active flow version that the retrieve did not hand out |
| `brain.snapshots.backoff_minutes` | 15 | Wait after the org refuses for its request limit; twice as long after each further refusal, four hours at most |
| `discover.org` | empty | The org studied by business discovery |
| `discover.types` | see file | Extra metadata a discovery run retrieves: process, access and app metadata |
| `api_version` | empty | Used for deploy packs when `sfdx-project.json` has no `sourceApiVersion` |
| `keep_going` | true | The Lead does not stop between stages until a human gate |

### Budget and retention (0.4)

```yaml
budget:
  per_ticket:
    sf_calls: ""             # Salesforce CLI calls
    browser_seconds: ""      # seconds a browser worked
    tokens: ""               # tokens in and out, only as far as a host reported them
  warn_at: 0.8
  on_limit: pause            # pause | refuse
retention:
  closed_ticket_days: ""
  temp_days: 14
  browser_raw_days: 14
  upgrade_backup_days: ""
```

| Key | Default | Meaning |
|---|---|---|
| `budget.per_ticket.sf_calls`, `.browser_seconds`, `.tokens` | empty | A limit for one ticket. Empty means no limit; it never stops a ticket |
| `budget.warn_at` | `0.8` | Share of a limit from which the status says `warning` |
| `budget.on_limit` | `pause` | What happens to optional work at a limit: `pause` or `refuse`. Mandatory work is never skipped; the ticket waits for a person. No other value is accepted: a budget never changes the model of an agent |
| `retention.closed_ticket_days` | empty | Days after a ticket was closed before the saved results of its evidence may be removed. Empty means keep |
| `retention.temp_days` | `14` | Days before a temporary file may be removed |
| `retention.browser_raw_days` | `14` | Days before raw browser output of a finished run of a closed ticket may be removed |
| `retention.upgrade_backup_days` | empty | Days before an older upgrade backup may be removed. The newest one always stays |

A value of the wrong kind (a word where a number belongs, a list, an unknown key) is a configuration error; it is never read as "no limit" or as a number. Nothing is removed by a setting alone: a person applies a retention plan. See [OPERATIONS.md](OPERATIONS.md).

### Tests on this machine (0.4)

```yaml
local_tests:
  jest: [npm, run, "test:unit", "--", "--", "--json", "--outputFile", "{out}"]
  timeout_seconds: 600
```

`orgtomo qa jest <KEY>` runs this command in the source folder of the build org, without a shell, and reads the result file the runner writes (`{out}`, Jest's JSON format). The default is the `test:unit` script of a Salesforce DX project; what follows the second `--` goes to Jest itself. Change it when your project starts its component tests another way.

## safety.yaml

| Key | Default | Meaning |
|---|---|---|
| `email_mode` | `blocked` | `blocked` or `allowlist_only` |
| `allowed_emails` | example address | Globs allowed. An allow-all pattern is rejected. |
| `allowed_email_domains`, `allowed_phones` | | |
| `allowed_email_shapes` | false | Also allow broken variants (stray dots) of the allowed addresses, for tickets about address validation |
| `verify_org_max_age_minutes` | 720 | How long "the org says it is a sandbox" is trusted before asking again |
| `docs.require_verified` | false | `true`: a documentation quote the engine cannot find on the page fails the gate instead of being shown to the human |
| `test_person` | Test Orgtomo | Name and company agents use for test records |
| `canary_max_age_minutes` | 30 | How long a canary result is trusted |
| `mask.field_patterns`, `mask.keep_fields` | see file | Masking by field name |
| `mask.mask_sandbox_reads` | true | Mask sandbox query results too |
| `browser.provider` | `playwright` | `playwright` (own browser, profile in the workspace), `playwright-extension` (attach to a browser you already run) or `none` |
| `browser.login` | `frontdoor` | `frontdoor`: the engine signs the agent browser in through a one-time link from the CLI. `manual`: you sign in yourself |
| `browser.session_minutes` | 60 | A new sign-in link is used when the last one is older than this |
| `browser.claude_in_chrome` | false | Opt-in |
| `browser.deny_path_patterns` | see file | Pages agents never open |
| `browser.journeys.driver` | `playwright` | The browser driver of engine-run journeys: `playwright` (your own Playwright and Google Chrome; Orgtomo installs neither) or the path of your own driver module. See [BROWSER.md](BROWSER.md) |
| `browser.journeys.playwright_module` | empty | Folder or file of your Playwright, when it is not installed in the workspace folder |
| `browser.journeys.headless` | true | Run the journey browser without a window |
| `browser.journeys.step_timeout_seconds` | 30 | How long one browser action may take |
| `browser.journeys.lease_minutes` | 10 | How long a session may use a browser profile before it must renew |
| `browser.journeys.async_wait_seconds` | 2 | Pause between looks at queued work after a save |
| `browser.artifacts.screenshots`, `trace`, `har`, `video` | false | Raw browser output of journeys. When on, it stays in `.orgtomo/browser-raw` and is never part of a receipt or an export |
| `protected_paths` | see file | Never writable by agents |
| `official_doc_hosts` | Salesforce documentation sites | Accepted documentation sources. Add a practitioner site you trust here if you want it accepted. |
| `sf_allow_extra` | none | Extra Salesforce CLI commands to allow for sandboxes, as patterns, for example `sf lightning dev *`. Never applies to production. |

### Production and logins (0.4)

```yaml
production:
  access: disconnected   # disconnected | read-parity | masked-read
credentials:
  isolation: shared      # shared | per-org
```

- `disconnected` (default): Orgtomo never contacts production. The deploy pack for production carries `PRODUCTION-CHECKLIST.md`; after `/orgtomo:deployed` the target shows `handed_off` and "production not verified".
- `read-parity`: after your deploy, the pack is compared with production (read-only retrieve). Nothing else.
- `masked-read`: also bounded `SELECT` queries, always masked. This is what 0.3 did.
- `per-org`: each org gets its own Salesforce CLI login folder under `~/.orgtomo/auth/<project id>/<org>/`. Log in once per org: `orgtomo org login <org>`.

An upgrade from 0.3 leaves production disconnected. If you relied on the production parity check, set `production.access: read-parity`.

In `orgs.yaml`, `shared: true` on an org says that people or tools outside this machine also write to it; builds then run one ticket at a time there.

## agents.yaml

See [AGENTS.md](AGENTS.md#models-and-effort). Also `max_turns.default`.

`conventions.yaml` > `standards` holds your company's standing rules (which tools are standard, what is never done), one rule each with its reason. They reach the Planner, the Builder and the Reviewer as the `org-standards` skill.

## features.yaml

| Key | Default | Meaning |
|---|---|---|
| `lite_path` | true | |
| `self_learning.enabled` | true | |
| `self_learning.auto_apply_min_observations` | 2 | Records of the engine itself (a gate, the Lead's check, the runner) that a lesson must cite to apply itself, when it tells an agent to add something to its work. `0` = never; `1` is read as 2. Lessons about safety or policy, lessons that make less of something, and rules always wait for a person |
| `self_learning.false_positive_limit` | 2 | Holds of a rule a person marked as wrong before that version is taken back |
| `meetings.enabled` / `provider` / `store_transcripts` / `lookback_days` | off / granola / false / 2 | |
| `people_profiles.enabled` | false | |
| `sf_skills.flow_generator` | true | Salesforce-hosted Flow generation, build org only |
| `sf_skills.telemetry` | false | The Salesforce plugin's telemetry |
| `sf_skills.skills_first` | `enforce` | The Salesforce plugin's own setting |
| `mcp.mode` | `compatible` | How the engine's MCP server treats its callers. `compatible`: a caller states its role, as in 0.3. `strict`: the engine decides the role, the generic `orgtomo_cli` tool takes only workflow commands, and a host nobody verified with its guards may only read. See [HOSTS.md](HOSTS.md#strict-mode) |
| `tracker.provider` | `atlassian` | or `none` |
| `connectors.enabled` | false | Source adapters (tracker items, notes, mail, chat), read-only. See [KNOWLEDGE.md](KNOWLEDGE.md#source-adapters) |
| `connectors.ephemeral_minutes` | 60 | How long the text of an imported item is kept when no period was approved for its source |
| `connectors.max_retention_days` | 30 | The longest period a person can approve for one source |
| `language.default` | `en` | The language of a reader view when a person has no verified language: `en`, `hi` or `hinglish` |

## conventions.yaml

Your org's style. Agents load it as skills; lint gates enforce it on new components and on changed lines.

```yaml
naming:
  apex_class:  "^[A-Z][A-Za-z0-9]+(Service|Selector|Handler|Batch|Util|Controller)$"
  apex_test:   "^[A-Z][A-Za-z0-9]+Test$"
  flow:        "^[A-Za-z0-9]+_(BeforeSave|AfterSave|Screen|Scheduled|Autolaunched)_[A-Za-z0-9_]+$"
  flow_element: { decisions: "^Is_|^Has_", recordLookups: "^Get_", recordUpdates: "^Update_" }
comments:
  class_header_required: true
  class_header_tags: ["@description"]
  change_line: "// {date} | {ticket} | {author} | {what}"
  change_line_required: true
  flow_description_required: true
format:
  indent: 4
  indent_style: space
  max_line: 120
  sharing_default: "with sharing"
forbidden:
  - { id: hard-coded-id, pattern: "...", files: "*.cls,*.trigger", why: "..." }
```

- Naming rules are regular expressions. An empty value means no rule.
- `change_line` placeholders: `{date}` (YYYY-MM-DD), `{ticket}`, `{author}`, `{what}`.
- Existing components are never renamed to fit a rule; lints look at new names and changed lines.
- `forbidden` entries: `pattern` (regular expression), `files` and optional `except` (globs on the file name), `why`.

### Positive rules (0.4)

`forbidden` says what code must not contain. `rules` says what it must do. Nothing is set by default, because the logger and its calls are yours.

```yaml
logging:
  apex:
    error: [Logger.error]                  # the calls that count as "logged"
    info: [Logger.info]
    persist: [Logger.saveLog]              # the call that writes the log
    persist_in: [trigger, aura, invocable, rest, queueable, batch, schedulable]   # where it belongs: entry points
    correlation: [Logger.setCorrelationId] # required where work leaves the transaction
    forbidden: [System.debug]              # named in the message when it is used instead
    sensitive: ["*email*", "*phone*", "password", "token"]   # names that must not appear in a log call
  lwc:
    import: "c/logger"
    forbidden: [console.log, console.error]
rules:
  - id: apex-catch-logs
    applies_to: { types: [ApexClass, ApexTrigger], names: ["Case*"] }   # names is optional
    require: logged-catch
    prohibit: ["System\\.debug\\("]        # alternatives this rule refuses (patterns)
    proof: static                          # or { test: "LoggerTest.*" }: a recorded test run must have passed
    owner: platform team
    exceptions:
      - { component: "ApexClass:OldThing", reason: "rewritten next quarter", expires: "2027-06-30" }
```

| `require` | What must be true in the code this build wrote |
|---|---|
| `logged-catch` | Every catch block logs through `logging.apex.error` or passes the error on |
| `sanitized-log` | A log call passes no name from `sensitive` and no whole serialized record |
| `single-persist` | The log is written once, in an entry point, never in a loop; an entry point that logs also writes |
| `correlation` | Where work leaves the transaction (a queued job, a batch, a callout, a platform event) the correlation id is set |
| `propagate` | A catch block in inner code throws; an entry point throws a message for the caller or logs |
| `client-logger` | A component uses the client logger, not the browser console |
| `{ pattern: "..." }` | The file contains the pattern |

A rule needs an owner. An exception needs a reason and an end date; after that date it excuses nothing and the gate says so. Only lines this build wrote are judged (compared with the backup).

### Approvers and deploys (0.4, `pipeline.yaml`)

```yaml
approvers:               # optional. Without it, whoever works at this machine may approve
  plan: [alex]
  review: [alex, sam]
deploy:
  poll_seconds: 5        # time between two status requests of a deploy job
  max_polls: 360         # after that the job is "uncertain"; nothing is sent again
loop:
  max: 2                 # repairs per ticket: 0, 1 or 2
```

A name in `approvers` is the operating-system user (or `ORGTOMO_USER`). An approval by somebody who is not on the list any more does not stand.

## capabilities.yaml

```yaml
mcp_servers:
  linear: { type: http, url: "https://example.invalid/mcp" }      # your own server
capabilities:
  tracker.read:
    provider: linear
    tools: [mcp__linear__get_issue, mcp__linear__list_comments]   # exact names from /mcp
grants:
  lead: { tools: [Read, Grep, Glob, Bash], capabilities: [tracker.read] }
sf_skills:
  builder: [platform-apex-generate, platform-apex-test-generate]
```

- A tool that no capability lists is denied to every agent.
- `never` lists tools that are not granted even if a wildcard would include them.
- List only read tools under `tracker.read`. Orgtomo never posts.
- Tool names differ between connectors and versions. `/mcp` in Claude Code shows the real ones.

## Stage machine and rubric

Copy `spec/stages.yaml` or `spec/review-rubric.yaml` into `orgtomo.config/` to override them for one workspace. Gate implementations stay in the engine.

An own `stages.yaml` replaces the shipped stage machine as a whole: a stage runs the gates your file lists for it, and no others. A copy made with an older version therefore lacks the gates that came later. `orgtomo migrate plan` and `orgtomo doctor` name them, stage by stage; nothing adds them for you.
