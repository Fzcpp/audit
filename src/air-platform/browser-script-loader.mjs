/**
 * 顺序脚本加载器：按给定顺序经 env.document.createElement("script") 插入脚本。
 * - 外部脚本（src）：挂 load / error 监听后再 appendChild，等 load 后才进入下一条；
 *   error 时 reject 并中止后续脚本（此前已加载的脚本保留）。
 * - 内联脚本（inline）：设 textContent 后 appendChild，随即 resolve 进入下一条。
 * 零 Node 内置模块导入、零 DOM 全局标识符，所有 DOM 能力经注入 env 访问。
 * - 文档解析回退链：`env.document` → `env.realDocument`（与 browser-host /
 *   glyph-rasterizer 的真实文档命名对齐），二者皆缺时维持既有 fail-fast 报错。
 * - 公共契约不变式：`input` / 脚本条目属性只读取一次（own-property 回退原型链的
 *   普通属性读取），坏 getter 以 TypeError 包裹并带上已加载进度（`err.stats`）；
 *   每条 entry 条目属性先复制成内部 descriptor 后冻结，后续条目缺失/读取失败时
 *   `err.stats.entries` 仍完整保留此前已成功的条目；外部脚本的 settle 回调在
 *   cleanup 抛错时不得阻塞 resolve，重复 load/error 后 settle 直接忽略；
 *   本函数从不修改调用方的 `input` / `scripts` / 条目对象。
 */

const SCRIPT_LOAD_ERROR_CODE = 'SCRIPT_LOAD_ERROR';

function messageOf(err) {
  try {
    if (err && typeof err.message === 'string' && err.message.length > 0) return err.message;
  } catch {
    return String(err);
  }
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function entryError(index, message, cause) {
  const err = new TypeError(`loadScriptsSequentially: script entry at index ${index} ${message}`);
  if (cause !== undefined) err.cause = cause;
  err.index = index;
  err.code = 'SCRIPT_ENTRY_INVALID';
  return err;
}

function readOwnThenPrototype(obj, key) {
  let value;
  try {
    value = obj[key];
  } catch (err) {
    throw err;
  }
  return value;
}

function validateEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw entryError(index, 'must be an object');
  }
  let rawSrc;
  let rawInline;
  let rawType;
  try {
    rawSrc = readOwnThenPrototype(entry, 'src');
    rawInline = readOwnThenPrototype(entry, 'inline');
    rawType = readOwnThenPrototype(entry, 'type');
  } catch (err) {
    throw entryError(index, `property is not readable (${messageOf(err)})`, err);
  }
  const hasSrc = typeof rawSrc === 'string' && rawSrc.length > 0;
  const hasInline = typeof rawInline === 'string';
  if (!hasSrc && !hasInline) {
    throw entryError(index, 'requires src or inline');
  }
  return Object.freeze({
    kind: hasSrc ? 'external' : 'inline',
    src: hasSrc ? rawSrc : null,
    inline: hasInline ? rawInline : null,
    type: typeof rawType === 'string' && rawType.length > 0 ? rawType : null,
  });
}

function readScriptsArray(scripts) {
  if (!Array.isArray(scripts)) {
    throw new TypeError('loadScriptsSequentially requires a scripts array');
  }
  let total;
  try {
    total = scripts.length;
  } catch (err) {
    const wrapped = new TypeError(`loadScriptsSequentially requires a readable scripts array (${messageOf(err)})`);
    wrapped.cause = err;
    wrapped.code = 'SCRIPT_ENTRY_INVALID';
    throw wrapped;
  }
  if (!Number.isInteger(total) || total < 0) {
    throw new TypeError('loadScriptsSequentially requires a scripts array');
  }
  const snapshot = new Array(total);
  for (let i = 0; i < total; i += 1) {
    let item;
    try {
      item = scripts[i];
    } catch (err) {
      const wrapped = entryError(i, `is not readable (${messageOf(err)})`, err);
      wrapped.stats = {
        total,
        loaded: 0,
        inline: 0,
        external: 0,
        failed: { index: i, src: null, message: wrapped.message },
        aborted: true,
        entries: [],
      };
      throw wrapped;
    }
    snapshot[i] = item;
  }
  return snapshot;
}

function resolveDocument(env) {
  const candidates = [];
  try { candidates.push(env && typeof env === 'object' ? env.document : undefined); } catch { /* unreadable counts as missing */ }
  try { candidates.push(env && typeof env === 'object' ? env.realDocument : undefined); } catch { /* unreadable counts as missing */ }
  for (const doc of candidates) {
    if (!doc || typeof doc !== 'object') continue;
    let createElement;
    try {
      createElement = doc.createElement;
    } catch {
      continue;
    }
    if (typeof createElement === 'function') return doc;
  }
  return null;
}

function waitForScriptLoad(script, container, src, index) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try {
        if (typeof script.removeEventListener === 'function') {
          script.removeEventListener('load', onLoad);
          script.removeEventListener('error', onError);
        }
      } catch {
        /* cleanup must never block settle */
      }
      try {
        if (script.onload === onLoad) script.onload = null;
        if (script.onerror === onError) script.onerror = null;
      } catch {
        /* readonly handler slots are left as-is */
      }
    };
    function onLoad() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }
    function onError(rawEvent) {
      if (settled) return;
      settled = true;
      cleanup();
      const source = rawEvent !== undefined ? rawEvent : null;
      const err = new Error(`Script load failed: ${src}`);
      err.code = SCRIPT_LOAD_ERROR_CODE;
      err.src = src;
      err.index = index;
      err.event = source;
      if (source !== null) err.cause = source;
      reject(err);
    }
    try {
      if (typeof script.addEventListener === 'function') {
        script.addEventListener('load', onLoad);
        script.addEventListener('error', onError);
      } else {
        script.onload = onLoad;
        script.onerror = onError;
      }
    } catch (err) {
      onError(err);
      return;
    }
    try {
      container.appendChild(script);
    } catch (err) {
      onError(err);
    }
  });
}

/**
 * 顺序加载脚本列表。
 * @param {{ scripts: Array<{ src?: string, inline?: string, type?: string }>, env: object }} input
 * @returns {Promise<{ total: number, loaded: number, inline: number, external: number, failed: null, aborted: boolean, entries: Array<object> }>}
 */
export async function loadScriptsSequentially(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('loadScriptsSequentially requires a scripts array');
  }
  let rawScripts;
  try {
    rawScripts = input.scripts;
  } catch (err) {
    const wrapped = new TypeError(`loadScriptsSequentially requires a readable scripts array (${messageOf(err)})`);
    wrapped.cause = err;
    wrapped.code = 'SCRIPT_ENTRY_INVALID';
    throw wrapped;
  }
  if (!Array.isArray(rawScripts)) {
    throw new TypeError('loadScriptsSequentially requires a scripts array');
  }
  const scripts = readScriptsArray(rawScripts);

  let env;
  try {
    env = input.env;
  } catch {
    env = undefined;
  }
  const doc = resolveDocument(env);
  if (!doc) {
    throw new Error('loadScriptsSequentially requires env.document.createElement');
  }
  let container;
  try {
    container = doc.head || doc.body || doc.documentElement;
  } catch {
    container = null;
  }
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('loadScriptsSequentially: env.document.head/body with appendChild is required');
  }

  const createElement = doc.createElement;

  const stats = {
    total: scripts.length,
    loaded: 0,
    inline: 0,
    external: 0,
    failed: null,
    aborted: false,
    entries: [],
  };

  for (let i = 0; i < scripts.length; i += 1) {
    let descriptor;
    try {
      descriptor = validateEntry(scripts[i], i);
    } catch (err) {
      if (err && typeof err === 'object' && !('stats' in err)) {
        err.stats = stats;
        if (stats.failed === null) {
          stats.failed = { index: i, src: null, message: err.message };
        }
        stats.aborted = true;
      }
      throw err;
    }
    let script;
    try {
      script = createElement.call(doc, 'script');
    } catch (err) {
      const wrapped = new Error(`loadScriptsSequentially: createElement("script") failed at index ${i} (${messageOf(err)})`);
      wrapped.code = SCRIPT_LOAD_ERROR_CODE;
      wrapped.index = i;
      wrapped.cause = err;
      wrapped.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: wrapped.message };
      stats.aborted = true;
      throw wrapped;
    }
    if (!script || typeof script !== 'object') {
      const err = new Error('loadScriptsSequentially: createElement("script") returned invalid element');
      err.code = SCRIPT_LOAD_ERROR_CODE;
      err.index = i;
      err.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: err.message };
      stats.aborted = true;
      throw err;
    }
    try {
      if (descriptor.type) script.type = descriptor.type;
    } catch (err) {
      const wrapped = new Error(`Script setup failed: script at index ${i} (${messageOf(err)})`);
      wrapped.code = SCRIPT_LOAD_ERROR_CODE;
      wrapped.index = i;
      wrapped.cause = err;
      wrapped.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: wrapped.message };
      stats.aborted = true;
      throw wrapped;
    }

    if (descriptor.kind === 'inline') {
      try {
        script.textContent = descriptor.inline;
      } catch (err) {
        const wrapped = new Error(`Script setup failed: inline script at index ${i} (${messageOf(err)})`);
        wrapped.code = SCRIPT_LOAD_ERROR_CODE;
        wrapped.index = i;
        wrapped.cause = err;
        wrapped.stats = stats;
        stats.failed = { index: i, src: null, message: wrapped.message };
        stats.aborted = true;
        stats.entries.push(Object.freeze({ index: i, kind: 'inline', type: descriptor.type, status: 'failed' }));
        throw wrapped;
      }
      try {
        container.appendChild(script);
      } catch (err) {
        const wrapped = new Error(`Script append failed: inline script at index ${i} (${messageOf(err)})`);
        wrapped.code = SCRIPT_LOAD_ERROR_CODE;
        wrapped.index = i;
        wrapped.cause = err;
        wrapped.stats = stats;
        stats.failed = { index: i, src: null, message: wrapped.message };
        stats.aborted = true;
        stats.entries.push(Object.freeze({ index: i, kind: 'inline', type: descriptor.type, status: 'failed' }));
        throw wrapped;
      }
      stats.loaded += 1;
      stats.inline += 1;
      stats.entries.push(Object.freeze({ index: i, kind: 'inline', type: descriptor.type }));
      continue;
    }

    try {
      script.src = descriptor.src;
    } catch (err) {
      const wrapped = new Error(`Script setup failed: script at index ${i} (${messageOf(err)})`);
      wrapped.code = SCRIPT_LOAD_ERROR_CODE;
      wrapped.index = i;
      wrapped.cause = err;
      wrapped.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: wrapped.message };
      stats.aborted = true;
      stats.entries.push(Object.freeze({ index: i, kind: 'external', src: descriptor.src, status: 'failed' }));
      throw wrapped;
    }
    try {
      await waitForScriptLoad(script, container, descriptor.src, i);
    } catch (err) {
      stats.failed = { index: i, src: descriptor.src, message: err.message };
      stats.aborted = true;
      stats.entries.push(Object.freeze({ index: i, kind: 'external', src: descriptor.src, status: 'failed' }));
      err.stats = stats;
      throw err;
    }
    stats.loaded += 1;
    stats.external += 1;
    const loadedEntry = { index: i, kind: 'external', src: descriptor.src, status: 'loaded' };
    if (descriptor.type !== null) loadedEntry.type = descriptor.type;
    stats.entries.push(Object.freeze(loadedEntry));
  }

  return stats;
}
