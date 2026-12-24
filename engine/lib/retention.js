// Retention: what is removed after a while, and what never is.
//
//   plan    reads the workspace and lists what would be removed, with the
//           reason, and what is kept, with the reason. It changes nothing.
//   apply   removes exactly what a plan listed. Only a person can start it
//           (orgtomo human retention-apply <digest of the plan>), and only for
//           the plan they looked at: when the workspace changed in between, the
//           digest no longer fits and nothing is removed.
//
// What can be removed (each only when pipeline.yaml sets a number of days):
//   - the saved results (payloads) of evidence of a ticket that was closed
//     longer ago than retention.closed_ticket_days. The evidence entry itself
//     stays, with its number, its summary and its digest, and says that its
//     saved result was removed. Such an entry can no longer stand behind a
//     claim: there is nothing left to check the claim against.
//   - temporary files older than retention.temp_days
//   - raw browser output of a finished run of a closed ticket, older than
//     retention.browser_raw_days
//   - upgrade backups older than retention.upgrade_backup_days
//
// What is never touched, whatever the settings say:
//   - anything of a ticket that is not closed
//   - anything of a ticket with an action on an org whose end is not known
//   - anything of a ticket with a job that is running, waiting or uncertain
//   - the newest upgrade backup, and the one the workspace would roll back to
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { retentionSettings, RETENTION_KEYS } from './evals/settings.js';
import { defineSchema, openStore, hasStore, layoutInfo } from './store.js';
import { readTickets } from './ticketstore.js';
import { listEffects } from './effects.js';
import { listJobs, withLease } from './leases.js';
import { assertStoreReadable } from './evals/health.js';
import { listReceipts, evidenceDir, verifyReceipt } from './receipts.js';
import { inside } from './scope.js';
import { exists, readJson, listFiles, sha256, now, nowIso, fail } from './util.js';

defineSchema('retention', 1, `
CREATE TABLE IF NOT EXISTS retention_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL,
  removed INTEGER NOT NULL, bytes INTEGER NOT NULL, by_kind TEXT NOT NULL DEFAULT '{}'
);
`);

const DAY = 86_400_000;
const relOf = (root, p) => path.relative(root, p).split(path.sep).join('/');
const sizeOf = (p) => { try { const st = fs.statSync(p); if (!st.isDirectory()) return st.size; return listFiles(p, { ignore: [] }).reduce((a, f) => a + fs.statSync(path.join(p, f)).size, 0); } catch { return 0; } };
const ageDays = (iso, at) => (at.getTime() - new Date(iso).getTime()) / DAY;
const LIVE_JOB = (j) => !['done', 'failed'].includes(j.state);

/** When a ticket was closed, or null when it is not closed. */
export function closedAt(t) {
  if (t.status !== 'done') return null;
  const ev = [...(t.history || [])].reverse().find((h) => h.event === 'done');
  return ev?.at || t.updated_at || null;
}

/**
 * What a retention run would remove now, and what it keeps and why.
 * @param {string} root
 * @param {object} cfg
 * @returns {{settings: object, remove: object[], keep: object[], bytes: number, digest: string}}
 */
export function plan(root, cfg) {
  const set = retentionSettings(cfg);
  const at = now();
  const L = layout(root);
  const remove = [];
  const keep = [];
  const out = (extra = {}) => {
    const name = (r) => `${r.kind}:${r.path}`;
    remove.sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
    const bytes = remove.reduce((a, r) => a + r.bytes, 0);
    // The digest names this exact list. A person applies a plan by its digest, so what is removed is what they saw.
    const digest = sha256(remove.map(name).join('\n')).slice(0, 16);
    return { settings: Object.fromEntries(Object.entries(set).map(([k, v]) => [k, v === null ? 'keep' : `${v} day(s)`])), remove, keep, bytes, digest, next: remove.length ? `A person removes exactly this list: orgtomo human retention-apply ${digest}` : 'Nothing to remove.', ...extra };
  };
  if (!hasStore(root)) return out({ note: 'This workspace has no Orgtomo store. Nothing is removed.' });
  assertStoreReadable(root);

  const tickets = readTickets(root);
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const openEffects = listEffects(root, { open: true });
  const liveJobs = listJobs(root).filter(LIVE_JOB);
  /** Why nothing of this ticket may be removed, or null. */
  const protectedBy = (key) => {
    const t = byKey.get(key);
    if (!t) return 'it belongs to no known ticket';
    if (t.status !== 'done') return `the ticket is not closed (${t.status})`;
    if (openEffects.some((e) => e.ticket === key)) return 'an action of this ticket on an org has no known end';
    if (liveJobs.some((j) => j.ticket === key)) return 'a job of this ticket is running, waiting or uncertain';
    return null;
  };

  // ---- saved results of evidence
  for (const t of tickets) {
    const why = protectedBy(t.key);
    if (why) { keep.push({ what: `evidence of ${t.key}`, why }); continue; }
    if (set.closed_ticket_days === null) { keep.push({ what: `evidence of ${t.key}`, why: 'retention.closed_ticket_days is not set' }); continue; }
    const age = ageDays(closedAt(t), at);
    if (!(age >= set.closed_ticket_days)) { keep.push({ what: `evidence of ${t.key}`, why: `closed ${Math.max(0, Math.floor(age))} day(s) ago; kept for ${set.closed_ticket_days}` }); continue; }
    for (const r of listReceipts(root, t.key)) {
      const f = path.join(evidenceDir(root, t.key), `${r.id}.json`);
      if (exists(f)) remove.push({ kind: 'evidence-payload', path: relOf(root, f), ticket: t.key, evidence: r.id, bytes: sizeOf(f), why: `${t.key} was closed ${Math.floor(age)} day(s) ago` });
    }
  }

  // ---- temporary files
  const tmpDirs = [path.join(L.state, 'tmp'), ...Object.keys(cfg.orgs?.orgs || {}).map((o) => path.join(root, cfg.pipeline?.source_dir || 'source', o, '.orgtomo-tmp'))].filter(exists);
  if (set.temp_days === null) { if (tmpDirs.length) keep.push({ what: 'temporary files', why: 'retention.temp_days is not set' }); } else if (liveJobs.length) { if (tmpDirs.length) keep.push({ what: 'temporary files', why: `${liveJobs.length} job(s) are running, waiting or uncertain; their files are not touched` }); } else {
    for (const dir of tmpDirs) {
      for (const f of listFiles(dir, { ignore: [] })) {
        const abs = path.join(dir, f);
        const age = (at.getTime() - fs.statSync(abs).mtimeMs) / DAY;
        if (age >= set.temp_days) remove.push({ kind: 'temp', path: relOf(root, abs), bytes: sizeOf(abs), why: `a temporary file, ${Math.floor(age)} day(s) old` });
      }
    }
  }

  // ---- raw browser output
  const rawRoot = path.join(root, '.orgtomo', 'browser-raw');
  if (exists(rawRoot)) {
    const s = openStore(root);
    const hasRuns = Boolean(s.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'journey_runs'"));
    for (const e of fs.readdirSync(rawRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(rawRoot, e.name);
      const what = `raw browser output ${e.name}`;
      if (set.browser_raw_days === null) { keep.push({ what, why: 'retention.browser_raw_days is not set' }); continue; }
      const run = hasRuns ? s.get('SELECT ticket, state, job, updated_at FROM journey_runs WHERE id = ?', e.name) : null;
      if (run) {
        if (['running', 'paused'].includes(run.state)) { keep.push({ what, why: `its run is ${run.state}` }); continue; }
        if (run.job && liveJobs.some((j) => j.id === run.job)) { keep.push({ what, why: 'its job is running, waiting or uncertain' }); continue; }
        const why = run.ticket ? protectedBy(run.ticket) : null;
        if (why) { keep.push({ what, why }); continue; }
      } else if (liveJobs.length) { keep.push({ what, why: 'it belongs to no known run, and a job is still running' }); continue; }
      const age = run ? ageDays(run.updated_at, at) : (at.getTime() - fs.statSync(dir).mtimeMs) / DAY;
      if (age >= set.browser_raw_days) remove.push({ kind: 'browser-raw', path: relOf(root, dir), ...(run?.ticket ? { ticket: run.ticket } : {}), bytes: sizeOf(dir), why: `raw browser output of a finished run, ${Math.floor(age)} day(s) old` });
      else keep.push({ what, why: `${Math.max(0, Math.floor(age))} day(s) old; kept for ${set.browser_raw_days}` });
    }
  }

  // ---- upgrade backups: the newest one and the one a rollback needs always stay
  const bdir = path.join(root, '.orgtomo', 'backups');
  if (exists(bdir)) {
    const all = fs.readdirSync(bdir).map((name) => ({ name, manifest: readJson(path.join(bdir, name, 'manifest.json'), null) })).filter((b) => b.manifest?.made_at).sort((a, b) => String(a.manifest.made_at).localeCompare(String(b.manifest.made_at)));
    const newest = all.at(-1)?.name;
    const needed = String(layoutInfo(root)?.from?.backup || '').split('/').pop();
    for (const b of all) {
      const what = `upgrade backup ${b.name}`;
      if (b.name === newest) { keep.push({ what, why: 'it is the newest upgrade backup' }); continue; }
      if (b.name === needed) { keep.push({ what, why: 'a rollback of this workspace needs it' }); continue; }
      if (set.upgrade_backup_days === null) { keep.push({ what, why: 'retention.upgrade_backup_days is not set' }); continue; }
      const age = ageDays(b.manifest.made_at, at);
      if (age >= set.upgrade_backup_days) remove.push({ kind: 'upgrade-backup', path: relOf(root, path.join(bdir, b.name)), bytes: sizeOf(path.join(bdir, b.name)), why: `an older upgrade backup, ${Math.floor(age)} day(s) old` });
      else keep.push({ what, why: `${Math.max(0, Math.floor(age))} day(s) old; kept for ${set.upgrade_backup_days}` });
    }
  }
  return out();
}

/** Where each kind of thing may live. A path outside its place is never removed. */
const PLACE = {
  'evidence-payload': (root, p) => /^vault\/tickets\/[A-Z][A-Z0-9_]*-[0-9]+\/evidence\/E[0-9]{3,}\.json$/.test(p),
  temp: (root, p) => p.startsWith('.orgtomo/state/tmp/') || /\/\.orgtomo-tmp\//.test(p),
  'browser-raw': (root, p) => /^\.orgtomo\/browser-raw\/[^/]+$/.test(p),
  'upgrade-backup': (root, p) => /^\.orgtomo\/backups\/[^/]+$/.test(p),
};

/**
 * Remove what the plan lists. Called only through the human doors.
 * @param {string} root
 * @param {object} cfg
 * @param {{digest: string, source?: string}} opts digest: of the plan the person looked at
 */
export function apply(root, cfg, opts = {}) {
  if (!hasStore(root)) fail('This workspace has no Orgtomo store. Nothing was removed.', 'NO_STORE');
  assertStoreReadable(root);
  // One retention run at a time. A second one waits for nothing: it is told, and it can look at the plan again.
  return withLease(root, 'retention:apply', () => applyLocked(root, cfg, opts), { ttlMs: 10 * 60_000 });
}

function applyLocked(root, cfg, { digest, source = 'terminal' } = {}) {
  const p = plan(root, cfg);
  if (!String(digest || '').trim()) fail(`Name the plan you looked at: orgtomo human retention-apply ${p.digest}. See it first: orgtomo retention plan`, 'NO_PLAN');
  if (String(digest).trim() !== p.digest) fail(`The workspace changed since that plan was made (the plan is ${p.digest} now). Nothing was removed. Look at the plan again: orgtomo retention plan`, 'PLAN_CHANGED');
  const s = openStore(root).use('receipts').use('retention');
  const at = nowIso();
  const byKind = {};
  let bytes = 0;
  const touched = new Set();
  for (const item of p.remove) {
    const abs = path.resolve(root, item.path);
    if (!inside(root, abs) || !PLACE[item.kind]?.(root, item.path)) fail(`${item.path} is not where ${item.kind} lives. Nothing more was removed.`, 'OUTSIDE_ROOT');
    if (item.kind === 'evidence-payload') {
      // The entry says what happened to its saved result before the file goes.
      s.tx(() => {
        const row = s.get('SELECT meta FROM receipts WHERE ticket = ? AND id = ?', item.ticket, item.evidence);
        if (!row) return;
        const meta = { ...JSON.parse(row.meta || '{}'), retention: { removed_at: at, bytes: item.bytes, rule: 'closed_ticket_days' } };
        s.run('UPDATE receipts SET meta = ?, note = ? WHERE ticket = ? AND id = ?', JSON.stringify(meta), `saved result removed by retention on ${at.slice(0, 10)}`, item.ticket, item.evidence);
      });
      touched.add(item.ticket);
    }
    fs.rmSync(abs, { recursive: item.kind !== 'evidence-payload' && item.kind !== 'temp', force: true });
    byKind[item.kind] = (byKind[item.kind] || 0) + 1;
    bytes += item.bytes;
  }
  // The list of evidence in the vault is a copy for readers; it now shows which entries lost their saved result.
  for (const key of touched) {
    const rows = listReceipts(root, key).map(({ id, kind, org, actor, at: when, ok, command, summary, sha256: d, meta }) => ({ id, kind, org, actor, at: when, ok, command, summary, sha256: d, meta }));
    const f = path.join(evidenceDir(root, key), 'index.json');
    fs.writeFileSync(`${f}.tmp-${process.pid}`, `${JSON.stringify(rows, null, 2)}\n`);
    fs.renameSync(`${f}.tmp-${process.pid}`, f);
  }
  s.tx(() => s.run('INSERT INTO retention_runs (at, source, digest, removed, bytes, by_kind) VALUES (?, ?, ?, ?, ?, ?)', at, String(source), p.digest, p.remove.length, bytes, JSON.stringify(byKind)));
  return { applied: true, removed: p.remove.length, bytes, by_kind: byKind, kept: p.keep.length, note: touched.size ? `The evidence entries of ${[...touched].sort().join(', ')} stay on record. Their saved results are gone, so they can no longer stand behind a claim.` : undefined };
}

/** Earlier retention runs, newest last. */
export const history = (root) => (hasStore(root) ? openStore(root).use('retention').all('SELECT * FROM retention_runs ORDER BY id').map((r) => ({ ...r, removed: Number(r.removed), bytes: Number(r.bytes), by_kind: JSON.parse(r.by_kind) })) : []);

/**
 * Can this receipt still stand behind a claim? The same answer as
 * verifyReceipt(), with the case "removed by retention" said in its own words.
 * @returns {{ok: boolean, reason?: string, removed_by_retention?: boolean, receipt?: object}}
 */
export function receiptStanding(root, key, id) {
  const v = verifyReceipt(root, key, id);
  const gone = v.receipt?.meta?.retention;
  if (v.ok || !gone) return v;
  return { ...v, removed_by_retention: true, reason: `the saved result of ${id} was removed by retention on ${String(gone.removed_at).slice(0, 10)}. The entry stays as history and can no longer stand behind a claim. Observe again to prove something now` };
}

export { RETENTION_KEYS };
