// The words of a human action. A person types them in a terminal
// (orgtomo human <action> ...) or in Claude Code (/orgtomo:do <action> ...).
//
// In a terminal every argument is already one word, quotes removed by the
// shell: label=Support channels arrives as one piece. In Claude Code the text
// was cut at every space, so a quoted value has to be put together again.
// Either way the result is the same: plain words in order, and key=value pairs.

/**
 * @param {string[]} words
 * @param {{source?: string}} how where the words came from ("terminal", or "claude-code:<event>")
 * @returns {{pos: string[], kv: Record<string, string>, rest: (from?: number) => string}}
 */
export function parseWords(words = [], { source = 'terminal' } = {}) {
  const pos = [];
  const kv = {};
  if (source === 'terminal') {
    for (const w of words) {
      const m = /^([a-z][a-z_]*)=([\s\S]*)$/.exec(String(w));
      if (m) kv[m[1]] = m[2]; else pos.push(String(w));
    }
  } else {
    const text = words.join(' ');
    for (const m of text.matchAll(/([a-z][a-z_]*)=(?:"([^"]*)"|'([^']*)'|(\S*))|"([^"]*)"|(\S+)/g)) {
      if (m[1]) kv[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
      else pos.push(m[5] ?? m[6]);
    }
  }
  return { pos, kv, rest: (from = 0) => pos.slice(from).join(' ').trim() };
}
