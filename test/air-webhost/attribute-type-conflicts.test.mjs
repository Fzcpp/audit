import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { MODULE_ERROR_CODES } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE = 'https://example.com/app/index.html';

function setupHost(html, files = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE });
  const context = vm.createContext(host.window);
  const evaluator = function evaluate(code, contextArg, meta) {
    return vm.runInContext(code, context, {
      filename: meta && meta.moduleUrl ? meta.moduleUrl : (meta && meta.url ? meta.url : undefined),
    });
  };
  const loaded = [];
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
  return { doc, host, win: host.window, evaluator, loaded, loadBytes };
}

async function runHtml(html, files = {}) {
  const env = setupHost(html, files);
  const summary = await env.host.runScripts({ evaluator: env.evaluator, loadBytes: env.loadBytes });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { ...env, summary };
}

function scriptForModule(source) {
  return `<script type="module">${source}</script>`;
}

test('static JS-then-json attribute conflict fails at link time before evaluation', async () => {
  const env = await runHtml(scriptForModule([
    "import { v } from './m.js';",
    "import d from './m.js' with { type: 'json' };",
    'window.__ran = true;',
  ].join('\n')), {
    'https://example.com/app/m.js': 'export const v = 1;',
  });
  assert.equal(env.win.__ran, undefined);
  assert.equal(env.summary.failed, 1);
  const err = env.summary.errors[0];
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(err.phase, 'module-syntax');
  assert.match(err.message, /Module "https:\/\/example\.com\/app\/m\.js" is not of type "json"/);
  assert.match(err.message, /imported by https:\/\/example\.com\/app\/index\.html/);
  assert.equal(err.importerUrl, 'https://example.com/app/index.html');
  assert.equal(err.dependencyUrl, 'https://example.com/app/m.js');
  assert.equal(err.specifier, './m.js');
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/m.js').length, 1);
  env.host.dispose();
});

test('static json-then-JS attribute conflict fails at link time naming the importer', async () => {
  const env = await runHtml(scriptForModule([
    "import d from './db.js' with { type: 'json' };",
    "import data from './db.js';",
    'window.__ran = true;',
  ].join('\n')), {
    'https://example.com/app/db.js': '{"x":1}',
  });
  assert.equal(env.win.__ran, undefined);
  assert.equal(env.summary.failed, 1);
  const err = env.summary.errors[0];
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(err.phase, 'module-syntax');
  assert.match(err.message, /Module "https:\/\/example\.com\/app\/db\.js" was already loaded as a JSON module/);
  assert.equal(err.importerUrl, 'https://example.com/app/index.html');
  assert.equal(err.dependencyUrl, 'https://example.com/app/db.js');
  assert.equal(err.specifier, './db.js');
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/db.js').length, 1);
  env.host.dispose();
});

test('cross-entry type conflict is attributed to the conflicting entry only', async () => {
  const env = await runHtml([
    '<script type="module" src="./e1.js"></script>',
    '<script type="module" src="./e2.js"></script>',
  ].join(''), {
    'https://example.com/app/e1.js': "import { v } from './lib.js'; window.__first = v;",
    'https://example.com/app/e2.js': "import d from './lib.js' with { type: 'json' }; window.__second = true;",
    'https://example.com/app/lib.js': 'export const v = 7;',
  });
  assert.equal(env.win.__first, 7);
  assert.equal(env.win.__second, undefined);
  assert.equal(env.summary.executed, 1);
  assert.equal(env.summary.failed, 1);
  const err = env.summary.errors[0];
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(err.phase, 'module-syntax');
  assert.match(err.message, /not of type "json"/);
  assert.match(err.message, /imported by https:\/\/example\.com\/app\/e2\.js/);
  assert.equal(err.importerUrl, 'https://example.com/app/e2.js');
  assert.equal(err.dependencyUrl, 'https://example.com/app/lib.js');
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/lib.js').length, 1);
  env.host.dispose();
});

test('transitive static attribute conflict names the intermediate importer at module-syntax', async () => {
  const env = await runHtml(scriptForModule("import './mid.js'; window.__entryRan = true;"), {
    'https://example.com/app/mid.js': [
      "import { v } from './lib.js';",
      "import d from './lib.js' with { type: 'json' };",
      'window.__midRan = true;',
    ].join('\n'),
    'https://example.com/app/lib.js': 'export const v = 1;',
  });
  assert.equal(env.win.__entryRan, undefined);
  assert.equal(env.win.__midRan, undefined);
  assert.equal(env.summary.failed, 1);
  const err = env.summary.errors[0];
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(err.phase, 'module-syntax');
  assert.match(err.message, /Module "https:\/\/example\.com\/app\/lib\.js" is not of type "json"/);
  assert.match(err.message, /imported by https:\/\/example\.com\/app\/mid\.js/);
  assert.equal(err.dependencyUrl, 'https://example.com/app/lib.js');
  env.host.dispose();
});

test('dynamic import with type json on a JS-loaded URL rejects with a TypeError and keeps the JS namespace', async () => {
  const env = await runHtml(scriptForModule([
    "import { v } from './m.js';",
    'window.__v = v;',
    "window.__p = import('./m.js', { with: { type: 'json' } }).then(() => { window.__bad = true; }, (e) => {",
    '  window.__err = { name: e.name, code: e.code, message: e.message, dependencyUrl: e.dependencyUrl, importerUrl: e.importerUrl, specifier: e.specifier };',
    '});',
  ].join('\n')), {
    'https://example.com/app/m.js': 'export const v = 5;',
  });
  assert.equal(env.win.__bad, undefined);
  assert.equal(env.win.__v, 5);
  assert.deepEqual({ ...env.win.__err }, {
    name: 'TypeError',
    code: MODULE_ERROR_CODES.SYNTAX,
    message: 'Module "https://example.com/app/m.js" is not of type "json"',
    dependencyUrl: 'https://example.com/app/m.js',
    importerUrl: 'https://example.com/app/index.html',
    specifier: './m.js',
  });
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/m.js').length, 1);
  env.host.dispose();
});

test('dynamic import without the attribute of a JSON-loaded URL rejects with a TypeError', async () => {
  const env = await runHtml(scriptForModule([
    "window.__p = import('./db.js', { with: { type: 'json' } }).then((ns) => {",
    '  window.__json = JSON.stringify(ns.default);',
    "  return import('./db.js');",
    '}).then(() => { window.__bad = true; }, (e) => {',
    '  window.__err = { name: e.name, code: e.code, message: e.message, dependencyUrl: e.dependencyUrl, importerUrl: e.importerUrl, specifier: e.specifier };',
    '});',
  ].join('\n')), {
    'https://example.com/app/db.js': '{"x":1}',
  });
  assert.equal(env.win.__json, '{"x":1}');
  assert.equal(env.win.__bad, undefined);
  const err = { ...env.win.__err };
  assert.equal(err.name, 'TypeError');
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.match(err.message, /Module "https:\/\/example\.com\/app\/db\.js" was already loaded as a JSON module and cannot be imported as JavaScript/);
  assert.equal(err.dependencyUrl, 'https://example.com/app/db.js');
  assert.equal(err.importerUrl, 'https://example.com/app/index.html');
  assert.equal(err.specifier, './db.js');
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/db.js').length, 1);
  env.host.dispose();
});

test('matching json requests share one record: inference, explicit attribute and dynamic import', async () => {
  const env = await runHtml(scriptForModule([
    "import d from './data.json';",
    "import * as ns from './data.json';",
    "window.__p = import('./data.json', { with: { type: 'json' } }).then((dyn) => {",
    '  window.__same = dyn === ns;',
    '  window.__val = dyn.default.a;',
    '});',
  ].join('\n')), {
    'https://example.com/app/data.json': '{"a":9}',
  });
  assert.equal(env.win.__same, true);
  assert.equal(env.win.__val, 9);
  assert.equal(env.summary.failed, 0);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/data.json').length, 1);
  env.host.dispose();
});

test('conflicting dynamic request against a failed JS record reports the type conflict, same-type reuses the cached failure', async () => {
  const env = await runHtml(scriptForModule([
    "window.__p = import('./bad.js').then(() => { window.__firstBad = true; }, () => {}).then(() =>",
    "  import('./bad.js', { with: { type: 'json' } }).then(() => { window.__bad = true; }, (e) => {",
    '    window.__conflict = { name: e.name, code: e.code, message: e.message, dependencyUrl: e.dependencyUrl, importerUrl: e.importerUrl, specifier: e.specifier };',
    "    return import('./bad.js');",
    '  }).then(() => { window.__sameTypeBad = true; }, (e) => {',
    '    window.__cached = { code: e.code, message: e.message };',
    '  }));',
  ].join('\n')), {
    'https://example.com/app/bad.js': "throw new Error('eval boom');",
  });
  assert.equal(env.win.__firstBad, undefined);
  assert.equal(env.win.__bad, undefined);
  assert.equal(env.win.__sameTypeBad, undefined);
  assert.deepEqual({ ...env.win.__conflict }, {
    name: 'TypeError',
    code: MODULE_ERROR_CODES.SYNTAX,
    message: 'Module "https://example.com/app/bad.js" is not of type "json"',
    dependencyUrl: 'https://example.com/app/bad.js',
    importerUrl: 'https://example.com/app/index.html',
    specifier: './bad.js',
  });
  assert.equal(env.win.__cached.code, MODULE_ERROR_CODES.EVALUATE);
  assert.match(env.win.__cached.message, /failed to evaluate: eval boom/);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/bad.js').length, 1);
  env.host.dispose();
});

test('conflicting dynamic JS request against a failed JSON-parse record reports the already-loaded-as-JSON conflict', async () => {
  const env = await runHtml(scriptForModule([
    "window.__p = import('./broken.js', { with: { type: 'json' } }).then(() => { window.__firstBad = true; }, () => {}).then(() =>",
    "  import('./broken.js').then(() => { window.__bad = true; }, (e) => {",
    '    window.__conflict = { name: e.name, code: e.code, message: e.message, dependencyUrl: e.dependencyUrl, importerUrl: e.importerUrl, specifier: e.specifier };',
    '  }));',
  ].join('\n')), {
    'https://example.com/app/broken.js': '{invalid json',
  });
  assert.equal(env.win.__firstBad, undefined);
  assert.equal(env.win.__bad, undefined);
  const err = { ...env.win.__conflict };
  assert.equal(err.name, 'TypeError');
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.match(err.message, /Module "https:\/\/example\.com\/app\/broken\.js" was already loaded as a JSON module and cannot be imported as JavaScript/);
  assert.equal(err.dependencyUrl, 'https://example.com/app/broken.js');
  assert.equal(err.importerUrl, 'https://example.com/app/index.html');
  assert.equal(err.specifier, './broken.js');
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/broken.js').length, 1);
  env.host.dispose();
});

test('module script entry for a URL already loaded as JSON reports a module-syntax conflict', async () => {
  const env = await runHtml([
    scriptForModule("const ns = await import('./data.js', { with: { type: 'json' } }); window.__json = ns.default.a;"),
    '<script type="module" src="./data.js"></script>',
  ].join(''), {
    'https://example.com/app/data.js': '{"a":3}',
  });
  assert.equal(env.win.__json, 3);
  assert.equal(env.summary.executed, 1);
  assert.equal(env.summary.failed, 1);
  const err = env.summary.errors[0];
  assert.equal(err.code, MODULE_ERROR_CODES.SYNTAX);
  assert.equal(err.phase, 'module-syntax');
  assert.match(err.message, /already loaded as a JSON module and cannot be run as a module script/);
  assert.equal(env.loaded.filter((entry) => entry.url === 'https://example.com/app/data.js').length, 1);
  env.host.dispose();
});
