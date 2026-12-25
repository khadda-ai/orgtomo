// The graph checks itself. Each check gives its own numbers; there is no single
// score, because a good area must not hide a weak one. A check that could not
// run says "not run" and why. It never reports zero in place of "not checked".
//
//   1 complete      were all source files read, and does the org hold more than was retrieved
//   2 names         do the links point at components that exist in the source
//   3 two witnesses does the org's own dependency data agree with the source readers
//   4 flow version  is the retrieved flow version the one that is active
//   5 sample        open the cited file and line again for a sample of links
//   6 trace         compare the built order with a real debug log (not automated in this version)
import path from 'node:path';
import { parseRef, refFromPath } from '../metadata.js';
import { exists, readText, listFiles, nowIso, SOURCE_IGNORE } from '../util.js';
import { withGraph } from './store.js';

const leafOf = (ref) => parseRef(ref).name.split('.').pop();
/** Spellings of a target that count as "the file names it here": the name, its relationship form, the lookup without Id. */
const spellings = (ref) => { const leaf = leafOf(ref).toLowerCase(); return [...new Set([leaf, leaf.replace(/__c$/, '__r'), leaf.replace(/id$/, ''), parseRef(ref).name.toLowerCase()])].filter((s) => s.length > 1); };

/**
 * Run the checks and store the report inside the graph.
 * @returns {object} the health report
 */
export function verifyGraph(root, orgName, { sample = 200 } = {}) {
  return withGraph(root, orgName, (g) => {
    const source = g.meta('source');
    const dir = path.join(root, source || '');
    const checks = [];

    // 1 complete
    const notRead = g.meta('not_read') || {};
    const failed = Object.values(notRead).reduce((a, b) => a + b, 0);
    let unmapped = [];
    if (exists(dir)) unmapped = listFiles(dir, { ignore: SOURCE_IGNORE }).filter((f) => /\/(main\/default|src)\//.test(`/${f}`) && !refFromPath(f) && !/(^|\/)(package\.xml|\.forceignore|README\.md|jsconfig\.json|\.eslintrc\.json|\.gitignore|sfdx-project\.json)$/.test(f));
    const folders = {};
    for (const f of unmapped) { const m = /(?:main\/default|src)\/([^/]+)\//.exec(f); const k = m ? m[1] : '(other)'; folders[k] = (folders[k] || 0) + 1; }
    const cov = g.all('SELECT type, in_source, in_org FROM coverage WHERE in_org IS NOT NULL');
    const short = cov.filter((c) => c.in_org > c.in_source).map((c) => ({ type: c.type, in_org: c.in_org, in_source: c.in_source, missing: c.in_org - c.in_source }));
    checks.push({
      id: 'complete', title: 'Everything retrieved was read',
      status: failed || unmapped.length || short.length ? 'warn' : 'pass',
      numbers: { components: g.meta('in_source'), files_not_read: failed, files_of_unknown_types: unmapped.length, types_compared_with_org: cov.length },
      detail: [failed ? `${failed} file(s) could not be read: ${JSON.stringify(notRead)}.` : null, unmapped.length ? `${unmapped.length} file(s) are of metadata types the map does not know yet: ${Object.entries(folders).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} ${n}`).join(', ')}.` : null,
        short.length ? `The org holds more unmanaged components than were retrieved: ${short.map((s) => `${s.type} ${s.in_source} of ${s.in_org}`).join(', ')}.` : null,
        cov.length ? null : 'The org was not asked for its own counts, so only the retrieved files were checked. Run: orgtomo brain witness <org>'].filter(Boolean),
    });

    // 2 names
    const dangling = g.all(`SELECT n.type AS type, COUNT(*) AS n FROM nodes n WHERE n.in_source = 0 AND n.flags NOT LIKE '%"standard"%' AND n.flags NOT LIKE '%"managed"%' GROUP BY n.type ORDER BY n DESC`);
    const standard = g.get(`SELECT COUNT(*) AS n FROM nodes WHERE in_source = 0 AND flags LIKE '%"standard"%'`).n;
    const managed = g.get(`SELECT COUNT(*) AS n FROM nodes WHERE in_source = 0 AND flags LIKE '%"managed"%'`).n;
    const danglingTotal = dangling.reduce((a, d) => a + d.n, 0);
    checks.push({
      id: 'names', title: 'Links point at components that exist',
      status: danglingTotal ? 'warn' : 'pass',
      numbers: { targets_in_source: g.meta('in_source'), standard_not_retrieved: standard, managed_not_retrieved: managed, custom_not_in_source: danglingTotal },
      detail: [danglingTotal ? `${danglingTotal} custom component(s) are named by others but have no file in the source (${dangling.slice(0, 6).map((d) => `${d.type} ${d.n}`).join(', ')}). Either they were not retrieved or the name is wrong. List them: orgtomo brain unknowns <org>` : null,
        `${standard} standard field(s) and object(s) are named; Salesforce does not hand those out as files, so they cannot be checked here.`].filter(Boolean),
      examples: g.all(`SELECT ref FROM nodes WHERE in_source = 0 AND flags NOT LIKE '%"standard"%' AND flags NOT LIKE '%"managed"%' ORDER BY ref LIMIT 8`).map((r) => r.ref),
    });

    // 3 two witnesses
    const w = g.meta('second_witness') || {};
    checks.push(w.collected ? {
      id: 'two_witnesses', title: 'The org\'s own dependency data agrees',
      status: w.api_only ? 'warn' : 'pass',
      numbers: { both_agree: w.both, org_only: w.api_only, source_only: w.source_only },
      detail: [`${w.both} link(s) are seen by both witnesses and are marked "confirmed".`, w.api_only ? `${w.api_only} dependency(ies) are listed by the org and were not found by the source readers. They were added as links with the org as the only witness; they show where the readers are blind.` : null,
        `${w.source_only} link(s) from Apex and flows are seen only in the source. The org's dependency data is a Beta API, is cut at 2,000 rows per query and does not cover every kind of link, so this number is expected to be large.`].filter(Boolean),
    } : { id: 'two_witnesses', title: 'The org\'s own dependency data agrees', status: 'not_run', numbers: {}, detail: ['The org was not asked. Run: orgtomo brain witness <org>, then build again.'] });

    // 4 flow version
    const flows = g.all(`SELECT ref, flags, facts FROM nodes WHERE type = 'Flow' AND in_source = 1`).map((r) => ({ ref: r.ref, flags: JSON.parse(r.flags), facts: JSON.parse(r.facts) }));
    const asked = flows.filter((f) => f.facts.active_in_org !== undefined);
    const stale = flows.filter((f) => f.flags.includes('source_is_not_the_active_version'));
    checks.push(asked.length ? {
      id: 'flow_version', title: 'The retrieved flow version is the active one',
      status: stale.length ? 'warn' : 'pass',
      numbers: { flows_checked: asked.length, active_in_org: asked.filter((f) => f.facts.active_in_org).length, source_is_not_active_version: stale.length },
      detail: [stale.length ? `${stale.length} flow(s) have an active version that is not the latest one. A plain retrieve returns the latest, so for these the map describes a version that is not running.` : 'For every active flow, the latest version is the active one.'],
      examples: stale.slice(0, 8).map((f) => f.ref),
    } : { id: 'flow_version', title: 'The retrieved flow version is the active one', status: 'not_run', numbers: { flows_in_source: flows.length }, detail: ['The org was not asked which version is active. Run: orgtomo brain witness <org>, then build again.'] });

    // 5 sample
    const total = g.get(`SELECT COUNT(*) AS n FROM proofs WHERE witness = 'source' AND file IS NOT NULL AND line IS NOT NULL`).n;
    const stepSize = Math.max(1, Math.ceil(total / Math.max(1, sample)));
    const rows = g.all(`SELECT p.file, p.line, p.detail, e.src, e.kind, e.dst FROM proofs p JOIN edges e ON e.id = p.edge_id WHERE p.witness = 'source' AND p.file IS NOT NULL AND p.line IS NOT NULL AND (p.rowid % ?) = 0 LIMIT ?`, stepSize, sample);
    const cache = new Map();
    const linesOf = (file) => { if (!cache.has(file)) { const abs = path.resolve(root, file); cache.set(file, exists(abs) ? readText(abs).split('\n') : null); } return cache.get(file); };
    let exact = 0;
    let near = 0;
    let indirect = 0;
    const missing = [];
    // When code works through a typed variable ("update cases;"), the line holds the operation, not the target's name.
    const operationOf = (r) => {
      const first = String(r.detail || '').split(' ')[0].toLowerCase();
      if (r.kind === 'dml') return [first, 'recordupdates', 'recordcreates', 'recorddeletes'].filter(Boolean);
      if (r.kind === 'calls' || r.kind === 'enqueues') return /^[a-z_]\w*$/.test(first) ? [first, 'enqueuejob', 'executebatch'] : [];
      if (r.kind === 'uses') return [leafOf(r.dst).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()];
      // a query through a child relationship names the relationship on the line, not the object
      if (r.kind === 'queries' || r.kind === 'reads') { const m = /(?:child relationship|the lookup behind) (\w+)/.exec(String(r.detail || '')); return m ? [m[1].toLowerCase()] : []; }
      return [];
    };
    for (const r of rows) {
      const lines = linesOf(r.file);
      if (!lines) { missing.push({ file: r.file, line: r.line, link: `${r.src} ${r.kind} ${r.dst}`, why: 'file not found' }); continue; }
      const names = spellings(r.dst);
      const hit = (text) => names.some((n) => String(text || '').toLowerCase().includes(n));
      const window = r.file.endsWith('.xml') ? 80 : 30;
      if (hit(lines[r.line - 1])) exact += 1;
      else if (hit(lines.slice(r.line - 1, r.line - 1 + window).join('\n'))) near += 1;
      else if (operationOf(r).some((w) => String(lines[r.line - 1] || '').toLowerCase().includes(w))) indirect += 1;
      else if (missing.length < 12) missing.push({ file: r.file, line: r.line, link: `${r.src} ${r.kind} ${r.dst}`, why: 'the name is not on or below the cited line' });
    }
    const bad = rows.length - exact - near - indirect;
    checks.push({
      id: 'sample', title: 'A sample of links, opened again at the cited line',
      status: !rows.length ? 'not_run' : bad ? 'warn' : 'pass',
      numbers: { links_with_a_line: total, sampled: rows.length, name_on_the_line: exact, name_inside_the_element_or_query: near, operation_on_the_line: indirect, not_found: bad },
      detail: [rows.length ? `${exact + near + indirect} of ${rows.length} sampled links hold at the cited place: ${exact} name the target on the exact line, ${near} a few lines below (inside the same XML element or multi-line query), and ${indirect} show the operation on the line while the target comes from the declared type of the variable.` : 'There are no links with a file and line to sample.', bad ? `${bad} did not. They are listed so the reader that made them can be fixed.` : null].filter(Boolean),
      examples: missing,
    });

    // 6 trace
    checks.push({ id: 'trace', title: 'The built order matches a real save', status: 'not_run', numbers: {}, detail: ['Comparing the steps with a debug log of a real save is not automated in this version. The steps follow the order Salesforce publishes; where Salesforce gives no order the map says so.'] });

    const health = {
      org: orgName, checked_at: nowIso(), graph_built_at: g.meta('built_at'),
      summary: { pass: checks.filter((c) => c.status === 'pass').length, warn: checks.filter((c) => c.status === 'warn').length, not_run: checks.filter((c) => c.status === 'not_run').length },
      checks,
    };
    g.setMeta('health', health);
    return health;
  }, { write: true });
}

/** The health report as a Markdown table, for the vault. */
export function healthMarkdown(h) {
  const mark = { pass: 'pass', warn: 'look at this', not_run: 'not run' };
  return `| Check | Result | Numbers |\n|---|---|---|\n${h.checks.map((c) => `| ${c.title} | ${mark[c.status]} | ${Object.entries(c.numbers).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ') || '-'} |`).join('\n')}\n\n${h.checks.map((c) => `**${c.title}.** ${c.detail.join(' ')}`).join('\n\n')}\n`;
}
