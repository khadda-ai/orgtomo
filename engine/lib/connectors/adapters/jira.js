// Jira, read-only. A source is one site (its cloud id) and a list of project
// keys. An issue of another project is refused. Orgtomo never comments on an
// issue, edits one or moves it.
//
// The cloud id is the id the Atlassian read tool for accessible resources
// returns (a UUID). This adapter was not run against the real service; see
// docs/VERIFICATION.md.
import { needId, needIds, onlyKeys, checkScope, refuse } from './shared.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT = /^[A-Z][A-Z0-9_]*$/;

export default {
  kind: 'jira',
  title: 'Jira projects (read-only)',
  needs: 'site=<cloud id> projects=<project keys>',
  trust: 'host-read',
  scoped: false,
  binding(f) {
    onlyKeys(f, ['site', 'projects', 'label'], 'jira');
    return {
      site: needId(f.site, 'The Jira site', UUID, 'Use the cloud id (a UUID) that the tracker\'s "accessible resources" read tool returns.').toLowerCase(),
      projects: needIds(f.projects, 'the Jira project keys', PROJECT, 'A project key is the part of an issue key before the dash, in capitals.'),
    };
  },
  account: (b) => b.site,
  containers: (b) => b.projects,
  checkBatch: (batch, b) => checkScope(batch, b.projects, { required: false, what: 'projects' }),
  checkItem(item, b) {
    const project = String(item.id).split('-')[0];
    if (!b.projects.includes(item.container) || !b.projects.includes(project)) return refuse('OUT_OF_SCOPE', `Issue ${item.id} is in project "${item.container}", which this source is not bound to.`);
    return null;
  },
  /** An issue is its own ticket. */
  tickets: (item) => (/^[A-Z][A-Z0-9_]*-[0-9]+$/.test(String(item.id)) ? [String(item.id)] : []),
};
