// The settings for cost and retention, read from pipeline.yaml in one place.
//
// This file imports nothing from the engine on purpose: the configuration
// check (config.js) uses it, and so do budget.js and retention.js.
//
//   budget:      limits for one ticket, and what happens to optional work when one is reached
//   retention:   how long things are kept after a ticket is closed
//
// A limit that is missing or empty means "no limit". It never means zero, and
// it never stops a ticket.

/** What a budget can limit, per ticket. */
export const BUDGET_METRICS = {
  sf_calls: 'Salesforce CLI calls',
  browser_seconds: 'seconds a browser worked',
  tokens: 'tokens (in and out, as a host reported them)',
};
export const ON_LIMIT = ['pause', 'refuse'];

const empty = (v) => v === undefined || v === null || v === '';
const wholeNumber = (v) => (typeof v === 'number' || (typeof v === 'string' && /^[0-9]+$/.test(v.trim()))) && Number.isInteger(Number(v)) && Number(v) >= 0;

/**
 * The budget of a workspace.
 * @returns {{limits: Record<string, number|null>, warnAt: number, onLimit: 'pause'|'refuse'}} a limit of null means: no limit
 */
export function budgetSettings(cfg) {
  const b = cfg?.pipeline?.budget || {};
  const per = b.per_ticket || {};
  const limits = Object.fromEntries(Object.keys(BUDGET_METRICS).map((m) => [m, empty(per[m]) || !wholeNumber(per[m]) ? null : Number(per[m])]));
  const warn = Number(b.warn_at);
  return { limits, warnAt: warn > 0 && warn < 1 ? warn : 0.8, onLimit: ON_LIMIT.includes(b.on_limit) ? b.on_limit : 'pause' };
}

/** Problems in the budget section, as sentences a person can act on. */
export function budgetProblems(cfg) {
  const out = [];
  const b = cfg?.pipeline?.budget;
  if (b === undefined || b === null) return out;
  if (typeof b !== 'object' || Array.isArray(b)) return ['pipeline.yaml: budget must be a section with per_ticket, warn_at and on_limit.'];
  for (const k of Object.keys(b)) {
    if (['per_ticket', 'warn_at', 'on_limit'].includes(k)) continue;
    // A budget is about how much work is done, never about which model does it.
    out.push(/model|downgrade|cheap|fallback/i.test(k)
      ? `pipeline.yaml: budget.${k} is not a setting. A budget never changes the model of an agent; the model is set in agents.yaml and stays as it is.`
      : `pipeline.yaml: budget.${k} is not a setting (known: per_ticket, warn_at, on_limit).`);
  }
  const per = b.per_ticket;
  if (per !== undefined && per !== null && (typeof per !== 'object' || Array.isArray(per))) out.push('pipeline.yaml: budget.per_ticket must list limits by name (sf_calls, browser_seconds, tokens).');
  for (const [k, v] of Object.entries(per && typeof per === 'object' && !Array.isArray(per) ? per : {})) {
    if (!BUDGET_METRICS[k]) out.push(`pipeline.yaml: budget.per_ticket.${k} is not a limit (known: ${Object.keys(BUDGET_METRICS).join(', ')}).`);
    else if (!empty(v) && !wholeNumber(v)) out.push(`pipeline.yaml: budget.per_ticket.${k} must be a whole number of ${BUDGET_METRICS[k]}, or empty for no limit (got ${JSON.stringify(v)}).`);
  }
  if (!empty(b.warn_at) && !(Number(b.warn_at) > 0 && Number(b.warn_at) < 1)) out.push(`pipeline.yaml: budget.warn_at must be a number between 0 and 1, for example 0.8 (got ${JSON.stringify(b.warn_at)}).`);
  if (!empty(b.on_limit) && !ON_LIMIT.includes(b.on_limit)) {
    out.push(/model|downgrade|cheap/i.test(String(b.on_limit))
      ? `pipeline.yaml: budget.on_limit "${b.on_limit}" is not allowed. When a limit is reached optional work is paused or refused; the model of an agent is never changed.`
      : `pipeline.yaml: budget.on_limit must be one of ${ON_LIMIT.join(', ')} (got ${JSON.stringify(b.on_limit)}).`);
  }
  return out;
}

/** The retention settings, in days. null means: keep. */
export const RETENTION_KEYS = {
  closed_ticket_days: 'days after a ticket was closed before the saved results of its evidence are removed',
  temp_days: 'days before a temporary file is removed',
  browser_raw_days: 'days before raw browser output of a finished run is removed',
  upgrade_backup_days: 'days before an older upgrade backup is removed (the newest one is always kept)',
};

/**
 * @returns {Record<string, number|null>} days per key; null means that kind of thing is kept
 */
export function retentionSettings(cfg) {
  const r = cfg?.pipeline?.retention || {};
  return Object.fromEntries(Object.keys(RETENTION_KEYS).map((k) => [k, empty(r[k]) || !wholeNumber(r[k]) ? null : Number(r[k])]));
}

/** Problems in the retention section. */
export function retentionProblems(cfg) {
  const out = [];
  const r = cfg?.pipeline?.retention;
  if (r === undefined || r === null) return out;
  if (typeof r !== 'object' || Array.isArray(r)) return ['pipeline.yaml: retention must be a section with a number of days per kind.'];
  for (const [k, v] of Object.entries(r)) {
    if (!RETENTION_KEYS[k]) out.push(`pipeline.yaml: retention.${k} is not a setting (known: ${Object.keys(RETENTION_KEYS).join(', ')}).`);
    else if (!empty(v) && !wholeNumber(v)) out.push(`pipeline.yaml: retention.${k} must be a whole number of days, or empty to keep (got ${JSON.stringify(v)}).`);
  }
  return out;
}
