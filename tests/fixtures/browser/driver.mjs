// A stand-in browser for the offline tests: a small page model in front of the
// synthetic org (world.mjs). It implements the driver contract of
// engine/lib/browser/driver.js, so the engine drives it exactly like the real
// Playwright driver.
//
// What it models, because the engine's rules depend on it:
//   - a profile folder holds cookies; a cookie is a login for one host family
//   - a one-time login link works once
//   - every time a page is drawn, every element gets a new id, and positional
//     references (e1, e2, ...) are given out again from the top
//   - controls have a role, an accessible name and containers (dialog, row, region)
//   - a dialog keeps the keyboard focus inside it; Tab, Enter and Escape work
//   - a related list arrives late and can be drawn again between a look and a click
//   - a save can be refused (validation), can lose its answer after the server
//     stored it, and a session can run out and ask for a second sign-in step
//
// Every request is written to a journal (one line each: who, where, what, how
// it ended), so two runs can be compared and a test can count clicks.
import path from 'node:path';
import { rng } from '../sim.mjs';
import { openWorld, readProfile, setCookie, redeem, newSession, saveCase, createTask, completeTask, createFollowUp, escalate, journalLine, clock, setReachable } from './world.mjs';

const err = (code, message) => Object.assign(new Error(message), { code });
const FOCUSABLE = ['button', 'textbox', 'combobox', 'radio', 'option', 'link'];
const PRIORITIES = ['Low', 'Medium', 'High'];

/**
 * @param {{worlds: object[], journal?: string}} opts worlds: the orgs this browser can reach; journal: file the journal is appended to
 */
export function createStandinDriver({ worlds, journal = null }) {
  const net = { worlds, journal: journal || worlds[0].file, byHost: (host) => worlds.find((w) => w.hosts().includes(host)) || null };
  return { name: 'stand-in', worlds, open: async ({ profileDir }) => openHandle(net, profileDir) };
}
/** Entry for the engine's own loader (safety.yaml: browser.journeys.driver): the worlds come from the environment. */
export function createDriver() {
  return createStandinDriver({ worlds: JSON.parse(process.env.FAKE_BROWSER_WORLDS || '[]').map(openWorld) });
}

function openHandle(net, profileDir) {
  const profile = path.basename(profileDir);
  const h = { profileDir, profile, pages: [{ kind: 'blank', url: 'about:blank', world: null, ui: {}, dom: null, generation: 0 }], raw: [], closed: false, rand: null };
  const main = () => h.pages[0];
  const cookie = (world) => readProfile(profileDir).cookies[world.host]?.sid || null;
  const sessionOf = (world) => { const sid = world && cookie(world); const s = sid && world.read().sessions[sid]; return s && !s.expired ? s : null; };
  const actorOf = (page) => (page.world ? sessionOf(page.world)?.userId || null : null);
  const originOf = (page) => { try { return new URL(page.url).origin; } catch { return page.url; } };
  net.opened = (net.opened || 0) + 1;
  const nth = net.opened;
  const nextRand = () => { h.rand ||= rng((net.worlds[0].read().seed || 1) * 131 + nth); return h.rand(); };

  /** Journal one request and run it. A page request also moves the logical clock and the scripted events of the org. */
  const op = (name, scope, run, { pageOp = false } = {}) => {
    if (h.closed) throw err('CLOSED', 'the browser is closed');
    const page = main();
    const world = page.world;
    let t = null;
    if (world) {
      t = world.update((s) => {
        s.tick += 1;
        if (pageOp && sessionOf(world)) {
          s.ops += 1;
          if (s.rules.expire_after_ops && s.ops === s.rules.expire_after_ops) { for (const x of Object.values(s.sessions)) x.expired = true; if (s.rules.second_step_on_relogin) s.mfa = true; }
          if (s.rules.swap_user_after_ops && s.ops === s.rules.swap_user_after_ops.n) { const other = Object.values(s.users).find((u) => u.persona === s.rules.swap_user_after_ops.persona); for (const x of Object.values(s.sessions)) x.userId = other.id; }
        }
        return clock(s);
      });
    }
    if (pageOp) syncAuth(page);
    const entry = { t, adapter: 'browser', scope: { origin: originOf(page), actor: actorOf(page), profile, ...scope }, op: name };
    try { const out = run(entry); entry.outcome ||= 'ok'; journalLine(net.journal, entry); return out; } catch (e) { entry.outcome = e.fault ? `fault:${e.fault}` : `denied:${e.code || 'error'}`; journalLine(net.journal, entry); throw e; }
  };

  // ---------------------------------------------------------------- navigation

  function show(page, urlText, { redirect = false } = {}) {
    const u = new URL(urlText);
    const world = net.byHost(u.hostname);
    if (redirect) h.raw.push({ type: 'navigation', url: urlText });
    Object.assign(page, { world, dom: null, ui: {} });
    if (!world) { Object.assign(page, { kind: 'external', url: `${u.origin}${u.pathname}` }); return; }
    const s = world.read();
    if (!sessionOf(world)) { Object.assign(page, { kind: 'login', url: `https://${s.host}/` }); if (u.hostname !== s.host) h.raw.push({ type: 'navigation', url: `https://${s.host}/?ec=302&startURL=${encodeURIComponent(u.pathname)}` }); return; }
    const m = /^\/lightning\/r\/([A-Za-z0-9_]+)\/([A-Za-z0-9]{15,18})\/view$/.exec(u.pathname);
    page.url = `https://${s.lightningHost}${u.pathname}`;
    if (u.hostname !== s.lightningHost) h.raw.push({ type: 'navigation', url: page.url });
    if (m && m[1] === 'Case' && s.records.Case[m[2]]) Object.assign(page, { kind: 'record', route: { object: 'Case', id: m[2] }, ui: { dialog: null, toast: null, focus: null, loading: Number(s.rules.list_delay || 0), flip: false } });
    else if (m && m[1] === 'Report') page.kind = 'report';
    else if (u.pathname === '/lightning/page/home') {
      page.kind = 'home';
      if (s.rules.home_redirect && !redirect) show(page, s.rules.home_redirect, { redirect: true });
    } else page.kind = 'missing';
  }
  /** A page of an org whose session ended falls back to the login screen. */
  function syncAuth(page) {
    if (page.world && ['home', 'record', 'report', 'missing'].includes(page.kind) && !sessionOf(page.world)) {
      const s = page.world.read();
      Object.assign(page, { kind: 'login', url: `https://${s.host}/`, dom: null, ui: {} });
      h.raw.push({ type: 'navigation', url: `https://${s.host}/?ec=302&startURL=%2F` });
    }
  }

  // ---------------------------------------------------------------- drawing a page

  function draw(page) {
    const nodes = [];
    const stack = [];
    const add = (key, role, name, o = {}) => { const n = { key, role, name, path: [...stack], visible: o.visible !== false, enabled: o.enabled !== false, value: o.value, focusable: FOCUSABLE.includes(role) }; nodes.push(n); return n; };
    const inside = (key, role, name, fn) => { add(key, role, name); stack.push(key); fn(); stack.pop(); };
    const s = page.world?.read();
    const user = s && s.users[actorOf(page)];
    const ui = page.ui;
    if (page.kind === 'login') { add('login.h', 'heading', 'Log In'); add('login.user', 'textbox', 'Username'); add('login.pass', 'textbox', 'Password'); add('login.go', 'button', 'Log In'); }
    if (page.kind === 'challenge') { add('mfa.h', 'heading', 'Verify Your Identity'); add('mfa.code', 'textbox', 'Verification Code'); add('mfa.go', 'button', 'Verify'); }
    if (page.kind === 'home') add('home.h', 'heading', 'Home');
    if (page.kind === 'report') add('report.h', 'heading', 'Open Cases Report');
    if (page.kind === 'missing') add('missing.h', 'heading', 'Page not found');
    if (page.kind === 'record') {
      const rec = s.records.Case[page.route.id];
      inside('main', 'main', `Case ${rec.CaseNumber}`, () => {
        add('page.h', 'heading', `Case ${rec.CaseNumber}`);
        if (user.perms.includes('edit_case')) add('page.edit', 'button', 'Edit');
        if (user.perms.includes('escalate') || s.rules.escalate_exposed) add('page.escalate', 'button', 'Escalate');
        add('page.followup', 'button', 'New Follow-up');
        add('page.logtask', 'button', 'Log Task');
        add('page.report', 'button', 'Open Report');
        if (s.rules.page_save_button) { add('page.save', 'button', 'Save'); add('page.cancel', 'button', 'Cancel'); }
        if (ui.toast) add('toast', ui.toast.kind === 'error' ? 'alert' : 'status', ui.toast.text);
        inside('tasks', 'region', 'Tasks', () => {
          if (ui.loading > 0) { add('tasks.loading', 'status', 'Loading tasks'); return; }
          const rows = Object.values(s.records.Task).filter((t) => t.WhatId === rec.Id).sort((a, b) => a.Task_Number__c.localeCompare(b.Task_Number__c));
          for (const t of ui.flip ? rows.reverse() : rows) inside(`task:${t.Id}`, 'row', `${t.Task_Number__c} ${t.Subject}`, () => { add(`task.status:${t.Id}`, 'cell', t.Status); add(`task.complete:${t.Id}`, 'button', 'Complete', { enabled: t.Status !== 'Completed' }); });
        });
      });
      const d = ui.dialog;
      if (d?.kind === 'edit') {
        inside('edit', 'dialog', 'Edit Case', () => {
          add('edit.subject', 'textbox', 'Subject', { value: d.draft.Subject ?? '' });
          add('edit.priority', 'combobox', 'Priority', { value: d.draft.Priority });
          add('edit.reason', 'textbox', 'Escalation Reason', { value: d.draft.Escalation_Reason__c ?? '' });
          add('edit.contact', 'combobox', 'Contact', { value: d.lookup?.query ?? (s.records.Contact[d.draft.ContactId]?.Name || '') });
          if (d.lookup?.open) inside('edit.results', 'listbox', 'Contact results', () => { for (const c of Object.values(s.records.Contact).filter((c) => c.Name.toLowerCase().includes(d.lookup.query.toLowerCase()))) add(`edit.option:${c.Id}`, 'option', `${c.Name} • ${c.Account_Label__c}`); });
          if (d.error) add('edit.error', 'alert', d.error);
          add('edit.cancel', 'button', 'Cancel');
          add('edit.save', 'button', s.rules.save_label || 'Save', { visible: !s.rules.hidden_save });
          if (s.rules.twin_save) add('edit.save2', 'button', s.rules.save_label || 'Save');
        });
      }
      if (d?.kind === 'flow') {
        inside('flow', 'dialog', 'New Follow-up', () => {
          if (d.error) add('flow.error', 'alert', d.error);
          if (d.screen === 1) {
            inside('flow.types', 'radiogroup', 'Follow-up type', () => { for (const t of ['Call', 'Visit']) add(`flow.radio:${t}`, 'radio', t, { value: d.type === t ? 'checked' : '' }); });
            add('flow.cancel', 'button', 'Cancel');
            add('flow.next', 'button', 'Next');
          } else {
            add('flow.note', 'textbox', `${d.type} note`, { value: d.note });
            add('flow.prev', 'button', 'Previous');
            add('flow.finish', 'button', 'Finish');
          }
        });
      }
      if (d?.kind === 'log') inside('log', 'dialog', 'Log Task', () => { if (d.error) add('log.error', 'alert', d.error); add('log.subject', 'textbox', 'Task subject', { value: d.subject }); add('log.cancel', 'button', 'Cancel'); add('log.save', 'button', 'Save'); });
    }
    // Every drawing gives every element a new id; positional references start again at e1.
    page.dom = nodes.map((n, i) => ({ ...n, id: `el_${Math.floor(nextRand() * 0xffffffff).toString(16).padStart(8, '0')}`, ref: `e${i + 1}` }));
    page.generation += 1;
  }
  const dom = (page) => { if (!page.dom) draw(page); return page.dom; };
  const dirty = (page) => { page.dom = null; };

  function find(page, locator) {
    const match = (n, l) => n.role === l.role && (l.name === undefined || (l.exact === false ? n.name.toLowerCase().includes(String(l.name).toLowerCase()) : n.name === l.name));
    const within = (l) => {
      let pool = dom(page);
      if (l.scope) {
        const outer = within(l.scope);
        if (outer.problem) return outer;
        const places = outer.list.filter((n) => n.visible);
        if (places.length !== 1) return { problem: { scope: l.scope, count: places.length } };
        pool = pool.filter((n) => n.path.includes(places[0].key));
      }
      return { list: pool.filter((n) => match(n, l)) };
    };
    return within(locator);
  }

  // ---------------------------------------------------------------- what a control does

  const toast = (page, text, kind = 'success') => { page.ui.toast = { text, kind }; };
  /** A scripted loss of the answer: the server did the work, the browser never hears about it. */
  function loseAnswer(world, name) {
    return world.update((s) => { const f = s.rules.lose_response; if (!f || f.name !== name || !(f.times > 0)) return false; f.times -= 1; return f.org_unreachable ? 'outage' : true; });
  }
  function activate(page, node, entry) {
    const { world, ui } = page;
    const key = node.key;
    const actor = actorOf(page);
    const d = ui.dialog;
    const send = (label, work) => {
      // A scripted loss of the request: the connection drops before the server gets anything.
      if (world.update((s) => { const f = s.rules.lose_request; if (!f || f.name !== label || !(f.times > 0)) return false; f.times -= 1; return true; })) { entry.outcome = 'fault:request_lost'; throw Object.assign(err('TRANSPORT_LOST', 'the connection was lost before the request was sent'), { fault: 'request_lost' }); }
      const lost = loseAnswer(world, label);
      const out = world.update(work);
      // Scripted deaths of the whole process: right after the server did the work, or at the next look at the windows after it.
      const crash = world.update((s) => { const c = s.rules.crash; if (!c || c.name !== label || c.done) return null; if (c.when === 'after-send') c.done = true; else c.armed = true; return c.when; });
      if (crash === 'after-send') process.exit(86);
      if (lost === 'outage') setReachable(world.read(), false); // the whole connection is down: the CLI cannot ask the org either
      if (lost) { entry.outcome = 'fault:lost'; throw Object.assign(err('TRANSPORT_LOST', 'the connection was lost while waiting for the answer'), { fault: 'lost' }); }
      return out;
    };
    const reloadList = () => { ui.loading = Number(world.read().rules.list_delay || 0); };
    if (key === 'page.edit') { const r = world.read().records.Case[page.route.id]; ui.dialog = { kind: 'edit', base: { ...r }, draft: { Subject: r.Subject, Priority: r.Priority, Escalation_Reason__c: r.Escalation_Reason__c, ContactId: r.ContactId }, error: null, lookup: null }; ui.focus = 'edit.subject'; ui.toast = null; } else if (key === 'edit.cancel' || key === 'flow.cancel' || key === 'log.cancel' || key === 'page.cancel') { ui.dialog = null; ui.focus = null; } else if (key === 'edit.save' || key === 'edit.save2') {
      const changes = Object.fromEntries(Object.entries(d.draft).filter(([k, v]) => (d.base[k] ?? null) !== (v === '' ? null : v ?? null)).map(([k, v]) => [k, v === '' && k !== 'Subject' ? null : v]));
      const r = send('Save', (s) => saveCase(s, page.route.id, changes, actor));
      if (r.ok) { ui.dialog = null; ui.focus = null; toast(page, 'Case saved'); reloadList(); } else d.error = `Review the errors on this page. ${r.error}`;
    } else if (key === 'page.save') toast(page, 'Changes saved');
    else if (key === 'page.escalate') { const r = send('Escalate', (s) => escalate(s, page.route.id, actor)); toast(page, r.ok ? 'Case escalated' : r.error, r.ok ? 'success' : 'error'); } else if (key === 'page.followup') { ui.dialog = { kind: 'flow', screen: 1, type: null, note: '', error: null }; ui.focus = 'flow.radio:Call'; } else if (key.startsWith('flow.radio:')) d.type = key.split(':')[1];
    else if (key === 'flow.next') {
      if (!d.type) d.error = 'Select a follow-up type.'; else {
        d.error = null; d.screen = 2; ui.focus = 'flow.note';
        if (world.read().rules.flow_commits_on_next) send('Next', (s) => createFollowUp(s, page.route.id, d.type, null, actor)); // a planted defect: a write on every Next
      }
    } else if (key === 'flow.prev') { d.screen = 1; ui.focus = `flow.radio:${d.type}`; } else if (key === 'flow.finish') { const r = send('Finish', (s) => createFollowUp(s, page.route.id, d.type, d.note, actor)); if (r.ok) { ui.dialog = null; ui.focus = null; toast(page, 'Follow-up created'); } else d.error = r.error; } else if (key === 'page.logtask') { ui.dialog = { kind: 'log', subject: '', error: null }; ui.focus = 'log.subject'; } else if (key === 'log.save') { const r = send('Save', (s) => createTask(s, page.route.id, d.subject, actor)); if (r.ok) { ui.dialog = null; ui.focus = null; toast(page, 'Task created'); reloadList(); } else d.error = r.error; } else if (key.startsWith('task.complete:')) { const r = send('Complete', (s) => completeTask(s, key.split(':')[1], actor)); toast(page, r.ok ? 'Task completed' : r.error, r.ok ? 'success' : 'error'); reloadList(); } else if (key.startsWith('edit.option:')) { d.draft.ContactId = key.split(':')[1]; d.lookup = null; } else if (key === 'page.report') {
      const s = world.read();
      const where = s.rules.report_link;
      const inOrg = `https://${s.lightningHost}/lightning/r/Report/00O000000000001AAA/view`;
      const out = 'https://reports.other-site.example.test/shared/open-cases?token=NOT-A-REAL-TOKEN';
      if (where === 'bounce') { h.raw.push({ type: 'navigation', url: out }); show(page, `https://${s.lightningHost}/lightning/r/Case/${page.route.id}/view`, { redirect: true }); } // through another site and back
      else if (where === 'popup-out-closed') h.raw.push({ type: 'popup', url: out }); // a window on another site that closed itself again
      else if (where === 'redirect-out') show(page, out, { redirect: true });
      else if (where === 'popup-out') { h.pages.push({ kind: 'external', url: 'https://reports.other-site.example.test/shared/open-cases', world: null, ui: {}, dom: null, generation: 0 }); h.raw.push({ type: 'popup', url: out }); } else if (where === 'popup-in') { const p = { kind: 'blank', url: 'about:blank', world: null, ui: {}, dom: null, generation: 0 }; show(p, inOrg); h.pages.push(p); h.raw.push({ type: 'popup', url: inOrg }); } else show(page, inOrg, { redirect: true });
      return;
    }
    dirty(page);
  }
  function setValue(page, node, action, value) {
    const d = page.ui.dialog;
    const key = node.key;
    if (action === 'select') { if (key !== 'edit.priority' || !PRIORITIES.includes(value)) throw err('NOT_ACTIONABLE', `${node.name} has no option ${value}`); d.draft.Priority = value; } else if (key === 'edit.subject') d.draft.Subject = value;
    else if (key === 'edit.reason') d.draft.Escalation_Reason__c = value;
    else if (key === 'edit.contact') d.lookup = { open: true, query: value };
    else if (key === 'flow.note') d.note = value;
    else if (key === 'log.subject') d.subject = value;
    else throw err('NOT_ACTIONABLE', `${node.name} takes no text`);
    dirty(page);
  }
  const focusRing = (page) => { const top = page.ui.dialog ? { edit: 'edit', flow: 'flow', log: 'log' }[page.ui.dialog.kind] : null; return dom(page).filter((n) => n.focusable && n.visible && n.enabled && (!top || n.path.includes(top))); };

  // ---------------------------------------------------------------- the driver contract

  const handle = {
    async goto(urlText) {
      const u = new URL(urlText);
      h.raw.push({ type: 'navigation', url: urlText }); // raw, as a real browser log would hold it; the engine filters it
      const login = u.pathname === '/secur/frontdoor.jsp';
      return op(login ? 'login' : 'goto', { host: u.hostname, ...(login ? {} : { path: u.pathname }) }, () => {
        const page = main();
        const world = net.byHost(u.hostname);
        if (!login || !world) { show(page, urlText); return; }
        const got = world.update((s) => {
          const r = redeem(s, u.searchParams.get('otp'));
          if (!r) return null;
          if (s.mfa) return { challenge: true };
          const as = s.rules.login_as ? Object.values(s.users).find((x) => x.persona === s.rules.login_as).id : r.userId;
          return { sid: newSession(s, as) };
        });
        const s = world.read();
        if (got?.sid) setCookie(profileDir, s, got.sid);
        if (got?.challenge) { Object.assign(page, { world, kind: 'challenge', url: `https://${s.host}/_ui/identity/verification/method`, dom: null, ui: {} }); h.raw.push({ type: 'navigation', url: page.url }); return; }
        show(page, s.rules.login_redirect || `https://${s.lightningHost}${u.searchParams.get('startURL') || '/lightning/page/home'}`, { redirect: true });
      });
    },
    async drain() { return h.raw.splice(0); },
    async pages() {
      const w = main().world;
      if (w && w.update((s) => { const c = s.rules.crash; if (!c?.armed || c.done) return false; c.done = true; return true; })) process.exit(86);
      for (const p of h.pages) syncAuth(p);
      return h.pages.map((p) => ({ url: p.url }));
    },
    async signedIn() { const p = main(); syncAuth(p); return p.kind === 'login' ? 'login' : p.kind === 'challenge' ? 'challenge' : p.world && sessionOf(p.world) ? 'yes' : 'unknown'; },
    async whoami(i = 0) { const p = h.pages[i]; const user = p && actorOf(p); return { user_id: user, org_id: user ? p.world.read().orgId : null }; },
    async sessionHosts() { return Object.entries(readProfile(profileDir).cookies).filter(([, c]) => c?.sid).map(([host]) => host); },
    async resolve(locator, { expect = 'some' } = {}) {
      return op('resolve', { role: locator.role, name: locator.name }, () => {
        const page = main();
        let r = find(page, locator);
        const shown = () => (r.problem ? 0 : r.list.filter((n) => n.visible).length);
        // Wait for the page to settle, as a browser driver does: late content arrives before the answer is given.
        while (page.ui.loading > 0 && (expect === 'none' ? shown() > 0 : shown() === 0)) { page.ui.loading -= 1; dirty(page); r = find(page, locator); }
        const out = r.problem ? { items: [], hidden: 0, generation: page.generation, scope_problem: r.problem } : { items: r.list.map((n) => ({ visible: n.visible, enabled: n.enabled })), hidden: 0, generation: page.generation };
        // A scripted re-draw between this look and the next action (a list that refreshes from the server).
        if (!r.problem && r.list.length && page.world) {
          const redraw = page.world.update((s) => { if (!(s.rules.redraw_after_resolve > 0)) return false; s.rules.redraw_after_resolve -= 1; return s.rules.redraw_after_resolve === 0; });
          if (redraw) { page.ui.flip = !page.ui.flip; dirty(page); }
        }
        return out;
      }, { pageOp: true });
    },
    async act(locator, action, { value, generation } = {}) {
      return op('act', { action, role: locator.role, name: locator.name }, (entry) => {
        const page = main();
        const r = find(page, locator);
        if (generation !== null && generation !== undefined && generation !== page.generation) throw err('STALE', 'the page was drawn again since the control was located');
        const hit = r.problem ? [] : r.list.filter((n) => n.visible);
        if (hit.length !== 1) throw err('NOT_ONE', `${hit.length} controls match`);
        if (!hit[0].enabled) throw err('NOT_ACTIONABLE', 'the control is disabled');
        entry.scope.element = hit[0].id;
        if (action === 'click') activate(page, hit[0], entry);
        else if (action === 'focus') page.ui.focus = hit[0].key;
        else setValue(page, hit[0], action, value);
      }, { pageOp: true });
    },
    async press(key) {
      return op('press', { key }, (entry) => {
        const page = main();
        const ring = focusRing(page);
        const at = ring.findIndex((n) => n.key === page.ui.focus);
        if (key === 'Tab' || key === 'Shift+Tab') { if (ring.length) page.ui.focus = ring[(at + (key === 'Tab' ? 1 : ring.length - 1) + (at < 0 && key !== 'Tab' ? 1 : 0)) % ring.length].key; return; }
        if (key === 'Escape') { if (page.ui.dialog) { page.ui.dialog = null; page.ui.focus = null; dirty(page); } return; }
        if ((key === 'Enter' || key === 'Space') && at >= 0) { const n = ring[at]; entry.scope.element = n.id; entry.scope.role = n.role; entry.scope.name = n.name; if (n.role === 'button' || n.role === 'radio' || n.role === 'option') activate(page, n, entry); }
      }, { pageOp: true });
    },
    async type(text) {
      return op('type', {}, (entry) => {
        const page = main();
        const n = dom(page).find((x) => x.key === page.ui.focus);
        if (!n || !['textbox', 'combobox'].includes(n.role)) throw err('NOT_ACTIONABLE', 'the focus is not on a field');
        entry.scope.name = n.name;
        setValue(page, n, 'fill', text); // text typed into a field that got the focus by Tab replaces what was selected
      }, { pageOp: true });
    },
    async isFocused(locator) { const page = main(); syncAuth(page); const r = find(page, locator); const hit = r.problem ? [] : r.list.filter((n) => n.visible); return hit.length === 1 && hit[0].key === page.ui.focus; },
    async read(locator) { return op('read', { role: locator.role, name: locator.name }, () => { const r = find(main(), locator); const hit = r.problem ? [] : r.list.filter((n) => n.visible); if (hit.length !== 1) throw err('NOT_ONE', `${hit.length} controls match`); return { value: hit[0].value ?? null, text: hit[0].name }; }, { pageOp: true }); },
    async close() { if (!h.closed) { op('close', {}, () => {}); h.closed = true; } },

    // ---- for tests only: what a reference-caching automation would do. The engine never calls these.
    /** The page as a list of elements with their positional reference and their id of this drawing. */
    snapshot() { syncAuth(main()); return dom(main()).map((n) => ({ ref: n.ref, id: n.id, role: n.role, name: n.name, in: n.path.at(-1) || null })); },
    /** Click whatever sits at a positional reference now. After a re-draw that can be another control. */
    clickRef(ref) { return op('click_ref', { ref }, (entry) => { const page = main(); const n = dom(page).find((x) => x.ref === ref); if (!n) throw err('NOT_ONE', 'no such reference'); entry.scope.role = n.role; entry.scope.name = n.name; entry.scope.in = n.path.at(-1) || null; activate(page, n, entry); }, { pageOp: true }); },
  };
  op('open', {}, () => {});
  return handle;
}
