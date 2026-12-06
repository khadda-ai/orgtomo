// Shared building blocks of the pages: escaping, small HTML helpers, the one
// style sheet and the page frame. Every value passes through `esc`. Pages are
// plain HTML with inline CSS and inline SVG, and never carry a script.
import { esc, SVG_CSS, beforeAfterSvg } from './svg.js';

export { esc };

/** Paragraphs from a text: a blank line starts a new paragraph. */
export const p = (v) => String(v ?? '').split(/\n{2,}/).filter((x) => x.trim()).map((x) => `<p>${esc(x).replace(/\n/g, '<br>')}</p>`).join('');
export const pill = (text, kind = '') => `<span class="pill ${kind}">${esc(text)}</span>`;
export const code = (v) => `<code>${esc(v)}</code>`;
/** A short id (evidence, claim) that must stay on one line. */
export const idc = (v) => `<code class="id">${esc(v)}</code>`;
/** Evidence ids as small code chips. */
export const ids = (list) => (list || []).map(idc).join(' ');
export const muted = (text) => `<span class="muted">${esc(text)}</span>`;

/** A table that scrolls inside its own box. Cells are HTML made by the caller (already escaped). */
export const table = (heads, rows, { empty = 'None.', label = '' } = {}) => (rows.length
  ? `<div class="scroll" tabindex="0" role="region" aria-label="${esc(label || heads.join(', '))}"><table><thead><tr>${heads.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  : `<p class="muted">${esc(empty)}</p>`);

export const section = (title, body, { sub = '' } = {}) => (body ? `<section><h2>${esc(title)}</h2>${sub ? `<p class="muted">${esc(sub)}</p>` : ''}${body}</section>` : '');
/** A picture in a box that scrolls sideways on a narrow screen, so its text keeps its size. */
export const pic = (svg, caption = '') => (svg ? `<figure class="pic"><div class="scroll" tabindex="0" role="region" aria-label="${esc(caption || 'Picture')}">${svg}</div>${caption ? `<figcaption>${esc(caption)}</figcaption>` : ''}</figure>` : '');
/** One example as a picture: side by side on a wide screen, one under the other on a narrow one. */
export const examplePic = (ex, caption = '') => (ex ? `<figure class="pic"><div class="scroll wide" tabindex="0" role="region" aria-label="Example">${beforeAfterSvg(ex, { labels: ex.labels })}</div><div class="narrow">${beforeAfterSvg(ex, { labels: ex.labels, stacked: true })}</div>${caption ? `<figcaption>${esc(caption)}</figcaption>` : ''}</figure>` : '');
export const banner = (title, kind, text = '') => `<div class="banner ${kind}"><strong>${esc(title)}</strong>${text ? `<span>${esc(text)}</span>` : ''}</div>`;
export const list = (items) => (items.length ? `<ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul>` : '');
export const two = (a, b) => `<div class="two"><div><h3>${esc(a[0])}</h3>${a[1]}</div><div><h3>${esc(b[0])}</h3>${b[1]}</div></div>`;
export const first = (text) => String(text ?? '').split(/(?<=[.!?])\s/)[0];
export const when = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '');
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const STYLE = `:root{--bg:#f6f7fb;--card:#fff;--ink:#262a33;--head:#10254f;--muted:#5f6880;--line:#dbe0ec;--accent:#2f62d8;--accent-bg:#e8efff;--good:#17734a;--good-bg:#e2f5eb;--bad:#b4231a;--bad-bg:#fdecea;--warn:#8a5300;--warn-bg:#fff2d9;--g-ink:var(--ink);--g-muted:var(--muted);--g-card:var(--card);--g-line:var(--line);--g-soft:var(--accent-bg);--shade:rgba(16,37,79,.16)}
@media (prefers-color-scheme:dark){:root{--bg:#0d1424;--card:#141d33;--ink:#d5dae6;--head:#e4ebff;--muted:#9aa5c0;--line:#2a375c;--accent:#8aabff;--accent-bg:#1b2a52;--good:#70dba4;--good-bg:#11342a;--bad:#ff9c92;--bad-bg:#3a1a1a;--warn:#ffc670;--warn-bg:#382a11;--g-writes:#f0a070;--g-reads:#8ab0ff;--g-calls:#b9a3ff;--g-runs:#70dba4;--g-tests:#9aa5c0;--g-grants:#e0c060;--g-shows:#6fd0d4;--g-other:#9aa5c0;--shade:rgba(0,0,0,.5)}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1000px;margin:0 auto;padding:24px 16px 64px;display:flex;flex-direction:column;gap:16px}
h1,h2,h3{color:var(--head);margin:0;line-height:1.25;overflow-wrap:anywhere}h1{font-size:25px}h2{font-size:18px}h3{font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)}
p{margin:0 0 8px;overflow-wrap:anywhere}p:last-child{margin-bottom:0}ul{margin:0;padding-left:20px}li{margin:2px 0;overflow-wrap:anywhere}
a{color:var(--accent)}a:focus-visible,.scroll:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
header{display:flex;flex-direction:column;gap:8px}.eyebrow{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0;font-size:13px;color:var(--muted)}.eyebrow strong{color:var(--head);letter-spacing:.02em}
nav.crumbs{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:13.5px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;display:flex;flex-direction:column;gap:10px;min-width:0}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px}.two>div{border-left:3px solid var(--line);padding-left:12px;min-width:0}
.scroll{overflow-x:auto;max-width:100%;background:linear-gradient(to right,var(--card) 30%,transparent) 0 0/36px 100% no-repeat local,linear-gradient(to left,var(--card) 30%,transparent) 100% 0/36px 100% no-repeat local,linear-gradient(to right,var(--shade),transparent) 0 0/12px 100% no-repeat scroll,linear-gradient(to left,var(--shade),transparent) 100% 0/12px 100% no-repeat scroll}.narrow{display:none}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top}tr:last-child td{border-bottom:0}
th{font-size:11.5px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);white-space:nowrap}code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
code{background:var(--bg);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}code.id,.nw{white-space:nowrap}pre{background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto;margin:0;white-space:pre-wrap}
.pill{display:inline-block;font-size:11.5px;font-weight:600;border-radius:6px;padding:2px 8px;background:var(--bg);color:var(--muted);white-space:nowrap}
.pill.good{background:var(--good-bg);color:var(--good)}.pill.bad{background:var(--bad-bg);color:var(--bad)}.pill.warn{background:var(--warn-bg);color:var(--warn)}.pill.acc{background:var(--accent-bg);color:var(--accent)}
.muted{color:var(--muted)}.lede{font-size:17px;margin:0}.q{border-left:3px solid var(--warn);padding-left:12px}.small{font-size:13px}
.banner{border:1px solid var(--line);border-left-width:5px;border-radius:10px;padding:12px 16px;display:flex;flex-direction:column;gap:2px;background:var(--card)}.banner strong{font-size:16px}
.banner.good{background:var(--good-bg);border-color:var(--good)}.banner.good strong{color:var(--good)}.banner.bad{background:var(--bad-bg);border-color:var(--bad)}.banner.bad strong{color:var(--bad)}.banner.warn{background:var(--warn-bg);border-color:var(--warn)}.banner.warn strong{color:var(--warn)}
figure.pic{margin:0;display:flex;flex-direction:column;gap:6px;min-width:0}figcaption{font-size:12.5px;color:var(--muted)}
.next{border-top:1px solid var(--line);padding-top:10px;display:flex;flex-direction:column;gap:8px;min-width:0}.next>p{margin:0}.cards{display:grid;gap:14px}.card-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}.stat{border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--bg)}.stat b{display:block;font-size:22px;color:var(--head);line-height:1.2}.stat span{font-size:12.5px;color:var(--muted)}
footer{font-size:13px;color:var(--muted)}
@media (max-width:700px){.pic .wide{display:none}.pic .narrow{display:block}}
@media (max-width:480px){main{padding:16px 10px 48px}section{padding:14px 12px}h1{font-size:21px}}
@media print{body{background:#fff}section{break-inside:avoid}}
${SVG_CSS}`;

/**
 * The frame of every page.
 * @param {{title: string, key: string, kind: string, pills?: string[], heading: string, lede?: string, crumbs?: [string, string][], body: string, source: string, builtAt: string, standing?: string}} o
 * `standing` is kept in a meta tag, so the engine can tell when a page no longer matches the ticket state.
 */
export function frame(o) {
  const crumbs = (o.crumbs || []).filter(Boolean);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(o.title)}</title>${o.standing ? `<meta name="orgtomo-standing" content="${esc(o.standing)}">` : ''}<style>${STYLE}</style></head>
<body><main>
${crumbs.length ? `<nav class="crumbs" aria-label="Pages of this ticket">${crumbs.map(([href, text]) => (href ? `<a href="${esc(href)}">${esc(text)}</a>` : `<span class="muted">${esc(text)}</span>`)).join('')}</nav>` : ''}
<header><p class="eyebrow"><strong>${esc(o.key)}</strong> ${pill(o.kind, 'acc')} ${(o.pills || []).filter(Boolean).join(' ')}</p><h1>${esc(o.heading)}</h1>
${o.lede ? `<p class="lede">${esc(o.lede)}</p>` : ''}</header>
${o.body}
<footer>Built by the engine from ${esc(o.source)} on ${esc(when(o.builtAt))} UTC. The contract is the record; this page only shows it.</footer>
</main></body></html>
`;
}
