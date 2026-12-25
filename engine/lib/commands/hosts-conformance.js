// orgtomo hosts conformance [host]      orgtomo hosts fixture <host>
import { conformance, hostConformance, hostFixture, conformanceHistory, LEVELS, CHECKS } from '../hosts/conformance.js';
import { HOST_IDS, mcpMode } from '../hosts/index.js';
import { fail } from '../util.js';

/** @param {{root: string, cfg: object, sub: string}} ctx sub: the host id, when one is named */
export function hostsConformance({ root, cfg, sub, opt }) {
  if (sub && !HOST_IDS.includes(sub)) fail(`Unknown host "${sub}". Valid ids: ${HOST_IDS.join(', ')}.`, 'UNKNOWN_HOST');
  if (sub) return { ...hostConformance(root, cfg, sub), ...(opt?.history ? { history: conformanceHistory(root, sub) } : {}) };
  return {
    levels: LEVELS, mcp_mode: mcpMode(cfg),
    note: 'A level above "generated" is recorded by a person from a real run of the client (orgtomo human host-verified). Generating files, running the tests or replaying a fixture never raises a level.',
    hosts: conformance(root, cfg).map(({ host, label, level, generated, verified, lapsed, next }) => ({ host, label, level, generated, verified, ...(lapsed ? { lapsed } : {}), next_level: next?.level || null })),
    checks: CHECKS,
  };
}
hostsConformance.summary = 'How far each coding tool was really tried in this workspace: generated, client connected, read verified, guarded sandbox verified.';

/** @param {{root: string, cfg: object, sub: string, need: Function}} ctx */
export function hostsFixture({ root, cfg, sub, need }) {
  const id = need(sub, `host id (${HOST_IDS.join(', ')})`);
  return hostFixture(root, cfg, id);
}
hostsFixture.summary = 'The integration fixture of one host: what it is given, sample hook calls replayed offline, and the steps to verify it on the real client.';
