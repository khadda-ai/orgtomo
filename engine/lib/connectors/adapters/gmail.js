// Gmail, read-only. A source is one mailbox and a list of label ids. A binding
// to the whole inbox (a system label) is refused, and so is a read that does
// not say which labels it used.
//
// A label does not limit what the host's token can read: the token can usually
// read the whole mailbox. The binding limits what the engine accepts. Use the
// narrowest scope your mail connector offers.
//
// Least scope first: with access "headers" (the default) the engine keeps
// selected headers only and drops a message body that is handed over. The
// owner can bind with access=thread when bodies are needed.
//
// System label names are the ones the Gmail API documents (INBOX, SENT, ...).
// This adapter was not run against the real service; see docs/VERIFICATION.md.
import { fail } from '../../util.js';
import { wellFormed } from '../../guards/data.js';
import { needIds, onlyKeys, checkScope, inBound } from './shared.js';

const SYSTEM = new Set(['INBOX', 'SENT', 'DRAFT', 'DRAFTS', 'SPAM', 'TRASH', 'UNREAD', 'STARRED', 'IMPORTANT', 'CHAT', 'ALL', 'ANYWHERE']);
const isSystem = (l) => SYSTEM.has(String(l).toUpperCase()) || /^CATEGORY_/i.test(String(l));
const HEADERS = ['thread', 'labels', 'from', 'to', 'cc', 'date', 'message_id'];

export default {
  kind: 'gmail',
  title: 'Gmail labels (read-only)',
  needs: 'mailbox=<address> labels=<label ids> [access=headers|thread]',
  trust: 'host-read',
  scoped: true,
  binding(f) {
    onlyKeys(f, ['mailbox', 'labels', 'access', 'label'], 'gmail');
    const mailbox = String(f.mailbox ?? '').trim();
    if (!wellFormed(mailbox)) fail(`The mailbox must be given by its address, not by a name ("${mailbox.slice(0, 60)}" is not an address). A name is never a link to an account.`, 'NOT_AN_ID');
    const labels = needIds(f.labels, 'the Gmail label ids', undefined, 'Use the label id your mail connector lists, not the label text.');
    const whole = labels.filter(isSystem);
    if (whole.length) fail(`${whole.join(', ')} is a system label: it means the whole mailbox, or a whole part of it. Bind the labels that belong to this project.`, 'WHOLE_MAILBOX');
    const access = f.access === undefined ? 'headers' : String(f.access);
    if (!['headers', 'thread'].includes(access)) fail('access is "headers" (selected headers only) or "thread" (message bodies too).', 'BAD_BINDING');
    return { mailbox: mailbox.toLowerCase(), labels, access };
  },
  account: (b) => b.mailbox,
  containers: (b) => b.labels,
  checkBatch: (batch, b) => checkScope(batch, b.labels, { required: true, what: 'labels' }),
  checkItem: (item, b) => inBound(item, b.labels, 'label'),
  /** Keep selected headers; keep the body only when the owner bound the source with access=thread. */
  prepare(item, b) {
    const fields = Object.fromEntries(Object.entries(item.fields || {}).filter(([k]) => HEADERS.includes(k)));
    const dropBody = b.access !== 'thread' && typeof item.text === 'string' && item.text.length > 0;
    return { item: { ...item, fields, ...(b.access !== 'thread' ? { text: undefined } : {}) }, body_dropped: dropBody };
  },
};
