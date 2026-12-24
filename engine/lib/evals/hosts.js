// How far each coding tool (host) was really tried, for the benchmark report.
//
// This file does not measure anything itself. It takes rows from a provider:
//
//   provider(root, cfg) -> [{ host, level, evidence }]
//     host       the id of the host (claude-code, codex, ...)
//     level      what was reached, in the provider's own words
//     evidence   what a person saw: at least the build of the client, the
//                command that was run and when. null when there is none.
//
// Until a provider is plugged in, every host is "not measured". That is the
// honest answer of a part that looked at nothing.
//
// One rule is applied to every row, whoever provides it: a host is reported as
// verified only when its level is above "the files were generated" AND the row
// carries evidence of a real run. Generated files prove that Orgtomo wrote
// files. They prove nothing about the client.
import { HOST_IDS, HOSTS } from '../hosts/index.js';

export const NOT_MEASURED = 'not measured';
/** Levels that say only "files exist" or "nobody looked". They are never a verification. */
export const UNVERIFIED_LEVELS = ['not measured', 'generated', 'unknown', 'none', ''];

const notMeasured = () => HOST_IDS.map((host) => ({ host, level: NOT_MEASURED, evidence: null }));
let PROVIDER = notMeasured;

/**
 * Plug in the part of the engine that knows the level of each host.
 * @param {(root: string, cfg: object) => {host: string, level: string, evidence: object|null}[]} fn
 */
export function useHostLevels(fn) { PROVIDER = typeof fn === 'function' ? fn : notMeasured; }

const hasEvidence = (e) => Boolean(e && typeof e === 'object' && String(e.client_build || '').trim() && String(e.command || '').trim() && String(e.at || '').trim());

/** Apply the rule to one row. */
export function judgeHost(row) {
  const level = String(row?.level ?? '').trim() || NOT_MEASURED;
  const above = !UNVERIFIED_LEVELS.includes(level.toLowerCase());
  const evidence = hasEvidence(row?.evidence) ? { client_build: String(row.evidence.client_build), command: String(row.evidence.command), at: String(row.evidence.at), ...(Array.isArray(row.evidence.checks) ? { checks: row.evidence.checks.map(String) } : {}) } : null;
  const verified = above && evidence !== null;
  return {
    host: String(row?.host || ''), label: HOSTS[row?.host]?.label || String(row?.host || ''), level, verified, evidence,
    note: verified ? 'A person recorded a real run of this client. The engine did not watch it.'
      : level === NOT_MEASURED ? 'Nobody measured this host in this workspace.'
        : above ? `The level "${level}" is claimed without the client build, the command and the date of a real run. It is not counted as verified.`
          : 'Only the files for this host were generated. Nothing was run on the real client.',
  };
}

/**
 * The host part of a benchmark report.
 * @param {string} root
 * @param {object} cfg
 * @param {{provider?: Function}} opts provider: use this one instead of the plugged-in one
 * @returns {{hosts: object[], verified: string[], measured: boolean}}
 */
export function hostLevels(root, cfg, { provider = PROVIDER } = {}) {
  let rows;
  let failed = null;
  try { rows = provider(root, cfg); } catch (e) { rows = null; failed = e.code || e.name || 'error'; }
  // A provider that fails, or that forgets a host, leaves that host "not measured". It never becomes verified by silence.
  const got = Array.isArray(rows) ? rows.filter((r) => r && HOST_IDS.includes(r.host)) : [];
  const hosts = HOST_IDS.map((id) => judgeHost(got.find((r) => r.host === id) || { host: id, level: NOT_MEASURED, evidence: null }));
  return {
    hosts, verified: hosts.filter((h) => h.verified).map((h) => h.host), measured: hosts.some((h) => h.level !== NOT_MEASURED),
    ...(failed ? { problem: `The levels could not be read (${failed}). Every host is shown as not measured.` } : {}),
    note: 'Verified means: a person recorded a real run, with the build of the client and the command. Files that were only generated are never shown as verified.',
  };
}
