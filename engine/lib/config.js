// Loads and validates the workspace configuration. Defaults come from
// spec/defaults; the workspace overrides them. orgs.yaml is never merged with
// defaults because your orgs are yours alone.
import path from 'node:path';
import { parse, parseDocument } from './yaml.js';
import { exists, readText, writeText, merge, fail, matchGlob, OrgtomoError } from './util.js';
import { SPEC_DIR, layout } from './paths.js';
import { shippedCatalogue, resolveModel, effortsFor } from './models.js';
import { hostListProblems, MCP_MODES } from './hosts/index.js';
import { ruleProblems } from './conventions.js';
import { budgetProblems, retentionProblems } from './evals/settings.js';

export const CONFIG_FILES = ['orgs', 'pipeline', 'safety', 'agents', 'features', 'conventions', 'capabilities'];
export const MODELS = ['sonnet', 'opus', 'haiku', 'fable', 'inherit'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const ROLES = ['build', 'test', 'reference', 'production'];
/** What an org name may be. It is typed in commands and is the name of a folder under source/. */
export const ORG_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
/** Two addresses that have nothing in common. A pattern that takes both takes every address. */
const UNRELATED_ADDRESSES = ['a@b.co', 'zz.qq+1@x9-y.example.org'];
/** Does an allowed-address pattern take every address? The data guard matches the same way (guards/data.js). */
export const allowsEveryAddress = (pattern) => UNRELATED_ADDRESSES.every((address) => matchGlob(String(pattern).toLowerCase(), address));
export const DEPLOY_TOOLS = ['blue-canvas', 'change-set', 'git-cli', 'generic'];
export const LOOP_HARD_CAP = 2;
export const PRODUCTION_ACCESS = ['disconnected', 'read-parity', 'masked-read'];
export const CREDENTIAL_ISOLATION = ['shared', 'per-org'];

/** Read one YAML file. A file that cannot be read as YAML is a configuration problem a person can fix, and is said as one. */
const readYaml = (file) => {
  if (!exists(file)) return undefined;
  try { return parse(readText(file)) || {}; } catch (e) { if (e instanceof OrgtomoError) throw e; return fail(`${path.basename(file)} cannot be read as YAML (${String(e.message).split('\n')[0]}). Correct the file; nothing was changed.`, 'BAD_CONFIG'); }
};
export const loadDefault = (name) => readYaml(path.join(SPEC_DIR, 'defaults', `${name}.yaml`));

/**
 * Load the whole configuration of a workspace.
 * @param {string} root workspace root
 */
export function loadConfig(root) {
  const dir = layout(root).config;
  const cfg = {};
  for (const name of CONFIG_FILES) {
    const own = readYaml(path.join(dir, `${name}.yaml`));
    cfg[name] = name === 'orgs' ? own || { orgs: {} } : merge(loadDefault(name), own);
  }
  return cfg;
}

/** Stage machine, gate catalogue and rubric; a workspace copy wins over the shipped one. */
export function loadSpec(root, name) {
  const own = root && path.join(layout(root).config, `${name}.yaml`);
  return readYaml(own && exists(own) ? own : path.join(SPEC_DIR, `${name}.yaml`));
}

export const orgNames = (cfg) => Object.keys(cfg.orgs.orgs || {});
export const org = (cfg, name) => {
  // own entries only: "constructor" and the like are not orgs
  const o = Object.hasOwn(cfg.orgs.orgs || {}, String(name)) ? cfg.orgs.orgs[name] : null;
  return o ? { name, ...o } : fail(`Unknown org "${name}". Known orgs: ${orgNames(cfg).join(', ') || '(none)'}.`, 'UNKNOWN_ORG');
};
/** The org an alias or an org name means. An alias that two orgs share means nothing: the caller gets an error, not the first match. */
export const orgByAlias = (cfg, alias) => {
  const names = orgNames(cfg).filter((n) => cfg.orgs.orgs[n].alias === alias || n === alias);
  if (names.length > 1) fail(`"${alias}" could mean ${names.join(' or ')}. Give every org its own alias in orgs.yaml.`, 'AMBIGUOUS_ALIAS');
  return names.length ? org(cfg, names[0]) : null;
};
export const buildOrg = (cfg) => org(cfg, cfg.pipeline.build_org);
export const isProduction = (o) => o.role === 'production';
/** Agents may create test data here. Never true for production. */
export const canWriteData = (o) => !isProduction(o) && (o.role === 'build' || o.role === 'test') && o.data_write !== false;
/** Agents may deploy metadata here. Only the build org. */
export const canWriteMetadata = (o) => o.role === 'build';

/** Loop limit after applying the hard cap. */
export const loopMax = (cfg) => Math.max(0, Math.min(...[cfg.pipeline.loop?.max, cfg.pipeline.repair?.max].filter((v) => v !== undefined && v !== null && v !== '').map(Number).filter(Number.isFinite), LOOP_HARD_CAP));
/** Stages that need a human approval. Review is always included. */
export const approvalStages = (cfg) => [...new Set([...(cfg.pipeline.approvals?.[cfg.pipeline.autonomy] || []), 'review'])];

export const validModel = (m) => MODELS.includes(m) || /^claude-[a-z0-9.-]+$/.test(String(m));
/** True when two model settings mean the same model ("opus" and the full id it stands for). */
export function sameModel(a, b) {
  const cat = shippedCatalogue();
  return resolveModel(cat, a) === resolveModel(cat, b);
}

/**
 * Check a configuration. Returns { errors, warnings }; errors stop the engine.
 */
export function validateConfig(cfg) {
  const errors = [];
  const warnings = [];
  const orgs = cfg.orgs.orgs || {};
  if (!Object.keys(orgs).length) errors.push('orgs.yaml: no orgs defined.');
  for (const [name, o] of Object.entries(orgs)) {
    if (!ORG_NAME.test(name)) errors.push(name.length > 64 && ORG_NAME.test(name.slice(0, 64)) ? `orgs.yaml: the org name "${name.slice(0, 24)}..." has ${name.length} characters. An org name has 64 at most.` : `orgs.yaml: org name "${name}" must be lowercase letters, digits, - or _.`);
    if (!o.alias) errors.push(`orgs.yaml: ${name} has no sf CLI alias.`);
    if (!ROLES.includes(o.role)) errors.push(`orgs.yaml: ${name}.role must be one of ${ROLES.join(', ')}.`);
    if (o.role === 'production' && (o.data_write === true || o.metadata_write === true)) {
      errors.push(`orgs.yaml: ${name} is production. Production is read-only and cannot be made writable.`);
    }
    if (o.role !== 'build' && o.metadata_write === true) errors.push(`orgs.yaml: ${name}: only the build org accepts metadata from agents; other orgs are deployed by a human.`);
  }
  // One alias, one org. Two org names on one alias would let the rules of the weaker one apply to the other.
  const byAlias = new Map();
  for (const [name, o] of Object.entries(orgs)) if (o.alias) byAlias.set(o.alias, [...(byAlias.get(o.alias) || []), name]);
  for (const [alias, names] of byAlias) if (names.length > 1) errors.push(`orgs.yaml: the alias "${alias}" is used by ${names.join(' and ')}. Every org needs its own alias.`);
  for (const [name, o] of Object.entries(orgs)) if (o.alias && Object.hasOwn(orgs, o.alias) && o.alias !== name) errors.push(`orgs.yaml: the alias of ${name} ("${o.alias}") is also the name of another org. Rename one of them.`);
  const p = cfg.pipeline;
  if (!orgs[p.build_org]) errors.push(`pipeline.yaml: build_org "${p.build_org}" is not in orgs.yaml.`);
  else if (orgs[p.build_org].role !== 'build') errors.push(`pipeline.yaml: build_org "${p.build_org}" must have role build.`);
  if (!orgs[p.brain_base]) errors.push(`pipeline.yaml: brain_base "${p.brain_base}" is not in orgs.yaml.`);
  for (const t of p.targets || []) {
    if (!orgs[t.org]) errors.push(`pipeline.yaml: target "${t.org}" is not in orgs.yaml.`);
    if (!DEPLOY_TOOLS.includes(t.tool)) errors.push(`pipeline.yaml: target ${t.org}: tool must be one of ${DEPLOY_TOOLS.join(', ')}.`);
    if (orgs[t.org]?.role === 'production' && t.retest) warnings.push(`pipeline.yaml: target ${t.org} is production; retest is ignored there (read-only parity check only).`);
  }
  if (Number(p.loop?.max) > LOOP_HARD_CAP) warnings.push(`pipeline.yaml: loop.max ${p.loop.max} is above the hard cap; ${LOOP_HARD_CAP} is used. A ticket gets at most ${LOOP_HARD_CAP} repairs, whatever is configured.`);
  if (p.repair?.max !== undefined && (!Number.isInteger(Number(p.repair.max)) || Number(p.repair.max) < 0 || Number(p.repair.max) > LOOP_HARD_CAP)) errors.push(`pipeline.yaml: repair.max must be 0, 1 or ${LOOP_HARD_CAP}. A project may allow fewer repairs, never more.`);
  if (!['low', 'medium', 'high'].includes(p.autonomy)) errors.push('pipeline.yaml: autonomy must be low, medium or high.');
  // the org map and its snapshots
  const br0 = p.brain || {};
  for (const k of ['flow_versions', 'dependency_witness', 'witness']) if (br0[k] !== undefined && typeof br0[k] !== 'boolean') errors.push(`pipeline.yaml: brain.${k} must be true or false.`);
  if (br0.exclude_folders !== undefined && (!Array.isArray(br0.exclude_folders) || br0.exclude_folders.some((f) => typeof f !== 'string' || !f.trim()))) errors.push('pipeline.yaml: brain.exclude_folders must be a list of folder names or patterns.');
  const sn = br0.snapshots || {};
  if (sn.keep !== undefined && !(Number.isInteger(sn.keep) && sn.keep >= 2)) errors.push('pipeline.yaml: brain.snapshots.keep must be a whole number, 2 or more (the current snapshot and the one before it are always kept).');
  if (sn.race_retries !== undefined && !(Number.isInteger(sn.race_retries) && sn.race_retries >= 0 && sn.race_retries <= 5)) errors.push('pipeline.yaml: brain.snapshots.race_retries must be a whole number from 0 to 5.');
  if (sn.backoff_minutes !== undefined && !(Number(sn.backoff_minutes) >= 1)) errors.push('pipeline.yaml: brain.snapshots.backoff_minutes must be 1 or more.');
  if (br0.dependency_witness === true && (br0.flow_versions === false || (br0.flow_versions === undefined && br0.witness === false))) warnings.push('pipeline.yaml: brain.dependency_witness is on, but asking the org is switched off (brain.flow_versions or brain.witness is false). No dependency query will be sent.');

  const s = cfg.safety;
  if (!['blocked', 'allowlist_only'].includes(s.email_mode)) errors.push('safety.yaml: email_mode must be blocked or allowlist_only.');
  if (!(s.allowed_emails || []).length && !(s.allowed_email_domains || []).length) warnings.push('safety.yaml: no allowed e-mail addresses; agents cannot create any record that has an e-mail.');
  if ((s.allowed_emails || []).some(allowsEveryAddress)) errors.push('safety.yaml: an allow-all e-mail pattern defeats the data guard.');

  const a = cfg.agents.agents || {};
  for (const [name, def] of Object.entries(a)) {
    if (!validModel(def.model)) errors.push(`agents.yaml: ${name}.model "${def.model}" is not valid (${MODELS.join(', ')} or a full claude-... id).`);
    if (!EFFORTS.includes(def.effort)) errors.push(`agents.yaml: ${name}.effort "${def.effort}" must be one of ${EFFORTS.join(', ')}.`);
    if (def.core && def.enabled === false) errors.push(`agents.yaml: ${name} is a core agent and cannot be turned off.`);
  }
  const cat = shippedCatalogue();
  // An alias and the full id it stands for are the same model: compare what they resolve to.
  if (cfg.agents.rules?.reviewer_differs_from_builder && a.reviewer && a.builder && sameModel(a.reviewer.model, a.builder.model) && a.reviewer.model !== 'inherit') {
    errors.push(`agents.yaml: reviewer ("${a.reviewer.model}") and builder ("${a.builder.model}") run on the same model. Pick different models or turn rules.reviewer_differs_from_builder off.`);
  }
  for (const [name, def] of Object.entries(a)) {
    if (!validModel(def.model) || !EFFORTS.includes(def.effort) || def.model === 'inherit') continue;
    const known = (cat.models || []).some((m) => m.id === resolveModel(cat, def.model));
    if (known && !effortsFor(cat, def.model).includes(def.effort)) warnings.push(`agents.yaml: ${name} uses effort "${def.effort}", which ${resolveModel(cat, def.model)} does not offer (it offers ${effortsFor(cat, def.model).join(', ')}).`);
  }
  if (s.production?.access !== undefined && !PRODUCTION_ACCESS.includes(s.production.access)) errors.push(`safety.yaml: production.access must be one of ${PRODUCTION_ACCESS.join(', ')}.`);
  if (s.credentials?.isolation !== undefined && !CREDENTIAL_ISOLATION.includes(s.credentials.isolation)) errors.push(`safety.yaml: credentials.isolation must be one of ${CREDENTIAL_ISOLATION.join(', ')}.`);
  const br = s.browser || {};
  if (br.provider && !['playwright', 'playwright-extension', 'none'].includes(br.provider)) errors.push('safety.yaml: browser.provider must be playwright, playwright-extension or none.');
  if (br.login && !['frontdoor', 'manual'].includes(br.login)) errors.push('safety.yaml: browser.login must be frontdoor or manual.');
  // Browser journeys run by the engine (docs/BROWSER.md).
  const bj = br.journeys || {};
  if (bj.driver !== undefined && bj.driver !== 'playwright' && !/\.m?js$/.test(String(bj.driver))) errors.push('safety.yaml: browser.journeys.driver must be "playwright" or the path of a driver module (.js or .mjs).');
  for (const k of ['step_timeout_seconds', 'lease_minutes', 'async_wait_seconds']) if (bj[k] !== undefined && !(Number(bj[k]) > 0)) errors.push(`safety.yaml: browser.journeys.${k} must be a number above 0.`);
  if (bj.headless !== undefined && typeof bj.headless !== 'boolean') errors.push('safety.yaml: browser.journeys.headless must be true or false.');
  for (const [k, v] of Object.entries(br.artifacts || {})) {
    if (!['screenshots', 'trace', 'har', 'video'].includes(k)) errors.push(`safety.yaml: browser.artifacts.${k} is not a kind of raw browser output (screenshots, trace, har, video).`);
    else if (typeof v !== 'boolean') errors.push(`safety.yaml: browser.artifacts.${k} must be true or false.`);
  }
  for (const [kind, pattern] of Object.entries(flatPatterns(cfg.conventions.naming || {}))) {
    try { new RegExp(pattern); } catch { errors.push(`conventions.yaml: naming.${kind} is not a valid pattern.`); }
  }
  for (const f of cfg.conventions.forbidden || []) {
    try { new RegExp(f.pattern); } catch { errors.push(`conventions.yaml: forbidden.${f.id} is not a valid pattern.`); }
  }
  errors.push(...ruleProblems(cfg.conventions || {}));
  const m = cfg.features.meetings || {};
  if (m.enabled && !['granola', 'zoom', 'google-meet', 'file'].includes(m.provider)) errors.push('features.yaml: meetings.provider must be granola, zoom, google-meet or file.');
  // Learning: what applies without a person. A count below 2 never approves anything; 0 switches self-applying off.
  const sl = cfg.features.self_learning || {};
  if (sl.auto_apply_min_observations !== undefined && !(Number.isInteger(sl.auto_apply_min_observations) && sl.auto_apply_min_observations >= 0)) errors.push('features.yaml: self_learning.auto_apply_min_observations must be a whole number: 0 (never) or 2 and more.');
  else if (sl.auto_apply_min_observations === 1) warnings.push('features.yaml: self_learning.auto_apply_min_observations is 1. One record is never enough for a lesson to apply itself; it is read as 2.');
  if (sl.false_positive_limit !== undefined && !(Number.isInteger(sl.false_positive_limit) && sl.false_positive_limit >= 1)) errors.push('features.yaml: self_learning.false_positive_limit must be a whole number of 1 or more.');
  // Source adapters: both periods are whole numbers above zero. A period of zero or "forever" is not a setting.
  const cn = cfg.features.connectors || {};
  for (const k of ['ephemeral_minutes', 'max_retention_days']) if (cn[k] !== undefined && !(Number.isInteger(cn[k]) && cn[k] >= 1)) errors.push(`features.yaml: connectors.${k} must be a whole number of 1 or more.`);
  if (cn.enabled !== undefined && typeof cn.enabled !== 'boolean') errors.push('features.yaml: connectors.enabled must be true or false.');
  if (cfg.features.language?.default !== undefined && !['en', 'hi', 'hinglish'].includes(cfg.features.language.default)) errors.push('features.yaml: language.default must be en, hi or hinglish.');
  // Hosts: the coding tools whose files sync writes. A workspace without the key gets the default (Claude Code only).
  for (const p of hostListProblems(cfg.features.hosts)) errors.push(`features.yaml: ${p}`);
  // How the engine's MCP server treats its callers. A workspace without the key gets "compatible", as in 0.3.
  if (cfg.features.mcp?.mode !== undefined && !MCP_MODES.includes(cfg.features.mcp.mode)) errors.push(`features.yaml: mcp.mode must be one of ${MCP_MODES.join(', ')}.`);
  // Cost and retention (docs/OPERATIONS.md). A missing limit is "no limit"; a value of the wrong kind is an error, never a guess.
  errors.push(...budgetProblems(cfg), ...retentionProblems(cfg));
  return { errors, warnings };
}

function flatPatterns(naming, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(naming)) {
    if (v && typeof v === 'object') flatPatterns(v, `${prefix}${k}.`, out);
    else if (typeof v === 'string' && v) out[prefix + k] = v;
  }
  return out;
}

/** Load config and stop with a readable message if it is invalid. */
export function requireConfig(root) {
  const cfg = loadConfig(root);
  const { errors } = validateConfig(cfg);
  if (errors.length) fail(`Configuration problems:\n- ${errors.join('\n- ')}`, 'BAD_CONFIG');
  return cfg;
}

/**
 * Change one value in a workspace config file, keeping its comments.
 * The change is validated before it is written.
 */
export function setConfigValue(root, file, dotted, value) {
  if (!CONFIG_FILES.includes(file)) fail(`Unknown config file "${file}".`);
  const target = path.join(layout(root).config, `${file}.yaml`);
  const source = exists(target) ? readText(target) : readText(path.join(SPEC_DIR, 'defaults', `${file}.yaml`));
  const doc = parseDocument(source);
  doc.setIn(dotted.split('.'), value);
  const next = String(doc);
  const cfg = loadConfig(root);
  cfg[file] = file === 'orgs' ? parse(next) : merge(loadDefault(file), parse(next));
  const { errors } = validateConfig(cfg);
  if (errors.length) fail(`Not saved:\n- ${errors.join('\n- ')}`, 'BAD_CONFIG');
  writeText(target, next);
  return cfg;
}
