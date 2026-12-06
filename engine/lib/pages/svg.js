// Pictures for the stage pages, as plain SVG text. Small pure functions:
// data in, one <svg> string out ('' when there is nothing to draw). No script
// and no dependency. Colours are CSS classes that read the variables of the
// page, so light and dark both work. Text is wrapped by an estimate of its
// width and is never cut off: a long text makes a taller picture.

export const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Classes used by every picture. The page (or the control panel) includes this once. */
export const SVG_CSS = `svg.og{display:block;max-width:none;font-family:inherit}
.og text{fill:var(--ink)}.og .tb{font-weight:600;fill:var(--head)}.og .tm{fill:var(--muted)}.og .tc{fill:var(--muted);font-weight:600;letter-spacing:.06em}
.og .t-good{fill:var(--good);font-weight:600}.og .t-bad{fill:var(--bad);font-weight:600}.og .t-warn{fill:var(--warn);font-weight:600}.og .t-acc{fill:var(--accent);font-weight:600}
.og .bx{fill:var(--card);stroke:var(--line)}.og .bs{fill:var(--bg);stroke:var(--line)}
.og .good{fill:var(--good-bg);stroke:var(--good)}.og .bad{fill:var(--bad-bg);stroke:var(--bad)}.og .warn{fill:var(--warn-bg);stroke:var(--warn)}.og .acc{fill:var(--accent-bg);stroke:var(--accent)}.og .mute{fill:var(--bg);stroke:var(--muted)}
.og .ln{stroke:var(--line);fill:none;stroke-width:2}.og .ln-good{stroke:var(--good)}.og .la{stroke:var(--muted);fill:none;stroke-width:1.5}.og .ah{fill:var(--muted)}
.og .mk{fill:none;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.og .s-good{stroke:var(--good)}.og .s-bad{stroke:var(--bad)}.og .s-warn{stroke:var(--warn)}.og .s-acc{stroke:var(--accent)}.og .s-mute{stroke:var(--muted)}.og .s-on{stroke:var(--card)}
.og .f-good{fill:var(--good)}.og .f-bad{fill:var(--bad)}.og .f-warn{fill:var(--warn)}.og .f-acc{fill:var(--accent)}.og .f-mute{fill:var(--muted)}.og .f-track{fill:var(--line)}`;

const r = (n) => Math.round(n * 10) / 10;
const TONES = ['good', 'bad', 'warn', 'acc', 'mute'];
const tone = (t) => (TONES.includes(t) ? t : '');

// ---------------------------------------------------------------- text

const NARROW = new Set("iIljtfr.,:;|!'()[]{} ".split(''));
const WIDE = new Set('mwMW@%'.split(''));
/** Width of a text in pixels, estimated a little on the wide side. Bold text is wider. */
export function textWidth(text, size = 13, bold = false) {
  let em = 0;
  for (const ch of String(text ?? '')) em += NARROW.has(ch) ? 0.36 : WIDE.has(ch) ? 0.93 : /[A-Z0-9_#&$?=+<>~-]/.test(ch) ? 0.7 : ch.charCodeAt(0) > 0x2e7f ? 1.05 : 0.58;
  return em * size * (bold ? 1.07 : 1);
}

/** Break a text into lines that fit `maxPx`. A word longer than a line is cut into pieces; nothing is dropped. */
export function wrapText(text, maxPx, size = 13, bold = false) {
  const max = Math.max(24, maxPx);
  const fits = (s) => textWidth(s, size, bold) <= max;
  const out = [];
  for (const para of String(text ?? '').split(/\n/)) {
    let line = '';
    const push = () => { if (line) out.push(line); line = ''; };
    for (let word of para.split(/\s+/).filter(Boolean)) {
      while (!fits(word)) {
        push();
        let n = word.length;
        while (n > 1 && !fits(word.slice(0, n))) n -= 1;
        out.push(word.slice(0, n));
        word = word.slice(n);
      }
      if (!word) continue;
      if (line && !fits(`${line} ${word}`)) push();
      line = line ? `${line} ${word}` : word;
    }
    push();
  }
  return out.length ? out : [''];
}

const LH = 1.42;
const blockH = (lines, size = 13) => lines.length * size * LH;
/** Lines of text. `top` is the top edge of the first line. */
const text = (lines, x, top, { size = 13, cls = '', anchor = '' } = {}) => `<text x="${r(x)}" y="${r(top + size)}" font-size="${size}"${cls ? ` class="${cls}"` : ''}${anchor ? ` text-anchor="${anchor}"` : ''}>${lines.map((l, i) => `<tspan x="${r(x)}"${i ? ` dy="${r(size * LH)}"` : ''}>${esc(l)}</tspan>`).join('')}</text>`;
const open = (w, h, label) => `<svg xmlns="http://www.w3.org/2000/svg" class="og" role="img" aria-label="${esc(label)}" width="${Math.ceil(w)}" height="${Math.ceil(h)}" viewBox="0 0 ${Math.ceil(w)} ${Math.ceil(h)}"><title>${esc(label)}</title>`;
const rect = (x, y, w, h, cls, rx = 8) => `<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" rx="${rx}" class="${cls}"/>`;

// Small marks, drawn around the point (0,0).
const MARK = {
  check: (cls) => `<path class="mk ${cls}" d="M-5 0.5 L-1.5 4 L5 -4"/>`,
  cross: (cls) => `<path class="mk ${cls}" d="M-4 -4 L4 4 M4 -4 L-4 4"/>`,
  dash: (cls) => `<path class="mk ${cls}" d="M-4 0 H4"/>`,
  bang: (cls) => `<path class="mk ${cls}" d="M0 -5 V1 M0 5 V5.2"/>`,
  pause: (cls) => `<path class="mk ${cls}" d="M-2.5 -4 V4 M2.5 -4 V4"/>`,
  loop: (cls) => `<path class="mk ${cls}" d="M4.5 -2.5 A5 5 0 1 0 5 1.5 M4.8 -6 V-2.2 H1"/>`,
};
const at = (x, y, inner) => `<g transform="translate(${r(x)} ${r(y)})">${inner}</g>`;
/** A small arrow head whose tip is at (x,y), pointing right. */
const arrowHead = (x, y) => `<path class="ah" d="M${r(x)} ${r(y)} l-7 -4 v8 z"/>`;

// ---------------------------------------------------------------- timeline

const STATE_WORD = { done: 'done', current: 'now', waiting: 'waiting for you', stopped: 'stopped', hold: 'on hold', looped: 'to redo', todo: 'later' };
const NODE = {
  done: () => `<circle r="12" class="f-good"/>${MARK.check('s-on')}`,
  current: () => `<circle r="12" class="acc" stroke-width="2"/><circle r="4.5" class="f-acc"/>`,
  waiting: () => `<circle r="12" class="warn" stroke-width="2"/>${MARK.bang('s-warn')}`,
  stopped: () => `<circle r="12" class="bad" stroke-width="2"/>${MARK.cross('s-bad')}`,
  hold: () => `<circle r="12" class="mute" stroke-width="1.5"/>${MARK.pause('s-mute')}`,
  looped: () => `<circle r="12" class="warn" stroke-width="1.5" stroke-dasharray="3 3"/>${MARK.loop('s-warn')}`,
  todo: () => `<circle r="12" class="bs" stroke-width="1.5"/>`,
};

/**
 * Stages from left to right, each with a mark that says where it stands.
 * @param {{label: string, state: 'done'|'current'|'waiting'|'stopped'|'hold'|'looped'|'todo', note?: string}[]} items
 */
export function timelineSvg(items, { label = 'Stages' } = {}) {
  if (!items?.length) return '';
  const n = items.length;
  const step = Math.max(100, Math.floor(616 / n));
  const W = step * n + 24;
  const cols = items.map((it) => {
    const state = NODE[it.state] ? it.state : 'todo';
    return { state, name: wrapText(it.label, step - 8, 12, true), note: wrapText(it.note || STATE_WORD[state], step - 10, 11.5, true) };
  });
  const nameH = Math.max(...cols.map((c) => blockH(c.name, 12)));
  const noteH = Math.max(...cols.map((c) => blockH(c.note, 11.5)));
  const H = 44 + nameH + 2 + noteH + 8;
  const cx = (i) => 12 + step * (i + 0.5);
  const parts = [open(W, H, `${label}: ${items.map((it, i) => `${it.label} ${it.note || STATE_WORD[cols[i].state]}`).join(', ')}`)];
  for (let i = 1; i < n; i += 1) parts.push(`<line x1="${r(cx(i - 1) + 14)}" y1="20" x2="${r(cx(i) - 14)}" y2="20" class="ln${cols[i - 1].state === 'done' ? ' ln-good' : ''}"/>`);
  cols.forEach((c, i) => {
    parts.push(at(cx(i), 20, NODE[c.state]()));
    parts.push(text(c.name, cx(i), 40, { size: 12, cls: 'tb', anchor: 'middle' }));
    parts.push(text(c.note, cx(i), 42 + nameH, { size: 11.5, cls: c.state === 'waiting' ? 't-warn' : c.state === 'stopped' ? 't-bad' : 'tm', anchor: 'middle' }));
  });
  return `${parts.join('')}</svg>`;
}

// ---------------------------------------------------------------- steps

/**
 * Numbered steps from top to bottom. Each step shows what was done and, side
 * by side, what was expected and what really happened.
 * @param {{n?: number, action: string, expected?: string, actual?: string, proof?: string[]}[]} steps
 */
export function stepsSvg(steps, { label = 'Steps', labels = ['Expected', 'What happened'] } = {}) {
  if (!steps?.length) return '';
  const W = 640;
  const x0 = 54;
  const cw = W - x0 - 8;
  const colW = (cw - 12) / 2;
  let y = 6;
  const parts = [];
  const tops = [];
  steps.forEach((s, i) => {
    const num = String(s.n ?? i + 1);
    const action = wrapText(s.action || `Step ${num}`, cw, 13.5, true);
    const exp = wrapText(s.expected ?? '', colW - 24, 13);
    const act = wrapText(s.actual ?? '', colW - 24, 13);
    const proof = (s.proof || []).length ? wrapText(`Proof: ${s.proof.join(', ')}`, cw, 11.5) : [];
    const boxH = 30 + Math.max(blockH(exp), blockH(act)) + 10;
    tops.push(y + 13);
    parts.push(at(26, y + 13, `<circle r="13" class="acc" stroke-width="1.5"/>`));
    parts.push(text([num], 26, y + 4.5, { size: 12.5, cls: 't-acc', anchor: 'middle' }));
    parts.push(text(action, x0, y + 2, { size: 13.5, cls: 'tb' }));
    const by = y + 2 + blockH(action, 13.5) + 6;
    parts.push(rect(x0, by, colW, boxH, 'bs'), text([labels[0].toUpperCase()], x0 + 12, by + 9, { size: 10.5, cls: 'tc' }), text(exp, x0 + 12, by + 28));
    parts.push(rect(x0 + colW + 12, by, colW, boxH, 'bx'), text([labels[1].toUpperCase()], x0 + colW + 24, by + 9, { size: 10.5, cls: 'tc' }), text(act, x0 + colW + 24, by + 28));
    if (proof.length) parts.push(text(proof, x0, by + boxH + 5, { size: 11.5, cls: 'tm' }));
    y = by + boxH + (proof.length ? 5 + blockH(proof, 11.5) : 0) + 18;
  });
  const rail = tops.slice(1).map((t, i) => `<line x1="26" y1="${r(tops[i] + 15)}" x2="26" y2="${r(t - 15)}" class="ln"/>`).join('');
  const say = steps.map((s, i) => `${s.n ?? i + 1}. ${s.action || ''} ${labels[0]}: ${s.expected ?? ''} ${labels[1]}: ${s.actual ?? ''}`).join(' ');
  return `${open(W, y - 8, `${label}: ${say}`)}${rail}${parts.join('')}</svg>`;
}

// ---------------------------------------------------------------- before / after

/**
 * One worked example: the situation before and after, side by side.
 * @param {{title?: string, before: string, after: string}} ex
 */
export function beforeAfterSvg(ex, { labels = ['Before', 'After'], stacked = false } = {}) {
  if (!ex || (!ex.before && !ex.after)) return '';
  if (stacked) return beforeAfterStacked(ex, labels);
  const W = 640;
  const gap = 44;
  const bw = (W - gap) / 2;
  const title = ex.title ? wrapText(ex.title, W - 4, 14, true) : [];
  const before = wrapText(ex.before ?? '', bw - 28, 13);
  const after = wrapText(ex.after ?? '', bw - 28, 13);
  const top = title.length ? blockH(title, 14) + 10 : 2;
  const bh = 32 + Math.max(blockH(before), blockH(after)) + 12;
  const mid = top + bh / 2;
  return [
    open(W, top + bh + 2, `Example${ex.title ? `: ${ex.title}` : ''}. ${labels[0]}: ${ex.before ?? ''} ${labels[1]}: ${ex.after ?? ''}`),
    title.length ? text(title, 1, 0, { size: 14, cls: 'tb' }) : '',
    rect(1, top, bw - 1, bh, 'bs', 10), text([labels[0].toUpperCase()], 15, top + 10, { size: 10.5, cls: 'tc' }), text(before, 15, top + 30),
    `<line x1="${r(bw + 8)}" y1="${r(mid)}" x2="${r(bw + gap - 10)}" y2="${r(mid)}" class="la"/>`, arrowHead(bw + gap - 6, mid),
    rect(bw + gap, top, bw - 1, bh, 'acc', 10), text([labels[1].toUpperCase()], bw + gap + 14, top + 10, { size: 10.5, cls: 'tc' }), text(after, bw + gap + 14, top + 30),
    '</svg>',
  ].join('');
}

/** The same example for a narrow screen: the two boxes one under the other. */
function beforeAfterStacked(ex, labels) {
  const W = 316;
  const title = ex.title ? wrapText(ex.title, W - 4, 14, true) : [];
  const before = wrapText(ex.before ?? '', W - 30, 13);
  const after = wrapText(ex.after ?? '', W - 30, 13);
  const top = title.length ? blockH(title, 14) + 10 : 2;
  const h1 = 32 + blockH(before) + 12;
  const h2 = 32 + blockH(after) + 12;
  const y2 = top + h1 + 30;
  return [
    open(W, y2 + h2 + 2, `Example${ex.title ? `: ${ex.title}` : ''}. ${labels[0]}: ${ex.before ?? ''} ${labels[1]}: ${ex.after ?? ''}`),
    title.length ? text(title, 1, 0, { size: 14, cls: 'tb' }) : '',
    rect(1, top, W - 2, h1, 'bs', 10), text([labels[0].toUpperCase()], 15, top + 10, { size: 10.5, cls: 'tc' }), text(before, 15, top + 30),
    `<line x1="${W / 2}" y1="${r(top + h1 + 5)}" x2="${W / 2}" y2="${r(y2 - 10)}" class="la"/><path class="ah" d="M${W / 2} ${r(y2 - 4)} l-4 -7 h8 z"/>`,
    rect(1, y2, W - 2, h2, 'acc', 10), text([labels[1].toUpperCase()], 15, y2 + 10, { size: 10.5, cls: 'tc' }), text(after, 15, y2 + 30),
    '</svg>',
  ].join('');
}

// ---------------------------------------------------------------- bars

/**
 * Simple horizontal bars: a label, a bar and the number in words.
 * @param {{label: string, value: number, total?: number, text?: string, tone?: string}[]} rows
 */
export function barSvg(rows, { label = 'Numbers' } = {}) {
  const list = (rows || []).filter((x) => x && Number.isFinite(Number(x.value)));
  if (!list.length) return '';
  const W = 640;
  const lw = 236;
  const tx = lw + 12;
  const tw = 250;
  let y = 4;
  const parts = [];
  for (const row of list) {
    const value = Number(row.value);
    const total = Number(row.total);
    const frac = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0;
    const name = wrapText(row.label, lw, 13);
    const said = wrapText(row.text ?? (total > 0 ? `${value} of ${total}` : String(value)), W - tx - tw - 14, 13, true);
    const h = Math.max(blockH(name), blockH(said), 20);
    const t = tone(row.tone) || 'acc';
    parts.push(text(name, 1, y), rect(tx, y + 4, tw, 11, 'f-track', 5.5));
    if (frac > 0) parts.push(rect(tx, y + 4, Math.max(6, tw * frac), 11, `f-${t}`, 5.5));
    parts.push(text(said, tx + tw + 12, y, { cls: 'tb' }));
    y += h + 10;
  }
  return `${open(W, y - 4, `${label}: ${list.map((x) => `${x.label} ${x.text ?? (Number(x.total) > 0 ? `${x.value} of ${x.total}` : x.value)}`).join(', ')}`)}${parts.join('')}</svg>`;
}

// ---------------------------------------------------------------- matrix

/**
 * A grid of counts (or marks): one row per kind, one column per result.
 * @param {{rows: string[], cols: string[], cells: (number|boolean)[][], tones?: string[], corner?: string}} m
 * @param {{mode?: 'count'|'mark', totals?: boolean}} opts
 */
export function matrixSvg(m, { label = 'Matrix', mode = 'count', totals = mode === 'count' } = {}) {
  if (!m?.rows?.length || !m?.cols?.length) return '';
  const lw = 190;
  const cw = Math.max(64, Math.min(96, Math.floor(420 / m.cols.length)));
  const cols = totals ? [...m.cols, 'Total'] : m.cols;
  const W = lw + cols.length * cw + 2;
  const heads = cols.map((c) => wrapText(c, cw - 10, 12, true));
  const hh = Math.max(...heads.map((h) => blockH(h, 12))) + 12;
  let y = hh;
  const parts = [m.corner ? text(wrapText(m.corner, lw - 8, 12), 1, 6, { size: 12, cls: 'tm' }) : ''];
  heads.forEach((h, j) => parts.push(text(h, lw + cw * (j + 0.5), 6, { size: 12, cls: j >= m.cols.length ? 'tm' : 'tb', anchor: 'middle' })));
  const sum = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
  const cell = (v, x, top, h, t) => {
    if (mode === 'mark') return `${rect(x + 3, top + 3, cw - 6, h - 6, v ? (t || 'acc') : 'bs', 6)}${v ? at(x + cw / 2, top + h / 2, MARK.check(`s-${t || 'acc'}`)) : ''}`;
    const n = Number(v) || 0;
    return `${rect(x + 3, top + 3, cw - 6, h - 6, n && t ? t : 'bs', 6)}${text([String(n)], x + cw / 2, top + h / 2 - 9.5, { size: 13.5, cls: n ? 'tb' : 'tm', anchor: 'middle' })}`;
  };
  m.rows.forEach((name, i) => {
    const lines = wrapText(name, lw - 10, 13);
    const h = Math.max(34, blockH(lines) + 14);
    parts.push(text(lines, 1, y + (h - blockH(lines)) / 2 - 1));
    m.cols.forEach((_, j) => parts.push(cell(m.cells[i]?.[j], lw + cw * j, y, h, tone(m.tones?.[j]))));
    if (totals) parts.push(cell(sum(m.cells[i] || []), lw + cw * m.cols.length, y, h, ''));
    y += h;
  });
  if (totals && m.rows.length > 1) {
    parts.push(`<line x1="0" y1="${r(y + 2)}" x2="${W}" y2="${r(y + 2)}" class="ln" stroke-width="1"/>`, text(['Total'], 1, y + 12, { cls: 'tm' }));
    m.cols.forEach((_, j) => parts.push(cell(sum(m.cells.map((row) => row?.[j])), lw + cw * j, y + 4, 34, '')));
    parts.push(cell(sum(m.cells.map((row) => sum(row || []))), lw + cw * m.cols.length, y + 4, 34, ''));
    y += 38;
  }
  const say = m.rows.map((name, i) => `${name}: ${m.cols.map((c, j) => (mode === 'mark' ? (m.cells[i]?.[j] ? c : '') : `${Number(m.cells[i]?.[j]) || 0} ${c}`)).filter(Boolean).join(', ') || 'none'}`).join('; ');
  return `${open(W, y + 2, `${label}. ${say}`)}${parts.join('')}</svg>`;
}

// ---------------------------------------------------------------- checklist

/**
 * A list of checks, each with a pass, fail or "not applicable" mark.
 * @param {{id?: string, text?: string, result: 'pass'|'fail'|'na', note?: string}[]} items
 */
export function checklistSvg(items, { label = 'Checklist' } = {}) {
  if (!items?.length) return '';
  const W = 640;
  const x0 = 40;
  const word = { pass: 'pass', fail: 'fail', na: 'not applicable' };
  const cls = { pass: 'good', fail: 'bad', na: 'mute' };
  let y = 4;
  const parts = [];
  items.forEach((it, i) => {
    const res = word[it.result] ? it.result : 'na';
    const said = word[res];
    const sw = textWidth(said, 12) + 6;
    const idw = it.id ? textWidth(`${it.id} `, 13, true) + 4 : 0;
    // The id is drawn in bold in front of the first line, so the first line is a little shorter.
    const words = wrapText(it.text || '', W - x0 - sw - 16 - idw, 13);
    const head = it.text ? words : [''];
    const note = it.note ? wrapText(it.note, W - x0 - 8, 12) : [];
    if (i) parts.push(`<line x1="0" y1="${r(y - 6)}" x2="${W}" y2="${r(y - 6)}" class="ln" stroke-width="1"/>`);
    parts.push(rect(6, y, 22, 22, cls[res], 6), at(17, y + 11, res === 'pass' ? MARK.check('s-good') : res === 'fail' ? MARK.cross('s-bad') : MARK.dash('s-mute')));
    if (it.id) parts.push(text([it.id], x0, y + 1, { cls: 'tb' }));
    parts.push(text(head, x0 + idw, y + 1), text([said], W - 4, y + 2, { size: 12, cls: res === 'pass' ? 't-good' : res === 'fail' ? 't-bad' : 'tm', anchor: 'end' }));
    if (note.length) parts.push(text(note, x0, y + 1 + blockH(head) + 2, { size: 12, cls: 'tm' }));
    y += Math.max(24, blockH(head) + (note.length ? blockH(note, 12) + 2 : 0)) + 13;
  });
  return `${open(W, y - 8, `${label}: ${items.map((it) => `${[it.id, it.text].filter(Boolean).join(' ')} ${word[it.result] || word.na}`).join('; ')}`)}${parts.join('')}</svg>`;
}

// ---------------------------------------------------------------- flow of boxes

/**
 * Boxes in columns from left to right, joined by arrows.
 * @param {{title?: string, boxes: {id: string, label: string, sub?: string, tone?: string}[]}[]} columns
 * @param {{from: string, to: string}[]} links
 */
export function flowSvg(columns, links = [], { label = 'Flow' } = {}) {
  const cols = (columns || []).filter((c) => c?.boxes?.length);
  if (!cols.length) return '';
  const W = 640;
  const n = cols.length;
  const bw = Math.min(260, Math.floor((W - 70 * (n - 1)) / n));
  const gap = n > 1 ? (W - bw * n) / (n - 1) : 0;
  const pos = new Map();
  const parts = [];
  const hasTitle = cols.some((c) => c.title);
  let H = 0;
  cols.forEach((c, ci) => {
    const x = ci * (bw + gap);
    let y = 2;
    if (hasTitle) { const t = wrapText((c.title || '').toUpperCase(), bw, 10.5, true); parts.push(text(t, x + 1, y, { size: 10.5, cls: 'tc' })); y += 8 + blockH(t, 10.5); }
    for (const b of c.boxes) {
      const name = wrapText(b.label, bw - 24, 13, true);
      const sub = b.sub ? wrapText(b.sub, bw - 24, 11.5) : [];
      const h = 10 + blockH(name) + (sub.length ? blockH(sub, 11.5) + 2 : 0) + 10;
      parts.push(rect(x + 1, y, bw - 2, h, tone(b.tone) || 'bx'), text(name, x + 12, y + 9, { cls: 'tb' }));
      if (sub.length) parts.push(text(sub, x + 12, y + 9 + blockH(name) + 2, { size: 11.5, cls: 'tm' }));
      pos.set(String(b.id), { x, y, h });
      y += h + 10;
    }
    H = Math.max(H, y);
  });
  const lines = [];
  for (const l of links || []) {
    const a = pos.get(String(l.from));
    const b = pos.get(String(l.to));
    if (!a || !b || b.x <= a.x) continue;
    const x1 = a.x + bw;
    const y1 = a.y + a.h / 2;
    const x2 = b.x - 7;
    const y2 = b.y + b.h / 2;
    const mid = (x1 + x2) / 2;
    lines.push(`<path class="la" d="M${r(x1)} ${r(y1)} C${r(mid)} ${r(y1)} ${r(mid)} ${r(y2)} ${r(x2)} ${r(y2)}"/>`, arrowHead(b.x, y2));
  }
  const names = new Map(cols.flatMap((c) => c.boxes.map((b) => [String(b.id), b.label])));
  const say = (links || []).filter((l) => names.has(String(l.from)) && names.has(String(l.to))).map((l) => `${names.get(String(l.from))} to ${names.get(String(l.to))}`).join('; ') || cols.flatMap((c) => c.boxes.map((b) => b.label)).join(', ');
  return `${open(W, H - 6, `${label}: ${say}`)}${lines.join('')}${parts.join('')}</svg>`;
}

/**
 * Boxes in reading order with an arrow before each next one. Long chains continue on the next row.
 * @param {{label: string, sub?: string, tone?: string}[]} boxes
 */
export function chainSvg(boxes, { label = 'Order' } = {}) {
  const list = (boxes || []).filter(Boolean);
  if (!list.length) return '';
  const W = 640;
  const arrow = 30;
  let x = 0;
  let y = 2;
  let rowH = 0;
  const parts = [];
  list.forEach((b, i) => {
    const bw = Math.max(96, Math.min(250, textWidth(b.label, 13, true) + 28));
    const name = wrapText(b.label, bw - 24, 13, true);
    const sub = b.sub ? wrapText(b.sub, bw - 24, 11.5) : [];
    const h = 9 + blockH(name) + (sub.length ? blockH(sub, 11.5) + 2 : 0) + 9;
    const need = (i ? arrow : 0) + bw;
    if (i && x + need > W) { x = 0; y += rowH + 12; rowH = 0; }
    if (i) { parts.push(`<line x1="${r(x + 5)}" y1="${r(y + 20)}" x2="${r(x + arrow - 9)}" y2="${r(y + 20)}" class="la"/>`, arrowHead(x + arrow - 4, y + 20)); x += arrow; }
    parts.push(rect(x + 1, y, bw - 2, h, tone(b.tone) || 'bx'), text(name, x + 12, y + 8, { cls: 'tb' }));
    if (sub.length) parts.push(text(sub, x + 12, y + 8 + blockH(name) + 2, { size: 11.5, cls: 'tm' }));
    x += bw;
    rowH = Math.max(rowH, h);
  });
  return `${open(W, y + rowH + 2, `${label}: ${list.map((b) => b.label).join(', then ')}`)}${parts.join('')}</svg>`;
}

/**
 * Keep an SVG made elsewhere in the engine only when it is plain drawing:
 * no script, no embedded page or outside file, no event handler. Otherwise
 * return ''. Text inside the picture is never looked at as markup.
 */
export function plainSvg(svg) {
  const t = String(svg ?? '').trim();
  if (!/^<svg[\s>]/i.test(t) || !/<\/svg>$/i.test(t) || /@import/i.test(t)) return '';
  for (const m of t.matchAll(/<\/?([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)) {
    if (/^(script|foreignObject|iframe|object|embed|audio|video|image|animate\w*|set)$/i.test(m[1])) return '';
    if (/\son[a-z]+\s*=/i.test(m[2].replace(/"[^"]*"|'[^']*'/g, '""'))) return '';
    if (/javascript:|data:text\/html/i.test(m[2])) return '';
  }
  return t;
}
