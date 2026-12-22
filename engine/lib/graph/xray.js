// Org X-ray: one page a person reads right after setup. It says how big the
// org is, where the automation sits, what deserves a second look, how the org
// is built, and where the map is blind. It is written from the graph only. It
// gives no advice to delete or change anything: that is the work of a ticket.
//
//   vault/orgs/<org>/Org-Xray.html   the page (plain HTML, no script)
//   vault/orgs/<org>/Org-map.md      the same facts as a note, with the commands to ask the map
import path from 'node:path';
import { parseRef } from '../metadata.js';
import { layout } from '../paths.js';
import { writeText, formatFrontmatter } from '../util.js';
import { withGraph } from './store.js';
import { automationByObject } from './exec.js';
import { healthMarkdown } from './verify.js';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n) => Number(n || 0).toLocaleString('en-US');
const NOT_TEST = `n.facts NOT LIKE '%"is_test":true%'`;

/** Everything the page shows, as plain data (also used by the control panel). */
export function xrayData(root, orgName) {
  return withGraph(root, orgName, (g) => {
    const nodes = (type) => g.all('SELECT ref, name, object, flags, facts FROM nodes WHERE type = ? AND in_source = 1', type).map((r) => ({ ...r, flags: JSON.parse(r.flags), facts: JSON.parse(r.facts) }));
    const triggers = nodes('ApexTrigger');
    const flows = nodes('Flow');
    const classes = nodes('ApexClass');
    const perEvent = new Map();
    for (const t of triggers) for (const ev of t.facts.events || []) { const k = `${t.facts.object}|${ev}`; perEvent.set(k, [...(perEvent.get(k) || []), t.name]); }
    const multi = [...perEvent].filter(([, list]) => list.length > 1).map(([k, list]) => ({ object: k.split('|')[0], event: k.split('|')[1], triggers: list.sort() }));
    const noFault = flows.filter((f) => f.facts.status === 'Active' && Number(f.facts.no_fault_path) > 0).sort((a, b) => b.facts.no_fault_path - a.facts.no_fault_path);
    const ids = classes.filter((c) => c.facts.hardcoded_ids && !c.facts.is_test).sort((a, b) => b.facts.hardcoded_ids - a.facts.hardcoded_ids);
    const versions = classes.map((c) => Number(c.facts.api_version)).filter((v) => v > 0).sort((a, b) => a - b);
    const newest = versions.at(-1) || 0;
    const old = versions.filter((v) => v <= newest - 15).length;
    const writers = g.all(`SELECT e.dst AS field, COUNT(DISTINCT e.src) AS n FROM edges e JOIN nodes n ON n.ref = e.src WHERE e.kind = 'writes' AND n.type IN ('Flow', 'ApexClass', 'ApexTrigger', 'Workflow') AND ${NOT_TEST} GROUP BY e.dst HAVING n >= 3 ORDER BY n DESC, e.dst LIMIT 12`);
    const handler = triggers.filter((t) => g.get(`SELECT COUNT(DISTINCT dst) AS n FROM edges WHERE src = ? AND kind = 'calls'`, t.ref).n >= 1).length;
    const testHelpers = g.all(`SELECT e.dst AS ref, COUNT(DISTINCT e.src) AS n FROM edges e JOIN nodes n ON n.ref = e.src WHERE e.kind = 'calls' AND n.facts LIKE '%"is_test":true%' GROUP BY e.dst ORDER BY n DESC LIMIT 3`);
    const sharing = {};
    for (const c of classes.filter((x) => !x.facts.is_test)) sharing[c.facts.sharing || 'not declared'] = (sharing[c.facts.sharing || 'not declared'] || 0) + 1;
    return {
      org: orgName, built_at: g.meta('built_at'), source: g.meta('source'),
      size: { components: g.meta('in_source'), named_not_retrieved: g.meta('nodes') - g.meta('in_source'), links: g.meta('edges'), by_confidence: g.meta('by_confidence'), by_kind: g.meta('by_kind') },
      busiest: automationByObject(g, { limit: 10 }).map((b) => ({ ...b, records: JSON.parse(g.get('SELECT facts FROM nodes WHERE ref = ?', `CustomObject:${b.object}`)?.facts || '{}').records ?? null })),
      look_at: {
        several_triggers_on_one_event: multi,
        active_flows_without_fault_path: { count: noFault.length, top: noFault.slice(0, 8).map((f) => ({ flow: f.name, elements: f.facts.no_fault_path })) },
        apex_with_record_ids_in_code: { count: ids.length, top: ids.slice(0, 8).map((c) => ({ class: c.name, ids: c.facts.hardcoded_ids })) },
        fields_with_three_or_more_writers: writers.map((w) => ({ field: parseRef(w.field).name, writers: w.n })),
        flows_where_source_is_not_the_active_version: flows.filter((f) => f.flags.includes('source_is_not_the_active_version')).map((f) => f.name),
        flows_not_active: flows.filter((f) => f.facts.status && f.facts.status !== 'Active').length,
        apex_api_versions: versions.length ? { oldest: versions[0], newest, classes: versions.length, fifteen_or_more_behind: old } : null,
      },
      how_it_is_built: {
        triggers: triggers.length, triggers_that_call_a_class: handler,
        classes: classes.filter((c) => !c.facts.is_test).length, test_classes: classes.filter((c) => c.facts.is_test).length, async_classes: classes.filter((c) => c.facts.is_async).length,
        sharing, most_called_by_tests: testHelpers.map((t) => ({ class: parseRef(t.ref).name, test_classes: t.n })),
        flows: flows.length, record_triggered_flows: flows.filter((f) => String(f.facts.trigger_type || '').startsWith('Record')).length,
      },
      blind: { unknowns: g.meta('unknowns'), by_kind: g.meta('unknowns_by_kind') || {}, coverage: g.all('SELECT type, in_source, with_links, in_org, links_supported, note FROM coverage ORDER BY in_source DESC, type') },
      health: g.meta('health'),
    };
  });
}

const STYLE = `:root{--bg:#f6f7fb;--card:#fff;--ink:#1a2140;--muted:#5b6487;--line:#dde1ee;--soft:#eceff7;--accent:#2f4bb8;--good:#1c7a4c;--good-bg:#dff3e7;--warn:#7d5800;--warn-bg:#fbf0d0;--bad:#b22f3a;--bad-bg:#fbe3e5}
@media (prefers-color-scheme:dark){:root{--bg:#0f1220;--card:#171b2e;--ink:#e8ebf7;--muted:#a3abca;--line:#2a304a;--soft:#1f2439;--accent:#93a7ff;--good:#6fd3a0;--good-bg:#173527;--warn:#e6c35c;--warn-bg:#3a3013;--bad:#f2909a;--bad-bg:#401e24}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 16px 64px;display:flex;flex-direction:column;gap:18px}
h1{font-size:28px;margin:0;line-height:1.2}h2{font-size:18px;margin:0}h3{font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin:0}
p{margin:0 0 8px}section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;display:flex;flex-direction:column;gap:12px;min-width:0}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.tile{background:var(--soft);border-radius:10px;padding:12px 14px}
.tile b{display:block;font-size:26px;line-height:1.1;font-variant-numeric:tabular-nums}.tile span{font-size:12.5px;color:var(--muted)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:11.5px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;background:var(--soft);padding:1px 5px;border-radius:4px}
.pill{font-size:11.5px;font-weight:600;border-radius:6px;padding:2px 8px;background:var(--soft);color:var(--muted);white-space:nowrap}
.pill.good{background:var(--good-bg);color:var(--good)}.pill.warn{background:var(--warn-bg);color:var(--warn)}.pill.bad{background:var(--bad-bg);color:var(--bad)}
.muted{color:var(--muted)}.lede{font-size:17px;color:var(--muted);max-width:70ch}.bar{height:10px;border-radius:5px;background:var(--soft);overflow:hidden;display:flex}.bar i{display:block;height:100%}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px}ul{margin:0;padding-left:20px}li{margin-bottom:4px}`;

const table = (heads, rows, numeric = []) => (rows.length ? `<div class="scroll"><table><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric.includes(i) ? ' class="n"' : ''}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<p class="muted">None found.</p>');
const pill = (text, kind = '') => `<span class="pill ${kind}">${esc(text)}</span>`;

export function xrayHtml(d) {
  const c = d.size.by_confidence || {};
  const total = Math.max(1, (c.confirmed || 0) + (c.proven || 0) + (c.inferred || 0));
  const pct = (n) => `${Math.round(((n || 0) / total) * 1000) / 10}%`;
  const la = d.look_at;
  const h = d.health;
  const statusPill = (s) => pill(s === 'pass' ? 'pass' : s === 'warn' ? 'look at this' : 'not run', s === 'pass' ? 'good' : s === 'warn' ? 'warn' : '');
  const support = (s) => pill(s === 'yes' ? 'links read' : s === 'partial' ? 'partly read' : s === 'none' ? 'holds no links' : 'not read', s === 'yes' ? 'good' : s === 'partial' ? 'warn' : s === 'none' ? '' : 'bad');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(d.org)}: Org X-ray</title><style>${STYLE}</style></head>
<body><main>
<header><h3>Org X-ray · ${esc(d.org)}</h3><h1>What this org is made of</h1>
<p class="lede">Built by the engine from the retrieved metadata on ${esc(String(d.built_at).slice(0, 16).replace('T', ' '))} UTC. Every number comes from the org graph. Nothing on this page was written by a model.</p></header>

<section><h2>Size</h2>
<div class="tiles"><div class="tile"><b>${num(d.size.components)}</b><span>components read from source</span></div><div class="tile"><b>${num(d.size.links)}</b><span>typed links between them</span></div><div class="tile"><b>${num(d.size.named_not_retrieved)}</b><span>named by others, not retrieved</span></div><div class="tile"><b>${num(d.blind.unknowns)}</b><span>places the map could not see into</span></div></div>
<div><h3>How sure the links are</h3><div class="bar" role="img" aria-label="confirmed ${pct(c.confirmed)}, proven ${pct(c.proven)}, inferred ${pct(c.inferred)}"><i style="width:${pct(c.confirmed)};background:var(--good)"></i><i style="width:${pct(c.proven)};background:var(--accent)"></i><i style="width:${pct(c.inferred)};background:var(--warn)"></i></div>
<p class="muted" style="margin-top:6px">${pill(`confirmed ${num(c.confirmed)}`, 'good')} two sources agree · ${pill(`proven ${num(c.proven)}`)} one reader, exact file and line · ${pill(`inferred ${num(c.inferred)}`, 'warn')} weaker signal</p></div></section>

<section><h2>Where the automation sits</h2><p class="muted">Objects with the most triggers, flows and rules that run when a record is saved.</p>
${table(['Object', 'Automation', 'Records (about)', 'By kind'], d.busiest.map((b) => [`<code>${esc(b.object)}</code>`, num(b.total), b.records === null ? '<span class="muted">not asked</span>' : num(b.records), Object.entries(b.by_type).sort((x, y) => y[1] - x[1]).map(([t, n]) => `${esc(t)} ${n}`).join(' · ')]), [1, 2])}
<p class="muted">Ask for one object: <code>orgtomo brain runs-on ${esc(d.org)} &lt;Object&gt; update</code></p></section>

<section><h2>Worth a second look</h2><p class="muted">Facts, not verdicts. Each one is a place where bugs often hide.</p>
<div class="two">
<div><h3>Several triggers on one event (${la.several_triggers_on_one_event.length})</h3><p class="muted">Salesforce does not guarantee their order.</p>${table(['Object', 'Event', 'Triggers'], la.several_triggers_on_one_event.slice(0, 8).map((m) => [`<code>${esc(m.object)}</code>`, esc(m.event), m.triggers.map((t) => `<code>${esc(t)}</code>`).join(' ')]))}</div>
<div><h3>Fields with three or more writers (${la.fields_with_three_or_more_writers.length})</h3><p class="muted">Flows, triggers, classes and workflow that set the same field.</p>${table(['Field', 'Writers'], la.fields_with_three_or_more_writers.map((w) => [`<code>${esc(w.field)}</code>`, num(w.writers)]), [1])}</div>
<div><h3>Active flows with an element that has no fault path (${num(la.active_flows_without_fault_path.count)})</h3>${table(['Flow', 'Elements'], la.active_flows_without_fault_path.top.map((f) => [`<code>${esc(f.flow)}</code>`, num(f.elements)]), [1])}</div>
<div><h3>Apex with record Ids written in the code (${num(la.apex_with_record_ids_in_code.count)})</h3><p class="muted">An Id works in one org only.</p>${table(['Class', 'Ids'], la.apex_with_record_ids_in_code.top.map((x) => [`<code>${esc(x.class)}</code>`, num(x.ids)]), [1])}</div>
</div>
<ul>
${la.flows_where_source_is_not_the_active_version.length ? `<li>${pill('look at this', 'warn')} ${la.flows_where_source_is_not_the_active_version.length} flow(s) are mapped from a version that is not the active one: ${la.flows_where_source_is_not_the_active_version.slice(0, 8).map((f) => `<code>${esc(f)}</code>`).join(' ')}</li>` : ''}
<li>${num(la.flows_not_active)} flow(s) in the source are not active.</li>
${la.apex_api_versions ? `<li>Apex API versions run from ${esc(la.apex_api_versions.oldest)} to ${esc(la.apex_api_versions.newest)}; ${num(la.apex_api_versions.fifteen_or_more_behind)} of ${num(la.apex_api_versions.classes)} classes are 15 or more versions behind the newest.</li>` : ''}
</ul></section>

<section><h2>How this org is built</h2>
<div class="tiles"><div class="tile"><b>${num(d.how_it_is_built.triggers_that_call_a_class)} / ${num(d.how_it_is_built.triggers)}</b><span>triggers hand the work to a class</span></div><div class="tile"><b>${num(d.how_it_is_built.classes)}</b><span>Apex classes (plus ${num(d.how_it_is_built.test_classes)} test classes)</span></div><div class="tile"><b>${num(d.how_it_is_built.async_classes)}</b><span>asynchronous classes</span></div><div class="tile"><b>${num(d.how_it_is_built.record_triggered_flows)} / ${num(d.how_it_is_built.flows)}</b><span>flows are record-triggered</span></div></div>
<p>Sharing declared on classes: ${Object.entries(d.how_it_is_built.sharing).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${esc(k)} ${num(n)}`).join(' · ') || 'none read'}.</p>
${d.how_it_is_built.most_called_by_tests.length ? `<p>Classes most test classes call (often the test data helper): ${d.how_it_is_built.most_called_by_tests.map((t) => `<code>${esc(t.class)}</code> (${num(t.test_classes)})`).join(', ')}.</p>` : ''}</section>

<section><h2>Where the map is blind</h2><p class="muted">The map never says "nothing uses this". It says what it saw, and here is what it could not see.</p>
${table(['Type', 'In source', 'With links', 'In org', 'Links', 'Note'], d.blind.coverage.map((r) => [esc(r.type), num(r.in_source), num(r.with_links), r.in_org === null ? '<span class="muted">not asked</span>' : num(r.in_org), support(r.links_supported), esc(r.note || '')]), [1, 2, 3])}
<p>Places inside files the readers could not follow: ${Object.entries(d.blind.by_kind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${esc(k.replace(/_/g, ' '))} ${num(n)}`).join(' · ') || 'none'}. List them: <code>orgtomo brain unknowns ${esc(d.org)}</code></p></section>

${h ? `<section><h2>The map checked itself</h2>${table(['Check', 'Result', 'Numbers'], h.checks.map((k) => [esc(k.title), statusPill(k.status), Object.entries(k.numbers).map(([a, b]) => `${esc(a.replace(/_/g, ' '))} <strong>${num(b)}</strong>`).join(' · ') || '<span class="muted">-</span>']))}
${h.checks.map((k) => `<p><strong>${esc(k.title)}.</strong> ${esc(k.detail.join(' '))}</p>`).join('')}</section>` : ''}

<p class="muted">Explore the map in the control panel (<code>orgtomo ui</code>, Org map) or ask it from a terminal: <code>orgtomo brain find</code>, <code>card</code>, <code>links</code>, <code>impact</code>, <code>runs-on</code>, <code>unknowns</code>.</p>
</main></body></html>
`;
}

/** Write the X-ray page and the Org-map note of one org. */
export function writeOrgReports(root, orgName) {
  const d = xrayData(root, orgName);
  const dir = layout(root).orgVault(orgName);
  writeText(path.join(dir, 'Org-Xray.html'), xrayHtml(d));
  const c = d.size.by_confidence || {};
  const cov = d.blind.coverage.map((r) => `| ${r.type} | ${r.in_source} | ${r.with_links} | ${r.links_supported} | ${(r.note || '').replace(/\|/g, '/')} |`).join('\n');
  writeText(path.join(dir, 'Org-map.md'), `${formatFrontmatter({ type: 'org-map', org: orgName, built: d.built_at, components: d.size.components, links: d.size.links, tags: ['orgtomo/fact'] })}# ${orgName}: org map\n\n> Generated. The org graph is built by the engine from the retrieved metadata. A model cannot write into it.\n\n- **${d.size.components}** components read from \`${d.source}\`, **${d.size.links}** typed links.\n- Confidence: ${c.confirmed || 0} confirmed (two sources agree), ${c.proven || 0} proven (one reader, exact file and line), ${c.inferred || 0} inferred (weaker signal).\n- **${d.blind.unknowns}** places the map could not see into.\n- The page for people: [Org X-ray](Org-Xray.html)\n\n## Ask the map\n\n\`\`\`\norgtomo brain find ${orgName} <words>             find a component by name or label\norgtomo brain card ${orgName} <Type:Name>         what it is, link counts, what is unknown\norgtomo brain links ${orgName} <Type:Name>        its links with file and line (--dir in|out, --kind reads)\norgtomo brain impact ${orgName} <Type:Name>       what a change to it touches, level by level\norgtomo brain runs-on ${orgName} <Object> update  what runs when a record is saved, in order\norgtomo brain unknowns ${orgName} [Type:Name]     where the map is blind\norgtomo brain health ${orgName}                   the map's own checks\n\`\`\`\n\nEvery answer starts with counts. A link with no proof does not exist in the map; a component with no link is **not** proven unused.\n\n## Coverage\n\n| Type | In source | With links | Links read | Note |\n|---|---|---|---|---|\n${cov}\n\n## The map checked itself\n\n${d.health ? healthMarkdown(d.health) : '_Not checked yet. Run: orgtomo brain health ' + orgName + '_'}\n`);
  return { xray: `vault/orgs/${orgName}/Org-Xray.html`, note: `vault/orgs/${orgName}/Org-map.md` };
}
