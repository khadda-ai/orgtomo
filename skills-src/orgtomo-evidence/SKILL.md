---
name: orgtomo-evidence
description: "How to produce and cite evidence in Orgtomo: the proof levels, the command for each, and how claims reference them."
user-invocable: false
---
# Evidence

Evidence is created only by the engine when it runs something for you. Each item gets an id (`E001`, `E002`, ...). In your contract, every claim and every proof field lists those ids.

## Proof levels, strongest first

| Level | What it proves | Command |
|---|---|---|
| Live org | what the org contains or does right now | `orgtomo org query <org> "SELECT ... LIMIT n" --ticket <KEY>` (add `--tooling` for Tooling API objects) |
| Execution | behaviour | `orgtomo org apex-run <org> --file <f> --ticket <KEY>`, `orgtomo org test <org> --class <C> --ticket <KEY>` |
| Deploy | the metadata compiles and is in the build org | `orgtomo org deploy <KEY> <paths> [--check]` |
| Metadata | exact content of a component | `orgtomo org retrieve <org> "<Type:Name>" --ticket <KEY>` |
| Org Brain | structure and dependencies, if fresh | `orgtomo evidence brain <KEY> <Type:Name>` (refused when the note is stale) |
| Official docs | platform behaviour | `orgtomo evidence doc <KEY> --url <official url> --quote "<sentence>"` |
| Capture | what a screen showed | `orgtomo evidence file <KEY> --path <screenshot> --kind browser --note "<what it shows>"` |

`orgtomo evidence list <KEY>` shows the ledger. `orgtomo evidence show <KEY> E007` shows one item.

## Writing claims

```json
{ "id": "C1", "text": "CaseTrigger runs before insert and before update on Case.", "proof": ["E004"] }
```

- One fact per claim. If it needs "and", make two claims.
- The proof must actually show the claim. A query that returned zero rows proves absence only for exactly that filter. A claim that cites an empty result must also cite a query on the same org that returned rows (a control); the evidence gate checks this.
- You may label a claim: `"basis": "measured"` (you ran it; your own proof), `"carried"` (taken from the ticket or an earlier stage; add `"source"`), or `"inferred"` (reasoned from metadata; add `"confirm_by"`). Never present a carried or inferred claim as measured.
- An official-documentation quote the engine cannot find on the page is recorded as unconfirmed. It still counts as a citation, and the human is shown the link at the next approval. Quote the exact sentence so that they can find it.
- Browser captures support a claim; they do not replace a query when the fact is data.
- Failed evidence (a failed deploy, a failing test) may be cited only for a claim that says it failed.
- Query results are masked. Masked values (`j***@c***.com`) are expected; do not try to unmask them.

## Claims: the engine checks, you do not declare (0.4)

A sentence in your report is not a result. For an acceptance criterion the engine wants a claim it checked itself:

1. Observe: `orgtomo org read ...`, a test run, or a browser journey that ends with a read-back. This gives an evidence id.
2. Assert: `orgtomo claim assert <KEY> --ac <id> --subject ... --field ... --op ... --expected ... --evidence <E###>`.
3. The engine opens the evidence, reads the actual value and compares.

Three things the engine will not take on trust: a comparison without `--expected`; "unchanged" on one reading (read the record before and after, the second time with `--before <E###>`); a count that does not say what was counted (`--subject query:<Object>`, `--where` for the filter, and for zero rows a control query with `--control <E###>`). A check counts only while the saved result of its evidence is still as it was recorded.

| Answer | Meaning | What you do |
|---|---|---|
| `PASS` | The evidence fits the claim and the value is as expected | Name the claim id under `checks` |
| `FAIL` | The evidence fits, the value is another one | Report the failure with the actual value. Never search for evidence that agrees |
| `HOLD` | The evidence cannot stand behind this claim | Read the reason. Observe again, correctly |

Reasons for `HOLD` you will meet: the evidence is about another record, another org or another user; it is older than the current build or the human deploy; it was produced by the Builder; it is a file or a screenshot and not a read of saved state; its saved result is missing or was changed; the tool run itself failed.

A claim is withdrawn by the engine when something it rests on changes (a flow gets another active version, a new build replaces the old one). A withdrawn claim stays in the list with its old answer and backs nothing. Observe and assert again.
