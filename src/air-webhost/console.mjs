/**
 * Console proxy for the virtual window: captures every call in an entries
 * array (optionally forwarding to an injected host console) and counts error
 * level calls via errors().
 */

const LEVELS = Object.freeze(['log', 'info', 'warn', 'error', 'debug', 'trace']);

export function createHostConsole(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const forward = opts.forward && typeof opts.forward === 'object' ? opts.forward : null;
  const now = typeof opts.now === 'function' ? opts.now : () => 0;
  const entries = [];

  function record(level, args) {
    const entry = { level, args: args.slice(), time: now() };
    entries.push(entry);
    if (forward) {
      const fn = typeof forward[level] === 'function'
        ? forward[level]
        : (typeof forward.log === 'function' ? forward.log : null);
      if (fn) {
        try { fn.apply(forward, args); } catch { /* injected console failures must not break scripts */ }
      }
    }
    return undefined;
  }

  const api = {
    entries,
    get messages() { return entries; },
    errors() {
      let count = 0;
      for (const entry of entries) if (entry.level === 'error') count += 1;
      return count;
    },
    warnings() {
      let count = 0;
      for (const entry of entries) if (entry.level === 'warn') count += 1;
      return count;
    },
    clear() {
      entries.length = 0;
    },
  };
  for (const level of LEVELS) {
    api[level] = (...args) => record(level, args);
  }

  return new Proxy(api, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      if (typeof prop === 'string' && !prop.startsWith('_') && prop !== 'then') {
        return (...args) => record(prop, args);
      }
      return undefined;
    },
  });
}
