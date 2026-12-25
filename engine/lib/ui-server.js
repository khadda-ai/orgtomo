// Local control panel. Binds to 127.0.0.1 only and requires a token that is
// printed in the terminal where the human started it. It is the human's
// surface: agents are refused "orgtomo ui" and never see the token.
//
// Since 0.4 the panel is a workbench for several projects of this machine:
//   /api/projects                 one summary per project (counts only)
//   /api/p/<project id>/...       everything else, for one project at a time
//   /api/p/<project id>/human     what only a person may do. It needs the token,
//                                 the panel's own origin, a JSON body, and what
//                                 the tab saw of the ticket (its revision and the
//                                 digest of the output that waits). The engine
//                                 gets the source "ui"; a request cannot name another.
//   /api/ask                      the mount point of the question service (ui/ask.js)
// The view models are made in engine/lib/ui/*.js. This file only routes.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PLUGIN_ROOT, layout } from './paths.js';
import { loadConfig, validateConfig, setConfigValue, loopMax, approvalStages, MODELS, EFFORTS, org as getOrg, isProduction } from './config.js';
import * as T from './ticket.js';
import { stagesForRoute, ROUTES } from './routes.js';
import * as L from './learning.js';
import * as P from './people.js';
import * as M from './meetings.js';
import { brainStatus, search as brainSearch, brainFact, objectView, packOrg } from './brain.js';
import * as GraphQuery from './graph/query.js';
import * as GraphSvg from './graph/svg.js';
import { storyData, readPage, renderAllPages } from './pages.js';
import { plainSvg } from './pages/svg.js';
import { discoverStatus, answerQuestion } from './discover.js';
import { loadCatalogue, modelOptions, refreshModels } from './models.js';
import { obsidianStatus } from './obsidian.js';
import { listEvidence } from './evidence.js';
import { readCanary, recordCanary } from './canary.js';
import { doctor } from './doctor.js';
import { sync } from './sync.js';
import { exists, readText, readJson, listFiles, OrgtomoError, fail } from './util.js';
import { projectList, projectRoot, projectIdOf, langOf } from './ui/projects.js';
import { todayView, notRecorded } from './ui/today.js';
import { deliveryView, writeProjection } from './ui/delivery.js';
import { explorerView, explorerFind, explorerDiff, explorerOrgs } from './ui/explorer.js';
import { askHandler } from './ui/ask.js';
import { recordedCost } from './ui/cost.js';
import { panelWords } from './ui/words.js';
import { STEPS, checkAnswers, previewOnboarding, applyOnboarding, firstSync, syncReport } from './onboarding.js';
import { createDemo, withTool, isDemo, demoProblems, demoInfo } from './demo.js';
import { LANGS } from './i18n/index.js';
import { observedActor } from './decisions.js';
import { HOST_IDS } from './hosts/index.js';
import { ROLES, DEPLOY_TOOLS } from './config.js';

const UI_DIR = path.join(PLUGIN_ROOT, 'engine', 'ui');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const GRAPH = { ...GraphQuery, ...GraphSvg };
const quiet = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

/** Everything the UI shows on load. */
export function uiState(root, graph = GRAPH) {
  const cfg = loadConfig(root);
  const { errors, warnings } = validateConfig(cfg);
  const cat = loadCatalogue(root);
  const orgs = Object.entries(cfg.orgs.orgs || {}).map(([name, o]) => ({ name, alias: o.alias, role: o.role, host: o.host || '', canary: readCanary(root)[name] || null }));
  return {
    project: projectIdOf(root),
    company: cfg.orgs.company, errors, warnings, orgs,
    pipeline: { build_org: cfg.pipeline.build_org, brain_base: cfg.pipeline.brain_base, targets: cfg.pipeline.targets, autonomy: cfg.pipeline.autonomy, loop_max: loopMax(cfg), approvals: errors.length ? [] : approvalStages(cfg), lite: cfg.pipeline.lite },
    agents: cfg.agents.agents, agent_rules: cfg.agents.rules, models: MODELS, efforts: EFFORTS,
    model_options: modelOptions(cat), model_catalogue: { source: cat.source, at: cat.fetched_at || cat.updated },
    features: cfg.features, safety: { email_mode: cfg.safety.email_mode, allowed_emails: cfg.safety.allowed_emails, allowed_email_domains: cfg.safety.allowed_email_domains, allowed_phones: cfg.safety.allowed_phones, canary_max_age_minutes: cfg.safety.canary_max_age_minutes, mask_sandbox_reads: cfg.safety.mask?.mask_sandbox_reads !== false, claude_in_chrome: cfg.safety.browser?.claude_in_chrome === true, browser_login: cfg.safety.browser?.login || 'manual', browser_provider: cfg.safety.browser?.provider || 'none', allowed_email_shapes: cfg.safety.allowed_email_shapes === true },
    discover: errors.length ? [] : discoverStatus(root, cfg), obsidian: obsidianStatus(root),
    // each ticket comes with what a screen has to send back with a decision: its revision, the digest of the output that waits, the digest of the pack
    tickets: T.listTickets(root).map((t) => ({ ...T.summary(t), seen: { rev: t.rev, digest: t.await?.digest || null, pack: t.handoff?.targets?.[t.handoff.index]?.pack?.digest || null } })).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))),
    // The board shows the delivery stages. A question takes its own short route (routes.question).
    stages: stagesForRoute(root, 'bug').map((s) => ({ id: s.id, owner: s.owner || 'human' })),
    routes: Object.fromEntries(ROUTES.map((r) => [r, stagesForRoute(root, r).map((s) => s.id)])),
    brain: errors.length ? [] : Object.keys(cfg.orgs.orgs || {}).map((o) => brainStatus(root, cfg, o)),
    // The org map: which orgs have one, and the org a ticket works from.
    graph: { org: errors.length ? null : quiet(() => packOrg(root, cfg), null), orgs: Object.keys(cfg.orgs.orgs || {}).map((o) => ({ org: o, built: quiet(() => graph.graphExists(root, o) === true, false) })) },
    lessons: L.listLessons(root), patterns: L.patterns(root).slice(0, 30), observations: L.listObservations(root).slice(-60).reverse(),
    people: { enabled: P.enabled(cfg), list: P.listPeople(root), proposals: P.listProposals(root) },
    meetings: { enabled: M.enabled(cfg), list: M.listMeetings(root).slice(0, 30), pending: M.pendingLinks(root) },
  };
}

function ticketDetail(root, key) {
  const cfg = loadConfig(root);
  const t = T.loadTicket(root, key);
  const dir = layout(root).ticketDir(key);
  const files = exists(dir) ? listFiles(dir).filter((f) => !f.startsWith('evidence/') && !f.startsWith('backup/') && !f.startsWith('07-deploy-pack/')) : [];
  const reports = files.filter((f) => /^(verify-.*|escalation|updates)\.md$/.test(f)).map((f) => ({ name: f, text: readText(path.join(dir, f)).replace(/^---\n[\s\S]*?\n---\n/, '') }));
  const understanding = readJson(path.join(dir, '01-understanding.json'), null);
  // The ticket story as data: stage timeline, one card per stage page, the human's decisions and the proof totals.
  const story = quiet(() => storyData(root, cfg, key), null);
  return { ticket: t, next: T.next(root, cfg, key), reports, files, understanding, story, understanding_page: exists(path.join(dir, '01-understanding.html')) ? `vault/tickets/${key}/01-understanding.html` : null, evidence: listEvidence(root, key).map(({ id, kind, org, actor, at, ok, summary }) => ({ id, kind, org, actor, at, ok, summary })) };
}

function act(root, body) {
  const cfg = loadConfig(root);
  // A decision about a ticket is not taken here. It goes to /api/p/<project>/human, which checks that the tab saw the ticket
  // as it is now (its revision, the digest of the output that waits, the digest of the pack). This older route never checked that.
  if (TICKET_VERBS.includes(body.verb)) throw new OrgtomoError(`"${body.verb}" is a decision about a ticket. It is sent with what the screen showed, to /api/p/<project>/human. Nothing was done.`, 'USE_DECISION_ROUTE');
  switch (body.verb) {
    case 'feedback': return T.human.feedback(root, cfg, body.key || null, { kind: body.kind, agent: body.agent, note: body.note || '' });
    case 'config': { const next = setConfigValue(root, body.file, body.path, body.value); return { saved: true, sync: sync(root, next).written.length }; }
    case 'lesson': { const r = L.setLessonStatus(root, body.id, body.status); sync(root, cfg); return r; }
    case 'person': return P.setPerson(root, cfg, body.name, body.fields || {});
    case 'person-remove': return P.removePerson(root, cfg, body.name);
    case 'proposal': return P.confirmProposal(root, cfg, body.id, { accept: body.accept !== false, as: body.as === 'avoid' ? 'avoid' : 'prefers' });
    case 'meeting-link': return M.confirmLink(root, cfg, body.id, body.accept !== false);
    case 'canary': { const o = getOrg(cfg, body.org); if (isProduction(o)) throw new OrgtomoError('Production has no canary.'); return recordCanary(root, o.name, body.status, 'human', 'set in the UI'); }
    case 'discover-answer': return answerQuestion(root, cfg, getOrg(cfg, body.org).name, body.id, body.note || '');
    case 'sync': return sync(root, cfg);
    case 'story': return renderAllPages(root, cfg, body.key);
    default: throw new OrgtomoError(`Unknown action "${body.verb}".`);
  }
}

/**
 * Questions to the org map. Each answer is what the query function returns;
 * where a picture exists it comes along as text in "svg". An org without a
 * map answers "not built" with the command that builds it.
 */
function graphAnswer(root, url, graph) {
  const cfg = loadConfig(root);
  const q = (k) => url.searchParams.get(k) || '';
  const num = (k, fallback, max) => Math.max(0, Math.min(Number(q(k)) || fallback, max));
  const orgName = getOrg(cfg, q('org') || packOrg(root, cfg)).name;
  const what = url.pathname.slice('/api/graph/'.length);
  const notBuilt = { org: orgName, built: false, code: 'NO_GRAPH', error: `The org map of "${orgName}" is not built yet.`, build: `orgtomo brain build ${orgName}` };
  const picture = (draw) => quiet(() => plainSvg(draw()), '');
  const width = num('width', 980, 1600);
  try {
    if (graph.graphExists(root, orgName) !== true) return [what === 'summary' ? 200 : 404, notBuilt];
    switch (what) {
      case 'summary': return [200, { built: true, ...graph.graphSummary(root, orgName) }];
      case 'find': return [200, graph.find(root, orgName, q('q'), { limit: num('limit', 25, 100) })];
      case 'card': return [200, graph.card(root, orgName, q('ref'))];
      case 'links': return [200, graph.links(root, orgName, q('ref'), { dir: ['in', 'out'].includes(q('dir')) ? q('dir') : 'both', kind: q('kind') || undefined, limit: num('limit', 60, 500), offset: num('offset', 0, 1_000_000) })];
      case 'neighborhood': { const r = graph.neighborhood(root, orgName, q('ref'), { limit: num('limit', 36, 120) }); return [200, { ...r, svg: picture(() => graph.neighborhoodSvg(r, { width })) }]; }
      case 'runs-on': { const r = graph.runsOn(root, orgName, q('object'), q('event') || 'update'); return [200, { ...r, svg: picture(() => graph.lanesSvg(r, { width })) }]; }
      case 'impact': { const r = graph.impact(root, orgName, q('ref'), { depth: num('depth', 2, 4), kinds: q('kinds') ? q('kinds').split(',') : undefined }); return [200, { ...r, svg: picture(() => graph.impactSvg(r, { width })) }]; }
      default: return [404, { error: 'Not found.' }];
    }
  } catch (e) {
    if (e instanceof OrgtomoError && e.code === 'NO_GRAPH') return [what === 'summary' ? 200 : 404, notBuilt];
    throw e;
  }
}

// ------------------------------------------------------------------ the workbench (0.4)

/** Verbs of /api/p/<project>/human that decide about one ticket. Each needs what the tab saw of that ticket. */
const TICKET_VERBS = ['approve', 'reject', 'hold', 'resume', 'answer', 'deployed', 'confirm-delivery', 'projection'];
export const HUMAN_VERBS = [...TICKET_VERBS, 'feedback', 'language', 'onboarding-apply', 'first-sync', 'demo'];
const stale = (message) => { throw new OrgtomoError(message, 'STALE_TAB'); };

/**
 * What only a person may do, sent from the panel. The caller has checked the token and the origin.
 * @param {string} root workspace folder of the selected project
 * @param {object} body { verb, key?, seen?: { rev, digest?, pack? }, note?, ... }
 */
export function humanAction(root, body) {
  const verb = String(body?.verb || '');
  if (!HUMAN_VERBS.includes(verb)) throw new OrgtomoError(`Unknown action "${verb}".`, 'UNKNOWN_ACTION');
  // The source is fixed here. Nothing in the request can name another one.
  const src = { source: 'ui' };
  if (verb === 'demo') return createDemo(String(body.folder || ''));
  const broken = isDemo(root) ? demoProblems(root) : [];
  if (broken.length) throw new OrgtomoError(`Nothing was done. ${broken[0]}`, 'DEMO_BROKEN');
  const cfg = loadConfig(root);
  const note = String(body.note || '');
  if (verb === 'language') {
    if (!LANGS.includes(body.lang)) throw new OrgtomoError(`"${body.lang}" is not a language of the panel. Use one of: ${LANGS.join(', ')}.`, 'BAD_LANGUAGE');
    setConfigValue(root, 'features', 'language.default', body.lang);
    return { saved: true, lang: body.lang };
  }
  if (verb === 'onboarding-apply') return applyOnboarding(root, body.answers);
  if (verb === 'first-sync') return firstSync(root, body.orgs);
  if (verb === 'feedback') return T.human.feedback(root, cfg, body.key || null, { kind: body.kind, agent: body.agent, note });

  // ---- one ticket: the tab must have seen the ticket as it is now
  const key = String(body.key || '');
  const t = T.loadTicket(root, key);
  const seen = body.seen && typeof body.seen === 'object' ? body.seen : null;
  if (!seen || !Number.isInteger(seen.rev)) stale(`This request does not say which state of ${key} it was made for. Nothing was done. Load the ticket again and decide about what is there now.`);
  if (seen.rev !== t.rev) stale(`This tab shows an older state of ${key} (revision ${seen.rev}; it is revision ${t.rev} now). Nothing was done. Load the ticket again and decide about what is there now.`);
  switch (verb) {
    case 'approve': {
      // The digest the tab saw goes to the engine, which compares it with the output that waits (STALE_APPROVAL).
      if (!seen.digest || typeof seen.digest !== 'string') stale(`This request does not say which output of ${key} it approves. Nothing was approved. Load the ticket again.`);
      return T.human.approve(root, cfg, key, { note, digest: seen.digest, ...src });
    }
    case 'reject': return T.human.reject(root, cfg, key, { note, ...src });
    case 'hold': return T.human.hold(root, cfg, key, { note });
    case 'resume': return T.human.resume(root, cfg, key, { note, ...src });
    case 'answer': return T.human.answer(root, cfg, key, { id: String(body.id || ''), note, ...src });
    case 'deployed': {
      const pack = t.handoff?.targets?.[t.handoff.index]?.pack?.digest || null;
      if ((seen.pack || null) !== pack) stale(`This tab shows another deploy pack of ${key} than the one that is there now. Nothing was recorded. Load the ticket again.`);
      return T.human.deployed(root, cfg, key, { org: body.org, reference: String(body.reference || ''), ...src });
    }
    case 'confirm-delivery': return T.human.confirmDelivery(root, cfg, key, { org: body.org, note, ...src });
    case 'projection': return writeProjection(root, key);
    default: return fail(`Unknown action "${verb}".`, 'UNKNOWN_ACTION');
  }
}

/** What the wizard shows first: its steps, what is allowed in each, and where the project stands. */
function onboardingState(root) {
  const cfg = loadConfig(root);
  const { errors, warnings } = validateConfig(cfg);
  const orgs = Object.entries(cfg.orgs.orgs || {}).map(([name, o]) => ({ name, alias: o.alias || '', role: o.role || '', host: o.host || '' }));
  return {
    project: { id: projectIdOf(root), label: String(cfg.orgs.company || ''), demo: isDemo(root), lang: langOf(cfg), actor: observedActor() },
    steps: STEPS, options: { roles: ROLES, tools: DEPLOY_TOOLS, hosts: HOST_IDS, languages: LANGS, autonomy: ['low', 'medium', 'high'] },
    answers: {
      project: { name: cfg.orgs.company || '' }, orgs,
      pipeline: { build_org: cfg.pipeline.build_org, targets: cfg.pipeline.targets || [], autonomy: cfg.pipeline.autonomy },
      api_version: String(cfg.pipeline.api_version || ''), hosts: cfg.features.hosts || [], language: langOf(cfg),
      conventions: { author: cfg.conventions?.comments?.author || '', change_line_required: cfg.conventions?.comments?.change_line_required !== false, class_header_required: cfg.conventions?.comments?.class_header_required !== false },
      budget: { sf_calls: cfg.pipeline.budget?.per_ticket?.sf_calls ?? '', browser_seconds: cfg.pipeline.budget?.per_ticket?.browser_seconds ?? '', tokens: cfg.pipeline.budget?.per_ticket?.tokens ?? '' },
      first_sync: { orgs: [] },
    },
    config: { errors, warnings },
    report: errors.length ? { orgs: [] } : syncReport(root),
  };
}

/** Routes under /api/p/<project id>/ that read. Returns [status, body], or null when the path is not one of them. */
function projectGet(root, rest, url, opts) {
  const q = (k) => url.searchParams.get(k) || '';
  if (rest === 'today') return [200, todayView(root, { usage: opts.usage || notRecorded })];
  if (rest === 'tickets') return [200, T.listTickets(root).map((t) => ({ ...T.summary(t), rev: t.rev })).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))];
  if (rest.startsWith('delivery/')) return [200, deliveryView(root, decodeURIComponent(rest.slice('delivery/'.length)))];
  if (rest === 'explorer/orgs') return [200, { orgs: explorerOrgs(root), demo: isDemo(root) }];
  if (rest === 'explorer/find') return [200, explorerFind(root, { org: q('org'), q: q('q'), snapshot: q('snapshot'), limit: Number(q('limit')) || 25 })];
  if (rest === 'explorer/diff') return [200, explorerDiff(root, { ref: q('ref'), a: q('a'), b: q('b') })];
  if (rest === 'explorer') return [200, explorerView(root, { org: q('org'), ref: q('ref'), snapshot: q('snapshot'), relation: q('relation') || 'all', running: q('running') || 'all', limit: Number(q('limit')) || 40, offset: Number(q('offset')) || 0 })];
  if (rest === 'words') return [200, panelWords(q('lang') || langOf(loadConfig(root)))];
  if (rest === 'onboarding') return [200, onboardingState(root)];
  if (rest === 'demo') return [200, { demo: isDemo(root), info: demoInfo(root), problems: isDemo(root) ? demoProblems(root) : [] }];
  return null;
}

/**
 * Create the HTTP handler (exported for tests).
 * @param {{graph?: object, usage?: (root: string) => object}} [opts] `graph` replaces the org map functions (tests use it);
 *   `usage` reads the recorded cost of a project for the Today view (see ui/today.js). Without it the cost is "not recorded".
 */
export function createHandler(root, token, port, opts = {}) {
  const graph = opts.graph || GRAPH;
  return async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const send = (code, body, type = 'application/json; charset=utf-8') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:" }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    const host = String(req.headers.host || '');
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return send(403, { error: 'Bad host.' });
    if (!url.pathname.startsWith('/api/')) {
      const file = path.join(UI_DIR, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^([/\\])+/, ''));
      if (!file.startsWith(UI_DIR) || !exists(file) || fs.statSync(file).isDirectory()) return send(404, 'Not found', 'text/plain');
      return send(200, readText(file), TYPES[path.extname(file)] || 'text/plain');
    }
    const given = Buffer.from(String(req.headers['x-orgtomo-token'] || ''));
    const want = Buffer.from(token);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return send(401, { error: 'Open the link printed in your terminal; it carries the access token.' });
    if (req.method === 'POST' && req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(req.headers.origin)) return send(403, { error: 'Bad origin.', code: 'BAD_ORIGIN' });
    try {
      // ---- the workbench: every answer is about one project, named by its id
      if (req.method === 'GET' && url.pathname === '/api/projects') return send(200, projectList(root));
      if (req.method === 'GET' && url.pathname === '/api/ask') { const pid = url.searchParams.get('project'); return send(...askHandler(pid ? projectRoot(root, pid) : root, url)); }
      if (url.pathname.startsWith('/api/p/')) {
        const [pid, ...parts] = url.pathname.slice('/api/p/'.length).split('/');
        const rest = parts.join('/');
        const proot = projectRoot(root, decodeURIComponent(pid));
        if (req.method === 'GET') { const out = withTool(proot, () => projectGet(proot, rest, url, opts)); return out ? send(...out) : send(404, { error: 'Not found.' }); }
        if (req.method !== 'POST') return send(405, { error: 'Not allowed.' });
        // What only a person may do comes from the panel's own page and from nowhere else.
        const own = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
        if (rest === 'human' && !own.includes(String(req.headers.origin || ''))) return send(403, { error: 'This action is taken in the panel itself. The request did not come from it, so nothing was done.', code: 'BAD_ORIGIN' });
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return send(415, { error: 'Send the request as JSON.', code: 'BAD_TYPE' });
        let raw = '';
        for await (const c of req) { raw += c; if (raw.length > 200_000) return send(413, { error: 'Too large.' }); }
        let body;
        try { body = JSON.parse(raw || '{}'); } catch { return send(400, { error: 'The request is not valid JSON.', code: 'BAD_JSON' }); }
        if (rest === 'human') return send(200, { ok: true, result: withTool(proot, () => humanAction(proot, body)) });
        if (rest === 'onboarding/check') return send(200, checkAnswers(body.answers));
        if (rest === 'onboarding/preview') return send(200, previewOnboarding(proot, body.answers));
        return send(404, { error: 'Not found.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return send(200, uiState(root, graph));
      if (req.method === 'GET' && url.pathname === '/api/doctor') return send(200, withTool(root, () => doctor(root, { orgs: url.searchParams.get('orgs') === '1' })));
      if (req.method === 'GET' && url.pathname.startsWith('/api/ticket/')) return send(200, ticketDetail(root, decodeURIComponent(url.pathname.slice('/api/ticket/'.length))));
      if (req.method === 'GET' && url.pathname.startsWith('/api/graph/')) return send(...graphAnswer(root, url, graph));
      if (req.method === 'GET' && url.pathname.startsWith('/api/page/')) {
        // A page the engine built for a ticket (a stage page or the story), as text. The panel shows it in a closed frame.
        const [key = '', name = 'story'] = url.pathname.slice('/api/page/'.length).split('/').map(decodeURIComponent);
        const html = readPage(root, key, name);
        return html === null ? send(404, { error: `This page is not built yet. Build it with: orgtomo story ${key}`, code: 'NO_PAGE' }) : send(200, { key, name, path: `vault/tickets/${key}/${name}.html`, html });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/brain/')) {
        const cfg = loadConfig(root);
        const orgName = getOrg(cfg, url.searchParams.get('org') || '').name;
        const what = url.pathname.slice('/api/brain/'.length);
        if (what === 'search') return send(200, brainSearch(root, cfg, orgName, String(url.searchParams.get('q') || '').split(/\s+/).filter(Boolean), { limit: 40 }));
        if (what === 'component') return send(200, brainFact(root, cfg, orgName, url.searchParams.get('ref') || ''));
        if (what === 'object') return send(200, objectView(root, cfg, orgName, url.searchParams.get('name') || ''));
        return send(404, { error: 'Not found.' });
      }
      if (req.method === 'POST' && url.pathname === '/api/action') {
        let raw = '';
        for await (const c of req) { raw += c; if (raw.length > 200_000) return send(413, { error: 'Too large.' }); }
        const body = JSON.parse(raw || '{}');
        // The one action that goes to the network: asking the account which models it can use.
        if (body.verb === 'models-refresh') return send(200, { ok: true, result: await refreshModels(root) });
        return send(200, { ok: true, result: withTool(root, () => act(root, body)) });
      }
      return send(404, { error: 'Not found.' });
    } catch (e) {
      // A decision about a state that is no longer there is a conflict, not a bad request.
      const conflict = url.pathname.startsWith('/api/p/') && e instanceof OrgtomoError && ['STALE_TAB', 'STALE_APPROVAL', 'CONFLICT', 'PACK_CHANGED'].includes(e.code);
      return send(conflict ? 409 : e instanceof OrgtomoError ? 400 : 500, e instanceof OrgtomoError ? { error: e.message, code: e.code } : { error: e.message });
    }
  };
}

/** Start the panel and print its address. */
export function startUi(root, { port = 4310 } = {}) {
  const token = crypto.randomBytes(18).toString('hex');
  // The Today view shows what the engine counted for the project (CLI calls, browser time, reported tokens), never a guess.
  const server = http.createServer(createHandler(root, token, port, { usage: recordedCost }));
  server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Try: orgtomo ui --port ${port + 1}` : e.message); process.exit(1); });
  server.listen(port, '127.0.0.1', () => {
    console.log(`\nOrgtomo control panel for ${root}\n\n  http://127.0.0.1:${port}/#t=${token}\n\nOnly this computer can reach it. Keep this terminal open; press Ctrl+C to stop.\n`);
  });
  return server;
}
