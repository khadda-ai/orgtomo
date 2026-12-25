// One vocabulary for what the org map says. The readers, the questions, the
// snapshot store and the tests all use these labels, so that "may write" means
// the same thing everywhere.
//
// A link in the graph keeps its coarse kind (reads, writes, dml, calls, ...).
// The label says more exactly what was seen. A label never says more than the
// reader could see: static analysis finds what MAY happen, never what DID.
//
// The labels are in six groups:
//   LINK      what one component does with another, as read from metadata
//   LIMIT     why an answer is not complete, or why there is no link
//   VERSION   which version of a flow, and what a change of version means
//   ACCESS    what a persona may do, as far as the retrieved grants show
//   CHANGE    what a difference between two snapshots means for a component
//   RUN       what is known about something running: seen, or only possible

/** @type {Record<string, {group: string, means: string}>} */
export const SEMANTICS = Object.freeze({
  // ---- LINK
  READS: { group: 'LINK', means: 'Uses the value of a field: the right side of an assignment, a condition, a formula, a merge field.' },
  READS_PARENT: { group: 'LINK', means: 'Reads a field of another record, reached through a lookup or master-detail relationship.' },
  QUERIES: { group: 'LINK', means: 'Selects records of an object, or a field named in a query.' },
  QUERIES_CHILD: { group: 'LINK', means: 'Selects the child records of an object through a child relationship inside a query.' },
  ASSIGNS: { group: 'LINK', means: 'Sets a value in memory. No save of that record was seen, so nothing is known to reach the database.' },
  MAY_WRITE: { group: 'LINK', means: 'Sets a value that can reach the database: a save of the record follows, or the record is the one being saved (before-save).' },
  MAY_PERSIST: { group: 'LINK', means: 'Saves records of an object (insert, update, upsert). Whether the branch runs is not known from the source.' },
  MAY_DELETE: { group: 'LINK', means: 'Deletes records of an object. Whether the branch runs is not known from the source.' },
  CALLS: { group: 'LINK', means: 'Runs another component: a class, a subflow, an invocable action.' },
  CALL_CANDIDATE: { group: 'LINK', means: 'One of several components a call can reach (an interface or a virtual class has more than one implementation).' },
  SCHEDULES: { group: 'LINK', means: 'Starts work that runs later, outside the transaction: a queueable, a batch, a scheduled job, a future method, an asynchronous or scheduled flow path.' },
  DISPLAYS: { group: 'LINK', means: 'Shows a field to a person: a layout, a Lightning page, a list view, a report column.' },
  REFERENCES: { group: 'LINK', means: 'Names a component without saying what it does with it: an import, a type, a schema token.' },
  INDIRECT: { group: 'LINK', means: 'Reaches the component only through another one (a dashboard through its report).' },
  GRANT_CANDIDATE: { group: 'LINK', means: 'A permission set or profile holds this grant. Who has it depends on assignments, which are not metadata.' },
  GUARDED_BY: { group: 'LINK', means: 'Runs only when a switch says so: a custom metadata record, a custom setting or a custom permission.' },
  RUNS_ON: { group: 'LINK', means: 'Is started by a save of records of this object.' },
  TEST_REFERENCE: { group: 'LINK', means: 'A test names or calls the component. This is not coverage: no run was measured.' },
  TEST_CANDIDATE: { group: 'LINK', means: 'A test saves records of the object this runs on, so it may start it. This is not coverage.' },
  STRUCTURE: { group: 'LINK', means: 'Part of, instance of, extends, implements or includes: how components are put together.' },
  // ---- LIMIT
  NO_STATIC_EDGE: { group: 'LIMIT', means: 'The source was read completely and holds no link. This is not proof that nothing uses it.' },
  UNKNOWN: { group: 'LIMIT', means: 'The answer cannot be known from what was read: a name built at run time, a body that was not retrieved, a consumer outside the org.' },
  RESTRICTED: { group: 'LIMIT', means: 'The org does not show this to the connected user: a managed package body, or something the user may not read.' },
  PARTIAL: { group: 'LIMIT', means: 'Only a part was read: a folder was refused or left out, or an answer was cut.' },
  NOT_SCANNED: { group: 'LIMIT', means: 'This kind of metadata is switched off in the configuration, so it was not looked at.' },
  STALE: { group: 'LIMIT', means: 'The fact was true when it was read and could not be checked again since.' },
  CYCLE_TRUNCATED: { group: 'LIMIT', means: 'Following the links came back to a component already visited. The walk stopped there.' },
  SEPARATE_NODES: { group: 'LIMIT', means: 'Two components share a name and are still different things: another object, or another namespace.' },
  // ---- VERSION
  ACTIVE: { group: 'VERSION', means: 'The version that runs. Written with its number: ACTIVE_21.' },
  DRAFT_ONLY: { group: 'VERSION', means: 'Only a version that is not active does this. Nothing that runs does.' },
  INACTIVE: { group: 'VERSION', means: 'The component is switched off: a flow with no active version, a validation rule, a trigger or a rule set that is not active. Nothing of it runs.' },
  REVOKE: { group: 'VERSION', means: 'Another version became active. Conclusions that rested on the old one are withdrawn. Written with the old number: REVOKE_21.' },
  HOLD_IDENTITY: { group: 'VERSION', means: 'The org name now answers as another org or another user. Nothing is refreshed until a human confirms.' },
  KEEP_NEWER: { group: 'VERSION', means: 'Something older arrived late. The newer fact stays.' },
  PENDING: { group: 'VERSION', means: 'A deployment was accepted and has not ended. What the org holds is not known yet.' },
  PARITY_HOLD: { group: 'VERSION', means: 'The local file and the version in the org have the same name and different content.' },
  NAME_ORDER: { group: 'VERSION', means: 'Two flows have the same trigger order value. They run in the order of their API names. Written with the first one: A_FIRST.' },
  // ---- ACCESS
  ALLOW: { group: 'ACCESS', means: 'The grants that were read give this access.' },
  DENY: { group: 'ACCESS', means: 'The grants were read completely and do not give this access, or the org refused it when it was tried.' },
  CHECK_OTHER_GRANTS: { group: 'ACCESS', means: 'One source takes the access away. Another permission set, group or the profile can still give it.' },
  HOLD: { group: 'ACCESS', means: 'The basis of the answer is no longer valid. Read it again before relying on it.' },
  // ---- CHANGE
  REINDEX_BOTH: { group: 'CHANGE', means: 'A component was renamed. The old name and the new name are both read again, with everything that points at them.' },
  RESTRICTED_NOT_DELETED: { group: 'CHANGE', means: 'The org no longer lists it, and the listing was refused or incomplete. It is not counted as deleted.' },
  TOMBSTONE: { group: 'CHANGE', means: 'A complete listing no longer holds it. It is recorded as deleted, with the snapshot that saw it last.' },
  RELINK: { group: 'CHANGE', means: 'A reference that pointed at nothing now points at a component that exists.' },
  REINVENTORY: { group: 'CHANGE', means: 'A namespace changed. Differences are not trusted one by one: everything is listed and read again.' },
  // ---- RUN
  CANDIDATE: { group: 'RUN', means: 'Metadata says it can run here. Nobody saw it run.' },
  OBSERVED: { group: 'RUN', means: 'It was seen running, in a named run, by something that recorded it.' },
  NOT_OBSERVED: { group: 'RUN', means: 'It was not seen in the named run, or no run was named. That is not proof that it did not run.' },
  SUPPORTED_CAUSE: { group: 'RUN', means: 'It can run here and it was seen in the run. This supports it as a cause; it does not prove it.' },
  NOT_MEASURED: { group: 'RUN', means: 'Coverage was not measured. A test that names a class or saves a record says where to look, nothing more.' },
});

/** Every label, as a constant: S.READS === 'READS'. */
export const S = Object.freeze(Object.fromEntries(Object.keys(SEMANTICS).map((k) => [k, k])));

/** The label for "version n is the one that runs". */
export const activeLabel = (n) => `${S.ACTIVE}_${n}`;
/** The label for "conclusions that rested on version n are withdrawn". */
export const revokeLabel = (n) => `${S.REVOKE}_${n}`;
/** The label for "this flow runs first among flows with the same trigger order". */
export const firstLabel = (name) => `${name}_FIRST`;

/** True for a label of the vocabulary, the numbered and named forms included. */
export const isSemantic = (label) => Object.hasOwn(SEMANTICS, label) || /^(ACTIVE|REVOKE)_\d+$/.test(String(label)) || /^[A-Za-z][A-Za-z0-9_]*_FIRST$/.test(String(label));

/** The coarse kind of a link, and the label a reader gives when it knows nothing more. */
const KIND_DEFAULT = {
  reads: S.READS, writes: S.ASSIGNS, queries: S.QUERIES, dml: S.MAY_PERSIST, calls: S.CALLS, enqueues: S.SCHEDULES,
  runs_on: S.RUNS_ON, shows: S.DISPLAYS, grants: S.GRANT_CANDIDATE, mutes: S.CHECK_OTHER_GRANTS, withholds: S.CHECK_OTHER_GRANTS, tests: S.TEST_REFERENCE, guarded_by: S.GUARDED_BY,
  refers: S.REFERENCES, uses: S.REFERENCES, lookup: S.REFERENCES,
  includes: S.STRUCTURE, extends: S.STRUCTURE, implements: S.STRUCTURE, instance_of: S.STRUCTURE, part_of: S.STRUCTURE, version_of: S.STRUCTURE,
};
/**
 * The label of a link when its reader gave none.
 * A plain "writes" is only an assignment: a reader must say MAY_WRITE itself, when it saw the save.
 */
export const defaultSemantic = (kind) => KIND_DEFAULT[kind] || S.REFERENCES;

/** When one link was seen in several places, the label of the link is the strongest one seen. */
const STRENGTH = [S.MAY_PERSIST, S.MAY_DELETE, S.MAY_WRITE, S.ASSIGNS, S.QUERIES_CHILD, S.QUERIES, S.READS_PARENT, S.READS, S.GUARDED_BY, S.SCHEDULES, S.CALLS, S.CALL_CANDIDATE, S.DISPLAYS,
  S.GRANT_CANDIDATE, S.RUNS_ON, S.TEST_REFERENCE, S.TEST_CANDIDATE, S.INDIRECT, S.STRUCTURE, S.REFERENCES];
export const strongest = (labels) => { const have = [...new Set(labels.filter(Boolean))]; return have.sort((a, b) => (STRENGTH.indexOf(a) + 1 || 99) - (STRENGTH.indexOf(b) + 1 || 99))[0] || null; };

/** Labels that say "something is done to the database". A comment, a string or a run-time name never gets one of these. */
export const DEFINITE_WRITES = Object.freeze([S.MAY_WRITE, S.MAY_PERSIST, S.MAY_DELETE]);
/** Labels that mean "this answer is not complete". */
export const LIMITS = Object.freeze(Object.keys(SEMANTICS).filter((k) => SEMANTICS[k].group === 'LIMIT'));

/** The vocabulary as rows, for the documentation and for a command that prints it. */
export const describeSemantics = () => Object.entries(SEMANTICS).map(([label, v]) => ({ label, group: v.group, means: v.means }));
