# Answers without a ticket

Sometimes you do not want a change. You want to know something: who writes this field, who can see it, what runs when a case is saved. `orgtomo ask` answers such a question from what Orgtomo already holds about the org. It opens no ticket and changes nothing.

```
orgtomo ask "What writes Case.Escalation_Reason__c?" --org uat
orgtomo ask "Who can change Case.Escalation_Reason__c?" --org uat
orgtomo ask "What runs when a case is saved?" --org uat
```

Name a field as `Object.Field`. An object can be named the way you say it: "a case", "Case", "a Case record", and "shipment" for `Shipment__c`. A question about a save names the event: "is created", "is updated", "is deleted". "Is saved" does not say whether the record is new, so the answer is for an update and says so.

The same service answers on every surface: the command line, the MCP tool `orgtomo_ask`, the panel, and a page in the vault (`--save`). They all give the same facts and the same status.

## What an answer holds

| Part | Meaning |
|---|---|
| `status` | One of the six words below |
| `subject` | The component the question is about, and how it was picked |
| `scope` | The project, the org, the snapshot of the org and when and by whom it was read (the user name is masked) |
| `facts` | Each with a kind, a state and its sources: the file and line, or the read of the org |
| `candidates` | When the question fits more than one component: the list, best match first |
| `gaps` | What the answer cannot show |
| `coverage`, `next` | How many facts there are, how many are here, and a cursor for the rest |
| `cost` | The measured size of the answer, and whether it came from the store |

### Status

| Status | Meaning |
|---|---|
| `ANSWERED` | Every fact has a source, the org view is current, nothing was cut |
| `PARTIAL` | Facts with sources, and something limits them: the answer was cut, the map holds more links than the answer read, the org view is out of date, or the org was never read (local files only) |
| `UNKNOWN` | The map cannot show it. "Nothing found" is never reported as "none" |
| `CONFLICT` | Your local files and the org, as it was read, say different things. Both statements are given |
| `NEEDS_SCOPE` | The question does not say which org or which component. Candidates are listed |
| `REFUSED` | The question asks for a change. This service only reads |

### Kinds of fact

| Kind | Meaning |
|---|---|
| `configuration` | What the metadata says: a writer, a reader, a grant, a flow in its place in the save order |
| `observed-run` | What the engine saw happen |
| `suggestion` | A place to look: a name that stands in a text, a link nobody saw in a file |
| `platform-rule` | A rule of Salesforce. Only from the list of references that were verified, and only for the API version of your project |

A fact about a use also says `runs`: `false` for a draft or a version that is not active.

A question about a save ("what runs when ...") lists what is active, step by step. A draft, an obsolete or invalid flow, an inactive rule and an inactive trigger come after that, each as a fact with `runs: false` and the reason. A component whose status no file states is in no fact: the answer names it in `gaps`, says that it is not known whether it runs, and is `PARTIAL`.

A fact also has a state: `verified` (the local files and the org agree), `local-only`, `org-only`, `not-running` (a draft or a version that is not active), `stale` (something was reported changed after the org was read), `unverified` (no place stands behind it; see below).

**No place, no fact.** Every fact names where it was seen: a file, or the read of the org. This rule is checked for every fact before the status is set. A statement with no place behind it is kept only as a `suggestion` and says so. `org-only` is said only with a read of the org as the source.

What a component *is* (its label, its type) follows the same rule. It is stated from the component's own file, from the org as it was read, or from both. A name that other components use, and whose own file was never retrieved (a standard field such as `Id`, an object that is not in your source), has no such fact. The answer then lists who names it, says in `gaps` that its definition was not read, and is `PARTIAL` at most. With nobody naming it either, the answer is `UNKNOWN`.

### Long lists

A field can have hundreds of grants, and an object thousands of users. The answer reads every link the map holds for its subject and gives them to you in pages (`coverage`, and `next` with a cursor). It does not stop at the first few hundred and stay silent.

There is one ceiling: 5,000 links for one component. When the map holds more, the answer says so in `gaps`, with both numbers and the command that reads the rest, and its status is `PARTIAL` on every page (`UNKNOWN` when the part it read holds nothing that answers the question). `complete` is then `false`.

## What it will not do

- **Change anything.** "Update ...", "delete ...", "deploy ..." are refused. Changes go through a ticket.
- **Say that work is ready.** Whether something may be deployed is decided by the gates of its ticket.
- **Answer for several projects.** An answer is about one project and one org.
- **Say "nothing uses this".** It lists the uses it found and the places the map cannot see: text built at run time, integrations, reports outside the read folders, record sharing.
- **State a platform rule from memory.** A rule that is not in the verified list is answered with `UNKNOWN`. The list is in `engine/lib/answers.js` and its sources are in [VERIFICATION.md](VERIFICATION.md).
- **Give you someone else's page.** A cursor works for the user it was given to, in the project it came from, for 15 minutes, and only while the map and the snapshot it rested on are unchanged and no new change was reported for the org.
- **Hand out an old answer as current.** The same question gets the stored answer only while nothing it rested on moved: the snapshot, the local map, the settings, and the changes reported for the org. After a reported change the answer is worked out again, and it says that the subject may be out of date.

## Local files and the org

When the org was read (`orgtomo snapshot refresh <org>`), every fact says where it holds: in your local files, in the org as it was read at a named time, or in both. A flow that is only a draft in your files is a local statement and is never said of the org. Without a snapshot, the answer is about your local files, says so, and is at most `PARTIAL`.

## Cost

The size of every answer is measured in characters. The token figure next to it is an estimate from that size (about four characters a token). It is not a number from a model provider. `orgtomo ask stats` shows the size per accepted answer.

Work that only makes an answer nicer (the source line of each fact) is left out when a budget says so, and the answer names what was left out. The checks of the facts are never left out.

## Limits

- The answer is as good as the map. Read [ORG-MAP.md](ORG-MAP.md) for what the map reads and what it cannot.
- Questions are read with simple rules in English. A question it cannot place is answered with what the component is and who uses it.
- No org was read by this service in the test suite of 0.4 other than the stand-in. See [VERIFICATION.md](VERIFICATION.md).

## How it was measured

A small benchmark compares three ways to answer the same scoped questions about one invented org: a search for the name in the files, the org map asked directly, and this service. The labels were written by the builder, who read the files (`tests/fixtures/grounding`). The builder is the one reviewer of every label, and also built the three ways that are compared. The runner is `engine/lib/evals/grounding.js`.

Read these numbers with their limits. The org is invented and small. There are twelve cases. Every label has **one** reviewer, the builder, so by the benchmark's own rule the result is measured and **not certified**. The locked set was written by the same builder that built the methods, so it cannot be called unseen by them. No real org and no real ticket was part of it.

| Set | Way | Scored | Correct | Wrong components named | Not supported |
|---|---|---|---|---|---|
| Development (6 cases) | search in files | 3 | 0 | 7 | 3 |
| | org map | 5 | 5 | 0 | 1 |
| | this service | 6 | 6 | 0 | 0 |
| Locked (6 cases), first run | search in files | 4 | 0 | 8 | 2 |
| | org map | 4 | 4 | 0 | 2 |
| | this service | 6 | 5 | 1 | 0 |
| Locked (6 cases), measured again, **not blind** | search in files | 4 | 0 | 8 | 2 |
| | org map | 4 | 4 | 0 | 2 |
| | this service | 6 | 6 | 0 | 0 |

**What is blind and what is not.** Only the rows "first run" of the locked set are a blind result: the labels were locked before that run and had not been looked at. Everything measured on the locked set after that is not blind, because the set was seen. The rows "measured again" are such a run. They were taken on 2026-12-25, after the changes of this release to this service, to the map and to the scoring: a draft is said apart (`runs: false`), what is switched off is not listed as running, long lists are read to their end, a missing answer counts in precision and recall. The development set was measured again in the same run and gave the numbers of its three rows above. The labels of both sets are unchanged.

What the rows say:

- The search finds every real writer (recall 1.0 on both sets; precision 0.5 on the development set and 0.327 on the locked set, as the mean over 2 and 3 rows) and also names what is not one: a name in a comment, a name in a text in quotes, a reader, the field of the same name on another object. Asked whether a field is unused, it returns nothing and cannot say "unknown".
- An abstention is counted as a result. On the cases where "unknown" or "which one do you mean" is the right answer, the map and this service abstained and were scored correct for it.
- Precision and recall are the mean over the cases whose label names components; `mean_over` in the result says how many rows that is. No answer where one exists (an abstention, a refusal, a way that failed) found nothing: it counts with precision 0 and recall 0 and is not left out of the mean. No such row occurred in the runs of this table: for the map and for this service, precision and recall are 1.0 on both sets, over 4 rows of the development set and 3 rows of the locked set.
- A kind of question a way cannot take (access and save order for the search; an ambiguous word, a request for a change and a platform rule for the map) is counted as not supported. There is no single score across kinds.
- **The one miss on the locked set was real.** This service named a draft flow among the writers of a field. Its sentence said that the version does not run, but the fact did not say so in a field a program can read. That was fixed (`runs: false`) after the locked set had been looked at. The same set then gives 6 of 6, and that second number is not a blind result: the locked set was seen. A clean number needs a new locked set.
- One label of the development set was corrected while building (it had left out an active validation rule and a queued job). That is what a development set is for; the history is in the file.

Median time per question in the run of 2026-12-25: search 5.2 to 6.4 ms, map 0.8 to 1.1 ms, this service 10.6 to 11.9 ms, on the machine of the build. Times change from run to run and from machine to machine. Size returned or read in that run: the search read 87,723 and 116,964 characters of files for its three and four questions; this service returned 10,759 and 5,847 characters for six and six.
