// One page per stage contract. Each function below turns a contract (JSON)
// into sections of HTML and pictures. Nothing here adds a fact: a sentence the
// engine writes itself only counts or repeats what the contract says.
import { esc, p, pill, code, idc, ids, table, section, pic, examplePic, banner, list, two, first, when, plural, frame } from './html.js';
import { stepsSvg, barSvg, matrixSvg, checklistSvg, flowSvg, chainSvg } from './svg.js';

const uniq = (a) => [...new Set(a)];
const count = (arr, fn) => (arr || []).filter(fn).length;
const E_ID = /^E[0-9]{3,}$/;

/** Words a person reads for each stage id and each contract. */
export const STAGE_LABEL = { open: 'Ticket', understand: 'Understanding', repro: 'Reproduction', plan: 'Plan', build: 'Build', test: 'Test', review: 'Review', handoff: 'Handoff', close: 'Messages', done: 'Done' };
const KIND_LABEL = { ticket: 'Ticket as imported', understanding: 'Understanding', repro: 'Reproduction', plan: 'Plan', build: 'Build', qa: 'Test', review: 'Review', comms: 'Messages' };

// ---------------------------------------------------------------- proof

const SINGLE = { claims: 'claim', steps: 'step', components: 'component', results: 'test', rubric: 'check', findings: 'finding', affected: 'component', failures: 'failure', backups: 'backup', tests: 'test', regression: 'regression test', identifiers: 'name', versions: 'version' };
const nameOf = (key, item, i) => `${SINGLE[key] || key.replace(/_/g, ' ')} ${item && typeof item === 'object' ? item.id ?? item.n ?? item.ref ?? item.component ?? item.test ?? item.name ?? i + 1 : i + 1}`;

/** Every evidence id a contract cites, with the places that cite it. */
export function citations(contract) {
  const out = new Map();
  const add = (id, where) => {
    if (typeof id !== 'string' || !E_ID.test(id)) return;
    if (!out.has(id)) out.set(id, []);
    if (where && !out.get(id).includes(where)) out.get(id).push(where);
  };
  const walk = (node, where) => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (['proof', 'docs', 'control'].includes(k) && Array.isArray(v)) v.forEach((id) => add(id, k === 'proof' ? where : [where, k].filter(Boolean).join(' ')));
      else if (k === 'evidence' && typeof v === 'string') add(v, where);
      else if (Array.isArray(v)) v.forEach((item, i) => walk(item, nameOf(k, item, i)));
      else if (v && typeof v === 'object') walk(v, k.replace(/_/g, ' '));
    }
  };
  walk(contract, '');
  return out;
}

const okPill = (e) => (e ? pill(e.ok === false ? 'failed' : 'ok', e.ok === false ? 'bad' : 'good') : pill('not in the ledger', 'bad'));
/** One evidence id with what the ledger says about it. */
export const evidenceCell = (id, byId) => {
  const e = byId.get(id);
  return `${idc(id)} ${okPill(e)}${e ? ` <span class="small">${esc(e.kind)}${e.org ? `, ${esc(e.org)}` : ''}: ${esc(e.summary)}</span>` : ''}`;
};
const BASIS = { measured: 'good', carried: '', inferred: 'warn' };
export const claimRow = (c, byId, lead) => [
  `<strong>${esc(c.id)}</strong>${lead && lead.claim === c.id ? `<br>${pill(`Lead check: ${lead.result}`, lead.result === 'match' ? 'good' : 'bad')}` : ''}`,
  `${esc(c.text)}${c.source ? `<br><span class="muted small">Source: ${esc(c.source)}</span>` : ''}${c.confirm_by ? `<br><span class="muted small">To confirm: ${esc(c.confirm_by)}</span>` : ''}`,
  c.basis ? pill(c.basis, BASIS[c.basis] ?? '') : '<span class="muted">not stated</span>',
  (c.proof || []).map((id) => evidenceCell(id, byId)).join('<br>') || '<span class="muted">none</span>',
];

function proofSection(c, ctx) {
  const cites = citations(c);
  const claims = c.claims || [];
  const lead = ctx.stage.lead_check || null;
  const rows = [...cites.keys()].sort().map((id) => {
    const e = ctx.byId.get(id);
    return [idc(id), `<span class="nw">${esc(e?.kind || '')}</span>`, esc(e?.org || ''), esc(e?.actor || ''), `<span class="muted nw">${esc(when(e?.at))}</span>`, okPill(e), esc(e?.summary || 'This id is cited but is not in the evidence ledger.'), esc(cites.get(id).join(', '))];
  });
  const missing = count([...cites.keys()], (id) => !ctx.byId.has(id));
  const failed = count([...cites.keys()], (id) => ctx.byId.get(id)?.ok === false);
  const body = `${claims.length ? table(['Claim', 'What is claimed', 'Basis', 'Evidence that backs it'], claims.map((x) => claimRow(x, ctx.byId, lead)), { label: 'Claims and their evidence' }) : '<p class="muted">This stage makes no claims.</p>'}
${lead ? `<p class="small">The Lead ran the proof of claim ${idc(lead.claim)} again and compared it with ${idc(lead.evidence)}: ${pill(lead.result, lead.result === 'match' ? 'good' : 'bad')}${lead.note ? ` ${esc(lead.note)}` : ''}</p>` : ''}
${rows.length ? `<h3>Evidence used on this page</h3>${table(['Id', 'Kind', 'Org', 'By', 'When', 'Result', 'What it shows', 'Used for'], rows, { label: 'Evidence used on this page' })}` : ''}
<p class="muted small">${esc(plural(claims.length, 'claim'))}, ${esc(plural(cites.size, 'evidence item'))} cited${missing ? `, ${missing} not in the ledger` : ''}${failed ? `, ${failed} recorded as failed` : ''}. Open one with: <code>orgtomo evidence show ${esc(ctx.key)} &lt;id&gt;</code></p>`;
  return section('Proof', body, { sub: 'Every claim next to the evidence that backs it. Evidence is recorded by the engine, not written by an agent.' });
}

// ---------------------------------------------------------------- shared parts

const TONE_CHANGE = { new: 'good', modify: 'acc', delete: 'bad' };
const OUTCOME = { pass: 'good', fail: 'bad', blocked: 'warn', fixed: 'good', still_failing: 'bad', not_applicable: '', backed_up: 'good', failed: 'bad', new: 'acc' };
const outcome = (v) => pill(String(v ?? '').replace(/_/g, ' '), OUTCOME[v] ?? '');
const CONF = { confirmed: 'good', proven: 'acc', inferred: 'warn' };

function selfReview(sr) {
  if (!sr) return '';
  const body = `${sr.elsewhere ? `<h3>Looked for the same thing elsewhere</h3>${p(sr.elsewhere)}` : ''}${sr.intent ? `<h3>Is today's behaviour on purpose?</h3>${p(sr.intent)}` : ''}${(sr.withdrawn || []).length ? `<h3>Dropped after checking</h3>${list(sr.withdrawn.map(esc))}` : ''}${(sr.not_verified || []).length ? `<h3>Not verified</h3>${list(sr.not_verified.map(esc))}` : ''}`;
  return section('What the agent checked about its own work', body);
}

/** What a change to each component can reach, from the org map. One plain sentence when there is no map. */
function blast(refs, ctx) {
  const g = ctx.graph;
  if (!g?.available) return section('Blast radius', '<p class="muted">The org map is not built yet, so the blast radius is not shown.</p>');
  const blocks = uniq(refs).map((ref) => {
    let res = null;
    try { res = g.impact(ref); } catch { res = null; }
    if (!res || typeof res !== 'object') return `<div class="next"><p>${code(ref)} <span class="muted">is not in the org map, so its blast radius is not shown.</span></p></div>`;
    const levels = Array.isArray(res.levels) ? res.levels : [];
    const total = Number.isFinite(Number(res.total)) ? Number(res.total) : levels.reduce((n, lv) => n + lv.length, 0);
    const byType = Object.entries(res.by_type || {}).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${n} ${t}`);
    const direct = (levels[0] || []).slice(0, 12).map((x) => [code(x.ref), esc(x.via?.kind || ''), x.confidence ? pill(x.confidence, CONF[x.confidence] ?? '') : '']);
    const unknowns = (res.unknowns || []).map((u) => (typeof u === 'string' ? esc(u) : `${esc(u.kind || '')}${u.detail ? `: ${esc(u.detail)}` : ''}`));
    const tests = Array.isArray(res.tests) ? res.tests.length : 0;
    let svg = '';
    if (total > 0) { try { svg = g.svg(res); } catch { svg = ''; } }
    return `<div class="next"><p>A change to ${code(ref)} can reach <strong>${esc(plural(total, 'component'))}</strong>${levels.length ? ` in ${esc(plural(levels.length, 'step'))} (${esc(levels.map((lv, i) => `step ${i + 1}: ${lv.length}`).join(', '))})` : ''}.${byType.length ? ` By type: ${esc(byType.join(', '))}.` : ''}${Number(res.inferred) > 0 ? ` ${esc(plural(Number(res.inferred), 'link is', 'links are'))} inferred, not read from the source.` : ''}${tests ? ` ${esc(plural(tests, 'test class covers', 'test classes cover'))} it.` : ''}</p>
${pic(svg, `What a change to ${ref} can reach.`)}
${direct.length ? table(['One step away', 'Link', 'How sure'], direct, { label: `One step away from ${ref}` }) : ''}${(levels[0] || []).length > 12 ? `<p class="muted small">And ${(levels[0] || []).length - 12} more one step away.</p>` : ''}
${unknowns.length ? `<h3>What the map could not follow here</h3>${list(unknowns)}` : ''}</div>`;
  });
  return section('Blast radius', `<p class="muted">From the org map of ${esc(g.org || '')}. "confirmed" and "proven" links were read from the source; "inferred" links are a best reading.</p>${blocks.join('')}`);
}

// ---------------------------------------------------------------- summaries (page header and story card)

/**
 * The short view of a contract: one line, plain words, one example, a verdict.
 * `own` says whether the plain words were written by the agent or put together from contract fields.
 */
export function summarize(kind, c, ctx) {
  const ex = c.explain || {};
  const base = { one_line: ex.one_line || '', plain: ex.plain || '', own: Boolean(ex.plain), next: ex.next || '', example: ex.example ? { ...ex.example, labels: ['Before', 'After'] } : null, verdict: null };
  const fill = (o) => ({ ...base, ...o, one_line: base.one_line || o.one_line || '', plain: base.plain || o.plain || '', example: base.example || o.example || null });
  switch (kind) {
    case 'understanding': {
      const e = (c.examples || []).find((x) => x.today && (x.expected || x.then));
      return fill({ one_line: c.one_line || first(c.summary_plain), plain: c.summary_plain, own: true, verdict: c.risk ? { text: `risk: ${c.risk}`, tone: c.risk === 'high' ? 'bad' : c.risk === 'medium' ? 'warn' : 'good' } : null, example: e ? { title: [e.title, e.input].filter(Boolean).join(': '), before: e.today, after: e.expected || e.then, labels: ['Today', 'Expected'] } : null });
    }
    case 'repro': {
      const s = (c.steps || [])[0];
      const verdict = c.reproduced === true ? { text: 'reproduced', tone: 'bad' } : c.reproduced === false ? { text: 'not reproduced', tone: 'warn' } : { text: 'current behaviour recorded', tone: '' };
      const line = c.reproduced === true ? `The problem was reproduced in ${c.org} in ${plural((c.steps || []).length, 'step')}.` : c.reproduced === false ? `The problem could not be reproduced in ${c.org}.` : `The current behaviour in ${c.org} was recorded before the change.`;
      return fill({ one_line: line, plain: [c.before_state?.text, c.root_cause?.text && `Cause: ${c.root_cause.text}`, c.could_not_reproduce_reason].filter(Boolean).join('\n\n'), verdict, example: s ? { title: s.action, before: s.expected, after: s.actual, labels: ['Expected', 'What happened'] } : null });
    }
    case 'plan':
      return fill({ one_line: `The plan changes ${plural((c.components || []).length, 'component')} and has ${plural((c.tests || []).length, 'test')}.`, plain: c.approach });
    case 'build': {
      const e = ctx.byId.get(c.deploy?.evidence);
      const verdict = !e ? { text: 'deploy not in the ledger', tone: 'warn' } : e.ok === false ? { text: 'deploy failed', tone: 'bad' } : { text: `deployed to ${c.deploy.org}`, tone: 'good' };
      const line = `${plural((c.components || []).length, 'component')} changed. The deploy to ${c.deploy?.org} is recorded as ${c.deploy?.evidence}.`;
      return fill({ one_line: line, plain: c.notes || line, verdict });
    }
    case 'qa': {
      const n = (v) => count(c.results, (x) => x.outcome === v);
      const line = `Tests in ${c.org}: ${n('pass')} passed, ${n('fail')} failed, ${n('blocked')} blocked. Verdict: ${c.verdict}.`;
      return fill({ one_line: line, plain: `${line}${c.repro_rerun ? ` The original problem was run again: ${String(c.repro_rerun.outcome).replace(/_/g, ' ')}.` : ''}`, verdict: { text: c.verdict === 'pass' ? 'tests passed' : 'tests failed', tone: c.verdict === 'pass' ? 'good' : 'bad' } });
    }
    case 'review': {
      const line = `Review: ${c.verdict === 'approve' ? 'approved' : 'changes needed'}. ${count(c.rubric, (x) => x.result === 'pass')} of ${(c.rubric || []).length} checks passed, ${plural((c.findings || []).length, 'finding')}.`;
      return fill({ one_line: line, plain: line, verdict: { text: c.verdict === 'approve' ? 'approved' : 'changes needed', tone: c.verdict === 'approve' ? 'good' : 'bad' } });
    }
    case 'ticket':
      return fill({ one_line: c.title, plain: c.description, own: true, verdict: c.type ? { text: c.type, tone: '' } : null });
    case 'comms':
      return fill({ own: true, one_line: `${plural((c.drafts || []).length, 'draft message')} written. Nothing was posted.`, plain: `${plural((c.drafts || []).length, 'draft message')} written for you to copy. Nothing was posted or sent.`, verdict: { text: 'drafts only', tone: '' } });
    default:
      return fill({});
  }
}

// ---------------------------------------------------------------- stage bodies

function understandingBody(u, ctx) {
  const key = ctx.key;
  const ex = (u.examples || []).map((e) => [
    `<strong>${esc(e.title)}</strong>${e.covers?.length ? `<br>${e.covers.map((c) => pill(c)).join(' ')}` : ''}`,
    e.input ? `<code>${esc(e.input)}</code>` : `${esc(e.given)}<br><span class="muted">when</span> ${esc(e.when)}`,
    e.today ? esc(e.today) : '<span class="muted">not stated</span>',
    esc(e.expected || e.then),
  ]);
  const ac = (u.acceptance_criteria || []).map((a) => [`<strong>${esc(a.id)}</strong>`, esc(a.text), pill(a.source, a.source === 'ticket' ? 'good' : '')]);
  const affected = (u.affected || []).map((a) => [code(a.component), esc(a.why), ids(a.proof)]);
  const qs = (u.open_questions || []).map((q) => `<div class="q"><strong>${esc(q.id)}</strong> ${q.blocking ? pill('blocking', 'warn') : pill('not blocking')}<p>${esc(q.text)}</p>${q.answer ? `<p><span class="muted">Answer:</span> ${esc(q.answer)}</p>` : `<p class="muted">Answer with: /orgtomo:answer ${esc(key)} ${esc(q.id)} &lt;your answer&gt;</p>`}</div>`).join('');
  const i = u.intake;
  const state = (v) => pill(String(v), v === 'exists' ? 'good' : v === 'missing' || v === 'differs' ? 'bad' : '');
  const held = i?.key_assumption?.held;
  const intake = i ? `${two(['Seen today', p(i.restated?.observed)], ['Expected', p(i.restated?.expected)])}
<p><span class="muted">What has to change:</span> <code>${esc(i.restated?.change_target)}</code></p>
<h3>Names the ticket uses</h3>${table(['Name', 'Kind', 'Where it was checked', 'Proof'], (i.identifiers || []).map((d) => [`<code>${esc(d.name)}</code>${d.note ? `<br><span class="muted">${esc(d.note)}</span>` : ''}`, esc(d.kind), Object.entries(d.orgs || {}).map(([o, v]) => `${esc(o)} ${state(v)}`).join(' '), ids(d.proof)]))}
${i.size ? `<p><span class="muted">How many records this is about:</span> <strong>${esc(i.size.count)}</strong> (${esc(i.size.population)}${i.size.org ? `, counted in ${esc(i.size.org)}` : ''}) ${ids(i.size.proof)}</p>` : ''}
${i.key_assumption ? `<p><span class="muted">The assumption everything rests on:</span> ${esc(i.key_assumption.text)} ${pill(held === true ? 'holds' : held === false ? 'does not hold' : 'not tested', held === true ? 'good' : held === false ? 'bad' : 'warn')} ${ids(i.key_assumption.proof)}</p>` : ''}
${i.already_satisfied ? `<p><span class="muted">Already in place:</span> ${esc(i.already_satisfied)}</p>` : ''}
${i.recommendation ? `<p><span class="muted">Recommendation:</span> ${esc(i.recommendation)}</p>` : ''}` : '';
  return [
    '',
    u.today || u.wanted ? section('Today and wanted', two(['Today', p(u.today || '')], ['Wanted', p(u.wanted || '')])) : '',
    section('Examples', table(['Example', 'Input or situation', 'Today', 'Expected'], ex)),
    section('Acceptance criteria', table(['Id', 'Criterion', 'From'], ac)),
    qs ? section('Questions for you', qs) : '',
    intake ? section('Checked against the system', intake) : '',
    section('For a developer', `${p(u.summary_technical)}${table(['Component', 'Why it matters', 'Proof'], affected)}`),
    u.diagram ? section('Diagram', `<p class="muted">Mermaid source. It draws itself in Obsidian and on GitHub.</p><pre>${esc(u.diagram)}</pre>`) : '',
  ];
}

function reproBody(c) {
  const head = c.reproduced === true ? banner('Reproduced', 'bad', `The problem was reproduced in ${c.org}. The steps and the proof are below.`)
    : c.reproduced === false ? banner('Not reproduced', 'warn', `The problem could not be reproduced in ${c.org}. A human decides what happens next.`)
      : banner('Nothing to reproduce', '', `This ticket is a new feature. The page shows how ${c.org} behaves today.`);
  const data = (c.data_used || []).map((d) => [code(d.object), d.record_id ? code(d.record_id) : '<span class="muted">not stated</span>', pill(d.created_by_ticket ? 'made for this ticket' : 'existing record', d.created_by_ticket ? 'good' : 'warn')]);
  return [
    head,
    c.could_not_reproduce_reason ? section('Why it could not be reproduced', p(c.could_not_reproduce_reason)) : '',
    section('Steps', pic(stepsSvg(c.steps || [], { label: 'Steps of the reproduction' }), 'Each step: what was done, what was expected and what really happened.')),
    c.before_state ? section('How it is before any change', `${p(c.before_state.text)}<p>${ids(c.before_state.proof)}</p>`) : '',
    c.root_cause ? section('Cause', `${p(c.root_cause.text)}<p>${ids(c.root_cause.proof)}</p>`) : '',
    section('Test data used', table(['Object', 'Record', 'Where it came from'], data, { empty: 'No test data was recorded.' })),
  ];
}

function planBody(c, ctx) {
  const repro = ctx.read('02-repro');
  const und = ctx.read('01-understanding');
  const comps = (c.components || []).map((x) => [code(x.ref), pill(x.change, TONE_CHANGE[x.change] ?? ''), esc(x.what), esc(x.why), ids(x.proof)]);
  const tests = c.tests || [];
  const acs = uniq([...(und?.acceptance_criteria || []).map((a) => a.id), ...tests.flatMap((t) => t.covers || [])]);
  const cover = acs.length && tests.length ? matrixSvg({ rows: acs, cols: tests.map((t) => t.id), cells: acs.map((a) => tests.map((t) => (t.covers || []).includes(a))), corner: 'Criterion / test' }, { mode: 'mark', label: 'Which test covers which acceptance criterion' }) : '';
  const order = (c.order || []).map((ref, i) => ({ label: ref, sub: `${i + 1}` }));
  return [
    '',
    repro?.root_cause ? section('Root cause', `${p(repro.root_cause.text)}<p class="muted small">From the reproduction. ${ids(repro.root_cause.proof)}</p>`) : '',
    section('The chosen fix', `${p(c.approach)}${(c.alternatives_rejected || []).length ? `<h3>Options not chosen</h3>${table(['Option', 'Why not'], c.alternatives_rejected.map((a) => [esc(a.option), esc(a.why_not)]))}` : ''}`),
    section('Components to change', `${table(['Component', 'Change', 'What', 'Why', 'Proof'], comps)}${order.length ? `<h3>Order of work</h3>${pic(chainSvg(order, { label: 'Order of work' }))}` : ''}`),
    blast((c.components || []).map((x) => x.ref), ctx),
    section('Test plan', `${pic(cover, 'A mark means the test covers the criterion. An empty row is a criterion no test covers.')}${table(['Test', 'Kind', 'Covers', 'What it checks'], tests.map((t) => [`<strong>${esc(t.id)}</strong>`, pill(t.kind), (t.covers || []).map((a) => pill(a)).join(' '), esc(t.description)]))}${(c.regression_tests || []).length ? `<h3>Existing tests to run before and after</h3><p>${c.regression_tests.map(code).join(' ')}</p>` : ''}${c.regression_note ? p(c.regression_note) : ''}`),
    (c.manual_steps || []).length ? section('Steps a human does by hand', table(['When', 'Step'], c.manual_steps.map((m) => [pill(m.when === 'pre' ? 'before the deploy' : 'after the deploy'), esc(m.text)]))) : '',
    (c.data_changes || []).length ? section('Changes to existing records', table(['Org', 'What', 'Which records', 'Can it be undone'], c.data_changes.map((d) => [esc(d.org), esc(d.what), esc(d.records), d.reversible === true ? pill('yes', 'good') : d.reversible === false ? pill('no', 'bad') : '<span class="muted">not stated</span>']))) : '',
    section('Risks', table(['Risk', 'How it is handled'], (c.risks || []).map((x) => [esc(x.text), esc(x.mitigation)]), { empty: 'No risks were listed.' })),
    section('Rollback', p(c.rollback)),
    (c.out_of_scope || []).length ? section('Not part of this ticket', list(c.out_of_scope.map(esc))) : '',
  ];
}

function buildBody(c, ctx) {
  const comps = c.components || [];
  const kinds = ['new', 'modify', 'delete'].filter((k) => comps.some((x) => x.change === k));
  const flow = flowSvg([
    { title: 'Component', boxes: comps.map((x, i) => ({ id: `c${i}`, label: x.ref })) },
    { title: 'Kind of change', boxes: kinds.map((k) => ({ id: `k-${k}`, label: k, sub: plural(count(comps, (x) => x.change === k), 'component'), tone: TONE_CHANGE[k] })) },
  ], comps.map((x, i) => ({ from: `c${i}`, to: `k-${x.change}` })), { label: 'Each component and the kind of change' });
  const deploys = ctx.evidence.filter((e) => e.kind === 'deploy').map((e) => [
    `${idc(e.id)}${e.id === c.deploy?.evidence ? ` ${pill('reported by this stage', 'acc')}` : ''}`, `<span class="muted nw">${esc(when(e.at))}</span>`, esc(e.org || ''),
    esc(e.meta?.restore ? 'restore' : e.meta?.check_only ? 'check only' : 'deploy'), pill(e.ok === false ? 'failed' : 'ok', e.ok === false ? 'bad' : 'good'), esc(e.summary),
  ]);
  const base = ctx.read('00-baseline');
  const backups = (base?.backups || []).map((b) => [code(b.ref), outcome(b.status), b.evidence ? idc(b.evidence) : '', esc(b.reason || '')]);
  return [
    (c.deviations || []).length ? banner(`${plural(c.deviations.length, 'deviation')} from the plan`, 'warn', 'The Builder did something the plan did not say. Read why below.') : '',
    (c.deviations || []).length ? section('Deviations from the plan', table(['Component', 'Why'], c.deviations.map((d) => [code(d.ref), esc(d.why)]))) : '',
    section('What changed', `${pic(flow, 'Each component points to the kind of change made to it.')}${table(['Component', 'Change', 'File'], comps.map((x) => [code(x.ref), pill(x.change, TONE_CHANGE[x.change] ?? ''), code(x.path)]))}`),
    section('Deploy attempts', `<p>This stage reports the deploy to <strong>${esc(c.deploy?.org)}</strong> as ${idc(c.deploy?.evidence)}.</p>${table(['Id', 'When', 'Org', 'Kind', 'Result', 'What the ledger says'], deploys, { empty: 'The evidence ledger holds no deploy for this ticket.' })}`),
    section('Backups', base ? `${table(['Component', 'Backup', 'Evidence', 'Note'], backups, { empty: 'The baseline lists no backups.' })}${(base.tests || []).length ? `<h3>Tests before the change</h3>${table(['Test', 'Result', 'Evidence'], base.tests.map((t) => [esc(t.name), outcome(t.outcome), t.evidence ? idc(t.evidence) : '']))}` : ''}${base.notes ? p(base.notes) : ''}` : '<p class="muted">No baseline file was found for this ticket, so backups are not shown.</p>'),
    section('Unit tests added', (c.unit_tests_added || []).length ? `<p>${c.unit_tests_added.map(code).join(' ')}</p>` : '<p class="muted">None.</p>'),
    c.notes ? section('Notes from the Builder', p(c.notes)) : '',
    blast(comps.map((x) => x.ref), ctx),
  ];
}

function qaBody(c, ctx) {
  const plan = ctx.read('03-plan');
  const und = ctx.read('01-understanding');
  const kindOf = new Map((plan?.tests || []).map((t) => [t.id, t.kind]));
  const results = c.results || [];
  const rank = { fail: 0, blocked: 1, pass: 2 };
  const sorted = [...results].sort((a, b) => (rank[a.outcome] ?? 3) - (rank[b.outcome] ?? 3));
  const rowNames = uniq(results.map((x) => kindOf.get(x.test) || 'not in the plan'));
  const cols = ['pass', 'fail', 'blocked'];
  const rows = rowNames.map((k) => cols.map((o) => count(results, (x) => (kindOf.get(x.test) || 'not in the plan') === k && x.outcome === o)));
  const reg = c.regression || [];
  if (reg.length) { rowNames.push('regression suite'); rows.push(cols.map((o) => count(reg, (x) => x.outcome === o))); }
  const matrix = matrixSvg({ rows: rowNames, cols, cells: rows, tones: ['good', 'bad', 'warn'], corner: 'Kind of test / result' }, { label: 'Tests by kind and result' });
  const acs = uniq([...(und?.acceptance_criteria || []).map((a) => a.id), ...results.flatMap((x) => x.covers || [])]);
  const bars = [{ label: 'Tests that passed', value: count(results, (x) => x.outcome === 'pass'), total: results.length, tone: 'good' }];
  if (acs.length) bars.push({ label: 'Acceptance criteria with a passing test', value: count(acs, (a) => results.some((x) => x.outcome === 'pass' && (x.covers || []).includes(a))), total: acs.length, tone: 'good' });
  if (reg.length) bars.push({ label: 'Regression tests that passed', value: count(reg, (x) => x.outcome === 'pass'), total: reg.length, tone: 'good' });
  for (const id of [...citations(c).keys()].filter((x) => ctx.byId.get(x)?.kind === 'apex-test').slice(0, 4)) {
    const s = ctx.payload(id)?.payload?.summary;
    if (!s) continue;
    if (Number(s.ran) > 0) bars.push({ label: `Test methods passed in run ${id}`, value: Number(s.passed) || 0, total: Number(s.ran), tone: 'good' });
    const pct = parseFloat(String(s.coverage ?? ''));
    if (Number.isFinite(pct)) bars.push({ label: `Code coverage reported by run ${id}`, value: pct, total: 100, text: `${pct}%`, tone: 'acc' });
  }
  const rerun = c.repro_rerun;
  return [
    c.verdict === 'pass' ? banner('Tests passed', 'good', `Verdict of the Tester in ${c.org}: pass.`) : banner('Tests failed', 'bad', `Verdict of the Tester in ${c.org}: fail. A failing test run sends the ticket back to planning.`),
    (c.failures || []).length ? section('What failed', table(['Test', 'Why', 'Where the cause may be', 'Proof'], c.failures.map((f) => [`<strong>${esc(f.test)}</strong>`, esc(f.why), pill(f.suspected_stage, 'warn'), ids(f.proof)]))) : '',
    section('Test matrix', `${pic(matrix, 'How many tests of each kind passed, failed or could not run.')}${table(['Test', 'Kind', 'Covers', 'Result', 'Notes', 'Proof'], sorted.map((x) => [`<strong>${esc(x.test)}</strong>`, esc(kindOf.get(x.test) || 'not in the plan'), (x.covers || []).map((a) => pill(a)).join(' '), outcome(x.outcome), esc(x.notes || ''), ids(x.proof)]), { label: 'Test results, failed first' })}`),
    section('Numbers', `${pic(barSvg(bars, { label: 'Test numbers' }))}${c.bulk ? `<p><span class="muted">Bulk test:</span> ${c.bulk.tested ? `<strong>${esc(c.bulk.records)}</strong> records in one run` : 'not run'} ${ids(c.bulk.proof)}</p>` : ''}`),
    rerun ? section('The original problem, run again', `<p>${outcome(rerun.outcome)} ${ids(rerun.proof)}</p>`) : '',
    reg.length ? section('Regression', table(['Existing test', 'Result', 'Evidence'], [...reg].sort((a, b) => (rank[a.outcome] ?? 3) - (rank[b.outcome] ?? 3)).map((x) => [esc(x.name), outcome(x.outcome), x.evidence ? idc(x.evidence) : '']))) : '',
  ];
}

function reviewBody(c, ctx) {
  const textOf = new Map((ctx.rubric || []).map((x) => [x.id, x.text]));
  const rubric = c.rubric || [];
  const findings = c.findings || [];
  const sev = ['blocker', 'major', 'minor'];
  const tone = { blocker: 'bad', major: 'warn', minor: '' };
  return [
    c.verdict === 'approve' ? banner('Approved by the Reviewer', 'good', 'Verdict of the Reviewer: approve.') : banner('Changes needed', 'bad', 'Verdict of the Reviewer: changes. A review that asks for changes sends the ticket back to planning.'),
    section('Checklist', `<div class="stats">${['pass', 'fail', 'na'].map((v) => `<div class="stat"><b>${count(rubric, (x) => x.result === v)}</b><span>${v === 'na' ? 'not applicable' : v}</span></div>`).join('')}</div>${pic(checklistSvg(rubric.map((x) => ({ id: x.id, text: textOf.get(x.id) || '', result: x.result, note: [x.note, (x.proof || []).length ? `Proof: ${x.proof.join(', ')}` : ''].filter(Boolean).join('  ') })), { label: 'Review checklist' }), 'Every check of the review with its result, the note of the Reviewer and the proof.')}`),
    section('Findings', `<div class="stats">${sev.map((s) => `<div class="stat"><b>${count(findings, (f) => f.severity === s)}</b><span>${esc(s)}</span></div>`).join('')}</div>${findings.length ? sev.filter((s) => findings.some((f) => f.severity === s)).map((s) => `<h3>${esc(s)}</h3>${table(['Finding', 'Component', 'Whose work', 'Proof'], findings.filter((f) => f.severity === s).map((f) => [`${pill(s, tone[s])} ${esc(f.text)}`, f.component ? code(f.component) : '', esc(f.agent || ''), ids(f.proof)]), { label: `${s} findings` })}`).join('') : '<p class="muted">No findings.</p>'}`),
  ];
}

function ticketBody(t) {
  return [
    '',
    section('Acceptance criteria as written', table(['Id', 'Criterion'], (t.acceptance_criteria || []).map((a) => [`<strong>${esc(a.id)}</strong>`, esc(a.text)]), { empty: 'None written in the tracker. The Analyst derives them.' })),
    t.comments_summary ? section('Comments', p(t.comments_summary)) : '',
    (t.links || []).length ? section('Links', list(t.links.map(code))) : '',
    section('Where it came from', `<p>Read with ${code(t.source?.tool)} on ${esc(when(t.source?.fetched_at))}. Addresses and numbers are masked before the text is stored.</p>`),
  ];
}

function commsBody(c) {
  return [
    banner('Drafts only', 'warn', 'Nothing on this page was posted or sent. Copy what you want to use.'),
    ...(c.drafts || []).map((d, i) => section(`Draft ${i + 1}`, `<p>${pill(d.channel, 'acc')} ${pill(d.level === 'technical' ? 'technical' : 'plain words')} ${(d.audience || []).length ? `<span class="muted">for</span> ${esc(d.audience.join(', '))}` : ''}</p><pre>${esc(d.text)}</pre>`)),
  ];
}

// Each body returns a list of HTML parts. The first part is the banner of the stage ('' when it has none); it is shown at the top of the page.
const BODY = { ticket: ticketBody, understanding: understandingBody, repro: reproBody, plan: planBody, build: buildBody, qa: qaBody, review: reviewBody, comms: commsBody };
export const PAGE_KINDS = Object.keys(BODY);

/** Fill in what a caller left out, so a page can be built from a contract alone. */
export function context(ctx = {}) {
  const evidence = ctx.evidence || [];
  return {
    key: ctx.key || '', ticket: ctx.ticket || {}, stage: { id: '', label: '', standing: null, lead_check: null, ...(ctx.stage || {}) },
    evidence, byId: new Map(evidence.map((e) => [e.id, e])), read: ctx.read || (() => null), payload: ctx.payload || (() => null),
    graph: ctx.graph || { available: false }, rubric: ctx.rubric || [], crumbs: ctx.crumbs || [], builtAt: ctx.builtAt || new Date().toISOString(), file: ctx.file || 'the contract',
  };
}

/**
 * The whole page of one stage.
 * @param {string} kind contract name (understanding, repro, plan, build, qa, review, ticket, comms)
 * @param {object} c the contract
 * @param {object} raw page context (see `context`)
 */
export function stageHtml(kind, c, raw) {
  const ctx = context(raw);
  const s = summarize(kind, c, ctx);
  const t = ctx.ticket;
  const label = ctx.stage.label || KIND_LABEL[kind] || kind;
  const standing = ctx.stage.standing;
  const plain = `${p(s.plain)}${s.own ? '' : '<p class="muted small">The agent wrote no plain-language text for this stage. The words above are put together from the contract.</p>'}${s.next ? `<div class="next"><h3>What happens next</h3>${p(s.next)}</div>` : ''}`;
  const [lead, ...parts] = BODY[kind] ? BODY[kind](c, ctx) : [''];
  const body = [
    standing && standing.passed === false ? banner('Draft', 'warn', `This stage stands at: ${standing.text}. Read this page as a draft until the stage has passed its checks.`) : '',
    lead,
    section('In plain words', plain),
    s.example ? section('One example', examplePic(s.example, 'One real case from this stage.')) : '',
    ...parts,
    selfReview(c.self_review),
    kind === 'ticket' || kind === 'comms' ? '' : proofSection(c, ctx),
  ].filter(Boolean).join('\n');
  return frame({
    title: `${ctx.key}: ${label}`, key: ctx.key, kind: label,
    pills: [t.type && kind !== 'ticket' ? pill(t.type) : '', s.verdict ? pill(s.verdict.text, s.verdict.tone) : '', standing ? pill(standing.text, standing.tone) : ''],
    heading: t.title || c.title || ctx.key, lede: s.one_line, crumbs: ctx.crumbs, body, source: ctx.file, builtAt: ctx.builtAt, standing: standing ? standing.text : '',
  });
}
