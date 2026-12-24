// orgtomo snapshot status | refresh | list | inventory | inbox | poll | change | deploy-job
// Snapshots are what the org itself said, kept as generations (see snapshots.js).
import { org as getOrg } from '../config.js';
import * as B from '../brain.js';
import { currentSnapshot, listSnapshots, inventory, refreshSnapshot, pollChanges, recordChange, listChanges, dirtyNow, deployJob, CHANGE_KINDS } from '../snapshots.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, need: Function, list: Function, requireHuman: Function}} ctx */
export default function snapshot({ root, cfg, sub, pos, opt, need, list, requireHuman }) {
  const args = [...pos];
  const orgName = args[0] && cfg.orgs.orgs?.[args[0]] ? args.shift() : null;
  const orgOr = () => orgName || B.packOrg(root, cfg);
  if (!sub || sub === 'status') {
    const one = (name) => {
      const s = currentSnapshot(root, name);
      const dirty = dirtyNow(root, name);
      if (!s) return { org: name, snapshot: null, note: `Never read into a snapshot. Take one: orgtomo snapshot refresh ${name}`, dirty: dirty.length };
      const inv = inventory(root, name);
      return { org: name, snapshot: s.id, seq: s.seq, mode: s.mode, api_version: s.api_version, observed_window: s.observed_window, verified_at: s.verified_at, counts: s.counts, complete: inv.complete, gaps: inv.gaps.slice(0, 20), dirty: dirty.length, dirty_examples: dirty.slice(0, 5) };
    };
    return orgName ? one(orgName) : Object.keys(cfg.orgs.orgs).map(one);
  }
  if (sub === 'refresh') return refreshSnapshot(root, cfg, getOrg(cfg, need(orgName || args[0], 'org')).name, { full: Boolean(opt.full) });
  if (sub === 'list') return listSnapshots(root, orgOr()).map(({ id, seq, status, mode, started_at, ended_at, verified_at, counts, reason }) => ({ id, seq, status, mode, started_at, ended_at, verified_at, counts, reason }));
  if (sub === 'inventory') return inventory(root, orgOr(), { snapshot: text(opt.snapshot) });
  if (sub === 'inbox') return { org: orgOr(), events: listChanges(root, orgOr(), { limit: Number(opt.limit) || 50 }), dirty: dirtyNow(root, orgOr()).slice(0, 200) };
  if (sub === 'poll') return pollChanges(root, cfg, getOrg(cfg, need(orgName || args[0], 'org')).name);
  if (sub === 'change') {
    const kind = need(text(opt.kind), `--kind <${CHANGE_KINDS.join('|')}>`);
    // "a person confirmed it" can only be said by a person
    if (kind === 'human_confirmed') requireHuman('orgtomo snapshot change --kind human_confirmed');
    return recordChange(root, cfg, getOrg(cfg, need(orgName, 'org')).name, { id: text(opt.id), kind, refs: [...list(opt.ref).map(String), ...args], clock: text(opt.clock), source: text(opt.source) || 'command line', payload: { ...(text(opt.note) ? { note: text(opt.note) } : {}), ...(text(opt.job) ? { job_id: text(opt.job) } : {}), ...(text(opt.status) ? { status: text(opt.status) } : {}), ...(text(opt.persona) ? { persona: text(opt.persona) } : {}) } });
  }
  if (sub === 'deploy-job') return deployJob(root, cfg, getOrg(cfg, need(orgName, 'org')).name, need(args[0], 'the job id (0Af...)'), { refs: list(opt.ref).map(String) });
  return fail('Use: orgtomo snapshot status [org] | refresh <org> [--full] | list [org] | inventory [org] | inbox [org] | poll <org> | change <org> --kind <kind> [--ref Type:Name] | deploy-job <org> <job id>');
}
snapshot.summary = 'What the org itself said, kept as generations: read it again, see what was covered, what changed and what is marked as possibly out of date.';
