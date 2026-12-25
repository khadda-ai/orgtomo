// Orgtomo control panel. No framework: a small element helper (dom.js) and
// one function per section. All text is set as text, never as HTML.
// Tickets live in tickets.js and the Org map in map.js.
//
// Since 0.4 the panel opens on the workbench: Today, the explorer, the
// delivery console, the set-up wizard and the Ask box (workbench.js and the
// screen modules next to it). Those screens show the selected project, in its
// language. The sections from 0.3 below show the project the panel was started
// in and are written in English; the panel says so when another language or
// another project is selected.
import { app, h, api, act, setCfg, toast, put, when, pill, table, head, card, sw, toggle, select, selectOpts, empty, loading, failure, command } from './dom.js';
import { overview, ticket, needsYou } from './tickets.js';
import { map } from './map.js';
import { screen, isWorkbench, selectFor, loadWords, setLanguage, currentProject, projectsKnown, loadingNode } from './workbench.js';

const views = {
  today: (...a) => screen('today', ...a),
  console: (...a) => screen('console', ...a),
  explore: (...a) => screen('explore', ...a),
  welcome: (...a) => screen('welcome', ...a),
  ask: (...a) => screen('ask', ...a),
  overview,
  ticket,
  map,

  agents() {
    const S = app.S;
    const roles = { lead: 'Delegates, verifies, reports', analyst: 'Understanding, criteria, examples', reproducer: 'Data-proof reproduction', planner: 'Design and test plan', builder: 'Implements in the build org', tester: 'Tests and retests', reviewer: 'Independent final review', cartographer: 'Org Brain keeper', baseline: 'Backups and before-state', scribe: 'Drafts messages', coach: 'Lessons from evidence', notetaker: 'Meeting notes' };
    const known = S.model_options;
    const modelSelect = (name, a) => selectOpts(known.some((o) => o.value === a.model) ? known : [...known, { value: a.model, label: `${a.model} (typed by hand)` }], a.model, (v) => setCfg('agents', `agents.${name}.model`, v, `${name}: ${v}`), `${name} model`);
    // Effort levels come from the chosen model: a level the model does not offer is shown but cannot be picked.
    const effortSelect = (name, a) => { const ok = (known.find((o) => o.value === a.model) || {}).efforts || S.efforts; return selectOpts(S.efforts.map((e) => ({ value: e, label: ok.includes(e) ? e : `${e} (not on this model)`, disabled: !ok.includes(e) && e !== a.effort })), a.effort, (v) => setCfg('agents', `agents.${name}.effort`, v, `${name}: ${v}`), `${name} effort`); };
    return [head('Agents', 'Model and effort per agent. Changes apply from the next Claude Code session.'),
      S.agent_rules.reviewer_differs_from_builder ? null : h('div', { class: 'banner warn' }, 'The rule “Reviewer differs from Builder” is off.'),
      card(null, table(['Agent', 'Does', 'Model', 'Effort', 'On'], Object.entries(S.agents).map(([name, a]) => [h('strong', {}, name), h('span', { class: 'muted' }, roles[name] || ''), modelSelect(name, a), effortSelect(name, a),
        sw(a.enabled !== false, (v) => setCfg('agents', `agents.${name}.enabled`, v), a.core, `${name} on`)])),
      h('p', { class: 'muted' }, S.model_catalogue.source === 'api' ? `Model list: read from your account on ${when(S.model_catalogue.at)}.` : `Model list: the one shipped with this release (${S.model_catalogue.at}). An alias such as “opus” always means the newest version your Claude Code offers; the version shown next to it is what it meant when this list was made.`),
      h('div', { class: 'row' }, h('button', { onclick: async () => { toast('Asking your account…'); const r = await act({ verb: 'models-refresh' }, 'Done'); if (r && r.result && !r.result.refreshed) toast(r.result.reason, true); } }, 'Refresh the model list'), h('span', { class: 'muted' }, 'Needs ANTHROPIC_API_KEY in the terminal where the panel was started. You can also type any full model id in agents.yaml.'))),
      toggle('Reviewer runs on a different model from the Builder', 'A second model catches what the first one misses. Recommended on.', S.agent_rules.reviewer_differs_from_builder, (v) => setCfg('agents', 'rules.reviewer_differs_from_builder', v))];
  },

  safety() {
    const S = app.S;
    const listEditor = (title, hint, items, path) => {
      const input = h('input', { type: 'text', placeholder: hint, 'aria-label': title });
      const add = () => { if (input.value.trim()) setCfg('safety', path, [...items, input.value.trim()]); };
      return card(title, h('div', { class: 'chips' }, items.length ? items.map((x) => h('span', { class: 'chip' }, x, h('button', { title: `Remove ${x}`, 'aria-label': `Remove ${x}`, onclick: () => setCfg('safety', path, items.filter((y) => y !== x)) }, '×'))) : h('span', { class: 'muted' }, 'None')),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, input), h('button', { onclick: add }, 'Add')));
    };
    return [head('Safety', 'Production is never written. That rule has no switch. By default it is not connected at all; a read needs the setting production.access in safety.yaml, and is then masked.'),
      card('Orgs', table(['Org', 'Alias', 'Role', 'What agents may do', 'E-mail check'], S.orgs.map((o) => [h('strong', {}, o.name), h('code', {}, o.alias), pill(o.role, o.role === 'production' ? 'bad' : o.role === 'build' ? 'good' : 'plain'),
        { production: 'Never written. Read only when safety.yaml allows it, masked', build: 'Build, deploy, test data', test: 'Retest with test data; humans deploy', reference: 'Read only' }[o.role],
        o.role === 'production' ? h('span', { class: 'muted' }, 'not applicable') : h('div', { class: 'row' }, pill(o.canary ? o.canary.status : 'not checked', o.canary?.status === 'blocked' ? 'good' : 'warn'),
          h('button', { class: 'small', title: 'Setup > Deliverability shows No access or System email only', onclick: () => act({ verb: 'canary', org: o.name, status: 'blocked' }) }, 'Mail is off'), h('button', { class: 'small', onclick: () => act({ verb: 'canary', org: o.name, status: 'enabled' }) }, 'Mail is on'))])),
      h('p', { class: 'muted' }, 'Orgs are edited in orgtomo.config/orgs.yaml. The first write to a sandbox asks the org itself whether it is one.')),
      h('div', { class: 'grid g2' },
        card('E-mail mode', h('div', { class: 'field' }, select(['blocked', 'allowlist_only'], S.safety.email_mode, (v) => setCfg('safety', 'email_mode', v), 'E-mail mode')),
          h('p', { class: 'muted' }, S.safety.email_mode === 'blocked' ? 'Agents write test data only while the sandbox cannot send e-mail.' : 'Sandbox may send e-mail; only the allowed addresses may ever appear in data.')),
        card('How often to stop for you', h('div', { class: 'field' }, h('label', {}, 'Autonomy', select(['low', 'medium', 'high'], S.pipeline.autonomy, (v) => setCfg('pipeline', 'autonomy', v), 'Autonomy'))),
          h('div', { class: 'field' }, h('label', {}, 'Loops before the team stops (hard cap 2)', select(['0', '1', '2'], String(S.pipeline.loop_max), (v) => setCfg('pipeline', 'loop.max', Number(v)), 'Loop limit'))),
          h('p', { class: 'muted' }, `Approval after: ${S.pipeline.approvals.join(', ')}`))),
      h('div', { class: 'grid g2' }, listEditor('Allowed test e-mail addresses', 'you+*@example.com', S.safety.allowed_emails || [], 'allowed_emails'), listEditor('Allowed test phone numbers', '+15555550100', S.safety.allowed_phones || [], 'allowed_phones')),
      toggle('Mask sandbox reads', 'Sandboxes often hold copies of real customer data. Keep this on unless your sandbox data is synthetic.', S.safety.mask_sandbox_reads, (v) => setCfg('safety', 'mask.mask_sandbox_reads', v)),
      toggle('Allow broken variants of the test addresses', 'For tickets about address validation: a dot in front, a dot at the end or two dots in a row, on an address from the list above. Such addresses cannot receive mail.', S.safety.allowed_email_shapes, (v) => setCfg('safety', 'allowed_email_shapes', v)),
      S.safety.browser_provider === 'none' ? null : toggle('Sign the agent browser in automatically', 'The engine opens sandbox pages through a one-time link made from the Salesforce CLI login, so agents need no password or passkey. Off: you sign in to the agent browser yourself. Sandboxes only.', S.safety.browser_login === 'frontdoor', (v) => setCfg('safety', 'browser.login', v ? 'frontdoor' : 'manual'))];
  },

  features() {
    const S = app.S;
    const f = S.features;
    return [head('Features', 'Everything optional has a switch here.'),
      h('div', { class: 'grid g2' },
        toggle('Lite path', 'Small, low-risk configuration changes take a lighter reproduction and review. Gates and safety stay the same.', f.lite_path, (v) => setCfg('features', 'lite_path', v)),
        toggle('Self-learning', 'Record real mistakes and good results, and turn them into lessons for each agent.', f.self_learning.enabled, (v) => setCfg('features', 'self_learning.enabled', v)),
        toggle('Salesforce Flow generator', 'Creates new flows through a Salesforce-hosted service. Build org only.', f.sf_skills.flow_generator, (v) => setCfg('features', 'sf_skills.flow_generator', v)),
        toggle('Salesforce plugin telemetry', 'Usage telemetry of the Salesforce skills plugin. Off by default.', f.sf_skills.telemetry, (v) => setCfg('features', 'sf_skills.telemetry', v)),
        toggle('People profiles', 'Fit drafts to each reader: role, Salesforce knowledge, level of detail.', f.people_profiles.enabled, (v) => setCfg('features', 'people_profiles.enabled', v)),
        toggle('Claude in Chrome', 'Opt-in, in a separate Chrome profile only. What it sees is never accepted as evidence.', S.safety.claude_in_chrome, (v) => setCfg('safety', 'browser.claude_in_chrome', v))),
      card('Meeting notes', h('div', { class: 'toggle' }, h('div', {}, h('p', {}, 'Bring decisions from meetings into the vault and attach them to the tickets they name.')), sw(f.meetings.enabled, (v) => setCfg('features', 'meetings.enabled', v), false, 'Meeting notes')),
        h('div', { class: 'grid g2' }, h('div', {}, h('label', {}, 'Where your meetings are', select(['granola', 'zoom', 'google-meet', 'file'], f.meetings.provider, (v) => setCfg('features', 'meetings.provider', v), 'Provider'))),
          h('div', { class: 'toggle' }, h('div', {}, h('h3', {}, 'Read transcripts'), h('p', {}, 'Off: notes and decisions only.')), sw(f.meetings.store_transcripts, (v) => setCfg('features', 'meetings.store_transcripts', v), false, 'Read transcripts'))),
        h('p', { class: 'muted' }, 'Zoom and Google Meet: add your connector’s tools under meetings.read in capabilities.yaml, or drop exported notes into vault/meetings/inbox/ and choose “file”.'))];
  },

  brain() {
    const S = app.S;
    const built = S.brain.filter((b) => b.exists);
    const out = h('div', { class: 'stack' });
    const orgSel = select(built.map((b) => b.org), (built.find((b) => b.org === S.pipeline.build_org) || built[0] || {}).org, () => {}, 'Org');
    const box = h('input', { type: 'search', placeholder: 'API name, label or object, for example Case or Escalation_Reason__c', 'aria-label': 'Search the Org Brain' });
    const show = (...kids) => out.replaceChildren(...kids.flat(Infinity).filter(Boolean));
    const refLink = (ref) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); component(ref); } }, ref);
    const component = async (ref) => {
      try {
        const c = await api(`/api/brain/component?org=${encodeURIComponent(orgSel.value)}&ref=${encodeURIComponent(ref)}`);
        show(card(c.ref, h('div', { class: 'row' }, pill(c.type, 'acc'), c.object ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); object(c.object); } }, `object ${c.object}`) : null, pill(c.fresh ? 'matches the source' : 'out of date', c.fresh ? 'good' : 'warn')),
          table(['Fact', 'Value'], Object.entries(c.facts || {}).map(([k, v]) => [k.replace(/_/g, ' '), typeof v === 'object' ? (Array.isArray(v) ? v.join(', ') : Object.entries(v).map(([x, y]) => `${x} ${y}`).join(', ')) : String(v)]), 'No facts parsed for this type.'),
          h('h3', {}, `Uses (${c.deps.length})`), c.deps.length ? h('ul', {}, c.deps.map((d) => h('li', {}, refLink(d)))) : h('p', { class: 'muted' }, 'Nothing found by static analysis.'),
          h('h3', {}, `Used by (${c.used_by.length}): what a change here can touch`), c.used_by.length ? h('ul', {}, c.used_by.map((d) => h('li', {}, refLink(d)))) : h('p', { class: 'muted' }, 'Nothing found by static analysis.'),
          h('p', { class: 'muted' }, 'Source: ', h('code', {}, c.path))));
      } catch (e) { toast(e.message, true); }
    };
    const object = async (name) => {
      try {
        const o = await api(`/api/brain/object?org=${encodeURIComponent(orgSel.value)}&name=${encodeURIComponent(name)}`);
        show(card(`${o.object}: everything about this object`, table(['What', 'Count'], Object.entries(o.counts).sort().map(([t, n]) => [t, n])),
          Object.entries(o.components).filter(([t]) => t !== 'CustomField' && t !== 'ListView').map(([t, list]) => [h('h3', {}, `${t} (${list.length})`), h('ul', {}, list.slice(0, 60).map((c) => h('li', {}, refLink(c.ref), c.status ? ` ${c.status}` : '', c.active ? ` active: ${c.active}` : '', c.trigger_type ? ` ${c.trigger_type}` : '')))]),
          h('h3', {}, `Tests that touch it (${o.tests.length})`), o.tests.length ? h('p', {}, o.tests.slice(0, 80).join(', ')) : h('p', { class: 'muted' }, 'None found.'),
          h('h3', {}, 'Tickets that touched it'), o.tickets.length ? h('p', {}, o.tickets.map((k) => h('a', { href: `#/ticket/${k}`, class: 'gap-r' }, k))) : h('p', { class: 'muted' }, 'None yet.')));
      } catch (e) { toast(e.message, true); }
    };
    const run = async () => {
      if (!box.value.trim()) return;
      try {
        const hits = await api(`/api/brain/search?org=${encodeURIComponent(orgSel.value)}&q=${encodeURIComponent(box.value)}`);
        show(card(`${hits.length} match(es)`, table(['Component', 'Object', 'Why it matched'], hits.map((x) => [refLink(x.ref), x.object ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); object(x.object); } }, x.object) : '', x.why.join(', ')]), 'Nothing matches these words.')));
      } catch (e) { toast(e.message, true); }
    };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    return [head('Org Brain', 'The facts about each org, generated from metadata. Search them here, or open the vault folder in Obsidian. For links between components, use the Org map.'),
      card(null, table(['Org', 'Status', 'Components', 'Built', 'Out of date'], S.brain.map((b) => [h('strong', {}, b.org), b.exists ? pill('built', b.stale.length ? 'warn' : 'good') : pill('not built', 'plain'), b.components ?? '', when(b.built_at), b.exists ? b.stale.length : '']), 'No org is set up yet.')),
      built.length ? card('Look something up', h('div', { class: 'row' }, h('div', { class: 'w-150' }, orgSel), h('div', { class: 'grow' }, box), h('button', { class: 'primary', onclick: run }, 'Search')), h('p', { class: 'muted' }, 'Click a result to see what it uses and what uses it. Click an object to see everything on it.')) : null,
      out,
      card('Build or refresh', h('p', {}, 'In Claude Code: ', h('code', {}, `/orgtomo:brain sync ${S.pipeline.brain_base}`), '   or in a terminal:'), command(`orgtomo brain sync ${S.pipeline.brain_base}`)),
      card('Obsidian (optional)', h('p', {}, S.obsidian.installed ? (S.obsidian.vault_opened_before ? 'Obsidian is installed and this vault has been opened in it.' : 'Obsidian is installed. Open it, choose “Open folder as vault” and pick the vault folder.') : 'Obsidian is not installed. Everything on this page works without it.'), h('ul', {}, S.obsidian.gives.map((x) => h('li', {}, x))), S.obsidian.installed ? null : command('orgtomo obsidian install'))];
  },

  business() {
    const S = app.S;
    const done = S.discover.filter((d) => d.built_at);
    if (!done.length) return [head('Business', 'How the company uses each org.'), card(null, empty('Not studied yet', 'Orgtomo can study one org end to end: it groups the objects into areas, describes what runs on them, and writes down the questions only you can answer. It reads metadata and record totals, never record values. Run this in a terminal:', command(`orgtomo discover run ${S.pipeline.brain_base} --retrieve`)))];
    return [head('Business', 'What exists is generated. How it works is written by the Cartographer, one area at a time. What only you know is asked here.'),
      done.map((d) => [
        card(`${d.org}: areas`, table(['Area', 'Objects', 'Process note', 'Statements'], d.domains.map((x) => [h('strong', {}, x.name), x.objects, pill(x.note_status === 'missing' ? 'not written' : x.note_status, x.note_status === 'checked' ? 'good' : x.note_status === 'draft' ? 'warn' : 'plain'), x.statements ? `${x.statements.linked} linked to a fact, ${x.statements.marked} marked inferred or open` : ''])),
          h('p', { class: 'muted' }, 'To have the next process note written, type in Claude Code: ', h('code', {}, `/orgtomo:discover ${d.org}`))),
        card(`${d.org}: questions for you (${d.questions.filter((q) => q.status === 'open').length} open)`, d.questions.length ? d.questions.map((q) => {
          const box = h('input', { type: 'text', value: q.answer || '', placeholder: 'Your answer', 'aria-label': `Answer to ${q.id}` });
          return h('div', { class: 'card toggle' }, h('div', { class: 'grow' }, h('h3', {}, `${q.id}  ${q.text}`), h('p', { class: 'muted' }, `Asked because: ${q.why}`), h('div', { class: 'row' }, h('div', { class: 'grow' }, box), h('button', { class: q.status === 'answered' ? '' : 'primary', onclick: () => act({ verb: 'discover-answer', org: d.org, id: q.id, note: box.value }, 'Answer saved') }, q.status === 'answered' ? 'Change' : 'Save'))));
        }) : h('p', { class: 'muted' }, 'No questions for you.'))])];
  },

  learning() {
    const S = app.S;
    const lessonRow = (l) => [h('code', {}, l.id), l.agent, pill(l.type === 'avoid' ? 'do not repeat' : 'keep doing', l.type === 'avoid' ? 'warn' : 'good'), l.rule, pill(`${l.status}${l.approved_by ? ` · ${l.approved_by}` : ''}`, l.status === 'approved' ? 'good' : l.status === 'retired' ? 'plain' : 'warn'), l.observations.length,
      l.recurrences ? pill(`${l.recurrences}×`, 'bad') : '0', h('div', { class: 'row' }, l.status !== 'approved' && h('button', { class: 'small primary', onclick: () => act({ verb: 'lesson', id: l.id, status: 'approved' }, 'Lesson applied') }, 'Apply'), l.status !== 'retired' && h('button', { class: 'small', onclick: () => act({ verb: 'lesson', id: l.id, status: 'retired' }, 'Lesson retired') }, 'Retire'))];
    return [head('Learning', 'Only things that really happened are recorded. Every lesson cites its evidence.'),
      card('Lessons', table(['Id', 'Agent', 'Kind', 'Rule', 'Status', 'Evidence', 'Repeated after', ''], S.lessons.map(lessonRow), 'No lessons yet. They appear after real tickets: the Coach proposes them from what the engine recorded.')),
      card('What keeps happening', table(['Agent', 'What', 'Kind', 'Times', 'Tickets'], S.patterns.map((p) => [p.agent, h('code', {}, p.signature), pill(p.kind, p.kind === 'mistake' ? 'warn' : p.kind === 'good' ? 'good' : 'plain'), p.count, p.tickets.join(', ')]), 'Nothing has happened twice yet.')),
      card('Recent observations', table(['Id', 'When', 'Ticket', 'Agent', 'Source', 'Fact'], S.observations.map((o) => [h('code', {}, o.id), h('span', { class: 'nowrap muted' }, when(o.at)), o.ticket ? h('a', { href: `#/ticket/${o.ticket}` }, o.ticket) : '', o.agent, o.source, o.fact]), 'No observations yet. The engine records one each time a gate passes or fails, a loop happens or you give feedback.'))];
  },

  people() {
    const S = app.S;
    if (!S.people.enabled) return [head('People', 'Reader profiles for tailored drafts.'), toggle('People profiles are off', 'Turn on to store role, Salesforce knowledge and preferred level of detail for colleagues and clients. Nothing personal is stored.', false, (v) => setCfg('features', 'people_profiles.enabled', v))];
    const f = { name: h('input', { type: 'text', 'aria-label': 'Name' }), role: h('input', { type: 'text', 'aria-label': 'Role' }), company: h('input', { type: 'text', 'aria-label': 'Company' }), side: select(['internal', 'client', 'partner'], 'internal', () => {}, 'Side'), sk: select(['none', 'basic', 'admin', 'developer', 'architect'], 'basic', () => {}, 'Salesforce knowledge'), dl: select(['short', 'medium', 'detailed'], 'medium', () => {}, 'Detail level'), prefers: h('input', { type: 'text', placeholder: 'separate with ;', 'aria-label': 'Prefers' }), avoid: h('input', { type: 'text', placeholder: 'separate with ;', 'aria-label': 'Avoid' }) };
    const split = (v) => v.split(';').map((x) => x.trim()).filter(Boolean);
    const save = () => act({ verb: 'person', name: f.name.value, fields: { role: f.role.value || undefined, company: f.company.value || undefined, side: f.side.value, salesforce_knowledge: f.sk.value, detail_level: f.dl.value, prefers: split(f.prefers.value), avoid: split(f.avoid.value) } }, 'Profile saved');
    const field = (label, el) => h('div', {}, h('label', {}, label, el));
    return [head('People', 'How each reader likes to be written to. Work communication only.'),
      S.people.proposals.length ? card('Suggested by the team (from meetings)', table(['Person', 'Note', 'Seen in', ''], S.people.proposals.map((p) => [p.person, p.note, p.basis, h('div', { class: 'row' }, h('button', { class: 'small primary', onclick: () => act({ verb: 'proposal', id: p.id }) }, 'Add to “prefers”'), h('button', { class: 'small', onclick: () => act({ verb: 'proposal', id: p.id, as: 'avoid' }) }, 'Add to “avoid”'), h('button', { class: 'small', onclick: () => act({ verb: 'proposal', id: p.id, accept: false }) }, 'Dismiss'))]))) : null,
      card('Profiles', table(['Name', 'Side', 'Role', 'Salesforce', 'Detail', 'Prefers', ''], S.people.list.map((p) => [h('strong', {}, p.name), p.side, [p.role, p.company].filter(Boolean).join(', '), p.salesforce_knowledge || '', p.detail_level || '', (p.prefers || []).join('; '), h('button', { class: 'small danger', onclick: () => { if (window.confirm(`Remove the profile of ${p.name}?`)) act({ verb: 'person-remove', name: p.name }); } }, 'Remove')]), 'No profiles yet. Add the first one below.')),
      card('Add or update a profile', h('div', { class: 'grid g3' }, field('Name', f.name), field('Role', f.role), field('Company', f.company), field('Side', f.side), field('Salesforce knowledge', f.sk), field('Detail level', f.dl)), h('div', { class: 'grid g2' }, field('Prefers', f.prefers), field('Avoid', f.avoid)), h('div', { class: 'row' }, h('button', { class: 'primary', onclick: save }, 'Save profile')))];
  },

  meetings() {
    const S = app.S;
    if (!S.meetings.enabled) return [head('Meetings', 'Decisions from meetings, attached to tickets.'), toggle('Meeting notes are off', 'Turn on and choose where your meetings live under Features.', false, (v) => setCfg('features', 'meetings.enabled', v))];
    return [head('Meetings', 'Notes are brought in when a session starts, or with /orgtomo:meetings.'),
      S.meetings.pending.length ? card('Does this meeting concern this ticket?', table(['Meeting', 'Ticket', 'Update', 'Why suggested', ''], S.meetings.pending.map((p) => [`${p.date.slice(0, 10)} ${p.title}`, h('code', {}, p.key), p.update, p.reason, h('div', { class: 'row' }, h('button', { class: 'small primary', onclick: () => act({ verb: 'meeting-link', id: p.id }, 'Attached to the ticket') }, 'Yes, attach'), h('button', { class: 'small', onclick: () => act({ verb: 'meeting-link', id: p.id, accept: false }) }, 'No'))]))) : null,
      card('Stored meetings', table(['Date', 'Title', 'From', 'Tickets'], S.meetings.list.map((x) => [x.date.slice(0, 10), x.title, x.provider, x.tickets.map((k) => h('a', { href: `#/ticket/${k}`, class: 'gap-r' }, k))]), 'No meetings stored yet. They arrive when a session starts, or when you type /orgtomo:meetings in Claude Code.'))];
  },

  async health() {
    const kind = { ok: 'good', warn: 'warn', fail: 'bad', info: 'plain' };
    const box = h('div', {}, loading('Checking…'));
    const checks = (list) => table(['', 'Check', 'Fix'], list.map((c) => [pill(c.level, kind[c.level]), c.message, c.fix ? h('code', {}, c.fix) : '']), 'No checks were run.');
    const run = async (orgs) => {
      box.replaceChildren(loading(orgs ? 'Contacting every org. This can take a minute…' : 'Checking…'));
      try { const d = await api(`/api/doctor${orgs ? '?orgs=1' : ''}`); put(box, orgs ? h('p', { class: 'muted' }, 'This list includes a live check of every org.') : null, checks(d.checks)); } catch (e) { put(box, failure(e, () => run(orgs))); }
    };
    await run(false);
    return [head('Health', 'What is working and what needs attention.', h('button', { onclick: () => run(true) }, 'Also check the orgs'), h('button', { onclick: () => act({ verb: 'sync' }, 'Regenerated') }, 'Regenerate agent files')),
      card(null, box)];
  },
};

// ---------------------------------------------------------------- shell

// [section, key of its name, workbench?]. A workbench section shows the selected project; the others the project the panel was started in.
const NAV = [
  ['wb.nav.work', [['today', 'ui.today', true], ['overview', 'ui.tickets']]],
  ['wb.nav.org', [['explore', 'wb.nav.explore', true], ['map', 'wb.nav.map'], ['brain', 'wb.nav.brain'], ['business', 'wb.nav.business']]],
  ['wb.nav.team', [['agents', 'wb.nav.agents'], ['learning', 'wb.nav.learning'], ['people', 'wb.nav.people'], ['meetings', 'wb.nav.meetings']]],
  ['wb.nav.settings', [['welcome', 'wb.nav.setup', true], ['ask', 'wb.nav.ask', true], ['safety', 'wb.nav.safety'], ['features', 'wb.nav.features'], ['health', 'wb.nav.health']]],
];
const TITLE = Object.fromEntries(NAV.flatMap(([, items]) => items.map(([id, key]) => [id, key])));
let turn = 0;
let shown = '';

/** The project and the language, chosen at the side. Both lists hold ids and names only. */
function drawPickers(W, pid) {
  // a project whose folder cannot be read is in the table on Today with its reason; it cannot be selected
  const list = projectsKnown().projects.filter((p) => p.readable !== false || p.id === pid);
  const pick = document.getElementById('project-pick');
  document.getElementById('project-label').textContent = W.t('ui.project');
  pick.replaceChildren(...list.map((p) => h('option', { value: p.id, selected: p.id === pid }, `${p.demo ? 'DEMO · ' : ''}${p.label || W.t('wb.projects.unnamed')} (${p.id.slice(0, 12)})`)));
  pick.onchange = () => { window.location.hash = `#/today/${pick.value}`; };
  const lang = document.getElementById('language-pick');
  document.getElementById('language-label').textContent = W.t('ui.language');
  lang.replaceChildren(...W.languages.map((l) => h('option', { value: l.id, selected: l.id === W.lang, lang: l.tag }, l.name)));
  lang.onchange = async () => { try { await setLanguage(pid, lang.value); } catch (e) { toast(e.message, true); } await load(); };
  document.querySelector('.skip').textContent = W.t('wb.skip');
  document.getElementById('nav').setAttribute('aria-label', W.t('wb.nav.label'));
}

async function render() {
  const mine = ++turn;
  const [, section = 'today', ...rest] = location.hash.split('/');
  const view = views[section] ? section : 'today';
  const args = rest.map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  const main = document.getElementById('main');
  const moved = shown !== location.hash;
  if (moved && (isWorkbench(view) || ['ticket', 'map', 'health'].includes(view))) main.replaceChildren(loadingNode());
  let pid;
  let W;
  // the words come before anything is drawn: the navigation and the pickers are in the language of the project from the first paint
  try { pid = await selectFor(isWorkbench(view) ? args[0] : currentProject()); W = await loadWords(pid); } catch (e) { main.replaceChildren(failure(e, load)); return; }
  const S = app.S;
  const home = projectsKnown().current;
  const me = projectsKnown().projects.find((p) => p.id === pid) || {};
  // the sections from 0.3 read the project the panel was started in; with another project selected they are not offered
  const legacy = Boolean(S) && pid === home;
  const counts = legacy ? { overview: S.tickets.filter(needsYou).length, business: S.discover.reduce((n, d) => n + (d.questions || []).filter((q) => q.status === 'open').length, 0), learning: S.lessons.filter((l) => l.status === 'proposed').length, people: S.people.proposals.length, meetings: S.meetings.pending.length } : {};
  const on = view === 'ticket' ? 'overview' : view === 'console' ? 'today' : view;
  document.getElementById('nav').replaceChildren(...NAV.map(([group, items]) => h('div', { class: 'nav-group' }, h('span', { class: 'nav-title' }, W.t(group)),
    items.filter(([, , wb]) => wb || legacy).map(([id, key, wb]) => h('a', { href: wb ? `#/${id}/${pid}` : `#/${id}`, class: id === on ? 'on' : '', 'aria-current': id === on ? 'page' : null }, W.t(key), counts[id] ? h('span', { class: 'count', title: W.t('ui.waiting_for_you') }, counts[id]) : null)))));
  document.getElementById('company').textContent = `${me.demo ? 'DEMO · ' : ''}${me.label || ''}`;
  document.getElementById('foot').textContent = legacy ? `Build: ${S.pipeline.build_org} · Brain: ${S.pipeline.brain_base}` : '';
  document.title = `Orgtomo: ${view === 'ticket' || view === 'console' ? args[view === 'console' ? 1 : 0] || '' : W.t(TITLE[view] || 'ui.today')}`;
  drawPickers(W, pid);
  let body;
  const banners = [];
  if (isWorkbench(view)) {
    try { body = await views[view](pid, ...args.slice(1)); } catch (e) { body = [failure(e, () => app.reload())]; }
  } else if (!legacy) {
    body = [h('div', { class: 'state', role: 'status' }, h('h2', {}, W.t('wb.legacy.other_project')), h('p', {}, h('a', { href: `#/today/${pid}` }, W.t('ui.today'))))];
  } else {
    // a demo says so on every screen, also on the ones from 0.3
    if (me.demo) banners.push(h('div', { class: 'banner demo', role: 'note' }, h('strong', {}, 'DEMO'), ' ', W.t('wb.demo.banner')));
    if (W.lang !== 'en') banners.push(h('div', { class: 'banner warn', role: 'note' }, W.t('wb.legacy.english')));
    if (S.errors.length) banners.push(h('div', { class: 'banner bad', role: 'alert' }, h('strong', {}, 'Configuration problems. Nothing runs until they are fixed.'), h('ul', {}, S.errors.map((e) => h('li', {}, e))), h('p', {}, 'Fix the files in orgtomo.config/, then load this page again.')));
    banners.push(...S.warnings.map((w) => h('div', { class: 'banner warn' }, w)));
    try { body = await views[view](...args); } catch (e) { body = [failure(e, () => app.reload())]; }
  }
  if (mine !== turn) return; // a newer page was asked for while this one loaded
  main.replaceChildren(...banners, ...[body].flat(Infinity).filter(Boolean));
  if (moved) { shown = location.hash; window.scrollTo(0, 0); main.focus({ preventScroll: true }); }
}

/** Load what the page needs for the selected project, then draw it. The 0.3 state is loaded only for the project the panel was started in. */
async function load() {
  try {
    const [, section = 'today', first] = location.hash.split('/');
    const pid = await selectFor(isWorkbench(views[section] ? section : 'today') ? first : currentProject());
    app.S = pid === projectsKnown().current ? await api('/api/state') : null;
    await render();
  } catch (e) { document.getElementById('main').replaceChildren(failure(e, load)); }
}
app.reload = load;
app.render = render;
// The skip link moves the keyboard to the content without changing the address.
document.querySelector('.skip').addEventListener('click', (e) => { e.preventDefault(); document.getElementById('main').focus(); });
window.addEventListener('hashchange', () => { const [, section = 'today', first] = location.hash.split('/'); const other = isWorkbench(section) && /^prj_[0-9a-f]+$/.test(first || '') && first !== currentProject(); return other || app.S === undefined ? load() : render(); });
load();
