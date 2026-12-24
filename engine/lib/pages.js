// Pages for the human: one page per stage contract and one "ticket story"
// that shows the whole journey. The engine builds every page and every
// picture from the stage contract (JSON), the ticket state and the evidence
// ledger, so a page can never say something the contract does not say.
// Pages are plain HTML with inline CSS and inline SVG and no script, so they
// open anywhere, including straight from the vault folder.
//
// The parts live in engine/lib/pages/: html.js (frame and style), svg.js
// (pictures), stages.js (one body per contract) and story.js (the story).
import { readTicket, ticketExists } from './ticketstore.js';
import { stagesFor, stagesForRoute } from './routes.js';
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './paths.js';
import { loadConfig, loadSpec } from './config.js';
import { redactInside, redactDeep } from './mask.js';
import { listEvidence, readEvidencePayload } from './evidence.js';
import { packOrg } from './brain.js';
import * as GraphQuery from './graph/query.js';
import * as GraphSvg from './graph/svg.js';
import { exists, readJson, readText, readJsonl, writeText, nowIso, fail } from './util.js';
import { esc, first } from './pages/html.js';
import { plainSvg } from './pages/svg.js';
import { stageHtml, summarize, context, citations, STAGE_LABEL, PAGE_KINDS } from './pages/stages.js';
import { storyHtml, timeline, standing, nowLine, decision } from './pages/story.js';

const RETEST = /^05-qa-(.+)\.json$/;

/** The org map as the pages use it. Anything that goes wrong means "not available". */
function graphFor(root, cfg, inject) {
  const query = inject || GraphQuery;
  const draw = inject || GraphSvg;
  let org = '';
  let available = false;
  try { org = packOrg(root, cfg); available = Boolean(org) && query.graphExists(root, org) === true; } catch { available = false; }
  return {
    available, org,
    impact: (ref) => query.impact(root, org, ref, { depth: 2 }),
    svg: (res) => plainSvg(draw.impactSvg(res, { width: 640 })),
  };
}

/** Everything the pages of one ticket are built from. Every text is redacted on the way in. */
function load(root, cfg, key, opts = {}) {
  const L = layout(root);
  const dir = L.ticketDir(key);
  const clean = (v) => { try { return JSON.parse(redactInside(JSON.stringify(v), cfg.safety)); } catch { return redactDeep(v, cfg.safety); } };
  const cache = new Map();
  const read = (name) => {
    if (cache.has(name)) return cache.get(name);
    const file = path.join(dir, `${name}.json`);
    let value = null;
    if (exists(file)) {
      try { const raw = JSON.parse(readText(file)); value = raw && typeof raw === 'object' && !Array.isArray(raw) ? clean(raw) : null; } catch { value = null; }
    }
    cache.set(name, value);
    return value;
  };
  const rawState = opts.state || readTicket(root, key);
  let evidence = [];
  try { evidence = clean(listEvidence(root, key)); } catch { evidence = []; }
  let rubric = [];
  try { rubric = loadSpec(root, 'review-rubric').items || []; } catch { rubric = []; }
  let graph = null;
  return {
    root, cfg, key, dir, read, clean, state: rawState ? clean(rawState) : null, stages: rawState ? stagesFor(root, rawState) : stagesForRoute(root, 'bug'),
    evidence: Array.isArray(evidence) ? evidence : [], rubric, builtAt: nowIso(),
    payload: (id) => { try { return clean(readEvidencePayload(root, key, id)); } catch { return null; } },
    get graph() { graph ||= graphFor(root, cfg, opts.graph); return graph; },
  };
}

/** Every page a ticket can have, in stage order. A retest after a human deploy has its own page per org. */
function units(ctx) {
  const out = [];
  for (const s of ctx.stages) {
    if (s.id === 'handoff') {
      const found = exists(ctx.dir) ? fs.readdirSync(ctx.dir).map((f) => RETEST.exec(f)?.[1]).filter(Boolean) : [];
      const order = (ctx.state?.handoff?.targets || []).map((x) => x.org);
      for (const org of found.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || a.localeCompare(b))) out.push({ stageId: 'handoff', kind: 'qa', name: `05-qa-${org}`, org, label: `Retest in ${org}` });
    } else if (s.output && PAGE_KINDS.includes(s.contract)) out.push({ stageId: s.id, kind: s.contract, name: s.output, org: null, label: STAGE_LABEL[s.id] || s.id });
  }
  return out;
}

function renderUnit(ctx, u) {
  const c = ctx.read(u.name);
  if (!c) return null;
  const st = ctx.state?.stages?.[u.stageId] || {};
  writeText(path.join(ctx.dir, `${u.name}.html`), stageHtml(u.kind, c, {
    key: ctx.key, ticket: ctx.read('00-ticket') || {}, evidence: ctx.evidence, read: ctx.read, payload: ctx.payload, graph: ctx.graph, rubric: ctx.rubric,
    stage: { id: u.stageId, label: u.label, standing: standing(ctx.state, u.stageId, u.org), lead_check: u.org ? null : st.lead_check || null },
    crumbs: [['story.html', 'Ticket story'], ['', u.label]], builtAt: ctx.builtAt, file: `${u.name}.json`,
  }));
  return `vault/tickets/${ctx.key}/${u.name}.html`;
}

/** The standing a page on disk was built with (kept in a meta tag). */
function shownStanding(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(700);
    const n = fs.readSync(fd, buf, 0, 700, 0);
    return /<meta name="orgtomo-standing" content="([^"]*)">/.exec(buf.toString('utf8', 0, n))?.[1] ?? '';
  } finally { fs.closeSync(fd); }
}

/**
 * The ticket story as data: stage timeline, one card per stage that has a
 * page, the human's decisions and every claim with its evidence. The control
 * panel shows the same data.
 */
export function storyData(root, cfg, key, opts = {}) {
  const ctx = opts.ctx || load(root, cfg, key, opts);
  const t = ctx.state;
  const ticket = ctx.read('00-ticket') || {};
  const und = ctx.read('01-understanding');
  const sum = context({ key, ticket, evidence: ctx.evidence, read: ctx.read, payload: ctx.payload });
  const cards = [];
  const pages = [];
  const rows = [];
  const cited = new Set();
  let leadChecks = 0;
  for (const u of units(ctx)) {
    const c = ctx.read(u.name);
    if (!c || !exists(path.join(ctx.dir, `${u.name}.html`))) continue;
    pages.push({ label: u.kind === 'ticket' ? 'Ticket as imported' : u.label, name: u.name, file: `${u.name}.html`, path: `vault/tickets/${key}/${u.name}.html` });
    const lead = u.org ? null : t?.stages?.[u.stageId]?.lead_check || null;
    if (lead) leadChecks += 1;
    for (const claim of c.claims || []) rows.push({ stage: u.stageId, label: u.label, claim, lead });
    for (const id of citations(c).keys()) cited.add(id);
    if (u.kind === 'ticket') continue;
    const s = summarize(u.kind, c, sum);
    cards.push({ stage: u.stageId, org: u.org, label: u.label, kind: u.kind, name: u.name, one_line: s.one_line, example: s.example, verdict: s.verdict, standing: standing(t, u.stageId, u.org), file: `${u.name}.html`, path: `vault/tickets/${key}/${u.name}.html` });
  }
  let decisions = [];
  try { decisions = readJsonl(path.join(layout(root).state, 'approvals.jsonl')).filter((d) => d.key === key).map((d) => decision(ctx.clean(d))); } catch { decisions = []; }
  const known = new Map(ctx.evidence.map((e) => [e.id, e]));
  return {
    key, title: t?.title || ticket.title || '', type: t?.type || ticket.type || null, status: t?.status || null, stage: t?.stage || null, path: t?.path || null, loops: t?.loops ?? 0,
    one_line: und ? und.one_line || first(und.summary_plain) : '', now: nowLine(t), timeline: timeline(ctx.stages, t), cards, pages, decisions,
    evidence: ctx.evidence.map(({ id, kind, org, actor, at, ok, summary }) => ({ id, kind, org, actor, at, ok, summary })),
    proof: { rows, totals: { claims: rows.length, cited: cited.size, ledger: ctx.evidence.length, lead_checks: leadChecks, missing: [...cited].filter((id) => !known.has(id)).length, failed: [...cited].filter((id) => known.get(id)?.ok === false).length } },
    story: `vault/tickets/${key}/story.html`, built_at: ctx.builtAt,
  };
}

function writeStory(ctx) {
  writeText(path.join(ctx.dir, 'story.html'), storyHtml(storyData(ctx.root, ctx.cfg, ctx.key, { ctx })));
  return `vault/tickets/${ctx.key}/story.html`;
}

/** HTML of the understanding page. `u` is the contract, `t` the imported ticket. */
export function understandingHtml(key, u, t = {}, more = {}) {
  return stageHtml('understanding', u, { key, ticket: t, stage: { id: 'understand', label: STAGE_LABEL.understand }, file: '01-understanding.json', ...more });
}

/**
 * Write the page of a stage next to its contract, then the ticket story.
 * @returns {string|null} workspace-relative path of the page; null when the stage has no contract file yet
 */
export function renderStagePage(root, cfg, key, stageId, opts = {}) {
  const ctx = load(root, cfg, key, opts);
  const built = units(ctx).filter((u) => u.stageId === stageId).map((u) => renderUnit(ctx, u)).filter(Boolean);
  if (!built.length) return null;
  writeStory(ctx);
  return built.at(-1);
}

/** Write the ticket story page. @returns {string} workspace-relative path */
export const renderStory = (root, cfg, key, opts = {}) => writeStory(load(root, cfg, key, opts));

/**
 * Build every page of a ticket again: one per contract file that exists, then the story.
 * A stage that has not passed its checks gets a page marked as a draft.
 */
export function renderAllPages(root, cfg, key, opts = {}) {
  if (!ticketExists(root, key)) fail(`No ticket ${key}. Open it with: orgtomo ticket open ${key}`, 'NO_TICKET');
  const ctx = load(root, cfg, key, opts);
  const pages = units(ctx).map((u) => renderUnit(ctx, u)).filter(Boolean);
  return { ticket: key, pages, story: writeStory(ctx) };
}

/**
 * Keep the pages in step with the ticket. Called by the runner each time the
 * ticket state is saved: a stage that just passed its checks gets its page, a
 * page whose stage now stands differently is built again, and the story is
 * always written.
 */
export function refreshPages(root, t, opts = {}) {
  const ctx = load(root, opts.cfg || loadConfig(root), t.key, { ...opts, state: t });
  for (const u of units(ctx)) {
    if (!exists(path.join(ctx.dir, `${u.name}.json`))) continue;
    const file = path.join(ctx.dir, `${u.name}.html`);
    const now = standing(ctx.state, u.stageId, u.org);
    if (exists(file) ? shownStanding(file) !== esc(now?.text || '') : now?.passed === true) renderUnit(ctx, u);
  }
  return writeStory(ctx);
}

/** A built page of a ticket as text, for the control panel. Null when it is not built. */
export function readPage(root, key, name) {
  if (!/^[A-Z][A-Z0-9_]*-[0-9]+$/.test(String(key)) || !/^(story|0\d-[A-Za-z0-9_-]+)$/.test(String(name))) return null;
  const file = path.join(layout(root).ticketDir(key), `${name}.html`);
  return exists(file) ? readText(file) : null;
}
