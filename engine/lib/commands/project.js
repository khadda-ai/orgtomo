// orgtomo project show | list | adopt | forget | export | verify-export | orphans
import { projectOf, listProjects, adoptProject, forgetProject, registerProject, installation, orgtomoHome } from '../scope.js';
import { loadConfig } from '../config.js';
import { fail } from '../util.js';
import { exportProject, verifyExport, orphans } from '../export.js';

/** @param {{root: string, sub: string, pos: string[], requireHuman: (what: string) => void}} ctx */
export default function project({ root, sub, pos, requireHuman }) {
  if (!sub || sub === 'show') {
    const me = registerProject(root, { label: loadConfig(root).orgs.company || '' });
    return { project: me.projectId, label: me.label || null, workspace: me.root, installation: installation().id, registry: orgtomoHome(), note: 'The label is for people. Only the project id and the folder identify a project.' };
  }
  if (sub === 'list') {
    const me = projectOf(root).projectId;
    return listProjects().map((p) => ({ project: p.projectId, label: p.label || null, workspace: p.root, present: p.present, current: p.projectId === me }));
  }
  if (sub === 'adopt') { requireHuman('orgtomo project adopt'); return adoptProject(root); }
  if (sub === 'forget') { requireHuman('orgtomo project forget'); return forgetProject(String(pos[0] || fail('Give the project id (prj_...).'))); }
  // Everything Orgtomo holds about this project, written to a folder a person names. A person starts it: it copies ticket and org data out of the workspace.
  if (sub === 'export') { requireHuman('orgtomo project export'); return exportProject(root, loadConfig(root), String(pos[0] || fail('Name an empty folder to export into: orgtomo project export <folder>', 'NO_FOLDER'))); }
  if (sub === 'verify-export') return verifyExport(String(pos[0] || fail('Name the folder of the export: orgtomo project verify-export <folder>', 'NO_FOLDER')));
  if (sub === 'orphans') return orphans();
  return fail('Use: orgtomo project show | list | adopt | forget <project id> | export <folder> | verify-export <folder> | orphans');
}
project.summary = 'The identity of this workspace on this machine, and the other workspaces this machine knows.';
