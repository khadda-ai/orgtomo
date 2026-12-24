// The words of a human action. A person types them in a terminal
// (orgtomo human <action> ...) or in Claude Code (/orgtomo:do <action> ...).
//
// In a terminal every argument is already one word, quotes removed by the
// shell: label=Support channels arrives as one piece. In Claude Code the text
// was cut at every space, so a quoted value has to be put together again.
// Either way the result is the same: plain words in order, and key=value pairs.
//
// An action that takes a remark names the keys it knows. Any other word stays a
// word, also when it has an equals sign in it: "priority=High stays" is a remark.

/**
 * @param {string[]} words
 * @param {{source?: string, keys?: string[]}} how where the words came from ("terminal", or "claude-code:<event>");
 *   keys: the only names taken as key=value (left out: every name=value is taken)
 * @returns {{pos: string[], kv: Record<string, string>, rest: (from?: number) => string}}
 */
export function parseWords(words = [], { source = 'terminal', keys } = {}) {
  const pos = [];
  const kv = {};
  const known = (k) => !keys || keys.includes(k);
  if (source === 'terminal') {
    for (const w of words) {
      const m = /^([a-z][a-z_]*)=([\s\S]*)$/.exec(String(w));
      if (m && known(m[1])) kv[m[1]] = m[2]; else pos.push(String(w));
    }
  } else {
    const text = words.join(' ');
    for (const m of text.matchAll(/([a-z][a-z_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))|"([^"]*)"|(\S+)/g)) {
      if (m[1] && known(m[1])) kv[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
      else pos.push(m[1] ? m[0] : m[5] ?? m[6]);
    }
  }
  return { pos, kv, rest: (from = 0) => pos.slice(from).join(' ').trim() };
}
