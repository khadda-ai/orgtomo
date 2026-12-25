// The one-way rule of the source adapters: things come in, nothing goes out.
//
//   - Orgtomo never sends a message, an e-mail or a reply.
//   - Orgtomo never comments on, edits or moves a tracker item.
//   - Orgtomo never reads a whole inbox.
//   - What a person wants to send is written as a local draft file. A person
//     copies it and sends it.
//
// The engine has no network client, so it could not send if it wanted to. The
// checks here are about the hand-over: a hand-over that says it came from a
// tool that sends or edits is not a read, and is refused.
import path from 'node:path';
import { layout, rel } from '../paths.js';
import { scanText, describeFindings } from '../guards/data.js';
import { writeText, formatFrontmatter, nowIso, slug, fail } from '../util.js';

export const POLICY = Object.freeze({ send: 'never', tracker_edit: 'never', whole_inbox: 'never', outbound: 'local-draft', text: 'short-lived unless the owner approved a period' });

const READ = new Set(['get', 'list', 'search', 'read', 'fetch', 'query', 'find', 'export', 'view', 'download', 'lookup', 'show']);
const WRITE = new Set(['send', 'post', 'create', 'update', 'edit', 'delete', 'remove', 'reply', 'forward', 'draft', 'comment', 'transition', 'label', 'unlabel', 'trash', 'untrash', 'archive',
  'invite', 'react', 'upload', 'write', 'schedule', 'share', 'move', 'rename', 'add', 'set', 'mark', 'unmark', 'assign', 'close', 'open', 'resolve', 'publish', 'apply', 'cancel', 'respond', 'modify', 'insert', 'put', 'patch', 'execute']);

/**
 * What kind of tool a name stands for: "read", "write" or "unknown". Only the
 * last part of an MCP tool name counts (after the last "__"); its first verb decides.
 */
export function toolKind(name) {
  const text = String(name || '').trim();
  if (text === 'file') return 'read';
  const last = text.split('__').pop() || '';
  const words = last.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
  for (const w of words) {
    if (WRITE.has(w)) return 'write';
    if (READ.has(w)) return 'read';
  }
  return 'unknown';
}

/** Stop when a hand-over names a tool that is not a read. */
export function assertReadTool(name) {
  const kind = toolKind(name);
  if (kind === 'write') fail(`"${name}" sends or changes something. A hand-over comes from a read. Orgtomo never sends, comments, edits or labels.`, 'WRITE_TOOL');
  if (kind === 'unknown') fail(`"${name}" is not a tool Orgtomo can tell to be a read. Name the read tool that produced the hand-over (get, list, search, read ...), or "file" for a file.`, 'UNKNOWN_TOOL');
  return name;
}

/**
 * Write a message as a local draft file. This is the only "outbound" there is.
 * @param {string} root
 * @param {object} cfg
 * @param {{ticket?: string, channel: 'tracker'|'chat'|'email', audience?: string[], text: string, name?: string, lang?: string, role?: string}} d
 * @returns {{draft: string, sent: false, next: string}}
 */
export function localDraft(root, cfg, d) {
  if (!['tracker', 'chat', 'email'].includes(d.channel)) fail('A draft is for the tracker, for chat or for e-mail.', 'BAD_DRAFT');
  const text = String(d.text || '').trim();
  if (text.length < 10) fail('The draft is empty.', 'BAD_DRAFT');
  const hits = scanText(text, cfg.safety);
  if (hits.length) fail(`The draft was not written: ${describeFindings(hits)}`, 'DATA_GUARD');
  const L = layout(root);
  const dir = d.ticket ? path.join(L.ticketDir(d.ticket), 'drafts') : path.join(L.vault, 'drafts');
  const name = slug(d.name || [d.channel, ...(d.audience || []), d.role, d.lang].filter(Boolean).join('-'));
  const file = path.join(dir, `${name}.md`);
  writeText(file, `${formatFrontmatter({ type: 'draft', ticket: d.ticket, channel: d.channel, audience: d.audience || [], role: d.role, language: d.lang, written: nowIso(), never_posted: true, sent: false })}${text}\n`);
  return { draft: rel(root, file), sent: false, next: 'A person reads the draft, copies it and sends it. Orgtomo has no way to send.' };
}
