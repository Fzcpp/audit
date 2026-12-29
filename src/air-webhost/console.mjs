/**
 * Console proxy for the virtual window: captures every call in an entries
 * array (optionally forwarding to an injected host console) and counts error
 * level calls via errors().
 *
 * Hardening contract (never-throw boundary): a console call must never throw
 * back into game code, whatever the arguments look like — circular or
 * mutually-referential objects, BigInt/Symbol values, null-prototype objects,
 * throwing getters/toString/valueOf, a hostile `forward` console, or a
 * throwing clock. Entry formatting is computed eagerly with a local,
 * dependency-free formatter (no Node `util`), so downstream reporting can
 * stringify entries without re-inspecting raw game objects. The raw
 * arguments stay on each entry (`args`) for identity-based consumers;
 * `text` carries the safe formatted rendering and `message` the first
 * formatted argument (the shape runner/report layers read).
 */

const LEVELS = Object.freeze(['log', 'info', 'warn', 'error', 'debug', 'trace']);

const MAX_DEPTH = 4;
const MAX_KEYS = 20;
const MAX_ITEMS = 20;
const MAX_STRING = 200;

function safeClockTime(now) {
  try {
    const value = now();
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function safeToString(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function truncateString(text) {
  return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}...` : text;
}

function inspectValue(value, depth, ancestors) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'undefined') return 'undefined';
  if (type === 'string') return depth === 0 ? value : JSON.stringify(value);
  if (type === 'number' || type === 'boolean') return String(value);
  if (type === 'bigint') return `${value}n`;
  if (type === 'symbol') {
    try { return String(value); } catch { return '[symbol]'; }
  }
  if (type === 'function') {
    let name = '';
    try { name = typeof value.name === 'string' ? value.name : ''; } catch { name = ''; }
    return `[Function${name ? `: ${name}` : ''}]`;
  }
  // Objects from here on.
  if (ancestors.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Object]';
  let isArray = false;
  try { isArray = Array.isArray(value); } catch { return '[unprintable]'; }
  ancestors.add(value);
  try {
    if (isArray) {
      let length = 0;
      try { length = value.length; } catch { length = 0; }
      const parts = [];
      const limit = Math.min(length, MAX_ITEMS);
      for (let i = 0; i < limit; i += 1) {
        let item;
        try { item = value[i]; } catch { parts.push('[Thrown]'); continue; }
        parts.push(inspectValue(item, depth + 1, ancestors));
      }
      if (length > MAX_ITEMS) parts.push(`... ${length - MAX_ITEMS} more`);
      return `[${parts.join(', ')}]`;
    }
    let keys;
    try { keys = Object.keys(value); } catch { return '[unprintable]'; }
    const parts = [];
    const limit = Math.min(keys.length, MAX_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      let item;
      try { item = value[key]; } catch { parts.push(`${key}: [Thrown]`); continue; }
      parts.push(`${key}: ${inspectValue(item, depth + 1, ancestors)}`);
    }
    if (keys.length > MAX_KEYS) parts.push(`... ${keys.length - MAX_KEYS} more`);
    return parts.length > 0 ? `{ ${parts.join(', ')} }` : '{}';
  } catch {
    return '[unprintable]';
  } finally {
    ancestors.delete(value);
  }
}

function inspectTop(value) {
  try {
    // Primitives (and functions, whose inspect branch returns before the
    // cycle set is consulted) never touch the ancestor set, so they skip
    // the per-argument Set allocation on the formatting hot path.
    if (value === null || typeof value !== 'object') return inspectValue(value, 0, null);
    return inspectValue(value, 0, new Set());
  } catch {
    return '[unprintable]';
  }
}

function formatForPlaceholder(specifier, value) {
  switch (specifier) {
    case 's': {
      if (typeof value === 'string') return value;
      if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
        // Template-literal-style coercion so %s mirrors String(value) for
        // ordinary objects, but guarded: inspectValue never throws and
        // never recurses into cycles.
        try { return String(value); } catch { return inspectTop(value); }
      }
      return safeToString(value);
    }
    case 'd':
    case 'i': {
      let num;
      try { num = Number(value); } catch { return 'NaN'; }
      if (specifier === 'i') return String(Number.isNaN(num) ? NaN : Math.trunc(num));
      return String(num);
    }
    case 'f': {
      try { return String(Number(value)); } catch { return 'NaN'; }
    }
    case 'o':
    case 'O':
      return inspectTop(value);
    case 'j': {
      try { return JSON.stringify(value); } catch { return '[Circular]'; }
    }
    case 'c':
      return '';
    default:
      return `%${specifier}`;
  }
}

/**
 * Format a console call's arguments the way browsers/Node do: when the first
 * argument is a string it is a format string consuming `%s %d %i %f %o %O %j
 * %c %%` placeholders; leftover arguments are appended space-separated.
 * Never throws; missing placeholder arguments stay literal.
 */
export function formatConsoleArgs(args) {
  try {
    const list = Array.isArray(args) ? args : [];
    if (list.length === 0) return '';
    const first = list[0];
    if (typeof first !== 'string') {
      // Single building pass: inspect each argument once and join with a
      // space, into one pre-sized array.
      const parts = new Array(list.length);
      for (let i = 0; i < list.length; i++) parts[i] = inspectTop(list[i]);
      return parts.join(' ');
    }
    let argIndex = 1;
    let result = '';
    // Plain messages (no '%' anywhere) skip the per-character scan.
    if (first.includes('%')) {
      let i = 0;
      while (i < first.length) {
        const ch = first[i];
        if (ch !== '%' || i + 1 >= first.length) {
          result += ch;
          i += 1;
          continue;
        }
        const specifier = first[i + 1];
        if (specifier === '%') {
          result += '%';
          i += 2;
          continue;
        }
        if (isConsoleSpecifier(specifier)) {
          if (argIndex < list.length) {
            result += formatForPlaceholder(specifier, list[argIndex]);
            argIndex += 1;
          } else {
            result += `%${specifier}`;
          }
          i += 2;
          continue;
        }
        result += ch;
        i += 1;
      }
    } else {
      result = first;
    }
    const rest = [];
    while (argIndex < list.length) {
      rest.push(inspectTop(list[argIndex]));
      argIndex += 1;
    }
    if (rest.length > 0) {
      result = result.length > 0 ? `${result} ${rest.join(' ')}` : rest.join(' ');
    }
    return truncateString(result);
  } catch {
    return '[unprintable]';
  }
}

const CONSOLE_SPECIFIERS = new Set(['s', 'd', 'i', 'f', 'o', 'O', 'j', 'c']);

function isConsoleSpecifier(specifier) {
  return CONSOLE_SPECIFIERS.has(specifier);
}

function getForwardFn(forward, level) {
  try {
    const fn = forward[level];
    if (typeof fn === 'function') return fn;
  } catch { /* hostile getter: fall through to the log fallback */ }
  try {
    const fallback = forward.log;
    return typeof fallback === 'function' ? fallback : null;
  } catch {
    return null;
  }
}

export function createHostConsole(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let forward = null;
  try { forward = opts.forward && typeof opts.forward === 'object' ? opts.forward : null; } catch { forward = null; }
  const now = (() => {
    try { return typeof opts.now === 'function' ? opts.now : () => 0; } catch { return () => 0; }
  })();
  const entries = [];

  function record(level, args) {
    // Formatting happens before any state mutation so a hostile argument can
    // never leave a half-recorded entry; formatConsoleArgs never throws.
    const text = formatConsoleArgs(args);
    const entry = {
      level,
      args: args.slice(),
      text,
      message: text,
      time: safeClockTime(now),
    };
    entries.push(entry);
    if (forward) {
      const fn = getForwardFn(forward, level);
      if (fn) {
        try { fn.apply(forward, args); } catch { /* injected console failures must not break scripts */ }
      }
    }
    return undefined;
  }

  function recordAssert(args) {
    // Spec: assert(condition, ...message). Nothing is recorded (and nothing
    // forwarded) while the condition holds; a failed assertion is one error
    // entry whose message excludes the condition itself.
    let condition;
    try { condition = args[0]; } catch { condition = false; }
    if (condition) return undefined;
    const messageArgs = args.slice(1);
    const text = messageArgs.length > 0
      ? `Assertion failed: ${formatConsoleArgs(messageArgs)}`
      : 'Assertion failed';
    const entry = {
      level: 'error',
      args: messageArgs,
      text,
      message: text,
      time: safeClockTime(now),
    };
    entries.push(entry);
    if (forward) {
      const fn = getForwardFn(forward, 'error');
      if (fn) {
        try { fn.call(forward, text); } catch { /* injected console failures must not break scripts */ }
      }
    }
    return undefined;
  }

  const api = {
    entries,
    get messages() { return entries; },
    errors() {
      let count = 0;
      for (const entry of entries) if (entry && entry.level === 'error') count += 1;
      return count;
    },
    warnings() {
      let count = 0;
      for (const entry of entries) if (entry && entry.level === 'warn') count += 1;
      return count;
    },
    clear() {
      entries.length = 0;
    },
  };
  // Arrow closures over `record`/`entries`: detached calls
  // (`const { log } = console; log('x')`) never touch `this`.
  for (const level of LEVELS) {
    api[level] = (...args) => record(level, args);
  }
  api.assert = (...args) => recordAssert(args);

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
