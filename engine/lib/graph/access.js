// Field access, as far as the retrieved grants show it.
//
// What a user may do with a field is the sum of the profile, every permission
// set and every permission set group the user has. A muting permission set
// takes access away inside the one group that names it, and nowhere else. Who
// has which permission set is data, not metadata, so the map only knows it
// when a persona is described in orgs.yaml (or handed in).
//
// The answer is one label:
//   ALLOW                a source that was read gives the access (field and object)
//   DENY                 every source of the persona was read, the list of sources is complete, and none gives it;
//                        or the org refused the access when it was tried (an observation)
//   CHECK_OTHER_GRANTS   something takes the access away (a muting permission set, a profile that says no) and the
//                        list of sources is not known to be complete
//   UNKNOWN              a source could not be read, or a profile file does not mention the field
//   HOLD                 the grants changed after they were read; read them again first
// A missing entry in a profile file is never read as "no access": a profile file only holds what was retrieved with it.
import { org as getOrg } from '../config.js';
import { withGraph } from './store.js';
import { openDirtyMarks, snapDb, snapshotsAvailable } from '../snapshot-store.js';
import { S } from './semantics.js';
import { fail } from '../util.js';

const has = (detail, right) => String(detail || '').split(',').map((x) => x.trim()).includes(right);

/** A persona by name (orgs.yaml: personas) or as an object { name, profile, permission_sets, permission_set_groups, assignments }. */
export function personaOf(cfg, orgName, persona) {
  // one name or a list of names, written by hand: both are taken as a list
  const list = (v) => [].concat(v ?? []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  const shape = (name, p) => ({ ...p, name: String(name), profile: typeof p.profile === 'string' && p.profile.trim() ? p.profile.trim() : null, permission_sets: list(p.permission_sets), permission_set_groups: list(p.permission_set_groups), assignments: p.assignments === 'complete' ? 'complete' : 'partial' });
  if (persona && typeof persona === 'object') return shape(persona.name || 'given', persona);
  const o = getOrg(cfg, orgName);
  const p = o.personas?.[persona] || fail(`"${orgName}" has no persona called "${persona}" (orgs.yaml: personas). Describe it there with its profile and permission sets.`, 'NO_PERSONA');
  return shape(persona, typeof p === 'object' ? p : {});
}

/**
 * May this persona read or edit this field?
 * @param {string} root
 * @param {object} cfg
 * @param {string} orgName
 * @param {{field: string, action?: 'read'|'edit', persona: string|object, snapshot?: string}} q  field as "Object.Field"
 * @returns {{field: string, action: string, persona: string, semantic: string, basis: string, reasons: string[], sources: object[]}}
 */
export function fieldAccess(root, cfg, orgName, { field, action = 'read', persona, snapshot } = {}) {
  if (!/^[A-Za-z]\w*\.[A-Za-z]\w*$/.test(String(field || ''))) fail('Name the field as Object.Field.', 'BAD_FIELD');
  if (!['read', 'edit'].includes(action)) fail('The action is read or edit.', 'BAD_ACTION');
  const who = personaOf(cfg, orgName, persona);
  const reasons = [];

  // 1. the basis changed after it was read: nothing below can be trusted
  const sourceRefs = [who.profile && `Profile:${who.profile}`, ...who.permission_sets.map((p) => `PermissionSet:${p}`), ...who.permission_set_groups.map((g) => `PermissionSetGroup:${g}`)].filter(Boolean);
  // a mark on the whole org ("something changed, nobody said what") covers the grants too. A local save says nothing about the org.
  const changed = openDirtyMarks(root, orgName, [`Persona:${who.name}`, ...sourceRefs]).filter((m) => m.track === 'live');
  if (who.revoked || changed.length) {
    reasons.push(who.revoked ? `The access of "${who.name}" was revoked.` : `Reported after the grants were read: ${changed.map((m) => m.reason).slice(0, 3).join('; ')}`);
    reasons.push('Read the grants again (orgtomo snapshot refresh) before relying on what this persona may do.');
    return { field, action, persona: who.name, semantic: S.HOLD, basis: 'the grants changed after they were read', reasons, sources: [] };
  }

  return withGraph(root, orgName, (g) => {
    // the field as the map spells it; a field the map does not know cannot be answered about
    const wanted = `CustomField:${field}`;
    const fieldNode = g.get('SELECT ref, in_source, facts FROM nodes WHERE ref = ?', wanted) || g.get('SELECT ref, in_source, facts FROM nodes WHERE lower(ref) = lower(?)', wanted);
    const fieldRef = fieldNode?.ref || wanted;
    const name = fieldRef.slice('CustomField:'.length);
    const [object, leaf] = name.split('.');
    const objectRef = `CustomObject:${object}`;
    const answer = (semantic, basis, sources = []) => ({ field: name, action, persona: who.name, semantic, basis, reasons, sources });
    if (!fieldNode) { reasons.push(`${field} is not in the map of "${orgName}". Check the exact API name: orgtomo brain find ${orgName} ${field.split('.')[1]}`); return answer(S.UNKNOWN, 'the field is not in the map'); }
    const builtAt = g.snapshot?.verified_at || g.meta('built_at') || '';

    // 2. the org itself refused when it was tried. An observation made after the grants were read outweighs them.
    // the name of the persona is compared as it is: a name can hold "_", "%" or a quote
    const refused = snapshotsAvailable(root) ? snapDb(root).all("SELECT * FROM timeline WHERE org_name = ? AND track = 'observed' AND kind = 'access_refused' AND ref IN (?, ?) AND json_valid(detail) AND json_extract(detail, '$.persona') = ? ORDER BY at DESC, id DESC LIMIT 50", orgName, objectRef, fieldRef, who.name)
      .map((r) => ({ ...r, detail: JSON.parse(r.detail || '{}') })).find((r) => r.detail.persona === who.name && (!r.detail.action || r.detail.action === action || action === 'edit')) : null;
    if (refused && refused.at >= builtAt) {
      reasons.push(`The org refused it when it was tried as "${who.name}" (${refused.receipt || 'observation'} at ${refused.at}): ${refused.detail.what || 'the record was not readable'}.`);
      reasons.push('Field permissions do not help when the user cannot reach the record.');
      return answer(S.DENY, 'observed', [{ observed: refused.receipt || true, at: refused.at }]);
    }

    const node = (ref) => { const r = g.get('SELECT ref, in_source, flags, facts FROM nodes WHERE ref = ?', ref); return r ? { ...r, flags: JSON.parse(r.flags), facts: JSON.parse(r.facts) } : null; };
    const out = (ref, kind) => g.all('SELECT dst, detail FROM edges WHERE src = ? AND kind = ?', ref, kind);
    const rightsOf = (ref, kind) => {
      const rows = out(ref, kind);
      const onObject = rows.filter((r) => r.dst === objectRef);
      return { field: rows.filter((r) => r.dst === fieldRef).some((r) => has(r.detail, action)), object: onObject.some((r) => has(r.detail, action)), all_fields: action === 'read' && onObject.some((r) => has(r.detail, 'view all fields')) };
    };
    const sources = [];
    const unread = [];
    // a source counts as read when its file is in the map, the org handed it out, and the reader got through it
    const read = (ref) => {
      const n = node(ref);
      const broken = n && g.get("SELECT 1 AS x FROM unknowns WHERE ref = ? AND kind = 'not_read' LIMIT 1", ref);
      if (!n || !n.in_source || n.flags.includes('restricted') || broken) { unread.push(ref); return null; }
      return n;
    };

    for (const ps of who.permission_sets) {
      const ref = `PermissionSet:${ps}`;
      if (!read(ref)) continue;
      sources.push({ source: ref, ...rightsOf(ref, 'grants'), complete: true });
    }
    for (const grp of who.permission_set_groups) {
      const ref = `PermissionSetGroup:${grp}`;
      if (!read(ref)) continue;
      const members = out(ref, 'includes').map((r) => r.dst);
      let given = { field: false, object: false, all_fields: false };
      let muted = { field: false, object: false };
      let complete = true;
      for (const m of members) {
        if (!read(m)) { complete = false; continue; }
        if (m.startsWith('MutingPermissionSet:')) { const x = rightsOf(m, 'mutes'); muted = { field: muted.field || x.field, object: muted.object || x.object }; }
        else { const x = rightsOf(m, 'grants'); given = { field: given.field || x.field, object: given.object || x.object, all_fields: given.all_fields || x.all_fields }; }
      }
      // the muting permission set works inside this group only
      sources.push({ source: ref, field: given.field && !muted.field, object: given.object && !muted.object, all_fields: given.all_fields, muted_here: muted.field || muted.object || undefined, complete });
    }
    let profile = null;
    if (who.profile) {
      const ref = `Profile:${who.profile}`;
      if (read(ref)) {
        const grants = rightsOf(ref, 'grants');
        const no = rightsOf(ref, 'withholds');
        // a profile file only holds what was retrieved with it: no entry means "not known", an entry that says no means "no"
        profile = { source: ref, mentions: { field: grants.field || no.field, object: grants.object || no.object } };
        sources.push({ source: ref, field: grants.field, object: grants.object, all_fields: grants.all_fields, complete: profile.mentions.field && profile.mentions.object, says_no: no.field || no.object || undefined });
      }
    }

    const fieldBy = sources.filter((x) => x.field).map((x) => x.source);
    const objectBy = sources.filter((x) => x.object).map((x) => x.source);
    // an earlier refusal that the grants now speak against: neither side is taken on trust
    const stale = () => { reasons.push(`An earlier try as "${who.name}" was refused (${refused.receipt || 'observation'} at ${refused.at}). That was before the grants were last read (${builtAt}), so it is not known whether it still holds. Try it again.`); return answer(S.HOLD, 'an older refusal and newer grants disagree', sources); };
    if (fieldBy.length && objectBy.length) {
      if (refused) return stale();
      reasons.push(`${action} on the field comes from ${fieldBy.join(', ')}; ${action} on ${object} comes from ${objectBy.join(', ')}.`);
      reasons.push('Record access (sharing) is not metadata the map reads: this is about the field and the object only.');
      return answer(S.ALLOW, 'grants that were read', sources);
    }
    if (refused) reasons.push(`An earlier try as "${who.name}" was refused (at ${refused.at}, before the grants were last read).`);
    const takenAway = sources.filter((x) => x.muted_here || x.says_no).map((x) => x.source);
    const everythingRead = !unread.length && sources.every((x) => x.complete);
    const missing = !fieldBy.length && !objectBy.length ? `the field or ${object}` : !fieldBy.length ? 'the field' : object;
    if (unread.length) reasons.push(`Not read, so what they give is not known: ${unread.join(', ')}.`);
    if (profile && !(profile.mentions.field && profile.mentions.object)) reasons.push(`${profile.source} does not mention ${!profile.mentions.field ? 'this field' : object}. A profile file only holds what was retrieved with it, so this is not a "no".`);
    // Not every field has field permissions. Where only the field permission is missing, "no" cannot be said of a
    // standard field, of a required field, or when a source gives View All Fields on the object.
    const fieldFacts = JSON.parse(fieldNode.facts || '{}');
    const noFieldPermissions = !/__c$/i.test(leaf) ? 'it is a standard field, and some standard fields have no field permissions' : String(fieldFacts.required) === 'true' ? 'it is a required field, and a required field has no field permissions' : sources.some((x) => x.all_fields) ? 'a source gives View All Fields on the object' : null;
    const onlyFieldMissing = !fieldBy.length && objectBy.length > 0;
    // every user has a profile: a list of sources without one is not everything the user has
    const listComplete = who.assignments === 'complete' && Boolean(who.profile);
    if (who.assignments === 'complete' && !who.profile) reasons.push(`No profile is named for "${who.name}". Every user has one, so the list of sources is not complete.`);
    if (everythingRead && listComplete && !(onlyFieldMissing && noFieldPermissions)) {
      reasons.push(`Every source of "${who.name}" was read and the list of sources is complete. None gives ${action} on ${missing}.`);
      if (fieldBy.length && !objectBy.length) reasons.push(`The field permission alone does nothing: without ${action} on ${object} the user cannot ${action} any of its fields.`);
      return answer(S.DENY, 'grants that were read, all of them', sources);
    }
    if (onlyFieldMissing && noFieldPermissions) { reasons.push(`No field permission for ${name} was found, and that does not mean "no": ${noFieldPermissions}.`); return answer(S.UNKNOWN, 'this field may have no field permissions', sources); }
    if (takenAway.length && everythingRead) {
      reasons.push(`${takenAway.join(', ')} takes it away. Another permission set, another group or the profile can still give it: the list of what "${who.name}" has is not known to be complete.`);
      return answer(S.CHECK_OTHER_GRANTS, 'a source takes it away', sources);
    }
    if (!unread.length && everythingRead) reasons.push(`No source that was read gives ${action} on ${missing}, and the list of what "${who.name}" has is not known to be complete (orgs.yaml: personas.${who.name}.assignments).`);
    return answer(S.UNKNOWN, 'not enough was read', sources);
  }, { snapshot });
}

/**
 * What one permission set group gives for a field, on its own. A group that mutes the field does not give it; the
 * user can still have it from somewhere else, so the label is CHECK_OTHER_GRANTS, never DENY.
 */
export function groupAccess(root, orgName, { group, field, action = 'read', snapshot } = {}) {
  const r = fieldAccess(root, { orgs: { orgs: { [orgName]: {} } } }, orgName, { field, action, persona: { name: `group ${group}`, permission_set_groups: [group], assignments: 'partial' }, snapshot });
  return { ...r, group };
}
