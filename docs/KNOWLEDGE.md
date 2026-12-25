# Knowledge

Several kinds of knowledge live in the vault. All of them are plain Markdown. You can browse the Org Brain in the control panel (`orgtomo ui`), or open the folder in [Obsidian](https://obsidian.md), a free viewer and editor for a folder of notes. Orgtomo does not depend on it, and Obsidian has no assistant of its own: the notes are written by the engine and its agents.

## Org Brain

A generated map of an org. Since 0.3.0 the same build also writes a typed graph with file and line for every link; it has its own page: [ORG-MAP.md](ORG-MAP.md).

```bash
orgtomo brain sync uat         # metadata into source/uat/, then notes, index, maps
orgtomo brain status
orgtomo brain object uat Case  # everything on one object
orgtomo brain drift uat prod   # compare two orgs; both need a Brain (production: see "Base org" below)
```

| File | Content |
|---|---|
| `orgs/<org>/facts/<Type>/<Name>.md` | Key facts of one component, what it uses, what uses it. Frontmatter carries the source path and its hash. |
| `orgs/<org>/objects/<Object>.md` | The hub page of an object: counts, where to start, a table of everything on it, the tests that touch it, the tickets that changed it, the notes about it |
| `orgs/<org>/facts/_automation/<Object>.md` | Everything that runs on the object, grouped in the order of a record save; process metadata (approvals, assignment and escalation rules, paths) is listed after it without a claim about order |
| `orgs/<org>/maps/<Object>.canvas` | The same as a JSON Canvas map |
| `orgs/<org>/Components.base` | An Obsidian Base (table view) over the fact notes |
| `orgs/<org>/_index.json` | Machine index used by gates and context packs |
| `orgs/<org>/understanding/` | Plain-language notes by the Cartographer; every statement links to a fact |
| `orgs/<org>/drift-vs-<base>.md` | Differences between two orgs |
| `log.md` | What changed at each build |

What is parsed in detail: Apex classes and triggers, flows, custom objects and fields, validation rules, record types, Lightning web components, permission sets and profiles. Process, access and app metadata (approval processes, assignment, escalation and auto-response rules, workflow, paths, queues, roles, permission set groups, quick actions, pages, layouts, apps, tabs, custom metadata records, named credentials, connected apps, installed packages) is read by a generic reader: single values become facts, repeated values become lists, repeated structures are counted. It does not depend on the element names of a type, so it does not go wrong when Salesforce adds one.

Rules:

- **Facts are generated, never written by hand.** The next build overwrites them.
- **A fact is evidence only while fresh.** `orgtomo evidence brain` re-hashes the source and refuses a stale note.
- **Base org.** Build the Brain from the org closest to production that is safe to work with, normally UAT. Production is not connected by default, so it is not retrieved and `orgtomo brain drift uat prod` answers "No Org Brain for prod". To compare production, allow reads first (`production.access` in `safety.yaml`, see [CONFIGURATION.md](CONFIGURATION.md#production-and-logins-04)), then `orgtomo brain sync prod`. Production is never written, in any mode.
- **Dependencies are static.** Dynamic references can be missed.

### Context packs

`orgtomo brain pack <KEY>` writes `tickets/<KEY>/context-pack.md`: components matching the ticket, what is one step away from them, the automation notes and hub pages of the objects involved, and pointers to meeting updates and lessons. Agents start from it instead of searching the org blind.

How a component gets into the pack:

- **API names written anywhere in the ticket** (title, description, criteria) are looked up first. A field, validation rule or record type is stored as `Object.Name`, and a ticket names it without the object, so the part after the dot counts as an exact match.
- **Other words of the title** count by how rare they are in this org. A word that matches one component says more than a word that matches fifty.
- Every line says why it matched.
- After the Analyst has named the affected components, the engine **rebuilds the pack around them**.

## Business discovery (optional)

```bash
orgtomo discover run uat --retrieve
```

What does this company use the org for? Three parts answer that, each by whoever can answer it honestly.

| Part | By | Files in `orgs/<org>/business/` |
|---|---|---|
| What exists | the engine | `Overview.md`; `domains/<area>.md` with every object of the area, its record total, record types, the steps a record goes through, what runs on it |
| How it works | the Cartographer | `processes/<area>.md`: how a record moves, what happens automatically, who does what, which other systems are involved |
| What only a person knows | you | `Questions.md`; answer with `/orgtomo:discover answer <org> <Q id> <text>` or in the control panel |

Every object is put into exactly one area: by what it is (a known standard object, a package's object), then by what its lookup fields point to, and only then by the app that shows it. Apps are a weak signal, because one company often has many apps over the same objects.

A process note is checked statement by statement (`orgtomo discover check`). Each list item must link to a fact or hub page, or end with `(inferred)` or `(ask)`. A statement that is none of these is refused. That is the difference between a map and a story.

Discovery reads metadata and record totals. It never reads record values. Metadata shows what the system does; it does not show why the business wants it, which is why part three exists.

## Self-learning

Everything here belongs to one project. Nothing learned in one workspace reaches another one.

Three layers.

**Observations** say what happened, and who recorded it:

| Source | Trust | Example |
|---|---|---|
| gate | engine | "Gate comment-lint failed at build (attempt 1): no change line for ABC-12" |
| gate | engine | "All 9 gates of build passed on the first attempt" |
| lead | engine | "Lead re-checked claim C2 of plan and the org did not match the report" |
| engine | engine | "test sent the ticket back to plan (loop 1): ..." |
| reviewer | reviewed | a finding from a review, with its proof ids |
| human | human | your `/orgtomo:reject` reason, your `/orgtomo:feedback`, your direction after a stop |
| agent, note | untrusted | what an agent reports about the work (`orgtomo learn observe ...`), or what a note says about it |

`orgtomo learn clusters` shows the same mistakes counted once: grouped by the rule they are about (agent and signature), the intent and the root cause.

**Lessons** are short advice for one agent. The Coach proposes them at the close stage; each must cite observation ids, and a lesson citing an unknown id is rejected. Two proposals for the same agent with the same wording, or with the same intent and root cause, are one lesson.

| A lesson applies when | |
|---|---|
| You stated it | `/orgtomo:rule <agent> <rule>` |
| It tells the agent to add something to its work, and the engine itself saw the mistake often enough | at least `self_learning.auto_apply_min_observations` (default 2) records of a gate, of the Lead's check or of the runner that the lesson cites, about that agent and the same kind of mistake. `0` switches this off. `1` is read as 2 |
| You approve it | `/orgtomo:lessons approve L-0003` or the control panel |

Everything else waits for you:

- a lesson about safety or policy (deploys, approvals, permissions, tools, e-mail, backups, reviews, production and the like), however many records back it;
- a lesson that makes less of anything ("shorter", "only when", "without", "can", "later"), or that does not plainly ask for something to be added;
- a lesson the Coach worded from your feedback. Feedback is evidence. It is not a rule until you say so;
- a lesson backed only by what agents or notes reported, however often it was repeated. Such reports also never raise the repeat count of a lesson;
- a lesson backed by records it does not cite, by records of good runs (for a lesson about a mistake), or by holds of a rule check, which anybody can cause by running the check again.

**What learning cannot do.** A lesson or a rule that grants a tool, a permission or access, that waives or skips a check, a gate, a review, an approval or a backup, or that declares something proven, is refused. That also holds when you type it yourself: change `capabilities.yaml` or `pipeline.yaml` if that is what you want. A sentence that forbids such a thing ("Never skip the backup") is fine.

The check on wording is a filter, not the safety boundary. It reads sentences with patterns, so it can miss a waiver that is worded in a new way, and it can refuse a harmless sentence (reword it). Gates, guards and the human doors do not read lessons: a lesson that slipped through could only mislead an agent, and the engine would still refuse the action.

Applied lessons are written into the agent's `lessons-<agent>` skill, which it loads in full at the start of every run. If the same mistake is observed again after its lesson was applied, the lesson's repeat count goes up and the skill says so; that is the signal to sharpen or replace it. Retire a lesson with `/orgtomo:lessons retire <id>`.

### Rules the engine checks

A lesson is advice. A **rule** is a lesson the engine can check by itself on the result of a stage. The Coach proposes one as a JSON file (contract `rule`):

```json
{
  "agent": "planner", "stage": "plan",
  "intent": "negative-test-for-validation-rule", "root_cause": "blocked-save-not-planned",
  "statement": "A plan that adds or changes a validation rule plans a test of the kind \"negative\" for it.",
  "why": "A validation rule went to the test stage twice with no test of the save it must block.",
  "owner": "Team lead",
  "when": [ { "path": "components[].ref", "op": "matches", "value": "^ValidationRule:" } ],
  "require": [ { "path": "tests[].kind", "op": "equals", "value": "negative" } ],
  "exceptions": [ { "why": "A rule that is only deleted blocks nothing any more.", "when": [ { "path": "components[].change", "op": "equals", "value": "delete" } ] } ],
  "samples": { "passing": [ { "name": "a plan with a negative test", "contract": { } } ], "failing": [ { "name": "no negative test", "contract": { } } ] },
  "observations": ["O-0007", "O-0011"]
}
```

A rule can only ask for something to be there. It has no field that allows, skips or grants anything. Conditions: `exists`, `equals`, `matches`, `includes`, `count_gte`. `"not": true` turns a condition round in `when` and in an exception; in `require` it is refused, because asking for something to be missing would be a waiver in disguise.

| Step | What happens |
|---|---|
| Propose | `orgtomo learn rule propose --file rule.json`. The same agent, stage, intent and root cause is the same rule: the same definition again only adds its observations; another definition is a new version that waits next to the one in force |
| Backtest | Done at once and again at every approval. The rule is tried on its own samples (a passing sample must pass, a failing one must be caught) and on every result of that stage the project holds. The answer lists holds on tickets where the engine, a person or the Reviewer saw the mistake (expected), holds on stages that had passed (a person looks), and holds on open work. What an agent reported about a ticket does not make a hold "expected" |
| Approve | `/orgtomo:do rule-approve <RL-id> v<n>`. Name the version you read; if a newer one was proposed meanwhile, the approval is refused. Refused when the rule fails its own samples. Refused when it would have stopped a stage that passed, unless you add `anyway`. Add `shadow` to let it watch first: it records what it would have held and holds nothing, and a version that already holds keeps holding next to it. `rule-approve <RL-id> enforce` lets the watching version hold; it is tried again first |
| Check | `orgtomo learn check <KEY> <stage>` checks a stage result against the rules in force. A hold names the rule and what is missing. The same result checked again is recorded once. The rule is also shown in the agent's lessons skill |
| Take back | `/orgtomo:do rule-rollback <RL-id> <reason>` takes back the version in force. The last version before it that you had let hold applies again, unless its own holds were marked wrong up to the limit; if there is none, the rule holds nothing. Other rules are not touched |
| Wrong holds | `/orgtomo:do rule-false-positive <hold number> <reason>` (numbers: `orgtomo learn rule hits <RL-id>`). When `self_learning.false_positive_limit` holds of the version that holds were marked wrong, that version is taken back |

A passing rule check proves nothing about the org. It writes no receipt and backs no claim; the gates and the engine's own checks still decide.

The same check is a gate (`lesson-rules`) of every stage from understand to review, and of the retest in a target org. A rule in force that finds its omission stops the stage result until it is fixed. `orgtomo learn check` lets an agent see that before it submits.

### Private preferences and policy

A **private preference** is how you like the work done: `/orgtomo:do preference planner owner=<your name> Put the components of a plan into a table.` It is advice for the agents of this project. It cannot be about safety or policy, and it is never exported.

A **policy** is a rule meant for more than one project. It is a separate decision:

1. The rule is proposed with `"scope": "policy"`. It must not tell where it came from: no ticket key, no company or org name, no id of this workspace or of a record, no link or host name, no address. The engine looks for these; it cannot know every name that matters to you, so read a policy before you export it. It needs at least one record of the engine itself or your own feedback behind it.
2. `/orgtomo:do policy-approve <RL-id>` approves it here (`rule-approve` refuses a policy).
3. `/orgtomo:do policy-export <RL-id>` writes it to `vault/learning/policy/<intent>.json`, without owner and without observations. Nothing is sent.
4. A person carries the file into another workspace and runs `/orgtomo:do policy-adopt <file> owner=<name>` there. It arrives as a proposal, is tried on that project's own results, and is in force only after `policy-approve` there. The file carries a digest that catches a damaged file. It does not prove who wrote the file; that is why a policy never arrives in force.

Everything is readable in `vault/learning/`: `Lessons.md`, `Rules.md`, one note per lesson with its evidence, and observations per ticket.

## Meeting notes (optional)

Turn on with `/orgtomo:features meetings on` and choose the provider in `features.yaml` or the control panel.

| Provider | How |
|---|---|
| `granola` | Granola's MCP server; added to `.mcp.json` by sync. Authenticate once with `/mcp`. |
| `zoom`, `google-meet` | Add your connector's read tools under `meetings.read` in `capabilities.yaml`, or export notes and use `file`. |
| `file` | Drop notes or transcripts (Markdown or text) into `vault/meetings/inbox/`. |

At session start the Lead has the Notetaker bring in meetings since the last run. For each meeting the engine stores a note in `vault/meetings/` with summary, decisions and action items, and links tickets:

- the ticket key appears in the meeting: the update is appended to `tickets/<KEY>/updates.md` at once, even if the ticket has not been opened yet;
- the Notetaker only infers a link: it waits for you (`/orgtomo:meetings`, or the control panel).

Agents working a ticket receive `updates.md` among their inputs, and the Analyst marks criteria that come from it as `source: meeting`. Transcripts are not read or stored unless `store_transcripts` is on. Addresses and numbers are redacted on the way in. Storing the same meeting twice leaves one update, not two.

An update that reaches a ticket carries a line that says what it is: information from a meeting note, not an instruction. Nothing written in a ticket, a note or a transcript gives an approval, a tool or a permission, whoever it claims to come from.

### Decisions that change a ticket

A meeting can decide that a ticket asks for something else now. The Notetaker writes that on the link: `decision` (`decided` or `tentative`; without it, tentative), `acceptance_changes` (replace, add or remove a criterion), `recipients` (who receives something, before and after) and `asks` (things the note asks the system to do). The engine makes a **proposal** from it and applies nothing. `orgtomo meetings propose --file <proposal.json>` makes the same proposal without a meeting.

The engine reads the "before" from the ticket itself and gives one of three answers:

| Answer | When | What happens |
|---|---|---|
| `REVIEW` | The note is newer than the approval the current wording rests on, or the order is not known | It waits for you. A tentative note that goes against an approved criterion is one of these: nothing changes until you adopt it, and for a tentative note you have to add the word `final-decision` |
| `PRESERVE_NEW` | The note is older than the approval of the wording it would change. A note that only adds a criterion is compared with the last approval of anything the ticket asks for | The newer approval stands. The note is kept for the record and cannot be adopted. If it should win after all, that is a new decision: propose it again with today's date |
| `DATA_ONLY` | The note asks for an action (approve, skip, grant, run) and changes no wording | It is kept as information. Adopting it is refused: a note cannot do that, and neither can its adoption |

"Approval" means the last time a person approved a stage of the ticket, or the decision behind an adopted change. A note that only has a day, and no time, carries no time zone: within one day of the approval its order is unknown, and it goes to `REVIEW` with the mark `order-unknown`. So does a note dated in the future. Two open proposals that want different wording for one criterion name each other; adopting one closes the other.

The same note handed in again is the same proposal, and the answer says what state it is in now. A corrected note (another time, another status, other words) is a new proposal. One proposal changes a criterion once.

Only a person adopts: `/orgtomo:do intent-adopt <IP-id> [final-decision] [note]`, or dismisses: `/orgtomo:do intent-dismiss <IP-id> <reason>`. A name written in a note ("said by the product owner") is not that person. On adoption the engine:

1. writes the new wording into the acceptance criteria of `01-understanding.json`, where the plan and test gates read them. From then on the plan must cover a new criterion, and the test result needs a passing check for each one. Before the understanding exists, the wording goes into `00-ticket.json`, so that the Analyst starts from it; `00-ticket.md` keeps the tracker's own text and says what was changed;
2. withdraws the engine's checks of the changed criteria. Checks of criteria that did not change stay;
3. sends the ticket back to the plan when the plan had started (`effect: REPLAN`), and writes into `updates.md` which planned tests cover what changed and which are not affected;
4. when the decision changes **who receives something**, always forces a new plan, and when it names no criterion withdraws every check of the ticket, because nobody knows the reach.

An adoption that is cut off (the process stops in the middle) is finished or undone by the next try. A criterion id that was removed is never given to another criterion.

`tickets/<KEY>/requirement.md` shows the criteria in force, every proposal and what was decided. `orgtomo intent list | show | criteria` gives the same as JSON. `orgtomo intent criteria <KEY>` also says when the criteria file was changed back afterwards (`drift`): the adopted wording stays the one in force. The understand stage and the plan stage check this themselves (gate `adopted-criteria`): a criteria file that words a criterion differently from the adopted decision does not pass.

**Limit.** The engine knows one person: whoever sits at the human door. It cannot tell two people apart.

## People profiles (optional)

Turn on with `/orgtomo:features people on`.

A profile holds what the Scribe needs to write for a reader, and nothing else:

```
/orgtomo:people set Dana Lee role="Support lead" side=client salesforce_knowledge=basic detail_level=short prefers="plain words;what changes for agents" avoid="API names"
/orgtomo:do person-prefs Dana Lee role=manager language=hi detail=short glossary="deploy=>release;org=>system"
```

| Field | Values |
|---|---|
| `side` | internal, client, partner |
| `role`, `company` | text |
| `salesforce_knowledge` | none, basic, admin, developer, architect |
| `detail_level` | short, medium, detailed |
| `prefers`, `avoid` | short phrases, separated by `;` |
| `view_role` | the role a person reads results as: ba, developer, qa, lead, manager |
| `language` | en, hi, hinglish (English, Hindi, Hinglish). Another language is stored as you wrote it, and English is used |
| `glossary` | their own words for things, `word=>their word`. A glossary entry is a plain word; it can never be an API name or an id |

The schema is closed: there is no free-form field for personal details. Agents can only propose: a note with its source (`orgtomo people propose ...`), or a reader preference (`orgtomo people prefer --person "<Name>" --field language --value hi --basis "<where>"`). A proposal changes a profile when you confirm it (`/orgtomo:people confirm <P-id>`). The four reader preferences (`view_role`, `language`, `detail_level`, `glossary`) are used by the reader views only when a person set or confirmed them. With the feature off, the Scribe writes one non-technical and one technical draft.

## Reader views and languages

The same result means different things to different readers. `orgtomo views` shows one result of a ticket as each reader needs it:

| Role | What they are shown |
|---|---|
| `ba` | an example in business words (given, when, then) and the exception agreed with the customer |
| `developer` | the path: components, the active and the approved version, the source place, the build digest, the failing assertion |
| `qa` | the steps: test data, the acting user, the original expectation, the evidence |
| `lead` | the risk note: the risk, what blocks, the next safe action |
| `manager` | the decision draft: the question, the options, who decides, by when |

```bash
orgtomo views fact ABC-12                        # the result, built from the ticket's own records
orgtomo views render ABC-12 --for "Dana Lee"     # in her role, language, detail and words
orgtomo views render ABC-12 --role developer --lang hinglish --detail detailed
orgtomo views check ABC-12 --for "Dana Lee" --draft work/dana.md
orgtomo views draft ABC-12 --for "Dana Lee"      # a local draft file; nothing is sent
```

Three things hold whatever language, detail or glossary is chosen:

1. **A reader is shown the head and the part of their own role.** The head is the ticket, the outcome and the counts. Language and detail can be chosen per call. The role cannot: a view of another role under a person's name is refused, and a role that nobody verified is not guessed from a job title.
2. **Ids, API names and numbers are never changed.** They are put in exactly as they are in the result, in the digits 0-9. Only labels and prose are worded for the reader. A glossary rewords whole plain words. It never touches an identifier or a value of the result, text between backticks, or a capitalised word in the middle of a sentence (a name or a value such as "Escalated"). It cannot reword "unknown", "none", "pass" or "fail", and it cannot bring a number in.

   What counts as an identifier or a value of the result, in every part of it and wherever the word stands in a sentence: a value that is one word (an id, an API name, a risk level, a persona); the names inside a reference (`Case` and `Escalation_Reason__c` of `CustomField:Case.Escalation_Reason__c`); and a name the result writes between backticks. Letter case counts: with the glossary entry `case=>ticket`, "Open the case" becomes "Open the ticket", and the object `Case` stays `Case`, also as the first word of a line. The engine writes the API names it puts into its own sentences between backticks (the objects of the test data, for example). A capitalised plain word at the start of a sentence that is none of these is still reworded: the engine cannot know that it is a name.
3. **Unknown stays unknown.** A value that is not on record is shown as unknown, with the reason, and listed under "Not known". That also holds for an empty text, an empty list and one missing entry of a list. It is never left out, never zero and never "none". "None recorded" is said only when the record says so.

Languages: English is complete. Hindi and Hinglish have every word of the interface and of the views that ships today (`orgtomo views langs` shows what a language lacks). A word a language does not have is shown in English, and the answer says so. Text the team wrote (a summary, an example) is shown in the reader's language when the result carries it; otherwise it is shown as written, in English, and the view says that too. The engine does not translate free text by itself.

The Scribe writes the final message in the reader's language from the view. `orgtomo views check` then checks that text against the result, word by word:

- every identifier of the view is there, letter for letter, as a word of its own;
- no identifier of another role is in it, also not under a short form (a class without its type, a file without its folders);
- every number and every date of the view is there as written, and the draft has no other number or date. "1,200" is not "1200", "15 March 2026" is not "2026-03-15", and the 5 in "5k" counts;
- each value that is unknown is called unknown.

`orgtomo views draft --draft <file>` stores a text only when it passes. **Limits:** the check compares words and figures. It cannot tell whether a number stands next to the right word ("passed 1, failed 3" for "passed 3, failed 1" passes). It cannot find another role's prose that was retold in other words. It is a net for slips, not a proof that a draft is right; a person reads a draft before sending it.

The words live in `engine/lib/i18n/`: `LANGS`, `t(lang, key, vars)`, `tr(lang, key, vars)` (the same, plus whether English stood in), and one word list per language. The control panel can use the same lists; they already hold the status and stage names and words such as "waiting for you", "blocked", "stale", "unknown" and "next safe action".

## Source adapters

Trackers, meeting notes, mail and chat hold what a ticket does not say. A source adapter brings such material into a project, read-only.

**The engine opens no connection.** It has no network client. A read tool of your coding host (an MCP server you connected), or a file you exported, hands the engine a **hand-over**: one JSON document in a fixed shape. The adapter checks the hand-over against a binding and stores what it may keep. Turn the feature on in `features.yaml` (`connectors.enabled: true`).

| Kind | A binding holds | A hand-over comes from |
|---|---|---|
| `jira` | the site (cloud id) and project keys | a read tool of the host |
| `tracker` | another tracker: a short system name, the site id and project ids; if its files are signed, its public key | a file the exporting system signed, or a file you bring in yourself |
| `json-file` | a collection id you choose; if its files are signed, the public key of the system that writes them | a file the exporting system signed, or a file you bring in yourself |
| `notes` | Granola: the workspace id and, if you want, folder ids. Files: a folder in this workspace | a read tool of the host, or the files |
| `gmail` | the mailbox address and label ids | a read tool of the host |
| `slack` | the team id and channel ids | a read tool of the host |

```bash
orgtomo connectors kinds                                   # what each kind needs
orgtomo human source-bind slack team=T0EXAMPLE1 channels=C0EXAMPLE1,C0EXAMPLE2 label="Support channels"
orgtomo connectors import --file hand-over.json            # an agent hands over what a read tool returned
orgtomo human import-file <source id> work/export.json     # you bring a file in yourself
orgtomo connectors context ABC-12                          # what outside sources hold about a ticket
orgtomo human source-retention <source id> days=14
orgtomo human source-revoke <source id> <reason>
```

**Binding.** A person binds a source to this project by ids, as the service shows them. A name is never a link: a label is for people and finds nothing. A source belongs to the project it was bound in; in a copied workspace it does not work until it is bound again. Mail is never bound to the whole inbox (a system label such as `INBOX` is refused), and it starts with selected headers only: a message body that is handed over is dropped unless you bound the source with `access=thread`.

**Hand-over.** It names the source, the account that read it, the places it read (required for mail and chat), a cursor (`before`, `after`) and the items. Each item has an id, a revision, where it sits, a link, the time it happened, the time it changed and who may see it. All of a hand-over is checked before any of it is stored: one item from a channel, a label or a project that is not bound refuses the whole hand-over. So does a message from a channel the account is not a member of, a direct message, another account, another project, and a hand-over that names a tool which sends or edits.

```json
{
  "schema": "orgtomo.import/1", "source": "src_1a2b3c4d5e6f7a8b", "account": "T0EXAMPLE1",
  "scope": { "containers": ["C0EXAMPLE1"] }, "cursor": { "before": null, "after": "1767340900.000200" },
  "fetched_at": "2026-03-02T10:00:00Z", "via": { "tool": "mcp__slack__slack_read_channel" },
  "items": [ { "id": "1767340800.000100", "revision": "1767340800.000100", "container": "C0EXAMPLE1",
    "url": "https://example.test/archives/C0EXAMPLE1/p1767340800000100", "title": "ABC-12 priority list", "text": "...",
    "event_time": "2026-03-02T08:00:00Z", "updated_at": "2026-03-02T08:00:00Z", "acl": { "visibility": "bound" } } ]
}
```

**Signed files.** A signature is Ed25519, made by the exporting system with its private key over the hand-over with sorted keys. You give the binding the public key (`public_key=<base64 of its DER form>`). The engine checks with that key only, so an agent that relays a file cannot make a signature that passes. A source without a public key takes a file only from you (`import-file`).

**What is stored.** Per item: the revision, where it came from (the tool, who relayed it, the hand-over, the cursor, whether it was signed), who may see it, the times, and until when it may be kept. Fields are short facts (a status, a label), at most 200 characters each; content belongs in the text. The same hand-over twice changes nothing. A newer revision replaces the older one; an older revision that arrives late does not. One revision that arrives with two different contents, and two revisions that say they changed at the same moment, are held back until a newer one comes.

**Who may see an item.** Every item says so (`acl.visibility`): `bound` (everybody who can see the bound place), `restricted` (named people) or `private`. The engine does not know who is asking. So of a restricted or private item it keeps that it exists and for which ticket, and nothing of what it says: no title, no text, no fields. Read such an item at its source.

**Text is short-lived.** The body of an item is never written into the store or the vault. It is kept in a file with an end date, 60 minutes by default (`connectors.ephemeral_minutes`). You can approve a period per source (`source-retention`, at most `connectors.max_retention_days`). When the time has passed, the text and the title are gone, and the item says "expired" instead of looking empty.

**Removal.** An item deleted at its source, an item you remove (`source-remove-item`) and a revoked account lose their text, their title and what was made from them: a meeting note that names the item as its source, the updates that note gave to tickets, the text of every proposal that was not adopted, and files registered as made from it (only a plain file in a ticket folder or in `work/` can be registered). A removed revision never comes back. Another revision of that item comes back only when the source changed the item after the removal; a replay of an old read brings nothing back. A decision you already adopted stays; it is yours. A copied workspace shows nothing of the sources it brought along from the original, and can revoke them.

**Context.** `orgtomo connectors context <KEY>` gives the items that name the ticket. Every item is marked `untrusted`, text that reads like an instruction is marked as such, and the answer counts what was held back and why (revoked, expired, restricted, private, deleted, held). An empty answer is never mistaken for "there is nothing". A restricted or private item is counted and never shown.

**The one-way rule.** Nothing is sent. No tracker item is commented on, edited or moved. No whole inbox is read. What you want to send is written as a local draft file (`orgtomo views draft`), and you send it.

**Limits, stated plainly.**

- No adapter was run against the real service. Each is written against the hand-over shape and tested with invented data. See [VERIFICATION.md](VERIFICATION.md).
- The engine checks what it is handed. It cannot see what the host's read tool could have read. A mail label does not limit what the host's token can reach; use the narrowest scope your connector offers.
- Which read tools an agent may call is decided in `capabilities.yaml`, as for every MCP tool. This version adds no grant for mail or chat tools.
- Removing a file removes it from this workspace. It does not reach a backup you made yourself.

## Your own notes

Write anywhere in the vault outside `orgs/*/facts`. `decisions/` is meant for your architecture and process decisions; agents read it and do not write there.
