// Grounded answers: a read-only question about one org of this project,
// answered only with what the org map, the org snapshot and the engine's own
// records can show. No ticket is needed, and nothing is changed.
//
// One service, used by every surface (the command line, the MCP tool, the
// panel, a page in the vault). They all get the same answer object.
//
// What an answer keeps apart:
//   configuration   what the metadata says (a writer, a grant, a flow that runs),
//                   each with the file and line, or the org read, it rests on
//   observed-run    what the engine saw happen (a recorded run, a check)
//   suggestion      a place to look: a match by name only, a candidate
//   platform-rule   a rule of Salesforce, only from a reference that was
//                   verified for the API version in question
//   readiness       never given here: whether work is ready is decided by the
//                   gates of a ticket
//
// Status of an answer:
//   ANSWERED     every fact shown has a source, and nothing was cut
//   PARTIAL      facts with sources, and something limits them: the answer was
//                cut, the org view is out of date, or there is no org view
//   UNKNOWN      the map cannot show it. "Nothing found" is never "none"
//   CONFLICT     the local files and the org, read fresh, say different things
//   NEEDS_SCOPE  the question does not say which org or which component
//   REFUSED      the question asks for a change. This service only reads
import fs from 'node:fs';
import path from 'node:path';
import { defineSchema, openStore, hasStore, newId } from './store.js';
import { projectOf } from './scope.js';
import { org as getOrg, isProduction, buildOrg } from './config.js';
import { currentBinding, policyRev, productionAccess } from './binding.js';
import * as G from './graph/query.js';
import { consumersAll, sameName } from './graph/explain.js';
import { fieldAccess } from './graph/access.js';
import { S, DEFINITE_WRITES } from './graph/semantics.js';
import { freshness, currentSnapshot, pollChanges } from './snapshots.js';
import { openDirtyMarks } from './snapshot-store.js';
import { observedActor } from './decisions.js';
import { redactInside } from './mask.js';
import { maskAddress } from './guards/data.js';
import { parseRef } from './metadata.js';
import { layout } from './paths.js';
import { exists, readJson, writeText, nowIso, now, sha256, fail, formatFrontmatter } from './util.js';

defineSchema('answers', 1, `
CREATE TABLE IF NOT EXISTS answers (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, user TEXT NOT NULL, org TEXT, kind TEXT, status TEXT NOT NULL, question TEXT NOT NULL, digest TEXT NOT NULL,
  chars INTEGER NOT NULL, facts INTEGER NOT NULL, cache TEXT NOT NULL, accepted_at TEXT, accepted_by TEXT);
CREATE TABLE IF NOT EXISTS answer_cursors (
  id TEXT PRIMARY KEY, question TEXT NOT NULL, digest TEXT NOT NULL, project TEXT NOT NULL, org TEXT NOT NULL, basis TEXT NOT NULL, user TEXT NOT NULL,
  offset INTEGER NOT NULL, page INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answer_cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, created_at TEXT NOT NULL);
`);
const db = (root) => openStore(root).use('answers');

export const STATUSES = ['ANSWERED', 'PARTIAL', 'UNKNOWN', 'CONFLICT', 'NEEDS_SCOPE', 'REFUSED'];
export const FACT_KINDS = ['configuration', 'observed-run', 'suggestion', 'platform-rule'];
export const MAX_FACTS = 50;
export const MAX_CHARS = 6000;
const CURSOR_MINUTES = 15;

/** A question that asks for something to be done. The imperative comes first, or "for me", "please", "now" follows the verb. */
const MUTATION = /^\s*(please\s+|can you\s+|could you\s+|go\s+and\s+)?(update|change|set|delete|remove|deploy|create|insert|activate|deactivate|grant|revoke|run|execute|fix|assign|rename|reset|approve|merge|install)\b/i;
/** A question about more than this project. */
const CROSS = /\b(all|every|each|other|any|across)\s+(projects?|clients?|customers?|workspaces?|tenants?)\b|\bfor (all|every) (clients?|customers?)\b/i;
const NEGATIVE = /\b(nothing|nobody|no one|no other|not used|unused|only|safe to delete|safely delete|can (i|we) delete|anything else)\b/i;
const READY = /\b(ready|safe to (deploy|release|ship)|can (we|i) (deploy|release|ship)|good to go)\b/i;
const INTENTS = [
  ['access', /\bwho\b.*\b(can|may|could|is able to|is allowed to|has access)\b|\b(access|permission|visible|visibility|fls)\b/i],
  // "what runs on Case update", "what happens when ...": the question is about a save, also when it holds a word like "update"
  ['runs', /\bwhat\s+(runs|happens|fires|executes)\b|\b(runs|happens|fires|executes)\s+(when|on|after|before)\b/i],
  ['writers', /\b(writes?|sets?|updates?|changes?|populates?|stamps?|modif(y|ies)|overwrites?|fills?)\b/i],
  ['runs', /\bwhat\b.*\b(runs|happens|fires|executes|triggers)\b|\border of\b|\bwhen .* (is|gets) (saved|created|updated|inserted|deleted)\b/i],
  ['readers', /\b(reads?|uses?|used|references?|referenced|depends?|consumers?|where is)\b/i],
];
/** The event a question about a save names. A question that only says "saved" names none. */
const EVENT_WORDS = [['insert', /\b(insert(ed|s|ing)?|creat(e|ed|es|ing|ion)|new)\b/i], ['delete', /\b(delet(e|ed|es|ing|ion)|remov(e|ed|es|ing|al))\b/i], ['update', /\b(updat(e|ed|es|ing)|edit(ed|s|ing)?|chang(e|ed|es|ing)|modif(y|ied|ies|ying))\b/i]];
/** Words after the name of an object in "when a case is saved", "on Case update", "a Case record gets updated". */
const SAVE_AFTER = /^\s+(?:records?\s+)?(?:(?:is|are|was|were|gets?|got)\s+)?(?:being\s+)?(?:sav|creat|updat|insert|delet|chang|edit|modif|remov)\w*/i;
const STOP = new Set('a an and are as at be been by can could did do does for from has have how i if in into is it its may me my of on or our so than that the their them then there these they this to was we what when where which who whom whose why will with would you your field fields object objects component record records case org sandbox value values data change changes changed set sets write writes read reads update updates see edit view use uses used run runs happens after before save saved saving'.split(' '));

/**
 * Rules of the platform that may be stated, each with the reference it was verified against and the API versions it
 * holds for (docs/VERIFICATION.md). A rule that is not in this list is not answered from memory.
 */
export const PLATFORM_RULES = [
  { id: 'apex-default-context', match: /\b(user (mode|context)|system (mode|context)|default (sharing|context|mode))\b/i,
    versions: [{ from: 67, text: 'In API version 67.0 and later, Apex runs in user context by default.' }, { to: 66, text: 'In API version 66.0 and earlier, system mode is the default for Apex.' }],
    source: { type: 'reference', ref: 'Apex Developer Guide, "Set an API version"', at: '2026-12-24' } },
  { id: 'dependency-data-limit', match: /\bMetadataComponentDependency\b|\bdependency (api|data|rows)\b/i,
    versions: [{ text: 'MetadataComponentDependency is a Beta feature and returns no more than 2000 records in a single query.' }],
    source: { type: 'reference', ref: 'Tooling API Developer Guide, "MetadataComponentDependency"', at: '2026-12-24' } },
  { id: 'deploy-status-values', match: /\bdeploy(ment)? (status|states?)\b|\bDeployResult\b/i,
    versions: [{ text: 'A deployment reports one of these states: Pending, InProgress, FinalizingDeploy, FinalizingDeployFailed, Succeeded, SucceededPartial, Failed, Canceling, Canceled.' }],
    source: { type: 'reference', ref: 'Metadata API Developer Guide, "DeployResult"', at: '2026-12-24' } },
];
const PLATFORM_TOPIC = /\b(governor limits?|order of execution|api version|platform|salesforce (rule|limit|behaviou?r)|soql limit|heap|cpu time|bulkification|sharing model)\b/i;

// ------------------------------------------------------------------ reading the question

/** The names a question carries: exact references, Object.Field, API names, and plain words. */
export function termsOf(text) {
  const t = String(text);
  const refs = [...t.matchAll(/\b([A-Z][A-Za-z]+):([A-Za-z][\w.]*)/g)].map((m) => `${m[1]}:${m[2]}`);
  const dotted = [...t.matchAll(/\b([A-Za-z][A-Za-z0-9_]*)\.([A-Za-z][A-Za-z0-9_]*__c)\b/g)].map((m) => `${m[1]}.${m[2]}`);
  const api = [...t.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:__[A-Za-z0-9]+)*_?_?[A-Za-z0-9_]*__(?:c|mdt|e|b|x)\b|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b|\b[A-Z][A-Za-z0-9]*_[A-Za-z0-9_]+\b/g)].map((m) => m[0])
    .filter((x) => !dotted.some((d) => d.endsWith(`.${x}`) || d.startsWith(`${x}.`)) && !refs.some((r) => r.endsWith(`:${x}`) || r.startsWith(`${x}:`) || r.split(':')[1].split('.').includes(x)));
  const quoted = [...t.matchAll(/"([^"]{2,60})"|'([^']{2,60})'/g)].map((m) => m[1] || m[2]);
  const taken = new Set([...refs.flatMap((r) => r.split(/[:.]/)), ...dotted.flatMap((d) => d.split('.')), ...api].map((x) => x.toLowerCase()));
  const words = t.toLowerCase().replace(/[^a-z0-9_ ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w) && !taken.has(w));
  return { refs: [...new Set(refs)], dotted: [...new Set(dotted)], api: [...new Set(api)], quoted, words: [...new Set(words)] };
}

/** What kind of question it is. The first matching intent wins; "who can" before "changes". */
export function intentOf(text) {
  for (const [id, re] of INTENTS) if (re.test(text)) return id;
  return 'about';
}

/**
 * The object a question names with a plain word: "a case", "Case", "shipment" (for Shipment__c).
 * Every word of the question is looked up, also the ones that are too common to search for ("case", "order").
 * Several objects in one question: the one the save is said of ("when a case is saved") is meant; without such a
 * place the answer is the list, and the question must say which.
 * @returns {{ref?: string, exact?: boolean, how?: string, by?: string, candidates: {ref: string, why: string, score: number}[]}}
 */
export function objectNamed(root, orgName, text, { snapshot } = {}) {
  const t = String(text);
  const words = [...new Set(t.match(/[A-Za-z][A-Za-z0-9_]*/g) || [])];
  let found = [];
  try { found = G.objectsNamed(root, orgName, words, { snapshot }); } catch { /* no map to ask */ }
  if (!found.length) return { candidates: [] };
  const how = 'the object named in the question';
  if (found.length === 1) return { ref: found[0].ref, exact: true, how, by: 'object', candidates: [] };
  const saved = found.filter((o) => [...t.matchAll(new RegExp(`\\b${o.word}\\b`, 'gi'))].some((m) => SAVE_AFTER.test(t.slice(m.index + m[0].length)) || /\b(on|for)\s+(an?\s+|the\s+)?$/i.test(t.slice(0, m.index))));
  if (saved.length === 1) return { ref: saved[0].ref, exact: true, how, by: 'object', candidates: [] };
  return { candidates: found.map((o) => ({ ref: o.ref, why: `the question holds the word "${o.word}", which is the name of this object`, score: 100 })) };
}

/**
 * Which component the question is about.
 * @returns {{ref?: string, exact?: boolean, how?: string, by?: string, candidates: {ref: string, why: string, score: number}[]}}
 *   by: 'name' when the question holds the precise name (a reference, Object.Field, an API name), 'words' when it was found by a search
 */
export function resolveSubject(root, orgName, terms, { snapshot } = {}) {
  const found = resolveByName(root, orgName, terms, { snapshot });
  return found.ref ? { ...found, by: found.by || 'words' } : found;
}
function resolveByName(root, orgName, terms, { snapshot } = {}) {
  const has = (ref) => { try { return G.card(root, orgName, ref, { snapshot }).ref; } catch { return null; } };
  // 1. an exact reference, or Object.Field: the precise name decides, whatever else has the same short name
  for (const r of terms.refs) { const hit = has(r); if (hit) return { ref: hit, exact: true, how: 'named exactly', by: 'name', candidates: [] }; }
  for (const d of terms.dotted) { const hit = has(`CustomField:${d}`); if (hit) return { ref: hit, exact: true, how: 'named as Object.Field', by: 'name', candidates: [] }; }
  // 2. an API name: one component of that name is an exact match; several are homonyms, and the question must say which
  for (const a of terms.api) {
    const same = sameName(root, orgName, a, { snapshot });
    // a name with a namespace prefix is another name: "ns__Status__c" is not "Status__c"
    const nodes = (same?.nodes || []).filter((n) => parseRef(n.ref).name.split('.').pop() === a);
    if (nodes.length === 1) return { ref: nodes[0].ref, exact: true, how: 'the only component with this API name', by: 'name', candidates: [] };
    if (nodes.length > 1) {
      const named = nodes.filter((n) => n.object && terms.words.concat(terms.api.map((x) => x.toLowerCase())).some((w) => n.object.toLowerCase().replace(/__c$/, '') === w.replace(/__c$/, '')));
      if (named.length === 1) return { ref: named[0].ref, exact: true, how: `the component with this API name on ${named[0].object}`, by: 'name', candidates: [] };
      return { candidates: nodes.map((n) => ({ ref: n.ref, why: `has the API name ${a}${n.object ? ` on ${n.object}` : ''}${n.namespace ? ` (namespace ${n.namespace})` : ''}`, score: 100 })) };
    }
  }
  // 3. words: ranked by how well the name or the label matches; one clear winner is taken, otherwise the candidates are returned
  const phrases = [...terms.quoted, terms.words.join(' '), ...terms.words].filter(Boolean);
  const found = new Map();
  for (const p of phrases.slice(0, 6)) for (const it of G.findAll(root, orgName, p, { limit: 12, snapshot }).items) { const cur = found.get(it.ref); if (!cur || cur.score < it.score) found.set(it.ref, { ...it, matched: p }); }
  const ranked = [...found.values()].sort((x, y) => y.score - x.score || x.ref.localeCompare(y.ref)).slice(0, 8);
  if (!ranked.length) return { candidates: [] };
  if (ranked.length === 1 || (ranked[0].score >= 100 && ranked[0].score - ranked[1].score >= 20)) return { ref: ranked[0].ref, exact: ranked[0].score >= 100, how: `the best match for "${ranked[0].matched}"`, candidates: ranked.slice(1, 5).map((r) => ({ ref: r.ref, why: `also matches "${r.matched}"`, score: r.score })) };
  return { candidates: ranked.map((r) => ({ ref: r.ref, why: `${r.label ? `label "${r.label}", ` : ''}matches "${r.matched}"`, score: r.score })) };
}

// ------------------------------------------------------------------ facts

/** A user name of an org is shown masked: who read is useful, the address is not needed. */
const whoRead = (root, orgName) => { const p = currentBinding(root, orgName)?.principal || null; return p && p.includes('@') ? maskAddress(p) : p; };
const fid = (kind, text) => `F-${sha256(`${kind}|${text}`).slice(0, 10)}`;
const fileSources = (proofs = []) => proofs.filter((p) => p.file).map((p) => ({ type: 'file', ref: p.file, line: p.line || undefined, detail: p.detail || undefined }));
const mentionOnly = (item) => item.confidence === 'inferred' && (item.proofs || []).every((p) => p.witness === 'name-match' || /^named inside a text in quotes/.test(p.detail || ''));

/**
 * The users of a component in one view of the org (the local files, or a snapshot), as plain rows.
 * Every link is read, up to `max`. `held` is how many the map holds and `read` how many are in `rows`.
 */
function usersIn(root, orgName, ref, snapshot, max) {
  try {
    const c = consumersAll(root, orgName, ref, { snapshot, max });
    return { ok: true, rows: [...c.items.map((i) => ({ ...i, runs: true })), ...c.not_running.map((i) => ({ ...i, runs: false, semantic: i.would_be || i.semantic }))], limits: c.limits.filter((l) => !l.cut), built_at: c.built_at, held: c.held, read: c.read };
  } catch (e) { return { ok: false, why: e.message, rows: [], limits: [], held: 0, read: 0 }; }
}
/** The sentence for a list of links the answer did not read to its end, with the command that reads the rest. */
const notAllRead = (held, read, what, ref, orgName, how) => `${held} ${what} ${ref} in the map of ${orgName}; this answer read the first ${read}. The rest: ${how}`;
const isWrite = (row) => DEFINITE_WRITES.includes(row.semantic) || row.semantic === S.ASSIGNS || ['writes', 'dml'].includes(row.kind);
const verbOf = (row) => (DEFINITE_WRITES.includes(row.semantic) ? 'writes' : row.semantic === S.ASSIGNS ? 'assigns (no save of that value was seen in this component)' : ['writes', 'dml'].includes(row.kind) ? 'writes' : row.kind === 'grants' ? 'grants access to' : 'reads or refers to');

/**
 * The facts about who uses a component, with the local files and the org kept apart.
 * @returns {{facts: object[], gaps: string[], conflict: boolean, cut: string|null}} cut: the sentence that says the map holds more links than were read (the caller adds it when it uses these facts)
 */
function usageFacts(root, cfg, orgName, ref, { want, head, maxLinks }) {
  const local = usersIn(root, orgName, ref, undefined, maxLinks);
  const live = head ? usersIn(root, orgName, ref, head.id, maxLinks) : null;
  const keep = (r) => (want === 'writers' ? isWrite(r) : want === 'readers' ? !isWrite(r) && !['grants', 'withholds', 'mutes', 'shows'].includes(r.kind) : true);
  // one statement per component and per kind of use: it writes, it grants, or it reads (several read links of one component are one statement)
  const key = (r) => `${r.ref}|${isWrite(r) ? 'w' : ['grants', 'withholds', 'mutes'].includes(r.kind) ? r.kind : 'r'}|${r.runs ? 'runs' : 'idle'}`;
  const inLocal = new Map(local.rows.filter(keep).map((r) => [key(r), r]));
  const inOrg = new Map((live?.rows || []).filter(keep).map((r) => [key(r), r]));
  const facts = [];
  const gaps = [];
  let conflict = false;
  const readAt = head ? `${head.verified_at || head.ended_at}` : null;
  const reader = whoRead(root, orgName);
  for (const k of new Set([...inLocal.keys(), ...inOrg.keys()])) {
    const l = inLocal.get(k);
    const o = inOrg.get(k);
    const row = l || o;
    const where = l && o ? 'both' : l ? 'local' : 'org';
    const suggestion = mentionOnly(row);
    const sources = [...fileSources(l?.proofs), ...(o ? [{ type: 'org', ref: `snapshot ${head.id} of ${orgName}`, at: readAt, by: reader || undefined }] : [])];
    const base = `${row.ref} ${verbOf(row)} ${ref}`;
    let text;
    let state;
    if (!row.runs) { text = `${base}, in a version that does not run (a draft or a version that is not active).`; state = where === 'local' ? 'local-only' : 'not-running'; }
    else if (where === 'both') { text = `${base}.`; state = 'verified'; }
    else if (where === 'local') {
      text = head ? `${base} in your local files. The org, as it was read at ${readAt}, does not show this.` : `${base} in your local files.`;
      state = 'local-only';
      // a running link that the org, read fresh, does not have is a disagreement, not a detail
      if (head && !suggestion) conflict = true;
    } else { text = `${base} in the org, as it was read at ${readAt}. Your local files do not show this.`; state = 'org-only'; if (!suggestion) conflict = true; }
    // "state" says where the statement holds (local files, the org, both). Whether the version runs at all is its own answer.
    facts.push({ id: fid('usage', `${k}|${where}|${row.runs}`), kind: suggestion ? 'suggestion' : 'configuration', subject: row.ref, runs: row.runs, text: suggestion ? `${row.ref} names ${ref} in a text; that is a place to look, not a proven use.` : text, state, semantic: row.semantic, sources });
  }
  if (!head) gaps.push(`There is no snapshot of ${orgName}: these statements are about your local files. To hear what the org itself holds: orgtomo snapshot refresh ${orgName}`);
  for (const l of local.limits) gaps.push(`${l.area}: ${l.reason}`);
  if (!local.ok) gaps.push(local.why);
  // a list that was not read to its end: said, with the numbers, and the answer is a part. A link that was not read
  // is in neither view, so "only the local files have this" cannot be told from "not read": no disagreement is claimed.
  const short = [local, live].filter((v) => v && v.held > v.read).sort((a, b) => b.held - a.held)[0];
  const cut = short ? notAllRead(short.held, short.read, 'link(s) point at', ref, orgName, `orgtomo brain consumers ${orgName} ${ref} --limit 1000`) : null;
  return { facts, gaps, conflict: conflict && !cut, cut };
}

/**
 * The rule for every fact, whichever part of the service made it: a fact without a place it was seen is not a fact.
 * It is kept as a place to look (a suggestion) and says so. And "the org holds this" is only said with a read of the
 * org behind it.
 * @param {object[]} facts changed in place
 * @returns {object[]} the same list
 */
export function groundFacts(facts) {
  for (const f of facts) {
    const sources = f.sources || [];
    if (f.kind !== 'suggestion' && !sources.length) { f.kind = 'suggestion'; f.state = 'unverified'; f.text = `${f.text} (no file or org read stands behind this)`; }
    else if (f.state === 'org-only' && !sources.some((x) => x.type === 'org')) f.state = 'unverified';
  }
  return facts;
}

/**
 * What a component is, with the place its own definition was seen: its file in the local source tree, the org as it
 * was read, or both. A component that others name, and whose own file is in neither, has no definition here. That
 * is a gap of the answer, never a fact.
 * @returns {{fact: object|null, gap: string|null}}
 */
function definitionFact(root, orgName, ref, { head, reader }) {
  const local = quietly(() => G.card(root, orgName, ref, { snapshot: 'local' }));
  const live = head ? quietly(() => G.card(root, orgName, ref, { snapshot: head.id })) : null;
  const inFiles = Boolean(local?.in_source && local.path);
  const inOrg = Boolean(live?.in_source);
  const readAt = head ? `${head.verified_at || head.ended_at}` : null;
  if (!inFiles && !inOrg) return { fact: null, gap: `${ref} is named by other components, and its own definition was not read: no file of it is in your local files, and ${head ? `the org, as it was read at ${readAt}, did not hand it out` : 'the org was not read'}. What it is (its label, its type) is not stated here; only who names it.` };
  const c = inFiles ? local : live;
  const what = `${ref}${c.label ? ` ("${c.label}")` : ''}${c.facts?.field_type ? `, type ${c.facts.field_type}` : ''}`;
  const text = inFiles && inOrg ? `${what}, defined in ${local.path}.`
    : inFiles ? `${what}, defined in ${local.path}${head ? ` in your local files. The org, as it was read at ${readAt}, does not hold it.` : '.'}`
      : `${what}, held by the org as it was read at ${readAt}. Your local files do not have it.`;
  return { gap: null, fact: { id: fid('card', ref), kind: 'configuration', subject: ref, order: -1, text, state: inFiles && inOrg ? 'verified' : inFiles ? 'local-only' : 'org-only',
    sources: [...(inFiles ? [{ type: 'file', ref: local.path }] : []), ...(inOrg ? [{ type: 'org', ref: `snapshot ${head.id} of ${orgName}`, at: readAt, by: reader || undefined }] : [])] } };
}

function accessFacts(root, cfg, orgName, ref, { head, maxLinks }) {
  const { type, name } = parseRef(ref);
  const facts = [];
  const gaps = [];
  const snapshot = head?.id;
  let cut = false;
  for (const kind of ['grants', 'withholds', 'mutes']) {
    let got = { items: [], total: 0, truncated: false };
    try { got = G.linksAll(root, orgName, ref, { dir: 'in', kind, snapshot, max: maxLinks }); } catch { /* no such link kind in this map */ }
    if (got.truncated) { cut = true; gaps.push(notAllRead(got.total, got.items.length, `components hold a "${kind}" link to`, ref, orgName, `orgtomo brain links ${orgName} ${ref} --dir in --kind ${kind} --limit 500 --offset ${got.items.length}`)); }
    for (const r of got.items) {
      const verb = kind === 'grants' ? `grants ${r.detail || 'access'} on` : kind === 'mutes' ? 'takes away access to' : 'names without granting';
      facts.push({ id: fid('access', `${r.src}|${kind}|${r.detail || ''}`), kind: 'configuration', subject: r.src, text: `${r.src} ${verb} ${ref}. Who holds ${r.src} is not in metadata.`, state: head ? 'verified' : 'local-only', semantic: r.semantic,
        sources: [...fileSources(r.proofs), ...(head ? [{ type: 'org', ref: `snapshot ${head.id} of ${orgName}`, at: head.verified_at || head.ended_at }] : [])] });
    }
  }
  if (type === 'CustomField') {
    const personas = Object.keys(cfg.orgs?.orgs?.[orgName]?.personas || {});
    for (const persona of personas) {
      for (const action of ['read', 'edit']) {
        try {
          const a = fieldAccess(root, cfg, orgName, { field: name, action, persona, snapshot });
          facts.push({ id: fid('persona', `${persona}|${action}|${a.semantic}`), kind: 'configuration', subject: `Persona:${persona}`, text: `The test user "${persona}": ${action} is ${a.semantic} (${a.basis}). ${a.reasons[0] || ''}`.trim(), state: a.semantic === S.HOLD ? 'stale' : 'verified', semantic: a.semantic,
            sources: (a.sources || []).map((s) => ({ type: 'grant', ref: s.source })) });
        } catch (e) { gaps.push(`Access of "${persona}" could not be worked out: ${e.message}`); }
      }
    }
    if (!personas.length) gaps.push(`No test user is described for ${orgName} (orgs.yaml: personas), so the answer lists the grants and cannot say what one user may do.`);
  }
  gaps.push('Record access (sharing rules, roles, manual shares) is not in the map: this is about the object and the field only.');
  return { facts, gaps, conflict: false, cut };
}

function runFacts(root, orgName, objectName, event, { head }) {
  const r = G.runsOn(root, orgName, objectName, event, { snapshot: head?.id });
  const facts = [];
  const gaps = [];
  if (!r.known_object) return { facts, gaps: [`${objectName} is not an object in the map of ${orgName}.`], conflict: false, unsure: false };
  const source = [{ type: head ? 'org' : 'file', ref: head ? `snapshot ${head.id} of ${orgName}` : `the local map of ${orgName}, built ${r.built_at}` }];
  let n = 0;
  // what runs: the steps hold only components that are active
  for (const step of r.steps || []) {
    for (const it of step.items || []) {
      n += 1;
      facts.push({ id: fid('runs', `${step.step}|${it.ref}`), kind: 'configuration', subject: it.ref, order: n, text: `Step ${step.step} (${step.title}): ${it.ref}${it.status ? `, ${it.status}` : ''}${it.order_known && it.order ? `, trigger order ${it.order}` : ''}${it.entry ? `, when ${it.entry}` : ''}${it.writes?.length ? `; writes ${it.writes.join(', ')}` : ''}.`,
        runs: true, state: head ? 'verified' : 'local-only', sources: source });
    }
    if (step.note && (step.items || []).length > 1) gaps.push(`Step ${step.step}: ${step.note}`);
  }
  // what is configured for this save and switched off: said apart, after what runs, and never counted as running
  for (const it of r.does_not_run || []) {
    n += 1;
    facts.push({ id: fid('runs', `off|${it.ref}`), kind: 'configuration', subject: it.ref, order: 10_000 + n, runs: false, state: 'not-running', sources: source,
      text: `${it.step ? `Step ${it.step} (${it.step_title}): ` : ''}${it.ref} is configured here and does not run: ${it.why}.` });
  }
  // a status nobody stated: the component is named, and whether it runs is left open
  for (const it of r.not_known || []) gaps.push(`${it.ref} is configured for this save${it.step ? ` (step ${it.step}, ${it.step_title})` : ''}, and ${it.why}. Whether it runs is not known: it is not listed as running.`);
  if (!head) gaps.push(`There is no snapshot of ${orgName}: which flow version is active in the org is not known here, only what the local files say.`);
  gaps.push('What really ran for one record is only known from a recorded run. This is what the configuration says would run.');
  return { facts, gaps, conflict: false, unsure: (r.not_known || []).length > 0 };
}

function platformFacts(text, apiVersion) {
  const facts = [];
  const gaps = [];
  for (const rule of PLATFORM_RULES.filter((r) => r.match.test(text))) {
    const v = Number(apiVersion);
    const fits = rule.versions.filter((x) => (x.from === undefined || (Number.isFinite(v) && v >= x.from)) && (x.to === undefined || (Number.isFinite(v) && v <= x.to)));
    const ranged = rule.versions.some((x) => x.from !== undefined || x.to !== undefined);
    if (ranged && !Number.isFinite(v)) {
      // the rule depends on the API version and the version is not known: every branch is given with its range, none is picked
      for (const x of rule.versions) facts.push({ id: fid('platform', x.text), kind: 'platform-rule', subject: rule.id, text: x.text, state: 'scoped', sources: [rule.source] });
      gaps.push('The API version this is about is not known, so the rule is given for each range of versions and none is chosen.');
    } else for (const x of fits) facts.push({ id: fid('platform', x.text), kind: 'platform-rule', subject: rule.id, text: `${x.text}${ranged ? ` (this project: API ${v.toFixed(1)})` : ''}`, state: 'verified', sources: [rule.source] });
  }
  return { facts, gaps };
}

// ------------------------------------------------------------------ the service

const apiVersionOf = (root, cfg) => { if (cfg.pipeline.api_version) return Number(cfg.pipeline.api_version); const f = path.join(root, cfg.pipeline.source_dir || 'source', cfg.pipeline.build_org, 'sfdx-project.json'); return exists(f) ? Number(readJson(f, {}).sourceApiVersion) : NaN; };
/** The changes that were reported for an org and are still open: which component, since when, by which event. */
const reportedChanges = (root, orgName) => openDirtyMarks(root, orgName).map((m) => [String(m.ref).toLowerCase(), m.since, m.event_id ?? null, m.track ?? null]);
/**
 * What an answer rests on: the snapshot, the local map, the policy, the API version of the project, and the changes
 * that were reported for the org since it was read. When one changes, a stored answer and an open cursor are no longer good:
 * a stored answer that calls a component "verified" must not outlive the report that it was changed.
 */
const basisOf = (root, cfg, orgName, head, maxLinks = G.MAX_LINKS) => sha256(JSON.stringify([head?.id || null, quietly(() => G.graphSummary(root, orgName).built_at), policyRev(cfg), String(apiVersionOf(root, cfg)), Object.keys(cfg.orgs?.orgs?.[orgName]?.personas || {}), reportedChanges(root, orgName), ...(maxLinks === G.MAX_LINKS ? [] : [maxLinks])])).slice(0, 16);
const quietly = (fn, otherwise = null) => { try { return fn(); } catch { return otherwise; } };
const snippetOf = (root, cfg, src) => { try { const line = fs.readFileSync(path.join(root, src.ref), 'utf8').split('\n')[src.line - 1]; return line ? redactInside(line.trim().slice(0, 160), cfg.safety) : undefined; } catch { return undefined; } };
const KIND_ORDER = { configuration: 0, 'observed-run': 1, 'platform-rule': 2, suggestion: 3 };

/**
 * Answer one question.
 * @param {string} root
 * @param {object} cfg
 * @param {{question?: string, org?: string, limit?: number, cursor?: string, live?: boolean, user?: string, maxLinks?: number, allowOptional?: (w: {work: string}) => {ok: boolean, why?: string}}} q
 *   cursor: continue an answer that was cut (the question is taken from the cursor)
 *   maxLinks: the most links of one component that are read from the map for this answer (default and ceiling: MAX_LINKS of the map).
 *             When the map holds more, the answer says how many, is PARTIAL, and names the command that reads the rest.
 *   live: ask the org first whether something changed since the snapshot (a read; never for production)
 *   allowOptional: asked before work that only makes the answer nicer (source lines, more candidates). Checks of the facts never ask.
 * @returns {object} the answer: status, kind, question, scope, facts, candidates, gaps, coverage, next, cost
 */
export function ask(root, cfg, { question = '', org = null, limit = 12, cursor = null, live = false, user = observedActor(), maxLinks = G.MAX_LINKS, allowOptional = () => ({ ok: true }) } = {}) {
  if (!hasStore(root)) fail('This workspace has no engine store yet. Run: orgtomo migrate plan', 'MIGRATION_NEEDED');
  maxLinks = Math.max(1, Math.min(Math.floor(Number(maxLinks)) || G.MAX_LINKS, G.MAX_LINKS));
  const project = projectOf(root);
  const s = db(root);
  let offset = 0;
  let text = String(question || '').trim();
  let from = null;
  if (cursor) {
    from = s.get('SELECT * FROM answer_cursors WHERE id = ?', String(cursor));
    if (!from) fail('This cursor is not known here. It belongs to another project, or it was already used up. Ask the question again.', 'STALE_CURSOR');
    if (from.user !== user) fail('This cursor was given to another user. Ask the question again yourself.', 'CURSOR_SCOPE');
    if (from.project !== project.projectId) fail('This cursor belongs to another project.', 'CURSOR_SCOPE');
    if (from.expires_at <= nowIso()) fail(`This cursor is older than ${CURSOR_MINUTES} minutes. Ask the question again.`, 'STALE_CURSOR');
    if (org && getOrg(cfg, org).name !== from.org) fail(`This cursor continues an answer about "${from.org}".`, 'CURSOR_SCOPE');
    const still = basisOf(root, cfg, from.org, quietly(() => currentSnapshot(root, from.org)), maxLinks);
    if (still !== from.basis) fail('What this answer rested on has changed since the cursor was given (the map was built again, the org was read again, a change was reported for the org, or the settings changed). The rest of the old answer is not handed out. Ask the question again.', 'STALE_CURSOR');
    text = from.question; org = from.org; offset = from.offset; limit = from.page;
  }
  if (text.length < 3) fail('Ask a question in words.', 'BAD_QUESTION');
  if (text.length > 600) fail('A question has at most 600 characters. Name the component and what you want to know about it.', 'BAD_QUESTION');
  limit = Math.max(1, Math.min(Number(limit) || 12, MAX_FACTS));
  const shown = redactInside(text, cfg.safety);
  const scope = { project: project.projectId, company: cfg.orgs.company || null, org: null, snapshot: null, read_at: null, read_by: null };
  const out = (a) => record(root, user, { question: shown, scope, facts: [], candidates: [], gaps: [], coverage: { total: 0, shown: 0, from: 0, truncated: false }, next: null, ...a });

  // 1. this service only reads
  if (MUTATION.test(text)) return out({ kind: 'refused', status: 'REFUSED', gaps: ['A question here changes nothing: no record, no metadata, no setting. Work that changes an org goes through a ticket and its gates.'], next_safe_action: 'Open a ticket for the change: orgtomo ticket open <KEY>' });
  // 2. one project at a time
  if (CROSS.test(text)) return out({ kind: 'scope', status: 'NEEDS_SCOPE', gaps: [`An answer is about one project. This one is ${cfg.orgs.company || project.projectId}. Nothing of another project is read from here.`], candidates: Object.keys(cfg.orgs.orgs || {}).map((o) => ({ ref: `org:${o}`, why: `an org of this project (${cfg.orgs.orgs[o].role})`, score: 0 })), next_safe_action: 'Ask again for one org of this project: --org <name>' });

  // 3. which org
  const named = Object.keys(cfg.orgs.orgs || {}).filter((o) => new RegExp(`\\b(in|on|of|for|from)\\s+(the\\s+)?${o.replace(/[^A-Za-z0-9_-]/g, '')}\\b`, 'i').test(text));
  if (!org && named.length > 1) return out({ kind: 'scope', status: 'NEEDS_SCOPE', gaps: [`The question names ${named.join(' and ')}. An answer is about one org.`], candidates: named.map((o) => ({ ref: `org:${o}`, why: 'named in the question', score: 0 })), next_safe_action: 'Ask once per org, or name one: --org <name>' });
  // no org named: the org the map is built from when it has a map, else the build org
  const usual = [cfg.pipeline.brain_base, buildOrg(cfg).name].filter(Boolean);
  const o = getOrg(cfg, org || named[0] || usual.find((x) => quietly(() => G.graphExists(root, x), false)) || usual[0]);
  scope.org = o.name;
  if (!quietly(() => G.graphExists(root, o.name), false)) return out({ kind: 'scope', status: 'UNKNOWN', gaps: [`There is no map of ${o.name} in this workspace, so nothing can be said about it.`], next_safe_action: isProduction(o) && productionAccess(cfg) === 'disconnected' ? `${o.name} is production and is not connected. Ask about another org of the project.` : `Build the map first: orgtomo brain sync ${o.name}` });

  // 4. optionally a cheap look at the org first (never production, never a write)
  let looked = null;
  if (live && !isProduction(o)) looked = quietly(() => pollChanges(root, cfg, o.name), { ok: false, reason: 'the org could not be asked' });
  const head = quietly(() => currentSnapshot(root, o.name));
  if (head) { scope.snapshot = head.id; scope.read_at = head.verified_at || head.ended_at || null; scope.read_by = whoRead(root, o.name); }
  const basis = basisOf(root, cfg, o.name, head, maxLinks);

  // 5. the same question, the same state of the org and of the files: the same answer
  const digest = sha256(text.toLowerCase().replace(/\s+/g, ' '));
  const cacheKey = sha256(JSON.stringify([project.projectId, o.name, currentBinding(root, o.name)?.org_id || null, basis, digest, limit, offset, user]));
  if (!live) {
    const hit = s.get('SELECT body FROM answer_cache WHERE key = ?', cacheKey);
    if (hit) return record(root, user, { ...JSON.parse(hit.body), next: null }, { cache: 'hit', cursorFor: { text: shown, digest, project: project.projectId, org: o.name, basis, limit } });
  }

  // 6. what is it about, and what is asked
  const terms = termsOf(text);
  const intent = intentOf(text);
  const gaps = [];
  const skipped = [];
  let all = [];
  let conflict = false;
  let candidates = [];
  let subject = null;
  // something about the subject itself could not be shown: the answer is a part at most
  let limited = false;
  // the map holds more links than this answer read: the answer is a part, on every page of it
  let notAll = false;

  const platform = platformFacts(text, apiVersionOf(root, cfg));
  all.push(...platform.facts); gaps.push(...platform.gaps);

  let res = resolveSubject(root, o.name, terms, { snapshot: undefined });
  // An object is often named by a plain word ("what runs when a case is saved"). A question about a save is about
  // that object unless it holds a precise name. Any other question takes the object only when nothing else was found.
  if (res.by !== 'name' && (intent === 'runs' || (!res.ref && !res.candidates.length))) {
    const named = objectNamed(root, o.name, text, { snapshot: undefined });
    if (named.ref || (named.candidates.length && !res.ref)) res = named;
  }
  candidates = res.candidates;
  subject = res.ref || null;
  if (!subject && !platform.facts.length) {
    // a rule of the platform that nobody verified is not answered, and words of the question that happen to match a component do not change that
    if (PLATFORM_TOPIC.test(text)) return out({ kind: 'platform', status: 'UNKNOWN', gaps: ['No verified reference for this rule of the platform is on record (docs/VERIFICATION.md lists what was verified). It is not answered from memory.'], next_safe_action: 'Read the official Salesforce documentation for the API version of your project, and have the fact added with its source.' });
    if (candidates.length) return out({ kind: intent, status: 'NEEDS_SCOPE', candidates, gaps: ['More than one component fits the words of the question. Name the one you mean by its API name (for a field: Object.Field).'], next_safe_action: `Ask again with one of the candidates, for example: ${candidates[0].ref}` });
    const vague = !terms.words.length && !terms.api.length && !terms.quoted.length;
    return out({ kind: intent, status: vague ? 'NEEDS_SCOPE' : 'UNKNOWN', gaps: [vague ? 'The question names no component. Say which field, object, class or flow it is about.' : `Nothing in the map of ${o.name} matches ${[...terms.api, ...terms.words].slice(0, 5).map((w) => `"${w}"`).join(', ')}. That means it was not found in what the map can read; it does not mean it does not exist.`], next_safe_action: `Search the map: orgtomo brain find ${o.name} <words>` });
  }

  if (subject) {
    const { type, name } = parseRef(subject);
    if (intent === 'access') {
      const a = accessFacts(root, cfg, o.name, subject, { head, maxLinks });
      const w = usageFacts(root, cfg, o.name, subject, { want: 'writers', head, maxLinks });
      // "who can change it" has two halves: people (grants) and automation (writers). Both are given, apart.
      const alsoWriters = /\b(change|edit|update|write|modif|set)\w*\b/i.test(text);
      all.push(...a.facts, ...(alsoWriters ? w.facts : []));
      gaps.push(...a.gaps, ...w.gaps, ...(alsoWriters && w.cut ? [w.cut] : [])); conflict = conflict || w.conflict; notAll = notAll || a.cut || Boolean(alsoWriters && w.cut);
    } else if (intent === 'runs' && ['CustomObject', 'CustomField'].includes(type)) {
      const said = EVENT_WORDS.find(([, re]) => re.test(text))?.[0] || null;
      const objectName = type === 'CustomField' ? name.split('.')[0] : name;
      const r = runFacts(root, o.name, objectName, said || 'update', { head });
      all.push(...r.facts); gaps.push(...r.gaps); limited = limited || r.unsure;
      // "saved" is a new record or an old one. The answer is for one of the two, and says which.
      if (!said) gaps.push(`The question does not say whether the record is new. This is what runs when an existing ${objectName} record is updated. For a new record, ask: what runs when ${objectName} is created?`);
    } else {
      const u = usageFacts(root, cfg, o.name, subject, { want: intent === 'writers' ? 'writers' : intent === 'readers' ? 'readers' : 'all', head, maxLinks });
      all.push(...u.facts); gaps.push(...u.gaps, ...(u.cut ? [u.cut] : [])); conflict = conflict || u.conflict; notAll = notAll || Boolean(u.cut);
      if (intent === 'about' && !NEGATIVE.test(text)) {
        const d = definitionFact(root, o.name, subject, { head, reader: scope.read_by });
        if (d.fact) all.unshift(d.fact);
        else { gaps.push(d.gap); limited = true; }
      }
    }
    // how old is what we know about it
    const fresh = quietly(() => freshness(root, cfg, o.name, [subject]).items[0]);
    if (fresh?.dirty) { gaps.push(`${subject} may be out of date in ${o.name}: ${fresh.dirty.reason} (since ${fresh.dirty.since}). Read the org again before relying on this: orgtomo snapshot refresh ${o.name}`); for (const f of all) if (f.state === 'verified') f.state = 'stale'; }
    if (looked && !looked.ok) gaps.push(`The org was asked just now and did not answer (${looked.reason || 'no reason given'}). Nothing counts as checked again.`);
  }

  // no place, no fact: checked for every fact before anything is counted or a status is set
  groundFacts(all);

  // 7. "nothing else", "unused", "only": the map can show users; it cannot show that there are none
  const negative = NEGATIVE.test(text);
  const realFacts = all.filter((f) => f.kind !== 'suggestion');
  // 8. whether work is ready is not a question for this service
  if (READY.test(text)) gaps.push('Whether something is ready to deploy is decided by the gates of its ticket (tests, review, approvals), not here. This answer lists facts only.');

  // 9. order, cut, and say what was cut
  all.sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || (a.order || 0) - (b.order || 0) || a.subject.localeCompare(b.subject) || a.id.localeCompare(b.id));
  const total = all.length;
  let page = all.slice(offset, offset + limit);
  let size = 0;
  const fits = [];
  for (const f of page) { size += f.text.length + JSON.stringify(f.sources).length; if (size > MAX_CHARS && fits.length) break; fits.push(f); }
  page = fits;
  const truncated = offset + page.length < total;
  // the source line of each fact: helpful, not needed for the fact to stand
  const extra = allowOptional({ work: 'source lines for the facts' });
  if (extra.ok) for (const f of page) { const src = f.sources.find((x) => x.type === 'file' && x.line); if (src) { const line = snippetOf(root, cfg, src); if (line) f.snippet = line; } }
  else skipped.push(`source lines (${extra.why || 'the budget for optional work is used up'})`);

  let status;
  if (conflict) status = 'CONFLICT';
  else if (negative && subject && !realFacts.length) status = 'UNKNOWN';
  else if (!realFacts.length) status = 'UNKNOWN';
  else if (truncated || offset > 0 || !head || limited || notAll || all.some((f) => f.state === 'stale')) status = 'PARTIAL';
  else status = 'ANSWERED';
  if (negative && subject) gaps.unshift(realFacts.length ? 'The question asks whether nothing else is involved. The facts below show what is involved.' : `No use of ${subject} was found in what the map can read. That is not the same as "none": see the limits below.`);
  if (conflict) gaps.unshift(`The local files and ${o.name}, as it was read at ${scope.read_at}, do not say the same. Both statements are given. Find out which one is right before acting: orgtomo snapshot refresh ${o.name}, then compare.`);

  const answer = {
    kind: subject ? intent : platform.facts.length ? 'platform' : intent, status, question: shown, scope, subject, subject_how: res.how || null,
    facts: page, candidates, gaps: [...new Set(gaps)], skipped,
    coverage: { total, shown: page.length, from: offset, truncated },
    complete: !truncated && offset === 0 && !notAll,
    next_safe_action: conflict ? `orgtomo snapshot refresh ${o.name}` : truncated ? 'Read the rest with the cursor before concluding anything.' : notAll ? 'This answer did not read every link the map holds. Read the rest with the command its gaps name before concluding anything.' : !head ? `orgtomo snapshot refresh ${o.name}` : null,
  };
  if (!live && !skipped.length) s.tx(() => s.run('INSERT OR REPLACE INTO answer_cache (key, body, created_at) VALUES (?, ?, ?)', cacheKey, JSON.stringify(answer), nowIso()));
  return record(root, user, answer, { cache: 'miss', cursorFor: { text: shown, digest, project: project.projectId, org: o.name, basis, limit } });
}

/** Finish an answer: give it an id, a cursor when it was cut, its cost, and write it into the log. */
function record(root, user, answer, { cache = 'none', cursorFor = null } = {}) {
  const s = db(root);
  const id = newId('ans', 6);
  let next = null;
  if (cursorFor && answer.coverage?.truncated) {
    const cid = newId('cur', 8);
    const at = now();
    s.tx(() => s.run('INSERT INTO answer_cursors (id, question, digest, project, org, basis, user, offset, page, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      cid, cursorFor.text, cursorFor.digest, cursorFor.project, cursorFor.org, cursorFor.basis, user, answer.coverage.from + answer.coverage.shown, cursorFor.limit, at.toISOString(), new Date(at.getTime() + CURSOR_MINUTES * 60_000).toISOString()));
    next = { cursor: cid, expires_in_minutes: CURSOR_MINUTES };
  }
  const body = { id, at: nowIso(), ...answer, next };
  const chars = JSON.stringify(canonical(body)).length;
  // The size is measured. The token figure is an estimate from the size (about four characters a token), not a number from a model provider.
  body.cost = { chars, facts: body.facts.length, approx_tokens: Math.ceil(chars / 4), approx_tokens_method: 'estimated from the size of the answer, about four characters a token', cache };
  s.tx(() => s.run('INSERT INTO answers (id, at, user, org, kind, status, question, digest, chars, facts, cache) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, nowIso(), user, body.scope?.org || null, body.kind || null, body.status, body.question, sha256(body.question), chars, body.facts.length, cache));
  return body;
}

/** The part of an answer every surface must agree on: status, scope and the facts with their sources. */
export function canonical(a) {
  return { status: a.status, kind: a.kind, org: a.scope?.org || null, snapshot: a.scope?.snapshot || null, subject: a.subject || null,
    facts: (a.facts || []).map((f) => ({ id: f.id, kind: f.kind, text: f.text, state: f.state, ...(f.runs === false ? { runs: false } : {}), sources: (f.sources || []).map((x) => `${x.type}:${x.ref}${x.line ? `:${x.line}` : ''}`) })),
    gaps: a.gaps || [], truncated: Boolean(a.coverage?.truncated) };
}

/** Somebody used the answer as it is. Counted for the cost per accepted answer. */
export function acceptAnswer(root, id, { by = observedActor() } = {}) {
  const s = db(root);
  const row = s.get('SELECT * FROM answers WHERE id = ?', String(id)) || fail(`No answer ${id} in this project.`, 'NOT_FOUND');
  if (['REFUSED', 'NEEDS_SCOPE'].includes(row.status)) fail(`Answer ${id} is ${row.status}: there is nothing in it to accept.`, 'NOT_AN_ANSWER');
  s.tx(() => s.run('UPDATE answers SET accepted_at = ?, accepted_by = ? WHERE id = ?', nowIso(), by, id));
  return { id, accepted_by: by };
}

/** How many answers were given, how many accepted, and the size per accepted answer. */
export function answerStats(root) {
  if (!hasStore(root)) return { answers: 0, accepted: 0 };
  const s = db(root);
  const all = s.all('SELECT status, chars, cache, accepted_at FROM answers');
  const accepted = all.filter((r) => r.accepted_at);
  const chars = all.reduce((n, r) => n + Number(r.chars), 0);
  return {
    answers: all.length, by_status: Object.fromEntries(STATUSES.map((st) => [st, all.filter((r) => r.status === st).length]).filter(([, n]) => n)),
    from_cache: all.filter((r) => r.cache === 'hit').length, accepted: accepted.length, chars,
    chars_per_accepted_answer: accepted.length ? Math.round(chars / accepted.length) : null,
    approx_tokens_per_accepted_answer: accepted.length ? Math.ceil(chars / accepted.length / 4) : null,
    note: 'Sizes are measured. Token figures are estimates from the size (about four characters a token). Tokens a model really used are only known when the host reports them.',
  };
}

/** The same answer as a page for the vault. */
export function renderAnswer(a) {
  const src = (x) => (x.type === 'file' ? `\`${x.ref}${x.line ? `:${x.line}` : ''}\`` : x.type === 'org' ? `${x.ref}${x.at ? `, read ${x.at}` : ''}${x.by ? ` by ${x.by}` : ''}` : `${x.ref}${x.at ? ` (${x.at})` : ''}`);
  const lines = [
    formatFrontmatter({ type: 'answer', id: a.id, status: a.status, org: a.scope?.org || '', snapshot: a.scope?.snapshot || '', at: a.at || nowIso() }),
    `# ${a.question}`, '',
    `**Status:** ${a.status}${a.subject ? `  \n**About:** \`${a.subject}\`${a.subject_how ? ` (${a.subject_how})` : ''}` : ''}  \n**Org:** ${a.scope?.org || 'none'}${a.scope?.read_at ? `, as it was read at ${a.scope.read_at}${a.scope.read_by ? ` by ${a.scope.read_by}` : ''}` : ', from the local files only'}`, '',
    '## Facts', '',
    ...(a.facts.length ? a.facts.map((f) => `- \`${f.id}\` (${f.kind}, ${f.state}) ${f.text}${f.sources.length ? `  \n  Source: ${f.sources.map(src).join('; ')}` : ''}`) : ['_None._']), '',
    ...(a.candidates?.length ? ['## Which one do you mean', '', ...a.candidates.map((c) => `- \`${c.ref}\`: ${c.why}`), ''] : []),
    '## What this answer does not show', '',
    ...(a.gaps.length ? a.gaps.map((g) => `- ${g}`) : ['_Nothing was left out._']), '',
    ...(a.coverage?.truncated ? [`_${a.coverage.shown} of ${a.coverage.total} facts are here. The answer was cut; read on with the cursor before concluding anything._`, ''] : []),
  ];
  return lines.join('\n');
}

/** Write the page of an answer into the vault. @returns {string} the path, relative to the workspace */
export function saveAnswer(root, a) {
  const file = path.join(layout(root).vault, 'answers', `${a.id}.md`);
  writeText(file, renderAnswer(a));
  return path.relative(root, file);
}
