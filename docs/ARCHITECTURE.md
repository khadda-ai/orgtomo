# Architecture

## Design rules

1. **Stages, gates and contracts are data.** The ticket lifecycle is `spec/stages.yaml`; the gate catalogue is `spec/gates.yaml`; every agent output has a JSON Schema in `spec/schemas/`. The engine interprets them. A workspace may override the stage machine and the review rubric.
2. **Capability first.** Agents ask for a capability (`tracker.read`, `browser.ui`, `meetings.read`). `capabilities.yaml` says which tool provides it. Swapping Jira for another tracker, or adding your own MCP server, is a configuration change.
3. **MCP first, not MCP only.** Trackers, browser and meetings come through MCP. Org access goes through the Salesforce CLI, because that is where Salesforce's own tooling is today, wrapped by one access layer that holds the org rules.
4. **The engine records evidence; agents cite it.** An agent cannot create evidence by writing a file.
5. **Humans own decisions and deploys.** Approvals, rejections, answers and "I deployed" are recorded by the engine from the human's own action, never performed by a model.
6. **Fail closed.** An unknown Salesforce CLI command, an unlisted MCP tool, an unparseable command line, a guard that crashes: all denied.
7. **Everything a human needs to read is Markdown in one vault.**

## Building blocks

```mermaid
flowchart TB
  subgraph CC[Claude Code session]
    Lead[Tomo Lead] -->|spawns, one at a time| Team[Analyst · Reproducer · Planner · Builder · Tester · Reviewer · support]
  end
  subgraph Plugin[Orgtomo plugin]
    Hooks[hooks: guards and human actions]
    Cmds[slash commands]
  end
  subgraph Engine[Engine: orgtomo CLI]
    Runner[runner: stages, loops, handoff]
    Gates[gates]
    Evidence[evidence ledger]
    Org[org access layer]
    Brain[Org Brain]
    Learn[learning · people · meetings]
    Sync[sync: agents, skills, MCP from config]
  end
  Config[(orgtomo.config)]
  Vault[(vault: Markdown)]
  SF[(Salesforce orgs via sf CLI)]
  Lead & Team -->|Bash: orgtomo ...| Engine
  CC -. every tool call .-> Hooks
  Hooks --> Engine
  Engine --> Vault
  Config --> Engine
  Org --> SF
  UI[control panel] --> Engine
```

| Block | Where | Job |
|---|---|---|
| Store | `engine/lib/store.js`, `ticketstore.js`, `migrate.js`, `scope.js` | One local database per workspace (ticket state, receipts, claims, decisions, effects, usage); the upgrade from 0.3 and the way back; which project a workspace is ([MIGRATION.md](MIGRATION.md)) |
| Org boundary | `engine/lib/binding.js`, `sfcli.js`, `prodread.js`, `leases.js`, `effects.js` | Which real org and user an org name is; a check of that before every call; production access; one writer per org; actions written down before they are taken |
| Claims | `engine/lib/receipts.js`, `claims.js`, `acceptance.js`, `decisions.js` | Receipts with their stored results; checks the engine makes itself (PASS, FAIL, HOLD) and what each rests on; versions of the requirement; decisions of people, bound to the text they were given for |
| Routes and repair | `engine/lib/routes.js`, `repair.js` | Which stages a question, a bug, a feature and a configuration change take; one repair count per ticket |
| Build checks | `engine/lib/behavior.js`, `conventions.js`, `sfchecks.js`, `apexscan.js` | The build compared with what was approved; the project's own rules; platform rules by API version |
| Test matrix | `engine/lib/qamatrix.js`, `localtests.js` | The cases a change has to be tested with, the probes it needs, the record of each test run, component tests on this machine |
| Snapshots | `engine/lib/snapshots.js`, `snapshot-store.js`, `snapshot-inbox.js` | What an org said, as generations; changes reported since; how fresh a fact is ([ORG-MAP.md](ORG-MAP.md)) |
| Answers | `engine/lib/answers.js` | Read-only questions about an org, answered with facts that have a source ([ANSWERS.md](ANSWERS.md)) |
| Browser journeys | `engine/lib/browser/` | Checked browser sessions, pinned journeys, recovery, the proof filter ([BROWSER.md](BROWSER.md)) |
| Sources and readers | `engine/lib/connectors/`, `intent.js`, `views.js`, `i18n/` | Read-only source adapters, decisions from notes, one result per reader in three languages ([KNOWLEDGE.md](KNOWLEDGE.md)) |
| Runner | `engine/lib/ticket.js` | Ticket state, `next`, `submit`, Lead verification, loops, escalation, handoff, human actions |
| Gates | `engine/lib/gates.js` | Thirty-six checks that read contracts, evidence, claims, source files and the Brain index |
| Evidence | `engine/lib/evidence.js` | Append-only ledger per ticket |
| Org access | `engine/lib/org.js` | Query (masked), retrieve, backup, deploy, Apex, tests, canary, parity, sandbox check |
| Guards | `engine/lib/guards/` | Shell policy, write guard, data guard, MCP guard |
| Hook entry | `engine/lib/hook.js` | One handler for all hook events |
| Org Brain | `engine/lib/brain.js` | Parse source, write fact notes, hub pages, index, canvas, drift, context packs |
| Org map | `engine/lib/graph/` | The typed graph: readers per metadata type, links with file and line, confidence, coverage, the second witness from the org, save order, self-checks, questions, pictures, the Org X-ray page ([ORG-MAP.md](ORG-MAP.md)) |
| Discovery | `engine/lib/discover.js` | Areas, area pages and questions from the Brain; checks the Cartographer's process notes |
| Pages | `engine/lib/pages.js`, `engine/lib/pages/` | Builds a page for every stage and one story page per ticket from the contracts and the evidence ledger ([PAGES.md](PAGES.md)) |
| Hosts | `engine/lib/hosts/`, `engine/lib/mcp-server.js` | Files for each supported host, the hook adapter, and the engine as an MCP server ([HOSTS.md](HOSTS.md)) |
| Models | `engine/lib/models.js` | Model catalogue: aliases, versions, effort levels per model |
| Knowledge | `learning.js`, `people.js`, `meetings.js` | Observations and lessons, reader profiles, meeting notes |
| Deploy packs | `engine/lib/deploypack.js` | Package, instructions per tool, checklist |
| Sync | `engine/lib/sync.js` | Generates `.claude/agents`, `.claude/skills`, `.claude/settings.json`, `.mcp.json`, `AGENTS.md`, and the files of every other enabled host |
| Control panel | `engine/lib/ui-server.js`, `engine/ui/` | Local web UI for the human |
| Operations | `engine/lib/usage.js`, `budget.js`, `retention.js`, `export.js`, `engine/lib/evals/` | Usage counters and the budget of a ticket; retention; export, revoke and deletion of a project; the journey benchmark with its release rule; what blocks a release ([OPERATIONS.md](OPERATIONS.md)) |

The engine is plain Node.js (ES modules, JSDoc types) with no build step and no runtime dependencies beyond one vendored YAML library.

## Why agents are generated into the workspace

Claude Code ignores `hooks`, `mcpServers` and `permissionMode` on agents that ship inside a plugin, and an agent's `skills` list refers to project skills by name. Orgtomo therefore ships agent **templates** (`agents-src/`) and playbooks (`skills-src/`), and `orgtomo sync` writes the real agent and skill files into the workspace's `.claude/` folder using your configuration: model, effort, tools from capabilities, your style rules, approved lessons. The plugin itself carries what must be global to the session: hooks, slash commands and the `orgtomo` command.

## A stage, step by step

1. The Lead runs `orgtomo next KEY`. The engine answers with the agent to spawn, the input files, the mode and the submit command.
2. The Lead spawns that agent. A `PreToolUse` hook on the spawn checks with the engine that it is this agent's turn for this ticket.
3. The agent works. Every Bash, write and MCP call passes the guards. Engine commands are rewritten by the hook to carry the caller's identity.
4. The agent writes `NN-name.md` and `NN-name.json` and runs `orgtomo submit KEY stage`. A `SubagentStop` hook refuses to let it finish without submitting.
5. The engine runs the stage's gates and writes `verify-<stage>.md`. Failures are recorded as observations for learning.
6. If the stage asks for it, the Lead re-checks one claim (`orgtomo verify`) with evidence it produced itself, after the submission.
7. If the stage needs approval, the ticket waits. The human's `/orgtomo:approve` is caught by a prompt hook and recorded by the engine.
8. The engine advances, loops back, or stops.

## Outcomes of a submission

| Outcome | What the engine does |
|---|---|
| Gates pass | Lead check (if required), approval (if required), next stage |
| Gates fail | Same agent fixes exactly the listed points; after `attempts.max` failures the ticket stops |
| A gate needs the human (blocking question, bug not reproduced) | Ticket waits for `/orgtomo:answer`; not counted as a mistake |
| Output is valid and says "tests failed" or "changes needed", and the engine can see the failure | One repair is used and the work goes back to the plan. A ticket has at most two repairs (`loop.max`: 0, 1 or 2). The third failure stops the ticket with `escalation.md` |
| Output says "failed", and it is not a failed expectation (missing test data, no access, the target runs another version, nothing the engine could verify) | The ticket waits with the kind of the block. No repair is used and nothing loops by itself |
| Lead finds a mismatch | Stage fails; recorded as a mistake of the owning agent |
| A tool, a login or an org is broken | The ticket is `blocked` with the reason (`orgtomo block`, or the engine after the same command fails twice). Not an attempt, not a mistake; the human resumes it. |

## Routes

What a ticket is decides the stages it goes through. The route is set when the ticket is imported and belongs to the ticket's state. Only a human changes it (`orgtomo human reroute`).

| Route | Stages | What is special |
|---|---|---|
| question | open, ask, done | Read, check, explain, finish. The answer separates configuration facts, observed runs, candidates and suggestions, and names what it could not see. Nothing can be backed up, deployed or run for a question |
| bug | open, understand, repro, plan, build, test, review, handoff, close, done | The failure is shown before anything is planned: the expected behaviour is asserted and the engine's check says FAIL, twice, as the user the ticket is about. The cause is a statement of its own and may be "not confirmed yet" |
| feature | the same stages | The repro stage records how the org behaves today. No failure is asked for, and none may be made up |
| config | the same stages | Like a feature. A narrow low-risk change (a label, a help text, a picklist value, a layout) may take the lite path. Access, automation, integration and anything that is removed always take the full path |

A stage in `stages.yaml` may name its routes (`routes: [question]`). A stage without that key belongs to every route except question.

## The repair meter

One count per ticket, from zero to at most two, for everything that can send a ticket back: a failed test in the build org, changes the reviewer asks for, and a failure in a target org after a human deploy.

- Every failure has a key (ticket, stage, build, target, result). The same failure reported twice gets the recorded decision back and is charged once.
- A failure in a target org uses a repair only after the build org shows the same failure on the same build (`orgtomo handoff confirm-failure`). If only the target shows it, that is a difference between the orgs: the ticket waits, no repair is used and no code is changed (`orgtomo handoff target-only`).
- After a repair the work is built again in the build org, a new deploy pack is made and a human deploys again. The team never changes a target org.
- A human who resumes a ticket keeps the count. After the limit there is no further build by the team. Only a new line of work that a human opens after an adopted change of the requirement starts from zero (`orgtomo human new-line`); the old line stays on record.
- `orgtomo repair status <KEY>` shows the count, every decision and the lines of work.

## Approvals and requirement revisions

When the understanding passes its gates the engine records the requirement as a revision with a digest (criteria, exclusions, allowed effects). An approval is recorded for one stage output with one digest, at one revision, by one person:

- an output that changed after its gates passed is not approved; it goes back to its author
- a page that shows an older version cannot approve a newer one
- when the owner adopts a changed requirement, the approvals given for the old text end, the engine's checks of the changed criteria are withdrawn and the work goes back (to the plan when the new wording is known, to the understanding when it is not)
- `pipeline.yaml` may list who approves (`approvers`). An approval by somebody who is not on the list any more does not stand

"The human" is the user of this machine (the operating-system account). That is local identity, not proof of who typed.

## Hooks used

| Event | Use |
|---|---|
| `SessionStart` | Banner: open tickets (with the reason when one is blocked), orgs, rules, meetings reminder |
| `UserPromptExpansion`, `UserPromptSubmit` | Human-only commands are executed here by the engine. Both are handled because either may deliver a slash command; the action is applied once per prompt. |
| `PreToolUse` | Bash policy (file ownership for shell writes included), write and data guards, MCP guard, sign-in of the agent browser, documentation hosts for WebFetch, stage gate on `Agent` |
| `SubagentStart`, `SubagentStop` | No agent finishes without submitting |
| `Stop` | The Lead continues until a human gate (`pipeline.keep_going`); a blocked ticket does not push it |

## Workspace layout

```
my-company/
  orgtomo.config/      your configuration (agents cannot write here)
  vault/               Obsidian vault
    orgs/<org>/        Org Brain: facts/, maps/, understanding/, Overview.md
    tickets/<KEY>/     00-ticket ... 09-retro, verify-*.md, evidence/, backup/, 07-deploy-pack/
    learning/  meetings/  people/  decisions/
  source/<org>/        sfdx project per org (build org is edited; others are read-only mirrors)
  .orgtomo/            engine state, browser profile (never in git)
  .claude/  .mcp.json  generated by `orgtomo sync`
```

## Extending

- **A new gate**: add a function to `GATES` in `engine/lib/gates.js`, an entry in `spec/gates.yaml`, and list it under a stage.
- **A new stage or a different order**: copy `spec/stages.yaml` to `orgtomo.config/stages.yaml` and edit.
- **A new tool**: add the MCP server and its tool names under a capability in `capabilities.yaml`, grant the capability to an agent, run `orgtomo sync`.
- **A new deploy tool**: add an entry to `TOOL_STEPS` in `engine/lib/deploypack.js`.
- **A new metadata type in the Brain**: add it to `FOLDERS` in `engine/lib/metadata.js` and, for richer facts, a branch in `parseComponent`.

`npm run check` verifies that stages, gates, contracts, agent templates and skills still refer to things that exist.
