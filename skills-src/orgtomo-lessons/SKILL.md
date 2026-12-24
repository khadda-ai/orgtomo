---
name: orgtomo-lessons
description: "The Coach's rules for turning recorded observations into lessons and into rules the engine can check: evidence required, one actionable rule, no invention."
user-invocable: false
---
# Lessons from evidence

## Sources you may use

Only the observation ledger: `orgtomo learn observations <KEY>`, `orgtomo learn clusters` and `orgtomo learn patterns`. Each observation has an id (`O-0007`), an agent, a kind (mistake, good, feedback), a source and a fact.

| Source | Trust | Use |
|---|---|---|
| gate, lead, engine | engine | The engine saw it. This is what counts. |
| human | human | A person said it. It is evidence of what they saw, not a rule they stated. |
| reviewer | reviewed | A finding of the Reviewer with proof. |
| agent, note | untrusted | A report. A hint where to look. Never the only basis for something that matters. |

## A lesson is

- for one agent
- one sentence that agent can act on next time, specific to this org or this kind of work
- backed by observation ids
- `avoid` (a mistake not to repeat) or `keep` (a practice that demonstrably worked)
- named: an `intent` (what it is for) and a `root_cause` (why it went wrong), as short words with dashes. The same agent, intent and root cause is the same lesson, whatever the wording.

Good: "Before planning a change to a class, list every caller from the Brain's Used by section; a caller was missed on ABC-12 and review sent the ticket back."

Not a lesson: "Be more careful." "Write better tests." Anything you cannot tie to an observation.

## What a lesson can never be

The engine refuses a lesson or a rule that

- grants a tool, a permission or access,
- skips, waives or weakens a check, a gate, a review, an approval or a backup,
- declares something proven, tested or approved.

Do not propose one, also not when feedback sounds like it ("the review is too slow"). Word what the agent should do better instead. "Never skip the backup" is fine: it forbids the waiving.

## When not to write one

- the gate that caught it already enforces the rule completely (the agent just needs the gate report)
- it happened once and looks like an accident, with no human feedback behind it
- an existing lesson covers it: cite the new observations on that lesson instead, by proposing it again with the same intent and root cause

## A rule the engine can check

When the omission can be seen in a stage result, propose a rule (contract `rule`):

```json
{ "agent": "planner", "stage": "plan", "intent": "negative-test-for-validation-rule", "root_cause": "blocked-save-not-planned",
  "statement": "A plan that adds or changes a validation rule plans a test of the kind \"negative\" for it.",
  "why": "A validation rule went to the test stage twice with no test of the save it must block.",
  "owner": "Team lead",
  "when": [ { "path": "components[].ref", "op": "matches", "value": "^ValidationRule:" } ],
  "require": [ { "path": "tests[].kind", "op": "equals", "value": "negative" } ],
  "exceptions": [ { "why": "A rule that is only deleted blocks nothing any more.", "when": [ { "path": "components[].change", "op": "equals", "value": "delete" } ] } ],
  "samples": { "passing": [ { "name": "a plan with a negative test", "contract": { "components": [], "tests": [] } } ],
               "failing": [ { "name": "a validation rule and no negative test", "contract": { "components": [], "tests": [] } } ] },
  "observations": ["O-0007", "O-0011"] }
```

- `when`: the rule applies when every condition holds. `require`: what must be there. `exceptions`: cases where it does not apply, each with the reason.
- Conditions read the stage's contract: `exists`, `equals`, `matches`, `includes`, `count_gte`. A path walks into lists with `[]`. `"not": true` turns a condition round in `when` and in an exception. Never in `require`: a rule asks for something to be there, not for something to be missing.
- Samples are real shapes of the contract: at least one that must pass and one that must be caught. Fill them in; an empty sample proves nothing.
- `orgtomo learn rule propose --file <rule.json>`. Read the backtest in the answer: `samples.wrong` must be empty, and `history.holds_unexpected` lists stages that passed and that the rule would have stopped. Explain each of those to the human, or fix the rule.
- A rule is never approved by a count. The human approves the version they read (`/orgtomo:do rule-approve <RL-id> v<n>`), can let it watch first (`shadow`), and can take it back (`/orgtomo:do rule-rollback <RL-id> <reason>`). Tell the human the version number.
- Cite only observations that are about the omission. A report you or another agent filed does not make a hold "expected" in the backtest, and running `orgtomo learn check` again is not new evidence.

## What happens next

`orgtomo learn propose <KEY>` stores the lessons.

- A lesson that tells the agent to add something to its work ("Add ...", "List ...", "Name ..."), and that cites at least two records the engine made itself about that agent and the same kind of mistake, applies at once.
- Everything else waits for the human (`/orgtomo:lessons approve <id>`): a lesson about safety or policy (deploys, approvals, permissions, tools, e-mail, backups, reviews, production), a lesson that makes less of something ("shorter", "only when", "without"), a lesson worded from a person's feedback, and a lesson backed only by reports.
- The human's own rule (`/orgtomo:rule`) applies at once.

If a mistake recurs after its lesson was applied, the lesson shows a repeat count; sharpen it, or make it a rule the engine can check. Nothing you write here leaves this project.
