// Typed read tools of the engine's MCP server: one tool per question, each
// with a checked list of arguments and an answer of bounded size.
//
//   orgtomo_status         one ticket: where it stands and what happens next
//   orgtomo_work_queue     every open ticket and what waits for whom
//   orgtomo_evidence       the receipts of a ticket, or one receipt with its saved result
//   orgtomo_claims         what the engine itself checked for a ticket
//   orgtomo_scope_health   which org and user each org name is bound to, and what needs attention
//   orgtomo_graph          the org map: find, card, links, neighbours, runs-on, tests, unknowns
//   orgtomo_impact         what a change to one component touches
//   orgtomo_ask            a question in words about one org, answered with facts that have a source
//
// Rules for every tool here:
//   - It only reads. No tool in this file writes to an org, to a ticket or to a file.
//   - Arguments are requests. An argument that is not in the tool's list, or has
//     the wrong type, stops the call with a message that names it. Nothing in the
//     arguments says who the caller is: there is no "actor" here.
//   - A ticket and an org must belong to this workspace. Paths are not accepted.
//   - The answer is structured and bounded. When it was cut, it says so, says
//     how much there is, and gives the argument that fetches the next part.
// They call the same engine functions the command line uses.
import { loadTicket, listTickets, next as nextStep, summary } from '../ticket.js';
import { listReceipts, getReceipt, verifyReceipt, KINDS } from '../receipts.js';
import { listClaims, acceptanceStatus } from '../claims.js';
import { listBindings, scopeReceipts, productionAccess } from '../binding.js';
import { listJobs, listLeases, lockService } from '../leases.js';
import { listEffects } from '../effects.js';
import { credentialIsolation } from '../sfcli.js';
import { projectOf } from '../scope.js';
import { hasStore } from '../store.js';
import { ask as askQuestion } from '../answers.js';
import { packOrg } from '../brain.js';
import * as G from '../graph/query.js';
import { maskAddress } from '../guards/data.js';
import { now, fail, OrgtomoError } from '../util.js';

/** Most items in one answer, and the most characters. A caller may ask for less, never for more. */
export const MAX_ITEMS = 100;
export const MAX_CHARS = Number(process.env.ORGTOMO_MCP_MAX_CHARS) || 60_000;

const KEY = { type: 'string', pattern: '^[A-Z][A-Z0-9_]*-[0-9]+$', maxLength: 40, description: 'Ticket key, for example ABC-123' };
const ORG = { type: 'string', pattern: '^[a-z][a-z0-9_-]*$', maxLength: 40, description: 'Org name from the configuration (not an alias), for example dev. Default: the org the org map is built from.' };
const REF = { type: 'string', maxLength: 200, description: 'Component as Type:Name, for example ApexClass:CaseService or CustomField:Case.Priority' };
const LIMIT = { type: 'integer', minimum: 1, maximum: MAX_ITEMS, description: `How many items to return (1 to ${MAX_ITEMS}, default 25)` };
const OFFSET = { type: 'integer', minimum: 0, maximum: 1_000_000, description: 'Where to start. Use the value of page.next.offset from the answer before.' };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const PAGE = { type: 'object', properties: { offset: { type: 'integer' }, shown: { type: 'integer' }, total: { type: 'integer' }, truncated: { type: 'boolean' }, next: { type: ['object', 'null'] }, note: { type: 'string' } }, required: ['shown', 'total', 'truncated', 'next'] };
const OUT = (extra = {}) => ({ type: 'object', properties: { tool: { type: 'string' }, ok: { type: 'boolean' }, page: PAGE, ...extra }, required: ['tool', 'ok'] });
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Check arguments against a schema. Supports what the tools here use: object,
 * string, integer, boolean, enum, pattern, minimum, maximum, maxLength.
 * @returns {string|null} what is wrong, in words a caller can act on
 */
export function argumentProblem(schema, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return 'The arguments must be one JSON object.';
  const known = Object.keys(schema.properties || {});
  for (const k of Object.keys(args)) if (!known.includes(k)) return `Unknown argument "${k}". This tool takes: ${known.join(', ') || '(no arguments)'}.`;
  for (const k of schema.required || []) if (args[k] === undefined || args[k] === null || args[k] === '') return `Missing argument "${k}": ${schema.properties[k].description || ''}`.trim();
  for (const [k, v] of Object.entries(args)) {
    const s = schema.properties[k];
    if (v === undefined || v === null) continue;
    const type = Number.isInteger(v) ? 'integer' : typeof v;
    if (s.type === 'integer' ? !Number.isInteger(v) : type !== s.type && !(s.type === 'number' && type === 'integer')) return `"${k}" must be ${s.type === 'integer' ? 'a whole number' : `a ${s.type}`}, not ${Array.isArray(v) ? 'a list' : typeof v}.`;
    if (s.enum && !s.enum.includes(v)) return `"${k}" must be one of: ${s.enum.join(', ')}.`;
    if (typeof v === 'string' && s.maxLength && v.length > s.maxLength) return `"${k}" is too long (at most ${s.maxLength} characters).`;
    if (typeof v === 'string' && s.pattern && !new RegExp(s.pattern).test(v)) return `"${k}" does not look right: ${s.description || s.pattern}`;
    if (typeof v === 'number' && s.minimum !== undefined && v < s.minimum) return `"${k}" must be at least ${s.minimum}.`;
    if (typeof v === 'number' && s.maximum !== undefined && v > s.maximum) return `"${k}" must be at most ${s.maximum}.`;
  }
  return null;
}

/**
 * One page of a list, with what a caller needs to go on.
 * @returns {{items: unknown[], page: {offset: number, shown: number, total: number, truncated: boolean, next: {offset: number}|null, note?: string}}}
 */
export function pageOf(all, { limit = 25, offset = 0 } = {}) {
  const from = Math.min(Math.max(0, offset), all.length);
  const items = all.slice(from, from + Math.min(limit, MAX_ITEMS));
  const end = from + items.length;
  const more = end < all.length;
  return { items, page: { offset: from, shown: items.length, total: all.length, truncated: more, next: more ? { offset: end } : null, ...(more ? { note: `Showing ${items.length} of ${all.length}. For the next part call again with offset ${end}.` } : {}) } };
}

/**
 * Keep an answer under the size limit by giving back fewer items. The answer
 * then says that it was cut and where the next part starts.
 */
export function fitToSize(answer, listKey, max = MAX_CHARS) {
  const list = answer[listKey];
  if (!Array.isArray(list) || JSON.stringify(answer).length <= max) return answer;
  let keep = list.length;
  while (keep > 0 && JSON.stringify({ ...answer, [listKey]: list.slice(0, keep) }).length > max - 300) keep = Math.floor(keep * 0.7);
  const offset = answer.page?.offset || 0;
  const total = answer.page?.total ?? list.length;
  return { ...answer, [listKey]: list.slice(0, keep), page: { offset, shown: keep, total, truncated: true, next: { offset: offset + keep }, note: `The answer was cut to stay under ${max} characters: ${keep} of ${total} are here. For the next part call again with offset ${offset + keep}${keep === 0 ? ' and a smaller question (one item is larger than the limit)' : ''}.` } };
}

const ticketOf = (root, key) => loadTicket(root, key);
const orgOf = (root, cfg, name) => {
  const org = name || packOrg(root, cfg);
  if (!Object.hasOwn(cfg.orgs?.orgs || {}, org)) fail(`"${org}" is not an org of this workspace. Known: ${Object.keys(cfg.orgs?.orgs || {}).join(', ')}.`, 'UNKNOWN_ORG');
  return org;
};
const turn = (root, cfg, key) => { const n = nextStep(root, cfg, key); return { status: n.status, stage: n.stage, awaiting: n.awaiting || null, say: n.say, do: (n.do || []).map((s) => ({ who: s.who, action: s.action === 'spawn' ? `work on stage "${n.stage}"` : String(s.action || '').split('\n')[0].slice(0, 300), ...(s.then ? { then: s.then } : {}), ...(s.optional ? { optional: true } : {}) })) }; };

/** name -> { description, inputSchema, outputSchema, list?: key of the list that may be cut, run(root, cfg, args) } */
const DEFS = {
  orgtomo_status: {
    description: 'One ticket: its status and stage, and what the engine says happens next and who does it. Read-only.',
    inputSchema: obj({ ticket: KEY }, ['ticket']),
    outputSchema: OUT({ ticket: { type: 'object' }, next: { type: 'object' } }),
    run: (root, cfg, a) => ({ ticket: summary(ticketOf(root, a.ticket)), next: turn(root, cfg, a.ticket) }),
  },
  orgtomo_work_queue: {
    description: 'Open tickets and what each one waits for (an agent role or the human), plus work on an org that is running or whose end is not known. Read-only.',
    inputSchema: obj({ waiting_for: { type: 'string', enum: ['anyone', 'human', 'agent'], description: 'Only tickets that wait for the human, or for an agent. Default: anyone.' }, include_done: { type: 'boolean', description: 'Also list finished tickets' }, limit: LIMIT, offset: OFFSET }),
    outputSchema: OUT({ tickets: { type: 'array' }, counts: { type: 'object' }, org_work: { type: 'object' } }),
    list: 'tickets',
    run(root, cfg, a) {
      const rows = listTickets(root).filter((t) => a.include_done || t.status !== 'done').map((t) => {
        let who = null; let what = null;
        try { const n = turn(root, cfg, t.key); who = n.do[0]?.who || null; what = n.do[0]?.action || n.say; } catch (e) { what = `The next step could not be worked out: ${e.message}`; }
        return { ...summary(t), next_actor: who, next_action: what ? String(what).slice(0, 240) : null };
      });
      const want = a.waiting_for || 'anyone';
      const mine = rows.filter((r) => want === 'anyone' || (want === 'human' ? r.next_actor === 'human' : r.next_actor && r.next_actor !== 'human'));
      const { items, page } = pageOf(mine, a);
      const jobs = listJobs(root).filter((j) => !['done', 'failed'].includes(j.state));
      const effects = listEffects(root, { open: true });
      return {
        counts: { open: rows.filter((r) => r.status !== 'done').length, waiting_for_human: rows.filter((r) => r.next_actor === 'human').length, waiting_for_agent: rows.filter((r) => r.next_actor && r.next_actor !== 'human').length, blocked: rows.filter((r) => r.status === 'blocked').length },
        tickets: items, page,
        org_work: { not_finished: jobs.slice(0, 20).map((j) => ({ id: j.id, ticket: j.ticket, kind: j.kind, org: j.org, state: j.state, updated_at: j.updated_at })), end_not_known: effects.slice(0, 20).map((e) => ({ id: e.id, ticket: e.ticket, kind: e.kind, target: e.target, state: e.state })), totals: { not_finished: jobs.length, end_not_known: effects.length } },
      };
    },
  },
  orgtomo_evidence: {
    description: 'The receipts of a ticket (what the engine itself observed). With "id": one receipt, whether it is still sound, and its saved result. Results are the masked ones the engine stored. The login user name of an org is masked. Read-only.',
    inputSchema: obj({ ticket: KEY, id: { type: 'string', pattern: '^E[0-9]{3,}$', maxLength: 12, description: 'Receipt id, for example E012' }, kind: { type: 'string', enum: KINDS, description: 'Only receipts of this kind' }, limit: LIMIT, offset: OFFSET, payload_offset: { type: 'integer', minimum: 0, maximum: 100_000_000, description: 'With "id": where to go on in a long saved result. Use the value of payload.next.payload_offset from the answer before.' } }, ['ticket']),
    outputSchema: OUT({ receipts: { type: 'array' }, receipt: { type: 'object' }, payload: { type: 'object' } }),
    list: 'receipts',
    run(root, cfg, a) {
      ticketOf(root, a.ticket);
      if (a.id) {
        const r = getReceipt(root, a.ticket, a.id) || fail(`No receipt ${a.id} on ${a.ticket}.`, 'NO_RECEIPT');
        const v = verifyReceipt(root, a.ticket, a.id);
        // The login user name of an org is not shown to a caller: that somebody read is useful, the address is not.
        // The engine keeps the full name in its own records (it compares it with the live one before a write); it is
        // masked here, where an agent or an MCP caller reads it, in the scope and wherever the saved result names one.
        const hideUser = (u) => (typeof u !== 'string' || !u ? u : u.includes('@') ? maskAddress(u) : `${u[0]}***`);
        const hidden = (x) => (Array.isArray(x) ? x.map(hidden) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'principal' ? hideUser(y) : hidden(y)])) : x);
        const text = v.ok ? JSON.stringify(hidden(v.payload ?? null)) : '';
        const from = Math.min(a.payload_offset || 0, text.length);
        const head = { receipt: { id: r.id, kind: r.kind, org: r.org, actor: r.actor, at: r.at, ok: r.ok, status: r.status, summary: String(r.summary || '').slice(0, 400), command: String(r.command || '').slice(0, 1000), scope: hidden(r.scope) }, sound: v.ok, ...(v.ok ? {} : { not_sound_because: v.reason }) };
        // The text is sent inside JSON, where a quote or a line break takes two characters. So the part is sized by what the answer weighs, not by its own length.
        const build = (n) => { const part = text.slice(from, from + n); const more = from + part.length < text.length; return { ...head, payload: { text: part, offset: from, shown: part.length, total: text.length, truncated: more, next: more ? { payload_offset: from + part.length } : null, ...(more ? { note: `The saved result is ${text.length} characters; ${part.length} are here. For the next part call again with payload_offset ${from + part.length}.` } : {}) } }; };
        let n = Math.max(200, MAX_CHARS - 1500);
        let out = build(n);
        while (n > 200 && JSON.stringify({ tool: 'orgtomo_evidence', ok: true, ...out }).length > MAX_CHARS - 50) { n = Math.max(200, Math.floor(n * 0.8)); out = build(n); }
        return out;
      }
      const all = listReceipts(root, a.ticket).filter((r) => !a.kind || r.kind === a.kind).map((r) => ({ id: r.id, kind: r.kind, org: r.org, actor: r.actor, at: r.at, ok: r.ok, status: r.status, summary: r.summary }));
      const { items, page } = pageOf(all, a);
      return { ticket: a.ticket, receipts: items, page };
    },
  },
  orgtomo_claims: {
    description: 'What the engine checked for a ticket: per acceptance criterion PASS, FAIL, HOLD or NONE, and the claims behind it with the receipt each one rests on. A HOLD is never a pass. Read-only.',
    inputSchema: obj({ ticket: KEY, acceptance: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]*$', maxLength: 40, description: 'Only claims of this acceptance criterion, for example AC1' }, current_only: { type: 'boolean', description: 'Leave out claims that were revoked or replaced' }, limit: LIMIT, offset: OFFSET }, ['ticket']),
    outputSchema: OUT({ acceptance: { type: 'array' }, claims: { type: 'array' } }),
    list: 'claims',
    run(root, cfg, a) {
      ticketOf(root, a.ticket);
      const all = listClaims(root, a.ticket, { acceptance: a.acceptance, current: a.current_only === true }).map((c) => ({ id: c.id, acceptance: c.acceptance, subject: c.subject, field: c.field, operator: c.operator, expected: c.expected, actual: c.actual, receipt: c.receipt, outcome: c.outcome, status: c.status, org: c.scope.org, persona: c.scope.persona, observer: c.scope.observer, ...(c.reasons.length ? { reasons: c.reasons } : {}), ...(c.revoked_reason ? { revoked_because: c.revoked_reason } : {}) }));
      const { items, page } = pageOf(all, a);
      return { ticket: a.ticket, acceptance: hasStore(root) ? acceptanceStatus(root, a.ticket) : [], claims: items, page, note: 'Outcomes are the engine\'s own. A caller cannot set one.' };
    },
  },
  orgtomo_scope_health: {
    description: 'Which real org and user each org name of this workspace is bound to, how production and logins are set, and what needs attention (an org that changed, a check that is old, work whose end is not known). User names are masked. Read-only: no org is contacted.',
    inputSchema: obj({ org: { ...ORG, description: 'Only this org. Default: every org.' }, limit: { ...LIMIT, description: `How many of the last org checks to return (1 to ${MAX_ITEMS}, default 10)` }, offset: OFFSET }),
    outputSchema: OUT({ health: { type: 'string' }, attention: { type: 'array' }, orgs: { type: 'array' }, checks: { type: 'array' } }),
    list: 'checks',
    run(root, cfg, a) {
      if (a.org) orgOf(root, cfg, a.org);
      const maxAge = Number(cfg.safety?.verify_org_max_age_minutes ?? 720) * 60_000;
      const attention = [];
      const mask = (u) => (u && u.includes('@') ? maskAddress(u) : u ? `${u[0]}***` : null);
      const orgs = Object.entries(cfg.orgs.orgs || {}).filter(([name]) => !a.org || name === a.org).map(([name, o]) => {
        const b = listBindings(root).filter((x) => x.org_name === name).at(-1);
        const age = b ? now() - new Date(b.checked_at) : null;
        const state = o.role === 'production' && productionAccess(cfg) === 'disconnected' ? 'not connected' : !b ? 'never checked' : b.status === 'suspended' ? 'suspended' : age > maxAge ? 'check is old' : 'ok';
        if (state === 'suspended') attention.push(`${name}: ${b.reason} A human confirms: orgtomo human org-changed ${name}`);
        if (state === 'never checked') attention.push(`${name}: the org was never asked who it is. It is asked before the first use.`);
        if (state === 'check is old') attention.push(`${name}: last checked ${b.checked_at}. It is asked again before anything is written, run or tested there.`);
        return { org: name, role: o.role, state, bound: b ? { binding: b.id, status: b.status, org_id: b.org_id, user: mask(b.principal), is_sandbox: b.is_sandbox, auth_epoch: b.auth_epoch, checked_at: b.checked_at } : null };
      });
      const jobs = listJobs(root, { state: 'uncertain' });
      const effects = listEffects(root, { open: true });
      if (jobs.length) attention.push(`${jobs.length} job(s) on an org ended in a way nobody saw. See: orgtomo jobs list --state uncertain`);
      if (effects.length) attention.push(`${effects.length} action(s) on an org have no known end. Look at the org before anything is repeated: orgtomo effects list --open`);
      const svc = lockService();
      if (!svc.available) attention.push(`Org locks cannot be kept (${svc.why}). Nothing is written to an org until this is fixed.`);
      const all = scopeReceipts(root, { org: a.org }).reverse().map((r) => ({ id: r.id, org: r.org_name, verb: r.verb, ok: r.ok, code: r.code, live: r.live, actor: r.actor, ticket: r.ticket, checked_at: r.checked_at }));
      const { items, page } = pageOf(all, { limit: a.limit || 10, offset: a.offset });
      return {
        health: attention.length ? 'attention' : 'ok', attention,
        project: hasStore(root) ? projectOf(root).projectId : null, production_access: productionAccess(cfg), credentials: credentialIsolation(cfg), lock_service: svc.available ? 'usable' : 'not usable',
        orgs, leases: listLeases(root).filter((l) => l.live).map((l) => ({ name: l.name, holder: l.holder, expires_at: l.expires_at })), checks: items, page,
        note: 'A binding shows who answered last. It lets the engine show things; before a write, a run or a test the org is always asked again.',
      };
    },
  },
  orgtomo_graph: {
    description: 'Ask the org map. question: find (words), card (ref), links (ref, optional dir and kind), neighbors (ref), runs-on (object, optional event), tests (ref), unknowns (optional ref), map (size and coverage). Every link carries its confidence and where it was seen. The map is built from retrieved source; what it cannot see is listed under unknowns. Read-only.',
    inputSchema: obj({
      question: { type: 'string', enum: ['find', 'card', 'links', 'neighbors', 'runs-on', 'tests', 'unknowns', 'map'], description: 'What to ask' },
      org: ORG, ref: REF, words: { type: 'string', maxLength: 200, description: 'For find: words that must appear in the name, the label or the object' },
      object: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]*$', maxLength: 80, description: 'For runs-on: the object API name, for example Case' },
      event: { type: 'string', enum: ['insert', 'update', 'delete'], description: 'For runs-on. Default: update' },
      dir: { type: 'string', enum: ['in', 'out', 'both'], description: 'For links. Default: both' }, kind: { type: 'string', pattern: '^[a-z_]+$', maxLength: 30, description: 'For links: only this kind, for example writes' },
      limit: LIMIT, offset: OFFSET,
    }, ['question']),
    outputSchema: OUT({ question: { type: 'string' }, org: { type: 'string' }, items: { type: 'array' }, answer: { type: 'object' } }),
    list: 'items',
    run(root, cfg, a) {
      const org = orgOf(root, cfg, a.org);
      const need = (k) => a[k] || fail(`question "${a.question}" needs "${k}".`, 'BAD_ARGUMENT');
      const limit = a.limit || 25;
      const base = { question: a.question, org };
      // The map hands out at most 500 matches for one search. When there are more, the answer says so instead of ending as if that were all.
      const capped = (page, total, got) => (total > got && !page.next ? { ...page, total, truncated: true, note: `${total} match, and only the first ${got} can be paged through. Use more exact words to see the rest.` } : { ...page, total: Math.max(total, page.total) });
      if (a.question === 'find') { const r = G.findAll(root, org, need('words'), { limit: MAX_ITEMS * 5 }); const { items, page } = pageOf(r.items, a); return { ...base, items, page: capped(page, r.total, r.items.length) }; }
      if (a.question === 'card') return { ...base, answer: G.card(root, org, need('ref')) };
      if (a.question === 'links') { const r = G.links(root, org, need('ref'), { dir: a.dir || 'both', kind: a.kind, limit: Math.min(limit, MAX_ITEMS), offset: a.offset || 0 }); const end = (a.offset || 0) + r.shown; return { ...base, ref: r.ref, dir: r.dir, kind: r.kind, items: r.items, page: { offset: a.offset || 0, shown: r.shown, total: r.total, truncated: end < r.total, next: end < r.total ? { offset: end } : null, ...(end < r.total ? { note: `Showing ${r.shown} of ${r.total}. For the next part call again with offset ${end}.` } : {}) } }; }
      if (a.question === 'neighbors') { const r = G.neighborhood(root, org, need('ref'), { limit: MAX_ITEMS }); const { items, page } = pageOf(r.edges, a); const names = new Set(items.flatMap((e) => [e.src, e.dst])); return { ...base, answer: { center: r.center, nodes: r.nodes.filter((n) => names.has(n.ref)), total: r.total }, items, page: r.truncated > 0 && !page.next ? { ...page, total: r.total.in + r.total.out, truncated: true, note: `${r.truncated} more link(s) are not in this picture. Ask question "links" with the same ref to page through all of them.` } : page }; }
      if (a.question === 'runs-on') { const r = G.runsOn(root, org, need('object'), a.event || 'update'); const flat = r.steps.flatMap((s) => s.items.map((x) => ({ step: s.step, step_title: s.title, ...x }))); const { items, page } = pageOf(flat, a); return { ...base, answer: { object: r.object, event: r.event, components: r.components, steps: r.steps.map((s) => ({ step: s.step, title: s.title, ordered: s.ordered, order_matters: s.order_matters, note: s.note || undefined, items: s.items.length })), not_running: r.not_running, status_not_known: r.status_not_known, does_not_run: (r.does_not_run || []).slice(0, MAX_ITEMS), not_known: (r.not_known || []).slice(0, MAX_ITEMS), not_covered: r.not_covered, source: r.source, built_at: r.built_at, how_to_read: r.how_to_read }, items, page }; }
      if (a.question === 'tests') { const r = G.testsOf(root, org, [need('ref')]); const { items, page } = pageOf(Object.values(r.by_component)[0] || [], a); return { ...base, ref: Object.keys(r.by_component)[0], items, page }; }
      if (a.question === 'unknowns') { const r = G.unknownsOf(root, org, a.ref, { limit: MAX_ITEMS * 5 }); if (a.ref) { const { items, page } = pageOf(r.unknowns, a); return { ...base, ref: r.ref, answer: { in_source: r.in_source, flags: r.flags, also: r.also }, items, page: r.unknowns.length >= MAX_ITEMS * 5 && !page.next ? { ...page, truncated: true, note: `Only the first ${r.unknowns.length} places can be paged through; there may be more.` } : page }; } const { items, page } = pageOf(r.by_kind, a); return { ...base, answer: { total: r.total, not_retrieved: r.not_retrieved.slice(0, MAX_ITEMS), coverage_notes: r.coverage_notes.slice(0, MAX_ITEMS) }, items, page }; }
      const m = G.graphSummary(root, org);
      const { items, page } = pageOf(m.coverage, a);
      return { ...base, answer: { built_at: m.built_at, nodes: m.nodes, in_source: m.in_source, edges: m.edges, by_kind: m.by_kind, by_confidence: m.by_confidence, unknowns: m.unknowns, second_witness: m.second_witness, health: m.health }, items, page };
    },
  },
  orgtomo_impact: {
    description: 'What is touched when one component changes: everything that points at it, level by level, the test classes that cover it, and what the map cannot see. Counts come first; the touched components are paged. Read-only.',
    inputSchema: obj({ ref: REF, org: ORG, depth: { type: 'integer', minimum: 1, maximum: 4, description: 'How many levels to follow (1 to 4, default 2)' }, kinds: { type: 'string', pattern: '^[a-z_]+(,[a-z_]+)*$', maxLength: 120, description: 'Only links of these kinds, comma separated, for example writes,reads' }, limit: LIMIT, offset: OFFSET }, ['ref']),
    outputSchema: OUT({ ref: { type: 'string' }, total: { type: 'integer' }, touched: { type: 'array' }, tests: { type: 'array' }, unknowns: { type: 'array' } }),
    list: 'touched',
    run(root, cfg, a) {
      const org = orgOf(root, cfg, a.org);
      const r = G.impact(root, org, a.ref, { depth: a.depth, kinds: a.kinds });
      const flat = r.levels.flatMap((level, i) => level.map((x) => ({ level: i + 1, ref: x.ref, via: x.via, confidence: x.confidence })));
      const { items, page } = pageOf(flat, a);
      const cut = r.truncated > 0 ? ` The map itself stopped at 400 components per level: ${r.truncated} more exist.` : '';
      return { org, ref: r.ref, depth: r.depth, total: r.total, by_type: r.by_type, direct_by_kind: r.direct_by_kind, inferred: r.inferred, touched: items, page: cut ? { ...page, truncated: true, note: `${page.note || ''}${cut}`.trim() } : page, tests: r.tests.slice(0, MAX_ITEMS), tests_total: r.tests.length, unknowns: r.unknowns, built_at: r.built_at };
    },
  },
  orgtomo_ask: {
    description: 'Ask a question in words about one org of this project: who writes or reads a field, who can see or change it, what runs when a record is saved, what a component is. The answer holds facts with the file and line or the org read each one rests on, what it cannot show, candidates when the question is not exact, and a cursor when it was cut. It never changes anything and never says that work is ready. Read-only.',
    inputSchema: obj({ question: { type: 'string', minLength: 3, maxLength: 600, description: 'The question. Name the component by its API name when you know it (for a field: Object.Field).' }, org: ORG, limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many facts to return (1 to 50, default 12)' }, cursor: { type: 'string', pattern: '^cur_[A-Za-z0-9]+$', maxLength: 40, description: 'Continue an answer that was cut: the value of next.cursor from the answer before. The question is then taken from the cursor.' } }),
    outputSchema: OUT({ status: { type: 'string' }, facts: { type: 'array' }, gaps: { type: 'array' }, candidates: { type: 'array' }, next: { type: ['object', 'null'] } }),
    run(root, cfg, a) {
      if (!a.question && !a.cursor) throw new OrgtomoError('Give a question or a cursor.', 'BAD_ARGUMENT');
      if (a.org) orgOf(root, cfg, a.org);
      return askQuestion(root, cfg, { question: a.question || '', org: a.org || null, limit: a.limit, cursor: a.cursor || null });
    },
  },
};

/** The four tools of 0.3 (mcp-server.js defines them; the names are here so that a host fixture can list every tool). */
export const LEGACY_TOOLS = ['orgtomo_next', 'orgtomo_brain', 'orgtomo_org_query', 'orgtomo_cli'];
/** The typed tools as tools/list shows them. */
export const TYPED_TOOLS = Object.entries(DEFS).map(([name, d]) => ({ name, description: d.description, inputSchema: d.inputSchema, outputSchema: d.outputSchema, annotations: { title: name.replace(/^orgtomo_/, '').replace(/_/g, ' '), ...READ_ONLY } }));
export const isTypedTool = (name) => Object.hasOwn(DEFS, name);

/**
 * Run one typed tool.
 * @param {string} name
 * @param {object} args the caller's arguments (requests, never authority)
 * @param {{root: string|null, cfg: object|null, problem?: string}} ctx the workspace the server serves
 * @returns {{content: object[], structuredContent: object, isError: boolean}}
 */
export function callTyped(name, args, ctx) {
  const d = DEFS[name];
  const no = (code, error) => ({ content: [{ type: 'text', text: error }], structuredContent: { tool: name, ok: false, code, error }, isError: true });
  if (!ctx.root) return no('NO_WORKSPACE', 'This server was not started for an Orgtomo workspace.');
  if (!ctx.cfg) return no('BAD_CONFIG', ctx.problem || 'The configuration of this workspace cannot be read. A human fixes it: orgtomo doctor');
  const bad = argumentProblem(d.inputSchema, args);
  if (bad) return no('BAD_ARGUMENT', `${name}: ${bad}`);
  try {
    let answer = { tool: name, ok: true, ...d.run(ctx.root, ctx.cfg, args || {}) };
    if (d.list) answer = fitToSize(answer, d.list);
    let text = JSON.stringify(answer);
    if (text.length > MAX_CHARS) {
      // Nothing left to page: the fixed part of the answer is itself too large. Say so plainly instead of sending half a document.
      answer = { tool: name, ok: true, page: { shown: 0, total: answer.page?.total ?? 0, truncated: true, next: null, note: `The answer is larger than ${MAX_CHARS} characters even without its list. Ask a narrower question (one component, one receipt, a smaller limit).` } };
      text = JSON.stringify(answer);
    }
    return { content: [{ type: 'text', text }], structuredContent: answer, isError: false };
  } catch (e) {
    if (e instanceof OrgtomoError) return no(e.code || 'ERROR', e.message);
    return no('INTERNAL', `Internal error in ${name}: ${e.message}`);
  }
}
/** Every tool name of the server. */
export const ALL_TOOLS = [...LEGACY_TOOLS, ...TYPED_TOOLS.map((t) => t.name)];
