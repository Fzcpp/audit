/**
 * 顺序脚本加载器：按给定顺序经 env.document.createElement("script") 插入脚本。
 * - 外部脚本（src）：挂 load / error 监听后再 appendChild，等 load 后才进入下一条；
 *   error 时 reject 并中止后续脚本（此前已加载的脚本保留），不做内联或备用 URL 回退。
 * - 内联脚本（inline）：设 textContent 后 appendChild，随即 resolve 进入下一条。
 * 零 Node 内置模块导入、零 DOM 全局标识符，所有 DOM 能力经注入 env 访问。
 * - 文档唯一来源为 `env.document`（ADR-037 零回退）：绝不回退到 `env.realDocument`，
 *   容器唯一来源为 `document.head`；任一属性读取抛错原样向上传播，绝不吞错当作缺失。
 * - 公共契约不变式：`input` / 脚本条目属性只读取一次（普通属性读取），坏 getter
 *   包装为带 `cause` 与 `code` 的 TypeError 并带上已加载进度（`err.stats`）；
 *   每条 entry 条目属性先复制成内部 descriptor 后冻结，后续条目缺失/读取失败时
 *   `err.stats.entries` 仍完整保留此前已成功的条目；外部脚本 settle 后监听器在
 *   `finally` 中确定性清理（cleanup 抛错使加载 fail-closed 拒绝，绝不吞错或挂起），
 *   失败的脚本节点在宿主支持 `removeChild` 时同步摘除，重复 load/error 后 settle 忽略；
 *   本函数从不修改调用方的 `input` / `scripts` / 条目对象。
 */

const SCRIPT_LOAD_ERROR_CODE = 'SCRIPT_LOAD_ERROR';
const SCRIPT_ENTRY_ERROR_CODE = 'SCRIPT_ENTRY_INVALID';

class ScriptLoadError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'ScriptLoadError';
    this.code = SCRIPT_LOAD_ERROR_CODE;
  }
}

class ScriptEntryError extends TypeError {
  constructor(message, options) {
    super(message, options);
    this.name = 'ScriptEntryError';
    this.code = SCRIPT_ENTRY_ERROR_CODE;
  }
}

function messageOf(err) {
  if (err && typeof err.message === 'string' && err.message.length > 0) return err.message;
  return String(err);
}

function entryError(index, message, cause) {
  const err = new ScriptEntryError(
    `loadScriptsSequentially: script entry at index ${index} ${message}`,
    cause !== undefined ? { cause } : undefined,
  );
  err.index = index;
  return err;
}

function validateEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw entryError(index, 'must be an object');
  }
  let rawSrc;
  let rawInline;
  let rawType;
  try {
    rawSrc = entry.src;
    rawInline = entry.inline;
    rawType = entry.type;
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
    throw new ScriptEntryError(`loadScriptsSequentially requires a readable scripts array (${messageOf(err)})`, { cause: err });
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
  if (!env || typeof env !== 'object') return null;
  const doc = env.document;
  if (!doc || typeof doc !== 'object') return null;
  if (typeof doc.createElement !== 'function') return null;
  return doc;
}

function removePartialScript(container, script) {
  if (typeof container.removeChild !== 'function') return;
  const listed = Array.isArray(container.children) && container.children.includes(script);
  if (listed || script.parentNode === container) {
    container.removeChild(script);
  }
}

async function waitForScriptLoad(script, container, src, index) {
  const hasAddEventListener = script.addEventListener !== undefined;
  if (hasAddEventListener && typeof script.addEventListener !== 'function') {
    const err = new ScriptLoadError(`Script setup failed: addEventListener is not callable for ${src}`, {
      cause: new TypeError('script.addEventListener must be a function when present'),
    });
    err.src = src;
    err.index = index;
    throw err;
  }
  let resolveLoad;
  let rejectLoad;
  const completion = new Promise((resolve, reject) => {
    resolveLoad = resolve;
    rejectLoad = reject;
  });
  const onLoad = () => {
    resolveLoad();
  };
  const onError = (rawEvent) => {
    const source = rawEvent !== undefined ? rawEvent : null;
    const err = new ScriptLoadError(`Script load failed: ${src}`, source !== null ? { cause: source } : undefined);
    err.src = src;
    err.index = index;
    err.event = source;
    rejectLoad(err);
  };
  let appended = false;
  let loaded = false;
  try {
    if (hasAddEventListener) {
      script.addEventListener('load', onLoad);
      script.addEventListener('error', onError);
    } else {
      script.onload = onLoad;
      script.onerror = onError;
    }
    container.appendChild(script);
    appended = true;
    await completion;
    loaded = true;
  } catch (err) {
    if (err && typeof err === 'object' && err.code === SCRIPT_LOAD_ERROR_CODE) throw err;
    const wrapped = new ScriptLoadError(`Script load failed: ${src}`, { cause: err });
    wrapped.src = src;
    wrapped.index = index;
    wrapped.event = null;
    throw wrapped;
  } finally {
    if (hasAddEventListener && typeof script.removeEventListener === 'function') {
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
    }
    if (script.onload === onLoad) script.onload = null;
    if (script.onerror === onError) script.onerror = null;
    if (appended && !loaded) {
      removePartialScript(container, script);
    }
  }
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
    throw new ScriptEntryError(`loadScriptsSequentially requires a readable scripts array (${messageOf(err)})`, { cause: err });
  }
  if (!Array.isArray(rawScripts)) {
    throw new TypeError('loadScriptsSequentially requires a scripts array');
  }
  const scripts = readScriptsArray(rawScripts);

  const doc = resolveDocument(input.env);
  if (!doc) {
    throw new Error('loadScriptsSequentially requires env.document.createElement');
  }
  const container = doc.head;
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
      const wrapped = new ScriptLoadError(`loadScriptsSequentially: createElement("script") failed at index ${i} (${messageOf(err)})`, { cause: err });
      wrapped.index = i;
      wrapped.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: wrapped.message };
      stats.aborted = true;
      throw wrapped;
    }
    if (!script || typeof script !== 'object') {
      const err = new ScriptLoadError('loadScriptsSequentially: createElement("script") returned invalid element');
      err.index = i;
      err.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: err.message };
      stats.aborted = true;
      throw err;
    }
    try {
      if (descriptor.type) script.type = descriptor.type;
    } catch (err) {
      const wrapped = new ScriptLoadError(`Script setup failed: script at index ${i} (${messageOf(err)})`, { cause: err });
      wrapped.index = i;
      wrapped.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: wrapped.message };
      stats.aborted = true;
      throw wrapped;
    }

    if (descriptor.kind === 'inline') {
      let appended = false;
      try {
        script.textContent = descriptor.inline;
        container.appendChild(script);
        appended = true;
      } catch (err) {
        const wrapped = new ScriptLoadError(`Script append failed: inline script at index ${i} (${messageOf(err)})`, { cause: err });
        wrapped.index = i;
        wrapped.stats = stats;
        stats.failed = { index: i, src: null, message: wrapped.message };
        stats.aborted = true;
        stats.entries.push(Object.freeze({ index: i, kind: 'inline', type: descriptor.type, status: 'failed' }));
        throw wrapped;
      } finally {
        if (!appended) removePartialScript(container, script);
      }
      stats.loaded += 1;
      stats.inline += 1;
      stats.entries.push(Object.freeze({ index: i, kind: 'inline', type: descriptor.type }));
      continue;
    }

    try {
      script.src = descriptor.src;
    } catch (err) {
      const wrapped = new ScriptLoadError(`Script setup failed: script at index ${i} (${messageOf(err)})`, { cause: err });
      wrapped.index = i;
      wrapped.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: wrapped.message };
      stats.aborted = true;
      stats.entries.push(Object.freeze({ index: i, kind: 'external', src: descriptor.src, status: 'failed' }));
      throw wrapped;
    }
    try {
      await waitForScriptLoad(script, container, descriptor.src, i);
    } catch (err) {
      const failure = err && typeof err === 'object' && err.code === SCRIPT_LOAD_ERROR_CODE
        ? err
        : new ScriptLoadError(messageOf(err), { cause: err });
      failure.src = descriptor.src;
      failure.index = i;
      stats.failed = { index: i, src: descriptor.src, message: failure.message };
      stats.aborted = true;
      stats.entries.push(Object.freeze({ index: i, kind: 'external', src: descriptor.src, status: 'failed' }));
      failure.stats = stats;
      throw failure;
    }
    stats.loaded += 1;
    stats.external += 1;
    const loadedEntry = { index: i, kind: 'external', src: descriptor.src, status: 'loaded' };
    if (descriptor.type !== null) loadedEntry.type = descriptor.type;
    stats.entries.push(Object.freeze(loadedEntry));
  }

  return stats;
}
