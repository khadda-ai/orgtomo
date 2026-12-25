// Cross-reference rules of the repository, as plain functions, so that the
// self-check (scripts/check.mjs) and the tests use the same ones.

/**
 * Gates that nothing runs. A gate must be in the gate list of a stage, or name
 * in `used_by` the engine file that runs it (and that file must mention it).
 * @param {object[]} stages
 * @param {Record<string, {impl: string, used_by?: string}>} gates
 * @param {(file: string) => string|null} read returns the text of a repository file, or null
 */
export function orphanGates(stages, gates, read = () => null) {
  const used = new Set(stages.flatMap((s) => s.gates || []));
  const out = [];
  for (const [id, g] of Object.entries(gates)) {
    if (used.has(id)) continue;
    if (!g.used_by) { out.push(`gate "${id}" is in no stage and names no caller (used_by)`); continue; }
    const text = read(g.used_by);
    if (text === null) out.push(`gate "${id}": used_by "${g.used_by}" is not a file of the repository`);
    else if (!text.includes(g.impl) && !text.includes(`'${id}'`)) out.push(`gate "${id}": ${g.used_by} does not run it`);
  }
  return out;
}

/** Commands of the registry that the command reference does not describe, or that have no summary. */
export function commandProblems(commands, docsText) {
  const out = [];
  for (const [name, fn] of Object.entries(commands)) {
    if (typeof fn !== 'function') out.push(`command "${name}" is not a function`);
    if (!fn.summary) out.push(`command "${name}" has no summary`);
    if (!new RegExp(`orgtomo ${name}\\b`).test(docsText)) out.push(`command "${name}" is not described in docs/COMMANDS.md`);
  }
  return out;
}

/** The test script must be the runner that finds test files by rule, and no test file may sit where the rule does not look. */
export function testSetProblems(pkg, discovered, stray) {
  const out = [];
  if (!/\bnode scripts\/test\.mjs\b/.test(pkg.scripts?.test || '')) out.push('package.json: "test" must run scripts/test.mjs, which finds every test file');
  if (!discovered.length) out.push('no test files were found under tests/');
  for (const f of stray) out.push(`${f} looks like a test but would not be run (tests live in tests/ and end in .test.mjs)`);
  return out;
}

/** Tests that failed, each labelled: was it already failing in the recorded baseline, or is it new? A label never hides a failure. */
export function classifyFailures(failing, baseline) {
  const known = new Set((baseline?.failing || []).map((f) => f.name));
  return failing.map((name) => ({ name, label: known.has(name) ? 'PRE_EXISTING' : 'NEW' }));
}

/** Human actions of the registry that have no summary or that the command reference does not describe. */
export function humanActionProblems(actions, docsText) {
  const out = [];
  for (const [name, fn] of Object.entries(actions)) {
    if (typeof fn !== 'function') out.push(`human action "${name}" is not a function`);
    if (!fn.summary) out.push(`human action "${name}" has no summary`);
    if (!docsText.includes(`orgtomo human ${name}`)) out.push(`human action "${name}" is not described in docs/COMMANDS.md (orgtomo human ${name})`);
  }
  return out;
}
