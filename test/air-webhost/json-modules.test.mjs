import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  MODULE_ERROR_CODES,
  transformModuleSource,
} from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE = 'https://example.com/app/index.html';

function setupHost(html, options = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    baseUrl: Object.prototype.hasOwnProperty.call(options, 'baseUrl') ? options.baseUrl : BASE,
  });
  const context = vm.createContext(host.window);
  const calls = [];
  const evaluator = function evaluate(code, contextArg, meta) {
    calls.push({ code, meta: meta ? { ...meta } : null });
    return vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  };
  const loaded = [];
  const files = options.files || {};
  function loadBytes(url, meta) {
    loaded.push({ url, meta: meta ? { ...meta } : null });
    if (Object.prototype.hasOwnProperty.call(files, url)) {
      const value = files[url];
      return Promise.resolve(typeof value === 'function' ? value(url, meta) : value);
    }
    const err = new Error(`404 not found: ${url}`);
    err.status = 404;
    return Promise.reject(err);
  }
  return { doc, host, win: host.window, calls, evaluator, loaded, files, loadBytes };
}

async function runHtml(html, options = {}) {
  const env = setupHost(html, options);
  const runOptions = { evaluator: env.evaluator, loadBytes: env.loadBytes };
  if (Object.prototype.hasOwnProperty.call(options, 'allowDynamicImport')) {
    runOptions.allowDynamicImport = options.allowDynamicImport;
  }
  const summary = await env.host.runScripts(runOptions);
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('transform records a json import attribute on type:"json" and by extension', () => {
  const withAttr = transformModuleSource(
    "import data from './data.json' with { type: 'json' };\nwindow.__d = data;",
    { url: BASE },
  );
  assert.equal(withAttr.imports[0].attributeType, 'json');
  assert.equal(withAttr.dependencies[0].attributeType, 'json');

  const byExt = transformModuleSource(
    "import data from './data.json';\nwindow.__d = data;",
    { url: BASE },
  );
  assert.equal(byExt.imports[0].attributeType, 'json');
  assert.equal(byExt.dependencies[0].attributeType, 'json');

  const plainJs = transformModuleSource(
    "import { x } from './dep.js';\nwindow.__d = x;",
    { url: BASE },
  );
  assert.equal('attributeType' in plainJs.imports[0], false);
  assert.equal('attributeType' in plainJs.dependencies[0], false);
});

test('transform rejects non-json import attributes and malformed attribute clauses', () => {
  assert.throws(
    () => transformModuleSource("import css from './x.css' with { type: 'css' };", { url: BASE }),
    (err) => err.code === MODULE_ERROR_CODES.SYNTAX && /import attributes are not supported/.test(err.message),
  );
  assert.throws(
    () => transformModuleSource("import data from './x.json' with { type: 'json', other: 'x' };", { url: BASE }),
    (err) => err.code === MODULE_ERROR_CODES.SYNTAX,
  );
  assert.throws(
    () => transformModuleSource('import data from "./x.json" with { type: "json", type: "json" };', { url: BASE }),
    (err) => err.code === MODULE_ERROR_CODES.SYNTAX && /duplicate import attribute/.test(err.message),
  );
  assert.throws(
    () => transformModuleSource("import data from './x.json' with { type: json };", { url: BASE }),
    (err) => err.code === MODULE_ERROR_CODES.SYNTAX,
  );
});

test('static default import of a .json module yields the parsed value', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': "import data from './data.json' with { type: 'json' };\nwindow.__data = data;",
      'https://example.com/data.json': '{"name":"air","count":3,"nested":{"ok":true}}',
    },
  });
  assert.deepEqual(plain(env.win.__data), { name: 'air', count: 3, nested: { ok: true } });
  assert.deepEqual(env.summary.errors, []);
});

test('static default import of a .json module without an attribute works by extension', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': "import data from './data.json';\nwindow.__data = data;",
      'https://example.com/data.json': '{"a":1}',
    },
  });
  assert.deepEqual(plain(env.win.__data), { a: 1 });
  assert.deepEqual(env.summary.errors, []);
});

test('named imports read top-level JSON keys and namespace shows default plus keys', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': [
        "import data, { name, count } from './data.json';",
        "import * as ns from './data.json';",
        'window.__named = { name, count };',
        'window.__nsKeys = Object.keys(ns).sort();',
        'window.__nsDefault = ns.default;',
        'window.__nsTag = Object.prototype.toString.call(ns);',
        'window.__nsFrozen = Object.isFrozen(ns);',
      ].join('\n'),
      'https://example.com/data.json': '{"name":"air","count":3}',
    },
  });
  assert.deepEqual(plain(env.win.__named), { name: 'air', count: 3 });
  assert.deepEqual(plain(env.win.__nsKeys), ['count', 'default', 'name']);
  assert.deepEqual(plain(env.win.__nsDefault), { name: 'air', count: 3 });
  assert.equal(env.win.__nsTag, '[object Module]');
  assert.equal(env.win.__nsFrozen, true);
  assert.deepEqual(env.summary.errors, []);
});

test('JSON default values are frozen clones so importers cannot mutate shared state', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': [
        "import data, { nested } from './data.json';",
        'window.__snap1 = data;',
        'try { data.nested.ok = false; } catch (e) { window.__mutErr = e.name; }',
        'window.__snap2 = data;',
        'window.__nested = nested;',
        "import * as ns from './data.json';",
        'window.__fresh = ns.default;',
        'window.__frozenDefault = Object.isFrozen(ns.default);',
        'window.__frozenNested = Object.isFrozen(ns.nested);',
        'window.__nsFrozen = Object.isFrozen(ns);',
        'window.__freshRead = ns.default;',
        'window.__cloneIdentity = ns.default === ns.default && ns.default === data;',
      ].join('\n'),
      'https://example.com/data.json': '{"nested":{"ok":true}}',
    },
  });
  assert.equal(env.win.__mutErr, 'TypeError');
  assert.deepEqual(plain(env.win.__snap1), { nested: { ok: true } });
  assert.equal(env.win.__snap1, env.win.__snap2);
  assert.deepEqual(plain(env.win.__nested), { ok: true });
  assert.deepEqual(plain(env.win.__fresh), { nested: { ok: true } });
  assert.equal(env.win.__frozenDefault, true);
  assert.equal(env.win.__frozenNested, true);
  assert.equal(env.win.__nsFrozen, true);
  assert.deepEqual(plain(env.win.__freshRead), { nested: { ok: true } });
  assert.equal(env.win.__cloneIdentity, true);
  assert.equal(env.win.__fresh, env.win.__freshRead);
  assert.deepEqual(env.summary.errors, []);
});

test('non-object JSON roots export only default', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': [
        "import list from './list.json';",
        "import text from './text.json';",
        "import * as ns from './list.json';",
        'window.__list = list;',
        'window.__text = text;',
        'window.__nsKeys = Object.keys(ns);',
      ].join('\n'),
      'https://example.com/list.json': '[1,2,3]',
      'https://example.com/text.json': '"hello"',
    },
  });
  assert.deepEqual(plain(env.win.__list), [1, 2, 3]);
  assert.equal(env.win.__text, 'hello');
  assert.deepEqual(plain(env.win.__nsKeys), ['default']);
  assert.deepEqual(env.summary.errors, []);
});

test('malformed JSON fails with MODULE_SYNTAX_ERROR before evaluation', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': "import data from './bad.json';\nwindow.__ran = true;",
      'https://example.com/bad.json': '{"a":}',
    },
  });
  assert.equal(env.win.__ran, undefined);
  assert.equal(env.summary.errors.length, 1);
  assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(env.summary.errors[0].phase, 'module-syntax');
  assert.match(env.summary.errors[0].message, /invalid JSON module/);
});

test('missing named export from a JSON module is a link-time MODULE_SYNTAX_ERROR', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': "import { nope } from './data.json';\nwindow.__ran = true;",
      'https://example.com/data.json': '{"a":1}',
    },
  });
  assert.equal(env.win.__ran, undefined);
  assert.equal(env.summary.errors[0].code, MODULE_ERROR_CODES.SYNTAX);
  assert.match(env.summary.errors[0].message, /does not provide an export named 'nope'/);
});

test('named re-export of a JSON key forwards through an intermediate module', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': "import { name } from './mid.js';\nwindow.__name = name;",
      'https://example.com/mid.js': "export { name } from './data.json';",
      'https://example.com/data.json': '{"name":"air"}',
    },
  });
  assert.equal(env.win.__name, 'air');
  assert.deepEqual(env.summary.errors, []);
});

test('dynamic import() of a .json URL resolves to the JSON namespace', async () => {
  const env = await runHtml(scriptForModule([
    "const p = import('./data.json');",
    'window.__p = p;',
    "p.then((ns) => { window.__dyn = { keys: Object.keys(ns), def: ns.default, tag: Object.prototype.toString.call(ns) }; }, (e) => { window.__dynErr = e; });",
  ].join('\n')), {
    files: {
      'https://example.com/app/data.json': '{"x":9}',
    },
  });
  await env.win.__p;
  assert.equal(env.win.__dynErr, undefined);
  assert.deepEqual(plain(env.win.__dyn.keys).sort(), ['default', 'x']);
  assert.deepEqual(plain(env.win.__dyn.def), { x: 9 });
  assert.equal(env.win.__dyn.tag, '[object Module]');
  assert.deepEqual(env.summary.errors, []);
});

test('a JSON module is fetched once across static and dynamic importers', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': [
        "import data from './data.json';",
        "import('./data.json').then((ns) => { window.__same = JSON.stringify(data) === JSON.stringify(ns.default); });",
      ].join('\n'),
      'https://example.com/data.json': '{"a":1}',
    },
  });
  const fetches = env.loaded.filter((entry) => entry.url === 'https://example.com/data.json').length;
  assert.equal(fetches, 1);
  assert.equal(env.win.__same, true);
  assert.deepEqual(env.summary.errors, []);
});

test('import.meta.resolve coerces URL-like specifiers per spec ToString', async () => {
  const env = await runHtml(scriptForModule([
    "window.__resolved = import.meta.resolve({ toString() { return './x.js'; } });",
    "try { import.meta.resolve(42); window.__numResolved = true; } catch (e) { window.__numCode = e.code; }",
  ].join('\n')), { files: {} });
  assert.equal(env.win.__resolved, 'https://example.com/app/x.js');
  assert.equal(env.win.__numResolved, undefined);
  assert.equal(env.win.__numCode, MODULE_ERROR_CODES.RESOLVE);
  assert.deepEqual(env.summary.errors, []);
});

test('star re-export of a JSON module forwards named keys but not default', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': [
        "import { name } from './mid.js';",
        "import * as mid from './mid.js';",
        'window.__name = name;',
        'window.__midKeys = Object.keys(mid);',
      ].join('\n'),
      'https://example.com/mid.js': "export * from './data.json';",
      'https://example.com/data.json': '{"name":"air","count":3}',
    },
  });
  assert.equal(env.win.__name, 'air');
  assert.deepEqual(plain(env.win.__midKeys).sort(), ['count', 'name']);
  assert.deepEqual(env.summary.errors, []);
});

test('a JSON object with a top-level "default" key keeps a single default export', async () => {
  const env = await runHtml('<script type="module" src="/main.js"></script>', {
    files: {
      'https://example.com/main.js': [
        "import data from './data.json';",
        "import * as ns from './data.json';",
        'window.__data = data;',
        'window.__keys = Object.keys(ns);',
        'window.__same = data === ns.default;',
      ].join('\n'),
      'https://example.com/data.json': '{"default":"inner","a":1}',
    },
  });
  assert.deepEqual(plain(env.win.__data), { default: 'inner', a: 1 });
  assert.deepEqual(plain(env.win.__keys).sort(), ['a', 'default']);
  assert.equal(env.win.__same, true);
  assert.deepEqual(env.summary.errors, []);
});
