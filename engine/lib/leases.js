// Leases and jobs: who is allowed to work right now, and what happens to work
// whose process went away.
//
//   lease        a named right to do one thing, held for a limited time. Each
//                time a lease is taken it gets a higher number (its fencing
//                token). Before a holder commits, it shows its number; a holder
//                with an old number is refused. So a process that hung, lost
//                its lease to another one and then woke up cannot write.
//   org writer   one lease per physical org (by org id, not by name), kept in
//                ORGTOMO_HOME so that two projects on this machine that point
//                at the same sandbox never write to it at the same time.
//   job          a durable record of work on an org: running, waiting for a
//                login, waiting for a human, done, failed or uncertain. A job
//                whose lease ran out while it was running becomes "uncertain":
//                its effect must be looked up before anything is tried again.
import fs from 'node:fs';
import path from 'node:path';
import { defineSchema, openStore, hasStore, newId } from './store.js';
import { orgtomoHome, withHomeLock, projectOf } from './scope.js';
import { nowIso, now, readJson, fail } from './util.js';

defineSchema('leases', 1, `
CREATE TABLE IF NOT EXISTS leases (
  name TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch INTEGER NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS lease_epochs (name TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, ticket TEXT, kind TEXT NOT NULL, org TEXT, state TEXT NOT NULL, lease TEXT, epoch INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state);
`);

const db = (root) => openStore(root).use('leases');
const later = (ms) => new Date(now().getTime() + ms).toISOString();
export const JOB_STATES = ['queued', 'running', 'awaiting_login', 'awaiting_human', 'done', 'failed', 'uncertain'];

/**
 * Take a lease. Fails with LEASE_HELD while another holder has it and it has not run out.
 * @returns {{name: string, holder: string, epoch: number, expires_at: string}}
 */
export function acquire(root, name, { holder = `pid-${process.pid}`, ttlMs = 60_000, meta = {} } = {}) {
  const s = db(root);
  return s.tx(() => {
    const cur = s.get('SELECT * FROM leases WHERE name = ?', name);
    if (cur && cur.holder !== holder && new Date(cur.expires_at) > now()) fail(`"${name}" is in use by ${cur.holder} until ${cur.expires_at}.`, 'LEASE_HELD');
    s.run('INSERT INTO lease_epochs (name, epoch) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET epoch = epoch + 1', name);
    const epoch = Number(s.get('SELECT epoch FROM lease_epochs WHERE name = ?', name).epoch);
    const lease = { name, holder, epoch, acquired_at: nowIso(), expires_at: later(ttlMs) };
    s.run('INSERT INTO leases (name, holder, epoch, acquired_at, expires_at, meta) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, epoch = excluded.epoch, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at, meta = excluded.meta',
      name, holder, epoch, lease.acquired_at, lease.expires_at, JSON.stringify(meta));
    return lease;
  });
}

/** Is this still the lease in force? A lease that ran out, or that somebody else took since, is not. */
export function isCurrent(root, lease) {
  const cur = db(root).get('SELECT holder, epoch, expires_at FROM leases WHERE name = ?', lease.name);
  return Boolean(cur && Number(cur.epoch) === lease.epoch && cur.holder === lease.holder && new Date(cur.expires_at) > now());
}
/** Refuse the work of a holder whose lease is no longer the one in force. Call it inside the transaction that commits. */
export function assertCurrent(root, lease, what = 'this work') {
  if (!isCurrent(root, lease)) fail(`The right to do ${what} ("${lease.name}", number ${lease.epoch}) ran out or was taken by another process. Nothing was committed. Look up what really happened before trying again.`, 'STALE_LEASE');
  return lease;
}
export function renew(root, lease, { ttlMs = 60_000 } = {}) {
  const s = db(root);
  return s.tx(() => { assertCurrent(root, lease, 'the renewal'); const expires_at = later(ttlMs); s.run('UPDATE leases SET expires_at = ? WHERE name = ? AND epoch = ?', expires_at, lease.name, lease.epoch); return { ...lease, expires_at }; });
}
export function release(root, lease) {
  const s = db(root);
  return s.tx(() => ({ released: Number(s.run('DELETE FROM leases WHERE name = ? AND epoch = ? AND holder = ?', lease.name, lease.epoch, lease.holder).changes) === 1 }));
}
export const listLeases = (root) => (hasStore(root) ? db(root).all('SELECT * FROM leases ORDER BY name').map((l) => ({ ...l, epoch: Number(l.epoch), live: new Date(l.expires_at) > now() })) : []);

/** Run fn while holding a lease; fn gets the lease. The lease is released afterwards (also when fn throws). */
export function withLease(root, name, fn, opts) {
  const lease = acquire(root, name, opts);
  try { return fn(lease); } finally { release(root, lease); }
}

// ------------------------------------------------------------------ one writer per physical org

const lockDir = () => path.join(orgtomoHome(), 'locks');
const lockFile = (orgId) => path.join(lockDir(), `org-${String(orgId).replace(/[^A-Za-z0-9]/g, '').slice(0, 18)}.json`);

/** Can this installation keep locks at all? If not, there is no common lock service and writes run one ticket at a time. */
export function lockService() {
  try { fs.mkdirSync(lockDir(), { recursive: true, mode: 0o700 }); fs.accessSync(lockDir(), fs.constants.W_OK); return { available: true, dir: lockDir() }; } catch (e) { return { available: false, why: e.message }; }
}

/**
 * Take the writer lock of a physical org for this project.
 * @param {string} orgId the id the org itself answered with
 * @returns {{org_id: string, holder: string, epoch: number, expires_at: string}}
 */
export function acquireOrgWriter(root, orgId, { ttlMs = 15 * 60_000, holder } = {}) {
  if (!orgId) fail('The org has no id yet. It must answer before anything is written to it.', 'ORG_UNREACHABLE');
  const svc = lockService();
  if (!svc.available) fail(`Orgtomo cannot keep its org locks (${svc.why}). Without them it cannot know that only one writer works on the org, so nothing is written. Make ${orgtomoHome()} writable.`, 'NO_LOCK_SERVICE');
  const me = holder || `${projectOf(root).projectId}:${process.pid}`;
  return withHomeLock(() => {
    const f = lockFile(orgId);
    const cur = readJson(f, null);
    if (cur && cur.holder !== me && new Date(cur.expires_at) > now()) fail(`Another Orgtomo project is writing to this org right now (org ${orgId}, until ${cur.expires_at}). Two writers on one org are never allowed. Try again when it is done.`, 'ORG_BUSY');
    const lock = { org_id: orgId, holder: me, epoch: Number(cur?.epoch || 0) + 1, acquired_at: nowIso(), expires_at: later(ttlMs) };
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(lock, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
    return lock;
  });
}
export const orgWriterCurrent = (lock) => { const cur = readJson(lockFile(lock.org_id), null); return Boolean(cur && cur.epoch === lock.epoch && cur.holder === lock.holder && new Date(cur.expires_at) > now()); };
export function releaseOrgWriter(lock) {
  return withHomeLock(() => {
    const f = lockFile(lock.org_id);
    const cur = readJson(f, null);
    if (!cur || cur.epoch !== lock.epoch || cur.holder !== lock.holder) return { released: false };
    // Keep the number: the next writer must get a higher one.
    fs.writeFileSync(f, JSON.stringify({ ...cur, holder: null, expires_at: nowIso() }, null, 2) + '\n', { mode: 0o600 });
    return { released: true };
  });
}

/**
 * Run a write on an org while holding its writer lock. Before the result is
 * accepted the lock must still be the one in force; otherwise the effect is
 * uncertain and has to be looked up.
 */
export function withOrgWriter(root, orgId, fn, opts) {
  const lock = acquireOrgWriter(root, orgId, opts);
  try {
    const out = fn(lock);
    if (!orgWriterCurrent(lock)) fail(`The writer lock of org ${orgId} ran out while the work was running. Its result is not accepted as it is. Look up what happened in the org first.`, 'STALE_LEASE');
    return out;
  } finally { releaseOrgWriter(lock); }
}

// ------------------------------------------------------------------ jobs

const jobRow = (r) => (r ? { ...r, epoch: r.epoch === null ? null : Number(r.epoch), detail: JSON.parse(r.detail) } : null);

/** Record work that is about to start. */
export function startJob(root, { ticket = null, kind, org = null, lease = null, detail = {} }) {
  const s = db(root);
  const id = newId('job', 6);
  const at = nowIso();
  s.tx(() => s.run("INSERT INTO jobs (id, ticket, kind, org, state, lease, epoch, created_at, updated_at, detail) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)", id, ticket, kind, org, lease?.name || null, lease?.epoch ?? null, at, at, JSON.stringify(detail)));
  return getJob(root, id);
}
export const getJob = (root, id) => jobRow(db(root).get('SELECT * FROM jobs WHERE id = ?', id));
export const listJobs = (root, { state, ticket } = {}) => (hasStore(root) ? db(root).all(`SELECT * FROM jobs WHERE 1 = 1 ${state ? 'AND state = ?' : ''} ${ticket ? 'AND ticket = ?' : ''} ORDER BY created_at, id`, ...[state, ticket].filter(Boolean)).map(jobRow) : []);

/**
 * Move a job to another state. When the job was started under a lease, the
 * lease must still be in force for it to finish as done: a worker that lost its
 * lease cannot publish its result.
 */
export function setJob(root, id, state, { detail, lease } = {}) {
  if (!JOB_STATES.includes(state)) fail(`Unknown job state "${state}".`, 'INTERNAL');
  const s = db(root);
  return s.tx(() => {
    const j = getJob(root, id) || fail(`No job ${id}.`, 'NO_JOB');
    if (['done', 'failed'].includes(j.state)) fail(`Job ${id} is already ${j.state}.`, 'JOB_CLOSED');
    if (state === 'done' && j.lease) assertCurrent(root, lease || { name: j.lease, epoch: j.epoch, holder: lease?.holder || `pid-${process.pid}` }, `job ${id}`);
    s.run('UPDATE jobs SET state = ?, updated_at = ?, detail = ? WHERE id = ?', state, nowIso(), JSON.stringify({ ...j.detail, ...(detail || {}) }), id);
    return getJob(root, id);
  });
}

/**
 * After a restart: a job that is still "running" and whose lease is gone or
 * ran out did not finish in a way anybody saw. It becomes "uncertain".
 */
export function reconcileJobs(root) {
  if (!hasStore(root)) return { uncertain: [] };
  const s = db(root);
  return s.tx(() => {
    const out = [];
    for (const j of listJobs(root, { state: 'running' })) {
      if (!j.lease) continue;
      const cur = s.get('SELECT epoch, expires_at FROM leases WHERE name = ?', j.lease);
      if (cur && Number(cur.epoch) === j.epoch && new Date(cur.expires_at) > now()) continue;
      s.run("UPDATE jobs SET state = 'uncertain', updated_at = ?, detail = ? WHERE id = ?", nowIso(), JSON.stringify({ ...j.detail, uncertain_because: 'the lease of this job ran out or was taken while it was running' }), j.id);
      out.push(j.id);
    }
    return { uncertain: out };
  });
}
