// Exact answers about two components, and honest answers when there is no
// link. "No link" is never one thing: the file may have been read completely
// and hold none (NO_STATIC_EDGE), the reader may have met a place it could not
// follow (UNKNOWN), the org may not have handed the body out (RESTRICTED), or
// only a version that does not run may hold the link (DRAFT_ONLY).
//
//   explain    what does A do with B, by label, with every place it was seen
//   consumers  who uses B, grouped by label, and where the map could not look
//   trace      follow calls from A; a walk that comes back to a visited component stops and says so
import { parseRef } from '../metadata.js';
import { withGraph } from './store.js';
import { resolve, parseEdge, proofsOf, scopeOf, limitsOf, MAX_LINKS } from './query.js';
import { S, strongest, defaultSemantic } from './semantics.js';
import { READ_IN_FULL, SUPPORT } from './extract.js';

/** Links that hand a question on: what A reaches through B. */
const THROUGH = ['uses', 'includes', 'calls', 'enqueues'];
/** Places a reader could not follow, by what they can hide. */
const HIDES = {
  field: ['dynamic_soql', 'dynamic_field', 'dynamic_describe', 'dml_target', 'record_variable', 'child_query', 'column_tokens', 'report_formula', 'ambiguous_field', 'not_read', 'sosl', 'outside_scope', 'flow_version', 'string_mention',
    'unfollowed_access', 'unfollowed_path', 'soql_bind', 'soql_typeof', 'soql_fields', 'flow_paths', 'cut_off'],
  object: ['dynamic_soql', 'dynamic_describe', 'dml_target', 'child_query', 'not_read', 'sosl', 'outside_scope', 'flow_version', 'string_mention', 'soql_typeof', 'flow_paths', 'cut_off'],
  code: ['dynamic_type', 'unresolved_receiver', 'async_target', 'not_read', 'outside_scope', 'flow_version', 'cut_off'],
  component: ['dynamic_component', 'not_read', 'outside_scope', 'cut_off'],
};
/** Places that name what they could not follow: they can only hide a component of that name. */
const NAMED = new Set(['string_mention', 'unfollowed_access', 'unfollowed_path']);
const areaOf = (type) => (type === 'CustomField' ? 'field' : type === 'CustomObject' ? 'object' : ['ApexClass', 'ApexTrigger', 'Flow'].includes(type) ? 'code' : ['LightningComponentBundle', 'AuraDefinitionBundle', 'ApexPage', 'ApexComponent'].includes(type) ? 'component' : 'field');

const edgesBetween = (g, src, dst) => g.all('SELECT * FROM edges WHERE src = ? AND dst = ? ORDER BY kind', src, dst).map((r) => ({ ...parseEdge(r), proofs: proofsOf(g, r.id) }));
/** A link that was only seen in a version that does not run: a draft, an obsolete version, the file of a flow that is not active. */
/** A link that rests on a name only: the name stands in a text in quotes, or was matched as plain text. It says "look here", not "this uses it". */
export const onlyAMention = (link) => link.confidence === 'inferred' && link.proofs.length > 0 && link.proofs.every((p) => p.witness === 'name-match' || /^named inside a text in quotes/.test(p.detail || ''));
export const onlyNotActive = (link) => link.src.startsWith('FlowVersion:') || (link.proofs.length > 0 && link.proofs.every((p) => p.scope === 'not_active'));
const labelsOf = (links) => [...new Set(links.flatMap((l) => [l.semantic, ...l.proofs.map((p) => p.semantic)]).filter(Boolean))];

/**
 * What does `src` do with `dst`?
 * @param {string} root
 * @param {string} orgName
 * @param {string} src  Type:Name of the component that acts
 * @param {string} dst  Type:Name of the component it acts on. It does not have to be in the map.
 * @param {{snapshot?: string}} opts
 * @returns {{src: string, dst: string, semantic: string, semantics: string[], links: object[], indirect: object[], not_active: object[], limits: object[]}}
 *   semantic: the strongest label of the links found, or the label that says why there is none
 */
export function explain(root, orgName, src, dst, { snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const a = resolve(g, src);
    const wanted = String(dst || '').trim();
    const bRow = g.get('SELECT ref, type FROM nodes WHERE ref = ?', wanted) || g.get('SELECT ref, type FROM nodes WHERE lower(ref) = lower(?)', wanted);
    const b = bRow?.ref || wanted;
    const bType = bRow?.type || parseRef(wanted).type;
    const found = edgesBetween(g, a.ref, b);
    const mentions = found.filter(onlyAMention);
    const links = found.filter((l) => !onlyNotActive(l) && !onlyAMention(l));
    // versions of a flow that are not active are separate components: what only they do is never said of the flow
    const otherVersions = a.type === 'Flow' ? g.all("SELECT src FROM edges WHERE dst = ? AND kind = 'version_of'", a.ref).map((r) => r.src) : [];
    const notActive = [...found.filter((l) => onlyNotActive(l) && !onlyAMention(l)).map((l) => ({ version: a.ref, ...l })), ...otherVersions.flatMap((v) => edgesBetween(g, v, b).map((l) => ({ version: v, ...l })))];
    // one step further: what src reaches through something it uses or calls
    const indirect = [];
    if (!links.length) {
      for (const hop of g.all(`SELECT * FROM edges WHERE src = ? AND kind IN (${THROUGH.map(() => '?').join(',')})${scopeOf(g).not('dst')} LIMIT 200`, a.ref, ...THROUGH)) {
        const second = edgesBetween(g, hop.dst, b);
        if (second.length) indirect.push({ via: hop.dst, first: parseEdge(hop), then: second.map(({ kind, semantic, confidence, proofs }) => ({ kind, semantic, confidence, proofs: proofs.slice(0, 2) })) });
        if (indirect.length >= 10) break;
      }
    }
    const limits = [];
    const places = g.all('SELECT kind, detail, file, line FROM unknowns WHERE ref = ? LIMIT 200', a.ref);
    // a text in quotes can only hide the names it holds; the other kinds can hide any name
    const leaf = parseRef(b).name.split('.').pop().toLowerCase();
    const blind = places.filter((u) => HIDES[areaOf(bType)].includes(u.kind) && (!NAMED.has(u.kind) || String(u.detail || '').toLowerCase().includes(leaf)));
    let semantic;
    if (links.length) semantic = strongest(labelsOf(links)) || defaultSemantic(links[0].kind);
    // the body of the version that runs is not known: what another version does says nothing about it, either way
    else if (a.flags.includes('active_body_unknown')) { semantic = S.UNKNOWN; limits.push({ semantic: S.UNKNOWN, reason: places.find((u) => u.kind === 'active_version_body')?.detail || 'The body of the active version is not known.' }); if (notActive.length) limits.push({ semantic: S.DRAFT_ONLY, reason: `A version that is not active does this (${[...new Set(notActive.map((n) => parseRef(n.version).name))].join(', ')}). Whether the version that runs does it too is not known.` }); }
    // a version that does not run does it. "The version that runs does not" can only be said when the running version
    // was read without a place that could hide it.
    else if (notActive.length && blind.length) { semantic = S.UNKNOWN; limits.push({ semantic: S.UNKNOWN, reason: `${blind.length} place(s) in the version that runs could not be followed, so it is not known whether that version does this.`, places: blind.slice(0, 8).map((u) => ({ kind: u.kind, file: u.file || undefined, line: u.line || undefined, detail: u.detail })) }, { semantic: S.DRAFT_ONLY, reason: `A version that is not active does this (${[...new Set(notActive.map((n) => parseRef(n.version).name))].join(', ')}).` }); }
    else if (notActive.length) { semantic = S.DRAFT_ONLY; limits.push({ semantic: S.DRAFT_ONLY, reason: `Only a version of ${a.name} that is not active does this (${[...new Set(notActive.map((n) => parseRef(n.version).name))].join(', ')}). The version that runs does not.` }); }
    else if (indirect.length) semantic = S.INDIRECT;
    else if (a.flags.includes('restricted') || places.some((u) => u.kind === 'restricted_body' || u.kind === 'restricted')) { semantic = S.RESTRICTED; limits.push({ semantic: S.RESTRICTED, reason: places.find((u) => /^restricted/.test(u.kind))?.detail || 'The org does not show the body of this component.' }); }
    else if (!a.in_source) { semantic = a.flags.includes('managed') ? S.RESTRICTED : S.UNKNOWN; limits.push({ semantic, reason: 'The file of this component was not retrieved, so what it does is not known.' }); }
    else if (mentions.length) { semantic = S.UNKNOWN; limits.push({ semantic: S.UNKNOWN, reason: 'Only the name was found: in a text in quotes, or as plain text. Whether this file uses it is not known.', places: mentions.flatMap((l) => l.proofs).slice(0, 8).map((p) => ({ kind: 'name only', file: p.file, line: p.line, detail: p.detail })) }); }
    else if (blind.length) { semantic = S.UNKNOWN; limits.push({ semantic: S.UNKNOWN, reason: `${blind.length} place(s) in this file use a name that is only known when the code runs, or could not be read. A link can hide there.`, places: blind.slice(0, 8).map((u) => ({ kind: u.kind, file: u.file || undefined, line: u.line || undefined, detail: u.detail })) }); }
    // "the file holds no link" can only be said when the reader of this type leaves nothing out without saying so
    else if (!READ_IN_FULL.has(a.type)) { semantic = S.UNKNOWN; limits.push({ semantic: S.UNKNOWN, reason: `A file of the type ${a.type} is read in part only, so a link can be in the part that is not read. ${SUPPORT[a.type]?.[1] || 'This type is retrieved but its links are not read yet.'}` }); }
    else { semantic = S.NO_STATIC_EDGE; limits.push({ semantic: S.NO_STATIC_EDGE, reason: 'This file was read completely and holds no link to it. That is not proof that nothing uses it: other components and callers outside the org are separate questions.' }); }
    // a link that exists can still sit next to places the reader could not follow
    if (links.length && blind.length) limits.push({ semantic: S.UNKNOWN, reason: `${blind.length} more place(s) in this file could not be followed.`, places: blind.slice(0, 4).map((u) => ({ kind: u.kind, file: u.file || undefined, line: u.line || undefined })) });
    return {
      src: a.ref, dst: b, in_map: Boolean(bRow), semantic, semantics: labelsOf(links),
      links, mentions: mentions.map(({ kind, semantic: sem, confidence, proofs }) => ({ kind, semantic: sem, confidence, proofs })), indirect, not_active: notActive.map(({ version, kind, semantic: sem, confidence, proofs }) => ({ version, kind, semantic: sem, confidence, proofs })),
      limits, built_at: g.meta('built_at'), from: g.snapshot ? 'snapshot' : 'local source tree',
    };
  }, { snapshot });
}

/** The row that says: this answer holds a part of the links. `cut` marks it, so a caller that reads on can drop it. */
const cutRow = (held, read, offset) => ({ area: 'links not in this answer', semantic: S.PARTIAL, cut: true, reason: `${held} link(s) point at this component in the map. ${read} are in this answer (from ${offset}); ${held - offset - read} more were not read. Ask again with a higher limit (1000 at most) or from --offset ${offset + read}.` });

/**
 * Who uses a component, grouped by label. Versions of a flow that do not run are listed apart, and the answer
 * always says where the map could not look: it never ends in "nothing else uses this".
 *
 * One answer holds `limit` links at most (1000 is the ceiling). `held` is how many the map holds, `read` how many
 * are in this answer. When there are more, `truncated` is true and `limits` says so: `total` and `by_semantic`
 * then count the part that was read, not the whole. Read on with `offset`, or use consumersAll().
 * @param {{snapshot?: string, limit?: number, offset?: number}} opts
 * @returns {{ref: string, total: number, held: number, read: number, offset: number, truncated: boolean, by_semantic: object, items: object[], not_running: object[], limits: object[]}}
 */
export function consumers(root, orgName, ref, { snapshot, limit = 200, offset = 0 } = {}) {
  return withGraph(root, orgName, (g) => {
    const n = resolve(g, ref);
    const sc = scopeOf(g);
    const from = Math.max(0, Number(offset) || 0);
    const where = `dst = ? AND kind NOT IN ('part_of', 'version_of')${sc.not('src')}`;
    const held = g.get(`SELECT COUNT(*) AS n FROM edges WHERE ${where}`, n.ref).n;
    const rows = g.all(`SELECT * FROM edges WHERE ${where} ORDER BY kind, src, id LIMIT ? OFFSET ?`, n.ref, Math.max(1, Math.min(Number(limit) || 200, 1000)), from).map((r) => { const e = { ...parseEdge(r), proofs: proofsOf(g, r.id) }; return { ...e, idle: onlyNotActive(e), proofs: e.proofs.slice(0, 3) }; });
    const running = rows.filter((r) => !r.idle);
    const notRunning = rows.filter((r) => r.idle);
    const bySemantic = {};
    for (const r of running) bySemantic[r.semantic] = (bySemantic[r.semantic] || 0) + 1;
    const mine = g.all('SELECT kind, detail, file, line FROM unknowns WHERE ref = ? LIMIT 20', n.ref);
    const truncated = held > from + rows.length;
    return {
      ref: n.ref, total: running.length, held, read: rows.length, offset: from, truncated, by_semantic: bySemantic,
      items: running.map(({ src, kind, semantic, confidence, detail, proofs }) => ({ ref: src, kind, semantic, confidence, detail, proofs })),
      not_running: notRunning.map(({ src, kind, semantic, proofs }) => ({ ref: src, kind, semantic: S.DRAFT_ONLY, would_be: semantic, proofs })),
      limits: [...limitsOf(g, n), ...(mine.length ? [{ area: 'this component', semantic: S.UNKNOWN, reason: `${mine.length} place(s) of its own file could not be followed.` }] : []), ...(truncated ? [cutRow(held, rows.length, from)] : [])],
      scope: sc.note, built_at: g.meta('built_at'),
    };
  }, { snapshot });
}

/**
 * Who uses a component, read to the end (consumers() hands out 1000 links at a time).
 * Stops at `max` links; then `truncated` is true and `limits` says how many there are and how many were read.
 * @param {{snapshot?: string, max?: number}} opts
 * @returns {object} the answer of consumers(), over every link that was read
 */
export function consumersAll(root, orgName, ref, { snapshot, max = MAX_LINKS } = {}) {
  const most = Math.max(1, Math.min(Number(max) || MAX_LINKS, 100_000));
  let out = null;
  let read = 0;
  for (;;) {
    const c = consumers(root, orgName, ref, { snapshot, limit: Math.min(1000, most - read), offset: read });
    if (!out) out = { ...c, items: [], not_running: [], by_semantic: {}, limits: c.limits.filter((l) => !l.cut) };
    out.items.push(...c.items);
    out.not_running.push(...c.not_running);
    for (const [label, count] of Object.entries(c.by_semantic)) out.by_semantic[label] = (out.by_semantic[label] || 0) + count;
    read += c.read;
    out.held = c.held;
    if (!c.read || read >= c.held || read >= most) break;
  }
  Object.assign(out, { total: out.items.length, read, offset: 0, truncated: out.held > read });
  if (out.truncated) out.limits.push(cutRow(out.held, read, 0));
  return out;
}

/**
 * Follow the links that run something (calls, enqueues, uses, includes) from a component, level by level.
 * A component that is already on the way is not walked again: the walk stops there with CYCLE_TRUNCATED.
 * @param {{kinds?: string[], depth?: number, max?: number, snapshot?: string}} opts
 * @returns {{ref: string, visited: number, cycles: {at: string, path: string[], semantic: string}[], steps: object[], truncated: boolean}}
 */
export function trace(root, orgName, ref, { kinds = ['calls', 'enqueues'], depth = 12, max = 400, snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    const n = resolve(g, ref);
    const sc = scopeOf(g);
    const want = kinds.filter((k) => /^[a-z_]+$/.test(k));
    const steps = [];
    const cycles = [];
    const done = new Set();
    let truncated = false;
    const walk = (at, path) => {
      if (steps.length >= max) { truncated = true; return; }
      if (path.length > depth) { truncated = true; return; }
      for (const e of g.all(`SELECT * FROM edges WHERE src = ? AND kind IN (${want.map(() => '?').join(',')})${sc.not('dst')} ORDER BY kind, dst`, at, ...want)) {
        const edge = parseEdge(e);
        if (path.includes(e.dst)) {
          // the walk came back to a component it is already inside: say so and stop on this branch
          cycles.push({ at: e.dst, path: [...path.slice(path.indexOf(e.dst)), e.dst], semantic: S.CYCLE_TRUNCATED });
          steps.push({ from: at, to: e.dst, kind: e.kind, semantic: S.CYCLE_TRUNCATED, depth: path.length });
          continue;
        }
        steps.push({ from: at, to: e.dst, kind: e.kind, semantic: edge.semantic, depth: path.length });
        if (done.has(e.dst)) continue; // reached before on another branch: its own steps are already listed
        done.add(e.dst);
        walk(e.dst, [...path, e.dst]);
      }
    };
    done.add(n.ref);
    walk(n.ref, [n.ref]);
    return { ref: n.ref, kinds: want, visited: done.size, cycles, steps, truncated, semantic: cycles.length ? S.CYCLE_TRUNCATED : undefined };
  }, { snapshot });
}

/**
 * Two components with the same short name: are they the same thing? Returns every component whose name ends in
 * `leaf`, so a caller sees that a field of another object or a class of another namespace is a different node.
 */
export function sameName(root, orgName, leaf, { type, snapshot } = {}) {
  return withGraph(root, orgName, (g) => {
    // the local name: without the object in front, without a namespace prefix
    const local = (name) => { const m = /^(.*?)(__(?:c|mdt|e|b|x|r))?$/.exec(name.split('.').pop().toLowerCase()); return m[1].replace(/^[a-z][a-z0-9]{0,14}__(?=[a-z])/, '') + (m[2] || ''); };
    const want = local(String(leaf || ''));
    const rows = g.all(`SELECT ref, type, name, object, in_source FROM nodes WHERE ${type ? 'type = ? AND ' : ''}flags NOT LIKE '%"hidden"%' LIMIT 100000`, ...(type ? [type] : [])).filter((r) => local(r.name) === want);
    const nodes = rows.map((r) => ({ ref: r.ref, type: r.type, object: r.object || undefined, namespace: /^([A-Za-z][A-Za-z0-9]{0,14})__[A-Za-z]/.exec(r.name.split('.').pop().replace(/__(c|mdt|e|b|x)$/i, ''))?.[1] || null, in_source: Boolean(r.in_source) })).sort((a, b) => a.ref.localeCompare(b.ref));
    return { name: leaf, nodes, semantic: nodes.length > 1 ? S.SEPARATE_NODES : undefined };
  }, { snapshot });
}
