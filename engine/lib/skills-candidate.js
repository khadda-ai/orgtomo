// The compatibility report for the candidate pair of Salesforce plugins.
//
// Orgtomo ships with a pinned pair. A later pair was reviewed as a candidate:
// its manifests, its changelogs and the identity of every skill file were read
// at one upstream commit. This report says, change by change, what Orgtomo does
// about it, which check in this repository shows that, and what nobody has
// qualified yet. It also says where this workspace stands: which pair is
// installed, and whether the plugin routes are open.
//
// The report never moves the pin and never opens anything. An unqualified pair
// stays closed until the rule in sf-skills.lock is met by a person.
import path from 'node:path';
import { SPEC_DIR } from './paths.js';
import { readJson } from './util.js';
import { inventory, loadReviewed, readPin, mappedSkills, PLUGINS } from './skills.js';
import { effectiveSettings } from './skills-settings.js';
import { CONTROLS } from './skills-controls.js';

export const loadCandidate = () => readJson(path.join(SPEC_DIR, 'sf-skills', 'candidate.json'));

/**
 * @param {string} root
 * @param {object} cfg
 * @param {{home?: string}} [opts]
 * @returns {object} the verdict, the changes, the changed skills with their control, and the state of this workspace
 */
export function candidateReport(root, cfg, opts = {}) {
  const reviewed = loadReviewed();
  const data = loadCandidate();
  const pin = readPin(reviewed);
  const inv = inventory(root, cfg, { home: opts.home, verifyText: false });
  const settings = effectiveSettings(root, cfg, { home: opts.home, inv });
  const mapped = mappedSkills(cfg);
  const roles = cfg.capabilities?.sf_skills || {};
  const skills = Object.entries(reviewed.skills).map(([name, s]) => ({
    skill: name, plugin: s.plugin, text: !s.pinned ? 'new in the candidate' : !s.candidate ? 'gone in the candidate' : s.pinned === s.candidate ? 'same file' : 'changed',
    roles: Object.keys(roles).filter((r) => roles[r].includes(name)).sort(),
    control: CONTROLS[name] ? `${CONTROLS[name].kind}${CONTROLS[name].broker ? `, through org.${CONTROLS[name].broker}` : ''}` : null,
  }));
  const used = skills.filter((s) => mapped.includes(s.skill));
  const count = (list, text) => list.filter((s) => s.text === text).length;
  const installed = PLUGINS.map((n) => `${n} ${inv.plugins[n].version || '(not installed)'}`).join(', ');
  return {
    verdict: data.verdict, why: data.verdict_reason,
    pinned: { sha: pin.sha, ...Object.fromEntries(PLUGINS.map((n) => [n, pin.plugins[n]?.version])), pin_files_agree: pin.problems.length === 0, ...(pin.problems.length ? { problems: pin.problems } : {}) },
    candidate: { ...data.candidate, needs: reviewed.pairs.candidate.needs },
    source: reviewed.source,
    this_workspace: {
      installed, pair: inv.pair || 'none', plugin_routes: inv.qualified ? 'open (the pinned pair is installed)' : inv.pair === 'candidate' ? 'closed: the candidate pair is installed and it is not qualified' : 'closed: the pinned pair is not installed as reviewed',
      ...(inv.problems.length ? { problems: inv.problems } : {}),
      headless_360: settings.headless_360.why, telemetry: settings.telemetry.effective,
    },
    counts: { skills: skills.length, changed: count(skills, 'changed'), same: count(skills, 'same file'), used_by_roles: used.length, used_changed: count(used, 'changed'), used_same: count(used, 'same file'), marketplace_entries: { pinned: reviewed.pairs.pinned.marketplace_entries, candidate: reviewed.pairs.candidate.marketplace_entries } },
    changes: data.changes.map((c) => ({ id: c.id, plugin: c.plugin, since: c.since, upstream: c.upstream, orgtomo: c.orgtomo, shown_by: c.checks, not_qualified: c.unqualified, source: c.source })),
    changed_skills_in_use: used.filter((s) => s.text === 'changed'),
    changed_skills_not_in_use: skills.filter((s) => s.text === 'changed' && !mapped.includes(s.skill)).map((s) => s.skill),
    manifest_differences: {
      headless_360_option: { pinned: reviewed.pairs.pinned.plugins[PLUGINS[0]].headless_360, candidate: reviewed.pairs.candidate.plugins[PLUGINS[0]].headless_360 },
      skills_first_hook_watches: { pinned: reviewed.pairs.pinned.plugins[PLUGINS[0]].skills_first_matchers, candidate: reviewed.pairs.candidate.plugins[PLUGINS[0]].skills_first_matchers },
      tools_the_plugin_hooks: { pinned: reviewed.pairs.pinned.plugins[PLUGINS[0]].tool_matchers, candidate: reviewed.pairs.candidate.plugins[PLUGINS[0]].tool_matchers },
    },
    how_to_qualify: ['Install the candidate pair in a scratch workspace wired to a sandbox you may use for this.', 'Run the repository checks (npm run check, npm test).', 'Take one ticket through every stage in that sandbox and read "not_qualified" above while you do.', 'Only then move both pin files together, in one commit. If anything regresses, move both back together.'],
    note: 'Read from upstream files and from this repository\'s own tests. Nothing in this report was run against a real org or a real host.',
  };
}
