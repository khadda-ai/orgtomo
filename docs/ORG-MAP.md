# The org map

The org map is a graph of one Salesforce org: every component, and every link between two components. The engine builds it from the retrieved metadata. A model cannot write into it. Agents and people ask it questions instead of opening files one by one.

It answers questions like these:

- Who writes this field? Who reads it? Does the value reach the database, or is it only set in memory?
- What does a change to this class touch?
- What runs when a Case is saved, and in what order?
- Which tests name this flow?
- Which version of this flow runs, and is what I read still true?
- Where could the map not see?

There are two maps of an org, built by the same readers:

| Map | Built from | Built by | Stored in |
|---|---|---|---|
| The local map | Your source tree, `source/<org>` (with your edits) | `orgtomo brain build`, `orgtomo brain sync` | `.orgtomo/graph/<org>.db` |
| A snapshot | What the org itself handed out, in a mirror folder of its own | `orgtomo snapshot refresh <org>` | `.orgtomo/snapshots/<org>/<id>/` |

A question is asked of the local map unless you add `--snapshot head`. When an org has no local map, its current snapshot answers. See "Snapshots of the org" below.

## How it is built

```
orgtomo brain sync <org>     retrieve the metadata into source/<org>, ask the org which flow versions are active, build everything
orgtomo brain build <org>    build again from the files already on disk (no org call)
```

One build does four things:

1. **Read.** Each file is read by a reader for its type. Apex is read as tokens, with comments and strings understood and the declared type of each variable followed inside the block that declares it. Flows are read along their connectors, from the start element. Fields, rules, layouts, pages, permission sets, list views, workflow, components, reports, dashboards and e-mail templates are read from their files.
2. **Link.** Every relation becomes a typed link with the file and line where it was seen, the method or flow path it was seen in, and a label that says exactly what was seen.
3. **Check.** The map checks itself (see "Health").
4. **Write.** The graph goes to `.orgtomo/graph/<org>.db` (the SQLite that ships inside Node; no install). The vault gets `Org-Xray.html` (a page for people) and `Org-map.md` (the same facts as a note).

The same input always gives the same graph. On a sandbox with about 4,000 retrieved components the build takes a few seconds.

## Kinds of links

| Link | Meaning | Read from |
|---|---|---|
| `reads` | uses the value of a field | Apex, SOQL, flow conditions and lookups, formulas, rule criteria |
| `writes` | sets the value of a field | Apex, flow assignments and updates, workflow field updates, quick action defaults |
| `queries` | selects records of an object | SOQL in Apex, Get Records in a flow |
| `dml` | saves or deletes records of an object | `insert` / `update` / `delete` in Apex, create / update / delete in a flow |
| `calls` | runs another component | class to class, trigger to class, flow to Apex or subflow, component to Apex |
| `enqueues` | starts asynchronous work | `System.enqueueJob`, `Database.executeBatch`, `System.schedule` |
| `runs_on` | runs when records of an object are saved | triggers, record-triggered flows, validation rules, workflow and other rules |
| `shows` | displays a field | layouts, Lightning pages, compact layouts, field sets, list views, report types |
| `grants` | gives access | permission sets and profiles: object, field, class, flow, record type, tab, app |
| `tests` | a test class exercises it | a test that calls a class; a test that saves records of an object automation runs on |
| `lookup` | a field points at an object | lookup and master-detail fields |
| `guarded_by` | runs only when a switch says so | a custom metadata record, a custom setting or a custom permission read in an `if`, a decision, a validation rule or an entry condition |
| `mutes`, `withholds` | takes access away, or says "no" in so many words | muting permission sets; a profile file that was retrieved with the object and has an entry that says no |
| `version_of` | a flow version that is not active belongs to its flow | snapshots only |
| `uses`, `includes`, `extends`, `implements`, `instance_of`, `part_of`, `refers` | structure and plain references | pages, apps, groups, class headers, custom metadata records, dashboards and their reports |

## What a link says exactly: the labels

The kind of a link is coarse on purpose: it is what Orgtomo 0.3 had, and it stays. Since 0.4 every link, and every place a link was seen in, also has a **label** from one vocabulary. `orgtomo brain semantics` prints it. The code is `engine/lib/graph/semantics.js`; the readers, the questions, the snapshots and the tests all use it.

A label never says more than a reader could see. Reading files finds what **may** happen, never what **did** happen.

| Label | Meaning |
|---|---|
| `READS` | Uses the value of a field: the right side of an assignment, a condition, a formula, a merge field |
| `READS_PARENT` | Reads a field of another record, reached through a relationship (`Depot__r.Region__c`) |
| `QUERIES`, `QUERIES_CHILD` | Selects records or a field in a query; through a child relationship inside the query |
| `ASSIGNS` | Sets a value in memory. No save of that record was seen, so nothing is known to reach the database |
| `MAY_WRITE` | Sets a value that can reach the database: a save of the same record follows later in the same method (in a flow: a save element that can be reached from the assignment), or the record is the one being saved (a before-save flow, a before trigger, the parameter of a method that the before trigger hands its records to). A cast does not change which record it is: `((Case) Trigger.new[0]).Reason = ...` in a before trigger is `MAY_WRITE` like `Trigger.new[0].Reason = ...`, and a value set through a cast of a record variable is written when a save of that variable follows |
| `MAY_PERSIST`, `MAY_DELETE` | Saves or deletes records of an object. Whether the branch runs is not known from the source |
| `CALLS`, `CALL_CANDIDATE` | Runs another component; one of several classes a call through an interface can reach |
| `SCHEDULES` | Starts work that runs later: a queueable, a batch, a scheduled job, a future method, a platform event |
| `DISPLAYS` | Shows a field to a person: a layout, a page, a list view, a report column |
| `REFERENCES` | Names a component without saying what it does with it: an import, a type, a schema token. Also everything a flow element names that no connector leads to: that element does not run, so it is never a write, a save or a call |
| `GRANT_CANDIDATE` | A permission set or profile holds this grant. Who has it depends on assignments, which are not metadata |
| `GUARDED_BY` | Runs only when a switch says so |
| `TEST_REFERENCE`, `TEST_CANDIDATE` | A test names the component; a test saves records of the object it runs on. Neither is coverage |

When there is no link, the answer says which kind of "no" it is:

| Label | Meaning |
|---|---|
| `NO_STATIC_EDGE` | The file was read completely and holds no link. This is not proof that nothing uses it |
| `UNKNOWN` | It cannot be known from what was read: a name built at run time, a body that was not retrieved, a consumer outside the org |
| `RESTRICTED` | The org does not show it to the connected user: the body of a managed class, or something the user may not read |
| `PARTIAL` | Only a part was read: a folder was refused or left out, or an answer was cut |
| `NOT_SCANNED` | This kind of metadata is switched off in the configuration |
| `STALE` | It was true when it was read and could not be checked again since |
| `INDIRECT` | Reached only through another component (a dashboard through its report) |
| `DRAFT_ONLY` | Only a version that is not active does this. Also the label of a link of a flow whose file says Draft, InvalidDraft or Obsolete |
| `CYCLE_TRUNCATED` | Following the links came back to a component already visited. The walk stopped there |
| `SEPARATE_NODES` | Two components share a name and are different things: another object, or another namespace |

Other labels belong to flow versions (`ACTIVE_21`, `INACTIVE`, `REVOKE_21`, `HOLD_IDENTITY`, `KEEP_NEWER`, `PENDING`, `PARITY_HOLD`), to access (`ALLOW`, `DENY`, `CHECK_OTHER_GRANTS`, `HOLD`), to differences between two snapshots (`REINDEX_BOTH`, `RESTRICTED_NOT_DELETED`, `TOMBSTONE`, `RELINK`, `REINVENTORY`) and to what is known about a run (`CANDIDATE`, `OBSERVED`, `NOT_OBSERVED`, `SUPPORTED_CAUSE`, `NOT_MEASURED`). They are explained where they are used below.

Each place a link was seen in also says:

- **scope**: the method (`ShipmentRules.close`), or for a flow of a snapshot `active` or `not_active`;
- **condition**: the `if` conditions around an Apex statement as written (`not (a) and b` for an `else if`); for a flow element what is true on **every** way that leads to it: the decisions all ways share, a fault path only when every way comes over it, the loop around it. A step after two branches join again has the condition of neither;
- **phase**: for a flow `before_save`, `after_save`, `scheduled:<path>`, `async_after_commit`, `not_connected`, or two of them when a step is reached both ways (`after_save or scheduled:Later`); for Apex `after_commit` on work that is queued;
- **via**: the relationship that was walked.

## How sure a link is

| Confidence | Meaning |
|---|---|
| `confirmed` | Two independent sources agree: the source file and the org's own dependency data. |
| `proven` | One reader found it and cites the file and line: the line of the statement in Apex, the line of each field in a query, the line of the element in XML. The target exists in the source, or is a standard field (Salesforce hands out no file for those). |
| `inferred` | A weaker signal: the target of a standard relationship was assumed, a custom field is not in the retrieved source (wherever it is named), a name was only matched as text (this can also catch a name inside a string), or a rule of thumb was used. |

Agents may cite `confirmed` and `proven` links. An `inferred` link must be checked (open the cited file, or ask the org) before it is relied on.

## What the org is asked for the local map

```
orgtomo brain witness <org>                  flow versions, counts, record totals
orgtomo brain witness <org> --dependencies   also the org's own dependency rows (experimental)
```

This asks the org itself, read-only, and stores the answers next to the local graph. `brain sync` does the first form for you.

**Normal discovery** (on; `brain.flow_versions` in `pipeline.yaml`):

- **Flow versions.** A plain retrieve returns the *latest* version of a flow, which is not always the *active* one. The org is asked which version is active. A flow whose retrieved version is not the active one is flagged in the local map.
- **Counts.** How many unmanaged components of the main types the org holds, to compare with what was retrieved.
- **Record totals.** About how many records each object holds (the totals Setup shows). No record is read. How full each single field is, is not measured in this version.

**The dependency witness** (experimental, **off** in the standard product):

- **Dependencies.** The org's own dependency rows (MetadataComponentDependency, a Beta API of Salesforce). A link both sources agree on becomes `confirmed`. A dependency the org lists and the readers did not find is added with the org as its only witness.

No dependency query is sent by `brain sync`, by `brain witness`, by a snapshot refresh or by a poll unless you switch it on: `brain.dependency_witness: true` in `pipeline.yaml`, or `--dependencies` on the command. The setting of Orgtomo 0.3, `brain.witness`, is still read: `false` means "ask the org nothing", `true` means normal discovery. It no longer switches the dependency witness on.

Three facts about that dependency data were measured on a real sandbox and are handled in the code:

- one query returns at most 2,000 rows and does not say that it was cut. The engine asks again per kind of target and reports any list that is still cut;
- a flow is named there by its label and identified by a version Id, so flows are matched by Id;
- a custom field or object there has no `__c` and no object name. The engine looks the Id up to get the API name.

## The map never says "unused"

A component with no link is **not** proven unused. The map cannot see:

- integrations and API clients (they leave no trace in metadata);
- reports, dashboards and e-mail templates when they are not retrieved (they are not in the default list of types), and what sits in a folder the org refuses or the configuration leaves out;
- names that only exist at run time: dynamic SOQL, a field name built as text, a class created by name, a component loaded by name;
- a call on a class that is not in the retrieved source;
- what happens inside a managed package;
- private list views and standard column tokens.

Every place a reader could not follow is recorded as an **unknown** with its file and line, and the coverage table says per metadata type how much was read, with a label where it was not everything (`PARTIAL`, `NOT_SCANNED`, `RESTRICTED`, `UNKNOWN`). Every `impact` and `consumers` answer repeats what it could not see, as `limits`.

A field name inside a comment gives nothing. A field name inside a text in quotes gives an unknown with its line (`string_mention`) and, when the name can only mean one field, a weak link that is `inferred` and labelled `REFERENCES`. It is never a write.

```
orgtomo brain unknowns <org>              all blind spots, grouped by kind
orgtomo brain unknowns <org> <Type:Name>  the blind spots of one component
```

## Asking the map

```
orgtomo brain find <org> <words>             find a component by name or label
orgtomo brain card <org> <Type:Name>         what it is, link counts in and out, unknowns
orgtomo brain links <org> <Type:Name>        its links with file and line   (--dir in|out, --kind writes, --limit n)
orgtomo brain impact <org> <Type:Name>       what a change touches, level by level   (--depth n, --detail)
orgtomo brain runs-on <org> <Object> update  what runs when a record is saved   (insert | update | delete)
orgtomo brain graph-tests <org> <Type:Name>  test classes that exercise it
orgtomo brain map <org>                      size, confidence, coverage, health
orgtomo brain health <org>                   run the checks again
orgtomo brain xray <org>                     write the X-ray page again
```

- The org can be left out; the build org's map is used.
- An org is named as `orgs.yaml` of the workspace names it. A path (`../other/vault/orgs/dev`), a name in another letter case or a name the workspace does not have is refused with `UNKNOWN_ORG` before any file is read or written. This holds for every `brain` command, for the map behind it, and for the folder of an org in the vault.
- Every answer starts with counts. Long lists are cut and say how many are left.
- Add `--ticket <KEY>` to `card`, `links`, `impact` or `runs-on` to store the answer as evidence. The evidence id is returned.
- A name that is not in the map gives a clear error with close names. Letter case does not matter. A bare name works when it is unique.
- Every link in an answer has its label (`semantic`). A card also says whether it may be out of date (`freshness`), and for a flow of a snapshot which version runs (`version`).

### Exact answers (0.4)

```
orgtomo brain explain <org> <Type:Name> <Type:Name>   what the first does with the second, by label, with every place
orgtomo brain consumers <org> <Type:Name>             who uses it, grouped by label; what does not run is listed apart
orgtomo brain trace <org> <Type:Name>                 follow calls; a walk that comes back stops with CYCLE_TRUNCATED
orgtomo brain access <org> <Object.Field> --persona <name>      may this persona read or edit the field
orgtomo brain behaviour <org> <Object> update --run <id>        what may run, what ran, which assertion failed
```

`explain` answers with the strongest label of the links it found. When it found none, it says why, in this order: only a version that is not active does it (`DRAFT_ONLY`); it is reached through something else (`INDIRECT`); the body is hidden (`RESTRICTED`); the body of the running flow version is not known, the file was not retrieved, only the name was found, or the file has a place the reader could not follow (`UNKNOWN`, with the places); or the file was read completely and holds no link (`NO_STATIC_EDGE`).

`NO_STATIC_EDGE` is only said of a file whose reader leaves nothing out without saying so: Apex, flows, fields, validation rules, record types, permission sets, workflow and a few more (the list is `READ_IN_FULL` in `engine/lib/graph/extract.js`). For every other type (a Visualforce page, a layout, a Lightning page, a report) the reader reads part of the file, so a missing link is `UNKNOWN`, with the note of what that reader leaves out. A file that ends before its root element is closed was cut off on the way: it is not read at all, and its component gets the unknown `not_read`.

Places a reader could not follow are written down with file and line. The kinds an Apex file can have: `dynamic_soql`, `dynamic_field`, `dynamic_type`, `dynamic_describe`, `sosl`, `dml_target` (a save of a value whose records could not be worked out), `child_query`, `unresolved_receiver` (a call on something that is not in the source), `unfollowed_access` (a field on the result of a call, or on a name the file does not declare), `unfollowed_path` (a relationship that could not be followed to its object), `soql_bind`, `soql_typeof`, `soql_fields`, `string_mention`, `ambiguous_field`, `restricted_body`.

**Access.** `brain access` adds up the profile, the permission sets and the permission set groups of a persona. A persona is described in `orgs.yaml` under `personas` (`profile`, `permission_sets`, `permission_set_groups`, and `assignments: complete` when the list is known to be everything the user has), or on the command line.

- A muting permission set takes access away inside the one group that names it, and only the rights it names (edit without read, for example). The same permission set outside that group still gives it.
- A profile file only holds what was retrieved with it. When it does not mention the field, the answer is `UNKNOWN`, never `DENY`. When it has an entry that says no, that is known.
- `DENY` needs all of this: every source was read to its end, the list of sources is complete and names the profile (every user has one), and none gives the access. A field permission without the same right on the object is a `DENY` too.
- Not every field has field permissions. When only the field permission is missing, the answer is `UNKNOWN` for a standard field, for a required field, and when a source gives View All Fields on the object.
- A field that is not in the map is `UNKNOWN` ("the field is not in the map"), never `DENY`. The question finds the field whatever its letter case.
- An observation that the org refused the record for this persona (the name is compared exactly), made after the grants were read, outweighs the grants: `DENY`, with the receipt. An older refusal that newer grants speak against is `HOLD`: neither is taken on trust.
- When a change of the persona or of one of its sources was reported after the grants were read, or the whole org was reported as changed, the answer is `HOLD` until the org is read again.
- Sharing (which records a user can reach) is not metadata the map reads.

**Behaviour.** `brain behaviour` gives three lists that are never mixed. `may_run` comes from metadata and is labelled `CANDIDATE`. `ran` holds only what was observed in the named run (`OBSERVED`), with the receipt; work that started later under its own id is tied to the run that started it. `failed_assertions` are the assertions that failed in that run. A draft, a flow with no active version and an element no connector leads to are under `does_not_run`, never under `may_run`. With `--steps <KEY>` the acceptance criteria of a ticket are joined to all three; a candidate that was also observed is a `SUPPORTED_CAUSE`, which is support and not proof. Tests are listed with `coverage: NOT_MEASURED`: a test that names a class or saves a record says where to look, nothing more.

Observations are written by `recordObservation` and `observeTestRun` in `engine/lib/snapshots.js` (a component ran, an assertion failed or passed, an access was refused). The engine has no reader for debug logs in this version: something else has to record what it saw.

In the control panel (`orgtomo ui`), the **Org map** view shows the same answers as pictures: a component with what points at it and what it points at, the save order of an object, and the coverage table.

## What runs when a record is saved

`runs-on` places the org's components into the steps Salesforce publishes in the Apex Developer Guide ("Triggers and Order of Execution"): before-save flows, before triggers, validation rules, duplicate rules, after triggers, assignment, auto-response and workflow rules, escalation rules, processes, after-save flows, entitlement processes, roll-up summaries on the parent, and work that starts after the commit.

Read it with these rules:

- **Three lists, never mixed.** `steps` holds what runs: only components that are active. `components` counts those and nothing else. What is configured for the event and switched off is in `does_not_run`, each with its step and the reason (`its status is Draft`, `it is not active`); `not_running` counts them. What has no stated status is in `not_known` (`status_not_known` counts them): it is not said to run, and it is not said not to.
- **What "active" means.** A flow runs when its status is `Active`; `Draft`, `InvalidDraft` and `Obsolete` do not run. A flow file with no status is not known. A trigger runs when its `-meta.xml` says `Active`; `Inactive` and `Deleted` do not, and a trigger with no meta file is not known. A validation rule, a duplicate rule and an entitlement process run when their file says they are active. Workflow, assignment, auto-response and escalation rules run when at least one of their rules is active. Nothing here is guessed: a status that no file states is "not known".
- **Order inside a step.** Flows follow the documented rule: trigger order 1 to 1,000 first, then flows with no value, then 1,001 to 2,000, ties by API name. When two active flows share a trigger order value the step says which one is first (`ties`, for example `A_Shipment_Order_FIRST`). Two triggers on one event, Process Builder, and two or more active flows with no trigger order value have **no** order the map can state. The step says so.
- **Next saves.** Each entry lists the other objects it saves, so you can follow the chain: `runs-on` for the next object.
- **A class is taken as a whole.** For a trigger, the answer includes its handler classes, three calls deep. The map does not know which method a caller uses, so a step can list more than one save really does. Check the method before stating it as fact.
- **Not covered.** The order for delete and undelete is not published. Approval processes, platform events and managed-package automation are not placed in steps.

## Snapshots of the org

A snapshot is what the org itself said during one refresh. It is an observed interval, not a moment: it has a start and an end.

```
orgtomo snapshot refresh <org>     read the org again and publish a new generation
orgtomo snapshot status [org]      the current snapshot, its gaps, and what is marked as possibly out of date
orgtomo snapshot inventory [org]   per metadata type: what was planned, listed, fetched and read
orgtomo snapshot inbox [org]       the change events, and what is dirty now
orgtomo snapshot poll <org>        a cheap look: did a flow version or a listing change?
orgtomo brain freshness <org> <Type:Name> ...
orgtomo brain timeline <org> <Type:Name | run id>
orgtomo brain versions <org> [Flow]
```

### The mirror is not your source tree

A refresh retrieves into `.orgtomo/snapshots/<org>/<snapshot id>/mirror/`, a small project folder of its own. It never writes into `source/<org>`, and it never reads from it. Your local edits cannot change what the org said, and a refresh cannot overwrite your edits.

`brain build` still builds the local map from `source/<org>`. Its check "is the local file the one the map was built from" is the same as in 0.3. In `brain freshness` it is called **localMatch**.

### One refresh, step by step

1. **Who answers.** The org is asked who it is, now. When the org name answers as another org or another user, the refresh **holds** (`HOLD_IDENTITY`) and nothing is read until a human confirms with `orgtomo human org-changed <org>`. Production is not contacted unless `safety.yaml` opens the read service.
2. **List.** Per metadata type of `brain.types` the org lists its components. Reports, dashboards and e-mail templates are listed folder by folder. The parts of an object are listed too, each kind on its own (fields, validation rules, record types, list views, compact layouts, buttons and links, field sets, business processes): only its own list can say that a part is gone, and its org id shows a rename.
3. **Fetch.** The first refresh, and a refresh with `--full`, retrieves every type. Later refreshes copy the mirror of the snapshot before and retrieve only what a list shows as new or changed, and what is marked dirty (a part of an object is read again with its object). Some things are read every time, because no list says when they changed: a standard object named in the configuration, the custom labels file, a member that `brain.types` names one by one and that no list holds, and a component an earlier snapshot got although its list did not hold it. These, and a component under a mark that its list does not hold, are asked for by name in calls of their own, so that a name the org does not know cannot fail the retrieve of a whole type. When the list of one kind of object part is refused, nobody can say which object changed, so every object is read again. Everything is read again in full when the readers changed, the API version changed, what the snapshot covers changed (`brain.types`, `brain.standard_objects`, `brain.exclude_folders`), or a namespace of the org changed (`REINVENTORY`; a namespace only counts as gone when every list came back whole).
4. **Flow versions.** The org is asked which version of each flow is active and which is the latest (see below).
5. **Build.** The mirror is read by the same readers as the local source tree. The graph of this generation is written next to the mirror.
6. **Check.** Flow versions are read once more. When they moved while the org was being read, the read is thrown away and done again, three times at most. After that the answer is `UNSTABLE` and the snapshot before stays current.
7. **Publish.** One commit in the workspace store: the new snapshot becomes the head, with its checkpoint; the snapshot before stays readable; marks that this read answered are cleared (see the inbox below); conclusions that rested on a flow whose active version changed are withdrawn. Before that the new snapshot is checked against what is on disk; one that fails the check is not published, and a refresh that publishes nothing does not count as a look at the org.

Until step 7 every question is answered from the snapshot before. A refresh that stops at any point leaves that snapshot in place; the next refresh throws the half-built one away.

The head only moves forward. A build that started earlier than the current head, a build that compared itself with an older head, a writer whose lease ran out, and a build that started before the org name changed its meaning are all refused at publication, and nothing changes. Two refreshes of one org cannot run at the same time: the second answers `busy`.

`brain.snapshots.keep` (3 by default) says how many generations keep their files. An older one keeps its row in the store and loses its mirror and graph.

### Inventory: what was covered

`orgtomo snapshot inventory` has one row per metadata type:

| Column | Meaning |
|---|---|
| `planned` | Components the refresh set out to read |
| `visible` | Components the org listed for the connected user. `null` when the listing failed: a count that is not known is never shown as zero |
| `retrieved` | Components whose files are in the mirror |
| `parsed` | Components a reader read without an error |
| `denied` | What the org refused: components when their names are known, otherwise folders or the type itself |
| `failed` | Folders, or the type, that failed for another reason; files a reader could not read |
| `not_supported` | 1 when the org does not offer this type at this API version |
| `unknown` | Components that are known by name and whose state could not be found out |
| `namespaces`, `api_version` | How many of the listed components belong to which namespace; the API version of the read |
| `reason`, `gaps` | Why the row is not complete, and each folder that was not read, by name |
| `pagination` | How many listing calls were made, and whether the listing is complete |

"Complete" is about the named scope only: the types in `brain.types`, the standard objects in `brain.standard_objects`, minus the folders in `brain.exclude_folders`.

A type that fails does not lose the others. A report folder the org refuses leaves Apex usable; the Report row is `partial`, and the gap has the folder's name. A row is also `partial` when the org listed components of the type and did not hand all of them out, when a retrieve failed for some of the type, and when a member that is named in `brain.types` did not come (the gap has the member's name).

### Nothing is deleted by silence

A component of the snapshot before that is missing now is one of three things:

| What happened | State | Label |
|---|---|---|
| The list of its type held it before, and that list, complete now, no longer holds it | `deleted`, kept as a tombstone that says which snapshot saw it last | `TOMBSTONE` |
| A complete listing holds the same org id under another name | the old name is a tombstone that points at the new name | `REINDEX_BOTH` |
| The listing was refused, failed or was cut, or the org lists it and does not hand it out | `restricted` or `unknown`. Not deleted | `RESTRICTED_NOT_DELETED`, `UNKNOWN` |
| The org's list never held it (it came with its object, or it was asked for by name), and it was not handed out this time | `unknown`. A list that never held it cannot say that it is gone | `UNKNOWN` |
| The configuration no longer asks for it (a type, a standard object or a folder was taken out) | not kept in the new snapshot; the timeline has `out_of_scope`. Not deleted | none |

For a report, a dashboard or an e-mail template the list is judged folder by folder: a folder that was read whole can say that one of its reports is gone while another folder is refused.

A restricted component stays in the map as a name, flagged `restricted`, with no links of its own: nothing is copied from an older snapshot to fill the hole. Questions that could be affected say so in `limits`. "Who uses this field" never ends in "nobody" because a reader was locked out.

A reference that pointed at a component with no file and now points at one that exists is reported as `RELINK`.

### Changes: the inbox

Everything that says "what the map holds may no longer be true" is written into an inbox as an event with an id, the binding of the org and a clock. In the same commit the components it names are marked **dirty**, with one step of what depends on them (read from the newest map). A card, an `explain` answer or `brain freshness` asked one moment later already says "this may be out of date".

A published snapshot clears a mark only when it answers it: the component was read again in that refresh, or a list that came back whole shows the org does not have it. A component the org did not hand out keeps its mark. A flow keeps its mark while the org did not say which of its versions is active. A deployment that was accepted keeps its mark (`PENDING`) until the job ends. What was marked because it depends on a changed component is cleared together with that component. A mark on the whole org is cleared when everything the configuration asks for, and the org offers, was read. A mark is matched to a component whatever its letter case. A mark on a tombstone is cleared only by a list that came back whole and still does not hold the component.

Where reading the org cannot answer, a person closes the mark by name with `orgtomo human checked <org> <Type:Name | *>`:

- something no snapshot reads: a persona, or a component of a type that is not in `brain.types`;
- a component the org was asked for again after the report and did not hand out (it is `unknown`, `restricted` or `deleted` in the current snapshot);
- the whole org (`*`), once a snapshot was taken after the report. What that snapshot could not read is named in its inventory.

The command does not close a mark on a component the current snapshot holds as present, and not a mark that is newer than the current snapshot: for those only `snapshot refresh` counts.

| Event kind | Written by | Marks |
|---|---|---|
| `local_save` | `snapshot poll` (it compares your files with the local map, without asking the org), or `snapshot change --kind local_save` | the local track only. What the org said is not touched. The mark is cleared when the local map is built again |
| `deploy_accepted` | `snapshot deploy-job`, while the job has not ended | the org's side, as `PENDING` |
| `deploy_ended` | `snapshot deploy-job`, once | the org's side, until it is read again |
| `human_confirmed` | `orgtomo human changed <org> ...` | the org's side |
| `admin_hint`, `tracking`, `org_refresh`, `reconcile` | `snapshot change --kind ...` | the org's side; with no component named, the whole org |
| `poll` | `snapshot poll` | what it found different. A poll that failed marks nothing |
| `access_changed` | `snapshot change --kind access_changed --ref Persona:<name>` | the persona; access answers for it are `HOLD` until a person closes the mark (`orgtomo human checked`) |
| `record_change` | any | nothing: a change of records says nothing about metadata |

An event that tells of a time before the current snapshot started reading changes nothing (`KEEP_NEWER`): the snapshot already holds what came later. The same event id written twice is one event.

Source tracking: the inbox takes `tracking` events. The engine itself does not ask the CLI for tracked changes in this version; it uses the listing and the flow versions (`snapshot poll`).

### Freshness

`orgtomo brain freshness <org> <Type:Name> ...` says per component:

| Field | Meaning |
|---|---|
| `localMatch` | The local file is the one the local map was built from. `null` when there is no local map |
| `parity` | The local file has the same content as the org had in the current snapshot: `MATCH`, `PARITY_HOLD` or `UNKNOWN`. For a flow, `MATCH` also needs the file to be the body of the version that runs |
| `verifiedAt` | The end of the read of the current snapshot. Only a published snapshot moves it |
| `liveCheckedAt` | When the org was last asked about this type with success and nothing differed. A failed look, silence and a look that found a difference do not count |
| `observedWindow` | From when to when the current snapshot was read |
| `activeVersionId`, `activeVersion`, `latestVersionId`, `latestVersion` | For a flow, as the snapshot saw them |
| `dirty` | Why it may be out of date, and since when |
| `semantic` | `STALE`, `PENDING`, `PARITY_HOLD`, `TOMBSTONE`, `RESTRICTED_NOT_DELETED`, or nothing when there is no warning |

When the org refuses for its request limit, the facts are `STALE` and the org is left alone for `brain.snapshots.backoff_minutes` (twice as long after each further refusal).

### Timeline

`orgtomo brain timeline <org> <Type:Name>` gives two lists. **structural**: the org or the files changed (added, changed, renamed, deleted, not handed out, the active version changed, a change event). **observed**: something was seen running or failing. An entry in one list is never proof for the other.

### Flow versions

A snapshot keeps, per flow, the active version and the latest version, each with its id, number, status, time of change, body and digest.

- `Flow:<name>` in a snapshot map stands for what runs. It only has the links of the **active** version. Its card says `ACTIVE_21`.
- A latest version that is not active is a component of its own, `FlowVersion:<name>@22`, flagged with its status (`draft`). `runs-on` never lists it in a step; it is under `does_not_run`. `explain` and `consumers` show what it does under "not active" (`DRAFT_ONLY`).
- A flow with no active version is `INACTIVE`: nothing of it runs, and it has no `runs_on` link.
- Which version the retrieved file is: a file whose status is Active is the active version. Otherwise it is the latest version when its status agrees with what the org says about the latest. Otherwise it is used for neither.
- When the retrieved file is not the active version, the org is asked for the body of the active version as data. When the org does not hand it out, the body is **unknown**: the flow has no links, an unknown says so, `runs-on` says that an active flow with an unknown body may run on the object, and `explain` answers `UNKNOWN`. The body of another version is never shown in its place.
- When another version becomes active, the timeline gets `active_version_changed` with `REVOKE_<old number>`, and the claims that rest on the flow are withdrawn (`engine/lib/claims.js`). When the body of the new active version is known, only claims that named the flow are withdrawn. When it is not known, the reach of the change is not known either, and every claim of the affected area is withdrawn.

In the local map (built from `source/<org>`) a flow has one body, the file. When that file says it is a draft or obsolete, its links are marked `not_active` and listed under "does not run".

### Interfaces for other parts of the engine

These are exported from `engine/lib/snapshots.js` and are meant to stay as they are.

| Function | Returns |
|---|---|
| `currentSnapshot(root, orgName)` | The current snapshot, or `null`: `id`, `seq`, `org_id`, `binding`, `api_version`, `parser_rev`, `started_at`, `ended_at`, `verified_at`, `observed_window`, `mode`, `parent`, `counts`, `coverage`, `namespaces`, `graph_file`, `mirror`, `checkpoint` |
| `freshness(root, cfg, orgName, refs)` | `verifiedAt`, `liveCheckedAt`, `observedWindow`, `lastScan`, and per component `localMatch`, `parity`, `liveCheckedAt`, the active and latest flow version ids, `dirty` (reason, since, track), `semantic` |
| `timeline(root, orgName, refOrRun)` | `{ structural: [...], observed: [...] }` for a component or a run id |
| `recordChange(root, cfg, orgName, event)` | Writes `{ id?, kind, refs?, source?, clock?, payload?, ok? }` into the inbox and returns `{ id, status, semantic?, dirty: [...] }` |
| `inventory(root, orgName, { snapshot? })` | `{ snapshot, complete, types: [...], gaps: [...] }` |

Also exported: `refreshSnapshot`, `pollChanges`, `deployJob`, `flowVersions`, `listSnapshots`, `recordObservation`, `observeTestRun`, `listChanges`, `dirtyNow`, `settleChange` (a person closes a mark on something no snapshot reads), and for a caller that needs the two steps apart `stageSnapshot` and `publishSnapshot` (the object `stageSnapshot` returns is handed to `publishSnapshot` as it is; it also says which marks the read answers).

Every question of `engine/lib/graph/query.js`, `explain.js`, `access.js` and `behaviour.js` takes `{ snapshot: 'head' | 'previous' | <snapshot id> }`.

## Health

The map checks itself after every build. Each check has its own numbers. There is no single score, because a good area must not hide a weak one. A check that could not run says "not run" and why.

| Check | What it does |
|---|---|
| Everything retrieved was read | Files that no reader could read; files of types the map does not know; types where the org holds more than was retrieved. |
| Links point at components that exist | Targets that are standard (no file to check), managed, or custom but missing from the source. |
| The org's own dependency data agrees | How many links both witnesses see, how many only the org lists, how many only the source shows. |
| The retrieved flow version is the active one | Flows mapped from a version that is not running. |
| A sample of links, opened again | A sample of links is checked against the cited file and line. |
| The built order matches a real save | Not automated in this version. |

## Limits

- The graph needs Node 22.16 or newer. On an older Node the Brain notes are still built and the graph is skipped with a clear message.
- Apex is read by a token reader, not by a full compiler. It follows the declared type of a variable from its declaration to the end of its block, of a class field (also behind `this.`, and per class when an inner class has a field of the same name), of a parameter, and of `value` inside a property setter. A local hides a field of the same name. A field reached through an index (`rows[0].Status`), through `get()` on a list or a map of records, through a cast to an object, or through the trigger records is linked. A field on the result of another call, or on a name the file does not declare (a field of a parent class), is not linked: it is written down as an unknown with its line. A standard name used as a list (`acc.Contacts.size()`, a for-each over `acc.Contacts`, `List<Contact> cs = acc.Contacts`) is taken as a child relationship and not linked; used in another way it can be read as a field that does not exist.
- "A save follows" is judged inside one method (for a property: inside one `get` or `set` block), per variable as it was declared: two variables with the same name in two blocks are two records. Records are tied in two ways, and a tie counts from the place it was made. **The same record**: `Case a = b;`, a loop variable and the list it walks. **In a list**: a record that was added to a list or a map, or taken out of one with an index. A save of the list saves the record; a save of the record does not save the rest of the list; a record that joins the list after the save is not saved by it; the key of a map is not in the map; a list that is emptied forgets what it held. A variable that is given another record starts again; when that happens inside a branch or a loop, a later save of the variable still counts for what was set before the branch. A save of one entry (`update rows[0]`), of a path (`update acc.Contacts`) or of an expression (`update (a ? b : c)`) is not tied to any assignment. `merge` saves the master record only; `undelete` saves no assigned value. A save counts when it comes after the assignment in the text of the method: an assignment in one branch and a save in the other is still `MAY_WRITE`, and an assignment after the save inside a loop is `ASSIGNS`. One step across files is followed: a before trigger that hands `Trigger.new` to a class method upgrades the assignments on that one parameter of that one method. In a trigger that runs before and after, an assignment in the after part is `ASSIGNS`. A record that is handed on further, returned, or saved in another method is `ASSIGNS` with a note. A ternary and a `switch` are not read as conditions.
- A file that ends inside a text in quotes, a comment or a query, or before its last block is closed, was cut off: what is there is read, and the file gets the unknown `cut_off`.
- In a query, a bind (`:name`, `:record.Field`, `:new Set<Id>(ids)`) is Apex, not a field of the queried object; a field read through a record in a simple bind is linked, a bind expression that works on records is an unknown. `TYPEOF` and `FIELDS()` are unknowns. Dates, times and date words (`LAST_N_DAYS:30`) are not fields.
- A child relationship in a query is resolved when its lookup field is in the source (with its relationship name). A standard child relationship (`Contacts` on Account) is an unknown.
- A call through an interface lists every implementing class as a candidate. A call on a value returned by another call is not followed.
- In a flow formula only `$Record` paths, record variables and globals such as `$Setup` are followed. Other names there are flow resources. A flow file with no connectors is read without paths: every element counts as reachable, and an assignment to a record variable that some element saves is `MAY_WRITE` with the unknown `flow_paths` (the order is not known). In a flow with connectors (also when only its start leads nowhere: then no step runs), a record variable counts as saved only when an element that saves the whole variable can be reached from the assignment. A record that is added to a collection is saved when the order is: assignment, then the Add, then the save of the collection. The item of a loop is a new record behind the loop element, so a save that is only reached through the loop does not count for it. An update element that sets fields of its own saves those fields, not what was assigned to the variable before.
- Profiles, reports, dashboards and e-mail templates are not retrieved by default: add them to `brain.types`. In a report, only columns written as `Object.Field` or `Object$Field` are read as fields; formulas inside a report are not read.
- Access answers are about fields and objects. Sharing, record types and assignments are not read.
- The engine has no reader for debug logs. "What ran" is what something else recorded as an observation.
- Snapshots were tested against the stand-in CLI only. See [VERIFICATION.md](VERIFICATION.md) for what that leaves open on a real org.
- The dependency API is Beta and incomplete, and off by default. "Only in the source" is expected to be a large number.

Limits in numbers:

| What | Limit |
|---|---|
| Places kept per link | The first 6; the link says how often it was seen |
| `impact` | 4 levels at most (default 2), 400 components per level; the answer says how many were left out. A component that is switched off is still listed, because a change touches it. It has `not_running: true`, the label `DRAFT_ONLY` or `INACTIVE` and the reason; the label its link would have is in `would_be`. One whose status nobody stated has `status_not_known: true` and the label `UNKNOWN`. Neither is ever labelled `RUNS_ON` |
| `find` | Ranks the exact name first, then up to 4,000 other matches; the answer gives the total |
| `links` | 500 links in one answer; `total` says how many the map holds, `--offset n` reads on |
| `consumers` | 200 links by default, 1,000 with `--limit`. `held` is how many the map holds, `read` how many are in the answer. When there are more, `truncated` is true, `limits` has a `PARTIAL` row with the numbers, and `total` counts the part that was read |
| `orgtomo ask`, the benchmark | Read every link (`linksAll`, `consumersAll` in `engine/lib/graph`), up to 5,000 for one component. Above that the answer says how many there are and how many it read |
| `runs-on` | Follows a trigger's calls 3 levels deep, 60 classes at most |
| Self-check "a sample of links" | 200 links by default. A link holds when its target is named on the cited line, or within 30 lines below it (80 for XML: inside the same element), or when the line shows the operation and the target comes from the variable's declared type |
