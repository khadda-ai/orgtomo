// Journeys: a versioned list of steps a browser can replay.
//
// A journey says which controls are used (by role, name and scope), what must
// be true before and after each step, which steps change the org, how the
// engine can see from the server whether such a step happened, and which saved
// values make the journey a pass. It holds no element ids and no positions, so
// it replays after the page was drawn again.
//
// A journey is pinned when it is first used: its id, version and digest go
// into the workspace store together with the text. The same id and version
// with another text is refused; a change needs a new version.
//
// Two digests are kept:
//   digest             the whole journey
//   assertion digest   everything except the names used to find controls
// A repair of a locator (a "heal") may change names and scopes of step
// targets only. Whatever decides pass or fail (values typed, effects, how they
// are observed, the read-back, the assertions) must stay byte for byte the
// same, and a repaired locator may not be weaker than the old one.
import fs from 'node:fs';
import { validateContract } from '../schema.js';
import { assertInside } from '../scope.js';
import { hasStore } from '../store.js';
import { browserDb } from './identity.js';
import { locatorProblems, bindLocator, weakerThan, describe } from './locator.js';
import { scanText, describeFindings } from '../guards/data.js';
import { sha256, nowIso, fail } from '../util.js';

export const PARAM_TYPES = ['id', 'text', 'choice', 'int'];
const ID = /^[a-zA-Z0-9]{15,18}$/;
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_.]*)\}/g;
/** Names that usually save, send or delete. A click on one of them must be declared as an effect. */
const COMMITS = /^(save|finish|submit|delete|send|approve|reject|convert|confirm|post|complete)\b/i;
const CONDITIONS = ['visible', 'gone', 'focused', 'value'];

const canonicalJson = (v) => (Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
/** Digest of the whole journey. */
export const digestOf = (j) => sha256(canonicalJson(j));
/** Digest of everything that is not a step target: what a locator repair must leave alone. */
export const assertionDigestOf = (j) => sha256(canonicalJson({ ...j, version: 0, steps: (j.steps || []).map(({ locator, ...rest }) => ({ ...rest, has_locator: Boolean(locator) })) }));

const placeholders = (text) => [...String(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]);

/** Check a SELECT a journey wants the engine to run: bounded, returns ids, and only ids are filled in. */
function soqlProblems(soql, at, known) {
  const out = [];
  const q = String(soql || '').trim();
  if (!/^select\s/i.test(q) || /;/.test(q)) out.push(`${at}: must be one SELECT statement`);
  if (!/\blimit\s+\d+/i.test(q)) out.push(`${at}: needs a LIMIT`);
  if (!/^select\s+id\b/i.test(q)) out.push(`${at}: must select Id first, so that rows can be told apart`);
  for (const p of placeholders(q)) {
    const t = known.get(p);
    if (!t) out.push(`${at}: {${p}} is not a parameter or a captured id`);
    else if (t !== 'id' && t !== 'int') out.push(`${at}: only ids and whole numbers may be filled into a query ({${p}} is ${t})`);
  }
  return out;
}

/**
 * Check a journey. The schema checks the shape; the rest checks what a schema
 * cannot say.
 * @returns {string[]} problems in plain words (empty: the journey is valid)
 */
export function journeyProblems(j) {
  const errors = validateContract(j, 'journey');
  if (errors.length) return errors;
  const out = [];
  const known = new Map();
  for (const [name, def] of Object.entries(j.params || {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) out.push(`params.${name}: a parameter name is letters, digits and _`);
    if (!def || !PARAM_TYPES.includes(def.type)) out.push(`params.${name}.type: must be one of ${PARAM_TYPES.join(', ')}`);
    if (def?.type === 'choice' && !(Array.isArray(def.values) && def.values.length && def.values.every((v) => typeof v === 'string'))) out.push(`params.${name}.values: a choice needs its allowed values`);
    known.set(name, def?.type);
  }
  const text = (value, at) => { for (const p of placeholders(value)) if (!known.has(p)) out.push(`${at}: {${p}} is not a parameter${p.startsWith('new.') ? ' or an id captured by an earlier step' : ''}`); };
  const idRef = (value, at) => { const ps = placeholders(value); if (ps.length) { if (String(value) !== `{${ps[0]}}` || known.get(ps[0]) !== 'id') out.push(`${at}: must be one id parameter, for example "{caseId}"`); } else if (!ID.test(String(value))) out.push(`${at}: must be a record id or an id parameter`); };
  const locator = (l, at, opts) => { out.push(...locatorProblems(l, { at, ...opts })); for (let x = l; x; x = x.scope) if (x.name !== undefined) text(x.name, `${at}.name`); };
  const conditions = (list, at) => (list || []).forEach((c, i) => {
    const keys = Object.keys(c);
    if (keys.length !== 1 || !CONDITIONS.includes(keys[0])) { out.push(`${at}[${i}]: a condition is exactly one of ${CONDITIONS.join(', ')}`); return; }
    if (keys[0] === 'value') { locator(c.value.locator, `${at}[${i}].value.locator`); text(c.value.equals, `${at}[${i}].value.equals`); } else locator(c[keys[0]], `${at}[${i}].${keys[0]}`, { target: keys[0] !== 'visible' && keys[0] !== 'gone' });
  });
  const assertion = (a, at, fields) => {
    if (!fields.includes(a.field)) out.push(`${at}: ${a.field} is not among the fields that are read`);
    if (['equals', 'not_equals', 'contains', 'not_contains', 'in'].includes(a.operator) && a.expected === undefined) out.push(`${at}: ${a.operator} needs an expected value`);
    if (a.operator === 'in' && !Array.isArray(a.expected)) out.push(`${at}: "in" needs a list of expected values`);
    if (typeof a.expected === 'string') text(a.expected, `${at}.expected`);
  };

  idRef(j.start.id, 'start.id');
  for (const [i, r] of (j.requires || []).entries()) {
    const v = r.active_version;
    const ok = Number.isInteger(v) ? v > 0 : typeof v === 'string' && placeholders(v).length === 1 && v === `{${placeholders(v)[0]}}` && known.get(placeholders(v)[0]) === 'int';
    if (!ok) out.push(`requires[${i}].active_version: must be a version number or one whole-number parameter`);
  }

  const seen = new Set();
  let effects = 0;
  for (const [i, s] of j.steps.entries()) {
    const at = `steps[${i}] (${s.id})`;
    if (seen.has(s.id)) out.push(`${at}: the step id is used twice`);
    seen.add(s.id);
    const needsLocator = ['click', 'fill', 'select', 'focus', 'absent'].includes(s.action);
    if (needsLocator && !s.locator) out.push(`${at}: ${s.action} needs a locator`);
    if (!needsLocator && s.locator) out.push(`${at}: ${s.action} takes no locator; say where the focus must be with a "focused" condition`);
    if (s.locator) locator(s.locator, `${at}.locator`);
    if (['fill', 'select', 'type'].includes(s.action) && typeof s.value !== 'string') out.push(`${at}: ${s.action} needs a value`);
    if (!['fill', 'select', 'type'].includes(s.action) && s.value !== undefined) out.push(`${at}: ${s.action} takes no value`);
    if (s.action === 'press' && !s.key) out.push(`${at}: press needs a key`);
    if (s.action !== 'press' && s.key) out.push(`${at}: only press takes a key`);
    if (s.value !== undefined) text(s.value, `${at}.value`);
    conditions(s.pre, `${at}.pre`);
    conditions(s.post, `${at}.post`);
    const focusedPre = (s.pre || []).some((c) => c.focused);
    if (s.action === 'type' && !focusedPre) out.push(`${at}: typing goes to the control that has the focus, so the step needs a "focused" condition in pre`);
    if (s.action === 'expect' && !(s.pre || []).length && !(s.post || []).length) out.push(`${at}: expect needs at least one condition`);
    if (s.effect) {
      effects += 1;
      if (!['click', 'press'].includes(s.action)) out.push(`${at}: only a click or a key press can be an effect`);
      if (s.action === 'press' && !focusedPre) out.push(`${at}: a key press that changes the org needs a "focused" condition in pre, so that it is known which control gets the key`);
      if (s.action === 'press' && !['Enter', 'Space'].includes(s.key)) out.push(`${at}: only Enter or Space can activate a control`);
      const o = s.effect.observe;
      if (!o.record && !(o.children || []).length) out.push(`${at}.effect.observe: say how the engine can see from the server that this happened (record or children)`);
      if (o.record) { idRef(o.record.id, `${at}.effect.observe.record.id`); o.record.committed_when.forEach((a, n) => { assertion(a, `${at}.effect.observe.record.committed_when[${n}]`, o.record.fields); if (['changed', 'unchanged'].includes(a.operator)) out.push(`${at}.effect.observe.record.committed_when[${n}]: use a comparison with a value here`); }); }
      for (const [n, c] of (o.children || []).entries()) { out.push(...soqlProblems(c.soql, `${at}.effect.observe.children[${n}].soql`, known)); known.set(`new.${c.name}`, 'id'); }
      if (o.async) out.push(...soqlProblems(o.async.soql, `${at}.effect.observe.async.soql`, known));
    } else {
      const name = s.locator?.name || (s.pre || []).find((c) => c.focused)?.focused?.name || '';
      const activates = s.action === 'click' || (s.action === 'press' && ['Enter', 'Space'].includes(s.key));
      if (activates && COMMITS.test(name)) out.push(`${at}: "${name}" looks like a control that changes the org. Declare the step as an effect and say how its result is observed`);
    }
  }
  if (j.mutates && !effects) out.push('mutates is true, but no step is declared as an effect');
  if (!j.mutates && effects) out.push('mutates is false, but a step is declared as an effect');
  if (!j.mutates && j.steps.some((s) => ['fill', 'select', 'type'].includes(s.action))) out.push('mutates is false, but a step types or selects a value');

  idRef(j.readback.id, 'readback.id');
  if (j.readback.as === 'persona' && !j.persona) out.push('readback.as is "persona", but the journey names no persona');
  if (j.readback.before && placeholders(j.readback.id).some((p) => p.startsWith('new.'))) out.push('readback.before is true, but the record is created by the journey, so there is nothing to read before');
  j.assertions.forEach((a, i) => {
    assertion(a, `assertions[${i}]`, j.readback.fields);
    if (['changed', 'unchanged'].includes(a.operator) && !j.readback.before) out.push(`assertions[${i}]: ${a.operator} needs readback.before: true`);
  });
  const names = new Set();
  for (const [i, r] of (j.related || []).entries()) {
    if (names.has(r.name)) out.push(`related[${i}]: the name ${r.name} is used twice`);
    names.add(r.name);
    if ((r.count === undefined) === (r.delta === undefined)) out.push(`related[${i}]: give exactly one of count (rows expected at the end) or delta (new rows expected)`);
    out.push(...soqlProblems(r.soql, `related[${i}].soql`, known));
  }
  return out;
}

/** Stop with a readable message when a journey is not valid. */
export function assertJourney(j) {
  const problems = journeyProblems(j);
  if (problems.length) fail(`The journey is not valid:\n- ${problems.join('\n- ')}`, 'BAD_JOURNEY');
  return j;
}

const row = (r) => (r ? { id: r.id, version: Number(r.version), digest: r.digest, assertion_digest: r.assertion_digest, title: r.title, origin: r.origin, healed_from: r.healed_from === null ? null : Number(r.healed_from), heal: r.heal ? JSON.parse(r.heal) : null, registered_at: r.registered_at, registered_by: r.registered_by, body: JSON.parse(r.body) } : null);

/** The pinned text of a journey: the newest version, or the one asked for. */
export function getJourney(root, id, version = null) {
  const s = browserDb(root);
  return row(version ? s.get('SELECT * FROM journeys WHERE id = ? AND version = ?', id, Number(version)) : s.get('SELECT * FROM journeys WHERE id = ? ORDER BY version DESC LIMIT 1', id));
}
export const listJourneys = (root) => (hasStore(root) ? browserDb(root).all('SELECT * FROM journeys ORDER BY id, version').map(row).map(({ body, ...rest }) => ({ ...rest, steps: body.steps.length, effects: body.steps.filter((x) => x.effect).length, mutates: body.mutates, persona: body.persona || null })) : []);

/**
 * Pin a journey in the store. The same id, version and text is fine (nothing
 * changes). The same id and version with another text is refused.
 */
export function registerJourney(root, j, { by = null, origin = 'authored', healedFrom = null, heal = null } = {}) {
  assertJourney(j);
  const s = browserDb(root);
  const digest = digestOf(j);
  return s.tx(() => {
    const have = row(s.get('SELECT * FROM journeys WHERE id = ? AND version = ?', j.id, j.version));
    if (have) {
      if (have.digest !== digest) fail(`Journey ${j.id} version ${j.version} is already pinned with another text. A changed journey needs a new version number.`, 'JOURNEY_CHANGED');
      return have;
    }
    const newest = row(s.get('SELECT * FROM journeys WHERE id = ? ORDER BY version DESC LIMIT 1', j.id));
    if (newest && j.version < newest.version) fail(`Journey ${j.id} already has version ${newest.version}. An older version number cannot be added afterwards.`, 'JOURNEY_CHANGED');
    s.run('INSERT INTO journeys (id, version, digest, assertion_digest, title, origin, healed_from, heal, body, registered_at, registered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      j.id, j.version, digest, assertionDigestOf(j), j.title, origin, healedFrom, heal ? JSON.stringify(heal) : null, JSON.stringify(j), nowIso(), by);
    return row(s.get('SELECT * FROM journeys WHERE id = ? AND version = ?', j.id, j.version));
  });
}

/** Read a journey file of the workspace (JSON). */
export function readJourneyFile(root, file) {
  const abs = assertInside(root, String(file), 'journey file');
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) fail(`Journey file not found: ${file}`, 'NOT_FOUND');
  try { return JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return fail(`${file} is not valid JSON.`, 'BAD_JSON'); }
}

/**
 * Check the values given for the parameters of a journey and return a
 * function that fills {placeholders}.
 * @param {object} j journey
 * @param {Record<string, unknown>} given
 * @param {object} safety the data rules (typed text passes the data guard: allowed test addresses and numbers only)
 */
export function bindParams(j, given = {}, safety = {}) {
  const values = {};
  const problems = [];
  for (const [name, def] of Object.entries(j.params || {})) {
    const v = given[name];
    if (v === undefined || v === null || v === '') { problems.push(`${name}: missing`); continue; }
    if (def.type === 'id' && !ID.test(String(v))) problems.push(`${name}: must be a 15 or 18 character record id`);
    if (def.type === 'int' && !/^\d{1,9}$/.test(String(v))) problems.push(`${name}: must be a whole number`);
    if (def.type === 'choice' && !def.values.includes(String(v))) problems.push(`${name}: must be one of ${def.values.join(', ')}`);
    if (def.type === 'text') {
      if (typeof v !== 'string' || v.length > 255 || /[\r\n{}]/.test(v)) problems.push(`${name}: must be one line of text, at most 255 characters, without braces`);
      else { const hits = scanText(v, safety); if (hits.length) problems.push(`${name}: ${describeFindings(hits)}`); }
    }
    values[name] = def.type === 'int' ? Number(v) : String(v);
  }
  for (const name of Object.keys(given)) if (!(name in (j.params || {}))) problems.push(`${name}: the journey has no such parameter`);
  if (problems.length) fail(`The parameters do not fit the journey:\n- ${problems.join('\n- ')}`, 'BAD_PARAMS');
  return values;
}

/** A function that fills {placeholders} from parameters and captured ids. An unknown name is an error, never an empty text. */
export function filler(values) {
  return (text) => String(text ?? '').replace(PLACEHOLDER, (_, name) => (name in values ? String(values[name]) : fail(`The journey uses {${name}}, which has no value yet.`, 'BAD_JOURNEY')));
}
/** Fill one value that may be a whole placeholder (keeps numbers as numbers). */
export const fillValue = (values, v) => (typeof v !== 'string' ? v : new RegExp(`^${PLACEHOLDER.source}$`).test(v) && v.slice(1, -1) in values ? values[v.slice(1, -1)] : filler(values)(v));
export { bindLocator };

/**
 * Check a proposed repair of locators and, when it is acceptable, pin it as
 * the next version of the journey.
 *
 * A proposal names steps and gives each a new locator. Nothing else can be
 * changed this way. The repair is refused when it would change anything that
 * decides pass or fail, when it weakens a locator, or when it comes from
 * whoever built the change under test.
 * @param {{journey: string, version?: number, steps: Record<string, object>, reason?: string}} proposal
 * @returns {object} the pinned new version
 */
export function applyHeal(root, proposal, { by = null } = {}) {
  if (by === 'builder') fail('Whoever built the change does not repair the journey that checks it.', 'WRONG_ACTOR');
  const base = getJourney(root, String(proposal?.journey || ''), proposal?.version || null) || fail(`No journey ${proposal?.journey} is pinned in this workspace.`, 'NO_JOURNEY');
  const newest = getJourney(root, base.id);
  if (newest.version !== base.version) fail(`Journey ${base.id} has a newer version (${newest.version}). Repair the newest one.`, 'HEAL_REFUSED');
  const extra = Object.keys(proposal).filter((k) => !['journey', 'version', 'steps', 'reason'].includes(k));
  if (extra.length) fail(`A repair may only give new locators for steps. It may not carry: ${extra.join(', ')}.`, 'HEAL_REFUSED');
  const changes = proposal.steps && typeof proposal.steps === 'object' && !Array.isArray(proposal.steps) ? proposal.steps : fail('A repair names the steps and gives each a new locator: { "steps": { "<step id>": { "locator": { ... } } } }', 'HEAL_REFUSED');
  if (!Object.keys(changes).length) fail('The repair changes nothing.', 'HEAL_REFUSED');
  const reasons = [];
  const diff = [];
  const next = structuredClone(base.body);
  for (const [stepId, change] of Object.entries(changes)) {
    const step = next.steps.find((x) => x.id === stepId);
    if (!step) { reasons.push(`${stepId}: the journey has no such step`); continue; }
    const keys = Object.keys(change || {});
    if (keys.length !== 1 || keys[0] !== 'locator') { reasons.push(`${stepId}: only the locator can be repaired (the repair also carries: ${keys.filter((k) => k !== 'locator').join(', ') || 'nothing usable'})`); continue; }
    if (!step.locator) { reasons.push(`${stepId}: this step has no locator`); continue; }
    reasons.push(...locatorProblems(change.locator, { at: `${stepId}.locator` }), ...weakerThan(change.locator, step.locator, `${stepId}.locator`));
    diff.push({ step: stepId, from: describe(step.locator), to: describe(change.locator) });
    step.locator = change.locator;
  }
  next.version = base.version + 1;
  if (!reasons.length && assertionDigestOf(next) !== base.assertion_digest) reasons.push('the repair would change something that decides pass or fail');
  if (!reasons.length) reasons.push(...journeyProblems(next));
  if (reasons.length) fail(`The repair was refused:\n- ${reasons.join('\n- ')}`, 'HEAL_REFUSED');
  return registerJourney(root, next, { by, origin: 'healed', healedFrom: base.version, heal: { reason: String(proposal.reason || '').slice(0, 300), steps: diff } });
}
