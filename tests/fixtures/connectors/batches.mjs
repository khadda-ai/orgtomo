// Synthetic hand-overs for the source adapters: what a host's read tool, or a
// file the owner exported, gives the engine. Every id, name and address here is
// invented. Nothing in this file was read from a real service.
import crypto from 'node:crypto';

export const SLACK = { team: 'T0FIXTURE01', channels: ['C0FIXSUPPORT', 'C0FIXRELEASE'], unbound: 'C0FIXOTHER01' };
export const JIRA = { site: '11111111-2222-4333-8444-555555555555', projects: ['CS'] };
export const MAIL = { mailbox: 'ops@example.test', labels: ['Label_4401', 'Label_4402'] };
export const NOTES = { provider: 'granola', workspace: 'ws_fixture_01', folders: ['fld_fixture_support'] };
export const TRACKER = { system: 'boards', site: 'org_fixture_77', projects: ['prj-delivery'] };
export const FILES = { collection: 'col_fixture_exports' };

/** The account a hand-over says it was read with, per kind of source. */
export const ACCOUNT = {
  slack: SLACK.team,
  jira: JIRA.site,
  gmail: MAIL.mailbox,
  notes: `${NOTES.provider}:${NOTES.workspace}`,
  tracker: `${TRACKER.system}:${TRACKER.site}`,
  'json-file': FILES.collection,
};

/** One item as a read tool would describe it. `over` replaces any part. */
export const item = (id, over = {}) => ({
  id,
  revision: over.revision || '1',
  container: over.container,
  url: over.url || `https://service.example.test/items/${encodeURIComponent(id)}`,
  title: over.title ?? `Item ${id}`,
  text: over.text ?? `Body of ${id}.`,
  event_time: over.event_time || '2026-03-02T09:00:00.000Z',
  updated_at: over.updated_at || over.event_time || '2026-03-02T09:00:00.000Z',
  author: over.author || { id: 'U0FIXAUTHOR', name: 'Fixture Author' },
  acl: over.acl || { visibility: 'bound' },
  ...(over.fields ? { fields: over.fields } : {}),
  ...(over.tickets ? { tickets: over.tickets } : {}),
  ...(over.deleted ? { deleted: true } : {}),
});

/** A hand-over (one read of one source). */
export const batch = (source, kind, { before = null, after, items = [], scope, tool, project, account, fetchedAt = '2026-03-02T10:00:00.000Z', signature } = {}) => ({
  schema: 'orgtomo.import/1',
  source,
  account: account || ACCOUNT[kind],
  ...(project ? { project } : {}),
  ...(scope ? { scope } : {}),
  cursor: { before, after },
  fetched_at: fetchedAt,
  via: { tool: tool || DEFAULT_TOOL[kind] },
  items,
  ...(signature ? { signature } : {}),
});

export const DEFAULT_TOOL = {
  slack: 'mcp__slack__slack_read_channel',
  jira: 'mcp__atlassian__searchJiraIssuesUsingJql',
  gmail: 'mcp__mail__search_threads',
  notes: 'mcp__granola__get_meetings',
  tracker: 'file',
  'json-file': 'file',
};

/** JSON with sorted keys: the text a signature is made over. Must match engine/lib/connectors/schema.js. */
export const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));

/** A key pair as an exporting system would hold it. The public half is what the owner gives to a binding. */
export function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, public: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

/** Sign a hand-over the way an exporting system would, with its private key. */
export function sign(b, privateKey) {
  const { signature, ...rest } = b;
  return { ...rest, signature: { alg: 'ed25519', value: crypto.sign(null, Buffer.from(canonical(rest)), privateKey).toString('base64') } };
}
