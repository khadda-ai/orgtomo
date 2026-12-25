// The local control panel: token and host checks, state, and human actions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeWorkspace, writeOut, cleanup, intakeOf } from './helpers.mjs';
import { createHandler } from '../engine/lib/ui-server.js';
import * as T from '../engine/lib/ticket.js';
import * as B from '../engine/lib/brain.js';
import { addEvidence } from '../engine/lib/evidence.js';
import { loadConfig, setConfigValue } from '../engine/lib/config.js';
import { OrgtomoError } from '../engine/lib/util.js';

test('control panel API', async () => {
  const ws = makeWorkspace();
  const { root } = ws;
  const port = 4391;
  const token = 'test-token-0123456789';
  const server = http.createServer(createHandler(root, token, port));
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const call = async (p, { body, headers = {} } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method: body ? 'POST' : 'GET', headers: { 'x-orgtomo-token': token, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null), type: res.headers.get('content-type') };
  };
  try {
    assert.equal((await call('/api/state', { headers: { 'x-orgtomo-token': 'wrong' } })).status, 401);
    assert.equal((await call('/api/state', { headers: { 'x-orgtomo-token': '' } })).status, 401);
    assert.equal((await call('/api/action', { body: { verb: 'sync' }, headers: { origin: 'https://evil.example' } })).status, 403);
    assert.match((await call('/')).type, /text\/html/);
    assert.equal((await call('/../package.json')).status, 404);
    assert.equal((await call('/%2e%2e/%2e%2e/package.json')).status, 404);

    B.buildBrain(root, ws.cfg, 'dev');
    const cfg = setConfigValue(root, 'pipeline', 'autonomy', 'low');
    T.openTicket(root, cfg, { key: 'UI-1' });
    T.importTicket(root, cfg, 'UI-1', { title: 'UI ticket', type: 'feature', description: 'd', acceptance_criteria: [{ id: 'AC1', text: 'works' }], source: { tool: 'test', fetched_at: '2026-11-19T10:00:00Z' } });
    const e = addEvidence(root, 'UI-1', { kind: 'brain', org: 'dev', actor: 'analyst', summary: 'f', payload: {} }).id;
    writeOut(ws, 'UI-1', '01-understanding', { key: 'UI-1', intake: intakeOf(e), summary_plain: 'A plain explanation that is long enough to be accepted by the contract.', summary_technical: 'A technical explanation that is long enough to be accepted by the contract.', acceptance_criteria: [{ id: 'AC1', text: 'works', source: 'ticket' }], examples: [{ title: 't', given: 'g', when: 'w', then: 't' }], affected: [{ component: 'ApexClass:CaseService', why: 'w', proof: [e] }], open_questions: [], risk: 'low', lite_candidate: false, claims: [{ id: 'C1', text: 'CaseService exists in the build org.', proof: [e] }] });
    T.submit(root, cfg, 'UI-1', 'understand', { actor: 'analyst' });
    T.leadVerify(root, cfg, 'UI-1', 'understand', { claim: 'C1', evidence: addEvidence(root, 'UI-1', { kind: 'brain', org: 'dev', actor: 'lead', summary: 'r', payload: {} }).id, result: 'match', actor: 'lead' });

    const state = (await call('/api/state')).json;
    assert.equal(state.tickets[0].waiting_for, 'approval');
    assert.equal(state.orgs.find((o) => o.name === 'prod').role, 'production');
    assert.ok(!JSON.stringify(state).includes('accessToken'));
    const detail = (await call('/api/ticket/UI-1')).json;
    assert.equal(detail.next.awaiting, 'approval');
    assert.ok(detail.reports.some((r) => r.name === 'verify-understand.md'));

    // a decision about a ticket goes to the route that checks what the screen showed; the older route takes none
    const old = await call('/api/action', { body: { verb: 'approve', key: 'UI-1' } });
    assert.deepEqual([old.status, old.json.code], [400, 'USE_DECISION_ROUTE']);
    assert.equal(T.loadTicket(root, 'UI-1').stage, 'understand', 'nothing was approved through the older route');
    const fresh = (await call('/api/state')).json;
    const seen = fresh.tickets.find((t) => t.key === 'UI-1').seen;
    const decide = (body) => call(`/api/p/${fresh.project}/human`, { body, headers: { origin: `http://127.0.0.1:${port}` } });
    assert.equal((await decide({ verb: 'reject', key: 'UI-1', note: '', seen })).status, 400, 'a rejection needs a reason');
    assert.equal((await decide({ verb: 'approve', key: 'UI-1' })).status, 409, 'a decision that does not say what the screen showed is refused');
    assert.equal((await decide({ verb: 'approve', key: 'UI-1', seen: { ...seen, digest: 'aaaaaaaaaaaaaaaaaaaaaaaa' } })).status, 409, 'an approval of another output than the one that waits is refused');
    assert.equal(T.loadTicket(root, 'UI-1').stage, 'understand');
    assert.equal((await decide({ verb: 'approve', key: 'UI-1', seen })).json.ok, true);
    assert.equal(T.loadTicket(root, 'UI-1').stage, 'repro');
    assert.match(fs.readFileSync(path.join(root, '.orgtomo/state/approvals.jsonl'), 'utf8'), /"source":"ui"/);

    assert.equal((await call('/api/action', { body: { verb: 'config', file: 'agents', path: 'agents.tester.model', value: 'haiku' } })).json.ok, true);
    assert.equal(loadConfig(root).agents.agents.tester.model, 'haiku');
    assert.match(fs.readFileSync(path.join(root, '.claude/agents/tester.md'), 'utf8'), /model: haiku/);
    const bad = await call('/api/action', { body: { verb: 'config', file: 'orgs', path: 'orgs.prod.data_write', value: true } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Production is read-only/);
    assert.equal((await call('/api/action', { body: { verb: 'canary', org: 'prod', status: 'blocked' } })).status, 400);
    assert.equal((await call('/api/action', { body: { verb: 'config', file: 'safety', path: 'allowed_emails', value: ['*'] } })).status, 400);
    assert.equal((await call('/api/doctor')).json.ok, true);

    // ---- added in 0.3.0: the ticket story as data, pages built by the engine, and the refreshed panel files
    const d2 = (await call('/api/ticket/UI-1')).json;
    assert.equal(d2.story.key, 'UI-1');
    assert.deepEqual(d2.story.timeline.slice(0, 3).map((s) => [s.id, s.state]), [['open', 'done'], ['understand', 'done'], ['repro', 'current']]);
    assert.ok(d2.story.cards.some((c) => c.stage === 'understand' && c.name === '01-understanding' && c.standing.passed === true), 'one card per stage that has a page');
    assert.ok(d2.story.decisions.some((x) => x.what === 'Approved Understanding' && x.source === 'ui'), 'the approval given in the panel is part of the story');
    assert.equal(d2.story.proof.totals.claims, 1);
    assert.equal(d2.story.now.text, 'The team is working on Reproduction.');
    assert.equal(d2.understanding_page, 'vault/tickets/UI-1/01-understanding.html', 'what the panel had before is still there');
    const pg = await call('/api/page/UI-1/story');
    assert.equal(pg.status, 200);
    assert.equal(pg.json.path, 'vault/tickets/UI-1/story.html');
    assert.ok(pg.json.html.startsWith('<!DOCTYPE html>') && !/<script/i.test(pg.json.html) && pg.json.html.includes('Approved Understanding'));
    assert.ok((await call('/api/page/UI-1/01-understanding')).json.html.includes('In plain words'));
    const none = await call('/api/page/UI-1/03-plan');
    assert.equal(none.status, 404, 'a page that is not built yet says so');
    assert.match(none.json.error, /orgtomo story UI-1/);
    assert.equal((await call('/api/page/UI-1/..%2F..%2F..%2Fpackage')).status, 404, 'only pages of a ticket are served');
    assert.equal((await call('/api/page/UI-1/story', { headers: { 'x-orgtomo-token': 'wrong' } })).status, 401);
    assert.equal((await call('/api/action', { body: { verb: 'story', key: 'UI-1' } })).json.result.story, 'vault/tickets/UI-1/story.html');
    const missing = await call('/api/ticket/NOPE-1');
    assert.equal(missing.status, 400);
    assert.equal(missing.json.code, 'NO_TICKET', 'errors carry a code, so the panel can say what to do');
    const state2 = (await call('/api/state')).json;
    assert.deepEqual(state2.graph.orgs.map((o) => o.org), ['dev', 'uat', 'prod']);
    assert.ok(state2.graph.orgs.every((o) => typeof o.built === 'boolean'));
    // the panel: scripts are files, nothing inline, the strict policy stays, and no script builds HTML from text
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.headers.get('content-security-policy'), "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    const index = await page.text();
    assert.ok(index.includes('<script type="module" src="/app.js"></script>') && !/<script(?![^>]*\ssrc=)/.test(index) && !/\son[a-z]+=/.test(index), 'no inline script and no inline handler');
    assert.ok(!/https?:\/\//.test(index) && !/@import|https?:\/\//.test(fs.readFileSync(new URL('../engine/ui/style.css', import.meta.url), 'utf8')), 'nothing comes from another host');
    for (const f of ['app.js', 'dom.js', 'tickets.js', 'map.js']) {
      assert.match((await call(`/${f}`)).type, /text\/javascript/, f);
      const src = fs.readFileSync(new URL(`../engine/ui/${f}`, import.meta.url), 'utf8');
      assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(src), `${f}: text from the engine is never used as HTML or as code`);
    }
  } finally { server.close(); cleanup(ws); }
});

// Added in 0.3.0. The org map routes answer with what the query functions return, plus the picture as text.
test('control panel API: org map', async () => {
  const ws = makeWorkspace();
  const { root } = ws;
  const port = 4392;
  const token = 'test-token-0123456789';
  const seen = [];
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g data-ref="ApexClass:CaseService"><text>CaseService</text></g></svg>';
  const graph = {
    graphExists: (r, org) => org === 'dev',
    graphSummary: (r, org) => ({ org, built_at: '2026-11-19T10:00:00Z', nodes: 15, edges: 28, by_kind: { reads: 9 }, by_confidence: { confirmed: 0, proven: 26, inferred: 2 }, coverage: [{ type: 'Report', in_source: 0, parsed: 0, with_links: 0, links_supported: 'no', note: 'not read' }], health: null }),
    find: (r, org, text, opts) => { seen.push(['find', org, text, opts]); return [{ ref: 'ApexClass:CaseService', type: 'ApexClass', name: 'CaseService', score: 100 }]; },
    card: (r, org, ref) => { if (ref === 'ApexClass:Nope') throw new OrgtomoError('ApexClass:Nope is not in the org graph.', 'NOT_IN_GRAPH'); return { ref, type: 'ApexClass', name: 'CaseService', in_source: true, flags: [], out: { reads: 6 }, in: { calls: 4 }, unknowns: [{ kind: 'dynamic_soql', detail: 'a query built as text' }] }; },
    links: (r, org, ref, opts) => { seen.push(['links', org, ref, opts]); return { ref, total: 1, items: [{ src: 'ApexTrigger:CaseTrigger', kind: 'calls', dst: ref, confidence: 'proven', witnesses: ['source'], proofs: [{ witness: 'source', file: 'triggers/CaseTrigger.trigger', line: 2, detail: 'applyEscalation' }] }] }; },
    neighborhood: (r, org, ref, opts) => { seen.push(['neighborhood', org, ref, opts]); return { center: { ref, type: 'ApexClass', name: 'CaseService' }, nodes: [{ ref: 'ApexTrigger:CaseTrigger', type: 'ApexTrigger', name: 'CaseTrigger', in_source: true }], edges: [{ src: 'ApexTrigger:CaseTrigger', kind: 'calls', dst: ref, confidence: 'proven' }], truncated: 0 }; },
    runsOn: (r, org, object, event) => { seen.push(['runsOn', org, object, event]); return { object, event, steps: [{ step: 4, title: 'Before triggers', ordered: false, note: '', items: [{ ref: 'ApexTrigger:CaseTrigger', type: 'ApexTrigger', name: 'CaseTrigger', status: 'Active', order: null, reads: [], writes: ['Escalation_Reason__c'], hops: [] }] }], not_covered: ['Managed packages'] }; },
    impact: (r, org, ref, opts) => { seen.push(['impact', org, ref, opts]); return { ref, depth: 1, total: 1, by_type: { ApexTrigger: 1 }, levels: [[{ ref: 'ApexTrigger:CaseTrigger', via: { src: 'ApexTrigger:CaseTrigger', kind: 'calls', dst: ref }, confidence: 'proven' }]], unknowns: [] }; },
    neighborhoodSvg: (nb, opts) => { seen.push(['neighborhoodSvg', nb.center.ref, opts]); return SVG; },
    lanesSvg: () => SVG,
    impactSvg: () => '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  };
  const server = http.createServer(createHandler(root, token, port, { graph }));
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const call = async (p, headers = {}) => { const res = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'x-orgtomo-token': token, ...headers } }); return { status: res.status, json: await res.json().catch(() => null) }; };
  const ref = encodeURIComponent('ApexClass:CaseService');
  try {
    for (const p of ['summary', 'find?q=case', `card?ref=${ref}`, `links?ref=${ref}`, `neighborhood?ref=${ref}`, 'runs-on?object=Case', `impact?ref=${ref}`]) assert.equal((await call(`/api/graph/${p}`, { 'x-orgtomo-token': 'wrong' })).status, 401, `${p} needs the token`);
    assert.deepEqual((await call('/api/state')).json.graph, { org: 'uat', orgs: [{ org: 'dev', built: true }, { org: 'uat', built: false }, { org: 'prod', built: false }] });

    const sum = (await call('/api/graph/summary?org=dev')).json;
    assert.equal(sum.built, true);
    assert.deepEqual([sum.org, sum.nodes, sum.edges, sum.by_confidence.proven, sum.coverage[0].type], ['dev', 15, 28, 26, 'Report']);
    assert.deepEqual((await call('/api/graph/find?org=dev&q=case%20service&limit=7')).json, [{ ref: 'ApexClass:CaseService', type: 'ApexClass', name: 'CaseService', score: 100 }]);
    assert.deepEqual(seen.find((x) => x[0] === 'find'), ['find', 'dev', 'case service', { limit: 7 }]);
    const card = (await call(`/api/graph/card?org=dev&ref=${ref}`)).json;
    assert.deepEqual([card.ref, card.out.reads, card.in.calls, card.unknowns[0].kind], ['ApexClass:CaseService', 6, 4, 'dynamic_soql']);
    const links = (await call(`/api/graph/links?org=dev&ref=${ref}&dir=in&kind=calls&limit=5&offset=10`)).json;
    assert.deepEqual(links.items[0].proofs[0], { witness: 'source', file: 'triggers/CaseTrigger.trigger', line: 2, detail: 'applyEscalation' });
    assert.deepEqual(seen.find((x) => x[0] === 'links')[3], { dir: 'in', kind: 'calls', limit: 5, offset: 10 });
    assert.equal((await call(`/api/graph/links?org=dev&ref=${ref}&dir=sideways`)).status, 200);
    assert.equal(seen.filter((x) => x[0] === 'links')[1][3].dir, 'both', 'an unknown direction means both');

    const nb = (await call(`/api/graph/neighborhood?org=dev&ref=${ref}`)).json;
    assert.equal(nb.center.ref, 'ApexClass:CaseService');
    assert.equal(nb.svg, SVG, 'the picture comes as text next to the data');
    assert.deepEqual(seen.find((x) => x[0] === 'neighborhoodSvg'), ['neighborhoodSvg', 'ApexClass:CaseService', { width: 980 }]);
    const runs = (await call('/api/graph/runs-on?org=dev&object=Case')).json;
    assert.deepEqual([runs.object, runs.event, runs.steps[0].items[0].ref, runs.not_covered[0], runs.svg], ['Case', 'update', 'ApexTrigger:CaseTrigger', 'Managed packages', SVG]);
    assert.equal((await call('/api/graph/runs-on?org=dev&object=Case&event=insert')).json.event, 'insert');
    const impact = (await call(`/api/graph/impact?org=dev&ref=${ref}&depth=3&kinds=calls,reads`)).json;
    assert.deepEqual([impact.total, impact.levels[0][0].ref, impact.svg], [1, 'ApexTrigger:CaseTrigger', ''], 'a picture that is not plain drawing is not passed on');
    assert.deepEqual(seen.find((x) => x[0] === 'impact')[3], { depth: 3, kinds: ['calls', 'reads'] });

    // an org without a map: a clear answer with the command that builds it
    const off = await call('/api/graph/summary?org=uat');
    assert.equal(off.status, 200);
    assert.deepEqual([off.json.built, off.json.code, off.json.build], [false, 'NO_GRAPH', 'orgtomo brain build uat']);
    assert.equal((await call('/api/graph/summary')).json.org, 'uat', 'no org named: the org a ticket works from');
    const offCard = await call(`/api/graph/card?org=uat&ref=${ref}`);
    assert.deepEqual([offCard.status, offCard.json.code, offCard.json.build], [404, 'NO_GRAPH', 'orgtomo brain build uat']);
    const nope = await call(`/api/graph/card?org=dev&ref=${encodeURIComponent('ApexClass:Nope')}`);
    assert.deepEqual([nope.status, nope.json.code], [400, 'NOT_IN_GRAPH']);
    assert.equal((await call('/api/graph/summary?org=mars')).status, 400, 'an org that is not configured');
    assert.equal((await call('/api/graph/everything?org=dev')).status, 404);
  } finally { server.close(); cleanup(ws); }
});
