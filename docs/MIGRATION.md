# Upgrading a workspace from 0.3 to 0.4

Orgtomo 0.4 keeps ticket state, evidence numbers and other records that must not be lost in one small database inside the workspace (`.orgtomo/v4/store.db`). A workspace made by 0.3 keeps its files; the upgrade builds the database next to them.

A new workspace needs none of this: `orgtomo setup` creates the store.

## What you run

```bash
orgtomo migrate plan       # what will happen; changes nothing
orgtomo migrate apply      # you, in your own terminal
orgtomo doctor --orgs      # each org answers again before the first write
```

`plan` and `status` can be run by anyone, also by an agent. `apply` and `rollback` are human actions.

## What the upgrade does

1. It takes a lock, so two upgrades cannot run at once.
2. It lists every file it will read, with a digest of each. The digest of the list names this exact input.
3. It copies `.orgtomo/state` to `.orgtomo/backups/v3-<digest>/`, with that list.
4. It builds the new store as a separate file and compares it with the old files: number of tickets, number of evidence entries, status and stage of every ticket.
5. Only then it switches the workspace over, with one rename of `.orgtomo/layout.json`.

The old files are not rewritten by the upgrade. If the process stops before step 5, the workspace is still a 0.3 workspace and opens as before. Running `apply` again starts from the beginning. Running it after it finished changes nothing.

## What is kept and what is not

| In 0.3 | In 0.4 |
|---|---|
| Tickets | Same key, stage, status and history |
| Evidence `E001`, `E002` ... | Same numbers, marked `legacy`. New evidence continues after the highest number |
| Your `stages.yaml`, `gates.yaml` and all configuration | Not touched |
| "This org is a sandbox", checked up to 12 hours ago | A local note only. Each org is asked again before anything is written to it |
| The approval log | Kept as history. It approves nothing new |
| An evidence number that was given twice | The first entry keeps it. The later one is not imported and proves nothing |
| An evidence entry whose saved result is missing | Imported as `void`. It cannot stand behind a claim |
| Production: masked reads and a parity check after your deploy | Not connected unless `safety.yaml` says `production.access: read-parity` or `masked-read`. The plan warns when your pipeline has a production target |
| A deploy pack for any ticket in handoff | Made only when the approvals still fit the plan and the review as they are now, and (for work built in 0.4) the test run on record belongs to the build that is packed |
| A flow whose newest version is not active in the target: a warning | The ticket waits (`PARITY_HOLD`) until the person who deployed corrects the target and confirms again |
| `/orgtomo:deployed` records "deployed" | It also records who, the reference of your tool, and the digest of the pack |
| A resume with a direction set the repair count back to zero | The count stays with the ticket. After the limit (2 repairs, or fewer if you set that) a resume with a direction is refused. Take the ticket over, or, when the requirement changed and the change was adopted, open a new line of work: `orgtomo human new-line <KEY> <what changed>` |
| `brain.witness: true` also asked the org for its dependency data | The setting is still read, and means normal discovery only (active flow versions, counts, record totals). A dependency query is sent only with `brain.dependency_witness: true` in `pipeline.yaml`, or with `--dependencies`. Without it no link of the map is `confirmed` |
| A lesson worded from your feedback applied at once | It waits for your approval (`/orgtomo:lessons approve <id>`), like a lesson about safety or policy and a lesson that makes less of something. A rule you state yourself (`/orgtomo:rule`) still applies at once |
| The hook judged the shell, the file tools, web fetch, sub-agents and MCP tools | It also judges the `Skill` and `PowerShell` tools. A role uses only the Salesforce plugin skills on its list; a PowerShell command that names the Salesforce CLI, the engine or protected files is refused. Installed Salesforce plugins that are not the pinned pair keep their tools closed |

Old completed work stays what it was. The upgrade gives it no new certification.

## When the plan says the upgrade cannot start

The plan lists each reason with what to do. Nothing is converted until every reason is gone. Typical ones:

- a ticket state file that is not valid JSON, or names a stage your stage machine does not have
- your own `stages.yaml` uses a gate that is not in the gate list
- `stages.yaml` has a version this engine does not read
- the configuration is not valid (the same messages `orgtomo doctor` shows)
- `.orgtomo/layout.json` names a layout this version does not know (a newer Orgtomo wrote it)

## Going back

```bash
orgtomo migrate rollback
```

This puts the backed-up state back, exactly as it was. The 0.4 store and the state files as they are now move to `.orgtomo/v4/history/<time>/`; nothing is deleted. After a rollback the workspace opens with Orgtomo 0.3 again (install it with `npm install -g github:khadda-ai/orgtomo#release/v0.3.0`).

Three limits:

- **A rollback cannot undo what happened in an org.** If something was deployed or run in a sandbox after the upgrade, the rollback lists it and leaves the decision to you.
- A rollback is refused while an action on an org is still open (started, result not known). Settle it first.
- **A rollback puts back the engine's state, not the vault.** Evidence files and ticket files that were written under 0.4 stay where they are in `vault/tickets/`. Orgtomo 0.3 shows them; it does not know the checks 0.4 made with them.

## Reading an old workspace without upgrading

`orgtomo status`, `orgtomo evidence list`, the pages and the org map work on a 0.3 workspace as before. Any command that would change a ticket, evidence or an org answers `MIGRATION_NEEDED` and changes none of them. A command that only writes generated files again (`orgtomo sync`, `orgtomo story`) still runs. A command that counts (`orgtomo usage record`) has no store to count in and says so, with `orgtomo migrate plan` as the next step.
