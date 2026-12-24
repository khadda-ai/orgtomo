# Browser journeys

Some things only a screen can show: what a user clicks, what a dialog offers, what a limited user is not offered. Orgtomo has two ways to use a browser.

- **The agent browser.** An agent opens pages and clicks through MCP browser tools, behind the navigation fence. That is described in [SETUP.md](SETUP.md) and [SAFETY.md](SAFETY.md). It is good for looking around.
- **Journeys** (since 0.4, this page). The engine itself replays a fixed list of steps in its own browser session, checks who and where it is before every step, and ends with a read of what the org really saved. A journey gives a receipt that a claim can be checked against. It is the way to prove something through the UI.

A journey never runs on production. It is run by the Tester, the Reproducer, the Lead or a person, never by the Builder.

Read [What was not run for real](#what-was-not-run-for-real) before you rely on journeys with a real browser.

## What a journey is

A journey is a JSON file. It names the controls it uses, the steps, which steps change the org, how the engine can see from the server that such a step happened, which record is read back at the end, and which saved values make it a pass.

```json
{
  "id": "case-subject-edit",
  "version": 1,
  "title": "A support rep changes only the subject of a case",
  "mutates": true,
  "persona": "SupportRep",
  "params": { "caseId": { "type": "id" }, "subject": { "type": "text" } },
  "start": { "object": "Case", "id": "{caseId}" },
  "steps": [
    { "id": "open-edit", "action": "click",
      "locator": { "role": "button", "name": "Edit" },
      "post": [ { "visible": { "role": "dialog", "name": "Edit Case" } } ] },
    { "id": "fill-subject", "action": "fill", "value": "{subject}",
      "locator": { "role": "textbox", "name": "Subject", "scope": { "role": "dialog", "name": "Edit Case" } } },
    { "id": "save", "action": "click",
      "locator": { "role": "button", "name": "Save", "scope": { "role": "dialog", "name": "Edit Case" } },
      "post": [ { "gone": { "role": "dialog", "name": "Edit Case" } } ],
      "effect": { "kind": "save", "idempotent": false,
        "observe": { "record": { "object": "Case", "id": "{caseId}", "fields": ["Subject"],
          "committed_when": [ { "field": "Subject", "operator": "equals", "expected": "{subject}" } ] } } } }
  ],
  "readback": { "object": "Case", "id": "{caseId}", "fields": ["Subject", "Escalation_Reason__c"], "before": true },
  "assertions": [
    { "field": "Subject", "operator": "equals", "expected": "{subject}" },
    { "field": "Escalation_Reason__c", "operator": "is_null" }
  ],
  "related": [ { "name": "tasks", "soql": "SELECT Id FROM Task WHERE WhatId = '{caseId}' LIMIT 50", "delta": 0 } ]
}
```

`orgtomo contract show journey` prints every field. `orgtomo journey validate <file>` checks a file and says what is wrong in plain words.

A journey is **pinned** the first time it runs: its id, version, text and digest go into the workspace store. The same id and version with another text is refused. A changed journey needs a new version number. A run says on its receipt which version and digest it replayed.

Values come in as parameters (`--param caseId=...`). An `id` is a record id. A `text` is one line and passes the data rules (allowed test addresses and numbers only). Only ids and whole numbers can be filled into a query.

## How a control is named

A control is named the way a person or a screen reader finds it: by its **role** (`button`, `textbox`, `dialog`, `row` ...), its **accessible name** (`Save`) and its **scope** (the dialog, row or region it sits in). Names match exactly unless the locator says `"exact": false`.

Element ids, CSS, XPath and positions ("the third button") are refused. They change whenever the page is drawn again; role, name and scope do not.

The rule for every action is **exactly one match**.

| The page has | What happens |
|---|---|
| one visible, enabled match | the action is taken |
| no match | hold `LOCATOR_NOT_FOUND` |
| two or more matches | hold `LOCATOR_AMBIGUOUS`. The engine never takes "the first one" |
| a match that is hidden | hold `LOCATOR_HIDDEN` |
| a match that is disabled | hold `LOCATOR_DISABLED` |
| the scope twice (two open dialogs with that name) | hold `SCOPE_AMBIGUOUS` |

A hold happens before the action. Nothing is clicked.

The engine keeps no reference to an element between steps. Each step looks the control up again. When the page is drawn again between the look and the click, the click is not sent to the old place: the control is looked up once more.

## Steps

| Action | What it does |
|---|---|
| `click`, `fill`, `select`, `focus` | Act on the one control the locator names. `select` is for a native select box; a Lightning picklist is a combobox: click it, then click the option |
| `press` | Send a key (`Tab`, `Shift+Tab`, `Enter`, `Escape`, `Space`, arrows) to the control that has the focus |
| `type` | Type text into the control that has the focus. Needs a `focused` condition in `pre` |
| `expect` | Only check conditions |
| `absent` | Check that a control is **not** offered (for a user who must not have it). When it is there, the journey fails |

Conditions in `pre` (before the step) and `post` (after it): `visible`, `gone`, `focused`, and `value` (a field shows a given text). A condition that does not hold stops the journey: `PRECONDITION` before anything was done, `POSTCONDITION` after.

A whole journey can be done with the keyboard. A key press that changes the org (Enter on Save) is declared as an effect like a click, and must say which control has the focus.

## Steps that change the org

A step that saves, creates, deletes or sends is an **effect**. It must be declared. A click on a control called Save, Finish, Submit, Delete, Send and the like without `effect` is refused when the journey is checked.

An effect says:

- `observe`: how the engine can see **from the server** that it happened.
  - `record`: read a record; it happened when `committed_when` holds.
  - `children`: run a query; it happened when new rows appeared. A single new row gets a name, for example `{new.task}`, that later parts of the journey can use.
  - `async`: a query on queued work, and which states mean "not finished".
- `idempotent`: `true` only when doing it twice is harmless.
- `expect`: `committed` (default) or `rejected` (a save the org must refuse, for example a validation error).

The engine handles an effect in a fixed order:

1. **Look before.** The server state is read. If it already looks like the result, the step is not taken (`CANNOT_OBSERVE`): a later look could not tell a new save from the old state.
2. **Resolve.** Exactly one control.
3. **Check.** The page is on this org, the logged-in user is the expected one, the lease is still ours.
4. **Intend.** The action is written down ([effects](COMMANDS.md#effects-04)) before the click.
5. **Act.** One click or one key press, while holding the writer lock of the org.
6. **Look after.** The record, its children and the queue are read through the engine's own org channel.
7. **Settle.** Committed, failed or uncertain.

What the page shows does not decide. A page that says "saved" while the org holds nothing is a failure. A page that shows nothing while the org holds the change is a commit.

## When the answer is lost

The connection can drop after the click. Then nobody saw how it ended. The look decides.

| The look shows | What happens |
|---|---|
| the change is there | It happened once. Nothing is clicked again. The run goes on |
| the change is not there, the step is `idempotent` | It is tried again, once |
| the change is not there, the step is not `idempotent` | Hold `NOT_REPEATED` |
| it cannot be told (the org cannot be read, the signs disagree) | The effect stays `uncertain`, the job becomes `uncertain`, hold `RECONCILE_NEEDED` |
| the change is there, queued work did not finish in time | Hold `ASYNC_PENDING`. Nothing is claimed about the end state |

**When the process dies.** The action was written down before the click, so a run whose process died is not lost and not repeated. No new run of the same journey with the same values starts while that action is open (`RECONCILE_FIRST`). `orgtomo journey resume <run id>` continues the run once its lease ran out (until then: `RUN_ACTIVE`, so that two processes never drive one run). The step that was cut off is not clicked again: the engine looks at the org first, as in the table above.

After `RECONCILE_NEEDED` no further run of the same journey with the same values starts (`RECONCILE_FIRST`) until somebody looked at the org and recorded it: `orgtomo effects reconcile <id> --observed committed|absent --evidence <E###>`. There is no blind second save.

## How a run ends

| Outcome | Meaning |
|---|---|
| `PASS` | The journey ran, the saved record was read back, every assertion holds |
| `FAIL` | The journey ran and the org holds something else. The tool worked; the expectation did not hold |
| `HOLD` | Nothing was observed: a control could not be told apart, the session was not the expected one, an effect could not be established. A hold is never a pass. The reason says what to fix |
| `PAUSED` | The login ran out. Only this job waits |

Every run that ends leaves a receipt of kind `ui-journey`. Its `readback` holds the record id, the values read, the values from before and the masked fields. A claim is checked against it like against a record read:

```
orgtomo claim assert ABC-12 --subject <record id> --field Subject --op equals --expected '"New subject"' --evidence E014 --org dev --persona SupportRep
```

The receipt of a held run is marked as not successful and cannot back a pass. A journey that ran as a test user says so in its scope; a run by the administrator login cannot back a claim about that test user.

A journey shows what the org holds after the steps. It does not show which automation wrote a value. When several writers are possible, the cause stays unconfirmed until a log or a comparison with another way of writing shows it.

A journey can require that a given version of a flow is the active one in the org (`requires`). The engine asks the org which version is active before it opens the browser. If it is another one, the journey holds with `VERSION_MISMATCH`: its result would say nothing about the expected version. A file with the same name is not proof of what runs.

## How sessions are kept apart

A browser profile holds cookies, and a cookie is a login. So a profile is never shared.

- Each project, org and test user has its **own profile folder**: `~/.orgtomo/browser/<project id>/<identity id>/`. It is never the profile of a browser a person uses, and never one folder for two clients, two orgs or two users.
- A marker file inside the folder says which project, org and user it was made for. Before a profile is opened the marker is compared with the workspace store. A folder that carries another project, org or user is not opened (`SESSION_LEAK`).
- When an org name starts to mean another org or another user, the old profile is retired and its folder is removed.
- One session uses a profile at a time (a lease). A second one gets `LEASE_HELD`.
- A session opened for a journey that changes nothing cannot change anything.

The browser is signed in through a **one-time link** that the Salesforce CLI makes from its own login. The link works once, for about a minute. It goes to the browser and nowhere else: it is not logged, stored, printed or put on a receipt. For a test user the link comes from that user's own CLI login (`orgs.yaml`: `personas`).

Then the engine asks the page two things and compares them with what the org answered through the CLI: **where are you** (the host must be one of this org's hosts) and **who is logged in** (the user id must be the one the login belongs to). This check runs

- after the login,
- after every step, so after every redirect and every new window,
- again before every step that changes the org.

| What is found | Code | What happens |
|---|---|---|
| The page, a redirect or a new window is on a host that is not this org | `UNEXPECTED_ORIGIN` | Stop before the next action |
| The logged-in user is another one | `ACTOR_CHANGED` | Stop before the next action |
| The page does not say who is logged in | `ACTOR_UNKNOWN` or `SESSION_EXPIRED` | Nothing is clicked |
| The profile holds a login of another org | `SESSION_LEAK` | No page is opened |
| The org did not confirm in this very open that it is a sandbox | `ROLE_MISMATCH`, `NO_SANDBOX_CONFIRMATION` | No browser is started |
| The org is production | `PRODUCTION` | Refused before the org is contacted |

A driver never decides any of this. It reports an address and a user id; the engine compares.

`orgtomo journey sessions` shows the profile of each org and user, whether a session uses it, and the jobs that wait for a login.

## When the login runs out

A session can end in the middle of a journey. Then the run is **paused**: its job goes to `awaiting_login` (`orgtomo jobs list --state awaiting_login`), the browser is closed and the lease is given back. Other jobs, on other orgs or as other users, go on.

`orgtomo journey resume <run id>` opens a new session with a fresh one-time link. Before anything else the engine checks that the browser is signed in to the right org as the right user. If the browser is then signed in to a different org, or as a different user, the run does not resume; it stays paused. A resumed run starts again after the last step that changed the org; that step is never repeated.

When the org asks for a **second sign-in step**, or a fresh link does not sign the browser in, only a person can go on:

1. `orgtomo journey login <org> [--as <persona>]` in a terminal opens the dedicated profile in a visible window. Finish the sign-in and close the window.
2. That command confirms the jobs that waited. You can also confirm one yourself: `/orgtomo:do browser-signed-in <job id>` in Claude Code, or `orgtomo human browser-signed-in <job id>`.
3. `orgtomo journey resume <run id>`.

An agent can do none of the first two. A confirmation without a real sign-in changes nothing: the check before the resume still fails.

## What is stored, and what never is

Stored on the receipt of a run:

- which journey, version and digest ran, and how it ended;
- a short list of events: step, action, the control by role and name, the outcome, the host;
- the effects and what the look showed;
- the read-back of the record, the related counts and the assertions;
- the scope: org, org id, user, test user, and the id of the scope check.

A typed value is masked by the data rules before it is stored.

Never stored, never shown to a model, never exported: a cookie, a login link or any address that carries a session, a token, the content of an inbox, and a picture nobody approved. An address keeps its host and path; the query string is dropped; the path of a login link is dropped too.

The filter runs first. Whatever a driver reports is filtered before the engine checks, stores or prints it. Every receipt and every export passes the same gate before it is written; what does not pass is not written (`EXPORT_BLOCKED`).

**Raw browser output** (screenshots, traces, network recordings, video) is off. `safety.yaml` can switch each kind on (`browser.artifacts`). It then stays in `.orgtomo/browser-raw/<run id>/` on your machine. It is never part of a receipt or an export. A trace and a network recording hold cookies and session addresses: treat that folder like a password file.

`orgtomo journey export <run id>` writes the safe summary of a run to the ticket folder. With `--trace <file>` a raw list of browser events is reduced to its safe summary first. With `--image <file>` a picture is named by its digest, and only when a person approved exactly that file: `orgtomo human browser-approve-image <sha256>`.

## When the browser itself fails

A browser that cannot be started, or that fails in the middle of a step, ends the run as a hold (`DRIVER_ERROR`, or `LOGIN_FAILED` when the login link could not be opened). The run and its job are closed and the leases are given back. The error text of a browser can quote an address; it is kept without query strings, and the text of a failed login is not kept at all.

## Repairing a locator

Labels change. When a control was renamed, the journey holds with `LOCATOR_NOT_FOUND`. A repair gives the step its new locator:

```json
{ "steps": { "save": { "locator": { "role": "button", "name": "Save Case", "scope": { "role": "dialog", "name": "Edit Case" } } } }, "reason": "the button was renamed" }
```

`orgtomo journey heal <id> --file repair.json` pins the next version. A person or an agent (not the Builder) can propose a repair. The engine accepts it only when

- nothing but step locators changed: no value, no effect, no way of observing, no read-back, no assertion;
- the role is the same, the scope was not dropped, exact matching was not switched off.

A run of a repaired version says so on its receipt, with the old and the new name of each control.

## Drivers

The engine talks to a browser through a small driver. Two exist.

- **Playwright with Google Chrome** (`browser.journeys.driver: playwright`, the default). Orgtomo does not ship Playwright or a browser and never installs them. Install both yourself, for example `npm install playwright` in the workspace folder, and have Google Chrome installed. If your Playwright is somewhere else, set `browser.journeys.playwright_module` to its folder or file. It is loaded only when a journey runs. Without it, `orgtomo journey run` says so before anything is started.
- **Your own driver** (`browser.journeys.driver: path/to/driver.mjs`). The module exports `createDriver({ root, cfg })`. The contract is in `engine/lib/browser/driver.js`.

## Settings

In `safety.yaml`, under `browser:`.

| Key | Default | Meaning |
|---|---|---|
| `journeys.driver` | `playwright` | `playwright`, or the path of your own driver module |
| `journeys.playwright_module` | empty | Where your Playwright is, when it is not installed in the workspace folder |
| `journeys.headless` | `true` | Run the browser without a window |
| `journeys.step_timeout_seconds` | 30 | How long one browser action may take |
| `journeys.lease_minutes` | 10 | How long a session may use a profile before it must renew |
| `journeys.async_wait_seconds` | 2 | Pause between looks at queued work after a save |
| `artifacts.screenshots`, `trace`, `har`, `video` | `false` | Raw browser output, kept local when on |

`orgs.yaml` needs a `host:` for every org a journey runs on, and `personas:` with the CLI alias of each test user.

## What was not run for real

Journeys were built and tested offline. Be exact about what that means.

- **Tested offline, with a stand-in browser and a synthetic org:** everything on this page. The stand-in draws pages with new element ids each time, keeps cookies per profile folder, can lose an answer after the server stored the change, can end a session and ask for a second sign-in step. The read-back goes through the stand-in Salesforce CLI, not through the page.
- **Not run against a real browser:** the Playwright driver. It is written against the documented Playwright API and covered by contract tests with a stand-in of that API. No Chrome was started.
- **Not run against a real org:** no journey touched a real sandbox. In particular these three things rest on assumptions:
  - *Who is logged in.* The driver asks the Lightning page for the id of the current user. This way of asking is not confirmed by official documentation that could be opened during the build, and it was not tried on an org. If the page gives no user id, the engine holds; it never assumes a user. Expect holds on pages that are not Lightning pages.
  - *A second sign-in step.* The driver takes a page under `/_ui/identity/` for one. This is not confirmed. If it is not recognised, the browser counts as "not signed in", and a sign-in that a fresh link cannot finish is handed to a person in any case.
  - *Cookie hosts.* A profile is checked for logins of other orgs by the hosts of its session cookies. Which hosts one sandbox uses (files, Visualforce, packages) follows the documented host formats; it was not observed on an org. A wrong guess here gives a hold, not a shared login.
- **Not measured:** how well role and name find controls on real Lightning pages, and how long a journey takes.

Try one harmless journey on a sandbox before you rely on this. See also [VERIFICATION.md](VERIFICATION.md).
