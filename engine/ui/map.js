// Org map: explore the org graph. Search a component, see what it points at
// and what points at it, read the proof of each link, see what runs when a
// record is saved, and see where the map is blind.
import { app, h, api, put, pill, table, head, card, tile, empty, loading, failure, command, picture, when } from './dom.js';

const CONF = { confirmed: 'good', proven: 'acc', inferred: 'warn' };
const CONF_WORD = { confirmed: 'Two sources agree: your source files and the dependency data of the org.', proven: 'One reader found it at an exact file and line.', inferred: 'A weaker signal, such as a name match. Check it before you rely on it.' };
const HEALTH = { pass: ['pass', 'good'], warn: ['look at this', 'warn'], not_run: ['not run', 'plain'] };
const word = (kind) => String(kind || '').replace(/_/g, ' ');
const q = (params) => Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const here = (org, ref) => `#/map/${encodeURIComponent(org)}${ref ? `/${encodeURIComponent(ref)}` : ''}`;
const EVENTS = [['insert', 'is created'], ['update', 'is changed'], ['delete', 'is deleted']];

export async function map(orgArg, refArg) {
  const S = app.S;
  const orgs = S.graph?.orgs || [];
  const org = orgs.some((o) => o.org === orgArg) ? orgArg : (orgs.find((o) => o.org === S.graph?.org && o.built) || orgs.find((o) => o.built) || orgs.find((o) => o.org === S.graph?.org) || orgs[0] || {}).org;
  const orgPick = h('select', { 'aria-label': 'Org', onchange: (e) => { location.hash = here(e.target.value); } }, orgs.map((o) => h('option', { value: o.org, selected: o.org === org }, o.built ? o.org : `${o.org} (no map yet)`)));
  const top = head('Org map', 'What every component points at, and what points at it. Built from the metadata in your source folder.', h('label', { class: 'inline' }, 'Org ', orgPick));
  if (!org) return [top, empty('No org is set up', 'Add your orgs in orgtomo.config/orgs.yaml first.')];

  let sum;
  try { sum = await api(`/api/graph/summary?${q({ org })}`); } catch (e) { return [top, failure(e, () => app.reload())]; }
  if (!sum.built) {
    return [top, card(null, empty(`The map of "${org}" is not built yet`,
      'The map is made from the metadata files in your source folder. No record is read. Run this in a terminal, in your workspace folder:',
      command(sum.build || `orgtomo brain build ${org}`),
      h('p', { class: 'muted' }, 'It takes from a few seconds to a few minutes. Then load this page again.'),
      h('div', { class: 'row center' }, h('button', { class: 'primary', onclick: () => app.reload() }, 'I ran it: look again'))))];
  }

  const out = h('div', { class: 'stack' });
  const show = (...kids) => put(out, ...kids);
  const go = (ref) => { location.hash = here(org, ref); };
  const refLink = (ref) => h('a', { href: here(org, ref) }, ref);

  // ---- search
  const box = h('input', { type: 'search', placeholder: 'A name, a label or an object. For example: Case, Escalation_Reason__c, notify owner', 'aria-label': 'Search the org map' });
  const hits = h('div', {});
  const search = async () => {
    const text = box.value.trim();
    if (!text) { put(hits); return; }
    put(hits, loading('Searching…'));
    try {
      const list = await api(`/api/graph/find?${q({ org, q: text, limit: 40 })}`);
      put(hits, list.length ? table(['Component', 'Kind', 'Object', 'Label'], list.map((x) => [refLink(x.ref), pill(x.type, 'plain'), x.object || '', x.label || ''])) : h('p', { class: 'muted' }, `Nothing in the map of ${org} matches "${text}". Try one word of the API name, or check the coverage table below: the kind of component may not be in the map.`));
    } catch (e) { put(hits, failure(e)); }
  };
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });

  // ---- one component
  async function component(ref) {
    show(loading(`Opening ${ref}…`));
    let c;
    let nb;
    try {
      [c, nb] = await Promise.all([api(`/api/graph/card?${q({ org, ref })}`), api(`/api/graph/neighborhood?${q({ org, ref, limit: 36 })}`)]);
    } catch (e) {
      show(card(null, e.code === 'NOT_IN_GRAPH' || e.code === 'AMBIGUOUS' ? empty(`"${ref}" is not one component in this map`, e.message) : failure(e, () => component(ref)), h('p', {}, h('a', { href: here(org) }, 'Back to the overview of the map'))));
      return;
    }
    const counts = (obj, dir) => (Object.keys(obj || {}).length ? h('div', { class: 'chips' }, Object.entries(obj).map(([kind, n]) => h('button', { class: 'chip-btn', title: `Show these ${n} links`, onclick: () => linksOf({ dir, kind }) }, `${word(kind)} `, h('b', {}, n)))) : h('p', { class: 'muted' }, 'None in the map.'));
    const linkBox = h('div', {});
    const impactBox = h('div', {});
    const runsBox = h('div', {});
    const objectName = c.type === 'CustomObject' ? c.name : c.object;

    async function linksOf({ dir = 'both', kind = '', offset = 0 } = {}) {
      put(linkBox, loading('Reading the links…'));
      try {
        const l = await api(`/api/graph/links?${q({ org, ref: c.ref, dir, kind, limit: 40, offset })}`);
        const rows = l.items.map((e) => {
          const outward = e.src === c.ref;
          const other = outward ? e.dst : e.src;
          return [h('span', { class: 'nowrap' }, outward ? 'points at' : 'pointed at by'), h('span', { class: 'nowrap' }, word(e.kind)), refLink(other), h('span', { title: CONF_WORD[e.confidence] || '' }, pill(e.confidence, CONF[e.confidence] || 'plain')),
            (e.proofs || []).length ? h('ul', { class: 'plain' }, e.proofs.map((p) => h('li', {}, p.file ? h('code', {}, `${p.file}${p.line ? `:${p.line}` : ''}`) : null, p.detail ? ` ${p.detail}` : '', p.witness ? h('span', { class: 'muted small' }, ` (${p.witness})`) : null))) : h('span', { class: 'muted' }, 'no place recorded')];
        });
        const more = l.total > offset + l.items.length;
        put(linkBox, 
          h('p', { class: 'muted' }, `${l.total} link(s)${kind ? ` of kind "${word(kind)}"` : ''}${dir === 'out' ? ' going out' : dir === 'in' ? ' coming in' : ''}. Showing ${l.items.length ? `${offset + 1} to ${offset + l.items.length}` : 'none'}.`, kind || dir !== 'both' ? h('button', { class: 'quiet small', onclick: () => linksOf({}) }, 'Show all links') : null),
          table(['Direction', 'Link', 'Other component', 'How sure', 'Where it was seen'], rows, 'No links.'),
          h('div', { class: 'row' }, offset > 0 ? h('button', { class: 'small', onclick: () => linksOf({ dir, kind, offset: Math.max(0, offset - 40) }) }, 'Earlier') : null, more ? h('button', { class: 'small', onclick: () => linksOf({ dir, kind, offset: offset + 40 }) }, 'More') : null));
      } catch (e) { put(linkBox, failure(e, () => linksOf({ dir, kind, offset }))); }
    }
    async function impactOf() {
      put(impactBox, loading('Following the links…'));
      try {
        const im = await api(`/api/graph/impact?${q({ org, ref: c.ref, depth: 2 })}`);
        const levels = im.levels || [];
        put(impactBox, 
          h('p', {}, 'A change here can reach ', h('strong', {}, `${im.total} component(s)`), levels.length ? ` in ${levels.length} step(s).` : '.', Object.keys(im.by_type || {}).length ? ` By kind: ${Object.entries(im.by_type).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${n} ${t}`).join(', ')}.` : '', (im.tests || []).length ? ` ${im.tests.length} test class(es) cover it.` : ''),
          picture(im.svg, { onRef: go }),
          levels.map((lv, i) => h('details', { open: i === 0 ? true : null }, h('summary', {}, `Step ${i + 1}: ${lv.length} component(s)`), table(['Component', 'Link', 'How sure'], lv.slice(0, 200).map((x) => [refLink(x.ref), word(x.via?.kind), pill(x.confidence, CONF[x.confidence] || 'plain')])), lv.length > 200 ? h('p', { class: 'muted' }, `And ${lv.length - 200} more.`) : null)),
          (im.unknowns || []).length ? h('div', { class: 'banner warn' }, h('strong', {}, 'What the map cannot follow here'), h('ul', {}, im.unknowns.map((u) => h('li', {}, typeof u === 'string' ? u : `${u.kind || ''}${u.detail ? `: ${u.detail}` : ''}`)))) : null);
      } catch (e) { put(impactBox, failure(e, impactOf)); }
    }
    async function runsOf(event) {
      put(runsBox, loading('Reading what runs…'));
      try {
        const r = await api(`/api/graph/runs-on?${q({ org, object: objectName, event })}`);
        const steps = (r.steps || []).filter((s) => (s.items || []).length);
        put(runsBox, 
          picture(r.svg, { onRef: go }),
          steps.length ? steps.map((s) => h('div', { class: 'lane' },
            h('h4', {}, `${s.step}. ${s.title} `, pill(s.ordered ? 'order is known' : 'order is not fixed', s.ordered ? 'good' : 'warn')),
            s.note ? h('p', { class: 'muted small' }, s.note) : null,
            table(['Component', 'Kind', 'State', 'Reads', 'Writes', 'Then touches'], s.items.map((it) => [refLink(it.ref), it.type, [it.status, it.order != null ? `order ${it.order}` : '', it.entry ? `starts when: ${it.entry}` : '', it.started_by ? `started by ${it.started_by}` : ''].filter(Boolean).join(', '), `${(it.reads || []).join(', ')}${it.reads_total > (it.reads || []).length ? ` and ${it.reads_total - it.reads.length} more` : ''}`, `${(it.writes || []).join(', ')}${it.writes_total > (it.writes || []).length ? ` and ${it.writes_total - it.writes.length} more` : ''}`, (it.hops || []).map((x) => `${x.op || ''} ${x.object || ''}${x.via ? ` (via ${x.via})` : ''}`.trim()).join('; ')]))))
            : h('p', { class: 'muted' }, `The map holds nothing that runs when a ${objectName} record ${EVENTS.find((x) => x[0] === event)[1]}.`),
          (r.not_covered || []).length ? h('div', { class: 'banner warn' }, h('strong', {}, 'Not in this picture'), h('ul', {}, r.not_covered.map((x) => h('li', {}, typeof x === 'string' ? x : JSON.stringify(x))))) : null);
      } catch (e) { put(runsBox, failure(e, () => runsOf(event))); }
    }

    show(
      card(null,
        h('div', { class: 'row spread' }, h('h2', { class: 'ref' }, c.ref), h('div', { class: 'row' }, pill(c.type, 'acc'), pill(c.in_source ? 'file in your source' : 'file not retrieved', c.in_source ? 'good' : 'warn'), (c.flags || []).map((f) => pill(word(f), 'plain')))),
        c.label ? h('p', {}, c.label) : null,
        c.note ? h('p', { class: 'muted' }, c.note) : null,
        h('p', { class: 'muted small' }, objectName && c.type !== 'CustomObject' ? ['On object ', refLink(`CustomObject:${objectName}`), '. '] : null, c.path ? ['File: ', h('code', {}, c.path)] : null),
        h('div', { class: 'grid g2' },
          h('div', {}, h('h3', {}, 'It points at'), counts(c.out, 'out')),
          h('div', {}, h('h3', {}, 'What points at it'), counts(c.in, 'in'))),
        (c.unknowns || []).length ? h('div', { class: 'banner warn' }, h('strong', {}, `${c.unknowns.length} place(s) the map could not read here`), h('ul', {}, c.unknowns.map((u) => h('li', {}, h('strong', {}, `${word(u.kind)}: `), u.detail || '', u.file ? h('span', { class: 'muted small' }, ` ${u.file}${u.line ? `:${u.line}` : ''}`) : null)))) : null),
      card('Picture', h('p', { class: 'muted' }, 'The component in the middle, with its nearest links. Choose a box to move the map there.'),
        picture(nb.svg, { onRef: go }) || h('p', { class: 'muted' }, 'There is no picture for this component. The list below holds the same links.'),
        nb.truncated > 0 ? h('p', { class: 'muted small' }, `${nb.truncated} more link(s) are not in the picture. The list of links below has all of them.`) : null,
        (nb.nodes || []).length ? h('details', {}, h('summary', {}, `The same ${nb.nodes.length} neighbour(s) as a list`), h('ul', { class: 'cols' }, nb.nodes.map((n) => h('li', {}, refLink(n.ref), n.in_source === false ? h('span', { class: 'muted small' }, ' (not retrieved)') : null)))) : null),
      card('Links, with proof', h('p', { class: 'muted' }, 'Each link says how sure the map is and where in your source it was seen.'), linkBox),
      card('What a change here can touch', h('div', { class: 'row' }, h('button', { onclick: impactOf }, 'Work it out')), impactBox),
      objectName ? card(`What runs when a ${objectName} record is saved`, (() => {
        const ev = h('select', { 'aria-label': 'When the record', onchange: (e) => runsOf(e.target.value) }, EVENTS.map(([v, text]) => h('option', { value: v, selected: v === 'update' }, text)));
        return h('div', { class: 'row' }, h('label', { class: 'inline' }, `When a ${objectName} record `, ev), h('button', { onclick: () => runsOf(ev.value) }, 'Show'));
      })(), runsBox) : null);
    linksOf({});
  }

  // ---- overview of the map: size, how sure, where to start
  const conf = sum.by_confidence || {};
  // links_supported comes as yes / partial / no (older maps: true / false).
  const cover = [...(sum.coverage || [])].map((r) => {
    const sup = r.links_supported === true ? 'yes' : !r.links_supported ? 'no' : String(r.links_supported);
    const outside = String(r.type).startsWith('(');
    const state = !outside && !Number(r.in_source) ? ['not in your source', 'bad', 0] : sup === 'yes' ? (Number(r.parsed) < Number(r.in_source) ? ['some files not read', 'warn', 1] : ['read', 'good', 2]) : sup === 'partial' ? ['read, with limits', 'warn', 1] : ['links not read', 'bad', 0];
    return { ...r, outside, state };
  }).sort((a, b) => a.state[2] - b.state[2] || String(a.type).localeCompare(String(b.type)));
  const blindCount = cover.filter((r) => r.state[2] === 0).length;
  const asked = cover.some((r) => r.in_org != null);
  const coverage = card('Where the map is blind',
    h('p', { class: 'muted' }, `${blindCount ? `For ${blindCount} kind(s) of component the map sees nothing or reads no links.` : 'Every kind of component in your source is read for links.'} A component with no link in the map is not proven unused: integrations, reports and names made at run time leave no trace in metadata.`),
    table(['Kind', 'State', 'Files in your source', 'Read', 'With links', asked ? 'In the org' : null, 'Note'].filter(Boolean), cover.map((r) => [h('strong', {}, r.type), pill(r.state[0], r.state[1]), r.outside ? '' : r.in_source ?? '', r.outside ? '' : r.parsed ?? '', r.outside ? '' : r.with_links ?? '', asked ? (r.in_org ?? h('span', { class: 'muted' }, 'not asked')) : null, r.note || ''].filter((x) => x !== null)), 'The map holds no coverage table.'),
    sum.unknowns ? h('p', { class: 'muted small' }, `${sum.unknowns} place(s) in your source use names that are only known at run time. Each component page lists its own.`) : null);
  const overviewOf = () => show(
    h('div', { class: 'tiles' }, tile(sum.nodes ?? 0, 'components'), tile(sum.edges ?? 0, 'links between them'), tile(conf.confirmed ?? 0, 'links confirmed: two sources agree'), tile(conf.proven ?? 0, 'links proven: seen at a file and line'), tile(conf.inferred ?? 0, 'links inferred: a weaker signal')),
    (sum.busiest_objects || []).length ? card('Good places to start', h('p', { class: 'muted' }, 'The objects with the most automation on them.'), h('div', { class: 'chips' }, sum.busiest_objects.slice(0, 12).map((o) => { const name = typeof o === 'string' ? o : o.object || o.name; return name ? h('a', { class: 'chip-btn', href: here(org, `CustomObject:${name}`) }, name, typeof o === 'object' && (o.total ?? o.count ?? o.n) != null ? h('b', {}, ` ${o.total ?? o.count ?? o.n}`) : null) : null; }))) : null,
    card('The map checked itself', Array.isArray(sum.health?.checks)
      ? [h('p', { class: 'muted' }, `Checked ${when(sum.health.checked_at)}.`), table(['Check', 'Result', 'Numbers', 'What it found'], sum.health.checks.map((c) => [h('strong', {}, c.title || c.id), pill(...(HEALTH[c.status] || [String(c.status), 'plain'])), Object.entries(c.numbers || {}).map(([k, v]) => `${word(k)} ${v}`).join(', '), (c.detail || []).join(' ')]))]
      : [h('p', { class: 'muted' }, 'The map has not checked itself yet. This command samples the links and compares them with your source:'), command(`orgtomo brain health ${org}`)]),
    coverage);

  if (refArg) await component(refArg); else overviewOf();
  return [top,
    card('Find a component', h('div', { class: 'row' }, h('div', { class: 'grow' }, box), h('button', { class: 'primary', onclick: search }, 'Search')), hits,
      h('p', { class: 'muted small' }, `Map of ${org}: built ${when(sum.built_at) || 'at an unknown time'}. Build it again after you retrieve new metadata: `, h('code', {}, `orgtomo brain build ${org}`), refArg ? [' · ', h('a', { href: here(org) }, 'Overview of the map')] : null)),
    out];
}
