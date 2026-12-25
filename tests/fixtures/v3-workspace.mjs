// A workspace as Orgtomo 0.3.0 left it: four tickets (done, waiting for a human,
// blocked, in progress), their evidence, the approval log and the learning
// notes. The files in v3-workspace.json were written once by the 0.3.0 engine
// against the stand-in Salesforce CLI and are frozen. Invented data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeStore } from '../../engine/lib/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const V3 = JSON.parse(fs.readFileSync(path.join(HERE, 'v3-workspace.json'), 'utf8'));
export const V3_TICKETS = V3.tickets;

/**
 * Write the frozen workspace into a new temporary folder.
 * @param {{patch?: (files: Record<string,string>) => void}} opts patch: change the files before they are written (for broken variants)
 */
export function makeV3Workspace({ patch } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orgtomo-v3-'));
  const files = { ...V3.files };
  if (patch) patch(files);
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) continue;
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  const orgs = {};
  for (const name of ['dev', 'uat', 'prod']) { orgs[`t-${name}`] = path.join(root, '_orgs', name); fs.mkdirSync(orgs[`t-${name}`], { recursive: true }); }
  const stateFile = path.join(root, '_orgs', 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ orgs, production: ['t-prod'], queries: {}, failing_tests: [] }));
  process.env.ORGTOMO_SF_BIN = path.join(HERE, 'fake-sf.mjs');
  process.env.FAKE_SF_STATE = stateFile;
  process.env.ORGTOMO_WORKSPACE = root;
  process.env.ORGTOMO_HOME = path.join(root, '_home', '.orgtomo');
  return { root, stateFile, orgDirs: orgs };
}
export const cleanupV3 = (ws) => { closeStore(ws.root); fs.rmSync(ws.root, { recursive: true, force: true }); };

/** Digest-free snapshot of the old state: every file under .orgtomo/state with its text. */
export function v3StateOf(root) {
  const out = {};
  const walk = (dir, rel) => { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const r = `${rel}/${e.name}`; if (e.isDirectory()) walk(path.join(dir, e.name), r); else out[r] = fs.readFileSync(path.join(dir, e.name), 'utf8'); } };
  walk(path.join(root, '.orgtomo', 'state'), '.orgtomo/state');
  return out;
}
