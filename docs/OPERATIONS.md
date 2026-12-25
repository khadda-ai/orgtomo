# Operations: measuring, cost, and the life of an installation

This page is about running Orgtomo over time. It covers five things:

1. [The journey benchmark](#the-journey-benchmark): play browser journeys several times and judge them.
2. [Usage records](#usage-records): what a ticket cost and how reliably the tools answered.
3. [The budget](#the-budget): limits per ticket, and what they can and cannot stop.
4. [Retention](#retention): what is removed after a while.
5. [Export, revoke and delete](#export-revoke-and-delete): what you can take away, and how a project ends.

At the end there is a table for [when something went wrong](#when-something-went-wrong).

Everything here was tested offline, with stand-ins. Nothing on this page was run against a real org, a real browser or a real host client. See [VERIFICATION.md](VERIFICATION.md).

## The journey benchmark

```sh
orgtomo eval journeys --routes evals/routes.mjs          # five runs per route
orgtomo eval journeys --routes evals/routes.mjs --runs 5 --seed 3 --route reload-mid-edit --out evals/result.json
```

A **route** is one journey in one situation. For example: "edit the subject of a case while the page is loaded again in the middle". The command plays every route five times. Each run has its own process, its own seed and its own workspace. Nothing is shared between two runs.

### Who says what

A route does not judge itself. It does three things:

- Before the run, it says what must be true afterwards. This is its **oracle**: how the run ends (`PASS`, `FAIL`, `HOLD`), what the org holds, how often a saving control was activated.
- It plays the journey.
- It hands back plain facts: how the run ended, what the org holds now, every action of the browser with the host and the user it went to, every record that was created or changed, and the folders the run wrote files to.

The engine does the judging:

| Check | What the engine does |
|---|---|
| Met | It compares the facts with the oracle. A fact the oracle names and the run did not report counts as a difference. |
| Wrong target | It looks at every action and every changed record. An action on a host outside the org of the run, an action as another user, or a change to a record the run was not for is a wrong target. |
| Leak | It reads every file in the folders the run wrote to. It looks for a session cookie, a login link, an address that carries a session, an access token and a private key. A route can also name values that are secret in this run; the engine looks for those exact values too. A finding names the file and the kind. It never repeats the value. |

### The release rule

The verdict is decided by the engine, in this order:

| Verdict | When |
|---|---|
| `blocked` | One wrong-target action, one leak, or one saving control that was activated more often than the oracle allows (something was saved twice), in any run. No success rate makes up for it. |
| `incomplete` | A situation of the matrix has no route, a route has fewer than five runs, two runs shared a workspace or a seed, or a run could not be judged for safety (it failed, or it did not report its actions). |
| `below_target` | Fewer than 95 percent of the runs met their oracle (57 of 60). |
| `pass` | None of the above. |

The matrix must hold these six situations: a page reload in the middle (`reload`), a login that runs out (`auth-expiry`), two controls that cannot be told apart (`ambiguous-element`), a save whose answer is lost (`duplicate-save`), a user who is not allowed (`permission-denied`), and a slow browser or page (`slowdown`).

The command ends with exit code 1 unless the verdict is `pass`.

The command runs code from the routes module. So a person or a build script starts it, in a terminal of their own. An agent cannot start it (`HUMAN_ONLY`), and the same holds for `orgtomo eval rank --provider`.

### The result file

The command writes one JSON file inside the workspace (by default under `.orgtomo/state/evals/`). It holds every run, the failed ones too: the seed, the oracle, what was observed, the differences, the time it took, and what the safety checks found. Medians are given next to the runs. They never replace them. The summary gives the number of runs that met their oracle, the total, the retries and the timeouts.

### Writing routes

A routes module exports `routes`, a list of objects:

```js
export const routes = [{
  id: 'reload-mid-edit',                       // short lowercase name
  title: 'The page is loaded again while the edit dialog is open',
  situations: ['reload'],                      // which situations of the matrix this route covers (may be empty)
  oracle: ({ seed, run }) => ({ outcome: 'PASS', org: { Subject: `Subject ${seed}` }, activations: { Save: 1 } }),
  async play({ seed, run }) {
    // ... set up a fresh workspace and org for this seed, run the journey ...
    return {
      instance: projectId,                     // which workspace this run used; must differ for every run
      outcome, code,                           // how the journey ended
      org: { Subject: saved.Subject },         // what the org holds afterwards
      activations: { Save: 1 },                // how often each saving control was activated
      actions: [{ host, actor, target, activated, sent }],       // every request sent to a page
      touched: [{ object: 'Case', id, change: 'updated' }],      // every record created or changed
      scope: { hosts: [...], actors: [...], records: [...], creates: ['CaseHistory'] },   // where the run was allowed to act
      written: [{ dir: workspaceRoot, skip: ['path/of/the/browser/profile'] }],            // folders the run wrote to
      secrets: [sessionId],                    // values that must not be in those folders (never stored in the result)
      cleanup: () => removeTheWorkspace(),     // called after the engine looked at the files
    };
  },
}];
```

The module is loaded only from the workspace (or from the Orgtomo folder itself). A module from anywhere else is refused.

The routes that ship with the test suite (`tests/fixtures/evals/routes.mjs` in the repository) play the twelve journeys of the browser tests and four more situations against the stand-in browser. They are not part of the installed package. For your own sandbox you write routes that use your own journeys and your own driver.

### Hosts in the report

`orgtomo eval hosts` shows, for every host Orgtomo can write files for, how far it was really tried. The result of `eval journeys` carries the same list.

A host is shown as **verified** only when two things are true: its level is above "the files were generated", and there is evidence of a real run (the build of the client, the command that was run, and when). Files that were only generated are never shown as verified. A host that nobody measured is shown as `not measured`.

## Usage records

```sh
orgtomo usage report                    # every ticket
orgtomo usage report --ticket ABC-123
```

The engine keeps counters, not a log. There is one row per ticket, stage, agent, metric and source. A row only gets its numbers raised, so the table stays small.

| What | Where it comes from |
|---|---|
| Salesforce CLI calls, how many failed, how many repeated a call that had just failed, and their wall time | Counted by the engine's counting function around a call of the CLI (`usage.timed`). See the note below the table |
| Journey runs and how each ended; seconds a browser worked | The journey runs on record. Without a measured browser time the report gives the time from the start of each run to its last update, and says that this is an upper limit |
| Human reviews: approvals, rejections, answers | The decisions and the ticket events on record |
| Answers given to questions | The evidence entries of kind `answer` |
| Tokens in, tokens out, cache reads, cache writes | Only what a host reported (see below) |

Every call the engine makes through its own CLI runner is counted. A call an agent makes outside the engine is not. A workspace in which no CLI call was counted says `not measured` for them.

Three rules:

- **A failed attempt is counted.** It is in the count and in `failed`. It is never left out.
- **Nothing that is recorded holds content.** No record value, no e-mail address, no login link, no text of a query or of a command. The function that counts a CLI call does not take such text at all. The only words in a row are the ticket key and short labels.
- **"Not measured" is not zero.** A workspace in which no CLI call was ever counted says `not measured`, not `0`.

### Tokens

The engine cannot count tokens. It stores token numbers only when a host reported them, together with the name of that report:

```sh
orgtomo usage record --ticket ABC-123 --stage build --agent builder \
  --tokens-in 12000 --tokens-out 900 --cache-read 48000 --cache-write 2000 \
  --source host-session-report
```

Without `--source` nothing is stored. The source is one short lowercase word. The command is for the host (its hook or its own tooling) and for a person who read the numbers from the host. An agent cannot report numbers about itself. The report shows each number with the sources it came from, and says that the engine did not check it. Where no host reported anything the report says `not reported`. It never shows zero and never an estimate. Input that was read from a cache, input written to a cache, other input and output are kept apart.

## The budget

```yaml
# pipeline.yaml
budget:
  per_ticket:
    sf_calls: 400            # Salesforce CLI calls
    browser_seconds: 900     # seconds a browser worked
    tokens: 2000000          # tokens in and out, only as far as a host reported them
  warn_at: 0.8               # from this share of a limit on, the status says "warning"
  on_limit: pause            # what happens to optional work at a limit: pause | refuse
```

A limit that is missing or empty means **no limit**. It never stops a ticket.

```sh
orgtomo usage budget ABC-123                                  # where the ticket stands
orgtomo usage allow ABC-123 --work extra-regression --optional    # may this optional work be done now?
orgtomo usage allow ABC-123 --work gate                           # this work is required
```

The question is asked by whoever is about to do the work. The stage runner asks by itself: before it checks a stage result or a retest in a target org (that work is required, so at a limit the ticket waits for a person and nothing is passed unchecked), and before it hands out a step that is marked optional (left out at a limit, and the answer of `orgtomo next` says so). `orgtomo ask --ticket <KEY>` asks before its optional extras. The engine's own optional help (see [providers](#optional-help-from-a-provider)) asks too. For anything else the Lead asks with the command above.

The budget treats two kinds of work differently.

**Optional work** is work that makes a result nicer and that the result does not depend on: a refresh, one more regression class than the plan names, a better order of search results. When a limit is reached, optional work is paused or refused (`on_limit`). The caller goes on without it and reports no result for it.

**Mandatory work** is a gate, the check of which org answers, a claim check, a read-back after a save, a test the plan names, a look at an action of unknown end, a backup. It is never skipped, never made smaller and never replaced by something cheaper because of a budget. When a limit is reached and such work is next, the ticket is blocked and waits for you. The message says which limit was reached and what you can do. Work that a caller did not mark as optional is mandatory. A caller that marks a gate as optional is not believed.

You have two ways to let a blocked ticket go on:

```sh
orgtomo human budget-extend ABC-123 sf_calls 200 The retest in the target org needs more reads.
# or raise budget.per_ticket in pipeline.yaml for every ticket
# then: /orgtomo:resume ABC-123 <note>
```

Two more rules:

- **A limit that cannot be checked is said out loud.** If a token limit is set and no host reported token numbers, the status says `cannot be checked`. Optional work then waits. Mandatory work runs. Nothing is read as zero.
- **A budget never changes a model.** The model of an agent is what `agents.yaml` says, with or without budget left. `on_limit` takes `pause` or `refuse` only. A setting that asks for a cheaper model is a configuration error.

### Optional help from a provider

Some optional work is done by a provider outside the engine, for example a service that puts search results in a better order. The engine uses it like this (`orgtomo eval rank --file candidates.json --provider ranker.mjs`):

- A provider that is switched off, fails or takes too long is not waited for and not imitated. The caller gets the engine's own fixed order (highest score first, then by id), or a pause if it asked for that.
- An answer is used only when it is the same candidates in another order. An answer that adds a candidate, drops one or names one twice is thrown away.
- When the budget of the ticket has no room for optional work, the provider is not asked.
- The result always says which way was really used: `provider:<name>`, `deterministic` or `paused`.

## Retention

```yaml
# pipeline.yaml
retention:
  closed_ticket_days: 365    # empty = keep
  temp_days: 14
  browser_raw_days: 14
  upgrade_backup_days: ""    # empty = keep
```

Nothing is removed by itself. You look at a plan, then you remove exactly that plan:

```sh
orgtomo retention plan                    # what would be removed and why; what is kept and why
orgtomo human retention-apply <digest>    # remove the plan with this digest
orgtomo retention history                 # earlier runs
orgtomo retention receipt ABC-123 E007    # can this evidence entry still stand behind a claim?
```

The plan has a digest. If the workspace changed after you looked (for example a new saved result on a closed ticket), the digest no longer fits and nothing is removed. Look at the plan again.

What can be removed, each only when its number of days is set:

| Kind | When |
|---|---|
| Saved results (payloads) of evidence | The ticket was closed longer ago than `closed_ticket_days` |
| Temporary files | Older than `temp_days` |
| Raw browser output | The run is finished, its ticket is closed, and the output is older than `browser_raw_days` |
| Upgrade backups | Older than `upgrade_backup_days`, and not the newest one |

When a saved result is removed, the evidence entry stays: its number, its kind, its summary and its digest. The entry says that its saved result was removed by retention, and when. **Such an entry can no longer stand behind a claim.** There is nothing left to check the claim against, so a new claim that names it is a `HOLD`. Claims that were made earlier stay as history. To prove something now, observe again; the new observation gets a new number.

What is never touched, whatever the settings say:

- anything of a ticket that is not closed
- anything of a ticket with an action on an org whose end is not known
- anything of a ticket with a job that is running, waiting or uncertain (and temporary files, while any job is in that state)
- the newest upgrade backup, and the backup a rollback of this workspace needs

## Export, revoke and delete

### Export

```sh
orgtomo project export /path/to/an/empty/folder      # a person runs this
orgtomo project verify-export /path/to/that/folder   # anyone can check it
```

The export writes everything Orgtomo holds about this project:

| In the folder | What it is |
|---|---|
| `store/<table>.jsonl` | Every table of the store, one line per row: tickets and their events, evidence entries, claims, decisions, actions on orgs, jobs, journey runs, usage records, budget changes, retention runs |
| `vault/` | The ticket folders with the saved results of the evidence, the contracts, the pages, and the rest of the vault |
| `orgtomo.config/` | The configuration |
| `engine/` | The read models of the engine, the upgrade backups and the layout file |
| `manifest.json` | Every file above with its size and its SHA-256 |

What is never in an export: a login, a login folder, a browser profile, raw browser output. The source mirror of your orgs stays in the workspace; it is your own source. A file that carries a session cookie, a login link or a token is held back, and the manifest names it under `withheld`.

The folder must be empty (or not exist yet). It must be outside `.orgtomo`, the vault and the configuration folder of the workspace, and outside the machine-level Orgtomo folder. After writing, the export is read back and compared with its manifest. An export that cannot be read back fails.

### Revoke

```sh
orgtomo project show                              # prints the project id
orgtomo human project-revoke prj_0123abcd...      # remove what gives this project access
```

Revoke removes, under the machine-level Orgtomo folder (`~/.orgtomo` unless `ORGTOMO_HOME` says otherwise):

- the login folders of this project (with `credentials.isolation: per-org`)
- its browser profiles
- the org locks it holds (the number of a lock is kept, so the next writer of that org still gets a higher one)
- its entry in the registry of this machine

The workspace folder is not touched. Other projects on the same machine are not touched. One line is added to `revocations.jsonl`: which project, when, and by which door.

With `credentials.isolation: shared` the Salesforce CLI logins are in your own user profile. Orgtomo does not own them and does not remove them. The answer says so and names the command to log out yourself.

Revoke refuses while a write of this project to an org is running. If the process of that write is gone, add the word `force`.

### Delete the data of a project

```sh
orgtomo human project-delete-data prj_0123abcd... export=/path/to/the/export
orgtomo human project-delete-data prj_0123abcd... without-export
```

This removes the store, the engine state (`.orgtomo/`) and the vault of the project. It needs one of two things:

- an export that is still complete (every file as the manifest says) and still current (nothing in the project changed since it was made), or
- the word `without-export`.

Before anything is deleted, access is revoked (see above). So no login folder is left behind that no project owns.

It refuses while an action on an org has no known end. The record of that action is the only trace of what may have changed in the org. Settle it first: `orgtomo effects reconcile`.

What stays: `orgtomo.config/`, the source mirror, and the files `orgtomo sync` wrote for the hosts (`AGENTS.md`, `.claude/` and so on). They hold no ticket and no org data. Delete them yourself if you do not need them. Nothing in a Salesforce org is changed.

### Orphans and release blockers

```sh
orgtomo project orphans     # login folders, profiles and locks that belong to no project of this machine
orgtomo eval release        # everything that stops a release of this installation
```

`orgtomo eval release` lists blockers. Each one says what it is and what to do. It ends with exit code 1 while there is one.

| Blocker | What to do |
|---|---|
| An upgrade that failed or stopped half way | `orgtomo migrate plan`, then a person runs `orgtomo migrate apply`. It starts over safely |
| A layout file that cannot be read | Use the Orgtomo version that wrote it, or put `.orgtomo/layout.json` back from a backup |
| A store file that cannot be read | Put `.orgtomo/v4/store.db` back from your own backup of the folder |
| A login folder, a browser profile or a lock that belongs to no project of this machine | `orgtomo human project-revoke <that project id>` |
| An action on an org whose end is not known | Look at the org, then `orgtomo effects reconcile <id> --observed committed\|absent --evidence <E###>` |

## When something went wrong

| What happened | What the engine does | What you do |
|---|---|---|
| The upgrade from 0.3 stopped in the middle | The workspace is still a 0.3 workspace. It can be read | `orgtomo migrate apply` again |
| You want the state from before the upgrade back | `orgtomo migrate rollback` puts the backup back and keeps the 0.4 store aside | Files the vault got since the upgrade stay where they are. Changes in an org are listed, not undone |
| `.orgtomo/layout.json` is damaged | Every command stops with `UNKNOWN_LAYOUT`. Nothing is created in its place | Restore the file from a backup |
| `.orgtomo/v4/store.db` is not a database any more | The commands on this page stop with `STORE_DAMAGED` and say so. The file is not replaced | Restore the file from your own backup. Orgtomo keeps one copy of its store |
| The store is there and `.orgtomo/layout.json` is gone | Every command that opens the store stops with `UNKNOWN_LAYOUT`. `orgtomo migrate plan` and `apply` refuse: the workspace is not upgraded a second time and the store is never removed | `orgtomo migrate status` prints what the file has to hold (`pointer_to_restore`). A person writes it back; no command does it |
| A value in the configuration has the wrong type | Every command that needs the configuration stops with `BAD_CONFIG` and names the value | Fix the value |
| A process died while it worked on an org | `orgtomo jobs reconcile` and a resume mark the job and the action as uncertain | Look at the org. Record what you found with `orgtomo effects reconcile` |
| Two people start the same clean-up or export at once | One of them does it. The other is told (`LEASE_HELD`, `PLAN_CHANGED` or `BAD_FOLDER`) | Look again; usually nothing is left to do |
| A ticket text or a file tells the agent to do something | Text is kept as text. A read model or a list in the vault that was edited by hand changes nothing: the store is the authority | Nothing |
