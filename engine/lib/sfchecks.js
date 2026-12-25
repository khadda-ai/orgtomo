// Platform checks on built code: the Salesforce rules that decide whether a
// change is safe, read from the files, with the API version of each class.
//
// What is checked, and against which platform fact:
//
//   access      Apex of API version 67.0 and later runs database operations in
//               user mode by default; 66.0 and earlier run in system mode by
//               default (Apex Developer Guide, "Set an Access Mode for Database
//               Operations" and "Enforce Object and Field Permissions", read
//               2026-12). So in a class of 66.0 or earlier a query or a DML
//               statement needs an explicit access check; in a class of 67.0 or
//               later an explicit system mode is an elevation that must be meant.
//               The API version is read from the class's own -meta.xml, never
//               assumed, and a changed API version is reported: it changes the
//               default access mode.
//   sharing     Record access (with sharing / without sharing) is reported
//               apart from object and field access. They are different things.
//   bulk        A query or a DML statement inside a loop.
//   partial     Database.insert(records, false) and friends: the results must
//               be looked at, otherwise failures vanish.
//   recursion   A trigger whose own code updates the object it runs on.
//   flow        A flow element that writes or calls out without a fault path.
//   lwc         A call to Apex from a component without error handling.
//
// A finding is "block" (the build does not pass) or "review" (the Reviewer has
// to say what was done about it). Not verified against the documentation and
// therefore only "review": WITH SECURITY_ENFORCED in a class of 67.0 or later.
import fs from 'node:fs';
import path from 'node:path';
import { parseRef } from './metadata.js';
import { parseXml, kids, val } from './xml.js';
import { stripCode, loopBlocks, inside, methods, methodAt, dataOps, lineOf, changedLineNumbers, statementEnd } from './apexscan.js';
import { exists, readText, listFiles } from './util.js';

export const USER_MODE_DEFAULT_FROM = 67;
const ACCESS_CHECK = /\bWITH\s+USER_MODE\b|\bWITH\s+SECURITY_ENFORCED\b|\bas\s+user\b|AccessLevel\s*\.\s*USER_MODE/i;
const SYSTEM_MODE = /\bWITH\s+SYSTEM_MODE\b|\bas\s+system\b|AccessLevel\s*\.\s*SYSTEM_MODE/i;
const METHOD_CHECK = /\bSecurity\s*\.\s*stripInaccessible\b|\.\s*is(Accessible|Updateable|Createable|Deletable|Mergeable|Undeletable)\s*\(/i;

const apiVersionOf = (file) => { const meta = `${file}-meta.xml`; const m = exists(meta) ? /<apiVersion>([\d.]+)<\/apiVersion>/.exec(readText(meta)) : null; return m ? Number(m[1]) : null; };
const filesOf = (root, c) => { const abs = path.resolve(root, c.path); if (!exists(abs)) return []; return fs.statSync(abs).isDirectory() ? listFiles(abs).map((x) => path.join(abs, x)) : [abs]; };

/**
 * @param {{components: {ref: string, path: string, change: string}[], before: (component, file) => string|null, effects?: {kind: string, component?: string}[]}} input
 *   effects: what the approved plan lists; an elevation or a changed API version that is listed there is meant
 * @returns {{findings: {id: string, rule: string, severity: 'block'|'review', ref: string, line?: number, text: string}[], versions: Record<string, number|null>}}
 */
export function platformChecks(root, { components, before, effects = [] }) {
  const findings = [];
  const versions = {};
  const meant = (kind, ref) => effects.some((e) => e.kind === kind && (!e.component || e.component === ref || e.component === '*'));
  for (const c of components.filter((x) => x.change !== 'delete')) {
    const { type } = parseRef(c.ref);
    const add = (rule, severity, line, text) => findings.push({ id: `${c.ref}:${rule}${line ? `:${line}` : ''}`, rule, severity, ref: c.ref, line, text });
    for (const file of filesOf(root, c)) {
      const src = readText(file);
      const old = before(c, file);
      if (/\.(cls|trigger)$/.test(file)) {
        const isTrigger = file.endsWith('.trigger');
        const api = apiVersionOf(file);
        versions[c.ref] = api;
        if (/@isTest\b/i.test(src)) continue;
        const code = stripCode(src);
        const changed = changedLineNumbers(src, old);
        const ms = methods(src, { isTrigger });
        const loops = loopBlocks(code);
        const ops = dataOps(code).filter((o) => changed.has(o.line));
        // the API version changed with this build
        const oldMeta = before(c, `${file}-meta.xml`);
        const was = oldMeta ? Number(/<apiVersion>([\d.]+)<\/apiVersion>/.exec(oldMeta)?.[1] || NaN) : null;
        if (was && api && was !== api && !meant('api-version', c.ref)) add('api-version', 'block', undefined, `the API version went from ${was} to ${api} and the plan does not say so.${was < USER_MODE_DEFAULT_FROM && api >= USER_MODE_DEFAULT_FROM ? ` From ${USER_MODE_DEFAULT_FROM}.0 on, database operations run in user mode by default: every query and DML statement of this class now runs with the user's permissions.` : ''} A version is changed on purpose, with the plan, never on the way`);
        if (api === null) add('api-version-unknown', 'review', undefined, 'the class has no -meta.xml with an apiVersion next to it, so its default access mode is not known');
        for (const o of ops) {
          const m = methodAt(ms, o.index);
          // object and field access
          if (SYSTEM_MODE.test(o.text) && !meant('elevated-access', c.ref)) add('system-mode', 'block', o.line, `this ${o.kind === 'soql' ? 'query' : 'DML statement'} is set to system mode: it ignores the user's object and field permissions. The plan lists no elevated access for this class`);
          else if (api !== null && api < USER_MODE_DEFAULT_FROM && !ACCESS_CHECK.test(o.text) && !(m && METHOD_CHECK.test(m.body))) add('no-access-check', 'block', o.line, `this ${o.kind === 'soql' ? 'query' : 'DML statement'} runs in system mode (the class is API ${api}; before ${USER_MODE_DEFAULT_FROM}.0 that is the default) and nothing checks the user's object and field permissions. Use WITH USER_MODE / "as user", or check with Security.stripInaccessible`);
          if (api !== null && api >= USER_MODE_DEFAULT_FROM && /\bWITH\s+SECURITY_ENFORCED\b/i.test(o.text)) add('security-enforced', 'review', o.line, `WITH SECURITY_ENFORCED in a class of API ${api}. The current Apex guide describes WITH USER_MODE for this; whether the older clause still works at this version was not verified. Use WITH USER_MODE`);
          // bulk
          if (inside(loops, o.index)) add(o.kind === 'soql' ? 'soql-in-loop' : 'dml-in-loop', 'block', o.line, `a ${o.kind === 'soql' ? 'query' : 'DML statement'} inside a loop. With 200 records in one save this runs 200 times and hits the governor limits. Collect first, then do it once`);
          // partial success
          if (o.database && o.kind === 'dml' && /,\s*false\s*[,)]/.test(o.text) && !(m && /\.\s*isSuccess\s*\(|\.\s*getErrors\s*\(/.test(m.body))) add('partial-result-unchecked', 'block', o.line, `Database.${o.op} with allOrNone = false lets some records fail while others are saved, and nothing here looks at the results. Failures would vanish. Read each result (isSuccess, getErrors)`);
        }
        // record access is its own subject
        const sharing = /\b(with|without|inherited)\s+sharing\b/i.exec(code)?.[1]?.toLowerCase() || null;
        const oldSharing = old ? /\b(with|without|inherited)\s+sharing\b/i.exec(stripCode(old))?.[1]?.toLowerCase() || null : null;
        if (!isTrigger && sharing === 'without' && oldSharing !== 'without' && !meant('elevated-access', c.ref)) add('without-sharing', 'block', lineOf(code, code.search(/\bwithout\s+sharing\b/i)), 'the class is now "without sharing": its queries see records the user may not see. That is record access, separate from object and field permissions, and the plan lists no elevated access for this class');
        // a trigger that updates its own object
        if (isTrigger) {
          const obj = ms[0]?.object;
          const self = obj && new RegExp(`(?<![\\w.])update\\s+[\\w.\\[\\]]+\\s*;|\\bDatabase\\s*\\.\\s*update\\s*\\(`, 'i').test(code) && /\bafter\s+(insert|update)\b/i.test(code);
          if (self && !/\bstatic\s+(Boolean|Set\s*<)/i.test(code) && !/\b\w+(Handler|Guard|Recursion)\w*\s*\./.test(code)) add('recursion-risk', 'review', ms[0].line, `the trigger on ${obj} updates records after save and has no guard against running again on its own update`);
        }
      } else if (file.endsWith('.flow-meta.xml') && type === 'Flow') {
        const root0 = parseXml(src);
        const beforeSave = /RecordBeforeSave/.test(val(kids(root0, 'start')[0] || root0, 'triggerType') || src);
        const names = (xml, tag) => new Set(xml ? kids(parseXml(xml), tag).map((e) => `${val(e, 'name')}|${JSON.stringify(e.children.filter((x) => x.name !== 'locationX' && x.name !== 'locationY'))}`) : []);
        for (const [tag, what, severity] of [['recordCreates', 'creates records', 'block'], ['recordUpdates', 'updates records', 'block'], ['recordDeletes', 'deletes records', 'block'], ['actionCalls', 'calls an action', 'block'], ['recordLookups', 'reads records', 'review']]) {
          const was = names(old, tag);
          for (const e of kids(root0, tag)) {
            const sig = `${val(e, 'name')}|${JSON.stringify(e.children.filter((x) => x.name !== 'locationX' && x.name !== 'locationY'))}`;
            if (was.has(sig)) continue; // unchanged by this build
            if (beforeSave && tag === 'recordUpdates') continue; // a before-save update of the triggering record has no fault path
            if (!kids(e, 'faultConnector').length) add('flow-no-fault-path', severity, undefined, `the flow element "${val(e, 'name')}" ${what} and has no fault path: when it fails the user sees a raw error and nothing is recorded`);
          }
        }
      } else if (/\/lwc\/.+\.js$/.test(file.split(path.sep).join('/')) && !/\.test\.js$/.test(file)) {
        const code = stripCode(src);
        const changed = changedLineNumbers(src, old);
        const apex = [...src.matchAll(/import\s+(\w+)\s+from\s+['"]@salesforce\/apex\/[^'"]+['"]/g)].map((m) => m[1]);
        for (const name of apex) {
          for (const m of code.matchAll(new RegExp(`(?<![\\w.@(])${name}\\s*\\(`, 'g'))) {
            const line = lineOf(code, m.index);
            if (!changed.has(line)) continue;
            // the statement that holds the call, and the try block around it if there is one
            const stmt = code.slice(m.index, statementEnd(code, m.index));
            const inTry = [...code.matchAll(/\btry\s*\{/g)].some((t) => { let d = 0; for (let i = t.index + t[0].length - 1; i < code.length; i++) { if (code[i] === '{') d += 1; else if (code[i] === '}') { d -= 1; if (d === 0) return m.index > t.index && m.index < i; } } return false; });
            if (!/\.\s*catch\s*\(/.test(stmt) && !inTry) add('lwc-unhandled-error', 'block', line, `the call to the Apex method ${name} has no error handling (.catch or try/catch). When it fails the user sees nothing`);
          }
          const wired = new RegExp(`@wire\\s*\\(\\s*${name}\\b`).exec(code);
          if (wired && changed.has(lineOf(code, wired.index)) && !/\berror\b/.test(code.slice(wired.index, wired.index + 600))) add('lwc-wire-no-error', 'review', lineOf(code, wired.index), `the wire to ${name} does not read "error": a failed load shows as an empty component`);
        }
      }
    }
  }
  return { findings, versions };
}

/** What a plan has to say about the platform when it changes automation or a component. */
export function planPlatformProblems(plan) {
  const auto = (plan.components || []).filter((c) => c.change !== 'delete' && ['ApexClass', 'ApexTrigger', 'Flow', 'LightningComponentBundle'].includes(parseRef(c.ref).type) && !/Test$/.test(parseRef(c.ref).name));
  if (!auto.length) return [];
  const p = plan.platform;
  if (!p) return [`the plan changes ${auto.map((c) => c.ref).join(', ')} and says nothing about access, bulk and errors (platform). Say: in which access mode the code runs and how object, field and record access are respected; how 200 records in one save are handled; what happens when a step fails`];
  const out = [];
  for (const [k, what] of [['access', 'in which mode the code runs and how object, field and record access are respected'], ['bulk', 'how 200 records in one save are handled'], ['errors', 'what happens when a step fails, and what the user sees']]) if (String(p[k] || '').trim().length < 15) out.push(`platform.${k}: say ${what}`);
  const triggers = auto.some((c) => ['ApexTrigger', 'Flow'].includes(parseRef(c.ref).type) || parseRef(c.ref).type === 'ApexClass');
  if (triggers && !(plan.tests || []).some((t) => t.kind === 'bulk' || /\b200\b/.test(t.description || ''))) out.push('the plan changes automation and has no bulk test: plan one test with 200 records that are not all alike (some that qualify, some that do not)');
  return out;
}
