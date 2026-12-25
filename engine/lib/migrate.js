// Workspace upgrade: from the files of Orgtomo 0.3 to the store of 0.4.
//
//   plan      reads the workspace and says what the upgrade will do. Changes nothing.
//   apply     backs up the old state, builds the new store next to it, checks
//             it, and only then switches the workspace over (one rename).
//   rollback  puts the backed-up state back and keeps the 0.4 history aside.
//
// The old files are never rewritten by the upgrade. If the process stops at any
// point before the switch, the workspace is still an Orgtomo 0.3 workspace and
// the next run starts again from the beginning.
//
// The upgrade builds its store under a name of its own (store.db.staging) and
// clears only files of that name. A file called store.db that is already there
// is never replaced and never removed: with its pointer it is the workspace,
// and without its pointer nobody can know here that it is not. Then the plan
// and the upgrade refuse, and "status" shows the way back.
//
// What the upgrade does not do: it gives old work no new certification. Old
// receipts become "legacy", old org checks become "local only" (an org must
// answer again before anything is written to it), and what cannot be mapped is
// reported as "unknown" instead of guessed.
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { loadConfig, validateConfig, loadSpec } from './config.js';
import { GATES } from './gates.js';
import { readLayout, writeLayout, openStoreFile, closeStore, defaultStoreFile, v4Dir, layoutFile, newId, LAYOUT, LOST_POINTER, hasV3State } from './store.js';
import { importLegacyReceipts } from './receipts.js';
import { importLegacyTicket } from './ticketstore.js';
import { registerProject } from './scope.js';
import { exists, readText, listFiles, sha256, nowIso, fail } from './util.js';

const STATE_SKIP = /^(tmp\/|hook-selftest\.json$|agents-running\.json$|human-verbs\.jsonl$)/;
const TICKET_STATUSES = ['running', 'awaiting_human', 'blocked', 'escalated', 'hold', 'done'];
const lockFile = (root) => path.join(root, '.orgtomo', 'migrate.lock');
const backupsDir = (root) => path.join(root, '.orgtomo', 'backups');
const historyDir = (root) => path.join(v4Dir(root), 'history');

const tryJson = (text) => { try { return { value: JSON.parse(text) }; } catch (e) { return { error: e.message }; } };

/**
 * What a workspace's own stage machine leaves out. A copy of stages.yaml in orgtomo.config/ replaces the shipped one
 * as a whole, so a copy made with an older Orgtomo runs none of the gates that were added since. This compares the two,
 * stage by stage. It changes nothing and decides nothing: leaving a gate out can be a choice, so it is reported.
 * @param {string} root
 * @returns {{own: boolean, stages: {stage: string, missing: string[]}[], absent: {stage: string, gates: string[]}[], lines: string[]}}
 *   stages: gates the shipped stage runs and the own stage does not. absent: shipped stages the own machine does not have.
 *   lines: the same as sentences, the summary first.
 */
export function stageGaps(root) {
  const file = path.join(layout(root).config, 'stages.yaml');
  if (!exists(file)) return { own: false, stages: [], absent: [], lines: [] };
  const mine = new Map((loadSpec(root, 'stages').stages || []).map((s) => [s.id, s]));
  const shipped = (loadSpec(null, 'stages').stages || []).filter((s) => (s.gates || []).length);
  const stages = shipped.filter((s) => mine.has(s.id)).map((s) => ({ stage: s.id, missing: s.gates.filter((g) => !(mine.get(s.id).gates || []).includes(g)) })).filter((x) => x.missing.length);
  const absent = shipped.filter((s) => !mine.has(s.id)).map((s) => ({ stage: s.id, gates: s.gates }));
  const n = stages.reduce((sum, x) => sum + x.missing.length, 0) + absent.reduce((sum, x) => sum + x.gates.length, 0);
  const lines = n ? [
    `Your own stages.yaml (orgtomo.config/stages.yaml) is used in place of the shipped stage machine, and it leaves out ${n} gate(s) that this version runs. The checks behind them do not apply to your tickets. Add the gates to your stages (compare with the shipped spec/stages.yaml), or remove your copy to use the shipped stage machine.`,
    ...stages.map((x) => `Your stages.yaml: stage "${x.stage}" does not run: ${x.missing.join(', ')}.`),
    ...absent.map((x) => `Your stages.yaml has no stage "${x.stage}". The shipped stage machine has it, with the gates ${x.gates.join(', ')}.`),
  ] : [];
  return { own: true, stages, absent, lines };
}

/** Every file the upgrade reads, with its digest. The digest of the list names this exact input. */
function manifestOf(root) {
  const L = layout(root);
  const files = [];
  const add = (abs) => { const buf = fs.readFileSync(abs); files.push({ file: path.relative(root, abs).split(path.sep).join('/'), bytes: buf.length, sha256: sha256(buf) }); };
  for (const f of listFiles(L.state)) if (!STATE_SKIP.test(f)) add(path.join(L.state, f));
  for (const f of listFiles(L.config)) add(path.join(L.config, f));
  if (exists(L.tickets)) for (const key of fs.readdirSync(L.tickets).sort()) { const idx = path.join(L.tickets, key, 'evidence', 'index.json'); if (exists(idx)) add(idx); }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return { files, digest: sha256(files.map((f) => `${f.file}:${f.sha256}`).join('\n')) };
}

/**
 * Read the workspace and describe the upgrade. Nothing is written.
 * @returns {object} { layout, ready, blocking[], warnings[], tickets[], mappings, input }
 */
export function plan(root) {
  const lay = readLayout(root);
  const out = { workspace: path.basename(root), layout: lay.layout, target_layout: LAYOUT, ready: false, blocking: [], warnings: [], tickets: [], mappings: {}, steps: [] };
  if (lay.layout === LAYOUT) return { ...out, ready: false, up_to_date: true, note: 'This workspace already uses the current layout. Nothing to do.' };
  if (lay.pointer_missing) {
    // An upgraded workspace that lost its pointer looks like an old one. It is not: its store holds what was done since.
    out.blocking.push(`${LOST_POINTER} Nothing is converted.`);
    return out;
  }
  if (lay.layout === 'unknown') {
    out.blocking.push(`The layout of this workspace is not known to this version of Orgtomo (${lay.found}). Use the version that wrote it, or put .orgtomo/layout.json back from a backup. Nothing is converted.`);
    return out;
  }
  if (lay.layout === 0) return { ...out, ready: false, up_to_date: true, note: 'This workspace has no records of an older Orgtomo. "orgtomo setup" creates the store; nothing has to be migrated.' };

  const L = layout(root);
  const input = manifestOf(root);
  out.input = { files: input.files.length, digest: input.digest };

  // configuration and custom stage machines are kept as they are; they only have to be usable
  let cfg = null;
  try { cfg = loadConfig(root); for (const e of validateConfig(cfg).errors) out.blocking.push(`Configuration: ${e}`); } catch (e) { out.blocking.push(`Configuration cannot be read: ${e.message}`); }
  let stageIds = [];
  try {
    const stages = loadSpec(root, 'stages');
    const gates = loadSpec(root, 'gates').gates || {};
    if (stages.version !== 1) out.blocking.push(`stages.yaml has version ${JSON.stringify(stages.version)}; this engine reads version 1. Compare your copy in orgtomo.config/ with the shipped spec/stages.yaml.`);
    stageIds = (stages.stages || []).map((s) => s.id);
    const custom = exists(path.join(L.config, 'stages.yaml'));
    for (const s of stages.stages || []) for (const g of s.gates || []) {
      if (!gates[g]) out.blocking.push(`${custom ? 'Your stages.yaml' : 'stages.yaml'}: stage "${s.id}" uses the gate "${g}", which is not in the gate list. Add it to orgtomo.config/gates.yaml or remove it from the stage.`);
      else if (typeof GATES[gates[g].impl] !== 'function') out.blocking.push(`Gate "${g}" names the check "${gates[g].impl}", which this engine does not have.`);
    }
    if (custom) {
      out.mappings.custom_stages = `kept as it is (${stageIds.length} stages)`;
      // The copy is kept, so what it leaves out is kept too. That is said here, first, and again by the upgrade and by doctor.
      const gaps = stageGaps(root);
      if (gaps.lines.length) {
        out.own_stages = { file: 'orgtomo.config/stages.yaml', missing_gates: Object.fromEntries(gaps.stages.map((x) => [x.stage, x.missing])), missing_stages: gaps.absent.map((x) => x.stage), note: 'These gates of this version are not run for your tickets. The upgrade does not change your stages.yaml.' };
        out.warnings.push(...gaps.lines);
      }
    }
  } catch (e) { out.blocking.push(`The stage machine cannot be read: ${e.message}`); }

  // tickets
  const tdir = L.ticketsState;
  const keys = exists(tdir) ? fs.readdirSync(tdir).filter((f) => f.endsWith('.json')).sort() : [];
  let receipts = 0;
  for (const f of keys) {
    const parsed = tryJson(readText(path.join(tdir, f)));
    if (parsed.error) { out.blocking.push(`${f}: the ticket state is not valid JSON (${parsed.error}).`); continue; }
    const t = parsed.value;
    const row = { key: t.key, status: t.status, stage: t.stage, receipts: 0, problems: [] };
    if (!t.key || `${t.key}.json` !== f) row.problems.push(`the file ${f} holds the ticket key ${JSON.stringify(t.key)}`);
    if (t.state_version !== undefined && t.state_version !== 3) row.problems.push(`unknown state version ${JSON.stringify(t.state_version)}`);
    if (!TICKET_STATUSES.includes(t.status)) row.problems.push(`unknown status "${t.status}"`);
    if (stageIds.length && !stageIds.includes(t.stage)) row.problems.push(`stage "${t.stage}" is not in the stage machine of this workspace`);
    const idxFile = path.join(L.tickets, String(t.key), 'evidence', 'index.json');
    if (exists(idxFile)) {
      const idx = tryJson(readText(idxFile));
      if (idx.error || !Array.isArray(idx.value)) row.problems.push('the evidence list is not valid JSON');
      else {
        row.receipts = idx.value.length;
        const ids = idx.value.map((e) => e.id);
        const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
        if (dup.length) { row.collisions = [...new Set(dup)]; out.warnings.push(`${t.key}: ${row.collisions.length} evidence number(s) were given twice (${row.collisions.join(', ')}). The first entry keeps the number; the later one is not imported and proves nothing.`); }
        const missing = ids.filter((id) => !exists(path.join(L.tickets, t.key, 'evidence', `${id}.json`)));
        if (missing.length) { row.without_payload = missing.length; out.warnings.push(`${t.key}: ${missing.length} evidence entr${missing.length === 1 ? 'y has' : 'ies have'} no saved result (${missing.slice(0, 5).join(', ')}). They are imported as void and cannot stand behind a claim.`); }
      }
    }
    if (t.status !== 'done' && t.handoff?.targets?.some((x) => ['pack_ready', 'deployed', 'parity_ok'].includes(x.status))) {
      row.open_handoff = t.handoff.targets.find((x) => ['pack_ready', 'deployed', 'parity_ok'].includes(x.status)).org;
      out.warnings.push(`${t.key}: a handoff to "${row.open_handoff}" is in the middle. The ticket keeps its place. The target org must answer again before its checks continue.`);
    }
    receipts += row.receipts;
    if (row.problems.length) out.blocking.push(`${t.key || f}: ${row.problems.join('; ')}. Fix or remove this ticket state, then run the plan again. Nothing is converted until every ticket can be read.`);
    out.tickets.push(row);
  }

  // org checks made by 0.3 are a local note only
  const verified = tryJson(exists(path.join(L.state, 'orgs-verified.json')) ? readText(path.join(L.state, 'orgs-verified.json')) : '{}').value || {};
  const stale = [];
  for (const [name, v] of Object.entries(verified)) {
    const o = cfg?.orgs?.orgs?.[name];
    if (!o) stale.push(`${name} (not in orgs.yaml any more)`);
    else if (o.alias !== v.alias) stale.push(`${name} (was checked as alias "${v.alias}", orgs.yaml now says "${o.alias}")`);
  }
  if (stale.length) out.warnings.push(`Old org checks that no longer match the configuration and are dropped: ${stale.join(', ')}.`);

  const prodTargets = (cfg?.pipeline?.targets || []).filter((x) => cfg.orgs?.orgs?.[x.org]?.role === 'production').map((x) => x.org);
  if (prodTargets.length && !cfg.safety?.production?.access) out.warnings.push(`Production is not connected in 0.4 unless you open it. After a deploy to ${prodTargets.join(', ')} Orgtomo no longer compares it with the build; the pack carries a checklist for you instead. To keep the read-only comparison, set production.access: read-parity in safety.yaml.`);
  out.mappings = {
    ...out.mappings,
    tickets: `${out.tickets.length} ticket(s) keep their key, stage, status and history`,
    receipts: `${receipts} evidence entr${receipts === 1 ? 'y' : 'ies'} keep their numbers and are marked LEGACY`,
    org_checks: `${Object.keys(verified).length - stale.length} org check(s) become LOCAL_ONLY: each org is asked again before the first write`,
    approvals: 'the approval log is kept as history; it approves nothing new',
    permissions: 'UNKNOWN until an org answers',
  };
  out.steps = [
    `back up .orgtomo/state to .orgtomo/backups/v3-${input.digest.slice(0, 12)}/ with a list of every file and its digest`,
    'build the new store next to the old files and compare the counts',
    'switch the workspace over with one rename (.orgtomo/layout.json)',
    'the old files stay where they are; "orgtomo migrate rollback" puts the backup back',
  ];
  out.ready = out.blocking.length === 0;
  return out;
}

function takeLease(root) {
  const f = lockFile(root);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(f, 'wx'); fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() })); fs.closeSync(fd); return () => fs.rmSync(f, { force: true }); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const held = tryJson(readText(f)).value || {};
      let alive = false;
      try { process.kill(held.pid, 0); alive = held.pid !== process.pid; } catch { alive = false; }
      if (alive) fail(`Another upgrade of this workspace is running (process ${held.pid}, started ${held.at}).`, 'MIGRATION_RUNNING');
      fs.rmSync(f, { force: true }); // the process that held it is gone
    }
  }
  return fail('Could not take the upgrade lock.', 'MIGRATION_RUNNING');
}

/** Faults a test can switch on with ORGTOMO_FAULT: a stop at a named point, or an import that goes wrong in a named way. */
const faultOn = (name) => (process.env.ORGTOMO_FAULT || '').split(',').includes(name);
const faultAt = (name) => { if (faultOn(name)) { const e = new Error(`simulated stop at ${name}`); e.code = 'SIMULATED_STOP'; throw e; } };

/**
 * Upgrade the workspace. Safe to run again: a finished upgrade is a no-op, an
 * interrupted one starts over.
 */
export function apply(root) {
  const lay = readLayout(root);
  if (lay.layout === LAYOUT) return { changed: false, layout: LAYOUT, note: 'Already on the current layout. Nothing was changed.' };
  const p = plan(root);
  if (p.up_to_date) return { changed: false, layout: p.layout, note: p.note };
  if (!p.ready) fail(`The upgrade cannot start. Nothing was changed.\n- ${p.blocking.join('\n- ')}`, 'MIGRATION_BLOCKED');
  const release = takeLease(root);
  const L = layout(root);
  const staging = `${defaultStoreFile(root)}.staging`;
  try {
    const input = manifestOf(root);
    // 1. backup, named after its input so the same input is never backed up twice
    const bdir = path.join(backupsDir(root), `v3-${input.digest.slice(0, 12)}`);
    if (!exists(path.join(bdir, 'manifest.json'))) {
      fs.rmSync(bdir, { recursive: true, force: true });
      fs.mkdirSync(bdir, { recursive: true });
      for (const f of listFiles(L.state)) { if (STATE_SKIP.test(f)) continue; const to = path.join(bdir, 'state', f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(L.state, f), to); }
      fs.writeFileSync(path.join(bdir, 'manifest.json'), JSON.stringify({ made_at: nowIso(), from_layout: 3, digest: input.digest, files: input.files }, null, 2) + '\n');
    }
    faultAt('migrate:after-backup');
    // 2. staging store
    fs.mkdirSync(v4Dir(root), { recursive: true });
    // Leftovers of an interrupted run carry the staging name, and only those are cleared. A store.db is never one of them.
    for (const f of [staging, `${staging}-wal`, `${staging}-shm`]) fs.rmSync(f, { force: true });
    const s = openStoreFile(staging);
    const counts = { tickets: 0, receipts: 0, void_receipts: 0, collisions: 0 };
    try {
      s.tx(() => {
        s.setMeta('project_id', newId('prj'));
        s.setMeta('created_at', nowIso());
        s.setMeta('origin', 'migrated');
        s.setMeta('migrated_from', { layout: 3, digest: input.digest, backup: path.relative(root, bdir).split(path.sep).join('/'), at: nowIso() });
        const tdir = L.ticketsState;
        for (const f of exists(tdir) ? fs.readdirSync(tdir).filter((x) => x.endsWith('.json')).sort() : []) {
          const t = JSON.parse(readText(path.join(tdir, f)));
          importLegacyTicket(s, t);
          counts.tickets += 1;
          const edir = path.join(L.tickets, t.key, 'evidence');
          const idxFile = path.join(edir, 'index.json');
          if (exists(idxFile)) {
            const r = importLegacyReceipts(s, t.key, JSON.parse(readText(idxFile)), { hasPayload: (id) => exists(path.join(edir, `${id}.json`)) });
            counts.receipts += r.imported; counts.void_receipts += r.without_payload.length; counts.collisions += r.collisions.length;
          }
        }
        // An import that loses an entry or changes a ticket (a defect, played by a test): the cross-check below has to stop it.
        if (faultOn('migrate:lose-evidence')) s.run('DELETE FROM receipts WHERE rowid = (SELECT MIN(rowid) FROM receipts)');
        if (faultOn('migrate:bend-ticket')) s.run("UPDATE tickets SET stage = 'open' WHERE key = (SELECT MIN(key) FROM tickets)");
      });
      // 3. cross-check before anything points at the new store
      const got = { tickets: Number(s.get('SELECT COUNT(*) AS n FROM tickets').n), receipts: Number(s.get('SELECT COUNT(*) AS n FROM receipts').n) };
      const want = { tickets: p.tickets.length, receipts: p.tickets.reduce((n, t) => n + t.receipts - (t.collisions?.length || 0), 0) };
      if (got.tickets !== want.tickets || got.receipts !== want.receipts) fail(`The new store does not match the old files (tickets ${got.tickets} of ${want.tickets}, evidence ${got.receipts} of ${want.receipts}). Nothing was switched.`, 'MIGRATION_MISMATCH');
      for (const t of p.tickets) {
        const row = s.get('SELECT status, stage FROM tickets WHERE key = ?', t.key);
        if (!row || row.status !== t.status || row.stage !== t.stage) fail(`Ticket ${t.key} did not arrive as it was. Nothing was switched.`, 'MIGRATION_MISMATCH');
      }
      s.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally { s.close(); }
    for (const f of [`${staging}-wal`, `${staging}-shm`]) fs.rmSync(f, { force: true });
    faultAt('migrate:before-pointer');
    // 4. the switch: the store takes its name, then the pointer is written. A rename would replace a file that is there
    // without a word, so the name is checked again at this last moment (the plan checked it when the run began).
    if (exists(defaultStoreFile(root))) fail(`${LOST_POINTER} The store this run built is kept aside as ${path.relative(root, staging).split(path.sep).join('/')} and is cleared by the next run.`, 'MIGRATION_BLOCKED');
    fs.renameSync(staging, defaultStoreFile(root));
    faultAt('migrate:between-store-and-pointer');
    writeLayout(root, { layout: LAYOUT, store: 'v4/store.db', installed_at: nowIso(), origin: 'migrated', from: { layout: 3, digest: input.digest, backup: path.relative(root, bdir).split(path.sep).join('/') } });
    let project = null;
    try { project = registerProject(root, { label: loadConfig(root).orgs.company || '' }).projectId; } catch { /* the registry is a convenience; the workspace is upgraded either way */ }
    return { changed: true, layout: LAYOUT, project, ...counts, backup: path.relative(root, bdir).split(path.sep).join('/'), ...(p.own_stages ? { own_stages: p.own_stages } : {}), warnings: p.warnings, next: `${p.own_stages ? 'Your own stages.yaml leaves out gates of this version: read "own_stages" and the warnings above before the next ticket. ' : ''}Each org is asked again before the first write. Check them now: orgtomo doctor --orgs` };
  } finally { release(); }
}

/**
 * What the pointer of this workspace said, read from the store it pointed at: the store records where it came from.
 * Used when .orgtomo/layout.json is lost. The store is opened for reading only.
 * @returns {object|null} null: the file is not a store this engine can read
 */
function pointerFromStore(root) {
  let s = null;
  try {
    s = openStoreFile(defaultStoreFile(root), { readOnly: true });
    const origin = s.meta('origin');
    const from = s.meta('migrated_from');
    if (!origin) return null;
    return { layout: LAYOUT, store: 'v4/store.db', installed_at: from?.at || s.meta('created_at') || null, origin, ...(from ? { from: { layout: from.layout, digest: from.digest, backup: from.backup } } : {}) };
  } catch { return null; } finally { s?.close(); }
}

/** Where the workspace stands. */
export function status(root) {
  const lay = readLayout(root);
  const backups = exists(backupsDir(root)) ? fs.readdirSync(backupsDir(root)).filter((d) => exists(path.join(backupsDir(root), d, 'manifest.json'))) : [];
  const info = lay.layout === LAYOUT ? JSON.parse(readText(layoutFile(root))) : null;
  const lost = lay.pointer_missing ? pointerFromStore(root) : undefined;
  return {
    layout: lay.layout, ...(lay.layout === 'unknown' ? { found: lay.found } : {}),
    ...(lay.pointer_missing ? {
      way_back: [
        'Put .orgtomo/layout.json back from your own backup of this folder. That is all.',
        lost ? 'Without a backup: write the content of "pointer_to_restore" below to .orgtomo/layout.json yourself, as it is. It is what the file said, as far as the store knows it. A person does this, in a terminal or an editor of their own.' : 'The file .orgtomo/v4/store.db cannot be read as a store, so it cannot say what its pointer was. Put the whole .orgtomo folder back from your own backup.',
        `Only when you are sure that the store holds nothing you need (${lost ? 'an upgrade that stopped at its very last step and was never worked with' : 'it is not a store of Orgtomo'}): move .orgtomo/v4/store.db and the files next to it that start with the same name out of .orgtomo/v4/, then run "orgtomo migrate plan" again. Orgtomo does not remove them for you.`,
      ],
      pointer_to_restore: lost,
    } : {}),
    origin: info?.origin, installed_at: info?.installed_at, from: info?.from, backups, upgrade_needed: lay.layout === 3, history_kept: exists(historyDir(root)) ? fs.readdirSync(historyDir(root)) : [],
  };
}

/**
 * Go back to the state the workspace had before the upgrade. The 0.4 store and
 * the state files as they are now move to .orgtomo/v4/history/; nothing is
 * deleted. Changes made in a Salesforce org since the upgrade are not undone by
 * this: they are listed so that a human can decide about them.
 */
export function rollback(root) {
  const lay = readLayout(root);
  if (lay.layout !== LAYOUT) fail('This workspace is not on the current layout; there is nothing to roll back.', 'NOT_MIGRATED');
  const info = JSON.parse(readText(layoutFile(root)));
  if (info.origin !== 'migrated' || !info.from?.backup) fail('This workspace was created by this version of Orgtomo. It has no older state to go back to.', 'NOT_MIGRATED');
  const bdir = path.join(root, '.orgtomo', info.from.backup.replace(/^\.orgtomo\//, ''));
  const manifest = tryJson(exists(path.join(bdir, 'manifest.json')) ? readText(path.join(bdir, 'manifest.json')) : 'x').value;
  if (!manifest) fail(`The backup ${info.from.backup} is missing or cannot be read. Nothing was changed.`, 'NO_BACKUP');
  // the backup must still be the one that was taken
  for (const f of manifest.files.filter((x) => x.file.startsWith('.orgtomo/state/'))) {
    const copy = path.join(bdir, 'state', f.file.slice('.orgtomo/state/'.length));
    if (!exists(copy) || sha256(fs.readFileSync(copy)) !== f.sha256) fail(`The backup is not complete (${f.file} is missing or changed). Nothing was changed.`, 'BACKUP_DAMAGED');
  }
  const release = takeLease(root);
  try {
    const s = openStoreFile(lay.store, { readOnly: true });
    let open = [];
    let orgChanges = [];
    try {
      const has = (t) => Boolean(s.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t));
      if (has('effects')) open = s.all("SELECT id, kind, target, state FROM effects WHERE state IN ('intended', 'uncertain')");
      if (has('receipts')) orgChanges = s.all("SELECT ticket, id, kind, org, at, summary FROM receipts WHERE origin = 'v4' AND status = 'committed' AND kind IN ('deploy', 'apex-run', 'deploy-job') ORDER BY at");
    } finally { s.close(); }
    if (open.length) fail(`${open.length} action(s) on an org were started and their result is not known yet (${open.map((e) => `${e.kind} on ${e.target}`).slice(0, 3).join('; ')}). Settle them first: orgtomo effects reconcile. A rollback of files cannot settle what happened in an org.`, 'UNRECONCILED');
    closeStore(root);
    const stamp = nowIso().replace(/[:.]/g, '-');
    const keep = path.join(historyDir(root), stamp);
    fs.mkdirSync(keep, { recursive: true });
    const L = layout(root);
    if (exists(L.state)) fs.renameSync(L.state, path.join(keep, 'state'));
    for (const ext of ['', '-wal', '-shm']) if (exists(`${lay.store}${ext}`)) fs.renameSync(`${lay.store}${ext}`, path.join(keep, `store.db${ext}`));
    fs.renameSync(layoutFile(root), path.join(keep, 'layout.json'));
    fs.cpSync(path.join(bdir, 'state'), L.state, { recursive: true });
    return {
      rolled_back: true, layout: readLayout(root).layout, restored_from: info.from.backup, kept: path.relative(root, keep).split(path.sep).join('/'),
      org_changes_not_undone: orgChanges.map((r) => ({ ticket: r.ticket, evidence: r.id, kind: r.kind, org: r.org, at: r.at, summary: r.summary })),
      note: orgChanges.length ? 'Putting files back does not undo what was deployed or run in an org since the upgrade. The list above is for a human to decide about.' : 'No change was made in an org since the upgrade.',
    };
  } finally { release(); }
}

export { hasV3State };
