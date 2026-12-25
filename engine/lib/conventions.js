// Positive conventions: what the code of this project must do, not only what
// it must not contain.
//
// "No System.debug" is a negative rule: code with no logging at all passes it.
// A positive rule says what has to be there: every catch block logs through
// the project's own logger or passes the error on; a log line carries no
// personal data; the log is written once, at the edge of the transaction; work
// that leaves the transaction carries the correlation id; a component uses the
// project's client logger.
//
// conventions.yaml (all of it is the project's to set; nothing is on by default):
//
//   logging:
//     apex: { error: [Logger.error], persist: [Logger.saveLog], persist_in: [trigger, aura, invocable, rest, queueable, batch, schedulable],
//             correlation: [Logger.setCorrelationId], forbidden: [System.debug], sensitive: ["*email*", "*phone*", "password", "token"] }
//     lwc:  { import: "c/logger", forbidden: [console.log, console.error] }
//   rules:
//     - id: apex-catch-logs
//       applies_to: { types: [ApexClass, ApexTrigger] }
//       require: logged-catch
//       proof: static
//       owner: platform team
//       exceptions: [{ component: "ApexClass:OldThing", reason: "rewritten next quarter", expires: "2027-06-30" }]
//
// A rule has: what it applies to, the outcome it requires, the alternatives it
// refuses, the kind of proof, an owner, and exceptions that each need a reason
// and an end date. An exception that ran out no longer excuses anything.
import fs from 'node:fs';
import path from 'node:path';
import { parseRef } from './metadata.js';
import { stripCode, catchBlocks, loopBlocks, inside, methods, methodAt, calls, lineOf, changedLineNumbers, touches } from './apexscan.js';
import { exists, readText, listFiles, matchGlob, today } from './util.js';

export const REQUIREMENTS = ['logged-catch', 'sanitized-log', 'single-persist', 'correlation', 'propagate', 'client-logger', 'pattern'];
export const PROOF_KINDS = ['static', 'test'];

/** Problems in the rules themselves (shown by "orgtomo doctor" and stopping the engine like any configuration error). */
export function ruleProblems(conventions) {
  const out = [];
  const seen = new Set();
  for (const [i, r] of (conventions.rules || []).entries()) {
    const at = `conventions.yaml: rules[${i}]${r?.id ? ` (${r.id})` : ''}`;
    if (!r || typeof r !== 'object') { out.push(`${at}: is not a rule`); continue; }
    if (!r.id || !/^[a-z0-9][a-z0-9-]*$/.test(String(r.id))) out.push(`${at}: needs an id (lowercase letters, digits, -)`);
    else if (seen.has(r.id)) out.push(`${at}: the id is used twice`);
    seen.add(r.id);
    const req = typeof r.require === 'object' && r.require ? 'pattern' : r.require;
    if (!REQUIREMENTS.includes(req)) out.push(`${at}: require must be one of ${REQUIREMENTS.filter((x) => x !== 'pattern').join(', ')}, or { pattern: "<regular expression>" }`);
    if (req === 'pattern') { try { new RegExp(r.require.pattern); } catch { out.push(`${at}: require.pattern is not a valid pattern`); } }
    for (const p of r.prohibit || []) { try { new RegExp(p); } catch { out.push(`${at}: prohibit "${p}" is not a valid pattern`); } }
    if (r.proof !== undefined && !PROOF_KINDS.includes(typeof r.proof === 'object' ? 'test' : r.proof)) out.push(`${at}: proof must be static, or { test: "<TestClass.method pattern>" }`);
    if (!String(r.owner || '').trim()) out.push(`${at}: needs an owner (who decides about exceptions)`);
    for (const e of r.exceptions || []) {
      if (!e.component || !String(e.reason || '').trim()) out.push(`${at}: an exception needs a component and a reason`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.expires || ''))) out.push(`${at}: the exception for ${e.component || '?'} needs an end date (expires: YYYY-MM-DD)`);
    }
  }
  return out;
}

const filesOf = (root, c) => { const abs = path.resolve(root, c.path); if (!exists(abs)) return []; return fs.statSync(abs).isDirectory() ? listFiles(abs).map((x) => path.join(abs, x)) : [abs]; };
const applies = (rule, c) => {
  const a = rule.applies_to || {};
  const { type, name } = parseRef(c.ref);
  if (a.types && !a.types.includes(type)) return false;
  if (a.names && !a.names.some((g) => matchGlob(g, name, { nocase: true }))) return false;
  return true;
};

/**
 * Check the built components against the positive rules of the project.
 * @param {{components: {ref: string, path: string, change: string}[], before: (component, file) => string|null, testResults?: {name: string, outcome: string}[]}} input
 *   before: the earlier version of a file (null when it is new), so that only what this build wrote is judged
 * @returns {{problems: {rule: string, ref: string, line?: number, text: string}[], expired: object[], excused: object[], checked: number}}
 */
export function checkConventions(root, cfg, { components, before, testResults = [] }) {
  const conv = cfg.conventions || {};
  const rules = conv.rules || [];
  const ax = conv.logging?.apex || {};
  const lx = conv.logging?.lwc || {};
  const problems = [];
  const expired = [];
  const excused = [];
  let checked = 0;
  const day = today();
  for (const rule of rules) {
    const req = typeof rule.require === 'object' && rule.require ? 'pattern' : rule.require;
    for (const c of components.filter((x) => x.change !== 'delete' && applies(rule, x))) {
      const ex = (rule.exceptions || []).find((e) => e.component === c.ref);
      if (ex && String(ex.expires) >= day) { excused.push({ rule: rule.id, ref: c.ref, reason: ex.reason, expires: ex.expires }); continue; }
      if (ex) expired.push({ rule: rule.id, ref: c.ref, reason: ex.reason, expired: ex.expires });
      const add = (line, text) => problems.push({ rule: rule.id, ref: c.ref, line, text: `${text}${ex ? ` (the exception for this component ended on ${ex.expires})` : ''}`, owner: rule.owner });
      for (const file of filesOf(root, c)) {
        const isApex = /\.(cls|trigger)$/.test(file);
        const isJs = /\/lwc\/.+\.js$/.test(file.split(path.sep).join('/')) && !/\.test\.js$/.test(file);
        if (!isApex && !isJs && req !== 'pattern') continue;
        const src = readText(file);
        const code = stripCode(src);
        const changed = changedLineNumbers(src, before(c, file));
        if (!changed.size) continue;
        checked += 1;
        const isTest = isApex && /@isTest\b/i.test(src);
        // alternatives the rule refuses, on lines this build wrote
        for (const p of rule.prohibit || []) for (const m of code.matchAll(new RegExp(p, 'g'))) { const n = lineOf(code, m.index); if (changed.has(n)) add(n, `uses ${m[0].trim()}, which this rule does not accept`); }
        if (req === 'pattern') { if (!new RegExp(rule.require.pattern).test(code)) add(undefined, `does not contain what the rule asks for (${rule.require.pattern})`); continue; }
        if (isApex && !isTest) {
          const ms = methods(src, { isTrigger: file.endsWith('.trigger') });
          const loops = loopBlocks(code);
          const errorCalls = calls(code, ax.error || [], src);
          const persistCalls = calls(code, ax.persist || [], src);
          if (req === 'logged-catch') {
            if (!(ax.error || []).length) { add(undefined, 'the rule needs logging.apex.error in conventions.yaml: the calls that count as "logged"'); continue; }
            for (const b of catchBlocks(code).filter((x) => touches(changed, x.line, x.endLine))) {
              const logs = errorCalls.some((k) => k.index > b.open && k.index < b.close);
              const rethrows = /\bthrow\b/.test(b.body);
              if (!logs && !rethrows) {
                const other = (ax.forbidden || []).find((f) => new RegExp(`(?<![\\w.])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(b.body));
                add(b.line, other ? `the catch block handles the error with ${other} only. That is not the logger of this project: use ${ax.error[0]}` : `the catch block neither logs through ${ax.error[0]} nor passes the error on`);
              }
            }
          }
          if (req === 'sanitized-log') {
            const globs = ax.sensitive || [];
            for (const k of [...errorCalls, ...calls(code, ax.info || [], src)].filter((x) => changed.has(x.line))) {
              const words = k.argsText.match(/[A-Za-z_][\w.]*/g) || [];
              const hit = words.flatMap((w) => w.split('.')).find((w) => globs.some((g) => matchGlob(g, w, { nocase: true })));
              if (hit) add(k.line, `the log call passes "${hit}". Personal or secret values do not go into a log: log the record id instead`);
              else if (/\bJSON\s*\.\s*serialize(Pretty)?\s*\(/.test(k.argsText)) add(k.line, 'the log call passes a whole serialized record or object. Log the ids and the fields that are needed, never the whole record');
            }
          }
          if (req === 'single-persist') {
            if (!(ax.persist || []).length) { add(undefined, 'the rule needs logging.apex.persist in conventions.yaml: the call that writes the log'); continue; }
            const allowed = ax.persist_in || [];
            const perMethod = new Map();
            for (const k of persistCalls) {
              const m = methodAt(ms, k.index);
              perMethod.set(m?.name || '(class)', [...(perMethod.get(m?.name || '(class)') || []), k]);
              if (!touches(changed, k.line, k.line) && !(m && touches(changed, m.line, m.endLine))) continue;
              if (inside(loops, k.index)) add(k.line, `${k.name} is called inside a loop: the log is written once per transaction, not once per record`);
              if (allowed.length && m && !allowed.includes(m.entry)) add(k.line, `${k.name} is called in ${m.name}, which is not an entry point (${allowed.join(', ')}). The log is written at the edge of the transaction, so that inner code cannot write it twice`);
            }
            for (const [name, list] of perMethod) if (list.length > 1 && list.some((k) => changed.has(k.line))) add(list[1].line, `${list[0].name} is called ${list.length} times in ${name}: the log would be written more than once`);
            // an entry point that logs and never writes the log
            for (const m of ms.filter((x) => x.entry && allowed.includes(x.entry) && touches(changed, x.line, x.endLine))) {
              const logs = errorCalls.some((k) => k.index > m.open && k.index < m.close);
              if (logs && !persistCalls.some((k) => k.index > m.open && k.index < m.close)) add(m.line, `${m.name} is an entry point that logs and never calls ${ax.persist[0]}: what it logs is lost`);
            }
          }
          if (req === 'correlation') {
            if (!(ax.correlation || []).length) { add(undefined, 'the rule needs logging.apex.correlation in conventions.yaml: the call that sets or passes the correlation id'); continue; }
            const leaves = [...code.matchAll(/\bSystem\s*\.\s*enqueueJob\b|\bDatabase\s*\.\s*executeBatch\b|\bSystem\s*\.\s*schedule\b|\.\s*send\s*\(\s*\w+\s*\)|\bEventBus\s*\.\s*publish\b/g)].filter((m) => changed.has(lineOf(code, m.index)));
            if (leaves.length && !calls(code, ax.correlation, src).length) add(lineOf(code, leaves[0].index), `work leaves the transaction here (${leaves[0][0].replace(/\s+/g, '')}) and the correlation id is not set or passed on (${ax.correlation[0]}). Without it the two halves cannot be found together in the log`);
          }
          if (req === 'propagate') {
            for (const b of catchBlocks(code).filter((x) => touches(changed, x.line, x.endLine))) {
              const m = methodAt(ms, b.start);
              if (/\bthrow\b/.test(b.body)) continue;
              if (m?.entry) { if (!errorCalls.some((k) => k.index > b.open && k.index < b.close)) add(b.line, `the entry point ${m.name} swallows the error: it neither throws a message for the caller nor logs it`); } else add(b.line, `the catch block in ${m?.name || 'this class'} swallows the error. Inner code passes an error on (throw); only an entry point turns it into a message`);
            }
          }
        }
        if (isJs && req === 'client-logger') {
          for (const f of lx.forbidden || ['console.log', 'console.error', 'console.warn']) for (const k of calls(code, [f], src)) if (changed.has(k.line)) add(k.line, `uses ${f}. This project logs from components through ${lx.import || 'its own logger module'}`);
          const handles = /\bcatch\s*\(|\.\s*catch\s*\(/.test(code);
          if (handles && lx.import && !new RegExp(`from\\s*['"]${lx.import.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(src)) add(undefined, `handles errors and does not import the client logger (${lx.import})`);
        }
      }
      // a rule that asks for a test as proof: that test must be in the results, and it must have passed
      if (rule.proof && typeof rule.proof === 'object' && rule.proof.test) {
        const re = new RegExp(`^${String(rule.proof.test).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        const hits = testResults.filter((t) => re.test(t.name));
        if (!hits.length) add(undefined, `the rule is proven by a test (${rule.proof.test}) and no such test is in the recorded test runs of this ticket`);
        else if (hits.some((t) => t.outcome !== 'pass')) add(undefined, `the test that proves the rule (${rule.proof.test}) did not pass`);
      }
    }
  }
  return { problems, expired, excused, checked, rules: rules.length };
}
