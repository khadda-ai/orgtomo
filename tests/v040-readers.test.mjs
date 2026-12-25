// The readers of the org map and the questions built on them: what Apex, flows,
// pages, reports and permission sets say about a field, with the exact label
// of every link, and an honest label where there is none.
//
// One invented org (tests/fixtures/graph-cases/freight.mjs) is built once and
// asked many small questions. Each test holds one situation.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeWorkspace, cleanup, HERE } from './helpers.mjs';
import { FREIGHT, writeTree, lineIn, flow, customObject, field, apex, rule, permissionSet, fieldPermission, objectPermission } from './fixtures/graph-cases/freight.mjs';
import * as B from '../engine/lib/brain.js';
import * as G from '../engine/lib/graph/query.js';
import { explain, consumers, consumersAll, trace, sameName } from '../engine/lib/graph/explain.js';
import { fieldAccess, groupAccess } from '../engine/lib/graph/access.js';
import { behaviour } from '../engine/lib/graph/behaviour.js';
import { recordObservation, recordChange } from '../engine/lib/snapshots.js';
import { analyzeApex } from '../engine/lib/graph/apex.js';
import { parseXml } from '../engine/lib/xml.js';
import { analyzeFlow, flowTreeFromMetadata } from '../engine/lib/graph/flow.js';
import { verifyGraph } from '../engine/lib/graph/verify.js';
import { lanesSvg } from '../engine/lib/graph/svg.js';
import { S, SEMANTICS, DEFINITE_WRITES, isSemantic, firstLabel, defaultSemantic } from '../engine/lib/graph/semantics.js';

const SRC = 'source/dev/force-app/main/default';
let shared = null;
/** The invented org, built once from its local source tree. */
function org() {
  if (shared) return shared;
  const ws = makeWorkspace({ overrides: { pipeline: { brain: { exclude_folders: ['Finance_Private'] } } } });
  writeTree(path.join(ws.root, SRC), FREIGHT);
  ws.built = B.buildBrain(ws.root, ws.cfg, 'dev');
  shared = ws;
  return ws;
}
after(() => { if (shared) cleanup(shared); });

const linksOut = (ref, kind) => G.links(org().root, 'dev', ref, { dir: 'out', kind, limit: 200 }).items;
const link = (src, kind, dst) => linksOut(src, kind).find((i) => i.dst === dst);
/** The places one link was seen, each with its own label. */
const proofs = (src, kind, dst) => link(src, kind, dst)?.proofs || [];
const ask = (src, dst) => explain(org().root, 'dev', src, dst);
const cls = (name) => `classes/${name}.cls`;
/** A reader context for a single file, when no org is needed. */
const ctxOf = (objects = {}, classes = {}) => ({ self: 'A', object: (n) => objects[String(n).toLowerCase()] || null, field: (o, n) => (/__r$/i.test(n) ? null : { name: n, known: true }), target: () => null, cls: (n) => classes[String(n).toLowerCase()] || null, fieldOwners: () => [], has: () => false });

/** One Apex file read on its own. Every link as one line: "kind Object.Field LABEL". */
const CASES = { case: 'Case', account: 'Account', contact: 'Contact', shipment__c: 'Shipment__c', task: 'Task', user: 'User' };
const read = (src, { self = 'A', classes = {} } = {}) => analyzeApex(src, { ...ctxOf(CASES, classes), self });
const inClass = (body) => `public class A {\n${body}\n}`;
const short = (e) => `${e.kind} ${e.dst.replace(/^(CustomField|CustomObject|ApexClass):/, '')} ${e.semantic}`;
const of = (r, ...kinds) => r.edges.filter((e) => kinds.includes(e.kind)).map(short);
/** A small org of its own, for a situation the shared org does not hold. */
function smallOrg(files, fn) {
  const ws = makeWorkspace();
  try { writeTree(path.join(ws.root, SRC), files); B.buildBrain(ws.root, ws.cfg, 'dev'); return fn(ws); } finally { cleanup(ws); }
}

// ------------------------------------------------------------------ the vocabulary

test('vocabulary: one list of labels, each with a plain meaning, used by every link of the map', () => {
  assert.ok(Object.keys(SEMANTICS).length >= 40);
  for (const [label, v] of Object.entries(SEMANTICS)) { assert.ok(['LINK', 'LIMIT', 'VERSION', 'ACCESS', 'CHANGE', 'RUN'].includes(v.group), label); assert.ok(v.means.length > 20, label); assert.ok(isSemantic(label)); }
  assert.ok(isSemantic('ACTIVE_21') && isSemantic('REVOKE_3') && isSemantic(firstLabel('Some_Flow')) && !isSemantic('MAYBE'));
  assert.equal(defaultSemantic('writes'), S.ASSIGNS, 'a write is only an assignment until a reader has seen the save');
  const { root } = org();
  const g = G.graphSummary(root, 'dev');
  for (const label of Object.keys(g.by_semantic)) assert.ok(isSemantic(label), `${label} is not in the vocabulary`);
  assert.equal(Object.values(g.by_semantic).reduce((a, b) => a + b, 0), g.edges, 'every link has a label');
});

// ------------------------------------------------------------------ Apex: which record a save belongs to

test('apex: a save counts for the record it names, not for another variable that has the same name', () => {
  // two blocks, each with its own "c": only the second one is saved
  assert.deepEqual(of(read(inClass(`void f(Boolean a) { if (a) { Case c = new Case(); c.Status = 'x'; } if (!a) { Case c = [SELECT Id FROM Case LIMIT 1]; update c; } }`)), 'writes'), ['writes Case.Status ASSIGNS']);
  // a field of the class and a local of another object
  assert.deepEqual(of(read(inClass(`Account c;\nvoid f() { c.Name = 'n'; if (true) { Case c = new Case(); update c; } }`)), 'writes', 'dml'), ['writes Account.Name ASSIGNS', 'dml Case MAY_PERSIST']);
  // another list with the name of the first one
  assert.deepEqual(of(read(inClass(`void f(List<Case> rows) { for (Case c : rows) { c.Status = 'x'; } { List<Account> rows = new List<Account>(); update rows; } }`)), 'writes'), ['writes Case.Status ASSIGNS']);
  // the variable is given another record before the save: what was set on the first record is not saved
  assert.deepEqual(of(read(inClass(`void f(Case other) { Case c = new Case(); c.Status = 'x'; c = other; update c; }`)), 'writes'), ['writes Case.Status ASSIGNS']);
  // a list that was emptied does not hold the record any more
  assert.deepEqual(of(read(inClass(`void f(Case a) { List<Case> rows = new List<Case>(); a.Status = 'x'; rows.add(a); rows.clear(); update rows; }`)), 'writes'), ['writes Case.Status ASSIGNS']);
  // the get block and the set block of a property are two pieces of code
  const prop = read(inClass(`public Case rec { get { rec.Status = 'x'; return rec; } set { rec = value; update rec; } }`));
  assert.deepEqual(of(prop, 'writes', 'dml'), ['writes Case.Status ASSIGNS', 'dml Case MAY_PERSIST']);
  assert.deepEqual(prop.unknowns, [], 'the value a setter gets has the type of the property');
  // a new record inside a before trigger is not the record the trigger is saving
  const trg = read(`trigger T on Case (before insert) {\n  for (Case c : Trigger.new) { c.Origin = 'Web'; }\n  for (Account a : [SELECT Id FROM Account]) { Case c = new Case(); c.Status = 'New'; }\n}`, { self: 'T' });
  assert.deepEqual(of(trg, 'writes'), ['writes Case.Origin MAY_WRITE', 'writes Case.Status ASSIGNS']);
  // the records of the trigger stay the records of the trigger behind a cast and behind an index
  const cast = read(`trigger T on Case (before update) {\n  for (Case c : (List<Case>) Trigger.new) { c.Status = 'x'; }\n  Case first = Trigger.new[0];\n  first.Origin = 'o';\n  Trigger.newMap.get(first.Id).Reason = 'r';\n}`, { self: 'T' });
  assert.deepEqual(of(cast, 'writes'), ['writes Case.Status MAY_WRITE', 'writes Case.Origin MAY_WRITE', 'writes Case.Reason MAY_WRITE']);
});

test('apex: a record in a list is saved with the list; the rest of the list is not saved with the record', () => {
  const writes = (body, opts) => of(read(inClass(body), opts), 'writes');
  // two records in one list: a save of one of them does not save the other
  assert.deepEqual(writes(`void f(Case a, Case b) { List<Case> rows = new List<Case>(); rows.add(a); rows.add(b); a.Status = 'x'; update b; }`), ['writes Case.Status ASSIGNS']);
  // the records of list b were put into list a: a save of b does not save what else is in a
  assert.deepEqual(writes(`void f(List<Case> a, List<Case> b) { for (Case c : a) { c.Status = 'x'; } a.addAll(b); update b; }`), ['writes Case.Status ASSIGNS']);
  // the record joins the list after the list was saved
  assert.deepEqual(writes(`void f(List<Case> rows) { Case c = new Case(); c.Status = 'x'; update rows; rows.add(c); }`), ['writes Case.Status ASSIGNS']);
  // a save of one entry of a list, and the reader does not know which
  assert.deepEqual(writes(`void f(List<Case> rows, Case z) { z.Status = 'x'; rows.add(z); update rows[0]; }`), ['writes Case.Status ASSIGNS']);
  // one entry taken out of a list: a save of it saves it, not what was set on another entry
  assert.deepEqual(writes(`void f(List<Case> rows) { Case first = rows[0]; rows[1].Status = 'x'; first.Reason = 'r'; update first; }`), ['writes Case.Status ASSIGNS', 'writes Case.Reason MAY_WRITE']);
  // saves that do carry the assignment: put into the list before the save; every record of the list saved one by one
  assert.deepEqual(writes(`void f(Case a) { List<Case> rows = new List<Case>(); a.Status = 'x'; rows.add(a); update rows; }`), ['writes Case.Status MAY_WRITE']);
  assert.deepEqual(writes(`void f(Case a) { List<Case> rows = new List<Case>(); a.Status = 'x'; rows.add(a); for (Case c : rows) update c; }`), ['writes Case.Status MAY_WRITE']);
  // records created inside a list that is saved or kept
  assert.deepEqual(writes(`void f() { insert new List<Case>{ new Case(Status = 'x'), new Case(Origin = 'y') }; }`), ['writes Case.Status MAY_WRITE', 'writes Case.Origin MAY_WRITE']);
  assert.deepEqual(writes(`void f() { Database.insert(new List<Case>{ new Case(Reason = 'r') }, false); List<Case> rows = new List<Case>{ new Case(Type = 't') }; upsert rows; }`), ['writes Case.Reason MAY_WRITE', 'writes Case.Type MAY_WRITE']);
  assert.deepEqual(writes(`void f(Boolean t, Case o) { Case c = t ? new Case(Status = 'x') : o; insert c; }`), ['writes Case.Status MAY_WRITE']);
  // the second name of one declaration is tied to its own value
  assert.deepEqual(writes(`void f(Case x, Case y) { Case a = x, d = y; d.Status = 's'; update y; }`), ['writes Case.Status MAY_WRITE']);
  // a variable that is given another record inside a branch may still hold the first one when it is saved
  assert.deepEqual(writes(`void f(Case other, Boolean t) { Case c = new Case(); c.Status = 'x'; if (t) { c = other; } update c; }`), ['writes Case.Status MAY_WRITE']);
  // ... and that says nothing about a save of the other record
  assert.deepEqual(writes(`void f(Case other, Boolean t) { Case c = new Case(); c.Status = 'x'; if (t) { c = other; } update other; }`), ['writes Case.Status ASSIGNS']);
  // merge saves the master record, not the one that is merged into it; undelete saves no assigned value
  assert.deepEqual(writes(`void f(Case master, Case dup) { dup.Subject = 's'; master.Status = 'x'; merge master dup; }`), ['writes Case.Subject ASSIGNS', 'writes Case.Status MAY_WRITE']);
  assert.deepEqual(writes(`void f(Case c) { c.Status = 'x'; undelete c; }`), ['writes Case.Status ASSIGNS']);
  // the "after" part of a trigger that also runs before: the records are read-only there
  const both = read(`trigger T on Case (before update, after update) {\n  if (Trigger.isBefore) { for (Case c : Trigger.new) c.Status = 'x'; } else { for (Case c : Trigger.new) c.Origin = 'y'; }\n}`, { self: 'T' });
  assert.deepEqual(of(both, 'writes'), ['writes Case.Status MAY_WRITE', 'writes Case.Origin ASSIGNS']);
  // a long method is read in well under a second: 6,000 names for one record, each set and put into one list
  let long = 'void f(List<Case> rows, Case c0) {\n';
  for (let k = 1; k <= 6000; k++) long += `Case c${k} = c${k - 1}; c${k}.Status = 'x'; rows.add(c${k});\n`;
  const t0 = Date.now();
  const big = read(inClass(`${long}update rows; }`));
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.deepEqual([...new Set(of(big, 'writes'))], ['writes Case.Status MAY_WRITE']);
});

test('apex: a save is read as the whole expression it names', () => {
  // the children are saved, not the parent
  const kids = read(inClass(`void f() { Account acc = [SELECT Id FROM Account LIMIT 1]; acc.Name = 'x'; update acc.Contacts; }`));
  assert.deepEqual(of(kids, 'writes', 'dml'), ['writes Account.Name ASSIGNS']);
  assert.deepEqual(kids.unknowns.map((u) => u.kind), ['dml_target'], 'which records are saved is not worked out, and that is said');
  assert.ok(!kids.edges.some((e) => e.dst === 'CustomField:Account.Contacts'), 'the path in a save statement is not a field');
  const rel = read(inClass(`void f(Case c) { c.Status = 'x'; Database.update(c.Account); }`));
  assert.deepEqual([of(rel, 'writes', 'dml'), rel.unknowns.map((u) => u.kind)], [['writes Case.Status ASSIGNS'], ['dml_target']]);
  // a delete of a query with a child query deletes the outer object
  assert.deepEqual(of(read(inClass(`void f() { delete [SELECT Id, (SELECT Id FROM Contacts) FROM Account WHERE Name = 'x']; }`)), 'dml'), ['dml Account MAY_DELETE']);
  // the key of a map is not one of the records the map holds
  const map = read(inClass(`void f(Account acc, List<Contact> rows) { Map<Id, Contact> byAccount = new Map<Id, Contact>(); acc.Name = 'never saved';\n for (Contact k : rows) { k.Title = 'saved'; byAccount.put(acc.Id, k); }\n update byAccount.values(); }`));
  assert.deepEqual(of(map, 'writes', 'dml'), ['writes Account.Name ASSIGNS', 'writes Contact.Title MAY_WRITE', 'dml Contact MAY_PERSIST']);
  // saves that do follow are seen: a record created inside add(), a list written in place, "as user", an entry of a list, this.field
  assert.deepEqual(of(read(inClass(`void f() { List<Case> rows = new List<Case>(); rows.add(new Case(Status = 'x')); insert rows; }`)), 'writes'), ['writes Case.Status MAY_WRITE']);
  assert.deepEqual(of(read(inClass(`void f(Case c) { c.Status = 'x'; update new List<Case>{ c }; }`)), 'writes', 'dml'), ['writes Case.Status MAY_WRITE', 'dml Case MAY_PERSIST']);
  const asUser = read(inClass(`void f() { Case c = new Case(); c.Status = 'x'; insert as user c; }`));
  assert.deepEqual([of(asUser, 'writes', 'dml'), asUser.unknowns], [['writes Case.Status MAY_WRITE', 'dml Case MAY_PERSIST'], []]);
  assert.deepEqual(of(read(inClass(`void f(List<Case> rows) { rows[0].Reason = 'r'; rows.get(1).Origin = 'o'; update rows; }`)), 'writes'), ['writes Case.Reason MAY_WRITE', 'writes Case.Origin MAY_WRITE']);
  assert.deepEqual(of(read(inClass(`Case rec;\nvoid f() { this.rec.Status = 'x'; update this.rec; }`)), 'writes', 'dml'), ['writes Case.Status MAY_WRITE', 'dml Case MAY_PERSIST']);
  // a save the reader cannot place is an unknown, and gives no link
  const pick = read(inClass(`void f(Case a, Case b, Boolean t) { a.Status = 'x'; update (t ? a : b); }`));
  assert.deepEqual([of(pick, 'writes', 'dml'), pick.unknowns.map((u) => u.kind)], [['writes Case.Status ASSIGNS'], ['dml_target']]);
});

test('apex: names are looked up where they are declared', () => {
  // a field of an inner class does not replace the field of the outer class
  assert.deepEqual(of(read(inClass(`private Case rec;\npublic class Row { public Account rec; }\nvoid f() { rec.Status = 'x'; update rec; }`)), 'writes', 'dml'), ['writes Case.Status MAY_WRITE', 'dml Case MAY_PERSIST']);
  // a name of a for header lives for the whole statement that follows, also when that statement has two blocks
  const r = read(inClass(`Account c;\nvoid f(List<Case> rows) {\n  for (Case c : rows) if (c.Status == null) { c.Reason = 'r'; } else { c.Origin = 'o'; }\n  c.Name = 'acc';\n}`));
  assert.deepEqual(of(r, 'writes'), ['writes Case.Reason ASSIGNS', 'writes Case.Origin ASSIGNS', 'writes Account.Name ASSIGNS']);
  assert.equal(r.edges.find((e) => e.dst === 'CustomField:Account.Name').param, undefined, 'the field of the class is not a record handed in by the caller');
  // the second name of one declaration is a variable too
  assert.deepEqual(of(read(inClass(`void f() { Case a = new Case(), b = new Case(); b.Status = 'x'; update b; }`)), 'writes'), ['writes Case.Status MAY_WRITE']);
  // a Set is a variable. It is never a call on a class that happens to have its name.
  const sets = read(inClass(`void f(List<Case> rows) { Set<Id> cases = new Set<Id>(); for (Case c : rows) cases.add(c.Id); Set<Id> helper = new Set<Id>(); helper.add(null); Integer n = helper.size(); }`), { classes: { cases: 'Cases', helper: 'Helper' } });
  assert.deepEqual(of(sets, 'calls'), []);
  assert.ok(!sets.edges.some((e) => e.dst.startsWith('ApexClass:')));
  // the job that is scheduled is the job, not the first class-typed value in the call
  const job = read(inClass(`void f(Helper helper) { System.schedule(helper.name(), '0 0 * * * ?', new Job()); }`), { classes: { helper: 'Helper', job: 'Job' } });
  assert.deepEqual(of(job, 'enqueues'), ['enqueues Job SCHEDULES']);
  // the name of a scope is the name of the method: also for a static block, a method called "get", a property with an annotation
  const scopes = read(inClass(`static { Case c = new Case(); c.Status = 's'; }\npublic Case get(Case c) { c.Reason = 'r'; return c; }\n@AuraEnabled(cacheable=true)\npublic static Case current { get { current.Origin = 'x'; return current; } }`));
  assert.deepEqual(scopes.edges.filter((e) => e.kind === 'writes').map((e) => `${e.scope} ${e.param ?? '-'}`), ['A.(static block) -', 'A.get 0', 'A.current -']);
});

test('apex: the condition on a link is the one the statement really sits in', () => {
  const conds = (src) => Object.fromEntries(read(inClass(src)).edges.filter((e) => e.kind === 'writes').map((e) => [e.dst.split('.').pop(), e.condition || '']));
  // "when else" of a switch is not the else of an if that stood before it
  assert.deepEqual(conds(`void f(Case c, Boolean flag) { if (flag) { System.debug('x'); }\n switch on c.Origin { when 'Web' { c.Reason = 'a'; } when else { c.Status = 'b'; } } }`), { Reason: '', Status: '' });
  // an else belongs to the nearest if
  assert.deepEqual(conds(`void f(Case c, Boolean a, Boolean b) { if (a) if (b) { c.Reason = 'r'; } else { c.Status = 's'; }\n c.Subject = 'after'; }`), { Reason: 'a and b', Status: 'a and not (b)', Subject: '' });
  // a chain of else-if names everything that did not hold before
  assert.deepEqual(conds(`void f(Case c, Boolean a, Boolean b) { if (a) { c.Reason = '1'; } else if (b) { c.Origin = '2'; } else { c.Status = '3'; }\n c.Subject = 'after'; }`),
    { Reason: 'a', Origin: 'not (a) and b', Status: 'not (a) and not (b)', Subject: '' });
  // catch and finally of a try that is the one statement of an if are inside that if
  assert.deepEqual(conds(`void f(Case c, Boolean a) { if (a) try { c.Reason = 'r'; } catch (Exception e) { c.Status = 's'; } finally { c.Type = 't'; }\n c.Subject = 'after'; }`), { Reason: 'a', Status: 'a', Type: 'a', Subject: '' });
  // the else of an outer if, after an inner if that has an else of its own: with braces, without, and in a chain
  assert.deepEqual(conds(`void f(Case c, Boolean a, Boolean b) { if (a) if (b) { c.Reason = 'x'; } else { c.Origin = 'y'; } else { c.Status = 'z'; } }`), { Reason: 'a and b', Origin: 'a and not (b)', Status: 'not (a)' });
  assert.deepEqual(conds(`void f(Case c, Boolean a, Boolean b) { if (a) if (b) c.Reason = 'x'; else c.Origin = 'y'; else c.Status = 'z'; }`), { Reason: 'a and b', Origin: 'a and not (b)', Status: 'not (a)' });
  assert.deepEqual(conds(`void f(Case c, Boolean a, Boolean b, Boolean d) { if (a) c.Reason = '1'; else if (b) if (d) c.Origin = '2'; else c.Type = 't'; else c.Status = '3'; }`),
    { Reason: 'a', Origin: 'not (a) and b and d', Type: 'not (a) and b and not (d)', Status: 'not (a) and not (b)' });
  // "do { } while (x);" is one statement; the braces of a list of values end no statement
  assert.deepEqual(conds(`void f(Case c, Boolean a) { if (a) do { c.Reason = 'r'; } while (c.Reason == null); else c.Status = 's'; }`), { Reason: 'a', Status: 'not (a)' });
  assert.deepEqual(conds(`void f(Case c, Boolean a) { if (a) c.Reason = String.join(new List<String>{ 'x' }, ','); else c.Status = 's';\n c.Subject = 'after'; }`), { Reason: 'a', Status: 'not (a)', Subject: '' });
  // a condition with "or" or a choice in it is put in brackets before it is joined with another one
  assert.deepEqual(conds(`void f(Case c, Boolean p, Boolean a, Boolean b) { if (p) { if (a || b) { c.Reason = 'x'; } else { c.Origin = 'y'; } if (a ? b : p) { c.Type = 't'; } } }`),
    { Reason: 'p and (a || b)', Origin: 'p and not (a || b)', Type: 'p and (a ? b : p)' });
  // a name of a for header does not live on in the else of an if around the loop
  const leak = read(inClass(`Account c;\nvoid f(List<Case> rows, Boolean a) { if (a) for (Case c : rows) c.Reason = 'r'; else c.Name = 'n'; update rows; }`));
  assert.deepEqual(leak.edges.filter((e) => e.kind === 'writes').map((e) => `${short(e)} [${e.condition}]`), ['writes Case.Reason MAY_WRITE [a]', 'writes Account.Name ASSIGNS [not (a)]']);
});

test('apex: a file that was cut off says so, and what is missing is never read as "nothing"', () => {
  const kinds = (src) => read(src).unknowns.map((u) => u.kind);
  assert.deepEqual(kinds(`public class A {\n void f(Case c) { c.Status = 'x';`), ['cut_off']);
  const query = read(`public class A {\n void f() { List<Case> a = [SELECT Id FROM Case WHERE I`);
  assert.deepEqual([query.unknowns.map((u) => u.kind), of(query, 'reads', 'queries')], [['cut_off'], []], 'half a query is not read as a query');
  assert.match(query.unknowns[0].detail, /The file ends inside a query/);
  assert.deepEqual(kinds(`public class A { void f() { String s = 'never closed; } }`), ['cut_off']);
  assert.deepEqual(kinds(inClass(`void f(Case c) { c.Status = 'x'; }`)), [], 'a whole file has no such note');
});

test('apex: words of a query that are not fields give no field link', () => {
  const fields = (r) => r.edges.filter((e) => e.kind === 'reads').map((e) => e.dst.replace('CustomField:', ''));
  // a date and time, and a date word; a field whose name starts like a date word is a field
  const dates = read(inClass(`void f() { List<Shipment__c> r = [SELECT Id, Last_Review__c, Next_Step__c FROM Shipment__c WHERE CreatedDate > 2024-01-01T00:00:00Z AND Last_Review__c = LAST_N_DAYS:30]; }`));
  assert.deepEqual([...new Set(fields(dates))], ['Shipment__c.Id', 'Shipment__c.Last_Review__c', 'Shipment__c.Next_Step__c', 'Shipment__c.CreatedDate']);
  // a bind is Apex, not a field of the queried object. A field read through a record in a bind is a read of that record.
  const binds = read(inClass(`void f(Case c, List<Account> accs, String prefix) { List<Account> r = [SELECT Id FROM Account WHERE Id = :c.AccountId AND Id IN :new Map<Id, Account>(accs).keySet() AND Name LIKE :(prefix + '%') LIMIT :accs.size()]; }`));
  assert.deepEqual([...new Set(fields(binds))], ['Case.AccountId', 'Account.Id', 'Account.Name']);
  assert.deepEqual(binds.unknowns.map((u) => u.kind), ['soql_bind'], 'a bind that works on records and is not followed is written down');
  // TYPEOF, FIELDS() and USING SCOPE name no field of the object; what they hide is written down
  const odd = read(inClass(`void f() {\n List<Task> t = [SELECT TYPEOF What WHEN Account THEN Phone ELSE Name END FROM Task];\n List<Case> c = [SELECT FIELDS(STANDARD) FROM Case c2 WHERE c2.Origin = 'Web' USING SCOPE mine];\n}`));
  assert.deepEqual(fields(odd), ['Case.Origin']);
  assert.deepEqual(odd.unknowns.map((u) => `${u.kind}@${u.line}`), ['soql_typeof@3', 'soql_fields@4']);
  // a comment in front of SELECT does not hide the query; a query on an object the source does not know is linked as not sure
  assert.deepEqual(fields(read(inClass(`void f() { List<Case> a = [ /* all */ SELECT Id, Status FROM Case]; }`))), ['Case.Id', 'Case.Status']);
  const low = read(inClass(`void f() { List<SObject> j = [select id from asyncapexjob]; }`));
  assert.deepEqual(low.edges.filter((e) => e.kind === 'queries').map((e) => [e.dst, e.sure]), [['CustomObject:asyncapexjob', false]]);
  // the name handed to getSObject is a relationship: the lookup behind it is read, a child list is not a field
  const rel = read(inClass(`void f(Account acc) { SObject o = acc.getSObject('Owner'); List<SObject> k = acc.getSObjects('Contacts'); List<Contact> cs = acc.Contacts; }`));
  assert.deepEqual(fields(rel), ['Account.OwnerId']);
});

test('apex: what the reader cannot follow is written down with its line, and never read as "nothing"', () => {
  const r = read(inClass(`void f(Object obj, Case c) {\n  ((Case) obj).Type = 't';\n  getIt().Priority = 'p';\n  parentRec.Subject = 's';\n  zz.Tool.run();\n  List<User> u = [SELECT Manager.Email FROM User];\n}\nvoid g(SObject rec, String f) {\n  rec.put(f, 1);\n  rec.put('Status', 'Closed');\n}`));
  // a cast names the type, so the field is linked
  assert.deepEqual(of(r, 'writes'), ['writes Case.Type ASSIGNS']);
  assert.deepEqual(r.unknowns.map((u) => `${u.kind}@${u.line}`), ['unfollowed_access@4', 'unfollowed_access@5', 'unresolved_receiver@6', 'unfollowed_path@7', 'dynamic_field@10', 'dynamic_field@11']);
  assert.match(r.unknowns[0].detail, /\.Priority is read or set on a value whose type the reader did not follow/);
  assert.match(r.unknowns[1].detail, /\.Subject is read or set on "parentRec", which this file does not declare/);
  assert.match(r.unknowns[3].detail, /The relationship Manager could not be followed to its object, so Email after it is not linked/);
  // a name of a package used as a type is a type: nothing is said about a field
  const types = read(inClass(`pkg.Helper one;\nvoid f(Object o) { pkg.Helper h = (pkg.Helper) o; List<pkg.Helper> hs = new List<pkg.Helper>(); Boolean b = o instanceof pkg.Helper; }`), { classes: { helper: 'Helper' } });
  assert.deepEqual(types.unknowns, []);
  assert.ok(!types.edges.some((e) => e.dst === 'ApexClass:Helper'), 'and it is never the class of the org with the same short name');
  // an inner class of a class of a package: the outer class holds the code
  const inner = read(inClass(`void f() { pkg.Helper.Part y = new pkg.Helper.Part(); y.go(); }`), { classes: { helper: 'Helper', part: 'Part' } });
  assert.deepEqual([...new Set(inner.edges.filter((e) => e.kind === 'calls').map((e) => e.dst))], ['ApexClass:pkg__Helper']);
  // a token that names a standard field is a reference to it
  assert.deepEqual(of(read(inClass(`void f() { Schema.DescribeFieldResult d = Schema.SObjectType.Case.fields.Status.getDescribe(); Schema.SObjectField t = Case.Origin; }`)), 'refers').filter((x) => x.includes('.')), ['refers Case.Status REFERENCES', 'refers Case.Origin REFERENCES']);
});

test('apex: records handed over by a before trigger upgrade one parameter of one method, and nothing else', () => {
  const files = {
    ...customObject('Shipment__c'), ...field('Shipment__c', 'Priority__c', '    <type>Text</type>\n    <length>20</length>'),
    ...customObject('Depot__c'), ...field('Depot__c', 'Region__c', '    <type>Text</type>\n    <length>20</length>'), ...field('Depot__c', 'Capacity__c', '    <type>Number</type>\n    <precision>8</precision>\n    <scale>0</scale>'),
    ...apex('Stamp', 'trigger Stamp on Shipment__c (before insert, before update) {\n    Stamper.stamp(Trigger.new, new Depot__c());\n}', { trigger: true }),
    ...apex('Stamper', `public class Stamper {\n    public static void stamp(List<Shipment__c> rows, Depot__c scratch) {\n        for (Shipment__c s : rows) { s.Priority__c = 'P'; }\n        scratch.Region__c = 'tmp';\n    }\n    public class Other {\n        public void stamp(Depot__c d) { d.Capacity__c = 1; }\n    }\n}`),
  };
  smallOrg(files, ({ root }) => {
    const label = (f) => explain(root, 'dev', 'ApexClass:Stamper', `CustomField:${f}`).semantic;
    assert.equal(label('Shipment__c.Priority__c'), S.MAY_WRITE, 'the records of the trigger');
    assert.equal(label('Depot__c.Region__c'), S.ASSIGNS, 'another parameter of the same method is another record');
    assert.equal(label('Depot__c.Capacity__c'), S.ASSIGNS, 'a method of the same name in an inner class was not called by the trigger');
  });
});

test('apex: a cast does not change which record it is: a value set through a cast of the records of a before trigger may be written', () => {
  const trig = (events, body) => analyzeApex(`trigger T on Case (${events}) {\n${body}\n}`, { ...ctxOf(CASES), self: 'T' });
  const writes = (r) => r.edges.filter((e) => e.kind === 'writes').map(short).sort();
  // one entry, the whole list, an entry of the map, a list variable and a loop over the cast list: all of them are the records being saved
  const before = trig('before insert, before update', [
    "  Trigger.new[0].Status = 'a';",
    "  ((Case) Trigger.new[0]).Reason = 'b';",
    "  ((Case) Trigger.newMap.get(Trigger.new[0].Id)).Subject = 'c';",
    "  for (Case c : (List<Case>) Trigger.new) { c.Origin = 'd'; }",
    "  List<Case> rows = (List<Case>) Trigger.new;",
    "  rows[0].Priority = 'e';",
    "  ((Case) rows[0]).Type = 'f';",
  ].join('\n'));
  assert.deepEqual(writes(before), ['writes Case.Origin MAY_WRITE', 'writes Case.Priority MAY_WRITE', 'writes Case.Reason MAY_WRITE', 'writes Case.Status MAY_WRITE', 'writes Case.Subject MAY_WRITE', 'writes Case.Type MAY_WRITE']);
  assert.ok(before.edges.filter((e) => e.kind === 'writes').every((e) => /the record a before trigger is saving/.test(e.detail || '')), 'each says why it counts as written');
  // the same lines in an after trigger save nothing: the records are read-only there
  const after = trig('after insert, after update', "  ((Case) Trigger.new[0]).Reason = 'b';\n  for (Case c : (List<Case>) Trigger.new) { c.Origin = 'd'; }");
  assert.deepEqual(writes(after), ['writes Case.Origin ASSIGNS', 'writes Case.Reason ASSIGNS']);
  // the old values are never what is saved, cast or not
  assert.deepEqual(writes(trig('before update', "  ((Case) Trigger.old[0]).Reason = 'b';")), ['writes Case.Reason ASSIGNS']);
  // outside a trigger: a cast of a record keeps its tie to the save that follows, and without a save it is an assignment
  assert.deepEqual(of(read(inClass("  void f(SObject s, Case c) {\n    ((Case) c).Reason = 'x';\n    update c;\n  }")), 'writes'), ['writes Case.Reason MAY_WRITE']);
  assert.deepEqual(of(read(inClass("  void f(Case c) {\n    ((Case) c).Reason = 'x';\n  }")), 'writes'), ['writes Case.Reason ASSIGNS']);
  // a cast of something the reader does not follow (the result of a call) is still only an assignment
  assert.deepEqual(of(read(inClass("  void f() {\n    ((Case) fetch()).Reason = 'x';\n  }\n  SObject fetch() { return null; }")), 'writes'), ['writes Case.Reason ASSIGNS']);
});

// ------------------------------------------------------------------ Apex

test('apex: every link says in which method it was seen, and a local name hides a field only inside its own block', () => {
  const places = proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Status__c');
  assert.deepEqual(places.map((p) => p.scope), ['ShipmentRules.close']);
  assert.equal(places[0].line, lineIn(FREIGHT, cls('ShipmentRules'), "s.Status__c = 'Closed'"));
  assert.equal(places[0].condition, 's.Weight__c > 0', 'the condition around the statement is kept as written');
  assert.deepEqual(proofs('ApexClass:RateEngine', 'dml', 'CustomObject:Shipment__c').map((p) => p.condition), ["Freight_Switch__mdt.getInstance('Rates').Enabled__c"]);
  // a name declared in an inner block is gone when the block ends; the class field of the same name is meant again
  const objects = { account: 'Account', case: 'Case' };
  const r = analyzeApex(`public class A {
  private Case rec;
  void one() {
    if (true) { Account rec = new Account(); rec.Fax = '1'; }
    rec.Reason = 'x';
    for (Account rec : accounts) { rec.Phone = '2'; }
    rec.Origin = 'y';
  }
}`, ctxOf(objects));
  assert.deepEqual(r.edges.filter((e) => e.kind === 'writes').map((e) => `${e.line} ${e.dst} ${e.scope}`), ['4 CustomField:Account.Fax A.one', '5 CustomField:Case.Reason A.one', '6 CustomField:Account.Phone A.one', '7 CustomField:Case.Origin A.one']);
});

test('apex: the same method name on two classes and the same field name on two objects stay apart', () => {
  // Dispatcher calls save() on a depot service and save() on a shipment service
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:DepotService').detail, 'save');
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:ShipmentService').detail, 'save');
  assert.ok(link('ApexClass:DepotService', 'writes', 'CustomField:Depot__c.Region__c') && !link('ApexClass:DepotService', 'writes', 'CustomField:Shipment__c.Status__c'));
  // ShipmentRules sets Status__c on a shipment in one method and on a depot in another
  assert.deepEqual(proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Status__c').map((p) => p.scope), ['ShipmentRules.close']);
  assert.deepEqual(proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Depot__c.Status__c').map((p) => p.scope), ['ShipmentRules.closeDepot']);
});

test('apex: a value that is assigned and never saved is an assignment, not a write to the database', () => {
  // sketch(): a new record gets a value and the method ends
  assert.deepEqual(proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Cost__c').map((p) => p.semantic), [S.ASSIGNS]);
  assert.equal(link('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Cost__c').semantic, S.ASSIGNS);
  // preview(): the record comes from the caller; no save is seen here, and the link says so
  const handedIn = proofs('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Priority__c')[0];
  assert.equal(handedIn.semantic, S.ASSIGNS);
  assert.match(handedIn.detail, /handed in by the caller/);
  // close(): the same kind of statement, followed by "update rows"
  assert.equal(link('ApexClass:ShipmentRules', 'writes', 'CustomField:Shipment__c.Status__c').semantic, S.MAY_WRITE);
  // an assignment made after the last save of the record is still only in memory
  assert.deepEqual(proofs('ApexClass:RateEngine', 'writes', 'CustomField:Shipment__c.Priority__c').map((p) => p.semantic), [S.ASSIGNS]);
  assert.deepEqual(proofs('ApexClass:RateEngine', 'writes', 'CustomField:Shipment__c.Cost__c').map((p) => p.semantic), [S.MAY_WRITE]);
});

test('apex: comments, text in strings and names built at run time never become definite writes', () => {
  const { root } = org();
  // ParcelNotes only mentions fields in comments and in a text in quotes. The comments give nothing at all.
  // The text gives a place to look: an unknown with its line, and a weak link that is neither a write nor proven.
  const mentioned = linksOut('ApexClass:ParcelNotes').filter((l) => l.dst.startsWith('CustomField:') || l.dst.startsWith('CustomObject:'));
  assert.deepEqual(mentioned.map((l) => `${l.kind} ${l.dst} ${l.semantic} ${l.confidence}`), ['refers CustomField:Shipment__c.Carrier_Note__c REFERENCES inferred', 'refers CustomObject:Shipment__c REFERENCES inferred']);
  const inText = G.unknownsOf(root, 'dev', 'ApexClass:ParcelNotes').unknowns;
  assert.deepEqual(inText.map((u) => `${u.kind} ${u.line}`), [`string_mention ${lineIn(FREIGHT, cls('ParcelNotes'), 'String note =')}`]);
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Carrier_Note__c').semantic, S.UNKNOWN, 'a name in a text is not a use');
  assert.deepEqual(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Carrier_Note__c').links, []);
  // DynamicOps builds its names at run time: no write link, and each place is listed with its line
  const out = linksOut('ApexClass:DynamicOps');
  assert.deepEqual(out.filter((l) => DEFINITE_WRITES.includes(l.semantic) || l.kind === 'writes'), []);
  const places = G.unknownsOf(root, 'dev', 'ApexClass:DynamicOps').unknowns;
  assert.deepEqual(places.map((u) => u.kind), ['dynamic_soql', 'dynamic_field', 'dynamic_field', 'dynamic_type', 'unresolved_receiver', 'string_mention']);
  for (const u of places) { assert.match(u.file, /classes\/DynamicOps\.cls$/); assert.ok(u.line > 0); }
  assert.equal(places[1].line, lineIn(FREIGHT, cls('DynamicOps'), "s.put(fieldName, 'x')"));
  // across the whole map: no link with a write label has a proof that came from name matching
  for (const kind of ['writes', 'dml']) for (const ref of ['ApexClass:ParcelNotes', 'ApexClass:DynamicOps']) assert.equal(linksOut(ref, kind).length, 0);
});

test('apex: a call through an interface names every class it can reach as a candidate, never as a certain call', () => {
  const direct = link('ApexClass:Dispatcher', 'calls', 'ApexClass:IRouter');
  assert.equal(direct.semantic, S.CALLS);
  for (const impl of ['ApexClass:LandRouter', 'ApexClass:SeaRouter']) {
    const c = link('ApexClass:Dispatcher', 'calls', impl);
    assert.equal(c.semantic, S.CALL_CANDIDATE);
    assert.equal(c.confidence, 'inferred');
    assert.match(c.proofs[0].detail, /route \(through IRouter/);
  }
});

test('apex: relationship paths, child queries and switches read in a condition', () => {
  // a path through a lookup inside a query: the lookup field, then the field of the parent
  const far = proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Depot__c.Region__c')[0];
  assert.equal(far.via, 'Depot__r');
  assert.ok(link('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Depot__c'));
  // a switch read in an if: the class is guarded by it
  assert.equal(link('ApexClass:RateEngine', 'guarded_by', 'CustomField:Freight_Switch__mdt.Enabled__c').semantic, S.GUARDED_BY);
  assert.equal(link('ApexClass:RateEngine', 'guarded_by', 'CustomField:Freight_Limits__c.Max_Weight__c').semantic, S.GUARDED_BY, 'a custom setting read through a variable');
  // a future method and a platform event start work that runs later
  assert.equal(link('ApexClass:Dispatcher', 'enqueues', 'ApexClass:Notifier').proofs.length, 1, 'only the call of the future method, not the call of the plain one');
  const r = analyzeApex("public class A {\n  void f() { EventBus.publish(new Parcel_Moved__e()); }\n}", ctxOf({ parcel_moved__e: 'Parcel_Moved__e' }));
  assert.deepEqual(r.edges.filter((e) => e.kind === 'enqueues').map((e) => `${e.dst} ${e.semantic} ${e.phase}`), ['CustomObject:Parcel_Moved__e SCHEDULES after_commit']);
});

// ------------------------------------------------------------------ flows

test('flow: an assignment to the record being saved is different from an assignment to a variable in memory', () => {
  const saved = proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Priority__c')[0];
  assert.equal(saved.semantic, S.MAY_WRITE);
  assert.equal(saved.phase, 'before_save');
  assert.match(saved.detail, /before-save assignment to the record being saved/);
  assert.equal(link('Flow:Shipment_Before_Save', 'dml', 'CustomObject:Shipment__c'), undefined, 'a before-save assignment is not a second save');
  const inMemory = proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Carrier_Note__c')[0];
  assert.equal(inMemory.semantic, S.ASSIGNS);
  assert.match(inMemory.detail, /variable in memory; no later element saves it/);
});

test('flow: entry conditions, earlier values, the decisions on the way, loops, fault paths and later paths', () => {
  const { root } = org();
  const card = G.card(root, 'dev', 'Flow:Shipment_Before_Save');
  assert.match(card.facts.entry, /Status__c NotEqualTo Closed/);
  const status = proofs('Flow:Shipment_Before_Save', 'reads', 'CustomField:Shipment__c.Status__c');
  assert.ok(status.some((p) => p.detail === 'entry condition'));
  assert.ok(status.some((p) => /the value before this save/.test(p.detail || '')), 'a read of the earlier value says so');
  // the decision an element sits behind is its condition
  assert.match(proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Priority__c')[0].condition, /^decision Is_Heavy, outcome Heavy: \$Record\.Weight__c GreaterThan 100/);
  assert.equal(proofs('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Carrier_Note__c')[0].condition, 'decision Is_Heavy: no outcome matched');
  // the after-save flow: an update inside a loop, a create on a fault path, an update two days later, an action after the commit
  const p = (kind, dst) => proofs('Flow:Shipment_After_Save', kind, dst);
  assert.equal(p('writes', 'CustomField:Depot__c.Capacity__c')[0].condition, 'inside the loop Each_Depot');
  assert.equal(p('writes', 'CustomField:Shipment__c.Carrier_Note__c')[0].condition, 'fault path of Get_Depots');
  assert.equal(p('writes', 'CustomField:Shipment__c.Status__c')[0].phase, 'scheduled:Two_Days_Later');
  assert.deepEqual(p('calls', 'ApexClass:ShipmentNotifier').map((x) => x.phase).sort(), ['after_save', 'async_after_commit']);
  const facts = G.card(root, 'dev', 'Flow:Shipment_After_Save').facts;
  assert.deepEqual(facts.scheduled_paths, ['Two_Days_Later: 2 Days from CreatedDate', 'Right_After: runs asynchronously after the save']);
  assert.equal(facts.saves_inside_a_loop, 1);
  assert.equal(facts.fault_paths, 1);
  // a formula in a decision that asks a custom setting is a guard
  assert.equal(link('Flow:Shipment_Limit_Check', 'guarded_by', 'CustomField:Freight_Limits__c.Max_Weight__c').semantic, S.GUARDED_BY);
});

test('flow: an element no connector leads to, a draft and an unknown body are never reported as something that ran', () => {
  const { root, cfg } = org();
  // the loose element: what it names is a plain reference, never a write, never proven, and marked as not connected
  assert.equal(link('Flow:Shipment_After_Save', 'writes', 'CustomField:Depot__c.Region__c'), undefined);
  const loose = analyzeFlow(flowTreeOf('Shipment_After_Save'), { ...ctxOf({ shipment__c: 'Shipment__c', depot__c: 'Depot__c' }), flow: () => null })
    .edges.find((e) => e.dst === 'CustomField:Depot__c.Region__c' && e.phase === 'not_connected');
  assert.deepEqual([loose.kind, loose.semantic, loose.sure], ['refers', S.REFERENCES, false]);
  assert.deepEqual(G.card(root, 'dev', 'Flow:Shipment_After_Save').facts.not_connected, ['Loose_Update']);
  // the draft: what it would write is listed apart from what runs
  const cost = consumers(root, 'dev', 'CustomField:Shipment__c.Cost__c');
  assert.ok(!cost.items.some((i) => i.ref === 'Flow:Shipment_Draft_Idea'));
  assert.deepEqual(cost.not_running.map((i) => `${i.ref} ${i.semantic}`), ['Flow:Shipment_Draft_Idea DRAFT_ONLY']);
  // the answer about a save: three separate lists, and nothing static is in "ran"
  const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update' });
  assert.ok(b.may_run.some((m) => m.ref === 'Flow:Shipment_Before_Save'));
  assert.ok(!b.may_run.some((m) => m.ref === 'Flow:Shipment_Draft_Idea'), 'a draft is not something that may run');
  assert.deepEqual(b.does_not_run.map((m) => `${m.ref}: ${m.why}`), ['Flow:Shipment_Draft_Idea: its status is Draft']);
  assert.deepEqual(b.ran, [], 'nothing was observed, so nothing ran as far as the engine knows');
  assert.equal(b.ran_semantic, 'NOT_OBSERVED');
});

test('flow: the body of a version handed out as data is read like a file, without line numbers', () => {
  const tree = flowTreeFromMetadata({
    processType: 'AutoLaunchedFlow', status: 'Active', label: 'From data',
    start: { object: 'Case', recordTriggerType: 'Update', triggerType: 'RecordBeforeSave', connector: { targetReference: 'Set_It' } },
    assignments: [{ name: 'Set_It', assignmentItems: [{ assignToReference: '$Record.Reason', operator: 'Assign', value: { stringValue: 'x' } }] }],
    decisions: [], recordLookups: null,
  });
  const r = analyzeFlow(tree, { ...ctxOf({ case: 'Case' }), flow: () => null });
  assert.deepEqual(r.edges.map((e) => `${e.kind} ${e.dst} ${e.semantic} ${e.phase} ${e.line ?? 'no line'}`), ['writes CustomField:Case.Reason MAY_WRITE before_save no line', 'runs_on CustomObject:Case RUNS_ON before_save no line']);
  assert.equal(r.facts.paths_read, true);
});

// ------------------------------------------------------------------ flows: order, joins, and steps that do not run

/** A flow file of the invented org, as the reader sees it. */
const flowTreeOf = (name) => parseXml(FREIGHT[`flows/${name}.flow-meta.xml`]);
/** A flow on Shipment__c as the org hands it out as data, with a record variable "rec" and a list "toSave". */
const to = (name) => ({ targetReference: name });
const assign = (name, ref, next, value = { stringValue: 'x' }, operator = 'Assign') => ({ name, assignmentItems: [{ assignToReference: ref, operator, value }], ...(next ? { connector: to(next) } : {}) });
const heavy = (yes, no) => ({ name: 'Is_Heavy', rules: [{ name: 'Heavy', conditionLogic: 'and', conditions: [{ leftValueReference: '$Record.Weight__c', operator: 'GreaterThan', rightValue: { numberValue: 100 } }], ...(yes ? { connector: to(yes) } : {}) }], ...(no ? { defaultConnector: to(no) } : {}) });
const afterSave = (first, parts, start = {}) => analyzeFlow(flowTreeFromMetadata({
  processType: 'AutoLaunchedFlow', status: 'Active',
  start: { object: 'Shipment__c', recordTriggerType: 'Update', triggerType: 'RecordAfterSave', ...(first ? { connector: to(first) } : {}), ...start },
  variables: [{ name: 'rec', dataType: 'SObject', objectType: 'Shipment__c' }, { name: 'toSave', dataType: 'SObject', objectType: 'Shipment__c', isCollection: true }],
  ...parts,
}), { ...ctxOf({ shipment__c: 'Shipment__c', depot__c: 'Depot__c' }), flow: () => null });
const flowLinks = (r, kind = 'writes') => r.edges.filter((e) => e.kind === kind).map((e) => `${e.dst.split('.').pop().replace('CustomObject:', '')} ${e.semantic}`);
const setOn = (name, object, fieldName, next) => ({ name, object, inputAssignments: [{ field: fieldName, value: { stringValue: 'x' } }], ...(next ? { connector: to(next) } : {}) });

test('flow: a record variable counts as saved only when a save can follow the assignment', () => {
  // the save stands before the assignment
  const late = afterSave('Save_It', { recordUpdates: [{ name: 'Save_It', inputReference: 'rec', connector: to('Then_Assign') }], assignments: [assign('Then_Assign', 'rec.Status__c')] });
  assert.deepEqual(flowLinks(late), ['Status__c ASSIGNS']);
  assert.match(late.edges.find((e) => e.kind === 'writes').detail, /no later element saves it/);
  // the only element that saves the variable is not connected
  const loose = afterSave('Only', { assignments: [assign('Only', 'rec.Status__c')], recordUpdates: [{ name: 'Loose', inputReference: 'rec' }] });
  assert.deepEqual([flowLinks(loose), loose.facts.not_connected], [['Status__c ASSIGNS'], ['Loose']]);
  // the assignment and the save are on two outcomes that never run together
  assert.deepEqual(flowLinks(afterSave('Is_Heavy', { decisions: [heavy('Set_It', 'Save')], assignments: [assign('Set_It', 'rec.Priority__c')], recordUpdates: [{ name: 'Save', inputReference: 'rec' }] })), ['Priority__c ASSIGNS']);
  // the record of an after-save flow: assigned, and the only update of it is not connected
  assert.deepEqual(flowLinks(afterSave('A1', { assignments: [assign('A1', '$Record.Status__c')], recordUpdates: [{ name: 'Loose', inputReference: '$Record' }] })), ['Status__c ASSIGNS']);
  // a save that does follow, and the usual bulk shape: set on the loop item, added to a list, the list saved after the loop
  assert.deepEqual(flowLinks(afterSave('Set_It', { assignments: [assign('Set_It', 'rec.Status__c', 'Save')], recordUpdates: [{ name: 'Save', inputReference: 'rec' }] })), ['Status__c MAY_WRITE']);
  const bulk = afterSave('Get', {
    recordLookups: [{ name: 'Get', object: 'Shipment__c', connector: to('Each') }],
    loops: [{ name: 'Each', collectionReference: 'Get', nextValueConnector: to('Set'), noMoreValuesConnector: to('Save_All') }],
    assignments: [assign('Set', 'Each.Status__c', 'Add'), assign('Add', 'toSave', 'Each', { elementReference: 'Each' }, 'Add')],
    recordUpdates: [{ name: 'Save_All', inputReference: 'toSave' }],
  });
  assert.deepEqual(flowLinks(bulk), ['Status__c MAY_WRITE']);
  assert.match(bulk.edges.find((e) => e.kind === 'writes').detail, /a later element saves/);
});

test('flow: "a save follows" needs the save to be able to hold the value that was assigned', () => {
  // the record is put into the saved list only after the list was saved
  const late = afterSave('Set', { assignments: [assign('Set', 'rec.Status__c', 'Save_All'), assign('Add', 'toSave', null, { elementReference: 'rec' }, 'Add')], recordUpdates: [{ name: 'Save_All', inputReference: 'toSave', connector: to('Add') }] });
  assert.deepEqual(flowLinks(late), ['Status__c ASSIGNS']);
  // the item of a loop is saved first and set afterwards: behind the loop element it is the next record
  const loop = (variable) => afterSave('Get', {
    recordLookups: [{ name: 'Get', object: 'Shipment__c', connector: to('Each') }],
    loops: [{ name: 'Each', collectionReference: 'Get', nextValueConnector: to('Save_It') }],
    recordUpdates: [{ name: 'Save_It', inputReference: variable, connector: to('Set') }],
    assignments: [assign('Set', `${variable}.Status__c`, 'Each')],
  });
  assert.deepEqual(flowLinks(loop('Each')), ['Status__c ASSIGNS']);
  assert.deepEqual(flowLinks(loop('rec')), ['Status__c MAY_WRITE'], 'a plain variable keeps its record: the next pass saves it');
  // an update of the record that sets fields of its own saves those fields, not what was assigned before
  const own = afterSave('Set', { assignments: [assign('Set', '$Record.Status__c', 'Upd')], recordUpdates: [{ name: 'Upd', inputReference: '$Record', inputAssignments: [{ field: 'Priority__c', value: { stringValue: 'High' } }] }] });
  assert.deepEqual(flowLinks(own), ['Status__c ASSIGNS', 'Priority__c MAY_WRITE']);
  // a start that leads nowhere, in a file that has connectors: no step runs
  const dead = afterSave(null, { recordUpdates: [setOn('A', 'Depot__c', 'Region__c', 'B'), setOn('B', 'Depot__c', 'Capacity__c')] });
  assert.deepEqual([flowLinks(dead), flowLinks(dead, 'dml'), flowLinks(dead, 'refers'), dead.facts.not_connected], [[], [], ['Depot__c REFERENCES', 'Region__c REFERENCES', 'Depot__c REFERENCES', 'Capacity__c REFERENCES'], ['A', 'B']]);
});

test('flow: a step that two ways lead to keeps only what both ways share', () => {
  const where = (r, fieldName) => { const e = r.edges.find((x) => x.kind === 'writes' && x.dst.endsWith(`.${fieldName}`)); return [e.phase, e.condition || '']; };
  // two outcomes of a decision join again: the step after the join runs always
  const join = afterSave('Is_Heavy', { decisions: [heavy('One', 'After')], recordUpdates: [setOn('One', 'Depot__c', 'Region__c', 'After'), setOn('After', 'Depot__c', 'Status__c')] });
  assert.deepEqual(where(join, 'Region__c'), ['after_save', 'decision Is_Heavy, outcome Heavy: $Record.Weight__c GreaterThan 100']);
  assert.deepEqual(where(join, 'Status__c'), ['after_save', '']);
  // reached over a fault path and over a normal path: it is not "only on the fault path"
  const fault = afterSave('Get', { recordLookups: [{ name: 'Get', object: 'Depot__c', connector: to('Log'), faultConnector: to('Log') }], recordUpdates: [setOn('Log', 'Depot__c', 'Status__c')] });
  assert.deepEqual(where(fault, 'Status__c'), ['after_save', '']);
  // reached from a scheduled path and from the immediate path: both phases are named
  const two = afterSave('Shared', { recordUpdates: [setOn('Shared', 'Depot__c', 'Region__c')] }, { scheduledPaths: [{ name: 'Later', offsetNumber: 1, offsetUnit: 'Days', connector: to('Shared') }] });
  assert.equal(where(two, 'Region__c')[0], 'after_save or scheduled:Later');
  // a loop inside a loop: a save after the inner loop is still inside the outer loop
  const nested = afterSave('Outer', {
    loops: [{ name: 'Outer', collectionReference: 'toSave', nextValueConnector: to('Inner'), noMoreValuesConnector: to('Done') }, { name: 'Inner', collectionReference: 'toSave', nextValueConnector: to('In_Inner'), noMoreValuesConnector: to('After_Inner') }],
    recordUpdates: [setOn('In_Inner', 'Depot__c', 'Region__c', 'Inner'), setOn('After_Inner', 'Depot__c', 'Capacity__c', 'Outer'), setOn('Done', 'Depot__c', 'Status__c')],
  });
  assert.deepEqual([where(nested, 'Region__c')[1], where(nested, 'Capacity__c')[1], where(nested, 'Status__c')[1]], ['inside the loop Inner', 'inside the loop Outer', '']);
  assert.equal(nested.facts.saves_inside_a_loop, 2);
  // two ways of different length that share a later decision: the step behind that decision keeps its condition
  const dec = (name, yes, no) => ({ name, rules: [{ name: 'Yes', conditions: [{ leftValueReference: '$Record.Weight__c', operator: 'GreaterThan', rightValue: { numberValue: 100 } }], ...(yes ? { connector: to(yes) } : {}) }], ...(no ? { defaultConnector: to(no) } : {}) });
  const uneven = afterSave('D1', { decisions: [dec('D1', 'D2', 'B1'), dec('D2', 'X', null)], assignments: [assign('B1', 'rec.Priority__c', 'B2'), assign('B2', 'rec.Priority__c', 'D2')], recordUpdates: [setOn('X', 'Depot__c', 'Region__c')] });
  assert.deepEqual(where(uneven, 'Region__c'), ['after_save', 'decision D2, outcome Yes: $Record.Weight__c GreaterThan 100']);
  // a long flow is read to its end: no step is called "not connected" because the reader stopped early
  const steps = [];
  for (let d = 0; d < 3; d++) steps.push(assign(`J${d}`, 'rec.Priority__c', d < 2 ? `D${d + 1}` : 'A0'));
  for (let k = 0; k < 700; k++) steps.push(assign(`A${k}`, 'rec.Status__c', k < 699 ? `A${k + 1}` : null));
  const long = afterSave('D0', { decisions: [0, 1, 2].map((d) => ({ name: `D${d}`, rules: [{ name: 'Y', conditions: [], connector: to(`J${d}`) }], defaultConnector: to(`J${d}`) })), assignments: steps });
  assert.deepEqual([long.facts.not_connected, long.edges.filter((e) => e.phase === 'not_connected').length, long.facts.paths_read], [undefined, 0, true]);
});

test('flow: a step that no connector leads to is never a write, a save or a call', () => {
  const r = afterSave('Real', { recordUpdates: [setOn('Real', 'Depot__c', 'Region__c'), setOn('Loose', 'Depot__c', 'Capacity__c')] });
  assert.deepEqual(flowLinks(r), ['Region__c MAY_WRITE']);
  assert.deepEqual(flowLinks(r, 'dml'), ['Depot__c MAY_PERSIST']);
  assert.deepEqual(flowLinks(r, 'refers'), ['Depot__c REFERENCES', 'Capacity__c REFERENCES']);
  const loose = r.edges.find((e) => e.dst.endsWith('.Capacity__c'));
  assert.deepEqual([loose.kind, loose.sure, loose.phase], ['refers', false, 'not_connected']);
  assert.match(loose.detail, /not connected to the start, so it does not run \(connected, it would be: writes\)/);
  // in the org: the flow of the fixture holds one such element. The answer about it is not "may write".
  const a = ask('Flow:Shipment_After_Save', 'CustomField:Depot__c.Region__c');
  assert.notEqual(a.semantic, S.MAY_WRITE);
  assert.ok(!DEFINITE_WRITES.includes(a.semantic));
  assert.ok(!a.links.some((l) => l.kind === 'writes' || l.kind === 'dml'));
  assert.deepEqual(G.card(org().root, 'dev', 'Flow:Shipment_After_Save').facts.not_connected, ['Loose_Update'], 'the card names the element');
});

// ------------------------------------------------------------------ configuration files

test('link: a roll-up filter, a lookup filter, a default value, record type values and an alert recipient are read', () => {
  const text = '    <type>Text</type>\n    <length>20</length>';
  const files = {
    ...customObject('Depot__c'), ...field('Depot__c', 'Region__c', text),
    ...field('Depot__c', 'Open_Weight__c', '    <type>Summary</type>\n    <summarizedField>Shipment__c.Weight__c</summarizedField>\n    <summaryFilterItems>\n        <field>Shipment__c.Status__c</field>\n        <operation>equals</operation>\n        <value>Open</value>\n    </summaryFilterItems>\n    <summaryForeignKey>Shipment__c.Depot__c</summaryForeignKey>\n    <summaryOperation>sum</summaryOperation>'),
    ...customObject('Limits__c', '    <customSettingsType>Hierarchy</customSettingsType>\n'), ...field('Limits__c', 'Max_Weight__c', '    <type>Number</type>\n    <precision>8</precision>\n    <scale>0</scale>'),
    ...customObject('Shipment__c'), ...field('Shipment__c', 'Status__c', text), ...field('Shipment__c', 'Priority__c', text), ...field('Shipment__c', 'Weight__c', '    <type>Number</type>\n    <precision>8</precision>\n    <scale>0</scale>'),
    ...field('Shipment__c', 'Depot__c', '    <type>MasterDetail</type>\n    <referenceTo>Depot__c</referenceTo>\n    <relationshipName>Shipments</relationshipName>'),
    ...field('Shipment__c', 'Backup_Depot__c', '    <type>Lookup</type>\n    <referenceTo>Depot__c</referenceTo>\n    <relationshipName>Backups</relationshipName>\n    <lookupFilter>\n        <active>true</active>\n        <filterItems>\n            <field>Depot__c.Region__c</field>\n            <operation>equals</operation>\n            <valueField>$Source.Priority__c</valueField>\n        </filterItems>\n    </lookupFilter>'),
    ...field('Shipment__c', 'Limit_Copy__c', '    <type>Number</type>\n    <precision>8</precision>\n    <scale>0</scale>\n    <defaultValue>$Setup.Limits__c.Max_Weight__c</defaultValue>'),
    'objects/Shipment__c/recordTypes/Express.recordType-meta.xml': '<?xml version="1.0" encoding="UTF-8"?>\n<RecordType xmlns="http://soap.sforce.com/2006/04/metadata">\n    <fullName>Express</fullName>\n    <active>true</active>\n    <label>Express</label>\n    <picklistValues>\n        <picklist>Priority__c</picklist>\n        <values>\n            <fullName>High</fullName>\n        </values>\n    </picklistValues>\n</RecordType>\n',
    'workflows/Depot__c.workflow-meta.xml': '<?xml version="1.0" encoding="UTF-8"?>\n<Workflow xmlns="http://soap.sforce.com/2006/04/metadata">\n    <alerts>\n        <fullName>Tell_Region</fullName>\n        <description>Tell the region</description>\n        <protected>false</protected>\n        <recipients>\n            <field>Region__c</field>\n            <type>email</type>\n        </recipients>\n        <template>unfiled$public/Depot_Note</template>\n    </alerts>\n</Workflow>\n',
  };
  smallOrg(files, ({ root }) => {
    const label = (src, dst) => explain(root, 'dev', src, `CustomField:${dst}`).semantic;
    assert.equal(label('CustomField:Depot__c.Open_Weight__c', 'Shipment__c.Status__c'), S.READS, 'the filter of a roll-up summary');
    assert.equal(label('CustomField:Shipment__c.Backup_Depot__c', 'Depot__c.Region__c'), S.READS, 'a lookup filter on the object the lookup points at');
    assert.equal(label('CustomField:Shipment__c.Backup_Depot__c', 'Shipment__c.Priority__c'), S.READS, 'a lookup filter on the record itself');
    assert.equal(label('CustomField:Shipment__c.Limit_Copy__c', 'Limits__c.Max_Weight__c'), S.READS, 'a default value that reads a custom setting');
    assert.equal(label('RecordType:Shipment__c.Express', 'Shipment__c.Priority__c'), S.REFERENCES, 'the picklist values of a record type');
    assert.equal(label('Workflow:Depot__c', 'Depot__c.Region__c'), S.READS, 'the recipient of an e-mail alert');
  });
});

// ------------------------------------------------------------------ pages, reports, access

test('access: the same field is open to one persona and closed to another', () => {
  const { root, cfg } = org();
  const agent = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'agent', permission_sets: ['Freight_Agent'] } });
  assert.equal(agent.semantic, S.ALLOW);
  assert.match(agent.reasons[0], /PermissionSet:Freight_Agent/);
  const clerk = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'clerk', profile: 'Depot Clerk', assignments: 'complete' } });
  assert.equal(clerk.semantic, S.DENY);
  assert.match(clerk.reasons.join(' '), /Every source of "clerk" was read and the list of sources is complete/);
});

test('access: no missing grant is inferred from a profile file that does not mention the field', () => {
  const { root, cfg } = org();
  // even with a complete list of sources: the profile file says nothing about the shipment object
  const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'basic', profile: 'Freight Basic', assignments: 'complete' } });
  assert.equal(r.semantic, S.UNKNOWN);
  assert.match(r.reasons.join(' '), /does not mention this field\. A profile file only holds what was retrieved with it, so this is not a "no"/);
  // a permission set that was never retrieved is "not read", not "gives nothing"
  const gone = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'x', permission_sets: ['Not_Retrieved'], assignments: 'complete' } });
  assert.equal(gone.semantic, S.UNKNOWN);
  assert.match(gone.reasons[0], /Not read, so what they give is not known: PermissionSet:Not_Retrieved/);
});

test('scope: a report folder left out by the configuration is a gap, and its names do not leak', () => {
  const { root } = org();
  // the dashboard uses a report in the folder that is left out
  const cov = Object.fromEntries(G.graphSummary(root, 'dev').coverage.map((c) => [c.type, c]));
  assert.equal(cov.Report.semantic, S.PARTIAL);
  assert.match(cov.Report.note, /brain\.exclude_folders were left out/);
  assert.deepEqual(G.unknownsOf(root, 'dev', 'Dashboard:Freight/Ops_Board').unknowns.map((u) => u.kind), ['outside_scope']);
  // not found by a search, not counted, and asking for it by name is the same as asking for a name that does not exist
  const hit = G.findAll(root, 'dev', 'Margins');
  assert.deepEqual([hit.total, hit.shown], [0, 0]);
  assert.equal(G.card(root, 'dev', 'Dashboard:Freight/Ops_Board').out.uses, 1, 'only the report in scope is counted');
  const missing = (ref) => { try { G.card(root, 'dev', ref); return null; } catch (e) { return e.code; } };
  assert.equal(missing('Report:Finance_Private/Margins'), 'NOT_IN_GRAPH');
  assert.equal(missing('Report:Finance_Private/Margins'), missing('Report:No_Such_Folder/Nothing'));
  const everything = JSON.stringify([G.graphSummary(root, 'dev'), G.unknownsOf(root, 'dev'), verifyGraph(root, 'dev'), G.impact(root, 'dev', 'Report:Freight/Open_Shipments'), G.findAll(root, 'dev', 'Finance')]);
  assert.ok(!everything.includes('Margins'), 'the name of the report that is out of scope is nowhere in the answers');
  // the note that says the scope is limited is the same whatever was asked
  assert.equal(G.findAll(root, 'dev', 'Margins').scope, G.findAll(root, 'dev', 'Weight').scope);
});

// ------------------------------------------------------------------ configured, observed, failed

test('behaviour: the configured automation, one observed run and a failed expectation are answered apart from each other', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    writeTree(path.join(root, SRC), FREIGHT);
    B.buildBrain(root, cfg, 'dev');
    // a run was observed: the trigger ran, a queued job ran later under its own id, and one assertion failed
    recordObservation(root, cfg, 'dev', { run: 'run-7', kind: 'executed', ref: 'ApexTrigger:ShipmentTrigger', at: '2026-01-05T10:00:00.000Z', detail: { event: 'before update' } });
    recordObservation(root, cfg, 'dev', { run: 'job-7001', parent_run: 'run-7', kind: 'executed', ref: 'ApexClass:DepotSyncJob', at: '2026-01-05T10:00:04.000Z', detail: { started_by: 'System.enqueueJob' } });
    recordObservation(root, cfg, 'dev', { run: 'run-7', kind: 'assertion_failed', ref: 'ApexClass:ShipmentRulesTest', at: '2026-01-05T10:00:05.000Z', detail: { method: 'closesOpenShipments', message: 'Expected: Closed, Actual: Open' } });
    const steps = [{ id: 'AC1', text: 'A closed shipment frees capacity at its depot.', refs: ['ApexClass:DepotSyncJob', 'Flow:Shipment_After_Save'] }];
    const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update', run: 'run-7', steps });
    // may run: read from metadata, labelled as a candidate
    const may = Object.fromEntries(b.may_run.map((m) => [m.ref, m]));
    assert.equal(may['Flow:Shipment_After_Save'].semantic, 'CANDIDATE');
    assert.equal(may['ApexClass:DepotSyncJob'].asynchronous, true, 'work that starts after the commit is part of what may run');
    // ran: only what was observed, each with the run it belongs to; the queued job is tied to the run that started it
    assert.deepEqual(b.ran.map((r) => `${r.ref} ${r.run} ${r.semantic}`), ['ApexTrigger:ShipmentTrigger run-7 OBSERVED', 'ApexClass:DepotSyncJob job-7001 OBSERVED']);
    assert.equal(b.ran[1].started_by_run, 'run-7');
    assert.ok(!b.ran.some((r) => r.ref === 'Flow:Shipment_After_Save'), 'a flow that may run and was not observed is not in "ran"');
    // which assertion failed
    assert.deepEqual(b.failed_assertions.map((f) => `${f.ref}.${f.method}: ${f.message}`), ['ApexClass:ShipmentRulesTest.closesOpenShipments: Expected: Closed, Actual: Open']);
    // the business step: joined to metadata, to what was observed and to the tests that name it
    const step = b.steps[0];
    assert.deepEqual(step.candidates.map((c) => c.ref).sort(), ['ApexClass:DepotSyncJob', 'Flow:Shipment_After_Save']);
    assert.deepEqual(step.observed.map((o) => o.ref), ['ApexClass:DepotSyncJob']);
    assert.equal(step.supported.length, 1, 'a candidate that was also observed in this run is a supported cause, not a proven one');
    assert.equal(step.supported[0].semantic, 'SUPPORTED_CAUSE');
    assert.equal(step.not_observed[0].ref, 'Flow:Shipment_After_Save');
  } finally { cleanup(ws); }
});

test('behaviour: a test that only names a class or saves an object is a link to look at, never coverage', () => {
  const { root, cfg } = org();
  const named = link('ApexClass:ShipmentRulesTest', 'tests', 'ApexClass:ShipmentRules');
  assert.equal(named.semantic, S.TEST_REFERENCE);
  const saves = link('ApexClass:ShipmentRulesTest', 'tests', 'ApexTrigger:ShipmentTrigger');
  assert.equal(saves.semantic, S.TEST_CANDIDATE);
  assert.equal(saves.confidence, 'inferred');
  const b = behaviour(root, cfg, 'dev', { object: 'Shipment__c', event: 'update' });
  assert.ok(b.tests.length >= 1);
  for (const t of b.tests) { assert.ok([S.TEST_REFERENCE, S.TEST_CANDIDATE].includes(t.link)); assert.equal(t.coverage, 'NOT_MEASURED'); }
  const im = G.impact(root, 'dev', 'ApexClass:ShipmentRules');
  assert.deepEqual(im.tests.map((t) => `${t.ref} ${t.link} ${t.coverage}`), ['ApexClass:ShipmentRulesTest TEST_REFERENCE not measured']);
  assert.match(G.testsOf(root, 'dev', ['ApexClass:ShipmentRules']).note, /it is not coverage/);
  assert.ok(!JSON.stringify(b).toLowerCase().includes('"covered"') && !JSON.stringify(b).includes('COVERS'));
});

// ------------------------------------------------------------------ one situation per test: direct links

test('link: a field on the right side of an Apex assignment is read', () => {
  const p = proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Weight__c').find((x) => x.scope === 'ShipmentRules.chargeFor');
  assert.equal(p.semantic, S.READS);
  assert.equal(p.line, lineIn(FREIGHT, cls('ShipmentRules'), 'Decimal weight = s.Weight__c;'));
});

test('link: the same statement inside a comment gives no link', () => {
  const a = ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.NO_STATIC_EDGE);
  assert.deepEqual(a.links, []);
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Status__c').semantic, S.NO_STATIC_EDGE);
});

test('link: a field selected in a query is queried', () => {
  const p = proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Weight__c').find((x) => x.scope === 'ShipmentRules.open');
  assert.equal(p.semantic, S.QUERIES);
  assert.equal(link('ApexClass:ShipmentRules', 'queries', 'CustomObject:Depot__c').semantic, S.QUERIES);
});

test('link: a before-save assignment may write the field', () => {
  // in a flow
  assert.equal(link('Flow:Shipment_Before_Save', 'writes', 'CustomField:Shipment__c.Priority__c').semantic, S.MAY_WRITE);
  // in a before trigger, on the records being saved
  const t = link('ApexTrigger:ShipmentTrigger', 'writes', 'CustomField:Shipment__c.Carrier_Note__c');
  assert.equal(t.semantic, S.MAY_WRITE);
  assert.match(t.proofs[0].detail, /the record a before trigger is saving/);
  // in the class the before trigger hands those records to
  assert.equal(link('ApexClass:ShipmentHandler', 'writes', 'CustomField:Shipment__c.Priority__c').semantic, S.MAY_WRITE);
});

test('limit: "no link" is only said of a file whose reader leaves nothing out', () => {
  // the Visualforce page shows Weight__c in a merge field. The reader of pages reads the controller, not merge fields.
  const a = ask('ApexPage:ShipmentPrint', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.UNKNOWN, 'not NO_STATIC_EDGE: the field is in the part of the file that is not read');
  assert.match(a.limits[0].reason, /A file of the type ApexPage is read in part only.*Merge fields in the page are not/);
  // a before trigger that assigns inside "if (Trigger.isAfter)" does not save that value
  const r = analyzeApex('trigger T on Case (before update, after update) {\n  if (Trigger.isAfter) {\n    for (Case c : Trigger.new) { c.Reason = \'x\'; }\n  }\n  if (Trigger.isBefore) {\n    for (Case c : Trigger.new) { c.Origin = \'y\'; }\n  }\n}', { ...ctxOf({ case: 'Case' }), self: 'T' });
  assert.deepEqual(r.edges.filter((e) => e.kind === 'writes').map((e) => `${e.dst} ${e.semantic}`), ['CustomField:Case.Reason ASSIGNS', 'CustomField:Case.Origin MAY_WRITE']);
});

test('link: an ordinary local variable gives no link to a field with a similar name', () => {
  // "Integer status = weight * 2": the locals "status" and "weight" are not the fields Status__c and Weight__c
  const r = analyzeApex('public class A {\n  Integer twice(Integer weight) {\n    Integer status = weight * 2;\n    return status;\n  }\n}', { ...ctxOf({ shipment__c: 'Shipment__c' }), fieldOwners: () => ['Shipment__c'] });
  assert.deepEqual(r.edges, []);
  assert.deepEqual(r.unknowns, [], 'and the file holds no place the reader could not follow');
  // in the invented org: a class with such locals, asked about the fields of the same words
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Status__c').semantic, S.NO_STATIC_EDGE);
  assert.equal(ask('ApexClass:ParcelNotes', 'CustomField:Shipment__c.Weight__c').semantic, S.NO_STATIC_EDGE);
  assert.deepEqual(linksOut('ApexClass:ParcelNotes').filter((l) => /Status__c|Weight__c/.test(l.dst)), []);
});

test('link: a field imported by a Lightning web component is referenced', () => {
  const l = link('LightningComponentBundle:shipmentCard', 'reads', 'CustomField:Shipment__c.Status__c');
  assert.equal(l.semantic, S.REFERENCES);
  assert.match(l.proofs[0].file, /shipmentCard\.js$/);
});

test('link: a validation formula reads the fields it names', () => {
  const l = link('ValidationRule:Shipment__c.Weight_Positive', 'reads', 'CustomField:Shipment__c.Weight__c');
  assert.equal(l.semantic, S.READS);
  assert.equal(l.confidence, 'proven');
});

test('link: a report column displays the field', () => {
  const l = link('Report:Freight/Open_Shipments', 'shows', 'CustomField:Shipment__c.Weight__c');
  assert.equal(l.semantic, S.DISPLAYS);
  assert.equal(l.detail, 'report column');
  assert.equal(link('Report:Freight/Open_Shipments', 'reads', 'CustomField:Shipment__c.Status__c').detail, 'report filter');
  assert.deepEqual(G.unknownsOf(org().root, 'dev', 'Report:Freight/Open_Shipments').unknowns.map((u) => u.kind), ['column_tokens'], 'a standard column token is counted, not guessed');
});

test('link: a dashboard reaches a field only through its report', () => {
  const a = ask('Dashboard:Freight/Ops_Board', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.INDIRECT);
  assert.deepEqual(a.indirect.map((i) => i.via), ['Report:Freight/Open_Shipments']);
  assert.equal(a.indirect[0].then[0].semantic, S.DISPLAYS);
});

test('link: a merge field in an e-mail template reads the field', () => {
  const body = link('EmailTemplate:Freight/Shipment_Delayed', 'reads', 'CustomField:Shipment__c.Carrier_Note__c');
  assert.equal(body.semantic, S.READS);
  assert.match(body.proofs[0].file, /Shipment_Delayed\.email$/);
  assert.match(link('EmailTemplate:Freight/Shipment_Delayed', 'reads', 'CustomField:Shipment__c.Weight__c').proofs[0].file, /-meta\.xml$/, 'the subject line is read too');
});

test('link: a layout displays the field', () => {
  const l = link('Layout:Shipment__c-Shipment Layout', 'shows', 'CustomField:Shipment__c.Weight__c');
  assert.equal(l.semantic, S.DISPLAYS);
  assert.equal(l.detail, 'Edit');
});

test('link: a field permission in a permission set is a grant candidate', () => {
  const l = link('PermissionSet:Freight_Agent', 'grants', 'CustomField:Shipment__c.Cost__c');
  assert.equal(l.semantic, S.GRANT_CANDIDATE);
  assert.equal(l.detail, 'read, edit');
  assert.match(SEMANTICS.GRANT_CANDIDATE.means, /Who has it depends on assignments/);
});

test('link: a trigger calls its handler class', () => {
  const l = link('ApexTrigger:ShipmentTrigger', 'calls', 'ApexClass:ShipmentHandler');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'stamp');
  assert.equal(l.proofs[0].condition, 'Trigger.isBefore');
});

test('link: a value set on a record that is never saved is only assigned', () => {
  const a = ask('ApexClass:ShipmentRules', 'CustomField:Shipment__c.Cost__c');
  assert.equal(a.semantic, S.ASSIGNS);
  assert.deepEqual(a.semantics, [S.ASSIGNS]);
  assert.equal(a.links[0].proofs[0].scope, 'ShipmentRules.sketch');
});

test('link: an update statement may persist records of the object', () => {
  const l = link('ApexClass:ShipmentRules', 'dml', 'CustomObject:Shipment__c');
  assert.equal(l.semantic, S.MAY_PERSIST);
  assert.equal(l.proofs[0].line, lineIn(FREIGHT, cls('ShipmentRules'), 'update rows;'));
  assert.equal(link('Flow:Shipment_After_Save', 'dml', 'CustomObject:Depot__c').semantic, S.MAY_PERSIST);
});

// ------------------------------------------------------------------ one situation per test: across objects

test('link: a formula on a case that reads a field of its account reads the parent', () => {
  const l = link('CustomField:Case.Freight_Tier_Of_Account__c', 'reads', 'CustomField:Account.Freight_Tier__c');
  assert.equal(l.semantic, S.READS_PARENT);
  assert.equal(l.proofs[0].via, 'Account');
  assert.equal(link('CustomField:Shipment__c.Depot_Region__c', 'reads', 'CustomField:Depot__c.Region__c').semantic, S.READS_PARENT);
});

test('link: a query through a child relationship queries the child object', () => {
  const p = proofs('ApexClass:ShipmentRules', 'queries', 'CustomObject:Shipment__c').find((x) => x.scope === 'ShipmentRules.withShipments');
  assert.equal(p.semantic, S.QUERIES_CHILD);
  assert.equal(p.via, 'Shipments__r');
  assert.equal(proofs('ApexClass:ShipmentRules', 'reads', 'CustomField:Shipment__c.Status__c')[0].semantic, S.QUERIES_CHILD);
  // a child relationship whose lookup is not in the source is an unknown, not a guess
  const r = analyzeApex('public class A {\n  void f() { List<Account> a = [SELECT Id, (SELECT Id FROM Contacts) FROM Account]; }\n}', { ...ctxOf({ account: 'Account' }), child: () => null });
  assert.deepEqual(r.unknowns.map((u) => u.kind), ['child_query']);
  assert.deepEqual(r.edges.filter((e) => e.kind === 'queries').map((e) => e.dst), ['CustomObject:Account']);
});

test('link: a flow calls its subflow', () => {
  const l = link('Flow:Shipment_After_Save', 'calls', 'Flow:Shipment_Sub_A');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'subflow');
});

test('link: a flow calls invocable Apex', () => {
  const l = link('Flow:Shipment_After_Save', 'calls', 'ApexClass:ShipmentNotifier');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'Apex action');
  assert.ok(G.card(org().root, 'dev', 'ApexClass:ShipmentNotifier').facts.annotations.includes('@InvocableMethod'));
});

test('link: code behind a custom metadata switch is guarded by it', () => {
  const l = link('ApexClass:RateEngine', 'guarded_by', 'CustomField:Freight_Switch__mdt.Enabled__c');
  assert.equal(l.semantic, S.GUARDED_BY);
  assert.match(l.detail, /^condition: Freight_Switch__mdt\.getInstance\('Rates'\)\.Enabled__c$/);
  assert.equal(link('ValidationRule:Shipment__c.Weight_Positive', 'guarded_by', 'CustomField:Freight_Limits__c.Max_Weight__c').semantic, S.GUARDED_BY);
});

test('link: a class of a package and a class of the org with the same name are two components', () => {
  const same = sameName(org().root, 'dev', 'RateHelper', { type: 'ApexClass' });
  assert.equal(same.semantic, S.SEPARATE_NODES);
  assert.deepEqual(same.nodes.map((n) => `${n.ref} ${n.namespace}`), ['ApexClass:RateHelper null', 'ApexClass:shipx__RateHelper shipx']);
  // Dispatcher calls both, each on its own line
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:shipx__RateHelper').proofs[0].line, lineIn(FREIGHT, cls('Dispatcher'), 'shipx.RateHelper.rate();'));
  assert.equal(link('ApexClass:Dispatcher', 'calls', 'ApexClass:RateHelper').proofs[0].line, lineIn(FREIGHT, cls('Dispatcher'), '        RateHelper.rate();'));
  // a variable of the package type is not the class of the org either
  const r = analyzeApex('public class A {\n  void f() { shipx.RateHelper h = new shipx.RateHelper(); h.rate(); }\n}', { ...ctxOf({}, { ratehelper: 'RateHelper' }), isNamespace: (n) => n === 'shipx' });
  assert.deepEqual([...new Set(r.edges.filter((e) => e.kind === 'calls').map((e) => e.dst))], ['ApexClass:shipx__RateHelper']);
  // the same for fields: Status__c and shipx__Status__c on one object
  assert.ok(sameName(org().root, 'dev', 'Status__c', { type: 'CustomField' }).nodes.some((n) => n.ref === 'CustomField:Shipment__c.shipx__Status__c' && n.namespace === 'shipx'));
});

test('link: the same field name on two objects is two components', () => {
  const same = sameName(org().root, 'dev', 'Status__c', { type: 'CustomField' });
  assert.equal(same.semantic, S.SEPARATE_NODES);
  assert.ok(same.nodes.some((n) => n.ref === 'CustomField:Depot__c.Status__c') && same.nodes.some((n) => n.ref === 'CustomField:Shipment__c.Status__c'));
  // who writes which: the shipment field has writers the depot field does not have
  const writers = (ref) => G.links(org().root, 'dev', ref, { dir: 'in', kind: 'writes', limit: 100 }).items.map((i) => i.src);
  assert.ok(writers('CustomField:Shipment__c.Status__c').includes('ApexClass:ShipmentService'));
  assert.deepEqual(writers('CustomField:Depot__c.Status__c'), ['ApexClass:ShipmentRules']);
});

test('link: a Lightning web component calls the Apex method it imports', () => {
  const l = link('LightningComponentBundle:shipmentCard', 'calls', 'ApexClass:ShipmentRules');
  assert.equal(l.semantic, S.CALLS);
  assert.equal(l.detail, 'open');
});

test('link: a queueable started after the save is scheduled work', () => {
  const l = link('ApexTrigger:ShipmentTrigger', 'enqueues', 'ApexClass:DepotSyncJob');
  assert.equal(l.semantic, S.SCHEDULES);
  assert.equal(l.detail, 'queueable');
  assert.equal(l.proofs[0].phase, 'after_commit');
  assert.equal(l.proofs[0].condition, 'Trigger.isAfter');
  const last = G.runsOn(org().root, 'dev', 'Shipment__c', 'update').steps.at(-1);
  assert.equal(last.step, '20');
  assert.ok(last.items.some((i) => i.ref === 'ApexClass:DepotSyncJob'));
});

test('link: two components that call each other end the walk with a clear mark', () => {
  const { root } = org();
  const t = trace(root, 'dev', 'ApexClass:Ping');
  assert.equal(t.semantic, S.CYCLE_TRUNCATED);
  assert.deepEqual(t.cycles, [{ at: 'ApexClass:Ping', path: ['ApexClass:Ping', 'ApexClass:Pong', 'ApexClass:Ping'], semantic: S.CYCLE_TRUNCATED }]);
  assert.equal(t.steps.length, 2, 'each call is walked once');
  // two subflows that call each other: the same
  const f = trace(root, 'dev', 'Flow:Shipment_Sub_A');
  assert.equal(f.cycles.length, 1);
  assert.equal(f.visited, 2);
  // and the impact question ends too
  assert.ok(G.impact(root, 'dev', 'ApexClass:Ping', { depth: 4 }).total >= 1);
});

// ------------------------------------------------------------------ one situation per test: what cannot be seen

test('limit: a query put together from pieces of text is unknown', () => {
  const a = ask('ApexClass:DynamicOps', 'CustomField:Shipment__c.Weight__c');
  assert.equal(a.semantic, S.UNKNOWN);
  assert.ok(a.limits[0].places.some((p) => p.kind === 'dynamic_soql' && p.line === lineIn(FREIGHT, cls('DynamicOps'), 'Database.query(')));
});

test('limit: a field set by a name that is only known at run time is unknown', () => {
  const a = ask('ApexClass:DynamicOps', 'CustomField:Shipment__c.Status__c');
  assert.equal(a.semantic, S.UNKNOWN);
  assert.deepEqual(a.limits[0].places.filter((p) => p.kind === 'dynamic_field').map((p) => p.line), [lineIn(FREIGHT, cls('DynamicOps'), "s.put(fieldName, 'x')"), lineIn(FREIGHT, cls('DynamicOps'), "s.put('Status' + '__c', 'y')")]);
  assert.deepEqual(a.links, [], 'the piece of text that looks like a field name made no link');
});

test('limit: the body of a managed class is restricted', () => {
  const { root } = org();
  const a = ask('ApexClass:shipx__RateHelper', 'CustomField:Shipment__c.Status__c');
  assert.equal(a.semantic, S.RESTRICTED);
  const c = G.card(root, 'dev', 'ApexClass:shipx__RateHelper');
  assert.ok(c.flags.includes('restricted') && c.flags.includes('managed'));
  assert.deepEqual(c.unknowns.map((u) => u.kind), ['restricted_body']);
  assert.deepEqual(c.out, {}, 'nothing is claimed about what it does');
});

test('limit: a metadata type that is switched off was not scanned', () => {
  // the invented org has reports; the fixture of the older tests has none and the default configuration does not ask for them
  const ws = makeWorkspace();
  try {
    B.buildBrain(ws.root, ws.cfg, 'dev');
    const cov = Object.fromEntries(G.graphSummary(ws.root, 'dev').coverage.map((c) => [c.type, c]));
    assert.equal(cov.Report.semantic, S.NOT_SCANNED);
    assert.equal(cov.Report.status, 'not_scanned');
    assert.equal(cov.Dashboard.semantic, S.NOT_SCANNED);
    // a type that is asked for and has nothing in the source is a different answer: not known, not "switched off"
    assert.equal(cov.Layout.semantic, S.UNKNOWN);
    const limits = consumers(ws.root, 'dev', 'CustomField:Case.Escalation_Reason__c').limits;
    assert.ok(limits.some((l) => l.area === 'Report' && l.semantic === S.NOT_SCANNED), 'the answer to "who uses this field" says that reports were not looked at');
  } finally { cleanup(ws); }
});

test('limit: a consumer outside the org is unknown, never "none"', () => {
  const { root } = org();
  const c = consumers(root, 'dev', 'CustomField:Shipment__c.Weight__c');
  const outside = c.limits.find((l) => l.area === 'outside the org metadata');
  assert.equal(outside.semantic, S.UNKNOWN);
  assert.match(outside.reason, /reporting tools and API clients/);
  const im = G.impact(root, 'dev', 'CustomField:Shipment__c.Weight__c');
  assert.ok(im.limits.some((l) => l.area === 'outside the org metadata' && l.semantic === S.UNKNOWN));
  assert.ok(im.unknowns.some((u) => /Integrations/.test(u)));
});

test('limit: a call on a class that is not in the source is unknown', () => {
  const a = ask('ApexClass:DynamicOps', 'ApexClass:ShipmentService');
  assert.equal(a.semantic, S.UNKNOWN);
  const place = a.limits[0].places.find((p) => p.kind === 'unresolved_receiver');
  assert.equal(place.line, lineIn(FREIGHT, cls('DynamicOps'), 'MissingPlanner.plan(s);'));
  assert.match(place.detail, /MissingPlanner, which is not a class in the retrieved source/);
  // a variable whose type is not in the source: the same
  const r = analyzeApex('public class A {\n  void f(GonePlanner p) { p.plan(); }\n}', ctxOf());
  assert.deepEqual(r.unknowns.map((u) => `${u.kind} ${u.line}`), ['unresolved_receiver 2']);
});

test('limit: a component loaded by a name built at run time is unknown', () => {
  const { root } = org();
  const u = G.unknownsOf(root, 'dev', 'LightningComponentBundle:shipmentCard').unknowns;
  assert.deepEqual(u.map((x) => `${x.kind} ${x.line}`), [`dynamic_component ${lineIn(FREIGHT, 'lwc/shipmentCard/shipmentCard.js', "import('c/' + name)")}`]);
  assert.equal(ask('LightningComponentBundle:shipmentCard', 'LightningComponentBundle:anyOther').semantic, S.UNKNOWN);
  assert.equal(ask('ApexClass:DynamicOps', 'ApexClass:RateHelper').limits[0].places[0].kind, 'dynamic_type');
});

// ------------------------------------------------------------------ one situation per test: order and access

test('order: only what is active is listed as running; what is switched off is listed apart with the reason, and a status nobody stated is not known', () => {
  const recFlow = (name, { status = 'Active', when = 'RecordBeforeSave' } = {}) => Object.values(flow(name, `    <processType>AutoLaunchedFlow</processType>\n    <start>\n        <object>Parcel__c</object>\n        <recordTriggerType>CreateAndUpdate</recordTriggerType>\n        <triggerType>${when}</triggerType>\n    </start>\n${status === null ? '' : `    <status>${status}</status>\n`}`))[0];
  const offTrigger = apex('ParcelOffTrigger', 'trigger ParcelOffTrigger on Parcel__c (before insert) {\n}', { trigger: true });
  const offMeta = Object.keys(offTrigger).find((f) => f.endsWith('-meta.xml'));
  // a trigger whose -meta.xml file is not in the source: nothing states its status
  const bareTrigger = Object.fromEntries(Object.entries(apex('ParcelBareTrigger', 'trigger ParcelBareTrigger on Parcel__c (before insert) {\n}', { trigger: true })).filter(([f]) => !f.endsWith('-meta.xml')));
  smallOrg({
    ...customObject('Parcel__c'), ...field('Parcel__c', 'Weight__c', '    <type>Number</type>\n    <precision>10</precision>\n    <scale>2</scale>'),
    'flows/F_Active.flow-meta.xml': recFlow('F_Active'), 'flows/F_Draft.flow-meta.xml': recFlow('F_Draft', { status: 'Draft' }), 'flows/F_InvalidDraft.flow-meta.xml': recFlow('F_InvalidDraft', { status: 'InvalidDraft' }),
    'flows/F_Obsolete.flow-meta.xml': recFlow('F_Obsolete', { status: 'Obsolete' }), 'flows/F_NoStatus.flow-meta.xml': recFlow('F_NoStatus', { status: null }), 'flows/After_Active.flow-meta.xml': recFlow('After_Active', { when: 'RecordAfterSave' }),
    ...rule('Parcel__c', 'Weight_Is_Set', 'ISBLANK(Weight__c)', true), ...rule('Parcel__c', 'Old_Rule', 'Weight__c < 0', false),
    ...apex('ParcelTrigger', 'trigger ParcelTrigger on Parcel__c (before insert, before update) {\n  for (Parcel__c p : Trigger.new) { p.Weight__c = 1; }\n}', { trigger: true }),
    ...offTrigger, [offMeta]: offTrigger[offMeta].replace('<status>Active</status>', '<status>Inactive</status>'),
    ...bareTrigger,
  }, ({ root, cfg }) => {
    const r = G.runsOn(root, 'dev', 'Parcel__c', 'insert');
    const names = (n) => (r.steps.find((s) => s.step === n)?.items || []).map((i) => i.name);
    // the steps hold what runs, and nothing else
    assert.deepEqual([names('3'), names('4'), names('5'), names('14')], [['F_Active'], ['ParcelTrigger'], ['Parcel__c.Weight_Is_Set'], ['After_Active']]);
    assert.ok(r.steps.every((s) => s.items.every((i) => i.status === 'Active')), 'every item of a step is active');
    assert.equal(r.steps.find((s) => s.step === '3').ordered, true, 'one flow runs in this step: there is no order to doubt');
    // the count counts what runs
    assert.deepEqual([r.components, r.not_running, r.status_not_known], [4, 5, 2]);
    assert.equal(r.components, r.steps.reduce((n, s) => n + s.items.length, 0));
    // what is on the object and does not run: each with its place in the save and the reason
    assert.deepEqual(r.does_not_run.map((i) => [i.ref, i.step, i.status, i.why]), [
      ['Flow:F_Draft', '3', 'Draft', 'its status is Draft'], ['Flow:F_InvalidDraft', '3', 'InvalidDraft', 'its status is InvalidDraft'], ['Flow:F_Obsolete', '3', 'Obsolete', 'its status is Obsolete'],
      ['ApexTrigger:ParcelOffTrigger', '4', 'Inactive', 'its status is Inactive'], ['ValidationRule:Parcel__c.Old_Rule', '5', 'Inactive', 'it is not active'],
    ]);
    // a status that no file states is not known: it is neither "runs" nor "does not run"
    assert.deepEqual(r.not_known.map((i) => [i.ref, i.step, i.status, i.why]), [['Flow:F_NoStatus', '3', null, 'the flow file names no status'], ['ApexTrigger:ParcelBareTrigger', '4', null, 'the status of the trigger was not read: its -meta.xml file is not in the source']]);
    // on an update, a trigger that is written for insert only is in none of the lists
    const up = G.runsOn(root, 'dev', 'Parcel__c', 'update');
    assert.ok(![...up.does_not_run, ...up.not_known].some((i) => /ParcelOffTrigger|ParcelBareTrigger/.test(i.ref)));
    // "what is touched by a change": every one of them is listed, and none that does not run is labelled as running
    const im = Object.fromEntries(G.impact(root, 'dev', 'CustomObject:Parcel__c').levels.flat().map((x) => [x.ref, x]));
    assert.deepEqual([im['Flow:F_Active'].semantic, im['Flow:F_Active'].not_running, im['ValidationRule:Parcel__c.Weight_Is_Set'].semantic], [S.RUNS_ON, undefined, S.RUNS_ON]);
    for (const name of ['F_Draft', 'F_InvalidDraft', 'F_Obsolete']) assert.deepEqual([im[`Flow:${name}`].semantic, im[`Flow:${name}`].not_running, im[`Flow:${name}`].would_be, /its status is/.test(im[`Flow:${name}`].why)], [S.DRAFT_ONLY, true, S.RUNS_ON, true], name);
    assert.deepEqual([im['ValidationRule:Parcel__c.Old_Rule'].semantic, im['ValidationRule:Parcel__c.Old_Rule'].not_running, im['ApexTrigger:ParcelOffTrigger'].semantic, im['ApexTrigger:ParcelOffTrigger'].not_running], [S.INACTIVE, true, S.INACTIVE, true]);
    assert.deepEqual([im['Flow:F_NoStatus'].semantic, im['Flow:F_NoStatus'].not_running, im['Flow:F_NoStatus'].status_not_known, im['Flow:F_NoStatus'].would_be], [S.UNKNOWN, undefined, true, S.RUNS_ON]);
    // the three lists of a save say the same
    const b = behaviour(root, cfg, 'dev', { object: 'Parcel__c', event: 'insert' });
    assert.deepEqual(b.may_run.map((m) => m.ref), ['Flow:F_Active', 'ApexTrigger:ParcelTrigger', 'ValidationRule:Parcel__c.Weight_Is_Set', 'Flow:After_Active']);
    assert.deepEqual(b.does_not_run.map((m) => m.ref), r.does_not_run.map((i) => i.ref));
    assert.deepEqual(b.unknown.map((m) => [m.ref, m.why]), [['Flow:F_NoStatus', 'the flow file names no status; it may run here'], ['ApexTrigger:ParcelBareTrigger', 'the status of the trigger was not read: its -meta.xml file is not in the source; it may run here']]);
    // the picture shows what does not run in a row of its own
    const svg = lanesSvg(r);
    assert.match(svg, /Configured here, does not run/);
    assert.match(svg, /Status not known/);
  });
  // the labels say what they mean
  assert.match(SEMANTICS.INACTIVE.means, /validation rule/);
});

test('order: two flows with the same trigger order value run in the order of their API names', () => {
  // two flows called B and A on one object, both with trigger order 5; the file of B is written first
  const ws = makeWorkspace();
  try {
    const one = (name) => Object.values(flow(name, '    <processType>AutoLaunchedFlow</processType>\n    <start>\n        <object>Parcel__c</object>\n        <recordTriggerType>Create</recordTriggerType>\n        <triggerType>RecordBeforeSave</triggerType>\n    </start>\n    <status>Active</status>\n    <triggerOrder>5</triggerOrder>'))[0];
    writeTree(path.join(ws.root, SRC), { ...customObject('Parcel__c'), 'flows/B.flow-meta.xml': one('B'), 'flows/A.flow-meta.xml': one('A') });
    B.buildBrain(ws.root, ws.cfg, 'dev');
    const first = G.runsOn(ws.root, 'dev', 'Parcel__c', 'insert').steps.find((s) => s.step === '3');
    assert.deepEqual(first.items.map((i) => i.name), ['A', 'B']);
    assert.equal(first.ties[0].label, 'A_FIRST');
    assert.deepEqual([first.ties[0].semantic, first.ties[0].first, first.ordered], [S.NAME_ORDER, 'A', true]);
  } finally { cleanup(ws); }
  // the same in the invented org, between other flows
  const step = G.runsOn(org().root, 'dev', 'Shipment__c', 'insert').steps.find((s) => s.step === '3');
  const names = step.items.map((i) => i.name);
  assert.ok(names.indexOf('A_Shipment_Order') < names.indexOf('B_Shipment_Order'), 'A before B, although the file of B is read first');
  assert.deepEqual(step.ties, [{ order: 50, flows: ['A_Shipment_Order', 'B_Shipment_Order'], first: 'A_Shipment_Order', rule: 'the same trigger order value: by API name', semantic: S.NAME_ORDER, label: firstLabel('A_Shipment_Order') }]);
  assert.equal(step.ordered, true);
});

test('access: a profile that was not retrieved completely gives an unknown answer', () => {
  const { root, cfg } = org();
  const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Weight__c', persona: { name: 'basic', profile: 'Freight Basic' } });
  assert.equal(r.semantic, S.UNKNOWN);
  assert.equal(r.basis, 'not enough was read');
});

test('access: a field muted in one group still needs a look at the other grants', () => {
  const { root, cfg } = org();
  const g = groupAccess(root, 'dev', { group: 'Freight_Team', field: 'Shipment__c.Cost__c' });
  assert.equal(g.semantic, S.CHECK_OTHER_GRANTS);
  assert.equal(g.sources[0].muted_here, true);
  // the muting works inside the group only: the same user with the permission set outside the group has the field
  const both = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'both', permission_sets: ['Freight_Agent'], permission_set_groups: ['Freight_Team'] } });
  assert.equal(both.semantic, S.ALLOW);
  // a field the group does not mute is given by the group
  assert.equal(groupAccess(root, 'dev', { group: 'Freight_Team', field: 'Shipment__c.Weight__c' }).semantic, S.ALLOW);
  assert.equal(link('MutingPermissionSet:Freight_Team_Muting', 'mutes', 'CustomField:Shipment__c.Cost__c').semantic, S.CHECK_OTHER_GRANTS);
});

test('access: a field that may be edited is still denied when the record cannot be reached', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  try {
    writeTree(path.join(root, SRC), FREIGHT);
    B.buildBrain(root, cfg, 'dev');
    const persona = { name: 'agent', permission_sets: ['Freight_Agent'] };
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona }).semantic, S.ALLOW, 'the grants alone say yes');
    // the org refused the record when it was read as this persona, after the grants were read
    recordObservation(root, cfg, 'dev', { kind: 'access_refused', ref: 'CustomObject:Shipment__c', detail: { persona: 'agent', what: 'the record was not readable as this user' } });
    const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona });
    assert.equal(r.semantic, S.DENY);
    assert.equal(r.basis, 'observed');
    assert.match(r.reasons.join(' '), /Field permissions do not help when the user cannot reach the record/);
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona: { name: 'other', permission_sets: ['Freight_Agent'] } }).semantic, S.ALLOW, 'the observation is about one persona');
    // a refusal from before the grants were last read does not win for ever: the two disagree, so the answer is a hold
    recordObservation(root, cfg, 'dev', { kind: 'access_refused', ref: 'CustomObject:Shipment__c', at: '2025-01-05T10:00:00.000Z', detail: { persona: 'earlier', what: 'the record was not readable as this user' } });
    const old = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona: { name: 'earlier', permission_sets: ['Freight_Agent'] } });
    assert.equal(old.semantic, S.HOLD);
    assert.match(old.reasons.join(' '), /That was before the grants were last read/);
  } finally { cleanup(ws); }
});

test('access: "no" is only said on grounds that carry it', () => {
  const text = '    <type>Text</type>\n    <length>20</length>';
  const full = objectPermission('Shipment__c', true, true) + fieldPermission('Shipment__c.Cost__c', true, true) + fieldPermission('Shipment__c.Status__c', true, true);
  const files = {
    ...customObject('Shipment__c'), ...field('Shipment__c', 'Cost__c', text), ...field('Shipment__c', 'Status__c', text), ...field('Shipment__c', 'Ref__c', `${text}\n    <required>true</required>`),
    // the profile was retrieved with this object and this field: it says "no" to both in so many words
    ...permissionSet('Base', objectPermission('Shipment__c', false, false) + fieldPermission('Shipment__c.Cost__c', false, false), 'profile'), ...permissionSet('Full', full),
    ...permissionSet('Object_Only', objectPermission('Shipment__c', true, true)),
    ...permissionSet('See_All', '    <objectPermissions>\n        <allowRead>true</allowRead>\n        <object>Shipment__c</object>\n        <viewAllFields>true</viewAllFields>\n    </objectPermissions>\n'),
    ...permissionSet('Team_Muting', '    <fieldPermissions>\n        <editable>true</editable>\n        <field>Shipment__c.Cost__c</field>\n        <readable>false</readable>\n    </fieldPermissions>\n', 'mutingpermissionset'),
    'permissionsetgroups/Team.permissionsetgroup-meta.xml': '<?xml version="1.0" encoding="UTF-8"?>\n<PermissionSetGroup xmlns="http://soap.sforce.com/2006/04/metadata">\n    <label>Team</label>\n    <mutingPermissionSets>Team_Muting</mutingPermissionSets>\n    <permissionSets>Full</permissionSets>\n    <status>Updated</status>\n</PermissionSetGroup>\n',
    // a file that was cut off in the middle
    'permissionsets/Cut.permissionset-meta.xml': '<?xml version="1.0" encoding="UTF-8"?>\n<PermissionSet xmlns="http://soap.sforce.com/2006/04/metadata">\n    <label>Cut</label>\n    <objectPermissions>\n        <allowRead>true</allowRead>\n        <object>Shipment__c</obj',
  };
  smallOrg(files, ({ root, cfg }) => {
    const whole = { profile: 'Base', assignments: 'complete' };
    const can = (q, persona) => fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', ...q, persona: { name: 'p', ...whole, ...persona } });
    // the field is found whatever the letter case of the question; a field that is not in the map is not "denied"
    assert.equal(can({ field: 'shipment__c.cost__c' }, { permission_sets: ['Full'] }).semantic, S.ALLOW);
    const missing = can({ field: 'Shipment__c.No_Such__c' }, { permission_sets: ['Full'] });
    assert.deepEqual([missing.semantic, missing.basis], [S.UNKNOWN, 'the field is not in the map']);
    // a file that was cut off was not read: what it gives is not known
    const cut = can({}, { permission_sets: ['Cut'] });
    assert.equal(cut.semantic, S.UNKNOWN);
    assert.match(cut.reasons.join(' '), /Not read, so what they give is not known: PermissionSet:Cut/);
    assert.deepEqual(G.unknownsOf(root, 'dev', 'PermissionSet:Cut').unknowns.map((u) => u.kind), ['not_read']);
    // a required field and View All Fields: no field permission does not mean "no"
    const required = can({ field: 'Shipment__c.Ref__c' }, { permission_sets: ['Object_Only'] });
    assert.deepEqual([required.semantic, required.basis], [S.UNKNOWN, 'this field may have no field permissions']);
    const all = can({ field: 'Shipment__c.Status__c' }, { permission_sets: ['See_All'] });
    assert.equal(all.semantic, S.UNKNOWN);
    assert.match(all.reasons.join(' '), /a source gives View All Fields on the object/);
    // an ordinary field with no field permission anywhere, every source read, the profile named: that is a "no"
    assert.equal(can({}, { permission_sets: ['Object_Only'] }).semantic, S.DENY);
    // without the profile the list of sources is not everything the user has
    const noProfile = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'q', permission_sets: ['Object_Only'], assignments: 'complete' } });
    assert.equal(noProfile.semantic, S.UNKNOWN);
    assert.match(noProfile.reasons.join(' '), /No profile is named for "q"/);
    // a muting set takes away exactly the rights it names: here edit, not read
    assert.equal(can({ action: 'read' }, { permission_set_groups: ['Team'] }).semantic, S.ALLOW);
    assert.equal(can({ action: 'edit' }, { permission_set_groups: ['Team'] }).semantic, S.DENY);
    // a refusal that was seen counts for the persona it was seen for, whatever characters its name has
    for (const name of ['depot_clerk', '50%_agent', 'the "night" shift']) {
      recordObservation(root, cfg, 'dev', { kind: 'access_refused', ref: 'CustomObject:Shipment__c', detail: { persona: name, what: 'the record was not readable as this user' } });
      const no = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona: { name, permission_sets: ['Full'] } });
      assert.deepEqual([no.semantic, no.basis], [S.DENY, 'observed'], name);
    }
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'edit', persona: { name: 'depotXclerk', permission_sets: ['Full'] } }).semantic, S.ALLOW, 'and for no other name');
    // a persona written by hand: one permission set as a word, or none at all
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'one', permission_sets: 'Full' } }).semantic, S.ALLOW);
    assert.equal(fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', persona: { name: 'none', permission_sets: null } }).semantic, S.UNKNOWN);
    // "something in this org changed, nobody said what" holds every answer about access
    recordChange(root, cfg, 'dev', { kind: 'org_refresh' });
    const held = can({}, { permission_sets: ['Full'] });
    assert.equal(held.semantic, S.HOLD);
    assert.match(held.reasons.join(' '), /the org was refreshed or replaced/);
  });
});

test('access: a field permission without read on the object is denied', () => {
  const { root, cfg } = org();
  const r = fieldAccess(root, cfg, 'dev', { field: 'Shipment__c.Cost__c', action: 'read', persona: { name: 'costs', profile: 'Depot Clerk', permission_sets: ['Freight_Costs_Only'], assignments: 'complete' } });
  assert.equal(r.semantic, S.DENY);
  assert.match(r.reasons.join(' '), /None gives read on Shipment__c\. The field permission alone does nothing/);
  assert.equal(link('Profile:Depot Clerk', 'withholds', 'CustomObject:Shipment__c').detail, 'read, edit', 'the profile says no in so many words; that is why this is known');
});

// ------------------------------------------------------------------ reachable from the command line

test('limit: an answer that holds fewer links than the map says how many there are, and reading on gives the rest', () => {
  const { root } = org();
  const REF = 'CustomField:Shipment__c.Status__c';
  const whole = consumers(root, 'dev', REF, { limit: 1000 });
  const held = whole.items.length + whole.not_running.length;
  assert.ok(held > 6, `${held} links`);
  assert.deepEqual([whole.held, whole.read, whole.truncated, whole.limits.filter((l) => l.cut)], [held, held, false, []]);
  // three at a time: each part says what the map holds and that it is a part
  const first = consumers(root, 'dev', REF, { limit: 3 });
  assert.deepEqual([first.held, first.read, first.offset, first.truncated], [held, 3, 0, true]);
  assert.deepEqual(first.limits.filter((l) => l.cut).map((l) => [l.semantic, l.reason]), [[S.PARTIAL, `${held} link(s) point at this component in the map. ${3} are in this answer (from 0); ${held - 3} more were not read. Ask again with a higher limit (1000 at most) or from --offset 3.`]]);
  const seen = [];
  for (let offset = 0; offset < held; offset += 3) { const c = consumers(root, 'dev', REF, { limit: 3, offset }); seen.push(...c.items.map((i) => `${i.ref} ${i.kind}`), ...c.not_running.map((i) => `${i.ref} ${i.kind}`)); }
  assert.deepEqual(seen.sort(), [...whole.items, ...whole.not_running].map((i) => `${i.ref} ${i.kind}`).sort(), 'nothing twice, nothing lost');
  // read to the end in one question, with a ceiling that is said when it is met
  const all = consumersAll(root, 'dev', REF);
  assert.deepEqual([all.held, all.read, all.truncated, all.items.length, all.not_running.length], [held, held, false, whole.items.length, whole.not_running.length]);
  const capped = consumersAll(root, 'dev', REF, { max: 4 });
  assert.deepEqual([capped.held, capped.read, capped.truncated, capped.limits.filter((l) => l.cut).length], [held, 4, true, 1]);
  // the links of one kind, page by page
  const grants = G.linksAll(root, 'dev', 'CustomField:Shipment__c.Cost__c', { dir: 'in', kind: 'grants' });
  assert.deepEqual([grants.total, grants.shown, grants.truncated], [grants.items.length, grants.items.length, false]);
  assert.ok(grants.total >= 2);
  const one = G.linksAll(root, 'dev', 'CustomField:Shipment__c.Cost__c', { dir: 'in', kind: 'grants', max: 1 });
  assert.deepEqual([one.total, one.shown, one.truncated], [grants.total, 1, true]);
});

test('CLI: the exact answer, the consumers, the walk and the access question', () => {
  const { root } = org();
  const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(HERE, '..', 'engine', 'cli.js'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ORGTOMO_ACTOR: 'planner' } }); return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, err: r.stderr }; };
  const e = cli('brain', 'explain', 'dev', 'ApexClass:ShipmentRules', 'CustomField:Shipment__c.Cost__c');
  assert.equal(e.status, 0, e.err);
  assert.equal(e.out.semantic, S.ASSIGNS);
  assert.equal(cli('brain', 'explain', 'ApexClass:DynamicOps', 'CustomField:Shipment__c.Status__c').out.semantic, S.UNKNOWN, 'the org can be left out');
  assert.equal(cli('brain', 'consumers', 'dev', 'CustomField:Shipment__c.Cost__c').out.not_running[0].semantic, S.DRAFT_ONLY);
  assert.equal(cli('brain', 'trace', 'dev', 'ApexClass:Ping').out.semantic, S.CYCLE_TRUNCATED);
  assert.equal(cli('brain', 'access', 'dev', 'Shipment__c.Cost__c', '--permission-set', 'Freight_Agent').out.semantic, S.ALLOW);
  assert.equal(cli('brain', 'access', 'dev', 'Shipment__c.Cost__c', '--group', 'Freight_Team').out.semantic, S.CHECK_OTHER_GRANTS);
  assert.equal(cli('brain', 'behaviour', 'dev', 'Shipment__c', 'update').out.ran_semantic, 'NOT_OBSERVED');
  assert.ok(cli('brain', 'semantics').out.some((r) => r.label === 'MAY_WRITE'));
  // an older command still answers, now with the label of each link
  assert.equal(cli('brain', 'links', 'dev', 'ApexClass:ShipmentRules', '--kind', 'dml').out.items[0].semantic, S.MAY_PERSIST);
});
