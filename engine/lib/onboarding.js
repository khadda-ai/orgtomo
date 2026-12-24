// Onboarding: the questions a new project has to answer, the check of the
// answers, and the first reading of its orgs.
//
// The wizard in the panel is this module with a screen in front of it. It
// writes configuration only through setup() and setConfigValue(), so every
// value passes the same validation as a hand-edited file.
//
// What it never does:
//   - ask for a password, a token or a login link, or start a login. A person
//     logs in with the Salesforce CLI; Orgtomo only names the alias.
//   - contact an org while an answer is missing or an identity is not clear.
//     It says exactly what to fix, and stops.
//   - go on to the next org when one org did not answer as the org it was
//     said to be.
import path from 'node:path';
import { loadConfig, loadDefault, validateConfig, setConfigValue, ROLES, DEPLOY_TOOLS, CONFIG_FILES, isProduction } from './config.js';
import { setup } from './setup.js';
import { sync } from './sync.js';
import { layout } from './paths.js';
import { HOST_IDS, BASE_HOST } from './hosts/index.js';
import { LANGS, LANGUAGES } from './i18n/index.js';
import { refreshSnapshot, inventory, currentSnapshot } from './snapshots.js';
import { graphSummary } from './graph/query.js';
import { productionAccess } from './binding.js';
import { hasStore } from './store.js';
import { S } from './graph/semantics.js';
import { isDemo } from './demo.js';
import { exists, merge, fail } from './util.js';

/** What a budget can limit for one ticket (pipeline.yaml: budget.per_ticket). Empty means: no limit. */
export const BUDGET_KEYS = ['sf_calls', 'browser_seconds', 'tokens'];
export const AUTONOMY = ['low', 'medium', 'high'];
/** The steps of the wizard, in order, with the fields of each. `required` fields must be answered before anything is written. */
export const STEPS = [
  { id: 'project', fields: [{ id: 'project.name', required: true }] },
  { id: 'orgs', fields: [{ id: 'orgs', required: true, each: ['name', 'alias', 'role', 'host'] }] },
  { id: 'pipeline', fields: [{ id: 'pipeline.build_org', required: true }, { id: 'pipeline.targets', required: false, each: ['org', 'tool', 'retest'] }, { id: 'pipeline.autonomy', required: false }] },
  { id: 'version', fields: [{ id: 'api_version', required: false }] },
  { id: 'host', fields: [{ id: 'hosts', required: true }] },
  { id: 'conventions', fields: [{ id: 'conventions.author', required: false }, { id: 'conventions.change_line_required', required: false }, { id: 'conventions.class_header_required', required: false }] },
  { id: 'language', fields: [{ id: 'language', required: true }] },
  { id: 'budget', fields: BUDGET_KEYS.map((k) => ({ id: `budget.${k}`, required: false })) },
  { id: 'first_sync', fields: [{ id: 'first_sync.orgs', required: false }] },
];

/** Names of answers that would carry a credential. ("tokens" as a budget limit is a number of tokens, not a token.) */
const SECRET_KEY = /^(pass(word|wd|phrase)?|.*[_-]?token|secret.*|.*[_-]secret|(sfdx[_-]?)?auth[_-]?url|session([_-]?id)?|private[_-]?key|api[_-]?key|credentials?|login[_-]?(url|link))$/i;
const ORG_NAME = /^[a-z][a-z0-9_-]*$/;
const text = (v) => String(v ?? '').trim();
const empty = (v) => v === undefined || v === null || text(v) === '';

/** Every key of an answer, at any depth, as a dotted path. */
function keysOf(node, prefix = '', out = []) {
  if (Array.isArray(node)) node.forEach((n, i) => keysOf(n, `${prefix}[${i}]`, out));
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) { out.push(prefix ? `${prefix}.${k}` : k); keysOf(v, prefix ? `${prefix}.${k}` : k, out); }
  return out;
}

/**
 * Check the answers of the wizard. Nothing is written and no org is contacted.
 * @param {object} answers { project: {name}, orgs: [{name, alias, role, host?}], pipeline: {build_org, targets?: [{org, tool, retest?}], autonomy?}, api_version?, hosts: [id], conventions?, language, budget?, first_sync?: {orgs: [name]} }
 * @returns {{ok: boolean, problems: {step: string, field: string, code: 'missing'|'invalid'|'ambiguous_identity'|'credential', fix: string}[]}}
 */
export function checkAnswers(answers) {
  const a = answers && typeof answers === 'object' ? answers : {};
  const problems = [];
  const add = (step, field, code, fix) => problems.push({ step, field, code, fix });

  // Orgtomo never takes a credential. An answer that carries one is refused as a whole.
  for (const k of keysOf(a)) if (SECRET_KEY.test(k.split('.').pop().replace(/\[\d+\]$/, ''))) add('orgs', k, 'credential', `Remove "${k}". Orgtomo never takes a password or a token and never logs in for you. Log in yourself with the Salesforce CLI (sf org login web --alias <alias>) and give Orgtomo only the alias.`);

  if (empty(a.project?.name)) add('project', 'project.name', 'missing', 'Give the project a name. It is a label for people; it is never used to find an org.');

  const orgs = Array.isArray(a.orgs) ? a.orgs : [];
  if (!orgs.length) add('orgs', 'orgs', 'missing', 'Add at least one org: its name in this project, the alias the Salesforce CLI knows it by (see: sf org list) and its role.');
  orgs.forEach((o, i) => {
    const at = `orgs[${i}]`;
    if (empty(o?.name)) add('orgs', `${at}.name`, 'missing', 'Give this org a short name, for example dev or uat.');
    else if (!ORG_NAME.test(text(o.name))) add('orgs', `${at}.name`, 'invalid', `"${text(o.name)}" cannot be an org name. Use lowercase letters, digits, - or _, and start with a letter.`);
    if (empty(o?.alias)) add('orgs', `${at}.alias`, 'missing', `Give the alias the Salesforce CLI knows ${empty(o?.name) ? 'this org' : `"${text(o.name)}"`} by (see: sf org list).`);
    if (empty(o?.role)) add('orgs', `${at}.role`, 'missing', `Say what ${empty(o?.name) ? 'this org' : `"${text(o.name)}"`} is: build (the sandbox the team builds in), test (a sandbox a person deploys to), reference (read only) or production (a person deploys; Orgtomo does not connect to it).`);
    else if (!ROLES.includes(text(o.role))) add('orgs', `${at}.role`, 'invalid', `"${text(o.role)}" is not a role. Use one of: ${ROLES.join(', ')}.`);
  });
  const named = orgs.filter((o) => !empty(o?.name));
  // One name, one alias, one address: otherwise it is not clear which org an action would reach.
  const groups = (pick) => { const by = new Map(); for (const o of named) { const v = text(pick(o)); if (v) by.set(v, [...(by.get(v) || []), text(o.name)]); } return [...by].filter(([, names]) => names.length > 1); };
  for (const [name, list] of groups((o) => o.name)) add('orgs', 'orgs', 'ambiguous_identity', `The org name "${name}" is used ${list.length} times. Give every org its own name.`);
  for (const [alias, list] of groups((o) => o.alias)) add('orgs', 'orgs', 'ambiguous_identity', `The alias "${alias}" is given to ${list.join(' and ')}. One alias is one org: with two names on it, it is not clear which rules apply. Give every org its own alias (see: sf org list).`);
  for (const [host, list] of groups((o) => o.host)) add('orgs', 'orgs', 'ambiguous_identity', `The address "${host}" is given to ${list.join(' and ')}. One address is one org. Correct the one that is wrong, or leave it empty.`);
  for (const o of named) { const other = named.find((x) => x !== o && text(x.name) === text(o.alias)); if (other) add('orgs', 'orgs', 'ambiguous_identity', `The alias of "${text(o.name)}" is "${text(o.alias)}", which is also the name of another org of this project. Rename one of them, so that "${text(o.alias)}" means one org only.`); }

  const builds = named.filter((o) => text(o.role) === 'build').map((o) => text(o.name));
  if (named.length && builds.length === 0) add('orgs', 'orgs', 'missing', 'Give one org the role build: the sandbox the team builds and tests in first.');
  if (builds.length > 1) add('orgs', 'orgs', 'ambiguous_identity', `${builds.join(' and ')} both have the role build. The team builds in one sandbox. Give the others the role test or reference.`);
  const p = a.pipeline || {};
  const names = named.map((o) => text(o.name));
  if (empty(p.build_org)) { if (builds.length !== 1) add('pipeline', 'pipeline.build_org', 'missing', 'Say which org the team builds in.'); }
  else if (!names.includes(text(p.build_org))) add('pipeline', 'pipeline.build_org', 'invalid', `The build org "${text(p.build_org)}" is not one of the orgs of this project (${names.join(', ') || 'none yet'}).`);
  else if (named.find((o) => text(o.name) === text(p.build_org))?.role !== 'build') add('pipeline', 'pipeline.build_org', 'invalid', `"${text(p.build_org)}" does not have the role build. Only a build sandbox takes changes from the team; every other org is deployed to by a person.`);
  (Array.isArray(p.targets) ? p.targets : []).forEach((t, i) => {
    const at = `pipeline.targets[${i}]`;
    if (empty(t?.org)) add('pipeline', `${at}.org`, 'missing', 'Say which org this step of the pipeline deploys to.');
    else if (!names.includes(text(t.org))) add('pipeline', `${at}.org`, 'invalid', `The target "${text(t.org)}" is not one of the orgs of this project (${names.join(', ') || 'none yet'}).`);
    else if (builds.includes(text(t.org))) add('pipeline', `${at}.org`, 'invalid', `"${text(t.org)}" is the build org. A target is an org a person deploys to after the build.`);
    if (empty(t?.tool)) add('pipeline', `${at}.tool`, 'missing', `Say how a person deploys to "${text(t?.org)}": ${DEPLOY_TOOLS.join(', ')}.`);
    else if (!DEPLOY_TOOLS.includes(text(t.tool))) add('pipeline', `${at}.tool`, 'invalid', `"${text(t.tool)}" is not a way to deploy that Orgtomo writes instructions for. Use one of: ${DEPLOY_TOOLS.join(', ')}.`);
  });
  if (!empty(p.autonomy) && !AUTONOMY.includes(text(p.autonomy))) add('pipeline', 'pipeline.autonomy', 'invalid', `"${text(p.autonomy)}" is not a level. Use one of: ${AUTONOMY.join(', ')}.`);
  if (!empty(a.api_version) && !/^[0-9]{2,3}\.0$/.test(text(a.api_version))) add('version', 'api_version', 'invalid', `"${text(a.api_version)}" is not an API version. Write it like 62.0, or leave it empty to use the version of the source project.`);
  const hosts = Array.isArray(a.hosts) ? a.hosts : [];
  if (!hosts.length) add('host', 'hosts', 'missing', `Say which coding tool you work in: ${HOST_IDS.join(', ')}.`);
  for (const h of hosts) if (!HOST_IDS.includes(text(h))) add('host', 'hosts', 'invalid', `"${text(h)}" is not a coding tool Orgtomo writes files for. Use: ${HOST_IDS.join(', ')}.`);
  if (hosts.length && !hosts.map(text).includes(BASE_HOST)) add('host', 'hosts', 'invalid', `Keep ${BASE_HOST} in the list. The other tools are added to it.`);
  if (empty(a.language)) add('language', 'language', 'missing', `Choose the language of the panel: ${LANGS.map((l) => `${l} (${LANGUAGES[l].name})`).join(', ')}.`);
  else if (!LANGS.includes(text(a.language))) add('language', 'language', 'invalid', `"${text(a.language)}" is not a language of the panel. Use one of: ${LANGS.join(', ')}.`);
  for (const k of BUDGET_KEYS) { const v = a.budget?.[k]; if (!empty(v) && !(/^[0-9]+$/.test(text(v)) && Number.isInteger(Number(v)))) add('budget', `budget.${k}`, 'invalid', `The limit "${k}" must be a whole number, or empty for no limit. "${text(v)}" is neither.`); }
  for (const o of a.first_sync?.orgs || []) {
    const hit = named.find((x) => text(x.name) === text(o));
    if (!hit) add('first_sync', 'first_sync.orgs', 'invalid', `"${text(o)}" is not one of the orgs of this project.`);
    else if (text(hit.role) === 'production') add('first_sync', 'first_sync.orgs', 'invalid', `"${text(o)}" is production. Production is not connected, so it is not read. Take it out of the first reading.`);
  }
  // the engine's own rules, on the configuration these answers would give
  if (!problems.length) for (const e of validateConfig(candidate(a)).errors) add('pipeline', 'config', 'invalid', e);
  return { ok: problems.length === 0, problems };
}

/** The configuration files the answers stand for (only the keys the wizard owns). */
export function toConfig(answers) {
  const a = answers;
  const orgs = Object.fromEntries(a.orgs.map((o) => [text(o.name), { alias: text(o.alias), role: text(o.role), host: text(o.host), ...(text(o.role) === 'production' ? {} : { data_write: o.data_write !== false }) }]));
  const names = Object.keys(orgs);
  const build = text(a.pipeline?.build_org) || names.find((n) => orgs[n].role === 'build');
  const targets = (a.pipeline?.targets || []).map((t) => ({ org: text(t.org), tool: text(t.tool), retest: Boolean(t.retest) && orgs[text(t.org)]?.role !== 'production' }));
  const budget = Object.fromEntries(BUDGET_KEYS.map((k) => [k, empty(a.budget?.[k]) ? '' : Number(a.budget[k])]));
  return {
    orgs: { company: text(a.project.name), orgs },
    pipeline: { build_org: build, brain_base: names.find((n) => orgs[n].role === 'test') || build, drift_check: names.filter((n) => orgs[n].role === 'production'), targets, ...(empty(a.api_version) ? {} : { api_version: text(a.api_version) }), ...(empty(a.pipeline?.autonomy) ? {} : { autonomy: text(a.pipeline.autonomy) }), budget: { per_ticket: budget } },
    features: { hosts: a.hosts.map(text), language: { default: text(a.language) } },
    conventions: { comments: { ...(empty(a.conventions?.author) ? {} : { author: text(a.conventions.author) }), ...(a.conventions?.change_line_required === undefined ? {} : { change_line_required: Boolean(a.conventions.change_line_required) }), ...(a.conventions?.class_header_required === undefined ? {} : { class_header_required: Boolean(a.conventions.class_header_required) }) } },
  };
}
const candidate = (answers) => { const c = toConfig(answers); return Object.fromEntries(CONFIG_FILES.map((n) => [n, n === 'orgs' ? c.orgs : merge(loadDefault(n), c[n] || {})])); };

/**
 * What applying the answers will write, and what the first reading will read. Nothing happens here.
 * @returns {{writes: string[], reads: object[], never: string[], skipped: object[]}}
 */
export function previewOnboarding(root, answers) {
  const check = checkAnswers(answers);
  if (!check.ok) return { ok: false, problems: check.problems, writes: [], reads: [], never: [], skipped: [] };
  const c = toConfig(answers);
  const types = loadDefault('pipeline').brain.types;
  const first = (answers.first_sync?.orgs || []).map(text);
  return {
    ok: true, problems: [],
    writes: [...['orgs', 'pipeline', 'features', 'conventions'].map((f) => `orgtomo.config/${f}.yaml`), ...Object.keys(c.orgs.orgs).map((n) => `source/${n}/ (an empty source project, if it is not there yet)`), 'vault/ (notes for people)', '.orgtomo/ (the state of the engine)', 'the files of your coding tool (agents, skills, rules)'],
    reads: first.map((n) => ({ org: n, alias: c.orgs.orgs[n].alias, what: ['which org answers (its id, whether it is a sandbox, the user of the CLI login)', `metadata of ${types.length} types, as files`, 'which version of each flow is active'] })),
    never: ['record values', 'passwords, tokens or login links', 'anything in an org that is not named above'],
    skipped: Object.entries(c.orgs.orgs).filter(([n, o]) => o.role === 'production' || !first.includes(n)).map(([n, o]) => ({ org: n, why: o.role === 'production' ? 'production is not connected' : 'not chosen for the first reading' })),
  };
}

/**
 * Write the answers into the configuration of a workspace. A new folder is set up; an existing workspace is changed
 * value by value. With a problem in the answers nothing is written and no org is contacted.
 * @returns {{workspace: string, created: boolean, saved: string[], project: string|null}}
 */
export function applyOnboarding(root, answers) {
  const check = checkAnswers(answers);
  if (!check.ok) fail(`Not saved. Fix this first:\n- ${check.problems.map((p) => p.fix).join('\n- ')}`, 'ONBOARDING_INCOMPLETE');
  if (exists(layout(root).config) && isDemo(root)) fail('This is a demo project. Its orgs are simulated and cannot be replaced by real ones. Set up your own project in another folder.', 'DEMO_ONLY');
  const c = toConfig(answers);
  if (!exists(path.join(layout(root).config, 'orgs.yaml'))) {
    const made = setup(root, { answers: c });
    if (made.errors.length) fail(`Not saved:\n- ${made.errors.join('\n- ')}`, 'BAD_CONFIG');
    return { workspace: root, created: true, saved: made.created, project: made.project };
  }
  // An existing workspace: every org of the old and of the new list is known while the pipeline is changed, so that no single step is invalid.
  const before = loadConfig(root);
  const saved = [];
  const set = (file, dotted, value) => {
    try { setConfigValue(root, file, dotted, value); } catch (e) { fail(`${file}.yaml: ${dotted} was not saved. ${e.message}${saved.length ? ` Saved before it: ${saved.join(', ')}.` : ''} Make this change in two steps, or edit the file under orgtomo.config/.`, e.code || 'BAD_CONFIG'); }
    saved.push(`${file}.yaml: ${dotted}`);
  };
  const between = { ...(before.orgs.orgs || {}), ...c.orgs.orgs };
  // the org the team builds in today keeps its role until the pipeline points at the new one
  if (between[before.pipeline.build_org]) between[before.pipeline.build_org] = { ...between[before.pipeline.build_org], role: 'build' };
  set('orgs', 'orgs', between);
  set('orgs', 'company', c.orgs.company);
  set('pipeline', 'targets', []);
  set('pipeline', 'drift_check', []);
  set('pipeline', 'build_org', c.pipeline.build_org);
  set('pipeline', 'brain_base', c.pipeline.brain_base);
  set('pipeline', 'targets', c.pipeline.targets);
  set('pipeline', 'drift_check', c.pipeline.drift_check);
  if (c.pipeline.api_version) set('pipeline', 'api_version', c.pipeline.api_version);
  if (c.pipeline.autonomy) set('pipeline', 'autonomy', c.pipeline.autonomy);
  for (const k of BUDGET_KEYS) set('pipeline', `budget.per_ticket.${k}`, c.pipeline.budget.per_ticket[k]);
  set('orgs', 'orgs', c.orgs.orgs);
  set('features', 'hosts', c.features.hosts);
  set('features', 'language.default', c.features.language.default);
  for (const [k, v] of Object.entries(c.conventions.comments)) set('conventions', `comments.${k}`, v);
  const cfg = loadConfig(root);
  sync(root, cfg);
  return { workspace: root, created: false, saved, project: null };
}

/**
 * What Orgtomo can see of each org, what it left out and what the org did not hand out, from the current snapshots.
 *   visible      a kind of metadata that was listed and read, with the numbers
 *   skipped      left out on purpose: by the configuration, or because the org is not connected
 *   restricted   the org refused it to the connected user
 *   failed       could not be read for another reason. It is not known what is there.
 * @returns {{orgs: {org: string, state: string, snapshot: string|null, verified_at: string|null, visible: object[], skipped: object[], restricted: object[], failed: object[]}[]}}
 */
export function syncReport(root) {
  const cfg = loadConfig(root);
  const orgs = Object.entries(cfg.orgs.orgs || {}).map(([name, o]) => {
    const base = { org: name, role: o.role, snapshot: null, verified_at: null, visible: [], skipped: [], restricted: [], failed: [] };
    if (isProduction(o) && productionAccess(cfg) === 'disconnected') return { ...base, state: 'not_connected', skipped: [{ area: 'the whole org', why: 'Production is not connected. Orgtomo does not contact it; a person checks it by hand.' }] };
    const snap = hasStore(root) ? currentSnapshot(root, name) : null;
    if (!snap) return { ...base, state: 'never_read' };
    const inv = inventory(root, name);
    const out = { ...base, state: inv.complete ? 'read' : 'read_with_gaps', snapshot: snap.id, verified_at: snap.verified_at };
    for (const t of inv.types) {
      if (['complete', 'partial'].includes(t.status)) out.visible.push({ type: t.type, listed: t.visible, read: t.retrieved, complete: t.status === 'complete' });
      if (t.status === 'denied') out.restricted.push({ area: t.type, why: t.reason || 'The org refused this kind of metadata to the connected user.' });
      if (['not_supported', 'not_scanned'].includes(t.status)) out.skipped.push({ area: t.type, why: t.reason || (t.status === 'not_supported' ? 'This org does not offer this kind of metadata.' : 'Switched off in the configuration.') });
      if (t.status === 'failed') out.failed.push({ area: t.type, why: t.reason || 'The read failed.' });
      for (const g of t.gaps || []) {
        const area = `${t.type}: ${g.folder || g.kind}`;
        if (g.kind === 'denied') out.restricted.push({ area, why: g.reason || 'The org refused it.' });
        else if (g.kind === 'out_of_scope') out.skipped.push({ area, why: g.reason || 'Left out by the configuration.' });
        else out.failed.push({ area, why: g.reason || 'The read failed.' });
      }
    }
    // kinds of metadata the configuration does not ask for: the map says so itself
    try { for (const c of graphSummary(root, name, { snapshot: 'head' }).coverage) if (c.semantic === S.NOT_SCANNED && !out.skipped.some((x) => x.area === c.type)) out.skipped.push({ area: c.type, why: c.note || 'Not asked for in the configuration (pipeline.yaml: brain.types).' }); } catch { /* no map of this snapshot: the inventory above stands */ }
    return out;
  });
  return { orgs };
}

/**
 * Read the chosen orgs for the first time, one after the other. An org that does not answer as the org it was said to
 * be stops the reading: the orgs after it are not contacted, and the answer says what to fix.
 * @param {string[]} orgNames names of orgs of this project (never production)
 * @returns {{read: object[], stopped: object|null, not_contacted: string[], report: object}}
 */
export function firstSync(root, orgNames) {
  const cfg = loadConfig(root);
  const { errors } = validateConfig(cfg);
  if (errors.length) fail(`Nothing was read. The configuration has problems:\n- ${errors.join('\n- ')}`, 'BAD_CONFIG');
  const want = [...new Set((orgNames || []).map(text).filter(Boolean))];
  for (const n of want) {
    const o = cfg.orgs.orgs?.[n] || fail(`"${n}" is not one of the orgs of this project. Nothing was read.`, 'UNKNOWN_ORG');
    if (isProduction({ name: n, ...o })) fail(`"${n}" is production. Production is not connected, so it is not read. Nothing was read.`, 'PRODUCTION_DISCONNECTED');
  }
  const read = [];
  let stopped = null;
  const left = [...want];
  while (left.length && !stopped) {
    const name = left.shift();
    const r = refreshSnapshot(root, cfg, name);
    if (r.status === 'hold') stopped = { org: name, code: r.code, why: r.reason, fix: fixFor(r.code, name, cfg.orgs.orgs[name].alias, r.next) };
    else read.push({ org: name, status: r.status, snapshot: r.snapshot?.id || r.head?.id || null, reason: r.reason || null });
  }
  return { read, stopped, not_contacted: stopped ? left : [], report: syncReport(root) };
}
const fixFor = (code, name, alias, next) => ({
  ROLE_MISMATCH: `"${name}" says it is not a sandbox. If it is production, give it the role production in orgs.yaml (Orgtomo then does not connect to it). If the alias "${alias}" points at the wrong org, correct the alias.`,
  ORG_CHANGED: next || `A person confirms which org "${name}" is now: orgtomo human org-changed ${name}`,
  ORG_UNREACHABLE: `Log in to "${name}" yourself with the Salesforce CLI (sf org login web --alias ${alias}), then read it again. Orgtomo does not log in for you.`,
  AMBIGUOUS_ALIAS: `Give "${name}" an alias of its own in orgs.yaml.`,
}[code] || `Check "${name}" yourself (orgtomo org verify ${name}), then read it again.`);
