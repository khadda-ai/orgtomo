// Reader views: one result of a ticket, shown to each kind of reader in the
// way that reader needs it.
//
//   ba          an example in business words, and the exception agreed with the customer
//   developer   the path: components, versions, source place, build digest, the failing assertion
//   qa          the steps: test data, acting user, original expectation, evidence
//   lead        the risk note: what blocks, the next safe action
//   manager     the decision draft: the question, the options, who decides
//
// A result (contract "result") has one part per role and a common head. Three
// things hold whatever language, level of detail or glossary is chosen:
//
//   1. A reader is shown the common head and the part of their own role.
//      Nothing of another role's part is ever read for them.
//   2. Ids, API names and numbers are put in exactly as they are in the result.
//      Only labels and prose are worded for the reader.
//   3. What is not known is shown as unknown, with the reason. It is never left
//      out, never zero, never "none".
//
// A view is text. It can be stored as a local draft file. Nothing here sends.
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { validateContract } from './schema.js';
import { assertInside } from './scope.js';
import * as T from './ticket.js';
import { acceptanceStatus, listClaims, currentArtifact } from './claims.js';
import { currentCriteria, listProposals } from './intent.js';
import { preferencesOf } from './people.js';
import { localDraft } from './connectors/outbound.js';
import { LANGS, LANGUAGES, tr, t } from './i18n/index.js';
import { exists, readJson, readText, uniq, fail } from './util.js';

export const ROLES = ['ba', 'developer', 'qa', 'lead', 'manager'];
export const DETAILS = ['short', 'medium', 'detailed'];
const SECTION = { ba: 'business', developer: 'technical', qa: 'testing', lead: 'risk', manager: 'decision' };

/** The lines of each role: label key, where the value sits in the result, how it is shown, from which level of detail on. */
const LINES = {
  ba: [['summary', 'summary', 'text', 'short'], ['example', 'example', 'example', 'short'], ['exception', 'exception', 'text', 'short'], ['impact', 'impact', 'text', 'medium']],
  developer: [['components', 'components', 'ids', 'short'], ['active_version', 'active_version', 'id', 'short'], ['expected_version', 'expected_version', 'id', 'short'], ['source', 'source', 'source', 'medium'], ['build_digest', 'build_digest', 'id', 'medium'], ['assertion', 'assertion', 'assertion', 'short']],
  qa: [['fixture', 'fixture', 'text', 'short'], ['actor', 'actor', 'id', 'short'], ['expectation', 'expectation', 'text', 'short'], ['observed', 'observed', 'text', 'short'], ['steps', 'steps', 'texts', 'medium'], ['evidence', 'evidence', 'ids', 'detailed']],
  lead: [['risk_level', 'level', 'text', 'short'], ['risks', 'items', 'texts', 'medium'], ['blocked_by', 'blocked_by', 'text', 'short'], ['safe_next', 'safe_next', 'text', 'short']],
  manager: [['decision', 'question', 'text', 'short'], ['options', 'options', 'texts', 'short'], ['owner', 'owner', 'text', 'short'], ['needed_by', 'needed_by', 'text', 'short'], ['impact', 'impact', 'text', 'medium']],
};

/** A value that is not known, with the reason. */
export const unknown = (why) => ({ unknown: true, ...(why ? { why } : {}) });
/** The record says there is none (not the same as "not known"). */
export const NONE = Object.freeze({ none: true });
const isUnknown = (v) => v !== null && typeof v === 'object' && v.unknown === true;
const isNone = (v) => v !== null && typeof v === 'object' && v.none === true;
const isLangMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v.en === 'string';

// A view is built from parts. A "fixed" part (an id, an API name, a number) is never reworded; a "prose" part may be.
const fixed = (s) => ({ fixed: true, s: String(s) });
const code = (s) => ({ fixed: true, id: String(s), s: `\`${String(s)}\`` });
const prose = (s) => ({ fixed: false, s: String(s) });

function checkResult(fact) {
  const errors = validateContract(fact, 'result');
  if (errors.length) fail(`This is not a result in the agreed shape:\n- ${errors.join('\n- ')}`, 'BAD_RESULT');
}

/**
 * Reword plain words the way a person asked for ("say release for deploy").
 * Only whole words, and never a word that is an identifier or a value of the result.
 */
function gloss(text, glossary, keep) {
  let out = text;
  for (const g of glossary) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_.:/\`-])${g.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_:/\`-])`, 'giu');
    out = out.replace(re, (m) => (keep.has(m) ? m : /^\p{Lu}\p{Ll}/u.test(m) ? g.say[0].toUpperCase() + g.say.slice(1) : g.say));
  }
  return out;
}

/** Every identifier and value of a result, so that a glossary never touches one of them inside a sentence. */
function fixedWords(fact) {
  const out = new Set([fact.ticket, fact.org]);
  const walk = (v) => {
    if (typeof v === 'string') { if (!/\s/.test(v)) out.add(v); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object' && !isLangMap(v)) Object.values(v).forEach(walk);
  };
  walk(fact.technical || {});
  walk([fact.testing?.actor, fact.testing?.evidence]);
  return out;
}

/**
 * Show a result to one role.
 * @param {object} fact contract "result"
 * @param {{role: string, lang?: string, detail?: string, glossary?: {term: string, say: string}[]}} how
 * @returns {{role: string, lang: string, detail: string, text: string, identifiers: string[], unknowns: string[], fallbacks: string[], sent: false}}
 *   unknowns: the values shown as unknown; fallbacks: lines where the team's English text stood in for the reader's language
 */
export function render(fact, { role, lang = 'en', detail = 'medium', glossary = [] } = {}) {
  checkResult(fact);
  if (!ROLES.includes(role)) fail(`Unknown reader role "${role}". Roles: ${ROLES.join(', ')}.`, 'BAD_ROLE');
  if (!DETAILS.includes(detail)) fail(`Detail is one of: ${DETAILS.join(', ')}.`, 'BAD_DETAIL');
  if (!LANGS.includes(lang)) fail(`Orgtomo has no language "${lang}". Languages: ${LANGS.join(', ')}.`, 'BAD_LANGUAGE');
  const section = SECTION[role];
  const part = fact[section] || {};
  const unknowns = [];
  const unknownLabels = [];
  const fallbacks = new Set();
  const L = (key) => t(lang, key);
  /** A catalogue sentence with its values put in as fixed parts. */
  const frame = (key, vars) => tr(lang, key).text.split(/(\{[a-z_]+\})/).filter(Boolean).map((piece) => { const m = /^\{([a-z_]+)\}$/.exec(piece); return m && vars[m[1]] ? vars[m[1]] : prose(piece); });
  const sayUnknown = (v) => {
    const why = isUnknown(v) ? v.why : undefined;
    const reason = isLangMap(why) ? why[lang] || why.en : why;
    return reason ? frame('view.unknown_why', { why: prose(reason) }) : [prose(L('state.unknown'))];
  };
  /** Free text: in the reader's language when the result carries it, else as written (English), and that is noted. */
  const words = (v, at) => {
    if (isLangMap(v)) { if (!v[lang] && lang !== 'en') fallbacks.add(at); return [prose(v[lang] || v.en)]; }
    if (lang !== 'en') fallbacks.add(at);
    return [prose(String(v))];
  };
  const lines = [];
  const add = (...parts) => lines.push(parts.flat());
  const label = (key) => prose(`- **${L(`view.label.${key}`)}:** `);
  const sub = (key) => prose(`${L(`view.label.${key}`)}: `);
  const missing = (v) => v === undefined || v === null || isUnknown(v);
  const note = (key, at) => { unknowns.push(at); unknownLabels.push(L(`view.label.${key}`)); };

  add(prose('# '), frame('view.heading', { ticket: fixed(fact.ticket), title: prose(fact.title || '') }));
  add();
  add(frame(`view.headline.${fact.outcome}`, { org: code(fact.org) }));
  add(frame('view.counts', Object.fromEntries(Object.entries(fact.counts).map(([k, n]) => [k, fixed(n)]))));
  add();
  add(prose(`## ${L(`view.section.${role}`)}`));
  add();
  for (const [key, field, kind, from] of LINES[role]) {
    if (DETAILS.indexOf(detail) < DETAILS.indexOf(from)) continue;
    const v = part[field];
    const at = `${section}.${field}`;
    if (missing(v)) { note(key, at); add(label(key), sayUnknown(v)); continue; }
    if (isNone(v)) { add(label(key), prose(L('view.none'))); continue; }
    if (kind === 'text') add(label(key), typeof v === 'number' ? [fixed(v)] : words(v, at));
    else if (kind === 'id') add(label(key), code(v));
    else if (kind === 'ids') add(label(key), [].concat(v).flatMap((x, i) => [...(i ? [prose(', ')] : []), code(x)]));
    else if (kind === 'texts') { add(label(key)); [].concat(v).forEach((x, i) => add(prose('  '), fixed(`${i + 1}. `), words(x, at))); } else if (kind === 'example') {
      add(label(key));
      for (const k of ['given', 'when', 'then']) add(prose('  - '), sub(k), missing(v[k]) ? (note(k, `${at}.${k}`), sayUnknown(v[k])) : words(v[k], at));
    } else if (kind === 'source') add(label(key), code(v.path), ...(v.line === undefined || v.line === null ? [] : [prose(` ${L('view.label.line')} `), fixed(v.line)]));
    else if (kind === 'assertion') {
      const val = (x) => (isUnknown(x) ? sayUnknown(x) : [code(typeof x === 'string' ? x : JSON.stringify(x ?? null))]);
      add(label(key));
      add(prose('  - '), sub('subject'), code(v.subject), prose(' · '), sub('field'), v.field ? code(v.field) : prose(L('view.none')), prose(' · '), sub('operator'), { fixed: true, s: `\`${v.operator}\`` });
      add(prose('  - '), sub('expected'), val(v.expected).map((p) => ({ ...p, id: undefined })), prose(' · '), sub('actual'), val(v.actual).map((p) => ({ ...p, id: undefined })));
      if (isUnknown(v.actual)) note('actual', `${at}.actual`);
      if (v.evidence) add(prose('  - '), sub('evidence'), [].concat(v.evidence).flatMap((x, i) => [...(i ? [prose(', ')] : []), code(x)]));
    }
  }
  if (unknowns.length) { add(); add(label('unknowns'), prose(`${unknownLabels.join(', ')}. ${L('view.unknown_note')}`)); }
  if (fallbacks.size) { add(); add(prose(`_${L('view.free_text_note')}_`)); }

  const keep = fixedWords(fact);
  const text = lines.map((parts) => parts.map((p) => (p.fixed || !glossary.length ? p.s : gloss(p.s, glossary, keep))).join('').replace(/[ \t]+$/, '')).join('\n');
  const identifiers = uniq([fact.ticket, fact.org, ...lines.flat().filter((p) => p.id !== undefined).map((p) => p.id)]);
  return { role, lang, detail, text: `${text}\n`, identifiers, unknowns, fallbacks: [...fallbacks], sent: false };
}

/** The verified reader preferences of a person (see people.js). */
export const audienceOf = (root, cfg, name) => preferencesOf(root, cfg, name);

/**
 * Show a result to one person: in the role that was verified for them, in
 * their language, detail and words. Language and detail can be chosen for one
 * call. The role cannot: asking for another role under a person's name is refused.
 * @param {{lang?: string, detail?: string, role?: string}} wish
 */
export function renderFor(root, cfg, fact, name, { lang, detail, role } = {}) {
  const a = audienceOf(root, cfg, name);
  if (!a.role) fail(`No reader role is verified for "${name}". A role is not guessed from a job title. A person sets it: /orgtomo:do person-prefs ${name} role=<${ROLES.join('|')}>  Until then, render by role (orgtomo views render <KEY> --role <role>) and address nobody by name.`, 'ROLE_NOT_VERIFIED');
  if (role && role !== a.role) fail(`${a.name} reads as "${a.role}". A view of another role is not made under their name.`, 'ROLE_MISMATCH');
  if (lang && !LANGS.includes(lang)) fail(`Orgtomo has no language "${lang}". Languages: ${LANGS.join(', ')}.`, 'BAD_LANGUAGE');
  return { for: a.name, ...render(fact, { role: a.role, lang: lang || a.lang, detail: detail || a.detail, glossary: a.glossary }), ...(a.language_fallback ? { language_fallback: `${a.name} asked for "${a.language_fallback}", which Orgtomo does not have. English is used.` } : {}) };
}

// ------------------------------------------------------------------ checking a draft somebody wrote

const standalone = (text) => uniq(text.replace(/^\s*\d+[.)]\s/gm, '').match(/(?<![\w.#/:`-])\d+(?:\.\d+)?(?![\w/:`-])/g) || []);
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Check a draft that an agent or a person wrote for a reader against the
 * result it is about: every identifier of the reader's view is there, exactly;
 * the numbers are the numbers of the result; what is unknown is called
 * unknown; nothing that belongs to another role is in it.
 * @returns {{ok: boolean, problems: string[]}}
 */
export function checkDraft(fact, { role, lang = 'en', detail = 'medium' }, draft) {
  const view = render(fact, { role, lang, detail });
  const text = String(draft || '');
  const problems = [];
  const tokens = text.split(/[\s,;()।]+/).map((x) => x.replace(/^[`"'“‘(]+|[`"'”’).!?]+$/g, '')).filter(Boolean);
  for (const id of view.identifiers) {
    if (text.includes(id)) continue;
    const near = tokens.find((x) => x !== id && squash(x) === squash(id) && squash(id).length > 2);
    problems.push(near ? `An identifier was changed: wrote "${near}", it must be exactly "${id}".` : `An identifier is missing: "${id}".`);
  }
  const mine = new Set(view.identifiers);
  const others = uniq(ROLES.filter((r) => r !== role).flatMap((r) => render(fact, { role: r, lang: 'en', detail: 'detailed' }).identifiers)).filter((id) => !mine.has(id));
  for (const id of others) if (text.includes(id)) problems.push(`The draft shows something that is for another role: "${id}".`);
  if (/[०-९٠-٩]/.test(text)) problems.push('Numbers must be written with the digits 0-9.');
  const want = standalone(view.text);
  const got = standalone(text);
  for (const n of want) if (!got.includes(n)) problems.push(`A number of the result is missing: ${n}.`);
  for (const n of got) if (!want.includes(n)) problems.push(`A number is not in the result: ${n}.`);
  if (view.unknowns.length && !text.toLowerCase().includes('unknown') && !text.includes(t(lang, 'state.unknown'))) problems.push(`The result has ${view.unknowns.length} value(s) marked unknown. The draft must say so with the word "unknown"${lang === 'en' ? '' : ` (in ${LANGUAGES[lang].english}: "${t(lang, 'state.unknown')}")`}.`);
  return { ok: problems.length === 0, problems };
}

/**
 * Store a view as a local draft file. With `file`, a text somebody wrote for
 * the reader is checked against the result first, and stored only when it passes.
 * Nothing is sent: a person copies the draft and sends it.
 * @param {{person?: string, role?: string, lang?: string, detail?: string, file?: string, channel?: 'tracker'|'chat'|'email'}} how
 * @returns {{draft: string, sent: false, next: string, role: string, lang: string}}
 */
export function writeDraft(root, cfg, fact, { person, role, lang, detail, file, channel = 'chat' } = {}) {
  const v = person ? renderFor(root, cfg, fact, person, { lang, detail, role }) : render(fact, { role, lang: lang || 'en', detail: detail || 'medium' });
  let body = `${v.text}\n${t(v.lang, 'view.draft_note')}`;
  if (file) {
    const f = assertInside(root, file, 'draft file');
    if (!exists(f)) fail(`File not found: ${file}`, 'NOT_FOUND');
    body = readText(f);
    const check = checkDraft(fact, { role: v.role, lang: v.lang, detail: v.detail }, body);
    if (!check.ok) fail(`The draft was not stored. It does not match the result:\n- ${check.problems.join('\n- ')}`, 'DRAFT_CHECK');
  }
  const out = localDraft(root, cfg, { ticket: fact.ticket, channel, audience: person ? [v.for] : [], role: v.role, lang: v.lang, text: body });
  return { ...out, role: v.role, lang: v.lang };
}

// ------------------------------------------------------------------ a result from the ticket's own records

/** One sentence the engine writes itself, in every language it has. */
const said = (key, vars) => Object.fromEntries(LANGS.map((lang) => [lang, t(lang, key, vars)]));
const dunno = (key, vars) => unknown(said(key, vars));

/**
 * Build the result of a ticket from what the engine holds: the contracts of
 * the stages, the checks it made itself, the adopted decisions and the state of
 * the ticket. What is not on record becomes "unknown" with the reason.
 * @returns {object} contract "result"
 */
export function factFor(root, cfg, key) {
  const t0 = T.loadTicket(root, key);
  const dir = layout(root).ticketDir(key);
  const read = (name) => { try { return readJson(path.join(dir, `${name}.json`), null); } catch { return null; } };
  const u = read('01-understanding');
  const repro = read('02-repro');
  const plan = read('03-plan');
  const build = read('04-build');
  const qa = read('05-qa');
  const status = acceptanceStatus(root, key);
  const claims = listClaims(root, key, { current: true });
  const n = (o) => status.filter((a) => a.outcome === o).length;
  const outcome = n('FAIL') ? 'FAIL' : n('HOLD') ? 'HOLD' : status.length && n('PASS') === status.length ? 'PASS' : n('PASS') ? 'HOLD' : 'NONE';
  const failing = claims.find((c) => c.outcome === 'FAIL') || claims.find((c) => c.outcome === 'HOLD') || null;
  const waitsFor = t0.status === 'awaiting_human' ? t0.await : null;
  const org = failing?.scope?.org || claims.at(-1)?.scope?.org || waitsFor?.org || cfg.pipeline.build_org;
  const criteria = (() => { try { return currentCriteria(root, key).criteria; } catch { return []; } })();
  const exception = listProposals(root, { ticket: key, status: 'adopted' }).filter((p) => p.flags.includes('exception')).at(-1);
  const components = build?.components?.map((c) => c.ref) || plan?.components?.map((c) => c.ref) || u?.affected?.map((a) => a.component) || null;
  const art = currentArtifact(root, key);
  const hasFlow = (components || []).some((c) => /^Flow:/.test(c));
  const firstPath = build?.components?.find((c) => c.path)?.path;
  const persona = failing?.scope?.persona || claims.at(-1)?.scope?.persona || null;
  const proof = uniq((qa?.results || []).flatMap((r) => r.proof || []));
  const objects = uniq((repro?.data_used || []).map((d) => d.object)).join(', ');

  const decision = !waitsFor ? { question: NONE, options: NONE, owner: NONE, needed_by: NONE, impact: NONE } : {
    question: waitsFor.kind === 'approval' ? said('fact.decision.approval', { stage: waitsFor.stage, ticket: key }) : waitsFor.kind === 'deploy' ? said('fact.decision.deploy', { ticket: key, org: waitsFor.org }) : said('fact.decision.question', { ticket: key }),
    options: waitsFor.kind === 'approval' ? [said('fact.option.approve'), said('fact.option.reject')] : waitsFor.kind === 'deploy' ? [said('fact.option.deploy'), said('fact.option.hold')] : [said('fact.option.answer'), said('fact.option.hold')],
    owner: dunno('fact.owner_unknown'), needed_by: dunno('fact.no_date'), impact: u?.one_line || u?.summary_plain || dunno('fact.summary_missing'),
  };
  return {
    ticket: key, title: t0.title || '', outcome, org,
    counts: { criteria: status.length, passed: n('PASS'), failed: n('FAIL'), on_hold: n('HOLD'), not_checked: n('NONE') },
    business: {
      summary: u?.one_line || u?.summary_plain || dunno('fact.summary_missing'),
      example: u?.examples?.[0] ? { given: u.examples[0].given, when: u.examples[0].when, then: u.examples[0].then } : dunno('fact.example_missing'),
      exception: exception ? `${exception.reason} ${exception.diff.filter((d) => d.after).map((d) => `${d.ac}: ${d.after}`).join(' ')}`.trim() : NONE,
      impact: u?.wanted || u?.summary_plain || dunno('fact.summary_missing'),
    },
    technical: {
      components: components?.length ? components : dunno('fact.no_component'),
      active_version: hasFlow ? dunno('fact.version_not_observed') : NONE,
      expected_version: hasFlow ? dunno('fact.version_not_observed') : NONE,
      source: firstPath ? { path: firstPath } : components?.length ? NONE : dunno('fact.no_component'),
      build_digest: art?.sha256 ? `sha256:${art.sha256}` : dunno('fact.no_build'),
      assertion: failing ? { subject: failing.subject, field: failing.field || undefined, operator: failing.operator, expected: failing.expected, actual: failing.outcome === 'HOLD' ? dunno('fact.check_on_hold') : failing.actual ?? null, evidence: failing.receipt } : claims.length ? NONE : dunno('fact.no_check'),
    },
    testing: {
      fixture: objects ? Object.fromEntries(LANGS.map((lang) => [lang, t(lang, 'fact.fixture', { objects, origin: t(lang, repro.data_used.every((d) => d.created_by_ticket) ? 'fact.fixture.created' : 'fact.fixture.existing') })])) : dunno('fact.no_test_data'),
      actor: persona || dunno('fact.no_test_user'),
      expectation: failing?.acceptance ? criteria.find((c) => c.id === failing.acceptance)?.text || dunno('fact.summary_missing') : criteria.length ? criteria.map((c) => `${c.id}: ${c.text}`).join(' ') : dunno('fact.summary_missing'),
      observed: qa ? said('fact.observed', { verdict: qa.verdict, rerun: qa.repro_rerun?.outcome || '-' }) : dunno('fact.no_test_run'),
      steps: qa?.results?.length ? qa.results.map((r) => said('fact.step', { test: r.test, outcome: r.outcome })) : dunno('fact.no_test_run'),
      evidence: proof.length ? proof : dunno('fact.no_test_run'),
    },
    risk: {
      level: u?.risk || dunno('fact.risk_missing'),
      items: plan?.risks?.length ? plan.risks.map((r) => `${r.text}${r.mitigation ? ` (${r.mitigation})` : ''}`) : plan ? NONE : dunno('fact.no_plan'),
      blocked_by: t0.status === 'blocked' ? t0.await?.reason || t0.blocked?.reason || unknown() : t0.status === 'escalated' ? said('fact.blocked.escalated') : NONE,
      safe_next: t0.status === 'done' ? NONE : said(`fact.next.${t0.status === 'awaiting_human' ? 'awaiting' : ['hold', 'blocked'].includes(t0.status) ? t0.status : t0.status === 'escalated' ? 'awaiting' : 'running'}`),
    },
    decision,
  };
}

/** Every role's view of one result (for whoever writes for several readers). */
export const renderAll = (fact, { lang = 'en', detail = 'medium' } = {}) => Object.fromEntries(ROLES.map((role) => [role, render(fact, { role, lang, detail })]));

/** Read a text file inside the workspace (a draft to check). */
export function readDraftFile(root, file) {
  const f = assertInside(root, file, 'draft file');
  if (!fs.existsSync(f)) fail(`File not found: ${file}`, 'NOT_FOUND');
  return readText(f);
}
