// The small part of TOML that Orgtomo writes for Codex: strings, numbers,
// booleans, arrays, inline tables, and one marked block inside a file that
// otherwise belongs to the user. Nothing here reads TOML.
import { MARK } from './index.js';

export const BLOCK_START = `# >>> orgtomo block. ${MARK}. Do not edit between the two marker lines. >>>`;
export const BLOCK_END = '# <<< orgtomo block <<<';
const BLOCK_RE = /^# >>> orgtomo block[^\n]*\n[\s\S]*?^# <<< orgtomo block <<<[^\n]*\n?/m;

// A JSON string is also a valid TOML basic string, except for the DEL character.
export const tomlString = (s) => JSON.stringify(String(s)).replace(/\u007f/g, '\\u007F');
export const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));
export function tomlValue(v) {
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`;
  if (v && typeof v === 'object') return `{ ${Object.entries(v).filter(([, x]) => x !== undefined && x !== null).map(([k, x]) => `${tomlKey(k)} = ${tomlValue(x)}`).join(', ')} }`;
  return typeof v === 'string' ? tomlString(v) : String(v);
}

/** A multi-line basic string. Line breaks stay readable; everything else is escaped. */
export function tomlText(s) {
  const body = String(s).replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `"""\n${body.endsWith('\n') ? body : `${body}\n`}"""`;
}

/** `[name]` followed by one `key = value` line per entry. Undefined values are left out. */
export const tomlTable = (name, entries) => [`[${name}]`, ...Object.entries(entries).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`)].join('\n');

/** The text of a file without the Orgtomo block. */
export const withoutBlock = (text) => text.replace(BLOCK_RE, '');
/**
 * True when the marker lines do not form exactly one block (or none): a start
 * line that lost its end line, or two blocks. Replacing "the block" could then
 * eat the user's own lines, so the file is left alone.
 */
export function blockBroken(text) {
  const starts = (text.match(/^# >>> orgtomo block/gm) || []).length;
  const ends = (text.match(/^# <<< orgtomo block <<</gm) || []).length;
  return starts !== ends || starts > 1;
}

/**
 * Put `lines` into the marked block of `text`. An existing block is replaced
 * where it stands; otherwise the block is added at the end. Everything outside
 * the block is left as it is. Empty `lines` removes the block.
 */
export function setBlock(text, lines) {
  const block = lines.length ? `${BLOCK_START}\n${lines.join('\n')}\n${BLOCK_END}\n` : '';
  if (BLOCK_RE.test(text)) {
    const out = text.replace(BLOCK_RE, () => block);
    return block ? out : out.trim() ? `${out.replace(/\s+$/, '')}\n` : '';
  }
  if (!block) return text;
  const head = text.trim() ? `${text.replace(/\s+$/, '')}\n\n` : '';
  return head + block;
}
