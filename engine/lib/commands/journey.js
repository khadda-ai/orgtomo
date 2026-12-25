// orgtomo journey list | show | validate | run | resume | runs | sessions | heal | export | login
import path from 'node:path';
import * as J from '../browser/index.js';
import { expectedIdentity } from '../browser/session.js';
import { loadTicket } from '../ticket.js';
import { org as getOrg, isProduction } from '../config.js';
import { exists, listFiles, fail } from '../util.js';

const text = (v) => (v === undefined || v === true ? undefined : String(v));
const RUNNERS = ['tester', 'reproducer', 'lead'];
/** --param name=value, as often as needed. */
function params(items) {
  const out = {};
  for (const item of items) { const at = String(item).indexOf('='); if (at < 1) fail(`--param takes name=value (got "${item}").`, 'BAD_PARAMS'); out[String(item).slice(0, at)] = String(item).slice(at + 1); }
  return out;
}
async function driverFor(root, cfg) {
  const driver = await J.loadDriver(root, cfg);
  if (typeof driver.ready === 'function') await driver.ready(); // say "not installed" before a run is started, not in the middle of one
  return driver;
}
const outline = (p) => ({
  id: p.id, version: p.version, title: p.title, digest: p.digest, origin: p.origin, ...(p.heal ? { repaired_from_version: p.healed_from, repair: p.heal } : {}), registered_at: p.registered_at,
  changes_the_org: p.body.mutates, persona: p.body.persona || null, parameters: Object.fromEntries(Object.entries(p.body.params || {}).map(([k, v]) => [k, v.type])),
  steps: p.body.steps.map((s) => ({ id: s.id, action: s.action, ...(s.locator ? { control: J.describe(s.locator) } : {}), ...(s.key ? { key: s.key } : {}), ...(s.effect ? { changes_the_org: true, safe_to_repeat: s.effect.idempotent === true, observed_by: Object.keys(s.effect.observe).join(', ') } : {}) })),
  reads_back: `${p.body.readback.object} ${p.body.readback.id}: ${p.body.readback.fields.join(', ')}`, assertions: p.body.assertions, related: p.body.related || [], requires: p.body.requires || [],
});

/** @param {{root: string, cfg: object, sub: string, pos: string[], opt: object, actor: string|null, need: Function, list: Function, requireHuman: Function, readInput: Function}} ctx */
export default async function journey({ root, cfg, sub, pos, opt, actor, need, list, requireHuman, readInput }) {
  if (!sub || sub === 'list') {
    const pinned = J.listJourneys(root);
    const dir = path.join(root, 'journeys');
    const files = exists(dir) ? listFiles(dir).filter((f) => f.endsWith('.json')).map((f) => `journeys/${f}`) : [];
    return { pinned: pinned.map(({ id, version, title, origin, steps, effects, mutates, persona }) => ({ id, version, title, origin, steps, changes_the_org: mutates, effects, persona })), files, note: 'A journey is pinned the first time it is run. "files" are journey files in the journeys folder of this workspace.' };
  }
  if (sub === 'show') return outline(J.getJourney(root, need(pos[0], 'journey id'), text(opt.version)) || fail(`No journey "${pos[0]}" is pinned in this workspace.`, 'NO_JOURNEY'));
  if (sub === 'validate') {
    const j = J.readJourneyFile(root, need(pos[0], 'journey file'));
    const problems = J.journeyProblems(j);
    if (problems.length) return { ok: false, problems };
    return { ok: true, id: j.id, version: j.version, digest: J.digestOf(j), steps: j.steps.length, changes_the_org: j.steps.filter((s) => s.effect).map((s) => s.id), next: `orgtomo journey run ${pos[0]} --ticket <KEY> --org <org>${j.persona ? ` --as ${j.persona}` : ''}${Object.keys(j.params || {}).map((p) => ` --param ${p}=<value>`).join('')}` };
  }
  if (sub === 'run') {
    if (actor && !RUNNERS.includes(actor)) fail('A journey is run by the Tester, the Reproducer, the Lead or a person. Whoever built the change does not check it.', 'WRONG_ACTOR');
    const what = need(pos[0], 'journey file or id');
    const key = need(text(opt.ticket), '--ticket <KEY>');
    loadTicket(root, key);
    const orgName = need(text(opt.org), '--org <org>');
    if (isProduction(getOrg(cfg, orgName))) fail('Orgtomo never opens production in a browser.', 'PRODUCTION');
    const file = /\.json$/i.test(what) && exists(path.resolve(root, what));
    const def = file ? J.readJourneyFile(root, what) : what;
    if (file) J.assertJourney(def);
    return J.runJourney(root, cfg, { journey: def, version: text(opt.version), org: orgName, persona: text(opt.as) || null, key, actor, params: params(list(opt.param)), driver: await driverFor(root, cfg) });
  }
  if (sub === 'resume') {
    if (actor && !RUNNERS.includes(actor)) fail('A journey is resumed by the Tester, the Reproducer, the Lead or a person.', 'WRONG_ACTOR');
    return J.resumeJourney(root, cfg, { run: need(pos[0], 'run id'), actor, driver: await driverFor(root, cfg) });
  }
  if (sub === 'runs') return J.listRuns(root, { ticket: text(opt.ticket), state: text(opt.state) });
  if (sub === 'sessions') return { sessions: J.listSessions(root), waiting_for_login: J.pausedJobs(root), note: 'Each org and test user has its own browser profile. One session uses a profile at a time. A job that waits for a login holds up only itself.' };
  if (sub === 'heal') {
    const proposal = readInput();
    return (({ id, version, digest, healed_from, heal }) => ({ journey: id, version, digest, repaired_from_version: healed_from, repair: heal, note: 'Only locators changed. Everything that decides pass or fail is the same as before. A run of this version says on its receipt that it was repaired.' }))(J.applyHeal(root, { ...proposal, journey: need(pos[0], 'journey id') }, { by: actor }));
  }
  if (sub === 'export') return J.exportRun(root, cfg, need(pos[0], 'run id'), { trace: text(opt.trace) || null, images: list(opt.image).map(String) });
  if (sub === 'login') {
    requireHuman('orgtomo journey login');
    const orgName = need(pos[0], 'org');
    const o = getOrg(cfg, orgName);
    if (isProduction(o)) fail('Orgtomo never opens production in a browser.', 'PRODUCTION');
    const persona = text(opt.as) || null;
    const driver = await driverFor(root, cfg);
    if (typeof driver.humanLogin !== 'function') fail('This browser driver cannot open a window for a person. Sign in with your own tool in the profile folder shown by: orgtomo journey sessions', 'NO_BROWSER');
    const who = expectedIdentity(root, cfg, orgName, persona);
    const identity = J.ensureIdentity(root, { org: orgName, persona, orgId: who.expected.org_id, principal: who.expected.principal });
    await driver.humanLogin({ profileDir: identity.dir, url: `https://${String(o.host).replace(/^https?:\/\//, '').replace(/\/.*$/, '')}/` });
    const confirmed = J.pausedJobs(root).filter((j) => j.org === orgName && (j.persona || null) === persona).map((j) => J.markSignedIn(root, j.job, { source: 'terminal' }).job);
    return { org: orgName, persona, window_closed: true, confirmed_jobs: confirmed, next: confirmed.length ? 'Resume each job: orgtomo journey resume <run id> (see: orgtomo journey sessions). The engine checks first that the browser is signed in to this org as this user.' : 'No job was waiting for this login.' };
  }
  return fail('Use: orgtomo journey list | show <id> | validate <file> | run <file or id> --ticket <KEY> --org <org> [--as <persona>] [--param name=value] | resume <run id> | runs | sessions | heal <id> --file <repair.json> | export <run id> | login <org>');
}
journey.summary = 'Replayable browser journeys: validate, run in an isolated checked session, resume after a login, and see sessions and paused jobs.';
