// The synthetic org behind the stand-in browser.
//
// One "world" is one sandbox: its records, its users, its automation and its
// login sessions. It is kept in a JSON file, so that a test process and an
// engine process started by a test see the same org. Two things read it:
//
//   - the stand-in browser (driver.mjs) shows pages from it and saves into it
//   - the stand-in Salesforce CLI (fake-sf.mjs) answers queries from it: every
//     change is published to the CLI's state file. A read-back made by the
//     engine therefore never goes through the page.
//
// Everything is invented. Ids, numbers and times depend only on the seed and
// on the order of calls.
import fs from 'node:fs';
import path from 'node:path';
import { rng } from '../sim.mjs';

const START = Date.parse('2026-02-02T08:00:00.000Z');
const PREFIX = { Case: '500', Task: '00T', Contact: '003', Follow_Up__c: 'a0F', EmailMessage: '02s', CaseHistory: '017', AsyncApexJob: '707', User: '005', Flow: '301' };
/** What each kind of test user may do. */
export const PERMS = { admin: ['edit_case', 'escalate', 'log_task', 'follow_up'], SupportRep: ['edit_case', 'log_task', 'follow_up'], LimitedRep: ['log_task'] };

const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, state) => { const tmp = `${file}.tmp-${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, file); };

/** A handle on a world file. Every call reads the file, so several processes can share one world. */
export function openWorld(file) {
  const world = {
    file,
    read: () => load(file),
    /** Change the world: fn gets the state, may return a value. The CLI's answers are published afterwards. */
    update(fn) { const s = load(file); const out = fn(s); save(file, s); publish(s); return out; },
    get host() { return load(file).host; },
    get lightningHost() { return load(file).lightningHost; },
    hosts: () => { const s = load(file); return [s.host, s.lightningHost]; },
    /** Switch a rule of the org on or off (a planted defect, a scripted event). */
    rule: (name, value = true) => world.update((s) => { s.rules[name] = value; }),
    record: (object, id) => load(file).records[object]?.[id] || null,
    rows: (object, where = () => true) => Object.values(load(file).records[object] || {}).filter(where),
    user: (persona = 'admin') => Object.values(load(file).users).find((u) => u.persona === persona),
    journal: () => readJournal(file),
    /** A person signs in by hand in a dedicated profile window (the only way past a second sign-in step). */
    humanSignsIn(profileDir, { persona = 'admin' } = {}) {
      const user = world.user(persona);
      const sid = world.update((s) => newSession(s, user.id));
      setCookie(profileDir, load(file), sid);
      return user.id;
    },
    /** The server ends every session of this org. */
    expireSessions: () => world.update((s) => { for (const x of Object.values(s.sessions)) x.expired = true; }),
    /** The org answers the CLI again after an outage. */
    reconnect: () => setReachable(load(file), true),
    /** Queued work finishes. */
    drainQueue: () => world.update((s) => drain(s)),
  };
  return world;
}

/**
 * Create the world of one org of a test workspace and publish it to the stand-in CLI.
 * @param {{root: string, stateFile: string}} ws a workspace from tests/helpers.mjs
 * @param {{seed?: number, org?: string, alias?: string, host: string, orgId?: string, personas?: Record<string, string>, rules?: object}} opts
 *   personas: persona name -> CLI alias of that test user
 */
export function createWorld(ws, { seed = 1, org = 'dev', alias = `t-${org}`, host, orgId = '00D000000000001AAA', personas = {}, rules = {} } = {}) {
  const file = path.join(path.dirname(ws.stateFile), `world-${org}.json`);
  const stem = host.replace(/\.my\.salesforce\.com$/, '');
  const state = {
    seed, tick: 0, n: 0, org, alias, host, lightningHost: `${stem}.lightning.force.com`, orgId, cliState: ws.stateFile,
    users: {}, sessions: {}, links: {}, records: { Case: {}, Task: {}, Contact: {}, Follow_Up__c: {}, EmailMessage: {}, CaseHistory: {}, AsyncApexJob: {} }, flows: {},
    rules: { default_reason: true, ...rules }, ops: 0, mfa: false,
  };
  const admin = addUser(state, { persona: 'admin', alias, username: `${alias}@example.test` });
  for (const [name, a] of Object.entries(personas)) addUser(state, { persona: name, alias: a, username: `${a}@example.test` });
  state.queue = admin.id;
  save(file, state);
  publish(state);
  return openWorld(file);
}

function addUser(s, { persona, alias, username }) {
  const id = nextId(s, 'User');
  s.users[id] = { id, persona, alias, username, perms: PERMS[persona] || PERMS.SupportRep };
  return s.users[id];
}

/** An id shaped like a Salesforce id. It depends on the seed and on how many ids were made before. */
export function nextId(s, object) {
  s.n += 1;
  const body = (Math.floor(rng(s.seed * 7919 + s.n)() * 0xffffff)).toString(36).toUpperCase().padStart(5, '0');
  return `${PREFIX[object]}0000${body}${String(s.n).padStart(3, '0')}AAA`.slice(0, 18);
}
export const clock = (s) => new Date(START + s.tick * 1000).toISOString();

// ------------------------------------------------------------------ data the tests plant

export const seedCase = (world, fields = {}) => world.update((s) => {
  const id = nextId(s, 'Case');
  s.records.Case[id] = { Id: id, CaseNumber: `C-${String(1000 + Object.keys(s.records.Case).length + (s.seed % 89))}`, Subject: 'Printer does not print', Priority: 'Medium', Status: 'New', Escalation_Reason__c: null, ContactId: null, OwnerId: s.queue, ...fields };
  return id;
});
export const seedContact = (world, { name, account }) => world.update((s) => { const id = nextId(s, 'Contact'); s.records.Contact[id] = { Id: id, Name: name, Account_Label__c: account }; return id; });
export const seedTask = (world, caseId, subject) => world.update((s) => { const id = nextId(s, 'Task'); s.records.Task[id] = { Id: id, WhatId: caseId, Subject: subject, Status: 'Open', Task_Number__c: `T-${String(Object.keys(s.records.Task).length + 1).padStart(4, '0')}` }; return id; });
/** The versions of a flow in this org: [{ version, status }] with status Active, Obsolete or Draft. */
export const seedFlow = (world, name, versions) => world.update((s) => { s.flows[name] = versions.map((v) => ({ Id: nextId(s, 'Flow'), Definition: { DeveloperName: name }, VersionNumber: v.version, Status: v.status })); });

// ------------------------------------------------------------------ logins

export function newSession(s, userId) {
  s.n += 1;
  const sid = `SID-${s.org}-${s.n}-${Math.floor(rng(s.seed + s.n)() * 1e9)}`;
  s.sessions[sid] = { userId, expired: false };
  return sid;
}
const profileFile = (dir) => path.join(dir, 'standin-profile.json');
export const readProfile = (dir) => (fs.existsSync(profileFile(dir)) ? JSON.parse(fs.readFileSync(profileFile(dir), 'utf8')) : { cookies: {} });
export function setCookie(dir, s, sid) {
  const p = readProfile(dir);
  for (const h of [s.host, s.lightningHost]) p.cookies[h] = { sid };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(profileFile(dir), JSON.stringify(p));
}

/**
 * Use a one-time login link. The stand-in CLI wrote the link down when it made
 * it (see the block for this in fake-sf.mjs). A link works once.
 * @returns {{userId: string}|null} null: the link is unknown or was used before
 */
export function redeem(s, otp) {
  const file = `${s.cliState}.links.json`;
  const links = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const l = links[otp];
  if (!l || l.used) return null;
  l.used = true;
  fs.writeFileSync(file, JSON.stringify(links));
  const user = Object.values(s.users).find((u) => u.username === l.username);
  return user ? { userId: user.id } : null;
}

// ------------------------------------------------------------------ what the org does when something is saved

const history = (s, caseId, field, from, to) => { const id = nextId(s, 'CaseHistory'); s.records.CaseHistory[id] = { Id: id, CaseId: caseId, Field: field, OldValue: from ?? null, NewValue: to ?? null }; };
const blank = (v) => v === null || v === undefined || v === '';

/**
 * Save changed fields of a case as one transaction, with the org's rules.
 * @returns {{ok: true}|{ok: false, error: string}}
 */
export function saveCase(s, caseId, changes, userId) {
  const user = s.users[userId];
  const rec = s.records.Case[caseId];
  if (!user || !rec) return { ok: false, error: 'This record is not available.' };
  if (!user.perms.includes('edit_case')) return { ok: false, error: 'You do not have the level of access necessary to perform the operation you requested.' };
  if ('Subject' in changes && blank(changes.Subject)) return { ok: false, error: 'Subject: Complete this field.' };
  const real = Object.fromEntries(Object.entries(changes).filter(([k, v]) => (rec[k] ?? null) !== (v ?? null)));
  if (s.rules.toast_lies) return { ok: true, dropped: true }; // the page will say "saved"; nothing is stored
  const was = { ...rec };
  Object.assign(rec, real);
  for (const [k, v] of Object.entries(real)) history(s, caseId, k, was[k], v);
  const toHigh = 'Priority' in real && real.Priority === 'High';
  // The intended rule: a case that becomes High without a reason gets the reason "Auto" and one follow-up task.
  if (s.rules.default_reason && !s.rules.overbroad_fix && toHigh && blank(rec.Escalation_Reason__c)) {
    rec.Escalation_Reason__c = 'Auto';
    const id = nextId(s, 'Task');
    s.records.Task[id] = { Id: id, WhatId: caseId, Subject: 'Escalation follow-up', Status: 'Open', Task_Number__c: `T-${String(Object.keys(s.records.Task).length + 1).padStart(4, '0')}` };
    if (s.rules.duplicate_child) { const id2 = nextId(s, 'Task'); s.records.Task[id2] = { ...s.records.Task[id], Id: id2 }; }
  }
  // Planted defects.
  if (s.rules.subject_sets_reason && Object.keys(real).length === 1 && 'Subject' in real && blank(rec.Escalation_Reason__c)) rec.Escalation_Reason__c = 'Auto';
  if (s.rules.reassigns_owner && Object.keys(real).length) rec.OwnerId = Object.values(s.users).find((u) => u.id !== rec.OwnerId)?.id || rec.OwnerId;
  if (s.rules.overwrites_reason && !blank(was.Escalation_Reason__c)) rec.Escalation_Reason__c = 'Auto';
  if (s.rules.hidden_notification && Object.keys(real).length) { const id = nextId(s, 'EmailMessage'); s.records.EmailMessage[id] = { Id: id, ParentId: caseId, Subject: 'Your case was updated' }; }
  if (s.rules.queues_recalc && Object.keys(real).length) { const id = nextId(s, 'AsyncApexJob'); s.records.AsyncApexJob[id] = { Id: id, Status: 'Queued', Case__c: caseId, sets: { Recalc_Done__c: true } }; }
  return { ok: true };
}
function drain(s) {
  for (const j of Object.values(s.records.AsyncApexJob)) if (j.Status === 'Queued') { j.Status = 'Completed'; Object.assign(s.records.Case[j.Case__c], j.sets); }
}
export function createTask(s, caseId, subject, userId) {
  if (!s.users[userId]?.perms.includes('log_task')) return { ok: false, error: 'You do not have access to create tasks.' };
  if (blank(subject)) return { ok: false, error: 'Task subject: Complete this field.' };
  const id = nextId(s, 'Task');
  s.records.Task[id] = { Id: id, WhatId: caseId, Subject: subject, Status: 'Open', Task_Number__c: `T-${String(Object.keys(s.records.Task).length + 1).padStart(4, '0')}` };
  return { ok: true, id };
}
export function completeTask(s, taskId, userId) {
  if (!s.users[userId] || !s.records.Task[taskId]) return { ok: false, error: 'This record is not available.' };
  s.records.Task[taskId].Status = 'Completed';
  return { ok: true };
}
export function createFollowUp(s, caseId, type, note, userId) {
  if (!s.users[userId]?.perms.includes('follow_up')) return { ok: false, error: 'You do not have access to this flow.' };
  const id = nextId(s, 'Follow_Up__c');
  s.records.Follow_Up__c[id] = { Id: id, Case__c: caseId, Type__c: type, Note__c: note || null };
  return { ok: true, id };
}
export function escalate(s, caseId, userId) {
  const allowed = s.users[userId]?.perms.includes('escalate') || s.rules.escalate_unchecked;
  if (!allowed) return { ok: false, error: 'You do not have the level of access necessary to perform the operation you requested.' };
  const was = s.records.Case[caseId].Status;
  s.records.Case[caseId].Status = 'Escalated';
  history(s, caseId, 'Status', was, 'Escalated');
  return { ok: true };
}

// ------------------------------------------------------------------ what the stand-in CLI answers

/** Write the answers of "sf data query" for this org into the state file of the stand-in CLI. */
export function publish(s) {
  const q = {};
  const put = (key, rows) => { q[key] = rows.map((r) => ({ attributes: { type: 'x' }, ...r })); };
  const all = (object) => Object.values(s.records[object] || {});
  for (const object of Object.keys(s.records)) for (const r of all(object)) put(`FROM ${object} WHERE Id = '${r.Id}'`, [object === 'AsyncApexJob' ? { Id: r.Id, Status: r.Status } : r]);
  for (const c of all('Case')) {
    put(`FROM Task WHERE WhatId = '${c.Id}'`, all('Task').filter((t) => t.WhatId === c.Id));
    put(`FROM Task WHERE WhatId = '${c.Id}' AND Status = 'Completed'`, all('Task').filter((t) => t.WhatId === c.Id && t.Status === 'Completed'));
    put(`FROM Follow_Up__c WHERE Case__c = '${c.Id}'`, all('Follow_Up__c').filter((t) => t.Case__c === c.Id));
    put(`FROM EmailMessage WHERE ParentId = '${c.Id}'`, all('EmailMessage').filter((t) => t.ParentId === c.Id));
    for (const f of ['Subject', 'Priority', 'Status', 'Escalation_Reason__c', 'ContactId']) put(`FROM CaseHistory WHERE CaseId = '${c.Id}' AND Field = '${f}'`, all('CaseHistory').filter((h) => h.CaseId === c.Id && h.Field === f));
    put(`FROM CaseHistory WHERE CaseId = '${c.Id}'`, all('CaseHistory').filter((h) => h.CaseId === c.Id));
  }
  put("FROM AsyncApexJob WHERE JobType = 'Queueable'", all('AsyncApexJob').map((j) => ({ Id: j.Id, Status: j.Status })));
  for (const [name, versions] of Object.entries(s.flows)) put(`FROM Flow WHERE Definition.DeveloperName = '${name}'`, versions);
  for (const u of Object.values(s.users)) put(`FROM User WHERE Username = '${u.username}'`, [{ Id: u.id }]);
  const cli = load(s.cliState);
  // Answers this world published before are replaced; answers of other worlds stay.
  // The CLI picks the first key that is part of the query, so longer (more exact) keys go first.
  const old = new Set(cli.world_keys?.[s.org] || []);
  const keep = Object.entries(cli.queries || {}).filter(([k]) => !old.has(k));
  cli.queries = Object.fromEntries([...keep, ...Object.entries(q)].sort((a, b) => b[0].length - a[0].length));
  cli.world_keys = { ...(cli.world_keys || {}), [s.org]: Object.keys(q) };
  cli.org_ids = { ...(cli.org_ids || {}), ...Object.fromEntries(Object.values(s.users).map((u) => [u.alias, s.orgId])) };
  cli.usernames = { ...(cli.usernames || {}), ...Object.fromEntries(Object.values(s.users).map((u) => [u.alias, u.username])) };
  cli.orgs = { ...cli.orgs, ...Object.fromEntries(Object.values(s.users).map((u) => [u.alias, cli.orgs[s.alias]])) };
  cli.browser = { hosts: { ...(cli.browser?.hosts || {}), ...Object.fromEntries(Object.values(s.users).map((u) => [u.alias, s.host])) } };
  save(s.cliState, cli);
}

/** A network outage: the stand-in CLI cannot reach this org any more (or can again). */
export function setReachable(s, reachable) {
  const cli = load(s.cliState);
  const mine = Object.values(s.users).map((u) => u.alias);
  cli.unreachable = [...new Set([...(cli.unreachable || []).filter((a) => !mine.includes(a)), ...(reachable ? [] : mine)])];
  save(s.cliState, cli);
}

// ------------------------------------------------------------------ journal

/** One line per request of the stand-in browser, in order, with who asked and how it ended. */
export function journalLine(file, entry) {
  fs.appendFileSync(`${file}.journal`, `${JSON.stringify(entry)}\n`);
}
export function readJournal(file) {
  const f = `${file}.journal`;
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l, i) => ({ seq: i + 1, ...JSON.parse(l) })) : [];
}
