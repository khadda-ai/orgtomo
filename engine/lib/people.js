// People profiles: how each colleague or client likes to be written to.
// Only work-communication facts are stored (role, level of Salesforce
// knowledge, preferred detail, language, their own words for things). The
// schema has no free-form personal fields.
//
// Agents may only propose. A profile changes when a person sets a value or
// confirms a proposal, and each reader preference (the role they read as,
// language, detail, glossary) records that it was verified that way. The
// reader views (views.js) use verified preferences only.
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { validateContract } from './schema.js';
import { resolveLang } from './i18n/index.js';
import { exists, readJson, writeJson, writeText, nowIso, slug, fail, formatFrontmatter, pad, sha256 } from './util.js';

const file = (root) => path.join(layout(root).state, 'people.json');
const load = (root) => readJson(file(root), { people: {}, proposals: [] });
export const enabled = (cfg) => cfg.features.people_profiles?.enabled === true;
const requireOn = (cfg) => enabled(cfg) || fail('People profiles are switched off (features.yaml: people_profiles.enabled).', 'FEATURE_OFF');

/** The preferences that decide how a result is shown to a person. Each one counts only after a person verified it. */
export const PREFERENCES = ['view_role', 'language', 'detail_level', 'glossary'];

export const listPeople = (root) => Object.values(load(root).people);
export const listProposals = (root) => load(root).proposals.filter((p) => p.status === 'pending');

/**
 * The key a person is stored under. Normally the short form of the name
 * ("dana-lee"). Two different names can have the same short form ("Dana Lee",
 * "Dana-Lee"), and a name without Latin letters has none: then the key is made
 * from the name itself, so that two people never share one profile.
 */
function idFor(db, name) {
  const want = String(name).trim().toLowerCase();
  const have = Object.keys(db.people).find((k) => db.people[k].name.toLowerCase() === want);
  if (have) return have;
  const short = slug(name);
  return short === 'untitled' || db.people[short] ? `${short === 'untitled' ? 'person' : short}-${sha256(want).slice(0, 8)}` : short;
}

/** Find a person by name or alias (case-insensitive). */
export function findPerson(root, name) {
  const n = String(name).trim().toLowerCase();
  return listPeople(root).find((p) => p.name.toLowerCase() === n || (p.aliases || []).some((a) => a.toLowerCase() === n)) || null;
}

/** Words that carry the state of a result. No glossary may change them. */
const NEVER_REWORDED = new Set(['unknown', 'none', 'zero', 'nothing', 'no', 'not', 'never', 'pass', 'passed', 'fail', 'failed', 'hold', 'blocked', 'stale']);

/**
 * A glossary: the words a person uses for things ("say release, not deploy").
 * Written as a list of { term, say } or as "term=>say;term=>say". A term is a
 * plain word. It can never be an API name or an id: those are never reworded.
 */
export function parseGlossary(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(';').map((x) => x.trim()).filter(Boolean).map((pair) => { const i = pair.indexOf('=>'); return i < 1 ? { term: pair, say: '' } : { term: pair.slice(0, i).trim(), say: pair.slice(i + 2).trim() }; });
  const seen = new Set();
  return list.map((g) => {
    const term = String(g?.term ?? '').trim();
    const say = String(g?.say ?? '').trim();
    if (/[_:.\/`]|\d/.test(term)) fail(`"${term}" looks like an API name or an id. Those are never reworded; a glossary is for plain words.`, 'BAD_GLOSSARY');
    if (NEVER_REWORDED.has(term.toLowerCase())) fail(`"${term}" is a word that says how a result stands (unknown, none, pass, fail ...). It is never reworded: "unknown" must not read as "none".`, 'BAD_GLOSSARY');
    if (/\d/.test(say)) fail(`"${say}" has a number in it. A glossary rewords a word; it never brings a number into a result.`, 'BAD_GLOSSARY');
    if (term.length < 2 || say.length < 2 || term.length > 40 || say.length > 60) fail(`A glossary entry is written "word=>their word" (2 to 40 letters each side). Got "${term}=>${say}".`, 'BAD_GLOSSARY');
    if (seen.has(term.toLowerCase())) fail(`The glossary names "${term}" twice.`, 'BAD_GLOSSARY');
    seen.add(term.toLowerCase());
    return { term, say };
  });
}

/** Bring the fields a caller gave into the stored form: a known language as its id, a glossary as a list. */
function tidy(fields) {
  const out = { ...fields };
  if (out.language !== undefined) { const l = resolveLang(out.language); if (l.known) out.language = l.lang; }
  if (out.glossary !== undefined) out.glossary = parseGlossary(out.glossary);
  return out;
}

/**
 * A person sets or updates a profile. `fields` is a partial person object.
 * Every caller is a human door (the slash command, the control panel, a human
 * action), so a reader preference written here counts as verified.
 * @param {{source?: string, basis?: string}} how basis: where a confirmed proposal was observed
 */
export function setPerson(root, cfg, name, fields, { source = 'human', basis } = {}) {
  requireOn(cfg);
  const db = load(root);
  const id = idFor(db, name);
  const before = db.people[id];
  const given = tidy(fields);
  const next = { ...(before || { name: name.trim(), side: 'internal' }), ...given, name: (before?.name || name).trim() };
  const { updated_at, sources, verified, ...shape } = next;
  const errors = validateContract(shape, 'person');
  if (errors.length) fail(`Profile not saved:\n- ${errors.join('\n- ')}`, 'BAD_CONTRACT');
  const at = nowIso();
  // A profile from before 0.4 has no record of who verified what. Only a person could write it, so what it holds was set by a person.
  const old = before && !verified && (sources || []).includes('human') ? Object.fromEntries(PREFERENCES.filter((k) => before[k] !== undefined).map((k) => [k, { at: before.updated_at || at, by: 'human', basis: 'set before 0.4' }])) : {};
  const marks = { ...(verified || old) };
  for (const k of PREFERENCES) if (given[k] !== undefined) marks[k] = { at, by: 'human', ...(basis ? { basis } : {}) };
  db.people[id] = { ...shape, updated_at: at, sources: [...new Set([...(sources || []), source])], verified: marks };
  writeJson(file(root), db);
  renderPeople(root);
  return db.people[id];
}

export function removePerson(root, cfg, name) {
  const db = load(root);
  const want = String(name).trim().toLowerCase();
  const id = Object.keys(db.people).find((k) => db.people[k].name.toLowerCase() === want) || fail(`No profile for "${name}".`);
  delete db.people[id];
  writeJson(file(root), db);
  const note = path.join(layout(root).vault, 'people', `${id}.md`);
  if (exists(note)) fs.rmSync(note);
  renderPeople(root);
  return { removed: name };
}

/** An agent noticed something (for example in a meeting). It waits for the human. */
export function proposeProfileNote(root, cfg, { person, note, basis, actor }) {
  requireOn(cfg);
  if (!note || note.trim().length < 5) fail('The note is empty.');
  if (!basis) fail('Say where this was observed (meeting id or ticket key).');
  const db = load(root);
  const rec = { id: `P-${pad(db.proposals.length + 1, 4)}`, person: person.trim(), note: note.trim(), basis, by: actor || 'agent', at: nowIso(), status: 'pending' };
  db.proposals.push(rec);
  writeJson(file(root), db);
  return rec;
}

/**
 * An agent proposes a reader preference (the role a person reads as, their
 * language, how much detail, a glossary). Nothing changes until a person confirms it.
 * @param {{person: string, field: string, value: unknown, basis: string, actor?: string}} p
 */
export function proposePreference(root, cfg, { person, field, value, basis, actor }) {
  requireOn(cfg);
  if (!PREFERENCES.includes(field)) fail(`"${field}" is not a reader preference. Preferences: ${PREFERENCES.join(', ')}.`, 'BAD_PREFERENCE');
  if (!String(person || '').trim()) fail('Name the person.');
  if (!basis) fail('Say where this was observed (meeting id or ticket key).');
  const tidied = tidy({ [field]: value })[field];
  const errors = validateContract({ name: String(person).trim(), side: 'internal', [field]: tidied }, 'person');
  if (errors.length) fail(`Not proposed:\n- ${errors.join('\n- ')}`, 'BAD_CONTRACT');
  const db = load(root);
  const rec = { id: `P-${pad(db.proposals.length + 1, 4)}`, person: String(person).trim(), field, value: tidied, note: `${field} = ${typeof tidied === 'string' ? tidied : JSON.stringify(tidied)}`, basis, by: actor || 'agent', at: nowIso(), status: 'pending' };
  db.proposals.push(rec);
  writeJson(file(root), db);
  return rec;
}

/** Human accepts a proposal: a note is added to "prefers" (or "avoid"); a preference is stored and marked as verified. */
export function confirmProposal(root, cfg, id, { as = 'prefers', accept = true } = {}) {
  const db = load(root);
  const p = db.proposals.find((x) => x.id === id && x.status === 'pending') || fail(`No pending proposal ${id}.`);
  p.status = accept ? 'accepted' : 'rejected';
  writeJson(file(root), db);
  if (!accept) return p;
  if (p.field) { setPerson(root, cfg, p.person, { [p.field]: p.value }, { source: `confirmed ${p.id} (${p.basis})`, basis: p.basis }); return p; }
  const cur = findPerson(root, p.person);
  setPerson(root, cfg, p.person, { [as]: [...new Set([...(cur?.[as] || []), p.note])] }, { source: `confirmed ${p.id} (${p.basis})` });
  return p;
}

/** Notes that still wait and rest on something that was removed (a deleted meeting) are dropped with it. Confirmed ones are a human decision and stay. */
export function dropProposalsByBasis(root, basis) {
  const db = load(root);
  const hit = db.proposals.filter((p) => p.status === 'pending' && p.basis === basis);
  if (!hit.length) return { dropped: 0 };
  for (const p of hit) { p.status = 'removed'; p.note = ''; if (p.field) p.value = null; }
  writeJson(file(root), db);
  return { dropped: hit.length };
}

/** What the Scribe needs for a set of recipients. Unknown names come back as such. */
export function audienceBrief(root, cfg, names) {
  if (!enabled(cfg)) return { enabled: false, people: [], unknown: names };
  const people = names.map((n) => findPerson(root, n)).filter(Boolean);
  return { enabled: true, people, unknown: names.filter((n) => !findPerson(root, n)) };
}

const isVerified = (p, field) => Boolean(p.verified?.[field]) || (!p.verified && (p.sources || []).includes('human'));

/**
 * How a result is shown to one person: the role they read as, language, detail
 * and glossary. Only verified values are used. A role that nobody verified is
 * null: no role is guessed from a job title.
 * @returns {{name: string, known: boolean, role: string|null, lang: string, detail: string, glossary: {term: string, say: string}[], unverified: string[], language_fallback?: string}}
 */
export function preferencesOf(root, cfg, name) {
  const defaults = { lang: resolveLang(cfg.features.language?.default).lang, detail: 'medium' };
  const p = enabled(cfg) ? findPerson(root, name) : null;
  if (!p) return { name: String(name), known: false, role: null, lang: defaults.lang, detail: defaults.detail, glossary: [], unverified: [] };
  const ok = (f) => p[f] !== undefined && isVerified(p, f);
  const lang = ok('language') ? resolveLang(p.language) : { lang: defaults.lang, known: true };
  return {
    name: p.name, known: true, role: ok('view_role') ? p.view_role : null, lang: lang.lang, detail: ok('detail_level') ? p.detail_level : defaults.detail,
    glossary: ok('glossary') ? p.glossary : [], unverified: PREFERENCES.filter((f) => p[f] !== undefined && !isVerified(p, f)),
    ...(ok('language') && !lang.known ? { language_fallback: p.language } : {}),
  };
}

function renderPeople(root) {
  const dir = path.join(layout(root).vault, 'people');
  const entries = Object.entries(load(root).people);
  const people = entries.map(([, p]) => p);
  const keyOf = new Map(entries.map(([k, p]) => [p, k]));
  for (const p of people) {
    writeText(path.join(dir, `${keyOf.get(p)}.md`), `${formatFrontmatter({ type: 'person', name: p.name, side: p.side, role: p.role, company: p.company, salesforce_knowledge: p.salesforce_knowledge, detail_level: p.detail_level, language: p.language, view_role: p.view_role, aliases: p.aliases, updated: p.updated_at })}# ${p.name}\n\n${p.role ? `**Role:** ${p.role}${p.company ? `, ${p.company}` : ''}  \n` : ''}**Side:** ${p.side}  \n**Salesforce knowledge:** ${p.salesforce_knowledge || 'not set'}  \n**Detail level:** ${p.detail_level || 'not set'}  \n**Reads as:** ${p.view_role || 'not set'}  \n**Language:** ${p.language || 'not set'}\n\n## Write to them like this\n\n${(p.prefers || []).map((x) => `- ${x}`).join('\n') || '_Nothing recorded yet._'}\n\n## Avoid\n\n${(p.avoid || []).map((x) => `- ${x}`).join('\n') || '_Nothing recorded yet._'}\n\n## Their words for things\n\n${(p.glossary || []).map((g) => `- ${g.term} → ${g.say}`).join('\n') || '_Nothing recorded yet._'}\n\n## Where this comes from\n\n${(p.sources || []).map((x) => `- ${x}`).join('\n')}\n`);
  }
  writeText(path.join(dir, 'People.md'), `${formatFrontmatter({ type: 'people-index', updated: nowIso() })}# People\n\nWork-communication profiles used to tailor drafts. Nothing personal is stored here.\n\n| Name | Side | Role | Salesforce knowledge | Detail |\n|---|---|---|---|---|\n${people.map((p) => `| [[people/${keyOf.get(p)}\\|${p.name}]] | ${p.side} | ${p.role || ''} | ${p.salesforce_knowledge || ''} | ${p.detail_level || ''} |`).join('\n')}\n`);
}
