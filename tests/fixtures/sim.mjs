// Deterministic stand-ins for the things outside the engine: a tracker and a
// browser, driven by a seed and a logical clock. Every request is written to
// one journal with who asked, for which scope, and how it ended, so that two
// runs from the same seed can be compared line by line.
//
// The stand-in Salesforce CLI (fake-sf.mjs) writes the same kind of journal
// next to its state file; readSfJournal() reads it.
import fs from 'node:fs';

/** Small seeded random generator (mulberry32). Same seed, same numbers. */
export function rng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function createSim({ seed = 1, startAt = '2026-01-05T09:00:00.000Z' } = {}) {
  const rand = rng(seed);
  let tick = 0;
  const t0 = new Date(startAt).getTime();
  const journal = [];
  const faults = [];
  const sim = {
    seed,
    rand,
    /** A made-up id that depends only on the seed and the order of calls. */
    id: (prefix = 'id') => `${prefix}_${Math.floor(rand() * 0xffffffff).toString(16).padStart(8, '0')}`,
    /** Logical time: one second per event, from a fixed start. */
    now: () => new Date(t0 + tick * 1000).toISOString(),
    journal,
    /** Plan a fault: the next `times` requests that match fail in the named way. */
    fault(match, { kind = 'error', times = 1, skip = 0 } = {}) { faults.push({ match, kind, times, skip }); return sim; },
    record(adapter, scope, op, run) {
      tick += 1;
      const entry = { seq: journal.length + 1, t: sim.now(), adapter, scope: { ...scope }, op };
      const f = faults.find((x) => x.times > 0 && Object.entries(x.match).every(([k, v]) => ({ adapter, op, ...scope })[k] === v));
      if (f && f.skip > 0) f.skip -= 1;
      else if (f) { f.times -= 1; entry.outcome = `fault:${f.kind}`; journal.push(entry); const e = new Error(`simulated ${f.kind} during ${adapter} ${op}`); e.code = `SIM_${f.kind.toUpperCase()}`; e.fault = f.kind; throw e; }
      try { const result = run(); entry.outcome = 'ok'; journal.push(entry); return result; } catch (e) { entry.outcome = `denied:${e.code || 'error'}`; journal.push(entry); throw e; }
    },
  };
  return sim;
}

const denied = (code, message) => { const e = new Error(message); e.code = code; return e; };

/** A read-only tracker: issues with revisions. Any write is refused and journaled. */
export function fakeTracker(sim, { project = 'CS', issues = {} } = {}) {
  const store = new Map(Object.entries(issues).map(([k, v]) => [k, [{ rev: 1, at: sim.now(), ...v }]]));
  const scope = (actor) => ({ project, actor: actor || 'engine' });
  return {
    get: (key, { actor } = {}) => sim.record('tracker', { ...scope(actor), key }, 'get', () => { const revs = store.get(key); if (!revs) throw denied('NOT_FOUND', `no issue ${key}`); return { key, ...revs.at(-1) }; }),
    changesSince: (cursor = 0, { actor } = {}) => sim.record('tracker', scope(actor), 'changes', () => { const all = [...store.entries()].flatMap(([key, revs]) => revs.map((r) => ({ key, ...r }))).sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key)); return { items: all.slice(cursor), cursor: all.length }; }),
    comment: (key, text, { actor } = {}) => sim.record('tracker', { ...scope(actor), key }, 'comment', () => { throw denied('READ_ONLY', 'the tracker is read-only for Orgtomo'); }),
    /** Test control: a person edits the issue in the tracker. Not journaled as a request of the engine. */
    edit(key, patch) { const revs = store.get(key) || []; const last = revs.at(-1) || {}; store.set(key, [...revs, { ...last, ...patch, rev: revs.length + 1, at: sim.now() }]); },
  };
}

/** A minimal page model: named controls and a record store behind them. Element ids change on every load. */
export function fakeBrowser(sim, { origin = 'https://example--dev.sandbox.lightning.force.test', actor = 'fixture-user-1', records = {} } = {}) {
  const data = new Map(Object.entries(records).map(([k, v]) => [k, { ...v }]));
  let dom = [];
  const scope = () => ({ origin, actor });
  const render = (recordId) => { dom = Object.keys(data.get(recordId) || {}).map((field) => ({ id: sim.id('el'), role: 'textbox', name: field, recordId })).concat([{ id: sim.id('el'), role: 'button', name: 'Save', recordId }]); return dom.map(({ id, role, name }) => ({ id, role, name })); };
  return {
    open: (recordId) => sim.record('browser', { ...scope(), recordId }, 'open', () => { if (!data.has(recordId)) throw denied('NOT_FOUND', `no record ${recordId}`); return { url: `${origin}/lightning/r/${recordId}/view`, elements: render(recordId) }; }),
    fill: (recordId, field, value) => sim.record('browser', { ...scope(), recordId, field }, 'fill', () => { const el = dom.filter((e) => e.role === 'textbox' && e.name === field); if (el.length !== 1) throw denied('AMBIGUOUS', `${el.length} controls named ${field}`); el[0].pending = value; return { filled: field }; }),
    save: (recordId) => sim.record('browser', { ...scope(), recordId }, 'save', () => { const rec = data.get(recordId); for (const el of dom.filter((e) => 'pending' in e)) { rec[el.name] = el.pending; delete el.pending; } return { saved: recordId }; }),
    /** What the server holds, read without the page (the independent check). */
    read: (recordId) => sim.record('browser', { ...scope(), recordId }, 'read', () => ({ ...data.get(recordId) })),
  };
}

/** The journal the stand-in Salesforce CLI wrote: one entry per call, in order. */
export function readSfJournal(stateFile) {
  const f = `${stateFile}.journal`;
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l, i) => ({ seq: i + 1, ...JSON.parse(l) }));
}

/**
 * Make two journals comparable: wall-clock times are dropped, and every id is
 * replaced by a number that says "the first id seen, the second id seen ...".
 */
export function normalize(journal) {
  const ids = new Map();
  const name = (v) => { if (!ids.has(v)) ids.set(v, `#${ids.size + 1}`); return ids.get(v); };
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !['t', 'at', 'wall', 'pid', 'ms'].includes(k)).map(([k, x]) => [k, clean(x)]));
    if (typeof v === 'string') return v.replace(/\b(el|id|prj|inst|run)_[0-9a-f]{8,}\b/g, name).replace(/\b[a-zA-Z0-9]{3}0{2,}[0-9A-Za-z]{10,13}\b/g, name).replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>').replace(/orgtomo-(test|v3|home)-[A-Za-z0-9]+/g, '<tmp>');
    return v;
  };
  return journal.map(clean);
}
