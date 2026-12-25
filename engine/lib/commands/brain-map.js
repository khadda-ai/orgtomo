// Questions about the org map that came with 0.4. Each one is a two-word command:
//   orgtomo brain explain | consumers | trace | access | behaviour | semantics | versions | freshness | timeline
// and two commands of 0.3 that now keep the experimental dependency witness switched off unless asked for:
//   orgtomo brain sync | witness
// The org can be left out in every one of them; the org a ticket works from is used then.
import path from 'node:path';
import * as O from '../org.js';
import * as B from '../brain.js';
import { org as getOrg } from '../config.js';
import { loadTicket } from '../ticket.js';
import { addEvidence } from '../evidence.js';
import { explain, consumers, trace } from '../graph/explain.js';
import { fieldAccess, groupAccess } from '../graph/access.js';
import { behaviour } from '../graph/behaviour.js';
import { describeSemantics } from '../graph/semantics.js';
import { freshness, timeline, flowVersions, discover, currentSnapshot } from '../snapshots.js';
import { fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));
/** The words after the command, with the org taken out when the first word is one. */
function words({ root, cfg, sub, pos }) {
  const args = [sub, ...pos].filter((x) => x !== undefined);
  const orgName = args[0] && Object.hasOwn(cfg.orgs.orgs || {}, args[0]) ? args.shift() : B.packOrg(root, cfg);
  return { orgName, args };
}
/** Store an answer as evidence of a ticket when --ticket is given. */
function withEvidence(ctx, orgName, kind, summary, answer) {
  const key = text(ctx.opt.ticket);
  if (!key) return answer;
  loadTicket(ctx.root, key);
  return { evidence: addEvidence(ctx.root, key, { kind, org: orgName, actor: ctx.actor, command: ctx.argv.join(' '), summary, payload: answer }).id, ...answer };
}

export function explainCmd(ctx) {
  const { orgName, args } = words(ctx);
  const a = explain(ctx.root, orgName, ctx.need(args[0], 'the component that acts (Type:Name)'), ctx.need(args[1], 'the component it acts on (Type:Name)'), { snapshot: text(ctx.opt.snapshot) });
  return withEvidence(ctx, orgName, 'brain', `${a.src} and ${a.dst}: ${a.semantic} (org map of ${orgName})`, a);
}
explainCmd.summary = 'What one component does with another, by exact label, or the honest reason there is no link.';

export function consumersCmd(ctx) {
  const { orgName, args } = words(ctx);
  const a = consumers(ctx.root, orgName, ctx.need(args[0], 'component (Type:Name)'), { snapshot: text(ctx.opt.snapshot), limit: Number(ctx.opt.limit) || undefined, offset: Number(ctx.opt.offset) || 0 });
  return withEvidence(ctx, orgName, 'brain', `${a.total} component(s) use ${a.ref}; ${a.not_running.length} more only in a version that does not run${a.truncated ? `; this is the first ${a.read} of ${a.held} link(s), read on with --offset` : ''}`, a);
}
consumersCmd.summary = 'Who uses a component, grouped by label, with what does not run kept apart and where the map could not look.';

export function traceCmd(ctx) {
  const { orgName, args } = words(ctx);
  const kinds = text(ctx.opt.kind)?.split(',').map((k) => k.trim()).filter(Boolean);
  return trace(ctx.root, orgName, ctx.need(args[0], 'component (Type:Name)'), { kinds, depth: Number(ctx.opt.depth) || undefined, snapshot: text(ctx.opt.snapshot) });
}
traceCmd.summary = 'Follow calls from a component; a walk that comes back to where it was stops and says so.';

export function accessCmd(ctx) {
  const { orgName, args } = words(ctx);
  const field = ctx.need(args[0], 'the field (Object.Field)');
  const action = text(ctx.opt.action) || 'read';
  const groups = ctx.list(ctx.opt.group).map(String);
  const sets = ctx.list(ctx.opt['permission-set']).map(String);
  const profile = text(ctx.opt.profile);
  const snapshot = text(ctx.opt.snapshot);
  if (text(ctx.opt.persona)) return fieldAccess(ctx.root, ctx.cfg, orgName, { field, action, persona: text(ctx.opt.persona), snapshot });
  if (groups.length === 1 && !sets.length && !profile) return groupAccess(ctx.root, orgName, { group: groups[0], field, action, snapshot });
  if (!groups.length && !sets.length && !profile) fail('Say whose access: --persona <name> (orgs.yaml: personas), or --profile, --permission-set and --group.');
  return fieldAccess(ctx.root, ctx.cfg, orgName, { field, action, snapshot, persona: { name: 'as described', profile: profile || null, permission_sets: sets, permission_set_groups: groups, assignments: ctx.opt.complete ? 'complete' : 'partial' } });
}
accessCmd.summary = 'May a persona read or edit a field, as far as the retrieved grants show: ALLOW, DENY, CHECK_OTHER_GRANTS, UNKNOWN or HOLD.';

export function behaviourCmd(ctx) {
  const { orgName, args } = words(ctx);
  const a = behaviour(ctx.root, ctx.cfg, orgName, { object: ctx.need(args[0], 'object'), event: args[1] || 'update', run: text(ctx.opt.run) || null, ticket: text(ctx.opt.steps) || null, snapshot: text(ctx.opt.snapshot) });
  return withEvidence(ctx, orgName, 'brain', `Save of ${a.object} (${a.event}): ${a.may_run.length} may run, ${a.ran.length} observed${a.run ? ` in run ${a.run}` : ''}, ${a.failed_assertions.length} failed assertion(s)`, a);
}
behaviourCmd.summary = 'A save of an object in three separate answers: what may run, what was observed running, which assertion failed.';

export function semanticsCmd() { return describeSemantics(); }
semanticsCmd.summary = 'The vocabulary of labels the org map uses, each with its meaning.';
semanticsCmd.noConfig = true;

export function versionsCmd(ctx) {
  const { orgName, args } = words(ctx);
  if (!currentSnapshot(ctx.root, orgName)) fail(`No snapshot of "${orgName}" yet, so no flow versions are known. Take one: orgtomo snapshot refresh ${orgName}`, 'NO_SNAPSHOT');
  const snapshot = text(ctx.opt.snapshot);
  if (args[0]) return flowVersions(ctx.root, orgName, args[0], { snapshot }) || fail(`The snapshot of "${orgName}" holds no flow called ${args[0]}.`, 'NOT_IN_SNAPSHOT');
  const all = flowVersions(ctx.root, orgName, null, { snapshot });
  return { org: orgName, flows: all.length, latest_is_not_active: all.filter((f) => f.active && !f.latest_is_active).map((f) => f.flow), no_active_version: all.filter((f) => !f.active).map((f) => f.flow), active_body_unknown: all.filter((f) => f.active?.body === 'unknown').map((f) => f.flow), items: all.slice(0, Math.min(Number(ctx.opt.limit) || 50, 500)) };
}
versionsCmd.summary = 'The active and the latest version of each flow as the current snapshot saw them: ids, numbers, times and whether the body is known.';

export function freshnessCmd(ctx) {
  const { orgName, args } = words(ctx);
  if (!args.length) fail('Name at least one component (Type:Name).');
  const a = freshness(ctx.root, ctx.cfg, orgName, args);
  return withEvidence(ctx, orgName, 'snapshot', `Freshness of ${args.length} component(s) of ${orgName}: ${a.items.filter((i) => i.semantic).length} with a warning`, a);
}
freshnessCmd.summary = 'How far a component can be trusted now: local match, parity with the org, when the org was last checked, active flow version, and why it may be out of date.';

export function timelineCmd(ctx) {
  const { orgName, args } = words(ctx);
  return timeline(ctx.root, orgName, ctx.need(args[0], 'a component (Type:Name) or a run id'), { limit: Number(ctx.opt.limit) || undefined });
}
timelineCmd.summary = 'What happened to a component or in a run: structural events and observed events, on two separate tracks.';

/** Retrieve the metadata the local map is built from, type by type, into source/<org> (as in 0.3). */
function retrieveSource(root, cfg, orgName) {
  const o = getOrg(cfg, orgName);
  const dir = path.join(root, cfg.pipeline.source_dir || 'source', o.name);
  const types = [...(cfg.pipeline.brain?.types || []), ...(cfg.pipeline.brain?.standard_objects || []).map((x) => `CustomObject:${x}`)];
  const namedOnes = types.filter((t) => t.includes(':'));
  const groups = [...types.filter((t) => !t.includes(':')).map((t) => [t]), ...(namedOnes.length ? [namedOnes] : [])];
  let files = 0;
  const notRetrieved = [];
  for (const g of groups) {
    const r = O.orgCall(root, cfg, o.name, 'retrieve', ['project', 'retrieve', 'start', '--target-org', o.alias, ...g.flatMap((t) => ['--metadata', t]), '--wait', '60'], { cwd: dir });
    if (r.ok) files += (r.result?.files || []).length;
    else notRetrieved.push({ types: g.length > 3 ? `${g.slice(0, 3).join(', ')} and ${g.length - 3} more` : g.join(', '), why: String(r.message).slice(0, 240) });
  }
  if (groups.length && notRetrieved.length === groups.length) fail(`Retrieve from "${o.name}" failed: ${notRetrieved[0].why}`, 'SF_ERROR');
  return { files, not_retrieved: notRetrieved.length ? notRetrieved : undefined };
}

export function syncCmd(ctx) {
  const { root, cfg, opt } = ctx;
  const one = (name) => {
    const got = retrieveSource(root, cfg, name);
    let witness;
    // --dependencies asks for the experimental dependency witness by name; otherwise pipeline.yaml decides (default: off)
    try { witness = discover(root, cfg, name, opt.dependencies ? { dependencies: true } : {}); } catch (e) { witness = { skipped: `the org did not answer: ${e.message}` }; }
    return { retrieved: got.files, not_retrieved: got.not_retrieved, witness, ...B.buildBrain(root, cfg, name) };
  };
  const args = [ctx.sub, ...ctx.pos].filter((x) => x !== undefined);
  // --all: every org except production. Production is read only when you name it yourself.
  if (opt.all) return Object.entries(cfg.orgs.orgs).filter(([, o]) => o.role !== 'production').map(([name]) => { try { return one(name); } catch (e) { return { org: name, error: e.message }; } });
  return one(args[0] || cfg.pipeline.brain_base);
}
syncCmd.summary = 'Retrieve an org into its source folder, ask which flow versions are active, build the map. The dependency witness stays off unless asked for.';

export function witnessCmd(ctx) {
  const { orgName } = words(ctx);
  const r = discover(ctx.root, ctx.cfg, orgName, ctx.opt.dependencies ? { dependencies: true } : {});
  return { org: orgName, ...r, next: `orgtomo brain build ${orgName}` };
}
witnessCmd.summary = 'Ask the org (read-only) which flow versions are active; with --dependencies also for its own dependency data (experimental).';
