// Export, revoke, delete: what a customer can take away, and how a project ends.
//
//   export        writes everything Orgtomo holds about this project into a
//                 folder: the tickets, the evidence entries and their saved
//                 results, the claims, the decisions, the actions on orgs, the
//                 usage records and the configuration. A manifest lists every
//                 file with its SHA-256. A login, a login folder and a browser
//                 profile are never exported.
//   revoke        removes what gives access: the login folders of the project
//                 under the machine-level home, its browser profiles, its org
//                 locks and its entry in the registry of this machine.
//   delete data   removes the store, the engine state and the vault of the
//                 project. Only after an export that is still complete and
//                 current, or when the person says "without-export". Access is
//                 revoked first, so nothing is left behind that no project owns.
//   orphans       lists login folders, profiles and locks under the
//                 machine-level home that belong to no project of this machine.
//
// Revoke and delete are human actions (human-actions.js). Nothing here talks to
// an org.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, layout } from './paths.js';
import { openStore, hasStore, closeStore } from './store.js';
import { orgtomoHome, projectOf, listProjects, forgetProject, withHomeLock, canonical, inside } from './scope.js';
import { listEffects } from './effects.js';
import { credentialIsolation } from './sfcli.js';
import { leaksIn } from './evals/leaks.js';
import { assertStoreReadable } from './evals/health.js';
import { withLease, acquire, release } from './leases.js';
import { exists, readJson, listFiles, sha256, now, nowIso, fail } from './util.js';

const PROJECT_ID = /^prj_[0-9a-f]{6,}$/;
const authRoot = () => path.join(orgtomoHome(), 'auth');
const browserRoot = () => path.join(orgtomoHome(), 'browser');
const locksDir = () => path.join(orgtomoHome(), 'locks');
const revocationLog = () => path.join(orgtomoHome(), 'revocations.jsonl');
const dirs = (d) => (exists(d) ? fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
const engineVersion = () => readJson(path.join(PLUGIN_ROOT, 'package.json'), {}).version || '0.0.0';

// ------------------------------------------------------------------ the machine-level home

/**
 * What the machine-level home holds that gives access to an org: login folders,
 * browser profiles and org locks, each with the project it belongs to.
 * @returns {{logins: object[], profiles: object[], locks: object[]}}
 */
export function homeAccess() {
  const logins = dirs(authRoot()).flatMap((project) => dirs(path.join(authRoot(), project)).map((org) => ({ project, org, path: `auth/${project}/${org}` })));
  const profiles = dirs(browserRoot()).flatMap((project) => dirs(path.join(browserRoot(), project)).map((identity) => ({ project, identity, path: `browser/${project}/${identity}` })));
  const locks = (exists(locksDir()) ? fs.readdirSync(locksDir()).filter((f) => /^org-.*\.json$/.test(f)).sort() : []).map((f) => {
    const l = readJson(path.join(locksDir(), f), null) || {};
    const holder = typeof l.holder === 'string' ? l.holder : null;
    return { file: `locks/${f}`, org_id: l.org_id || null, holder, project: holder ? holder.split(':')[0] : null, live: Boolean(holder && l.expires_at && new Date(l.expires_at) > now()), expires_at: l.expires_at || null };
  });
  return { logins, profiles, locks };
}

/** Every project in the registry of this machine, with what its folder holds now. */
function registered() {
  return listProjects().map((p) => {
    if (p.present) return { ...p, state: 'present' };
    if (!exists(p.root) || !hasStore(p.root)) return { ...p, state: 'gone' };
    // The folder has a store that did not answer as this project: it is another project now, or its store cannot be read.
    try { return { ...p, state: openStore(p.root).meta('project_id') === p.projectId ? 'present' : 'other' }; } catch { return { ...p, state: 'unreadable' }; }
  });
}

/**
 * Login folders, browser profiles and locks that belong to no project this
 * machine knows (or to one whose folder is gone). Nothing is changed.
 */
export function orphans() {
  const reg = registered();
  // A project whose store cannot be read right now is not "gone": its logins are not called orphans.
  const known = new Set(reg.filter((p) => p.state === 'present' || p.state === 'unreadable').map((p) => p.projectId));
  const gone = reg.filter((p) => p.state === 'gone' || p.state === 'other').map((p) => ({ project: p.projectId, workspace: p.root }));
  const unreadable = reg.filter((p) => p.state === 'unreadable').map((p) => ({ project: p.projectId, workspace: p.root }));
  const h = homeAccess();
  const logins = h.logins.filter((x) => !known.has(x.project));
  const profiles = h.profiles.filter((x) => !known.has(x.project));
  // A lock without a holder was given back; it only keeps its number. It is nobody's.
  const locks = h.locks.filter((x) => x.project && !known.has(x.project));
  const ids = [...new Set([...logins, ...profiles, ...locks].map((x) => x.project))].sort();
  return {
    clean: !logins.length && !profiles.length && !locks.length,
    logins, profiles, locks, registered_without_folder: gone, ...(unreadable.length ? { cannot_be_judged: unreadable } : {}),
    ...(ids.length ? { fix: ids.map((id) => `orgtomo human project-revoke ${id}`) } : {}),
    note: 'A login folder or a browser profile holds a login. One that belongs to no project is removed by a person, with the command shown.',
  };
}

// ------------------------------------------------------------------ revoke

/**
 * Remove what gives a project access to its orgs. Called only through the human doors.
 * @param {string} root the workspace the person is in
 * @param {object} cfg
 * @param {{projectId: string, force?: boolean, source?: string}} opts projectId: typed by the person, so that the wrong folder cannot be revoked by accident
 */
export function revokeProject(root, cfg, { projectId, force = false, source = 'terminal' } = {}) {
  const id = String(projectId || '');
  if (hasStore(root)) assertStoreReadable(root);
  const me = hasStore(root) ? projectOf(root).projectId : null;
  if (!PROJECT_ID.test(id)) fail(`Name the project by its id (prj_...).${me ? ` This workspace is ${me}.` : ''} See: orgtomo project show`, 'NO_PROJECT');
  const other = listProjects().find((p) => p.projectId === id && p.present && canonical(p.root) !== canonical(root));
  if (id !== me && other) fail(`${id} is another workspace of this machine (${other.root}). Revoke it from inside that folder.`, 'MIXED_SCOPE');
  const before = homeAccess();
  const busy = before.locks.filter((l) => l.project === id && l.live);
  if (busy.length && !force) fail(`A write of this project to org ${busy.map((l) => l.org_id).join(', ')} is running (until ${busy[0].expires_at}). Wait until it ends, then revoke. If its process is gone, add the word "force".`, 'PROJECT_BUSY');
  const removed = { logins: [], profiles: [], locks: [], registry: false };
  withHomeLock(() => {
    for (const base of [authRoot(), browserRoot()]) {
      const dir = path.join(base, id);
      if (!exists(dir)) continue;
      // The folder is removed as it is. A link is removed as a link; what it points to is not touched.
      if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir); else fs.rmSync(dir, { recursive: true, force: true });
    }
    removed.logins = before.logins.filter((x) => x.project === id).map((x) => x.org);
    removed.profiles = before.profiles.filter((x) => x.project === id).map((x) => x.identity);
    for (const l of before.locks.filter((x) => x.project === id)) {
      const f = path.join(orgtomoHome(), l.file);
      const cur = readJson(f, null);
      if (!cur) continue;
      // The number of the lock is kept, so that the next writer of this org still gets a higher one.
      fs.writeFileSync(`${f}.tmp`, `${JSON.stringify({ org_id: cur.org_id, holder: null, epoch: cur.epoch, acquired_at: cur.acquired_at, expires_at: nowIso() }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(`${f}.tmp`, f);
      removed.locks.push(l.org_id);
    }
    fs.appendFileSync(revocationLog(), `${JSON.stringify({ at: nowIso(), project: id, what: 'access revoked', source: String(source), logins: removed.logins.length, profiles: removed.profiles.length, locks: removed.locks.length })}\n`, { mode: 0o600 });
  });
  removed.registry = forgetProject(id).forgotten;
  const notRemoved = [];
  if (id === me) {
    const s = openStore(root);
    // The profiles are gone, so the identities that named them end too. A later run makes a new profile and asks for a new login.
    if (s.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'browser_identities'")) s.tx(() => s.run("UPDATE browser_identities SET status = 'retired', retired_at = ?, reason = 'access revoked by a person' WHERE status = 'active'", nowIso()));
    s.tx(() => s.setMeta('access_revoked_at', nowIso()));
    if (credentialIsolation(cfg) !== 'per-org') {
      const aliases = Object.values(cfg.orgs?.orgs || {}).map((o) => o.alias).filter(Boolean);
      notRemoved.push(`The Salesforce CLI logins of this project are kept in your own user profile (credentials.isolation: shared). Orgtomo does not own them and did not remove them. Log out yourself: ${aliases.map((a) => `sf org logout --target-org ${a}`).join('  ;  ') || 'sf org logout --target-org <alias>'}`);
    }
  }
  const after = homeAccess();
  return {
    revoked: id, removed, ...(notRemoved.length ? { not_removed: notRemoved } : {}),
    left: { logins: after.logins.filter((x) => x.project === id).length, profiles: after.profiles.filter((x) => x.project === id).length, locks: after.locks.filter((x) => x.project === id).length },
    note: 'The workspace folder was not touched. To use the project again, run "orgtomo project show" in it and log in again.',
  };
}

// ------------------------------------------------------------------ export

const COUNT_TABLES = { tickets: 'tickets', evidence: 'receipts', claims: 'claims', decisions: 'decisions', effects: 'effects', usage: 'usage' };

/** A digest of the state of the project: it changes whenever a ticket, a piece of evidence, a claim, a decision or an action changes. */
export function stateOf(root) {
  const s = openStore(root);
  const has = (t) => Boolean(s.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t));
  const counts = Object.fromEntries(Object.entries(COUNT_TABLES).map(([name, t]) => [name, has(t) ? Number(s.get(`SELECT COUNT(*) AS n FROM ${t}`).n) : 0]));
  const parts = [
    has('tickets') ? s.all('SELECT key, rev FROM tickets ORDER BY key').map((r) => `${r.key}@${r.rev}`).join(',') : '',
    has('receipts') ? s.all('SELECT ticket, id, status, digest FROM receipts ORDER BY ticket, id').map((r) => `${r.ticket}/${r.id}:${r.status}:${r.digest}`).join(',') : '',
    has('claims') ? s.all('SELECT ticket, id, outcome, status FROM claims ORDER BY ticket, id').map((r) => `${r.ticket}/${r.id}:${r.outcome}:${r.status}`).join(',') : '',
    has('decisions') ? s.all('SELECT id, status FROM decisions ORDER BY id').map((r) => `${r.id}:${r.status}`).join(',') : '',
    has('effects') ? s.all('SELECT id, state FROM effects ORDER BY id').map((r) => `${r.id}:${r.state}`).join(',') : '',
  ];
  return { counts, digest: sha256(parts.join('\n')).slice(0, 24) };
}

/** The folders of the workspace an export reads. An export is never written into one of them. */
const sourcesOf = (root) => ({ engine: path.join(root, '.orgtomo'), vault: layout(root).vault, config: layout(root).config });

function checkDestination(root, dest) {
  const abs = path.resolve(String(dest || ''));
  if (!String(dest || '').trim()) fail('Name the folder to export into: orgtomo project export <folder>', 'NO_FOLDER');
  for (const [name, dir] of Object.entries(sourcesOf(root))) if (inside(dir, abs)) fail(`The export folder is inside ${name === 'engine' ? '.orgtomo' : path.basename(dir)} of this workspace. An export goes to a folder of its own, outside what it copies.`, 'BAD_FOLDER');
  if (inside(orgtomoHome(), abs)) fail('The export folder is inside the machine-level Orgtomo folder, where logins are kept. Choose another folder.', 'BAD_FOLDER');
  if (inside(abs, root)) fail('The export folder holds this workspace. Choose an empty folder of its own.', 'BAD_FOLDER');
  if (exists(abs)) {
    if (!fs.statSync(abs).isDirectory()) fail(`${dest} is a file. Name an empty folder.`, 'BAD_FOLDER');
    if (fs.readdirSync(abs).length) fail(`${dest} is not empty. An export is written into an empty folder, so that every file in it is listed in the manifest.`, 'BAD_FOLDER');
  }
  return abs;
}

/**
 * Write everything Orgtomo holds about this project into an empty folder.
 * @param {string} root
 * @param {object} cfg
 * @param {string} dest the folder (empty, or not there yet)
 * @returns {{exported: true, folder: string, files: number, bytes: number, digest: string, counts: object, withheld: object[], not_exported: object[]}}
 */
export function exportProject(root, cfg, dest) {
  assertStoreReadable(root);
  const s = openStore(root); // a workspace without a store, or with one of another layout, says so here in its own words
  // One export or deletion of this project at a time.
  return withLease(root, 'project:data', () => exportLocked(root, cfg, dest, s), { ttlMs: 30 * 60_000 });
}

function exportLocked(root, cfg, dest, s) {
  const out = checkDestination(root, dest);
  const me = projectOf(root);
  fs.mkdirSync(out, { recursive: true });
  const files = [];
  const withheld = [];
  const notExported = [
    { what: 'Salesforce logins and login folders', why: 'a login is never exported' },
    { what: 'browser profiles', why: 'a profile holds a login' },
    { what: '.orgtomo/browser-raw (screenshots, traces and other raw browser output)', why: 'raw browser output stays on this machine' },
    { what: `${cfg.pipeline?.source_dir || 'source'}/ (the metadata mirror of your orgs)`, why: 'it is your own source, and it stays in the workspace' },
    { what: 'temporary files and the database file itself', why: 'every table of the database is exported as text instead' },
    { what: '.orgtomo/graph (the org map database)', why: 'it is built from the source mirror and can be built again' },
    { what: '.orgtomo/v4/history (stores kept aside by a rollback)', why: 'they are database files of an earlier state; roll forward and export, or copy the folder yourself' },
  ];
  /** Write one file of the export. Text that carries a secret is not written; the manifest says so. */
  const put = (rel, data) => {
    const kinds = leaksIn(Buffer.isBuffer(data) ? data.toString('latin1') : data);
    if (kinds.length) { withheld.push({ file: rel, why: `it carries ${kinds.join(', ')}` }); return; }
    const abs = path.join(out, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    files.push({ file: rel, bytes: buf.length, sha256: sha256(buf) });
  };
  // 1. every table of the store, one line per row, read in one transaction
  const state = s.tx(() => {
    for (const t of s.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name)) {
      const rows = s.all(`SELECT * FROM "${t}"`);
      put(`store/${t}.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
    }
    return stateOf(root);
  });
  // 2. the files: the vault (tickets, saved results, pages), the configuration, the engine's read models and backups
  const copyTree = (from, to, skip = () => false) => {
    if (!exists(from)) return;
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const abs = path.join(dir, e.name);
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (skip(r)) continue;
        if (e.isSymbolicLink()) { notExported.push({ what: `${to}/${r}`, why: 'it is a link; a link is not followed' }); continue; }
        if (e.isDirectory()) walk(abs, r);
        else if (e.isFile()) put(`${to}/${r}`, fs.readFileSync(abs));
      }
    };
    walk(from, '');
  };
  const src = sourcesOf(root);
  copyTree(src.vault, 'vault');
  copyTree(src.config, 'orgtomo.config');
  copyTree(path.join(src.engine, 'state'), 'engine/state', (r) => r === 'tmp' || r.startsWith('tmp/'));
  copyTree(path.join(src.engine, 'backups'), 'engine/backups');
  if (exists(path.join(src.engine, 'layout.json'))) put('engine/layout.json', fs.readFileSync(path.join(src.engine, 'layout.json')));
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const manifest = {
    format: 1, kind: 'orgtomo-project-export', project: me.projectId, label: String(cfg.orgs?.company || ''), engine: engineVersion(), exported_at: nowIso(),
    counts: state.counts, state: state.digest,
    files, withheld, not_exported: notExported,
    digest: sha256(files.map((f) => `${f.file}:${f.sha256}`).join('\n')),
    note: 'Every file of this folder except manifest.json is listed here with its size and SHA-256.',
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // 3. read it back: an export that cannot be read is not an export
  const check = verifyExport(out);
  if (!check.ok) fail(`The export could not be read back (${check.problems.slice(0, 3).join('; ')}). Do not rely on this folder. Free some space or choose another folder, and export again.`, 'EXPORT_FAILED');
  s.tx(() => s.setMeta('last_export', { at: manifest.exported_at, digest: manifest.digest, state: state.digest, files: files.length }));
  return {
    exported: true, folder: out, project: me.projectId, files: files.length, bytes: files.reduce((a, f) => a + f.bytes, 0), digest: manifest.digest, counts: state.counts,
    ...(withheld.length ? { withheld } : {}), not_exported: notExported,
    next: `Keep the folder. To remove the project data afterwards, a person runs: orgtomo human project-delete-data ${me.projectId} export=${out}`,
  };
}

/**
 * Read an export back: the manifest must be there, and every file it lists must
 * be there with the same size and SHA-256. A file the manifest does not list is
 * reported too.
 * @returns {{ok: boolean, project?: string, digest?: string, state?: string, files?: number, problems: string[]}}
 */
export function verifyExport(dest) {
  const dir = path.resolve(String(dest || ''));
  const mf = path.join(dir, 'manifest.json');
  if (!exists(mf)) return { ok: false, problems: ['there is no manifest.json in this folder'] };
  let m;
  try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { return { ok: false, problems: ['manifest.json is not valid JSON'] }; }
  if (m?.kind !== 'orgtomo-project-export' || !Array.isArray(m.files)) return { ok: false, problems: ['manifest.json is not the manifest of an Orgtomo export'] };
  const problems = [];
  const listed = new Set();
  for (const f of m.files) {
    const rel = String(f?.file || '');
    const abs = path.resolve(dir, rel);
    listed.add(rel);
    if (!rel || !inside(dir, abs)) { problems.push(`the manifest names a file outside the folder (${rel.slice(0, 80)})`); continue; }
    if (!exists(abs)) { problems.push(`${rel} is missing`); continue; }
    const buf = fs.readFileSync(abs);
    if (buf.length !== f.bytes || sha256(buf) !== f.sha256) problems.push(`${rel} is not the file that was exported (its content changed)`);
  }
  if (sha256(m.files.map((f) => `${f.file}:${f.sha256}`).join('\n')) !== m.digest) problems.push('the list of files in the manifest was changed');
  for (const f of listFiles(dir, { ignore: [] })) if (f !== 'manifest.json' && !listed.has(f)) problems.push(`${f} is in the folder and not in the manifest`);
  return { ok: problems.length === 0, project: m.project, digest: m.digest, state: m.state, counts: m.counts, exported_at: m.exported_at, files: m.files.length, problems };
}

// ------------------------------------------------------------------ delete the data of a project

/**
 * Remove the store, the engine state and the vault of this project. Called only
 * through the human doors.
 * @param {{projectId: string, exportDir?: string|null, withoutExport?: boolean, force?: boolean, source?: string}} opts
 */
export function deleteProjectData(root, cfg, opts = {}) {
  assertStoreReadable(root);
  openStore(root);
  // Not while an export of this project is running. The lease lives in the store, so it goes away with the store.
  const lease = acquire(root, 'project:data', { ttlMs: 30 * 60_000 });
  try { return deleteLocked(root, cfg, opts); } finally { try { if (hasStore(root)) release(root, lease); } catch { /* the store is gone, and the lease with it */ } }
}

function deleteLocked(root, cfg, { projectId, exportDir = null, withoutExport = false, force = false, source = 'terminal' } = {}) {
  const me = projectOf(root).projectId;
  if (String(projectId || '') !== me) fail(`Name this project by its id to delete its data: ${me}. (You named ${projectId ? `"${String(projectId).slice(0, 40)}"` : 'nothing'}.) Nothing was deleted.`, 'NO_PROJECT');
  const open = listEffects(root, { open: true });
  if (open.length) fail(`${open.length} action(s) on an org were started and their end is not known (${open.slice(0, 3).map((e) => `${e.kind} on ${e.target}`).join('; ')}). Their record is the only trace of what may have changed in the org. Settle them first: orgtomo effects reconcile <id> --observed committed|absent --evidence <E###>. Nothing was deleted.`, 'UNRECONCILED');
  let exported = null;
  if (exportDir) {
    const v = verifyExport(exportDir);
    if (!v.ok) fail(`The export in ${exportDir} is not complete (${v.problems.slice(0, 3).join('; ')}). Nothing was deleted. Export again: orgtomo project export <empty folder>`, 'EXPORT_FAILED');
    if (v.project !== me) fail('That export belongs to another project. Nothing was deleted.', 'MIXED_SCOPE');
    if (v.state !== stateOf(root).digest) fail(`The project changed since that export was made (${String(v.exported_at).slice(0, 16)}). Nothing was deleted. Export again, so that the export holds everything.`, 'EXPORT_STALE');
    exported = { folder: path.resolve(exportDir), digest: v.digest, files: v.files };
  } else if (!withoutExport) {
    fail(`Deleting the data of a project needs an export first, or your word that you do not want one. Export: orgtomo project export <empty folder>, then: orgtomo human project-delete-data ${me} export=<that folder>. Without an export: orgtomo human project-delete-data ${me} without-export. Nothing was deleted.`, 'NO_EXPORT');
  }
  // Access goes first: once the store is gone nobody could tell which login folders were this project's.
  const revoked = revokeProject(root, cfg, { projectId: me, force, source });
  closeStore(root);
  const removed = [];
  for (const dir of [path.join(root, '.orgtomo'), layout(root).vault]) {
    if (!exists(dir)) continue;
    if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir); else fs.rmSync(dir, { recursive: true, force: true });
    removed.push(`${path.relative(root, dir)}/`);
  }
  try { fs.appendFileSync(revocationLog(), `${JSON.stringify({ at: nowIso(), project: me, what: 'data deleted', source: String(source), export: exported ? exported.digest : 'none' })}\n`, { mode: 0o600 }); } catch { /* the home folder is a convenience here; the data is gone either way */ }
  return {
    deleted: me, removed, export: exported || 'none (deleted without an export, as asked)', revoked: revoked.removed, ...(revoked.not_removed ? { not_removed: revoked.not_removed } : {}),
    kept: [
      { what: 'orgtomo.config/', why: 'your configuration; delete the folder yourself if you do not need it' },
      { what: `${cfg.pipeline?.source_dir || 'source'}/`, why: 'the metadata mirror of your orgs is your own source' },
      { what: 'AGENTS.md, CLAUDE.md, .claude/, .mcp.json and the files of other hosts', why: 'written by "orgtomo sync" from the configuration; they hold no ticket and no org data' },
    ],
    note: 'Nothing in a Salesforce org was changed by this.',
  };
}
