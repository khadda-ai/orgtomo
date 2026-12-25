// Welcome: open the demo, or set up a project with the wizard.
//
// The wizard is one form. Its fields are the answers the engine checks
// (engine/lib/onboarding.js): the project, its orgs and their roles, the
// pipeline, the API version, the coding tool, the conventions of the team, the
// language, the budget and the first reading of the orgs. A problem is shown
// next to its field and in one list at the top, each with what to do.
//
// There is no field for a password or a token, and no button that starts a
// login. A person logs in with the Salesforce CLI; the wizard takes the alias.
//
// A screen is plain data (see vnode.js).
import { v } from './vnode.js';
import { when, pill, code, table, card, list, command, demoBanner, contextBar, englishNote, problemBox, warnBox, href } from './parts.js';

const BUDGET = ['sf_calls', 'browser_seconds', 'tokens'];

/**
 * The answers of the wizard from the values of its fields (name -> value; a checkbox gives true or false).
 * Orgs and targets are numbered: org.0.name, org.0.alias, target.1.tool, ...
 */
export function answersFrom(values) {
  const get = (k) => (values[k] === undefined || values[k] === null ? '' : values[k]);
  const rowsOf = (prefix, fields) => { const n = Object.keys(values).filter((k) => k.startsWith(`${prefix}.`)).map((k) => Number(k.split('.')[1])).filter(Number.isInteger); return [...new Set(n)].sort((a, b) => a - b).map((i) => Object.fromEntries(fields.map((f) => [f, get(`${prefix}.${i}.${f}`)]))); };
  const orgs = rowsOf('org', ['name', 'alias', 'role', 'host']).filter((o) => [o.name, o.alias, o.host].some((x) => String(x).trim()));
  const targets = rowsOf('target', ['org', 'tool', 'retest']).filter((t) => String(t.org).trim()).map((t) => ({ ...t, retest: t.retest === true }));
  return {
    project: { name: String(get('project.name')) },
    orgs: orgs.map((o) => ({ name: String(o.name).trim(), alias: String(o.alias).trim(), role: String(o.role), host: String(o.host).trim() })),
    pipeline: { build_org: String(get('pipeline.build_org')), targets, autonomy: String(get('pipeline.autonomy')) },
    api_version: String(get('api_version')).trim(),
    hosts: Object.keys(values).filter((k) => k.startsWith('host.') && values[k] === true).map((k) => k.slice('host.'.length)),
    conventions: { author: String(get('conventions.author')).trim(), change_line_required: get('conventions.change_line_required') === true, class_header_required: get('conventions.class_header_required') === true },
    language: String(get('language')),
    budget: Object.fromEntries(BUDGET.map((k) => [k, String(get(`budget.${k}`)).trim()])),
    first_sync: { orgs: Object.keys(values).filter((k) => k.startsWith('sync.') && values[k] === true).map((k) => k.slice('sync.'.length)) },
  };
}

/** The problems of one field, shown under it. `field` is the name the engine gives (orgs[0].alias, project.name, ...). */
const under = (problems, test) => { const mine = problems.filter((p) => test(p.field)); return mine.length ? v('p', { class: 'field-problem', role: 'alert' }, mine.map((p) => p.fix).join(' ')) : null; };

function reportCard(report, W) {
  if (!report?.orgs?.length) return null;
  const rows = (items) => items.map((x) => [x.area, x.why]);
  return card(W.tx('wb.report.title'), v('p', { class: 'muted' }, W.tx('wb.report.text')), report.orgs.map((o) => [
    v('h3', {}, code(o.org), ' ', pill(W.t(`wb.report.state.${o.state}`), o.state === 'read' ? 'good' : o.state === 'read_with_gaps' ? 'warn' : 'plain'), o.verified_at ? [' ', v('span', { class: 'muted' }, when(o.verified_at))] : null),
    o.state === 'never_read' ? v('p', { class: 'muted' }, W.tx('wb.report.never')) : null,
    o.visible.length ? table(`${W.t('wb.report.visible')} ${o.org}`, [W.t('wb.report.kind'), W.t('wb.report.listed'), W.t('wb.report.read'), W.t('wb.report.complete')], o.visible.map((x) => [code(x.type), x.listed === null || x.listed === undefined ? W.t('state.unknown') : String(x.listed), x.read === null || x.read === undefined ? W.t('state.unknown') : String(x.read), x.complete ? W.t('wb.yes') : pill(W.t('wb.no'), 'warn')]), '') : null,
    o.skipped.length ? [v('h4', {}, W.tx('wb.report.skipped')), table(`${W.t('wb.report.skipped')} ${o.org}`, [W.t('wb.report.area'), W.t('wb.report.why')], rows(o.skipped), '')] : null,
    o.restricted.length ? [v('h4', {}, W.tx('wb.report.restricted')), table(`${W.t('wb.report.restricted')} ${o.org}`, [W.t('wb.report.area'), W.t('wb.report.why')], rows(o.restricted), '')] : null,
    o.failed.length ? [v('h4', {}, W.tx('wb.report.failed')), table(`${W.t('wb.report.failed')} ${o.org}`, [W.t('wb.report.area'), W.t('wb.report.why')], rows(o.failed), '')] : null]));
}

/**
 * @param {object} state the answer of /api/p/<project>/onboarding
 * @param {object} W the words (see words.js)
 * @param {{answers?: object, check?: object, preview?: object, saved?: object, sync?: object, demo?: object, extra_orgs?: number, extra_targets?: number}} ui what the person did on this screen so far
 * @returns {object[]} the screen as plain nodes
 */
export function welcomeScreen(state, W, ui = {}) {
  const p = state.project;
  const a = ui.answers || state.answers;
  const o = state.options;
  const problems = ui.check?.problems || [];
  const field = (label, name, value, more = {}) => v('label', {}, label, v('input', { type: 'text', name, value: String(value ?? ''), autocomplete: 'off', ...more }));
  const pick = (label, name, options, value, more = {}) => v('label', {}, label, v('select', { name, ...more }, options.map((x) => v('option', { value: x.value ?? x, selected: (x.value ?? x) === value }, x.text ?? x))));
  const tick = (label, name, checked) => v('label', { class: 'tick' }, v('input', { type: 'checkbox', name, checked: Boolean(checked) }), ' ', label);
  const orgRows = [...a.orgs, ...Array.from({ length: Math.max(ui.extra_orgs || 0, a.orgs.length ? 0 : 1) }, () => ({ name: '', alias: '', role: '', host: '' }))];
  const targetRows = [...(a.pipeline.targets || []), ...Array.from({ length: ui.extra_targets || 0 }, () => ({ org: '', tool: '', retest: false }))];
  const names = a.orgs.map((x) => x.name).filter(Boolean);
  const roleWord = (r) => ({ value: r, text: `${r}: ${W.t(`wb.role.${r}`)}` });

  const demo = v('section', { class: 'card' }, v('h2', {}, W.tx('wb.welcome.demo.title')), v('p', {}, W.tx('wb.welcome.demo.text')),
    v('div', { class: 'row' }, v('label', { class: 'grow' }, W.tx('wb.welcome.demo.folder'), v('input', { type: 'text', id: 'demo-folder', autocomplete: 'off', placeholder: 'orgtomo-demo' })),
      v('button', { class: 'primary', on: { click: { do: 'demo', value_from: { folder: 'demo-folder' } } } }, W.t('wb.welcome.demo.make'))),
    ui.demo ? (ui.demo.error ? problemBox(ui.demo.error) : [v('p', { role: 'status' }, pill('DEMO', 'warn'), ' ', W.tx('wb.welcome.demo.made'), ' ', code(ui.demo.workspace)),
      table(W.t('wb.welcome.demo.tickets'), [W.t('wb.ticket'), W.t('wb.status'), W.t('wb.stage')], (ui.demo.tickets || []).map((t) => [code(t.key), W.t(`status.${t.status}`), t.stage]), ''),
      v('div', { class: 'row' }, v('button', { on: { click: { do: 'pick-project', project: ui.demo.project } } }, W.t('wb.welcome.demo.open')))]) : null);

  const wizard = v('section', { class: 'card', id: 'wizard' }, v('h2', {}, W.tx('wb.wizard.title')),
    p.demo ? warnBox(W.t('wb.wizard.demo_fixed')) : null,
    v('p', { class: 'banner note', role: 'note' }, W.tx('wb.wizard.no_secrets')),
    problems.length ? problemBox(W.t('wb.wizard.problems', { count: problems.length }), problems.map((x) => x.fix)) : ui.check?.ok ? v('p', { class: 'banner good', role: 'status' }, W.tx('wb.wizard.ok')) : null,

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.project')), field(W.tx('wb.wizard.project.name'), 'project.name', a.project.name, { required: true }), under(problems, (f) => f === 'project.name')),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.orgs')), v('p', { class: 'muted' }, W.tx('wb.wizard.orgs.text')),
      orgRows.map((org, i) => v('div', { class: 'grid g4 org-row', role: 'group', 'aria-label': W.t('wb.wizard.org.n', { n: i + 1 }) },
        field(W.tx('wb.wizard.org.name'), `org.${i}.name`, org.name), field(W.tx('wb.wizard.org.alias'), `org.${i}.alias`, org.alias),
        pick(W.tx('ui.role'), `org.${i}.role`, [{ value: '', text: W.t('wb.wizard.choose') }, ...o.roles.map(roleWord)], org.role),
        field(W.tx('wb.wizard.org.host'), `org.${i}.host`, org.host),
        under(problems, (f) => f.startsWith(`orgs[${i}]`)))),
      under(problems, (f) => f === 'orgs'),
      v('div', { class: 'row' }, v('button', { on: { click: { do: 'wizard', add: 'org' } } }, W.t('wb.wizard.org.add')))),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.pipeline')), v('p', { class: 'muted' }, W.tx('wb.wizard.pipeline.text')),
      pick(W.tx('wb.wizard.build_org'), 'pipeline.build_org', [{ value: '', text: W.t('wb.wizard.choose') }, ...names], a.pipeline.build_org), under(problems, (f) => f === 'pipeline.build_org'),
      targetRows.map((t, i) => v('div', { class: 'grid g3 target-row', role: 'group', 'aria-label': W.t('wb.wizard.target.n', { n: i + 1 }) },
        pick(W.tx('wb.wizard.target.org'), `target.${i}.org`, [{ value: '', text: W.t('wb.wizard.choose') }, ...names], t.org),
        pick(W.tx('wb.wizard.target.tool'), `target.${i}.tool`, [{ value: '', text: W.t('wb.wizard.choose') }, ...o.tools], t.tool),
        tick(W.tx('wb.wizard.target.retest'), `target.${i}.retest`, t.retest),
        under(problems, (f) => f.startsWith(`pipeline.targets[${i}]`)))),
      v('div', { class: 'row' }, v('button', { on: { click: { do: 'wizard', add: 'target' } } }, W.t('wb.wizard.target.add'))),
      pick(W.tx('wb.wizard.autonomy'), 'pipeline.autonomy', o.autonomy.map((x) => ({ value: x, text: `${x}: ${W.t(`wb.autonomy.${x}`)}` })), a.pipeline.autonomy), under(problems, (f) => f === 'pipeline.autonomy' || f === 'config')),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.version')), field(W.tx('wb.wizard.api_version'), 'api_version', a.api_version, { placeholder: '62.0', inputmode: 'decimal' }), under(problems, (f) => f === 'api_version')),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.host')), v('p', { class: 'muted' }, W.tx('wb.wizard.host.text')), o.hosts.map((h) => tick(code(h), `host.${h}`, a.hosts.includes(h))), under(problems, (f) => f === 'hosts')),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.conventions')), field(W.tx('wb.wizard.conventions.author'), 'conventions.author', a.conventions.author),
      tick(W.tx('wb.wizard.conventions.change_line'), 'conventions.change_line_required', a.conventions.change_line_required), tick(W.tx('wb.wizard.conventions.header'), 'conventions.class_header_required', a.conventions.class_header_required)),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.language')), pick(W.tx('ui.language'), 'language', W.languages.map((l) => ({ value: l.id, text: `${l.name} (${l.english})` })), a.language), under(problems, (f) => f === 'language')),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.budget')), v('p', { class: 'muted' }, W.tx('wb.wizard.budget.text')),
      BUDGET.map((k) => [field([W.tx(`wb.wizard.budget.${k}`), ' ', code(k)], `budget.${k}`, a.budget[k], { inputmode: 'numeric' }), under(problems, (f) => f === `budget.${k}`)])),

    v('fieldset', {}, v('legend', {}, W.tx('wb.wizard.step.first_sync')), v('p', { class: 'muted' }, W.tx('wb.wizard.sync.text')),
      a.orgs.filter((x) => x.name && x.role !== 'production').map((x) => tick([code(x.name), ` (${x.role})`], `sync.${x.name}`, (a.first_sync?.orgs || []).includes(x.name))),
      a.orgs.filter((x) => x.role === 'production').map((x) => v('p', { class: 'muted' }, code(x.name), ': ', W.tx('ui.production_not_connected'))),
      under(problems, (f) => f === 'first_sync.orgs')),

    v('div', { class: 'row' },
      v('button', { on: { click: { do: 'wizard-check' } } }, W.t('wb.wizard.check')),
      v('button', { on: { click: { do: 'wizard-check', preview: true } } }, W.t('wb.wizard.preview')),
      v('button', { class: 'primary', disabled: Boolean(p.demo), on: { click: { do: 'wizard-apply' } } }, W.t('wb.wizard.save')),
      v('button', { disabled: Boolean(p.demo), on: { click: { do: 'first-sync' } } }, W.t('wb.wizard.sync'))),

    ui.preview?.ok ? v('div', { class: 'peek' }, v('h3', {}, W.tx('wb.wizard.preview.title')),
      v('h4', {}, W.tx('wb.wizard.preview.writes')), list(ui.preview.writes),
      v('h4', {}, W.tx('wb.wizard.preview.reads')), ui.preview.reads.length ? list(ui.preview.reads.map((r) => [code(r.org), ' (', code(r.alias), '): ', r.what.join('; ')])) : v('p', { class: 'muted' }, W.tx('wb.wizard.preview.no_reads')),
      v('h4', {}, W.tx('wb.wizard.preview.never')), list(ui.preview.never),
      ui.preview.skipped.length ? [v('h4', {}, W.tx('wb.report.skipped')), list(ui.preview.skipped.map((s) => [code(s.org), ': ', s.why]))] : null) : null,
    ui.saved ? (ui.saved.error ? problemBox(ui.saved.error) : v('p', { class: 'banner good', role: 'status' }, W.tx('wb.wizard.saved', { count: (ui.saved.saved || []).length }))) : null,
    ui.sync ? (ui.sync.error ? problemBox(ui.sync.error) : [
      ui.sync.stopped ? problemBox(W.t('wb.wizard.sync.stopped', { org: ui.sync.stopped.org }), [ui.sync.stopped.why, ui.sync.stopped.fix], ui.sync.not_contacted.length ? v('p', {}, W.tx('wb.wizard.sync.not_contacted', { orgs: ui.sync.not_contacted.join(', ') })) : null) : null,
      ui.sync.read.length ? v('p', { role: 'status' }, W.tx('wb.wizard.sync.read', { orgs: ui.sync.read.map((r) => r.org).join(', ') })) : null]) : null);

  return [
    demoBanner(p, W),
    v('div', { class: 'head' }, v('div', {}, v('h1', {}, W.tx('wb.welcome.title')), v('p', {}, W.tx('wb.welcome.sub')))),
    contextBar(W, { project: p, actor: p.actor }),
    state.config.errors.length ? problemBox(W.t('wb.today.config_broken'), state.config.errors) : null,
    demo, wizard,
    reportCard(ui.sync?.report || state.report, W),
    card(W.tx('wb.welcome.terminal'), v('p', { class: 'muted' }, W.tx('wb.welcome.terminal.text')), command('orgtomo demo <folder>'), v('p', {}, v('a', { href: href.today(p.id) }, W.tx('ui.today')))),
    englishNote(W),
  ];
}
