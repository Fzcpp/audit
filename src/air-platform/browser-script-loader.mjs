/**
 * 顺序脚本加载器：按给定顺序经 env.document.createElement("script") 插入脚本。
 * - 外部脚本（src）：挂 load / error 监听后再 appendChild，等 load 后才进入下一条；
 *   error 时 reject 并中止后续脚本（此前已加载的脚本保留）。
 * - 内联脚本（inline）：设 textContent 后 appendChild，随即 resolve 进入下一条。
 * 零 Node 内置模块导入、零 DOM 全局标识符，所有 DOM 能力经注入 env 访问。
 * - 文档解析回退链：`env.document` → `env.realDocument`（与 browser-host /
 *   glyph-rasterizer 的真实文档命名对齐），二者皆缺时维持既有 fail-fast 报错。
 */

function validateEntry(entry, index) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError(`loadScriptsSequentially: script entry at index ${index} must be an object`);
  }
  const hasSrc = typeof entry.src === 'string' && entry.src.length > 0;
  const hasInline = typeof entry.inline === 'string';
  if (!hasSrc && !hasInline) {
    throw new TypeError(`loadScriptsSequentially: script entry at index ${index} requires src or inline`);
  }
  return { kind: hasSrc ? 'external' : 'inline', src: hasSrc ? entry.src : null, inline: hasInline ? entry.inline : null, type: typeof entry.type === 'string' && entry.type.length > 0 ? entry.type : null };
}

function waitForScriptLoad(script, container, src, index) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (typeof script.removeEventListener === 'function') {
        script.removeEventListener('load', onLoad);
        script.removeEventListener('error', onError);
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
      const err = new Error(`Script load failed: ${src}`);
      err.code = 'SCRIPT_LOAD_ERROR';
      err.src = src;
      err.index = index;
      err.event = rawEvent;
      reject(err);
    }
    if (typeof script.addEventListener === 'function') {
      script.addEventListener('load', onLoad);
      script.addEventListener('error', onError);
    } else {
      script.onload = onLoad;
      script.onerror = onError;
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
  if (!input || typeof input !== 'object' || !Array.isArray(input.scripts)) {
    throw new TypeError('loadScriptsSequentially requires a scripts array');
  }
  const { scripts, env } = input;
  const doc = env && typeof env === 'object'
    ? (env.document && typeof env.document.createElement === 'function' ? env.document
      : env.realDocument && typeof env.realDocument.createElement === 'function' ? env.realDocument
        : null)
    : null;
  if (!doc) {
    throw new Error('loadScriptsSequentially requires env.document.createElement');
  }
  const container = doc.head || doc.body || doc.documentElement;
  if (!container || typeof container.appendChild !== 'function') {
    throw new Error('loadScriptsSequentially: env.document.head/body with appendChild is required');
  }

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
    const descriptor = validateEntry(scripts[i], i);
    const script = doc.createElement('script');
    if (!script || typeof script !== 'object') {
      const err = new Error('loadScriptsSequentially: createElement("script") returned invalid element');
      err.code = 'SCRIPT_LOAD_ERROR';
      err.index = i;
      err.stats = stats;
      stats.failed = { index: i, src: descriptor.src, message: err.message };
      stats.aborted = true;
      throw err;
    }
    if (descriptor.type) script.type = descriptor.type;

    if (descriptor.kind === 'inline') {
      script.textContent = descriptor.inline;
      try {
        container.appendChild(script);
      } catch (err) {
        const wrapped = new Error(`Script append failed: inline script at index ${i} (${err && err.message ? err.message : String(err)})`);
        wrapped.code = 'SCRIPT_LOAD_ERROR';
        wrapped.index = i;
        wrapped.cause = err;
        stats.failed = { index: i, src: null, message: wrapped.message };
        stats.aborted = true;
        wrapped.stats = stats;
        throw wrapped;
      }
      stats.loaded += 1;
      stats.inline += 1;
      stats.entries.push({ index: i, kind: 'inline', type: descriptor.type });
      continue;
    }

    script.src = descriptor.src;
    try {
      await waitForScriptLoad(script, container, descriptor.src, i);
    } catch (err) {
      stats.failed = { index: i, src: descriptor.src, message: err.message };
      stats.aborted = true;
      stats.entries.push({ index: i, kind: 'external', src: descriptor.src, status: 'failed' });
      err.stats = stats;
      throw err;
    }
    stats.loaded += 1;
    stats.external += 1;
    stats.entries.push({ index: i, kind: 'external', src: descriptor.src, status: 'loaded' });
  }

  return stats;
}
