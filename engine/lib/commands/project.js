// orgtomo project show | list | adopt | forget
import { projectOf, listProjects, adoptProject, forgetProject, registerProject, installation, orgtomoHome } from '../scope.js';
import { loadConfig } from '../config.js';
import { fail } from '../util.js';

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
  return fail('Use: orgtomo project show | list | adopt | forget <project id>');
}
project.summary = 'The identity of this workspace on this machine, and the other workspaces this machine knows.';
