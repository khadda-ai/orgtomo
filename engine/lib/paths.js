// Where things live. A workspace is the folder that contains orgtomo.config/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exists, fail } from './util.js';
import { parse } from './yaml.js';

/** How a ticket key looks. One rule for every module that names a ticket folder. */
export const TICKET_KEY = /^[A-Z][A-Z0-9_]*-[0-9]+$/;

/** Root of the installed plugin (the repo). */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SPEC_DIR = path.join(PLUGIN_ROOT, 'spec');

/**
 * Find the workspace root: ORGTOMO_WORKSPACE, CLAUDE_PROJECT_DIR, or the
 * nearest parent of `start` that holds an orgtomo.config folder.
 * @returns {string|null}
 */
export function findWorkspace(start = process.cwd()) {
  for (const candidate of [process.env.ORGTOMO_WORKSPACE, start, process.env.CLAUDE_PROJECT_DIR]) {
    if (!candidate) continue;
    let dir = path.resolve(candidate);
    for (;;) {
      if (exists(path.join(dir, 'orgtomo.config'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export const requireWorkspace = (start) =>
  findWorkspace(start) || fail('No Orgtomo workspace found here. Run "orgtomo setup" in the folder you want to use.', 'NO_WORKSPACE');

/** How an org is named: one plain word. No slash, no dot, no space. */
const ORG_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const orgsOf = new Map(); // orgs.yaml of a workspace -> { stamp, names }
/** The org names a workspace has in its own orgs.yaml (own entries only). A file that is not there or cannot be read names none. */
function configuredOrgs(root) {
  const file = path.join(root, 'orgtomo.config', 'orgs.yaml');
  let stamp;
  try { const st = fs.statSync(file); stamp = `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { return new Set(); }
  const known = orgsOf.get(file);
  if (known && known.stamp === stamp) return known.names;
  let names = new Set();
  try { const doc = parse(fs.readFileSync(file, 'utf8')); if (doc?.orgs && typeof doc.orgs === 'object' && !Array.isArray(doc.orgs)) names = new Set(Object.keys(doc.orgs)); } catch { /* names stays empty */ }
  orgsOf.set(file, { stamp, names });
  return names;
}
/**
 * The name of an org of this workspace, as it stands in orgs.yaml, or an error.
 * An org name is a name, never a path: "../other/vault/orgs/dev", a name in another letter case, an empty text and a
 * name the workspace does not have lead to no folder and to no map. Nothing is read or written for them.
 * @returns {string} the name
 */
export function ownOrg(root, name) {
  if (typeof name !== 'string' || !ORG_NAME.test(name) || !configuredOrgs(root).has(name)) fail(`"${String(name).slice(0, 80)}" is not an org of this workspace (orgs.yaml). Nothing is read or written for it.`, 'UNKNOWN_ORG');
  return name;
}

/** All well-known locations inside a workspace. */
export function layout(root) {
  const vault = path.join(root, 'vault');
  const state = path.join(root, '.orgtomo', 'state');
  return {
    root,
    config: path.join(root, 'orgtomo.config'),
    state,
    ticketsState: path.join(state, 'tickets'),
    vault,
    tickets: path.join(vault, 'tickets'),
    claude: path.join(root, '.claude'),
    // A ticket key is a name, never a path: anything else ("../x", a lower-case twin of another key, an empty text) has no folder.
    ticketDir: (key) => (TICKET_KEY.test(String(key ?? '')) ? path.join(vault, 'tickets', String(key)) : fail(`"${key}" is not a ticket key (ABC-123). Nothing is read or written for it.`, 'BAD_KEY')),
    ticketState: (key) => path.join(state, 'tickets', `${key}.json`),
    // The folder of an org exists only for an org of this workspace, named as orgs.yaml names it. A path is not a name.
    orgVault: (org) => path.join(vault, 'orgs', ownOrg(root, org)),
  };
}

/** Workspace-relative path with forward slashes. */
export const rel = (root, p) => path.relative(root, path.resolve(root, p)).split(path.sep).join('/');
