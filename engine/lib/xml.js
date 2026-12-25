import { reEscape } from './util.js';
// Minimal XML reader for Salesforce metadata files. It handles elements, text
// and entities, which is everything metadata XML uses. Not a general parser.

const ENT = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" };
const decode = (s) => s.replace(/&(lt|gt|amp|quot|apos);/g, (m) => ENT[m]).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

/**
 * Parse XML into nested nodes: { name, text, children: [], line }.
 * `line` is the line of the opening tag (1-based), so a fact can point at its source.
 * @param {string} xml
 */
export function parseXml(xml) {
  const root = { name: '#root', text: '', children: [] };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([^\s>]+)\s*>|<([^\s>/]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  let line = 1;
  let seen = 0;
  while ((m = re.exec(xml))) {
    const top = stack.at(-1);
    // Line of this piece of the file: count the line breaks since the last one.
    for (let i = xml.indexOf('\n', seen); i !== -1 && i < m.index; i = xml.indexOf('\n', i + 1)) line++;
    seen = m.index;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const node = { name: m[3], text: '', children: [], line };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] && m[6].trim()) top.text += decode(m[6].trim());
  }
  return root.children[0] || root;
}

/** All direct children with this tag name. */
export const kids = (node, name) => (node ? node.children.filter((c) => c.name === name) : []);
/** Text of the first direct child with this name, or undefined. */
export const val = (node, name) => kids(node, name)[0]?.text;
/** Every descendant with this tag name, depth-first. */
export function findAll(node, name, out = []) {
  for (const c of node?.children || []) {
    if (c.name === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

/**
 * Does the text end with the closing tag of its root element? A metadata file that was cut off (a failed download,
 * a full disk) still parses up to the cut; a reader must not take what it got for the whole file.
 */
export function xmlComplete(text) {
  const bare = withoutComments(text);
  const root = /<([A-Za-z_][\w:.-]*)[\s/>]/.exec(bare)?.[1];
  if (!root) return false;
  const name = reEscape(root);
  // closed by its end tag, or a root that is empty and closes itself
  return new RegExp(`</${name}\\s*>\\s*$`).test(text) || new RegExp(`^\\s*<${name}\\b[^<>]*/>\\s*$`).test(bare);
}

/**
 * The text without processing instructions and comments. A scan from left to right, and every piece that is taken out
 * leaves a space: what stays can never join into the start of a new comment. A comment that is never closed ends the text.
 */
function withoutComments(text) {
  const s = String(text || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    const close = s.startsWith('<!--', lt) ? '-->' : s.startsWith('<?', lt) ? '?>' : null;
    if (!close) { out += '<'; i = lt + 1; continue; }
    const end = s.indexOf(close, lt + 2);
    if (end < 0) break;
    out += ' ';
    i = end + close.length;
  }
  return out;
}
