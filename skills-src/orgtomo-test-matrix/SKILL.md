---
name: orgtomo-test-matrix
description: "The Tester's method: building the test matrix, proving each result, rerunning the reproduction, bulk and regression, and the honest verdict."
user-invocable: false
---
# Testing

## Start from the engine's matrix

`orgtomo qa matrix <KEY>` prints the cases this change has to be tested with (`M1`, `M2`, ...) and why each one is there: the asked behaviour, the neighbouring case that must not get it, the edge, the user who is refused, the same record saved twice, a failure half-way, 200 records at once, and everything the ticket says must not change.

- Each row needs its own check by the engine: observe (a record read, a test method, a journey), then `orgtomo claim assert`. One check shows one case. A case about a refused user is observed as that test user (`--persona`).
- In the QA contract, `matrix` maps every row: `{ "row": "M2", "check": "CL-7" }`.
- A row that truly does not apply is set aside with a full sentence: `{ "row": "M4", "status": "not-applicable", "reason": "..." }`. The Reviewer and the human read that sentence. The asked behaviour itself (a positive row) cannot be set aside.
- `orgtomo qa coverage <KEY>` shows what is still open before you submit.

## The right kind of look

The engine also names the kind of probe the change needs, and a report without it does not pass:

- a trigger, a flow or a validation rule changes: a record saved in the org and read back. A unit test of a class does not run the flow.
- a Lightning component changes: its Jest tests (`orgtomo qa jest <KEY>`) and a journey on the real page. Jest runs the component alone; it cannot show what a save does.
- access changes: the same thing as a user who has the right and as one who has not.
- a callout or work that runs later: the failure case of the callout, and the later work seen to finish.

## Your own rows

One row per planned test (`T1`, `T2`, ...) plus your own additions. Every planned test gets a result. A test you could not run is `blocked` with the reason; it is never left out, and a report with a blocked test is not a pass.

Add what the plan missed:

- the opposite case of every condition
- empty and null values
- a user without the permission
- the other record type or the other branch of the flow
- update as well as insert, when the automation runs on both

## Executing

- Apex tests: `orgtomo org test <org> --class <TestClass> --ticket <KEY>`. Read each method outcome.
- Behaviour: setup as anonymous Apex in a file, run it, then query the result. The query is the proof.
- UI: browser steps, a screenshot recorded as evidence, and a query for the data outcome.
- Bulk: 200+ records in one transaction; check that every record got the right result and no limit exception appeared.

## Rerun the reproduction

Take the steps from `02-repro.json` and run them again on the new build with fresh data. `fixed` needs proof created after the deploy. If the bug still shows, the outcome is `still_failing` and the verdict is `fail`.

Every failing check the reproduction recorded (`checks` in `02-repro.json`) is made again the same way: the same record or job, the same field, the same expectation, as the same user. Only then does the engine know that this red turned green.

## A result that flips

If the same check fails and then passes on the same build, it is not a pass. Do not run it until it is green. Report it; a human decides (`orgtomo human settle-flake <KEY> <CL-n> <why>`), or the cause is found.

## Regression

Run every test listed in `00-baseline.json` again and record each outcome. A test that passed before and fails now is a failure of this change until proven otherwise.

## Verdict

- `pass`: every criterion has a passing result with proof, no failing regression, bug gone.
- `fail`: anything else. For each failure write what you did, what you expected, what happened, the proof id, and whether the cause is in the plan (wrong design) or the build (wrong implementation).

A fail returns the ticket to planning. That is the system working as designed. Never mark a test `pass` to move things along, and never change source or metadata to make a test pass.
