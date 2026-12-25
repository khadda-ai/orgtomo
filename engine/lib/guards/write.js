// Write guard: who may write which file. Applies to Write, Edit and friends.
//
// A path is judged twice: as it is written, and as the place it really leads
// to. A link inside the workspace that points at engine state, at another
// role's files or out of the workspace is judged by where the write would land.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchAny } from '../util.js';
import { rel } from '../paths.js';
import { HOST_CONTROL_PATHS } from '../hosts/index.js';

const deny = (reason) => ({ decision: 'deny', reason });
const ALLOW = { decision: 'allow' };
/** True on a disk that does not tell letter case apart (the usual macOS and Windows disk). */
// Letter case never tells a protected path from another one. On many disks "Evidence" and "evidence" are the same folder, and
// the guard cannot know on which disk every path of a command lies. Nothing an agent needs differs from a protected name only
// by its letter case, so the rule is the same on every disk: the decision does not depend on the machine it runs on.
const FOLDS = true;
/** The real place of a path: links resolved for the deepest part that exists, the rest kept as written. */
const realDeep = (p) => { let probe = p; const tail = []; for (;;) { try { return path.join(fs.realpathSync(probe), ...tail); } catch { const up = path.dirname(probe); if (up === probe) return p; tail.unshift(path.basename(probe)); probe = up; } } };

/**
 * @param {string} filePath target of the write
 * @param {{cfg: object, root: string, agent: string, stages: object[], activeStages: {key:string, stage:string}[], scratch?: string, guardsOff?: boolean}} ctx
 */
export function checkWrite(filePath, ctx) {
  const { cfg, root, agent } = ctx;
  if (typeof filePath !== 'string' || !filePath) return deny('The file to write is not named, so the write cannot be checked.');
  const abs = path.resolve(root, filePath);
  // On a disk that does not tell letter case apart, Vault/ is vault/ and .ORGTOMO is .orgtomo: the rules read the path in one case.
  const shown = rel(root, abs);
  const r = FOLDS ? shown.toLowerCase() : shown;
  const inside = !r.startsWith('..') && !path.isAbsolute(r);
  // Where the write would really land. When that is another place than the one written, that place decides too.
  if (inside && !ctx.followed) {
    const realRoot = realDeep(root);
    const real = realDeep(abs);
    const rr = path.relative(realRoot, real).split(path.sep).join('/');
    if (rr !== r) {
      const landed = rr.startsWith('..') || path.isAbsolute(rr) ? real : path.join(root, rr);
      const w = checkWrite(landed, { ...ctx, followed: true });
      if (w.decision === 'deny') return deny(`"${r}" is a link that leads to another place. ${w.reason}`);
    }
  }
  if (!inside) {
    const tmp = [os.tmpdir(), '/tmp', '/private/tmp', ctx.scratch].filter(Boolean).flatMap((t) => [path.resolve(t), realDeep(path.resolve(t))]);
    const inTmp = (p) => tmp.some((t) => p === t || p.startsWith(t + path.sep));
    if (!inTmp(abs)) return deny('Agents write only inside the Orgtomo workspace (or a temp folder).');
    // A link in a temp folder is judged by where it leads: back into the workspace, or out to somewhere else.
    const real = realDeep(abs);
    const back = path.relative(realDeep(root), real);
    if (!ctx.followed && back && !back.startsWith('..') && !path.isAbsolute(back)) { const w = checkWrite(path.join(root, back), { ...ctx, followed: true }); return w.decision === 'deny' ? deny(`The path is a link that leads into the workspace. ${w.reason}`) : ALLOW; }
    if (inTmp(real)) return ALLOW;
    return deny('The path is a link that leads out of the temp folder. Agents write only inside the Orgtomo workspace (or a temp folder).');
  }
  // The files that steer any host (hooks, MCP servers, role files, skills) are protected like .claude: an agent must not rewire its own guard.
  // Compared without letter case (a Mac or Windows disk treats .Claude as .claude). A folder that holds a
  // protected file is protected as a whole target too, so it cannot be moved away or deleted in one piece.
  const low = r.toLowerCase();
  const globs = cfg.safety.protected_paths;
  // .sf and .sfdx hold the default org of the project, .git holds hooks that run on the human's next commit: none of them is an agent's to write.
  if (matchAny(globs, r, { nocase: FOLDS }) || (r && matchAny(globs, `${r}/x`, { nocase: FOLDS })) || /(^|\/)\.(sf|sfdx|git)(\/|$)/.test(low)
    || ['orgtomo.config', '.orgtomo', '.claude', ...HOST_CONTROL_PATHS].some((d) => low === d.toLowerCase() || low.startsWith(`${d.toLowerCase()}/`) || (low && d.toLowerCase().startsWith(`${low}/`))) || low === '.mcp.json') {
    return deny(`"${shown}" is protected. Configuration, engine state, evidence, backups and generated agent files are written only by the engine or the human.`);
  }
  if (ctx.guardsOff) return ALLOW;
  if (agent === 'lead') return deny('The Lead does not write files. Hand the work to the agent that owns it.');

  const src = `${FOLDS ? String(cfg.pipeline.source_dir || 'source').toLowerCase() : cfg.pipeline.source_dir || 'source'}/`;
  if (r.startsWith(src)) {
    const orgName = r.slice(src.length).split('/')[0];
    if (orgName !== (FOLDS ? String(cfg.pipeline.build_org).toLowerCase() : cfg.pipeline.build_org)) return deny(`"${src}${orgName}/" mirrors an org that only humans deploy to. It is refreshed by "orgtomo org retrieve", never edited.`);
    if (agent !== 'builder') return deny(`Only the Builder changes source. You are "${agent}".`);
    if (!(ctx.activeStages || []).some((t) => t.stage === 'build')) return deny('No ticket is in the build stage. Source changes start only after the plan has passed its gates and approval.');
    return ALLOW;
  }
  if (r.startsWith('vault/')) {
    if (/^vault\/orgs\/[^/]+\/facts\//.test(r) || /^vault\/orgs\/[^/]+\/(maps|objects|_index\.json|drift)/.test(r)) return deny('Org Brain facts are generated from metadata by "orgtomo brain". They are never written by hand.');
    if (/^vault\/orgs\/[^/]+\/business\/processes\//.test(r)) return agent === 'cartographer' ? ALLOW : deny('Only the Cartographer writes process notes.');
    if (/^vault\/orgs\/[^/]+\/business\//.test(r)) return deny('The business overview, domain pages and question list are generated by "orgtomo discover". They are never written by hand.');
    if (/^vault\/orgs\/[^/]+\/understanding\//.test(r)) return agent === 'cartographer' ? ALLOW : deny('Only the Cartographer writes understanding notes.');
    if (/^vault\/(learning|people|meetings|decisions|conventions)\//.test(r) || /^vault\/(Home|log)\.md$/.test(r)) {
      return deny('This part of the vault is written by the engine. Use the matching orgtomo command (learn, people, meetings).');
    }
    const m = /^vault\/tickets\/([^/]+)\/(.+)$/.exec(r);
    if (m) {
      const rest = m[2];
      const isOutput = /\.(md|json)$/.test(rest);
      const name = rest.replace(/\.(md|json)$/, '');
      const stage = isOutput && (ctx.stages || []).find((x) => x.output && (name === x.output || name.startsWith(`${x.output}-`)));
      if (stage) {
        if (stage.owner !== agent) return deny(`"${rest}" belongs to the ${stage.owner}. You are "${agent}".`);
        return ALLOW;
      }
      const support = { '00-baseline': 'baseline', '09-retro': 'coach' };
      for (const [prefix, owner] of Object.entries(support)) if (rest.startsWith(prefix)) return owner === agent ? ALLOW : deny(`"${rest}" belongs to the ${owner}.`);
      if (/^(status|verify-|escalation|updates|context-pack|requirement|qa-matrix|qa-coverage-|qa-manifest-|platform-findings)/.test(rest) || rest.startsWith('07-deploy-pack/') || rest.startsWith('drafts/') || /^(0\d-[A-Za-z0-9_-]+|story)\.html$/.test(rest)) return deny(`"${rest}" is written by the engine.`);
      return ALLOW; // work files: scripts, notes, screenshots
    }
    return deny('Agents write in the vault only inside a ticket folder or (Cartographer) understanding notes.');
  }
  return ALLOW;
}
