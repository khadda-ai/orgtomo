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
| `drift_check` | `[prod]` | Orgs compared read-only against the base |
| `targets` | uat, prod | Ordered list of `{ org, tool, retest }`. Tools: `blue-canvas`, `change-set`, `git-cli`, `generic` |
| `loop.max` | 2 | Failed test or review rounds before the team stops. Values above 3 are treated as 3. |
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
| `baseline.max_test_classes` | 40 | A longer regression list is a human decision before it is run |
| `api_version` | empty | Used for deploy packs when `sfdx-project.json` has no `sourceApiVersion` |
| `keep_going` | true | The Lead does not stop between stages until a human gate |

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
| `self_learning.auto_apply_min_observations` | 2 | |
| `meetings.enabled` / `provider` / `store_transcripts` / `lookback_days` | off / granola / false / 2 | |
| `people_profiles.enabled` | false | |
| `sf_skills.flow_generator` | true | Salesforce-hosted Flow generation, build org only |
| `sf_skills.telemetry` | false | The Salesforce plugin's telemetry |
| `sf_skills.skills_first` | `enforce` | The Salesforce plugin's own setting |
| `tracker.provider` | `atlassian` | or `none` |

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
