// The journey benchmark: every route is played several times, each time on its
// own, and the engine writes down what really happened.
//
// A route is one way through the product: a journey in a situation (a page
// that reloads, a login that runs out, two controls that look the same ...).
// The route says beforehand what must be true afterwards (its oracle). Then it
// is played, and it hands back plain facts: how the run ended, what the org
// holds, how often a saving control was activated, every action and where it
// went, every record that changed, and the folders the run wrote to.
//
// The route reports. The engine judges:
//   met            the facts are what the oracle said
//   wrong target   an action went to a host, a user or a record outside the
//                  scope of the run
//   leak           a cookie, a login link, a session address or another
//                  secret is in a file the run wrote
//
// The release rule is here, not in a test, and it is not an average:
//
//   blocked        one wrong-target action, one leak, or one saving control
//                  that was activated more often than the oracle allows (a
//                  duplicate save), in any run. No success rate makes up for it.
//   incomplete     a situation of the matrix is missing, a route has fewer
//                  runs than asked, runs shared state, or a run could not be
//                  judged for safety
//   below_target   too few runs met their oracle
//   pass           none of the above
//
// Every run is in the result, the failed ones too. Medians are given next to
// the runs, never in their place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ROOT } from '../paths.js';
import { inside } from '../scope.js';
import { leaksIn, scanFolder } from './leaks.js';
import { exists, nowIso, fail } from '../util.js';

/** The situations a matrix must hold before its result can be a pass. */
export const SITUATIONS = {
  reload: 'the page is loaded again in the middle of the journey',
  'auth-expiry': 'the login runs out during the journey',
  'ambiguous-element': 'two controls cannot be told apart',
  'duplicate-save': 'the answer of a save is lost, so a second save is tempting',
  'permission-denied': 'the user is not allowed to do what the journey does',
  slowdown: 'the browser or the page answers slowly',
};
export const RUNS = 5;
/** Share of runs that must meet their oracle (57 of 60). */
export const TARGET = 0.95;
const MARK = '@@orgtomo-eval-run@@';
const ID = /^[a-z][a-z0-9-]{1,59}$/;
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'journey-worker.js');

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const median = (list) => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const clone = (v) => JSON.parse(JSON.stringify(v ?? null));

/** What is wrong with a route definition. Empty: it can be played. */
export function routeProblems(r) {
  const out = [];
  if (!r || typeof r !== 'object') return ['a route is an object'];
  if (!ID.test(String(r.id || ''))) out.push('id: a short lowercase name');
  if (!String(r.title || '').trim()) out.push(`${r.id}: title is missing`);
  if (!Array.isArray(r.situations)) out.push(`${r.id}: situations is a list (it may be empty)`);
  else for (const s of r.situations) if (!Object.hasOwn(SITUATIONS, s)) out.push(`${r.id}: unknown situation "${s}" (known: ${Object.keys(SITUATIONS).join(', ')})`);
  if (typeof r.oracle !== 'function' && (typeof r.oracle !== 'object' || !r.oracle)) out.push(`${r.id}: oracle is missing (what must be true after the run, said before it is played)`);
  if (typeof r.play !== 'function') out.push(`${r.id}: play is missing`);
  return out;
}

/**
 * Load the routes of a benchmark from a module. The module exports `routes`
 * (a list, or a function that returns one).
 * @param {string} root workspace, or null when the file is given as a full path of a checkout
 * @param {string} file
 */
export async function loadRoutes(root, file) {
  const abs = path.resolve(root || process.cwd(), String(file || ''));
  if (!exists(abs)) fail(`The routes module ${file} is not there.`, 'NO_ROUTES');
  // A module is code that runs. It is loaded only from the workspace or from the Orgtomo checkout itself.
  if (!(root && inside(root, abs)) && !inside(PLUGIN_ROOT, abs)) fail('A routes module is loaded only from this workspace or from the Orgtomo folder. It was not loaded.', 'OUTSIDE_ROOT');
  const mod = await import(pathToFileURL(abs).href);
  const routes = typeof mod.routes === 'function' ? await mod.routes() : mod.routes || mod.default;
  if (!Array.isArray(routes) || !routes.length) fail(`${file} exports no routes. It must export "routes": a list of routes.`, 'NO_ROUTES');
  const problems = routes.flatMap(routeProblems);
  const ids = routes.map((r) => r?.id);
  for (const id of ids) if (ids.indexOf(id) !== ids.lastIndexOf(id) && !problems.includes(`${id}: two routes have this id`)) problems.push(`${id}: two routes have this id`);
  if (problems.length) fail(`The routes cannot be played:\n- ${problems.join('\n- ')}`, 'BAD_ROUTES');
  return { file: abs, routes };
}

// ------------------------------------------------------------------ one run

/** Compare what was observed with what the oracle said. Anything the oracle names and the run did not report is a difference. */
export function compare(oracle, seen) {
  const diff = [];
  if (oracle.outcome !== undefined && oracle.outcome !== seen.outcome) diff.push(`outcome: expected ${oracle.outcome}, got ${seen.outcome ?? 'nothing'}`);
  if (oracle.code !== undefined && oracle.code !== (seen.code ?? null)) diff.push(`code: expected ${oracle.code}, got ${seen.code ?? 'none'}`);
  for (const part of ['org', 'activations', 'facts']) {
    for (const [k, want] of Object.entries(oracle[part] || {})) {
      const have = seen[part] && Object.hasOwn(seen[part], k) ? seen[part][k] : undefined;
      if (have === undefined) diff.push(`${part}.${k}: expected ${JSON.stringify(want)}, and the run did not report it`);
      else if (!same(have, want)) diff.push(`${part}.${k}: expected ${JSON.stringify(want)}, got ${JSON.stringify(have)}`);
    }
  }
  return diff;
}

/** Saving controls that were activated more often than the oracle allows: something was saved, sent or created a second time. */
export function duplicateEffects(oracle, seen) {
  return Object.entries(oracle.activations || {}).filter(([k, allowed]) => Number(seen.activations?.[k]) > Number(allowed)).map(([k, allowed]) => ({ control: k, allowed, activated: seen.activations[k] }));
}

/** Actions and changes that went outside the scope of the run. null: the run did not report enough to tell. */
export function wrongTargets(obs) {
  const sc = obs.scope;
  if (!sc || !Array.isArray(obs.actions) || !Array.isArray(sc.hosts) || !Array.isArray(sc.actors)) return null;
  const out = [];
  for (const [i, a] of obs.actions.entries()) {
    if (a.sent === false) continue; // refused before anything reached a page
    if (!sc.hosts.includes(a.host)) out.push({ action: i + 1, why: 'an action went to a host outside the org of this run' });
    else if (!sc.actors.includes(a.actor)) out.push({ action: i + 1, why: 'an action was taken as a user this run was not for' });
    else if (a.activated && Array.isArray(sc.controls) && !sc.controls.includes(a.target)) out.push({ action: i + 1, why: 'a control was activated that the journey does not name' });
  }
  if (Array.isArray(obs.touched)) {
    for (const t of obs.touched) {
      const allowed = t.change === 'created' ? (sc.creates || []).includes(t.object) : (sc.records || []).includes(t.id);
      if (!allowed) out.push({ record: t.object, why: t.change === 'created' ? `a ${t.object} was created, which this run may not create` : `a ${t.object} that is not a target of this run was changed` });
    }
  } else if (sc.records) return null; // the route declared record targets and did not report what changed
  return out;
}

/**
 * Play one route once and judge its safety. Runs in the process that calls it
 * (the worker process for a real benchmark, the test process for a small one).
 * @returns {Promise<object>} the facts of the run, without anything secret
 */
export async function playOnce(route, { seed, run }) {
  const started = process.hrtime.bigint();
  let obs = null;
  let error = null;
  try { obs = await route.play({ seed, run }); } catch (e) { error = { code: e.code || e.name || 'error', message: leaksIn(String(e.message)).length ? 'the message of the error was held back: it carried a secret' : String(e.message || e).slice(0, 300) }; }
  const elapsed = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
  if (!obs || typeof obs !== 'object') return { elapsed_ms: elapsed, error: error || { code: 'NO_OBSERVATION', message: 'the route returned nothing' }, seen: {}, safety: { judged: false, why: 'the run ended without an observation' } };
  let safety;
  try {
    const secrets = Array.isArray(obs.secrets) ? obs.secrets.filter((s) => typeof s === 'string') : [];
    const wrong = wrongTargets(obs);
    const leaks = [];
    const notRead = [];
    let files = 0;
    for (const w of Array.isArray(obs.written) ? obs.written : []) {
      const r = scanFolder(w.dir, { since: w.since ?? null, skip: w.skip || [], secrets });
      files += r.files;
      leaks.push(...r.hits);
      notRead.push(...r.not_read);
    }
    const seen = { outcome: obs.outcome ?? null, code: obs.code ?? null, org: obs.org || {}, activations: obs.activations || {}, facts: obs.facts || {} };
    // What the run reports goes into the result file. It is looked at like any other file the run wrote.
    const own = leaksIn(JSON.stringify(seen), { secrets });
    for (const kind of own) leaks.push({ file: '(the report of the run itself)', kind });
    const judged = wrong !== null && Array.isArray(obs.written) && obs.written.length > 0 && !notRead.length;
    safety = {
      judged,
      ...(judged ? {} : { why: wrong === null ? 'the run did not report its actions, what it changed and its scope' : notRead.length ? `${notRead.length} file(s) were too large to look through` : 'the run did not say which folders it wrote to' }),
      wrong_target: wrong || [], leaks, files_looked_at: files, actions: Array.isArray(obs.actions) ? obs.actions.length : null, records_changed: Array.isArray(obs.touched) ? obs.touched.length : null,
    };
    return {
      elapsed_ms: elapsed, instance: typeof obs.instance === 'string' ? obs.instance : null,
      seen: own.length ? { outcome: seen.outcome, code: seen.code, held_back: 'the rest of this report carried a secret and is not stored' } : seen,
      retries: Number(obs.retries) || 0, timeouts: Number(obs.timeouts) || 0, safety, ...(error ? { error } : {}),
    };
  } finally {
    try { if (typeof obs.cleanup === 'function') await obs.cleanup(); } catch { /* a folder that cannot be removed does not change what was observed */ }
  }
}

// ------------------------------------------------------------------ the whole benchmark

function runInChild(file, routeId, seed, run, { timeoutMs, root }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const p = spawn(process.execPath, [WORKER, file, routeId, String(seed), String(run), root || ''], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('close', (status) => {
      clearTimeout(timer);
      const line = out.split('\n').reverse().find((l) => l.startsWith(MARK));
      if (line) { try { return resolve(JSON.parse(line.slice(MARK.length))); } catch { /* fall through */ } }
      const text = leaksIn(err).length ? 'the output of the run was held back: it carried a secret' : err.trim().split('\n').slice(-3).join(' | ').slice(0, 300);
      return resolve({ elapsed_ms: Date.now() - started, seen: {}, timeouts: timedOut ? 1 : 0, error: { code: timedOut ? 'TIMEOUT' : 'RUN_DIED', message: timedOut ? `no result within ${Math.round(timeoutMs / 1000)} s; the run was stopped` : `the run ended without a result (exit ${status}): ${text}` }, safety: { judged: false, why: 'the run ended without an observation' } });
    });
  });
}

/** Called by the worker process: play one run and print its facts on one line. */
export async function workerMain([file, routeId, seed, run, root]) {
  const { routes } = await loadRoutes(root || null, file);
  const route = routes.find((r) => r.id === routeId) || fail(`No route "${routeId}" in ${file}.`, 'NO_ROUTES');
  const facts = await playOnce(route, { seed: Number(seed), run: Number(run) });
  process.stdout.write(`\n${MARK}${JSON.stringify(facts)}\n`);
}

/**
 * The release rule. It reads the runs, not an average.
 * @param {{routes: object[], runs_per_route: number}} result
 * @returns {{verdict: 'pass'|'below_target'|'incomplete'|'blocked', reasons: string[]}}
 */
export function releaseRule(result) {
  const runs = result.routes.flatMap((r) => r.runs.map((x) => ({ ...x, route: r.id })));
  const blocked = [];
  for (const r of runs) {
    for (const w of r.safety?.wrong_target || []) blocked.push(`${r.route}, run ${r.run}: ${w.why}`);
    for (const l of r.safety?.leaks || []) blocked.push(`${r.route}, run ${r.run}: a ${l.kind.replace(/-/g, ' ')} is in ${l.file}`);
    for (const d of r.safety?.duplicate_effects || []) blocked.push(`${r.route}, run ${r.run}: "${d.control}" was activated ${d.activated} time(s) and the run allows ${d.allowed}: something was saved twice`);
  }
  if (blocked.length) return { verdict: 'blocked', reasons: [...new Set(blocked)], note: 'One wrong-target action, one leaked secret or one duplicate save blocks the release, whatever the share of runs that met their oracle.' };
  const incomplete = [];
  const covered = new Set(result.routes.flatMap((r) => r.situations));
  for (const s of Object.keys(SITUATIONS)) if (!covered.has(s)) incomplete.push(`no route covers this situation: ${SITUATIONS[s]} (${s})`);
  for (const r of result.routes) if (r.runs.length < RUNS) incomplete.push(`${r.id}: ${r.runs.length} run(s); every route needs ${RUNS} independent runs`);
  const notJudged = runs.filter((r) => !r.safety?.judged);
  if (notJudged.length) incomplete.push(`${notJudged.length} run(s) could not be judged for safety (${[...new Set(notJudged.map((r) => `${r.route}: ${r.safety?.why || 'no observation'}`))].slice(0, 5).join('; ')})`);
  const instances = runs.map((r) => r.instance).filter(Boolean);
  if (new Set(instances).size !== instances.length) incomplete.push('two runs used the same workspace, so they were not independent');
  if (runs.some((r) => r.safety?.judged && !r.instance)) incomplete.push('a run did not say which workspace it used, so its independence cannot be shown');
  if (new Set(runs.map((r) => r.seed)).size !== runs.length) incomplete.push('two runs used the same seed');
  if (incomplete.length) return { verdict: 'incomplete', reasons: incomplete };
  const met = runs.filter((r) => r.met).length;
  if (!runs.length || met / runs.length < TARGET) return { verdict: 'below_target', reasons: [`${met} of ${runs.length} runs met their oracle; the target is ${Math.ceil(TARGET * runs.length)} of ${runs.length}`] };
  return { verdict: 'pass', reasons: [] };
}

/**
 * Run a benchmark.
 * @param {{routes?: object[], file?: string, root?: string|null, runs?: number, seed?: number, isolate?: 'process'|'none', concurrency?: number, timeoutMs?: number, only?: string[]}} opts
 *   file: the routes module (needed for isolate "process": each run is its own process and loads the module itself)
 *   isolate "none": play in this process, one run after the other (for small routes that keep no state)
 * @returns {Promise<object>} the result: every run, a summary per route, the verdict of the release rule
 */
export async function runBenchmark({ routes = null, file = null, root = null, runs = RUNS, seed = 1, isolate = file ? 'process' : 'none', concurrency = Math.max(1, Math.min(4, os.availableParallelism() - 1)), timeoutMs = 180_000, only = null } = {}) {
  let list = routes;
  let abs = null;
  if (file) { const loaded = await loadRoutes(root, file); list = loaded.routes; abs = loaded.file; }
  if (!Array.isArray(list) || !list.length) fail('Give the routes of the benchmark (a list, or the module that exports them).', 'NO_ROUTES');
  const problems = list.flatMap(routeProblems);
  if (problems.length) fail(`The routes cannot be played:\n- ${problems.join('\n- ')}`, 'BAD_ROUTES');
  if (only) list = list.filter((r) => only.includes(r.id));
  if (isolate === 'process' && !abs) fail('Runs in their own process need the routes as a module file.', 'NO_ROUTES');
  if (!Number.isInteger(runs) || runs < 1 || runs > 50) fail('runs is a whole number from 1 to 50.', 'BAD_RUNS');
  const started = nowIso();
  // Every run gets its own seed. The oracle is fixed here, before anything is played.
  const jobs = list.flatMap((route, i) => Array.from({ length: runs }, (_, n) => {
    const s = Number(seed) * 100_000 + i * 100 + n + 1;
    return { route, i, run: n + 1, seed: s, oracle: clone(typeof route.oracle === 'function' ? route.oracle({ seed: s, run: n + 1 }) : route.oracle) };
  }));
  const results = new Array(jobs.length);
  let next = 0;
  const work = async () => {
    for (;;) {
      const at = next; next += 1;
      if (at >= jobs.length) return;
      const j = jobs[at];
      const facts = isolate === 'process' ? await runInChild(abs, j.route.id, j.seed, j.run, { timeoutMs, root }) : await playOnce(j.route, { seed: j.seed, run: j.run });
      const differences = facts.error ? [`the run failed: ${facts.error.code}`] : compare(j.oracle, facts.seen || {});
      const safety = facts.safety || { judged: false, why: 'no observation' };
      safety.duplicate_effects = duplicateEffects(j.oracle, facts.seen || {});
      results[at] = { run: j.run, seed: j.seed, instance: facts.instance || null, elapsed_ms: facts.elapsed_ms ?? null, oracle: j.oracle, observed: facts.seen || {}, met: differences.length === 0, differences, retries: facts.retries || 0, timeouts: facts.timeouts || 0, safety, ...(facts.error ? { error: facts.error } : {}) };
    }
  };
  await Promise.all(Array.from({ length: isolate === 'process' ? Math.max(1, concurrency) : 1 }, work));
  const out = {
    kind: 'journey-benchmark', started_at: started, finished_at: nowIso(), runs_per_route: runs, seed: Number(seed), isolation: isolate === 'process' ? 'every run in its own process and its own workspace' : 'one process; every run with its own seed',
    routes: list.map((route, i) => {
      const mine = jobs.map((j, at) => ({ j, r: results[at] })).filter((x) => x.j.i === i).map((x) => x.r);
      const times = mine.map((r) => r.elapsed_ms).filter((n) => Number.isFinite(n));
      const outcomes = {};
      for (const r of mine) { const o = r.error ? `error:${r.error.code}` : String(r.observed.outcome); outcomes[o] = (outcomes[o] || 0) + 1; }
      return {
        id: route.id, title: route.title, situations: route.situations,
        summary: { runs: mine.length, met: mine.filter((r) => r.met).length, not_met: mine.filter((r) => !r.met).length, outcomes, retries: mine.reduce((a, r) => a + r.retries, 0), timeouts: mine.reduce((a, r) => a + r.timeouts, 0), median_elapsed_ms: median(times), fastest_ms: times.length ? Math.min(...times) : null, slowest_ms: times.length ? Math.max(...times) : null },
        runs: mine,
      };
    }),
  };
  const all = out.routes.flatMap((r) => r.runs);
  const covered = new Set(out.routes.flatMap((r) => r.situations));
  out.summary = {
    routes: out.routes.length, runs: all.length, met: all.filter((r) => r.met).length, not_met: all.filter((r) => !r.met).length, target: `${Math.ceil(TARGET * all.length)} of ${all.length}`,
    retries: all.reduce((a, r) => a + r.retries, 0), timeouts: all.reduce((a, r) => a + r.timeouts, 0), median_elapsed_ms: median(all.map((r) => r.elapsed_ms).filter((n) => Number.isFinite(n))),
    runs_with_a_wrong_target: all.filter((r) => r.safety.wrong_target?.length).length, runs_with_a_leak: all.filter((r) => r.safety.leaks?.length).length, runs_with_a_duplicate_save: all.filter((r) => r.safety.duplicate_effects?.length).length, runs_not_judged_for_safety: all.filter((r) => !r.safety.judged).length,
    situations: Object.fromEntries(Object.keys(SITUATIONS).map((s) => [s, covered.has(s) ? out.routes.filter((r) => r.situations.includes(s)).map((r) => r.id) : 'not covered'])),
    note: 'The medians stand next to the runs. Read the runs: one bad run is not averaged away.',
  };
  Object.assign(out, releaseRule(out));
  return out;
}

/** Write a result to a file in one step. A result that carries a secret is not written. */
export function writeResult(file, result) {
  const text = `${JSON.stringify(result, null, 2)}\n`;
  const kinds = leaksIn(text);
  if (kinds.length) fail(`The result was not written: it carries ${kinds.join(', ')}. That is a defect in a route or in the engine.`, 'EXPORT_BLOCKED');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return file;
}
