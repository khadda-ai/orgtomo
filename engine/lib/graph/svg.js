// Pictures of the org graph as plain SVG text. No script, no dependency.
// The engine draws them from graph answers, so a picture can only show what
// the graph holds. Colours come from CSS variables with a fallback, so the same
// picture works in the control panel (light or dark) and in a file on disk.
//
// Every node group carries data-ref="Type:Name" so a page can make it clickable.
import { parseRef } from '../metadata.js';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const short = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const KIND_COLOR = {
  writes: ['--g-writes', '#b4541a'], dml: ['--g-writes', '#b4541a'], reads: ['--g-reads', '#2f5fc4'], queries: ['--g-reads', '#2f5fc4'],
  calls: ['--g-calls', '#6a4bc9'], enqueues: ['--g-calls', '#6a4bc9'], extends: ['--g-calls', '#6a4bc9'], implements: ['--g-calls', '#6a4bc9'],
  runs_on: ['--g-runs', '#1c7a4c'], tests: ['--g-tests', '#5b6487'], grants: ['--g-grants', '#8a6d00'], shows: ['--g-shows', '#2b8286'], uses: ['--g-shows', '#2b8286'],
};
const colorOf = (kind) => { const [v, f] = KIND_COLOR[kind] || ['--g-other', '#5b6487']; return `var(${v},${f})`; };
const KIND_WORD = { runs_on: 'runs on', part_of: 'part of', instance_of: 'instance of', dml: 'saves' };
const word = (kind) => KIND_WORD[kind] || kind;
const INK = 'var(--g-ink,#1a2140)';
const MUTED = 'var(--g-muted,#5b6487)';
const CARD = 'var(--g-card,#ffffff)';
const LINE = 'var(--g-line,#b4bcd6)';
const SOFT = 'var(--g-soft,#eceff7)';
const FONT = 'font-family:ui-monospace,Menlo,Consolas,monospace';
const SANS = 'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif';

const open = (w, h, label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(label)}" style="max-width:100%;height:auto;${SANS}">`;
const nodeBox = (x, y, w, h, n, { center = false } = {}) => `<g class="g-node${center ? ' g-center' : ''}${n.in_source === false ? ' g-missing' : ''}" data-ref="${esc(n.ref)}" tabindex="0"><title>${esc(n.ref)}${n.in_source === false ? ' (not retrieved)' : ''}</title>`
  + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="7" style="fill:${center ? SOFT : CARD};stroke:${center ? INK : LINE};stroke-width:${center ? 1.6 : 1}${n.in_source === false ? ';stroke-dasharray:4 3' : ''}"/>`
  + `<text x="${x + 10}" y="${y + 14}" style="fill:${MUTED};font-size:10px">${esc(n.type)}</text>`
  + `<text x="${x + 10}" y="${y + 28}" style="fill:${INK};font-size:11.5px;${FONT}">${esc(short(n.name, Math.floor((w - 20) / 6.9)))}</text></g>`;

/**
 * The component in the middle, what points at it on the left, what it points at on the right.
 * @param {object} nb  the answer of neighborhood() in query.js
 */
export function neighborhoodSvg(nb, { width = 980, perSide = 12 } = {}) {
  if (!nb?.center) return '';
  const byRef = new Map(nb.nodes.map((n) => [n.ref, n]));
  const side = (edges, pick) => {
    const m = new Map();
    for (const e of edges) { const k = pick(e); if (!m.has(k)) m.set(k, []); m.get(k).push(e); }
    return [...m.entries()].map(([ref, list]) => ({ node: byRef.get(ref) || { ref, ...parseRef(ref) }, edges: list }));
  };
  const incoming = side(nb.edges.filter((e) => e.dst === nb.center.ref), (e) => e.src);
  const outgoing = side(nb.edges.filter((e) => e.src === nb.center.ref), (e) => e.dst);
  const left = incoming.slice(0, perSide);
  const right = outgoing.slice(0, perSide);
  const rows = Math.max(left.length, right.length, 1);
  const boxW = Math.min(300, Math.floor(width * 0.31));
  const boxH = 36;
  const gap = 12;
  const top = 34;
  const h = top + rows * (boxH + gap) + 46;
  const cw = Math.min(250, Math.floor(width * 0.26));
  const cx = Math.floor((width - cw) / 2);
  const cy = top + Math.floor((rows * (boxH + gap) - gap - boxH) / 2);
  const yOf = (i, n) => top + i * (boxH + gap) + Math.floor(((rows - n) * (boxH + gap)) / 2);
  let out = open(width, h, `${nb.center.ref}: ${nb.total?.in ?? incoming.length} link(s) in, ${nb.total?.out ?? outgoing.length} link(s) out`);
  out += `<text x="10" y="18" style="fill:${MUTED};font-size:11px">points at it (${nb.total?.in ?? incoming.length})</text><text x="${width - 10}" y="18" text-anchor="end" style="fill:${MUTED};font-size:11px">it points at (${nb.total?.out ?? outgoing.length})</text>`;
  const kinds = new Set();
  const edgeLine = (x1, y1, x2, y2, list, labelX, anchor) => {
    const e = list[0];
    kinds.add(e.kind);
    const mid = (x1 + x2) / 2;
    const dashed = list.every((x) => x.confidence === 'inferred');
    const label = `${word(e.kind)}${list.length > 1 ? ` +${list.length - 1}` : ''}`;
    return `<path d="M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}" style="fill:none;stroke:${colorOf(e.kind)};stroke-width:1.4${dashed ? ';stroke-dasharray:5 4' : ''}"><title>${esc(list.map((x) => `${word(x.kind)} (${x.confidence})`).join(', '))}</title></path>`
      + `<text x="${labelX}" y="${y1 - 4}" text-anchor="${anchor}" style="fill:${colorOf(e.kind)};font-size:10px;${FONT}">${esc(label)}</text>`;
  };
  left.forEach((s, i) => { const y = yOf(i, left.length); out += edgeLine(10 + boxW, y + boxH / 2, cx, cy + boxH / 2, s.edges, 10 + boxW + 6, 'start') + nodeBox(10, y, boxW, boxH, s.node); });
  right.forEach((s, i) => { const y = yOf(i, right.length); const x = width - 10 - boxW; out += edgeLine(x, y + boxH / 2, cx + cw, cy + boxH / 2, s.edges, x - 6, 'end') + nodeBox(x, y, boxW, boxH, s.node); });
  out += nodeBox(cx, cy, cw, boxH, nb.center, { center: true });
  const more = (incoming.length - left.length) + (outgoing.length - right.length) + (nb.truncated || 0);
  const legend = [...kinds].slice(0, 7).map((k) => `<tspan style="fill:${colorOf(k)}">■ ${esc(word(k))}</tspan>`).join('<tspan>   </tspan>');
  out += `<text x="10" y="${h - 22}" style="font-size:10.5px">${legend}</text>`;
  out += `<text x="10" y="${h - 7}" style="fill:${MUTED};font-size:10.5px">Dashed line = inferred link. Dashed box = named by others, its own file was not retrieved.${more > 0 ? ` ${more} more link(s) are not drawn.` : ''}</text>`;
  return `${out}</svg>`;
}

/**
 * The save of one record as rows: one row per step, the org's components as chips.
 * @param {object} r  the answer of runsOn() in query.js
 */
export function lanesSvg(r, { width = 980, perStep = 14 } = {}) {
  // what is switched off, and what has no stated status, are rows of their own under the steps: never chips inside a step
  const apart = [
    ...((r?.does_not_run || []).length ? [{ step: '', title: 'Configured here, does not run', ordered: true, order_matters: false, off: true, items: r.does_not_run.map((i) => ({ ...i, status: i.status || 'not active' })) }] : []),
    ...((r?.not_known || []).length ? [{ step: '', title: 'Status not known', ordered: true, order_matters: false, off: true, items: r.not_known.map((i) => ({ ...i, status: 'status not known' })) }] : []),
  ];
  if (!r?.steps?.length && !apart.length) return '';
  r = { ...r, steps: [...(r.steps || []), ...apart] };
  const labelW = 236;
  const chipH = 24;
  const rowsOf = (items) => {
    const lines = [[]];
    let x = 0;
    for (const it of items) {
      const text = `${short(it.name, 30)}${it.order ? ` · ${it.order}` : ''}`;
      const w = Math.min(260, 20 + text.length * 6.7);
      if (x + w > width - labelW - 24 && lines.at(-1).length) { lines.push([]); x = 0; }
      lines.at(-1).push({ it, text, w, x });
      x += w + 8;
    }
    return lines;
  };
  const layout = r.steps.map((s) => { const shown = s.items.length > perStep ? [...s.items.slice(0, perStep), { ref: '', type: 'more', name: `+ ${s.items.length - perStep} more` }] : s.items; const lines = rowsOf(shown); const hops = [...new Set(s.items.flatMap((i) => (i.hops || []).map((h) => `${h.object} (${h.op.split(' ')[0]})`)))]; return { s, lines, hops, h: 14 + lines.length * (chipH + 6) + (hops.length ? 16 : 0) }; });
  const h = 30 + layout.reduce((a, l) => a + l.h + 6, 0) + 18;
  let out = open(width, h, `What runs when a ${r.object} record is saved (${r.event})`);
  out += `<text x="10" y="18" style="fill:${MUTED};font-size:11px">${esc(r.object)} · ${esc(r.event)} · steps as published by Salesforce</text>`;
  let y = 30;
  for (const { s, lines, hops, h: rowH } of layout) {
    out += `<rect x="6" y="${y}" width="${width - 12}" height="${rowH}" rx="7" style="fill:${SOFT};stroke:none"/>`;
    out += `<text x="16" y="${y + 20}" style="fill:${MUTED};font-size:10.5px;${FONT}">${esc(s.step)}</text><text x="44" y="${y + 20}" style="fill:${INK};font-size:12px;font-weight:600">${esc(s.title)}</text>`;
    if (!s.ordered && s.order_matters !== false && s.items.filter((i) => !i.status || /^active$/i.test(i.status)).length > 1) out += `<text x="44" y="${y + 34}" style="fill:${colorOf('writes')};font-size:10px">order not guaranteed</text>`;
    lines.forEach((line, li) => line.forEach((c) => {
      const cx = labelW + c.x;
      const cyy = y + 8 + li * (chipH + 6);
      const off = c.it.status && !/^active$/i.test(c.it.status);
      out += `<g class="g-node" data-ref="${esc(c.it.ref)}" tabindex="0"><title>${esc(`${c.it.ref}${c.it.status ? ` · ${c.it.status}` : ''}${c.it.entry ? ` · entry: ${c.it.entry}` : ''}${c.it.writes?.length ? ` · writes ${c.it.writes.join(', ')}` : ''}`)}</title>`
        + `<rect x="${cx}" y="${cyy}" width="${c.w}" height="${chipH}" rx="12" style="fill:${CARD};stroke:${off ? LINE : colorOf(c.it.type === 'ApexTrigger' ? 'calls' : c.it.type === 'Flow' ? 'runs_on' : 'tests')};stroke-width:1.1${off ? ';stroke-dasharray:4 3' : ''}"/>`
        + `<text x="${cx + 10}" y="${cyy + 16}" style="fill:${off ? MUTED : INK};font-size:11px;${FONT}">${esc(c.text)}</text></g>`;
    }));
    if (hops.length) out += `<text x="${labelW}" y="${y + rowH - 6}" style="fill:${colorOf('writes')};font-size:10.5px">then also saves: ${esc(short(hops.join(', '), 110))}</text>`;
    y += rowH + 6;
  }
  out += `<text x="10" y="${h - 6}" style="fill:${MUTED};font-size:10.5px">Dashed chip = does not run, or its status is not known. Hover a chip for its entry condition and the fields it writes.</text>`;
  return `${out}</svg>`;
}

/**
 * What a change touches: the component on the left, then one column per level, grouped by type.
 * @param {object} im  the answer of impact() in query.js
 */
export function impactSvg(im, { width = 980, perGroup = 4 } = {}) {
  if (!im?.ref) return '';
  const levels = (im.levels || []).slice(0, 3);
  const center = { ref: im.ref, ...parseRef(im.ref) };
  if (!levels.length) {
    return `${open(width, 92, `Nothing in the org graph points at ${im.ref}`)}${nodeBox(10, 12, Math.min(300, width - 20), 36, center, { center: true })}<text x="10" y="68" style="fill:${MUTED};font-size:12px">Nothing in the map points at this.</text><text x="10" y="84" style="fill:${MUTED};font-size:12px">That is not proof that nothing uses it.</text></svg>`;
  }
  const colW = Math.min(300, Math.floor((width - 250) / levels.length) - 16);
  const groupsOf = (level) => {
    const m = new Map();
    for (const x of level) { const t = parseRef(x.ref).type; if (!m.has(t)) m.set(t, []); m.get(t).push(x); }
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
  };
  const cols = levels.map(groupsOf);
  const groupH = (list) => 26 + Math.min(list.length, perGroup) * 15 + (list.length > perGroup ? 15 : 0);
  const colH = cols.map((gs) => gs.reduce((a, [, l]) => a + groupH(l) + 10, 0));
  const h = Math.max(...colH, 60) + 60;
  let out = open(width, h, `${im.total} component(s) touched by a change to ${im.ref}`);
  const cy = Math.floor((h - 36) / 2) - 8;
  out += nodeBox(10, cy, 220, 36, center, { center: true });
  cols.forEach((gs, ci) => {
    const x = 250 + ci * (colW + 16);
    out += `<text x="${x}" y="18" style="fill:${MUTED};font-size:11px">${ci === 0 ? 'points at it directly' : `level ${ci + 1}: calls or uses the previous column`} (${levels[ci].length})</text>`;
    let y = 28 + Math.floor((h - 60 - colH[ci]) / 2);
    for (const [type, list] of gs) {
      const gh = groupH(list);
      const kind = list[0].via.kind;
      out += `<rect x="${x}" y="${y}" width="${colW}" height="${gh}" rx="7" style="fill:${CARD};stroke:${colorOf(kind)};stroke-width:1.1"/>`;
      out += `<text x="${x + 10}" y="${y + 17}" style="fill:${INK};font-size:11.5px;font-weight:600">${esc(type)} × ${list.length}</text>`;
      list.slice(0, perGroup).forEach((it, i) => {
        const n = parseRef(it.ref).name;
        out += `<g class="g-node" data-ref="${esc(it.ref)}" tabindex="0"><title>${esc(it.ref)} · ${esc(word(it.via.kind))} · ${esc(it.confidence)}</title><text x="${x + 10}" y="${y + 33 + i * 15}" style="fill:${it.confidence === 'inferred' ? MUTED : INK};font-size:10.5px;${FONT}">${esc(short(n, Math.floor((colW - 80) / 6.4)))}</text><text x="${x + colW - 8}" y="${y + 33 + i * 15}" text-anchor="end" style="fill:${colorOf(it.via.kind)};font-size:9.5px;${FONT}">${esc(word(it.via.kind))}</text></g>`;
      });
      if (list.length > perGroup) out += `<text x="${x + 10}" y="${y + 33 + perGroup * 15}" style="fill:${MUTED};font-size:10.5px">+ ${list.length - perGroup} more</text>`;
      if (ci === 0) out += `<path d="M230 ${cy + 18}C${240} ${cy + 18} ${240} ${y + gh / 2} ${x} ${y + gh / 2}" style="fill:none;stroke:${colorOf(kind)};stroke-width:1.2"/>`;
      y += gh + 10;
    }
  });
  out += `<text x="10" y="${h - 22}" style="fill:${MUTED};font-size:10.5px">${im.total} component(s) in ${levels.length} level(s)${im.inferred ? `, ${im.inferred} through inferred links (grey)` : ''}${im.tests?.length ? `. ${im.tests.length} test class(es) cover it` : ''}.</text>`;
  out += `<text x="10" y="${h - 7}" style="fill:${MUTED};font-size:10.5px">The map cannot see integrations, reports or run-time names. No link here is not proof of no use.</text>`;
  return `${out}</svg>`;
}
