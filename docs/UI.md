# The control panel

`orgtomo ui` starts a small web page on this computer. It is the place where a person reads what the team did and decides. Agents cannot start it and never see its access token.

```
orgtomo ui            # prints an address like http://127.0.0.1:4310/#t=<token>
```

Only this computer can reach the page. Keep the terminal open; press Ctrl+C to stop.

## What is on it

| Screen | What it is for |
|---|---|
| **Today** | One project: what waits for you, what is blocked, what goes on, how fresh the facts are, what the work cost so far, and the next safe thing to do. Below it: one line per project of this computer. |
| **Explorer** | Pick a field or any component. See who reads it, who writes it, who may see or edit it, where each of these is known from (file and line, or the org itself) and what was seen running. Switch between orgs and compare them. |
| **Delivery console** | One ticket: why it waits, the one action that is right now, and the evidence: acceptance criteria with the engine's own checks, the test matrix, the reproduction before and after, the changed lines, the tests, the deploy pack, the decisions of people, the receipts. |
| **Set up** | Open the demo, or answer the questions of a new project step by step. |
| **Ask** | One read-only question about the selected project, answered by the same service as `orgtomo ask`: the state of the answer, every fact with the file, the line and the snapshot it was seen in, what is not known, and "more" when the answer was cut. A question changes nothing in an org and nothing in a ticket. |

The sections that came with 0.3 (Tickets, Org map, Org Brain, Agents, Safety and the others) are still there. They show the project the panel was started in, and they are written in English. The panel says so when you choose another language or another project.

## Today

Today never guesses.

- A cost that nobody recorded is shown as **not recorded**. It is never shown as 0.
- An org that was never read is **unknown**. It is never shown as fresh.
- A job that waits for a sign-in is listed next to the work that goes on. It does not hide it.
- A project that cannot be read says why. It is not shown as "nothing to do".
- When the page cannot load a screen again, it shows the earlier answer with a red notice and the time it was loaded. A failed load never looks like a good one.

The "next safe action" is a pointer. It never runs anything by itself.

## Several projects

One panel can show every project of this computer (`orgtomo project list`). They never meet:

- A project is named by its id (`prj_...`). A label or a ticket key never selects a project.
- The list of projects holds numbers and states only. No ticket key, no title and no text of a project is in it.
- Everything else is asked for one project at a time. The same ticket key in two projects opens the ticket of the selected project only.
- The page keeps what it loaded for the selected project only. When you select another project it starts from nothing. What the page stores in the browser is stored under the project id (`orgtomo:<project id>:<name>`), in the storage of the tab, and is gone when the tab closes.

## What a person can do from the panel

Approve or reject a stage, confirm a deploy, answer a question, unblock or resume a ticket, put a ticket on hold, give feedback, choose the language, save the set-up answers, read the orgs for the first time, make the demo.

The server takes such an action only when all of this holds:

1. the request carries the access token of the panel,
2. it comes from the panel's own page (its origin), as JSON,
3. for a ticket: it says which state of the ticket the screen showed (the revision of the ticket, and for an approval the digest of the output that waits; for a deploy the digest of the pack).

The engine records the source `ui` for it. A request cannot name another source.

A tab that shows an older state cannot decide. If the plan was written again after you opened the ticket, "Approve" in the old tab is refused, nothing is recorded, and the page loads the ticket again and tells you.

A person who is not on the list of approvers (pipeline.yaml: `approvers`) sees the decision and the evidence, and no button for it.

## Text from tickets, notes and orgs

A title, a criterion, a reason, a note or a message is shown as text. It never becomes markup, a link or a button. A link on a workbench screen is a place inside the panel, made from an id. The page loads no script from anywhere else and has no inline script.

The copy of a console that you write into the vault (`vault/tickets/<KEY>/console.md` and `console.json`) is redacted like every other file the engine writes: an address or a phone number that the safety rules do not allow is masked.

## Languages

English, Hindi and Hinglish. Choose the language at the side of the page. It is kept per project (features.yaml: `language.default`).

- Ids, API names, numbers and code are never translated.
- Text that the engine or a person wrote (a reason, a note, a title) is shown as it was written.
- A text that has no wording in the chosen language yet is shown in English with the mark `[EN]`, and the screen says how many such texts it has.

The Hindi and Hinglish texts were written by the engineers and were not reviewed by a native speaker.

## The demo

```
orgtomo demo <new folder>
```

This makes a project of its own with two simulated orgs. It needs no Salesforce org, no login and no network. A small program that ships with Orgtomo (`engine/demo/sim-sf.mjs`) answers in place of the Salesforce CLI. Everything else is real: the engine runs four tickets through its stages and gates against that simulation, so the demo shows what the engine really recorded.

| Ticket | State | What it shows |
|---|---|---|
| DEMO-1 | done | A bug that went the whole way: reproduced (the check failed), fixed, tested (the same check passes), deployed, compared, retested, closed |
| DEMO-2 | held | A flow change that arrived in the test org and was not activated. The release waits for the person who deployed. No repair is used. |
| DEMO-3 | waits for an approval | A plan that a person has to approve |
| DEMO-4 | blocked | The login of the build org ran out; the engine blocked the ticket after two failed calls |

Then run `orgtomo ui` in the demo folder, or choose the demo project at the side of a panel that is already open.

A demo cannot be mistaken for real work:

- Its layout file carries a demo mark. Every screen shows a DEMO banner, and the copy of a console for the vault says DEMO at the top.
- Its tickets start with `DEMO-`, its orgs with `demo-`, its company name with `DEMO`, and its hosts end in `.invalid`, a name that can never exist.
- A simulated org id is not a Salesforce id (it has hyphens and is longer than 18 characters). Every receipt of the engine carries the org id it was observed in.
- The people who "approve" and "deploy" while the demo is made are named as simulated people, and their notes say so.
- The simulation answers only for a folder that carries the demo mark, and it has no login and no browser.
- The panel and the `demo` command never let a project that is not a demo use the simulation, and the simulation itself answers nothing for a folder without the demo mark.
- A demo that ever answered with anything but a simulated org id is shown as broken and takes no action.
- The set-up wizard cannot put real orgs into a demo.

`orgtomo demo status [folder]` says whether a folder is a demo and whether it is usable.

Limit of this version: the panel and the `demo` command use the simulation by themselves. Another `orgtomo` command typed in the demo folder does not. It starts the Salesforce CLI of your computer, and gives it the login folder of that demo org, which the demo left empty. So work on the demo through the panel. What the real Salesforce CLI does with such an empty folder was not tried; see [VERIFICATION.md](VERIFICATION.md).

## Set up

The wizard asks for: the project, its orgs and their roles, the pipeline, the API version, the coding tool, the conventions of the team, the language, the budget for one ticket, and which orgs to read first.

- It never asks for a password or a token, and it never starts a login. You log in yourself with the Salesforce CLI and give Orgtomo the alias.
- "Check the answers" says exactly what to fix. With a problem nothing is saved and no org is contacted.
- An identity that is not clear is a problem: one alias for two orgs, an alias that is the name of another org, one address for two orgs, two build orgs.
- "Show what will be read and written" lists the files on this computer, what is read from each chosen org, and what is never read.
- The first reading stops at an org that does not answer as the org it was said to be. The orgs after it are not contacted.
- After a reading the page lists, per org: what is **visible** (listed and read, with numbers), what was **skipped** on purpose, what the org **restricted**, and what **could not be read**.

## For people who work on the panel

- The server (`engine/lib/ui-server.js`) only routes. The answers are made in `engine/lib/ui/*.js`: `projects.js`, `today.js`, `explorer.js`, `delivery.js`, `words.js`, `ask.js`; the wizard is `engine/lib/onboarding.js`.
- Routes of the workbench: `GET /api/projects`, `GET /api/p/<project id>/today | tickets | delivery/<KEY> | explorer | explorer/find | explorer/diff | explorer/orgs | words | onboarding | demo`, `POST /api/p/<project id>/onboarding/check | onboarding/preview`, `POST /api/p/<project id>/human`, `GET /api/ask`.
- A workbench screen is plain data. `engine/ui/today.js`, `console.js`, `explorer.js`, `welcome.js` and `ask.js` return a tree of `{ tag, attrs, kids }` (`engine/ui/vnode.js`) and do not touch the page. `engine/ui/workbench.js` is the one file that turns a tree into elements; it makes text nodes only, and it does not show a tree that asks for anything else (`safeProblems`). A control carries an action object from a fixed list, never a piece of code.
- `a11yProblems` in `vnode.js` checks a tree for controls without a name, things that react to a click and cannot be reached with the keyboard, tables without column names and pictures without a text alternative. The tests run it on every screen in every language.
- Cost: `orgtomo ui` starts the panel with the reader `recordedCost` (`engine/lib/ui/cost.js`). It reads the usage records of the engine: counted calls of the Salesforce CLI, measured browser time and the token numbers a host reported. A value nobody measured has no number and is shown as "not recorded". Another reader can be passed as `createHandler(root, token, port, { usage })`; it returns `{ recorded: true, since, metrics: [{ id, value, unit }], budget }`.
- Ask: `askHandler(root, url)` in `engine/lib/ui/ask.js` answers `GET /api/ask`. It hands the question to `ask()` in `engine/lib/answers.js` and passes the answer on. A question the service refuses (an org the project does not have, a pointer that is too old) comes back as 422 with the reason; no question is 400.
- Words: every text of the workbench is a key in `engine/lib/i18n/en.js`, `hi.js` and `hinglish.js` (keys that start with `wb.`). Add a key to all three.

What was and was not checked is in [VERIFICATION.md](VERIFICATION.md).
