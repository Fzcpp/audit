/**
 * Console proxy for the virtual window: captures every call in an entries
 * array (optionally forwarding to an injected host console) and counts error
 * level calls via errors().
 *
 * Fail-closed contract (ADR-037): ordinary values — including circular or
 * mutually-referential object graphs, BigInt and Symbol primitives — are
 * formatted without throwing (cyclic object inspection terminates at the
 * ancestor cycle guard with `[Circular]`). Hostile failures — throwing
 * getters/toString/valueOf/JSON serialization, a throwing clock, a throwing
 * forward console method or method getter — never silently fall back or
 * swallow: they surface as WebHostConsoleError with `code` and `cause`.
 * Forward-console failures throw after the entry has been recorded.
 * Entry formatting uses a local dependency-free formatter (no Node `util`).
 */

const LEVELS = Object.freeze(['log', 'info', 'warn', 'error', 'debug', 'trace']);

const MAX_DEPTH = 4;
const MAX_KEYS = 20;
const MAX_ITEMS = 20;
const MAX_STRING = 200;

export class WebHostConsoleError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = 'WebHostConsoleError';
    this.code = code;
    if (cause !== undefined && this.cause === undefined) this.cause = cause;
  }
}

function readClockTime(now) {
  let value;
  try {
    value = now();
  } catch (err) {
    throw new WebHostConsoleError('WEBHOST_CONSOLE_CLOCK_FAILED', 'console clock threw', err);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WebHostConsoleError('WEBHOST_CONSOLE_CLOCK_INVALID', 'console clock returned a non-finite number');
  }
  return value;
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
  if (type === 'symbol') return String(value);
  if (type === 'function') {
    const name = typeof value.name === 'string' ? value.name : '';
    return `[Function${name ? `: ${name}` : ''}]`;
  }
  if (ancestors.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Object]';
  const isArray = Array.isArray(value);
  ancestors.add(value);
  try {
    if (isArray) {
      const length = value.length;
      const parts = [];
      const limit = Math.min(length, MAX_ITEMS);
      for (let i = 0; i < limit; i += 1) {
        parts.push(inspectValue(value[i], depth + 1, ancestors));
      }
      if (length > MAX_ITEMS) parts.push(`... ${length - MAX_ITEMS} more`);
      return `[${parts.join(', ')}]`;
    }
    const keys = Object.keys(value);
    const parts = [];
    const limit = Math.min(keys.length, MAX_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      parts.push(`${key}: ${inspectValue(value[key], depth + 1, ancestors)}`);
    }
    if (keys.length > MAX_KEYS) parts.push(`... ${keys.length - MAX_KEYS} more`);
    return parts.length > 0 ? `{ ${parts.join(', ')} }` : '{}';
  } finally {
    ancestors.delete(value);
  }
}

function inspectTop(value) {
  if (value === null || typeof value !== 'object') return inspectValue(value, 0, null);
  return inspectValue(value, 0, new Set());
}

function formatForPlaceholder(specifier, value) {
  switch (specifier) {
    case 's':
      return String(value);
    case 'd':
    case 'i': {
      const num = Number(value);
      if (specifier === 'i') return String(Number.isNaN(num) ? NaN : Math.trunc(num));
      return String(num);
    }
    case 'f':
      return String(Number(value));
    case 'o':
    case 'O':
      return inspectTop(value);
    case 'j':
      return JSON.stringify(value);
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
 * Missing placeholder arguments stay literal. Cyclic object references
 * format without throwing; hostile getters/toString/valueOf/JSON failures
 * throw WebHostConsoleError with `code` and `cause`.
 */
export function formatConsoleArgs(args) {
  try {
    const list = Array.isArray(args) ? args : [];
    if (list.length === 0) return '';
    const first = list[0];
    if (typeof first !== 'string') {
      const parts = new Array(list.length);
      for (let i = 0; i < list.length; i++) parts[i] = inspectTop(list[i]);
      return parts.join(' ');
    }
    let argIndex = 1;
    let result = '';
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
  } catch (err) {
    if (err instanceof WebHostConsoleError) throw err;
    throw new WebHostConsoleError('WEBHOST_CONSOLE_FORMAT_FAILED', 'console argument formatting failed', err);
  }
}

const CONSOLE_SPECIFIERS = new Set(['s', 'd', 'i', 'f', 'o', 'O', 'j', 'c']);

function isConsoleSpecifier(specifier) {
  return CONSOLE_SPECIFIERS.has(specifier);
}

function getForwardFn(forward, level) {
  let fn;
  try {
    fn = forward[level];
  } catch (err) {
    throw new WebHostConsoleError('WEBHOST_CONSOLE_FORWARD_LOOKUP_FAILED', `console forward ${level} getter threw`, err);
  }
  if (typeof fn === 'function') return fn;
  try {
    fn = forward.log;
  } catch (err) {
    throw new WebHostConsoleError('WEBHOST_CONSOLE_FORWARD_LOOKUP_FAILED', 'console forward log getter threw', err);
  }
  return typeof fn === 'function' ? fn : null;
}

export function createHostConsole(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let forwardValue;
  let nowOption;
  try {
    forwardValue = opts.forward;
    nowOption = opts.now;
  } catch (err) {
    throw new WebHostConsoleError('WEBHOST_CONSOLE_OPTIONS_FAILED', 'console options getter threw', err);
  }
  const forward = forwardValue !== null && (typeof forwardValue === 'object' || typeof forwardValue === 'function')
    ? forwardValue
    : null;
  const clock = typeof nowOption === 'function' ? nowOption : () => 0;
  const entries = [];

  function record(level, args) {
    const text = formatConsoleArgs(args);
    const time = readClockTime(clock);
    const entry = {
      level,
      args: args.slice(),
      text,
      message: text,
      time,
    };
    entries.push(entry);
    if (forward) {
      const fn = getForwardFn(forward, level);
      if (fn) {
        try {
          fn.apply(forward, args);
        } catch (err) {
          throw new WebHostConsoleError('WEBHOST_CONSOLE_FORWARD_FAILED', `console forward ${level} threw after recording entry`, err);
        }
      }
    }
    return undefined;
  }

  function recordAssert(args) {
    const condition = args[0];
    if (condition) return undefined;
    const messageArgs = args.slice(1);
    const text = messageArgs.length > 0
      ? `Assertion failed: ${formatConsoleArgs(messageArgs)}`
      : 'Assertion failed';
    const time = readClockTime(clock);
    const entry = {
      level: 'error',
      args: messageArgs,
      text,
      message: text,
      time,
    };
    entries.push(entry);
    if (forward) {
      const fn = getForwardFn(forward, 'error');
      if (fn) {
        try {
          fn.call(forward, text);
        } catch (err) {
          throw new WebHostConsoleError('WEBHOST_CONSOLE_FORWARD_FAILED', 'console forward assert threw after recording entry', err);
        }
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
