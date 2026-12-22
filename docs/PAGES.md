# Pages for the human

Agents write contracts (JSON). People read pages. The engine builds every page from the contract, the ticket state and the evidence ledger. No agent writes a page, and no model draws a picture.

## The one rule

**A page shows only what the contract says.**

- Every value comes from a contract field, the ticket state or the evidence ledger.
- A sentence the engine writes itself only counts or repeats those values ("2 components changed").
- When an agent wrote no plain-language text, the page says so and uses the contract's own fields.
- An evidence id that is cited but is not in the ledger is shown as "not in the ledger". It is never hidden.
- The org map is the only other source. It is used for the blast radius, and the page says which org it came from.

## Which pages exist

All pages of a ticket are in `vault/tickets/<KEY>/`.

| File | Built from | What it shows |
|---|---|---|
| `story.html` | ticket state, all contracts, approval log, ledger | The whole journey on one page: stage timeline, one card per stage, your decisions, every claim with its evidence, totals |
| `00-ticket.html` | `00-ticket.json` | The ticket as imported from the tracker |
| `01-understanding.html` | `01-understanding.json` | Plain words, today and wanted, examples, criteria, questions, what was checked against the system |
| `02-repro.html` | `02-repro.json` | "Reproduced" or "not reproduced", the steps as a timeline with expected next to actual, the cause, the test data |
| `03-plan.html` | `03-plan.json` (+ root cause from `02-repro.json`) | Root cause, the chosen fix, options not chosen, components, order of work, blast radius, test plan, risks, rollback |
| `04-build.html` | `04-build.json` (+ `00-baseline.json`, deploys in the ledger) | What changed per component, deploy attempts, backups, deviations from the plan, blast radius |
| `05-qa.html` | `05-qa.json` (+ test kinds from the plan, test runs in the ledger) | Verdict, failed tests first, a matrix of test kind by result, numbers as bars, the reproduction run again |
| `05-qa-<org>.html` | `05-qa-<org>.json` | The retest in a target org after your deploy |
| `06-review.html` | `06-review.json` (+ rubric texts) | Verdict, the rubric as a checklist, findings by severity |
| `08-comms.html` | `08-comms.json` | The draft messages. Nothing is posted |

Every stage page has the same frame:

1. Header: ticket key, stage, verdict, and how the stage stands (for example "checks passed, waiting for your approval").
2. **In plain words**, and what happens next.
3. **One example** as a before and after card.
4. The content of the stage, with pictures.
5. **Proof**: every claim next to the evidence ids that back it, with what the ledger says about each id (kind, org, who, when, ok or failed).

## The explain block

The contracts `repro`, `plan`, `build`, `qa` and `review` have an optional block for the human. The understanding contract already has its own fields (`one_line`, `summary_plain`, `today`, `wanted`, `examples`).

```json
"explain": {
  "one_line": "The bug is real: a Medium case gets the reason Auto.",
  "plain": "What was done and what was found, for a reader who is not a developer.",
  "example": { "title": "One Medium priority test case", "before": "New case, Priority = Medium", "after": "Saved case shows reason Auto" },
  "next": "What happens now, or what to look at first."
}
```

`one_line` and `plain` are needed when the block is there. `example` and `next` are optional. The example must come from real evidence of the ticket. The evidence gate checks the text for guessing words like every other text in a contract.

## When pages are built

- Each time the ticket state is saved, the runner calls `refreshPages`. A stage that just passed its gates gets its page. A page whose stage now stands differently (approved, rejected, sent back) is built again. `story.html` is written every time.
- `orgtomo story <KEY>` builds every page again and prints the paths. A stage that has not passed its gates gets a page marked **Draft**.
- In the control panel: "Build the pages again" on the ticket.

Agents cannot write these files. The write guard refuses `story.html` and every `0N-*.html` in a ticket folder.

## How a page is made

Code is in `engine/lib/pages.js` and `engine/lib/pages/`.

| File | Job |
|---|---|
| `pages.js` | Reads contracts, state and ledger (redacted on the way in), decides which pages to build, writes the files |
| `pages/stages.js` | One function per contract that returns the sections of the page; the proof table; the short summary used by the story |
| `pages/story.js` | Timeline states, the "what happens now" sentence, the story page |
| `pages/svg.js` | Pictures as small pure functions: `timelineSvg`, `stepsSvg`, `beforeAfterSvg`, `barSvg`, `matrixSvg`, `checklistSvg`, `flowSvg`, `chainSvg` |
| `pages/html.js` | Escaping, tables, the style sheet, the page frame |

Rules the code keeps:

- Plain HTML, inline CSS, inline SVG. **No script**, no outside font, no outside file. A page opens from disk anywhere.
- Every value is escaped. Addresses and phone numbers are redacted before anything is drawn.
- Text in a picture is wrapped by an estimate of its width. A long text makes a taller picture; it is never cut off.
- Colours are CSS variables, so light and dark both work. Tables and pictures scroll inside their own box on a narrow screen.
- A picture from the org map is used only when it is plain drawing (`plainSvg`): no script, no embedded page, no event handler.

## Blast radius

The plan page and the build page ask the org map what a change to each component can reach: `impact(root, org, ref, { depth: 2 })` and `impactSvg(...)` from `engine/lib/graph/`. The org is the one the ticket works from (`packOrg`).

- Map built: the counts, the picture, the components one step away with how sure each link is, and what the map could not follow.
- Component not in the map (for example a new one): the page says so.
- Map not built: one sentence, "The org map is not built yet, so the blast radius is not shown."

## The control panel

`orgtomo ui` shows the same data.

- **Tickets**: what waits for you first, then every ticket with its stage and status.
- **One ticket**: the stage timeline, one "your turn" card with the single action that waits (approve, answer, confirm a deploy), then the story cards. "Read the page" opens the page the engine built in a closed frame where no script can run.
- `GET /api/ticket/<KEY>` carries the story as data (`story`). `GET /api/page/<KEY>/<name>` returns one built page as text.

## The Org map view

The view asks the org graph through token-protected routes. Each route returns what the query function returns; where a picture exists it comes along as text in `svg`.

| Route | Answers |
|---|---|
| `GET /api/graph/summary?org=` | Size, how sure the links are, coverage, health. `built: false` with the build command when there is no map |
| `GET /api/graph/find?org=&q=` | Components by name, label or object |
| `GET /api/graph/card?org=&ref=` | One component: link counts by kind, and what the map could not read there |
| `GET /api/graph/links?org=&ref=&dir=&kind=&limit=&offset=` | Its links with confidence and proof (file and line) |
| `GET /api/graph/neighborhood?org=&ref=` | The nearest links, and the picture |
| `GET /api/graph/runs-on?org=&object=&event=` | What runs when a record is created, changed or deleted, step by step, and the picture |
| `GET /api/graph/impact?org=&ref=&depth=` | What a change can reach, level by level, and the picture |

In the view you search, open a component, and move by choosing a box in the picture or a name in a list. The coverage table shows where the map is blind: kinds that are not in your source, and kinds whose links are not read. A component with no link is not proven unused.

The panel never turns text from the engine into HTML. A picture is read as XML and built again element by element: only drawing elements are kept, handlers and links are dropped, and names inside stay text.

When there is no map yet, the view says so and shows the command: `orgtomo brain build <org>`.

## Tests

`tests/pages.test.mjs` builds every page from a real ticket run and from hostile, minimal contracts. It checks that every tag is closed, that there is no script, that every claim and evidence id is on the page, that markup in the data is shown as text, and that pages build without optional fields and without the org map. `tests/ui.test.mjs` covers the story data, the page route and the org map routes.
