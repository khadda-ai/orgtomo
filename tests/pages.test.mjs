// Pages for the human: one per stage contract plus the ticket story. They are
// built from contracts and the evidence ledger only, carry no script, escape
// every value and still build when optional fields or the org map are missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorkspace, writeOut, cleanup } from './helpers.mjs';
import { runStoryTicket } from './fixtures/story-ticket.mjs';
import * as T from '../engine/lib/ticket.js';
import { addEvidence } from '../engine/lib/evidence.js';
import { collectProof } from '../engine/lib/gates.js';
import { checkWrite } from '../engine/lib/guards/write.js';
import { renderAllPages, renderStagePage, storyData, readPage, understandingHtml } from '../engine/lib/pages.js';
import { timelineSvg, stepsSvg, beforeAfterSvg, barSvg, matrixSvg, checklistSvg, flowSvg, chainSvg, plainSvg, wrapText, textWidth } from '../engine/lib/pages/svg.js';

const VOID = new Set(['meta', 'br', 'hr', 'img', 'input', 'link', 'source', 'wbr', 'col', 'area', 'base']);
const TAG = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:"[^"]*"|[^">])*?)(\/?)>/g;

/** A tiny structure check: every opened tag is closed in order, and no "<" stands outside a tag. */
function checkMarkup(markup, what) {
  const text = markup.replace(/<!DOCTYPE[^>]*>/i, '').replace(/<style>[\s\S]*?<\/style>/g, '<style></style>');
  const open = [];
  for (const m of text.matchAll(TAG)) {
    const name = m[2].toLowerCase();
    if (m[1]) assert.equal(open.pop(), name, `${what}: </${name}> closes the wrong tag`);
    else if (!m[4] && !VOID.has(name)) open.push(name);
  }
  assert.deepEqual(open, [], `${what}: tags left open`);
  assert.ok(!text.replace(TAG, '').includes('<'), `${what}: a "<" outside a tag`);
}
function checkPage(html, what) {
  assert.match(html, /^<!DOCTYPE html>\n<html lang="en">/, `${what}: starts as a page`);
  assert.ok(html.trimEnd().endsWith('</html>'), `${what}: ends as a page`);
  assert.ok(!/<script/i.test(html), `${what}: no script`);
  for (const m of html.matchAll(TAG)) assert.ok(!/\son[a-z]+\s*=/i.test(m[3].replace(/"[^"]*"/g, '""')), `${what}: no event handler on <${m[2]}>`);
  assert.ok(!/(src|href)="(https?:)?\/\//i.test(html), `${what}: nothing is loaded from the network`);
  checkMarkup(html, what);
}
const page = (ws, key, name) => fs.readFileSync(path.join(ws.L.ticketDir(key), `${name}.html`), 'utf8');
const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('every stage of a real ticket gets a page, and the story follows the ticket', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  const KEY = 'ABC-21';
  try {
    const contracts = runStoryTicket(ws, KEY, { until: 'review' });
    const names = ['00-ticket', '01-understanding', '02-repro', '03-plan', '04-build', '05-qa', '06-review'];
    for (const name of [...names, 'story']) checkPage(page(ws, KEY, name), name);

    // every claim and every evidence id of a contract is on its page, in the Proof table
    for (const [name, c] of Object.entries(contracts).filter(([n]) => n !== '00-baseline')) {
      const html = page(ws, KEY, name);
      assert.ok(html.includes('<h2>Proof</h2>'), `${name}: has a proof table`);
      for (const claim of c.claims) assert.ok(html.includes(`<strong>${claim.id}</strong>`) && html.includes(esc(claim.text)), `${name}: claim ${claim.id}`);
      for (const id of new Set(collectProof(c))) assert.ok(html.includes(`<code class="id">${id}</code>`), `${name}: evidence ${id}`);
      if (c.explain) {
        assert.ok(html.includes(esc(c.explain.plain)) && html.includes(esc(c.explain.one_line)), `${name}: plain words from the contract`);
        if (c.explain.next) assert.ok(html.includes(esc(c.explain.next)), `${name}: what happens next`);
        if (c.explain.example) assert.ok(html.includes(esc(c.explain.example.title)) && html.includes('aria-label="Example'), `${name}: the worked example is drawn`);
      }
    }
    // the stage's own content, shown as pictures
    assert.match(page(ws, KEY, '02-repro'), /class="banner bad"><strong>Reproduced<\/strong>/);
    assert.match(page(ws, KEY, '02-repro'), /aria-label="Steps of the reproduction: 1\. Insert a Medium priority case/);
    assert.ok(page(ws, KEY, '03-plan').includes('Options not chosen') && page(ws, KEY, '03-plan').includes('<h2>Root cause</h2>') && page(ws, KEY, '03-plan').includes('<h2>Rollback</h2>'));
    assert.match(page(ws, KEY, '03-plan'), /aria-label="Which test covers which acceptance criterion\. AC1: T1"/);
    assert.match(page(ws, KEY, '04-build'), /aria-label="Each component and the kind of change: ApexClass:CaseService to modify; ApexClass:CaseServiceTest to modify"/);
    assert.ok(page(ws, KEY, '04-build').includes('<h2>Deploy attempts</h2>') && page(ws, KEY, '04-build').includes('reported by this stage') && page(ws, KEY, '04-build').includes('backed up'));
    assert.match(page(ws, KEY, '05-qa'), /aria-label="Tests by kind and result\. apex: 1 pass, 0 fail, 0 blocked; bulk: 1 pass, 0 fail, 0 blocked; regression suite: 1 pass, 0 fail, 0 blocked"/);
    assert.ok(page(ws, KEY, '05-qa').includes('Code coverage reported by run') && page(ws, KEY, '05-qa').includes('91%'), 'coverage comes from the test run in the ledger');
    assert.match(page(ws, KEY, '06-review'), /class="banner good"><strong>Approved by the Reviewer<\/strong>/);
    assert.match(page(ws, KEY, '06-review'), /aria-label="Review checklist: R1 The change does what the acceptance criteria ask, nothing more\. pass;/);
    assert.ok(page(ws, KEY, '06-review').includes('The new comment line repeats the ticket key twice.'));
    // a page says how its stage stands, and the Lead's own check is shown next to the claim
    assert.ok(page(ws, KEY, '03-plan').includes('<meta name="orgtomo-standing" content="done">') && page(ws, KEY, '03-plan').includes('Lead check: match'));
    assert.ok(page(ws, KEY, '06-review').includes('checks passed, waiting for your approval'));

    // the story: timeline from the state, one card per stage, decisions, proof with totals
    let story = page(ws, KEY, 'story');
    assert.match(story, /aria-label="Stages of the ticket: Ticket done, Understanding done, Reproduction done, Plan done, Build done, Test done, Review waiting for your approval, Handoff later, Messages later"/);
    for (const name of names) assert.ok(story.includes(`href="${name}.html"`), `story links to ${name}`);
    assert.ok(story.includes('Review passed its checks and waits for your approval.') && story.includes('Approved Plan') && story.includes('plan looks right'));
    assert.ok(story.includes(esc(contracts['02-repro'].explain.one_line)) && story.includes(esc(contracts['04-build'].explain.example.after)));
    const data = storyData(root, cfg, KEY);
    assert.equal(data.proof.totals.claims, 6);
    assert.equal(data.proof.totals.missing, 0);
    assert.equal(data.proof.totals.lead_checks, 5);
    assert.equal(data.cards.length, 6);
    assert.equal(data.timeline.find((s) => s.id === 'review').state, 'waiting');
    assert.ok(story.includes(`<b>${data.proof.totals.cited}</b><span>evidence items cited</span>`));

    // the human approves: the story and the review page follow without anybody asking
    T.human.approve(root, cfg, KEY, { note: 'ship it', source: 'ui' });
    story = page(ws, KEY, 'story');
    assert.ok(story.includes('Approved Review') && story.includes('ship it') && story.includes('Review done, Handoff now'));
    assert.ok(page(ws, KEY, '06-review').includes('<meta name="orgtomo-standing" content="done">'));

    // "orgtomo story" builds everything again and names the files
    const out = renderAllPages(root, cfg, KEY);
    assert.deepEqual(out.pages, names.map((n) => `vault/tickets/${KEY}/${n}.html`));
    assert.equal(out.story, `vault/tickets/${KEY}/story.html`);
    assert.ok(readPage(root, KEY, 'story').startsWith('<!DOCTYPE html>'));
    assert.equal(readPage(root, KEY, '../../orgtomo.config/orgs'), null, 'only pages of a ticket can be read');
    assert.throws(() => renderAllPages(root, cfg, 'NOPE-1'), /No ticket NOPE-1/);
    // only the engine writes pages: an agent is refused, for the story and for a retest page as well
    const who = (agent) => ({ cfg, root, agent, stages: T.stagesOf(root), activeStages: T.activeStages(root) });
    for (const f of ['story.html', '03-plan.html', '05-qa-uat.html']) assert.equal(checkWrite(path.join(root, `vault/tickets/${KEY}/${f}`), who('tester')).decision, 'deny', f);
    assert.equal(checkWrite(path.join(root, `vault/tickets/${KEY}/work/notes.html`), who('tester')).decision, 'allow', 'work files stay free');

    // a rejected stage: its page becomes a draft, and the story records the decision
    runStoryTicket(ws, 'ABC-22', { until: 'plan' });
    assert.ok(!page(ws, 'ABC-22', '03-plan').includes('class="banner warn"><strong>Draft'));
    T.human.reject(root, cfg, 'ABC-22', { note: 'Use the existing flow instead', source: 'ui' });
    assert.ok(page(ws, 'ABC-22', '03-plan').includes('class="banner warn"><strong>Draft</strong>') && page(ws, 'ABC-22', '03-plan').includes('rejected by you'));
    assert.ok(page(ws, 'ABC-22', 'story').includes('Rejected Plan') && page(ws, 'ABC-22', 'story').includes('Use the existing flow instead'));
    checkPage(page(ws, 'ABC-22', '03-plan'), 'rejected plan');
  } finally { cleanup(ws); }
});

test('values are escaped, and pages build without optional fields and without the org map', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  const KEY = 'XSS-1';
  const EVIL = '<img src=x onerror=1>';
  const EVIL2 = '"><svg onload=alert(1)></svg><script>alert(2)</script>';
  try {
    T.openTicket(root, cfg, { key: KEY });
    T.importTicket(root, cfg, KEY, { title: EVIL, type: 'bug', description: `${EVIL2} is in the description.`, acceptance_criteria: [{ id: 'AC1', text: EVIL }], source: { tool: 'tracker-read', fetched_at: '2026-11-19T10:00:00Z' } });
    const e = addEvidence(root, KEY, { kind: 'soql', org: 'dev', actor: 'analyst', summary: `1 row ${EVIL}`, payload: {} }).id;
    const bad = addEvidence(root, KEY, { kind: 'deploy', org: 'dev', actor: 'builder', ok: false, summary: 'Deploy to dev failed: 1 failure(s)', payload: {} }).id;
    const claims = [{ id: 'C1', text: `A claim with ${EVIL2} inside it.`, proof: [e, 'E999'] }];
    // only the required fields of every contract; nothing optional, no "explain"
    writeOut(ws, KEY, '01-understanding', { key: KEY, summary_plain: `Plain words with ${EVIL} in the middle of the text.`, summary_technical: `Technical words with ${EVIL2} in the text.`, acceptance_criteria: [{ id: 'AC1', text: EVIL, source: 'ticket' }], examples: [{ title: EVIL, given: 'g', when: 'w', then: 't' }], affected: [], open_questions: [{ id: 'Q1', text: EVIL, blocking: true }], risk: 'high', lite_candidate: false, claims });
    writeOut(ws, KEY, '02-repro', { key: KEY, mode: 'bug', reproduced: false, org: 'dev', steps: [{ n: 1, action: EVIL, expected: EVIL2, actual: 'AVeryLongTokenWithoutAnySpace'.repeat(12), proof: [e] }], data_used: [], before_state: { text: `Before state ${EVIL}`, proof: [e] }, could_not_reproduce_reason: EVIL, claims });
    writeOut(ws, KEY, '03-plan', { key: KEY, approach: `An approach that is long enough and holds ${EVIL} as text.`, components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: EVIL, why: EVIL2 }], order: [], tests: [{ id: 'T1', covers: [], kind: 'apex', description: EVIL }], manual_steps: [], risks: [], rollback: `Rollback ${EVIL}`, claims });
    writeOut(ws, KEY, '04-build', { key: KEY, components: [{ ref: 'ApexClass:CaseService', path: `classes/${EVIL}.cls`, change: 'delete' }], deviations: [{ ref: 'ApexClass:CaseService', why: `Deviation ${EVIL2}` }], deploy: { org: 'dev', evidence: bad }, unit_tests_added: [], claims });
    writeOut(ws, KEY, '05-qa', { key: KEY, org: 'dev', results: [{ test: 'T1', covers: ['AC1'], outcome: 'pass', proof: [e] }, { test: 'Extra', covers: [], outcome: 'fail', proof: [e], notes: EVIL }, { test: 'UI', covers: [], outcome: 'blocked', proof: [e] }], regression: [], repro_rerun: { outcome: 'still_failing', proof: [] }, bulk: { tested: false, records: 0 }, verdict: 'fail', failures: [{ test: 'Extra', why: `It failed with ${EVIL}`, suspected_stage: 'build' }], claims });
    writeOut(ws, KEY, '06-review', { key: KEY, verdict: 'changes', rubric: [{ id: 'R1', result: 'fail', note: EVIL }, { id: 'R2', result: 'na' }, { id: 'ZZ', result: 'pass' }], findings: [{ severity: 'blocker', text: `A finding with ${EVIL}`, proof: [e] }], claims });
    writeOut(ws, KEY, '08-comms', { key: KEY, never_posted: true, drafts: [{ channel: 'tracker', audience: [EVIL], level: 'non_technical', text: `A draft message with ${EVIL2} inside.` }] });
    fs.writeFileSync(path.join(ws.L.ticketDir(KEY), '05-qa-uat.json'), '{ this is not JSON');

    const out = renderAllPages(root, cfg, KEY);
    assert.deepEqual(out.pages.map((p) => path.basename(p)), ['00-ticket.html', '01-understanding.html', '02-repro.html', '03-plan.html', '04-build.html', '05-qa.html', '06-review.html', '08-comms.html'], 'a contract that is not JSON gets no page and stops nothing');
    for (const p of [...out.pages, out.story]) {
      const html = fs.readFileSync(path.join(root, p), 'utf8');
      checkPage(html, p);
      assert.ok(!/<img/i.test(html) && !/<svg onload/i.test(html), `${p}: the markup in the data is inert`);
      assert.ok(html.includes('&lt;img src=x onerror=1&gt;'), `${p}: the text is shown as text`);
    }
    assert.match(page(ws, KEY, '01-understanding'), /<title>XSS-1: Understanding<\/title>/);
    assert.ok(page(ws, KEY, '02-repro').includes('class="banner warn"><strong>Not reproduced</strong>'));
    assert.ok(page(ws, KEY, '02-repro').includes('The agent wrote no plain-language text for this stage.'), 'a page says when the plain words are not the agent\'s own');
    for (const name of ['03-plan', '04-build']) assert.ok(page(ws, KEY, name).includes('The org map is not built yet, so the blast radius is not shown.'), `${name}: says the map is missing`);
    assert.ok(page(ws, KEY, '04-build').includes('deploy failed') && page(ws, KEY, '04-build').includes('1 deviation from the plan') && page(ws, KEY, '04-build').includes('No baseline file was found'));
    const qa = page(ws, KEY, '05-qa');
    assert.ok(qa.includes('class="banner bad"><strong>Tests failed</strong>') && qa.includes('<h2>What failed</h2>'));
    assert.ok(qa.indexOf('<strong>Extra</strong></td><td>not in the plan') < qa.indexOf('<strong>T1</strong></td><td>apex'), 'failed tests come first');
    assert.match(qa, /apex: 1 pass, 0 fail, 0 blocked; not in the plan: 0 pass, 1 fail, 1 blocked/);
    assert.ok(page(ws, KEY, '06-review').includes('class="banner bad"><strong>Changes needed</strong>') && page(ws, KEY, '06-review').includes('<h3>blocker</h3>'));
    assert.ok(page(ws, KEY, '08-comms').includes('Nothing on this page was posted or sent.'));
    // an id that is cited but not in the ledger is shown as such, never hidden
    assert.ok(page(ws, KEY, '03-plan').includes('<code class="id">E999</code> <span class="pill bad">not in the ledger</span>'));
    assert.equal(storyData(root, cfg, KEY).proof.totals.missing, 1);
    // every page is a draft here: no stage passed its checks
    assert.ok(page(ws, KEY, '03-plan').includes('class="banner warn"><strong>Draft</strong>'));
    // the long token is cut into lines, never dropped and never left to run out of the picture
    const longest = Math.max(...[...page(ws, KEY, '02-repro').matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((m) => m[1].length));
    assert.ok(longest < 60, `longest line in a picture: ${longest} characters`);

    assert.equal(renderStagePage(root, cfg, KEY, 'handoff'), null, 'a stage without a readable contract has no page');
    assert.equal(renderStagePage(root, cfg, KEY, 'nothing'), null);
    // a contract alone is enough for a page
    checkPage(understandingHtml(KEY, JSON.parse(fs.readFileSync(path.join(ws.L.ticketDir(KEY), '01-understanding.json'), 'utf8'))), 'understanding from the contract alone');
  } finally { cleanup(ws); }
});

test('blast radius: counts and picture from the org map, a plain sentence without it', () => {
  const ws = makeWorkspace();
  const { root, cfg } = ws;
  const KEY = 'MAP-1';
  const calls = [];
  const impactOf = (ref) => ({ ref, depth: 1, total: 2, by_type: { Flow: 1, ApexTrigger: 1 }, inferred: 1, tests: [{ ref: 'ApexClass:CaseServiceTest' }], unknowns: ['Integrations <b>leave</b> no link.'],
    levels: [[{ ref: 'ApexTrigger:CaseTrigger', via: { src: 'ApexTrigger:CaseTrigger', kind: 'calls', dst: ref }, confidence: 'proven' }, { ref: 'Flow:Case_<AfterSave>', via: { src: 'Flow:Case_<AfterSave>', kind: 'calls', dst: ref }, confidence: 'inferred' }]] });
  const graph = (svg) => ({
    graphExists: () => true,
    impact: (r, org, ref, opts) => { calls.push([org, ref, opts]); if (ref.endsWith('Test')) throw new Error('not in the graph'); return impactOf(ref); },
    impactSvg: () => svg,
  });
  try {
    T.openTicket(root, cfg, { key: KEY });
    T.importTicket(root, cfg, KEY, { title: 'Map ticket', type: 'feature', description: 'd', acceptance_criteria: [], source: { tool: 'tracker-read', fetched_at: '2026-11-19T10:00:00Z' } });
    writeOut(ws, KEY, '03-plan', { key: KEY, approach: 'Change the one class that holds the rule and add a test for it.', components: [{ ref: 'ApexClass:CaseService', change: 'modify', what: 'limit the rule', why: 'needed' }, { ref: 'ApexClass:CaseServiceTest', change: 'new', what: 'new test', why: 'needed' }], order: [], tests: [{ id: 'T1', covers: [], kind: 'apex', description: 'a test' }], manual_steps: [], risks: [], rollback: 'Redeploy the backup.', claims: [] });
    renderStagePage(root, cfg, KEY, 'plan', { graph: graph('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g data-ref="ApexClass:CaseService"><text>CaseService</text></g></svg>') });
    let html = page(ws, KEY, '03-plan');
    checkPage(html, 'plan with a map');
    assert.deepEqual(calls[0], [cfg.pipeline.brain_base, 'ApexClass:CaseService', { depth: 2 }], 'the org is the one the ticket works from');
    assert.ok(html.includes('can reach <strong>2 components</strong> in 1 step (step 1: 2). By type: 1 Flow, 1 ApexTrigger. 1 link is inferred, not read from the source. 1 test class covers it.'));
    assert.ok(html.includes('<g data-ref="ApexClass:CaseService"><text>CaseService</text></g>'), 'the picture of the engine is on the page');
    assert.ok(html.includes('<code>Flow:Case_&lt;AfterSave&gt;</code>') && html.includes('Integrations &lt;b&gt;leave&lt;/b&gt; no link.'), 'names from the map are text');
    assert.ok(html.includes('<code>ApexClass:CaseServiceTest</code> <span class="muted">is not in the org map'), 'a component the map does not know is said, not hidden');

    // a picture that is not plain drawing is dropped; the counts stay
    renderStagePage(root, cfg, KEY, 'plan', { graph: graph('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') });
    html = page(ws, KEY, '03-plan');
    checkPage(html, 'plan with a bad picture');
    assert.ok(html.includes('can reach <strong>2 components</strong>'));

    // no map, or a map that throws: one plain sentence
    renderStagePage(root, cfg, KEY, 'plan', { graph: { graphExists: () => { throw new Error('boom'); }, impact: () => null, impactSvg: () => '' } });
    assert.ok(page(ws, KEY, '03-plan').includes('The org map is not built yet, so the blast radius is not shown.'));
  } finally { cleanup(ws); }
});

test('pictures are small pure functions: nothing to draw gives nothing, text is wrapped and escaped', () => {
  for (const fn of [timelineSvg, stepsSvg, barSvg, checklistSvg, chainSvg, flowSvg]) assert.equal(fn([]), '', fn.name);
  assert.equal(beforeAfterSvg(null), '');
  assert.equal(matrixSvg({ rows: [], cols: [], cells: [] }), '');
  const X = '<b>&"x"</b>';
  const drawn = {
    timeline: timelineSvg([{ label: X, state: 'done' }, { label: 'Plan', state: 'waiting', note: 'waiting for your approval' }, { label: 'Build', state: 'looped' }, { label: 'Test', state: 'stopped' }, { label: 'Review', state: 'hold' }, { label: 'Close', state: 'nonsense' }]),
    steps: stepsSvg([{ n: 1, action: X, expected: X, actual: X, proof: ['E001'] }, { action: 'second', expected: '', actual: '' }]),
    example: beforeAfterSvg({ title: X, before: X, after: X }),
    stacked: beforeAfterSvg({ before: X, after: X }, { stacked: true }),
    bars: barSvg([{ label: X, value: 3, total: 4 }, { label: 'coverage', value: 91, total: 100, text: '91%', tone: 'acc' }, { label: 'none', value: 0, total: 0 }]),
    matrix: matrixSvg({ rows: [X, 'ui'], cols: ['pass', 'fail'], cells: [[1, 0], [0, 2]], tones: ['good', 'bad'], corner: X }),
    marks: matrixSvg({ rows: ['AC1'], cols: [X], cells: [[true]] }, { mode: 'mark' }),
    checklist: checklistSvg([{ id: 'R1', text: X, result: 'pass', note: X }, { id: 'R2', result: 'fail' }, { id: 'R3', result: 'na' }]),
    flow: flowSvg([{ title: X, boxes: [{ id: 'a', label: X }] }, { title: 'Kind', boxes: [{ id: 'b', label: 'modify', sub: X, tone: 'acc' }] }], [{ from: 'a', to: 'b' }, { from: 'a', to: 'missing' }]),
    chain: chainSvg(Array.from({ length: 9 }, (_, i) => ({ label: `${X} ${i}`, sub: `${i + 1}` }))),
  };
  for (const [name, svg] of Object.entries(drawn)) {
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" class="og" role="img" aria-label="[^"]+"/, name);
    assert.ok(svg.endsWith('</svg>') && !svg.includes('<b>') && svg.includes('&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;'), `${name}: escaped`);
    assert.ok(!/NaN|undefined|Infinity/.test(svg), `${name}: every number is a number`);
    checkMarkup(svg, name);
    assert.equal(plainSvg(svg), svg, `${name}: plain drawing`);
  }
  // wrapping keeps every character and every line fits
  const long = `One two three ${'Case_AfterSave_Notify_Owner__c.'.repeat(9)} four five`;
  const lines = wrapText(long, 200, 13);
  assert.equal(lines.join('').replace(/\s/g, ''), long.replace(/\s/g, ''));
  assert.ok(lines.every((l) => textWidth(l, 13) <= 200) && lines.length > 5);
  assert.ok(textWidth('Understanding', 13, true) > textWidth('Understanding', 13));
  // only plain drawing passes
  for (const bad of ['', 'text', '<div></div>', '<svg><script>1</script></svg>', '<svg><foreignObject></foreignObject></svg>', '<svg onload="x()"></svg>', '<svg><a href="javascript:x()"></a></svg>']) assert.equal(plainSvg(bad), '', bad);
});
