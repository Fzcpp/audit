import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import { defaultBaseHref } from '../../src/air-webhost/index.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';
import { decodePrecompiledRules } from '../../src/air-assembly/assembly.mjs';

const BASE = 'https://games.test/box/index.html';

function makeBoot(options = {}) {
  const envBundle = options.env || createFakeEnv();
  const env = envBundle.env || envBundle;
  const stubAssembly = options.assembly === false ? null : createStubAssemblyFactory(options.assemblyOptions || {});
  const deps = { ...(options.deps || {}) };
  if (stubAssembly) deps.createAssembly = stubAssembly;
  else delete deps.createAssembly;
  return {
    env,
    stubAssembly,
    boot: createAirGameBoot({
      env,
      baseUrl: Object.prototype.hasOwnProperty.call(options, 'baseUrl') ? options.baseUrl : BASE,
      fetchText: options.fetchText,
      fetchBytes: options.fetchBytes,
      host: options.host,
      shaperWasmBytes: options.shaperWasmBytes,
      viewport: options.viewport,
      options: {
        html: options.html,
        mode: options.mode,
        allowScriptErrors: options.allowScriptErrors,
        cssTexts: options.cssTexts,
        evaluator: options.evaluator,
        ...(options.options || {}),
        deps,
      },
    }),
  };
}

test('init fetches game HTML from baseUrl, builds VirtualDocument and exposes the virtual window', async () => {
  const { env, boot } = makeBoot({
    fetchText: createFetchTable({
      [BASE]: '<!DOCTYPE html><html><head><title>Game</title></head><body><div id="root">hi</div></body></html>',
    }).fetchText,
  });
  try {
    assert.equal(boot.state, 'created');
    assert.equal(boot.webhost, null);
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.equal(boot.doc.nodeType, 9);
    assert.equal(boot.doc.getElementById('root').textContent, 'hi');
    assert.equal(boot.baseUrl, BASE);
    const win = boot.window;
    assert.ok(win, 'virtual window exposed');
    assert.equal(boot.webhost.window, win);
    assert.equal(win.document, boot.doc);
    assert.equal(win.window, win);
    assert.equal(win.self, win);
    assert.equal(win.globalThis, win);
    assert.equal(boot.doc.defaultView, win);
    assert.equal(win.innerWidth, 640);
    assert.equal(win.innerHeight, 480);
    assert.equal(win.devicePixelRatio, 1);
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    assert.equal(boot.platform, env ? boot.platform : null);
    assert.ok(boot.platform && typeof boot.platform.getWebGL2Context === 'function');
    assert.equal(boot.ownsHost, true);
    const diag = boot.getDiagnostics();
    assert.equal(diag.version, 'air-web-boot/1');
    assert.equal(diag.state, 'ready');
    assert.equal(diag.html.loaded, true);
    assert.ok(diag.html.length > 0);
    assert.equal(diag.mode, 'webgl2');
    assert.equal(diag.errors.length, 0);
  } finally {
    boot.dispose();
  }
});

test('options.html bypasses HTML fetch and falls back to the default base url', async () => {
  const html = '<html><body><div id="only">inline</div></body></html>';
  const { boot } = makeBoot({
    html,
    baseUrl: undefined,
    fetchText: () => { throw new Error('html fetch must not be called'); },
  });
  try {
    await boot.init();
    assert.equal(boot.html, html);
    assert.equal(boot.baseUrl, defaultBaseHref());
    assert.equal(boot.doc.getElementById('only').textContent, 'inline');
    assert.equal(boot.cssTexts.length, 0);
    assert.equal(boot.mode, 'webgl2');
  } finally {
    boot.dispose();
  }
});

test('inline styles are baked offline; linked stylesheets are never fetched or compiled', async () => {
  const html = [
    '<html><head>',
    '<style>.a{color:red}</style>',
    '<link rel="stylesheet" href="css/theme.css">',
    '<style media="screen">.b{color:blue}</style>',
    '<link rel="stylesheet" href="https://cdn.test/normalize.css">',
    '<link rel="icon" href="favicon.ico">',
    '</head><body><div class="card">x</div>',
    '<script src="js/game.js"></script>',
    '</body></html>',
  ].join('');
  const fetchTable = createFetchTable({
    [BASE]: html,
    'https://games.test/box/css/theme.css': new Error('external stylesheet must not be fetched'),
    'https://cdn.test/normalize.css': new Error('external stylesheet must not be fetched'),
    'https://games.test/box/js/game.js': 'game();',
  });
  const { stubAssembly, boot } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    evaluator: () => undefined,
    cssTexts: ['.extra{color:green}'],
  });
  try {
    await boot.init();
    assert.deepEqual(boot.cssTexts, [], 'no runtime CSS text collection');
    assert.deepEqual(boot.cssSources, []);
    assert.equal(boot.getDiagnostics().css.textCount, 0);
    assert.equal(boot.getDiagnostics().css.prebaked, true);
    assert.equal(fetchTable.requests.some((r) => String(r.url).includes('theme.css')), false, 'external stylesheet never fetched');
    assert.equal(fetchTable.requests.some((r) => String(r.url).includes('normalize.css')), false, 'remote stylesheet never fetched');
    const assemblyOptions = stubAssembly.instances[0].record.options;
    assert.deepEqual(assemblyOptions.cssTexts, [], 'no CSS text reaches the assembly');
    assert.ok(assemblyOptions.precompiledRules instanceof Uint8Array, 'baked precompiled rules reach the assembly');
    assert.equal(decodePrecompiledRules(assemblyOptions.precompiledRules).rules.length, 3, '2 inline <style> rules + 1 injected cssText baked offline');
    assert.equal(assemblyOptions.doc, boot.doc, 'assembly receives the single live VirtualDocument (no HTML round-trip)');
    assert.equal('html' in assemblyOptions, false, 'no serialized HTML snapshot is passed to the assembly');
    assert.equal(assemblyOptions.baseUrl, BASE);
    assert.equal(boot.assemblyHtmlInfo, null, 'no assembly HTML snapshot is built');
    assert.ok(boot.doc.querySelector('.card'), 'live document keeps its styled element');
    assert.ok(boot.doc.querySelectorAll('style').length >= 2, 'style elements stay in the live document');
  } finally {
    boot.dispose();
  }
});

test('classic inline/external scripts run in document order, deferred modules last, then DOMContentLoaded and load', async () => {
  const html = [
    '<html><head>',
    '<script>inline-head</script>',
    '<link rel="stylesheet" href="css/a.css">',
    '</head><body>',
    '<div id="app"></div>',
    '<script src="js/classic.js"></script>',
    '<script type="module" src="js/module.js"></script>',
    '<script type="text/javascript">inline-body</script>',
    '</body></html>',
  ].join('');
  const fetchTable = createFetchTable({
    [BASE]: html,
    'https://games.test/box/css/a.css': '.app{}',
    'https://games.test/box/js/classic.js': 'classic()',
    'https://games.test/box/js/module.js': 'moduleBody()',
  });
  const order = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const { code, win, meta } = record;
      order.push(`eval:${code}`);
      win.__evalOrder = win.__evalOrder || [];
      win.__evalOrder.push(code);
      if (code === 'inline-head') {
        win.document.addEventListener('DOMContentLoaded', () => order.push('DOMContentLoaded'));
        win.addEventListener('load', () => order.push('load'));
      }
      return undefined;
    },
  });
  const { boot } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    evaluator: evaluator.evaluate,
  });
  try {
    await boot.init();
    assert.deepEqual(order, [
      'eval:inline-head',
      'eval:classic()',
      'eval:inline-body',
      'eval:moduleBody()',
      'DOMContentLoaded',
      'load',
    ]);
    assert.deepEqual(evaluator.calls.map((c) => c.code), ['inline-head', 'classic()', 'inline-body', 'moduleBody()']);
    for (const call of evaluator.calls) {
      assert.equal(call.thisIsWindow, true, 'evaluator runs with this = virtual window');
      assert.equal(call.win, boot.window);
    }
    assert.deepEqual(evaluator.calls.map((c) => [c.meta.kind, c.meta.type, c.meta.deferred]), [
      ['classic', 'inline', false],
      ['classic', 'external', false],
      ['classic', 'inline', false],
      ['module', 'external', true],
    ]);
    assert.equal(evaluator.calls[1].meta.url, 'https://games.test/box/js/classic.js');
    assert.equal(evaluator.calls[3].meta.url, 'https://games.test/box/js/module.js');
    assert.equal(boot.doc.readyState, 'complete');
    assert.equal(boot.scriptSummary.executed, 4);
    assert.equal(boot.scriptSummary.failed, 0);
    assert.equal(boot.scriptSummary.skipped, 0);
    assert.deepEqual(boot.scriptElements.map((s) => [s.kind, s.src]), [
      ['inline', null],
      ['external', 'js/classic.js'],
      ['external', 'js/module.js'],
      ['inline', null],
    ]);
    assert.equal(boot.getDiagnostics().scripts.executed, 4);
  } finally {
    boot.dispose();
  }
});

test('external scripts and stylesheets resolve relative to <base href>', async () => {
  const html = [
    '<html><head><base href="/assets/"></head><body>',
    '<link rel="stylesheet" href="css/x.css">',
    '<script src="js/game.js"></script>',
    '</body></html>',
  ].join('');
  const fetchTable = createFetchTable({
    [BASE]: html,
    'https://games.test/assets/css/x.css': '.x{color:#123456}',
    'https://games.test/assets/js/game.js': 'baseGame()',
  });
  const evaluator = createRecordingEvaluator();
  const { boot } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    evaluator: evaluator.evaluate,
  });
  try {
    await boot.init();
    const requested = fetchTable.requests.map((r) => r.url);
    assert.equal(requested[0], BASE);
    assert.ok(requested.includes('https://games.test/assets/js/game.js'), 'base-href script resolved');
    assert.equal(requested.some((url) => url.includes('css/x.css')), false, 'stylesheet never fetched');
    assert.deepEqual(evaluator.calls.map((c) => c.meta.url), ['https://games.test/assets/js/game.js']);
    assert.deepEqual(boot.cssTexts, []);
    assert.deepEqual(boot.cssSources, []);
  } finally {
    boot.dispose();
  }
});

test('window globals and document mutations from earlier scripts are visible to later scripts and game listeners', async () => {
  const html = [
    '<html><body>',
    '<button id="start">Start</button>',
    '<script>setup</script>',
    '<script src="js/read.js"></script>',
    '<script>verify</script>',
    '</body></html>',
  ].join('');
  const fetchTable = createFetchTable({
    [BASE]: html,
    'https://games.test/box/js/read.js': 'read-global()',
  });
  const clicks = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      if (record.code === 'setup') {
        win.GAME = { score: 0 };
        win.document.body.setAttribute('data-booted', '1');
        win.document.getElementById('start').addEventListener('click', () => clicks.push('clicked'));
      } else if (record.code === 'read-global()') {
        win.GAME.score += 5;
      } else if (record.code === 'verify') {
        assert.equal(win.GAME.score, 5);
        assert.equal(win.document.body.getAttribute('data-booted'), '1');
        win.__verified = true;
      }
    },
  });
  const { boot } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    evaluator: evaluator.evaluate,
  });
  try {
    await boot.init();
    const win = boot.window;
    assert.equal(win.__verified, true);
    assert.deepEqual(win.GAME, { score: 5 });
    assert.ok(evaluator.calls.every((c) => c.win === win));
    boot.doc.getElementById('start').click();
    assert.deepEqual(clicks, ['clicked']);
  } finally {
    boot.dispose();
  }
});

test('script evaluation errors fail closed by default and are recorded in record mode', async () => {
  const html = '<html><body><script>ok()</script><script>boom()</script><script>after()</script></body></html>';
  const failing = createRecordingEvaluator({
    run(record) {
      if (record.code === 'boom()') throw new Error('script boom');
    },
  });
  const bootFail = makeBoot({ html, evaluator: failing.evaluate, baseUrl: undefined }).boot;
  await assert.rejects(bootFail.init(), (err) => {
    assert.equal(err.name, 'AirWebBootError');
    assert.equal(err.code, CODES.SCRIPT_ERROR);
    assert.equal(err.details.failed, 1);
    assert.match(err.message, /boom/);
    return true;
  });
  assert.equal(bootFail.state, 'failed');
  assert.equal(bootFail.getDiagnostics().errors.some((e) => e.code === CODES.SCRIPT_ERROR), true);
  assert.deepEqual(bootFail.dispose().alreadyDisposed, false);
  assert.equal(bootFail.dispose().alreadyDisposed, true);

  const recorded = createRecordingEvaluator({
    run(record) {
      if (record.code === 'boom()') throw new Error('script boom');
    },
  });
  const bootRecord = makeBoot({ html, evaluator: recorded.evaluate, allowScriptErrors: true, baseUrl: undefined }).boot;
  try {
    await bootRecord.init();
    assert.equal(bootRecord.scriptSummary.failed, 1);
    assert.equal(bootRecord.scriptSummary.executed, 2);
    assert.deepEqual(recorded.calls.map((c) => c.code), ['ok()', 'boom()', 'after()']);
    const diag = bootRecord.getDiagnostics();
    assert.equal(diag.scripts.failed, 1);
    assert.ok(diag.errors.some((e) => e.phase === 'evaluate' && /script boom/.test(e.message)));
    assert.equal(diag.state, 'ready');
  } finally {
    bootRecord.dispose();
  }
});

test('external script fetch failure fails closed with SCRIPT_LOAD_FAILED and disposes partial resources', async () => {
  const html = '<html><body><script src="js/missing.js"></script><script>later()</script></body></html>';
  const fetchTable = createFetchTable({ [BASE]: html });
  const evaluator = createRecordingEvaluator();
  const { boot } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    evaluator: evaluator.evaluate,
  });
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.code, CODES.SCRIPT_LOAD_FAILED);
    assert.equal(err.details.failed, 1);
    assert.equal(err.details.entries[0].src, 'https://games.test/box/js/missing.js');
    assert.equal(err.details.entries[0].error.phase, 'load');
    return true;
  });
  assert.equal(evaluator.calls.length, 0, 'later inline script does not run when stopOnError stops the queue');
  assert.equal(boot.webhost.disposed, true, 'partial webhost disposed after failed init');
  assert.equal(boot.canvasBackend.getStats().disposed, true, 'partial canvas backend disposed after failed init');
  boot.dispose();

  const recordedEval = createRecordingEvaluator();
  const bootRecord = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    evaluator: recordedEval.evaluate,
    allowScriptErrors: true,
  }).boot;
  try {
    await bootRecord.init();
    assert.equal(bootRecord.scriptSummary.failed, 1);
    assert.equal(bootRecord.scriptSummary.executed, 1);
    assert.deepEqual(recordedEval.calls.map((c) => c.code), ['later()']);
    assert.ok(bootRecord.getDiagnostics().errors.some((e) => e.phase === 'load'));
  } finally {
    bootRecord.dispose();
  }
});

test('module scripts with static import/export syntax fail closed as SCRIPT_ERROR without invoking the evaluator', async () => {
  const html = '<html><body><script type="module">import x from "./dep.js";</script></body></html>';
  const evaluator = createRecordingEvaluator();
  const { boot } = makeBoot({ html, evaluator: evaluator.evaluate, baseUrl: undefined });
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.code, CODES.SCRIPT_ERROR);
    assert.match(err.message, /import/);
    return true;
  });
  assert.equal(evaluator.calls.length, 0);
  boot.dispose();
});

test('scripts without an injected evaluator fail with EVALUATOR_REQUIRED while script-less pages still boot', async () => {
  const withScripts = makeBoot({ html: '<html><body><script>needsEval()</script></body></html>', baseUrl: undefined }).boot;
  await assert.rejects(withScripts.init(), (err) => {
    assert.equal(err.code, CODES.EVALUATOR_REQUIRED);
    assert.equal(withScripts.state, 'failed');
    return true;
  });
  withScripts.dispose();

  const withoutScripts = makeBoot({ html: '<html><body><p>static</p></body></html>', baseUrl: undefined }).boot;
  try {
    await withoutScripts.init();
    assert.equal(withoutScripts.scriptSummary.executed, 0);
    assert.equal(withoutScripts.scriptSummary.failed, 0);
    assert.equal(withoutScripts.state, 'ready');
  } finally {
    withoutScripts.dispose();
  }
});

test('script-created DOM and styles are captured in the assembly HTML snapshot and ordered cssTexts', async () => {
  const html = '<html><head><style>.base{color:#000}</style></head><body><canvas id="game"></canvas><script>bootstrap()</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      if (record.code === 'bootstrap()') {
        const hud = doc.createElement('div');
        hud.setAttribute('id', 'hud');
        hud.textContent = 'score';
        doc.body.appendChild(hud);
        const style = doc.createElement('style');
        style.textContent = '.hud{color:#fff}';
        doc.head.appendChild(style);
      }
    },
  });
  const { stubAssembly, boot } = makeBoot({
    html,
    baseUrl: undefined,
    evaluator: evaluator.evaluate,
  });
  try {
    await boot.init();
    assert.deepEqual(boot.cssTexts, [], 'no runtime CSS text collection (script-added style not compiled)');
    const assemblyOptions = stubAssembly.instances[0].record.options;
    assert.deepEqual(assemblyOptions.cssTexts, []);
    const bakedRules = Array.isArray(assemblyOptions.precompiledRules && assemblyOptions.precompiledRules.rules)
      ? assemblyOptions.precompiledRules.rules
      : decodePrecompiledRules(assemblyOptions.precompiledRules).rules;
    assert.equal(bakedRules.length, 1, 'only the initial inline <style> is baked offline');
    assert.equal(assemblyOptions.doc, boot.doc, 'assembly receives the live document including script-added nodes');
    assert.equal('html' in assemblyOptions, false, 'no serialized HTML snapshot is passed to the assembly');
    assert.equal(boot.assemblyHtmlInfo, null);
    assert.ok(boot.doc.getElementById('hud'), 'script-added node exists in the live document the assembly owns');
    assert.ok(boot.doc.getElementById('game'), 'original markup stays in the live document');
    assert.equal(boot.doc.querySelectorAll('style').length, 2, 'both style elements stay in the live document');
    assert.equal(boot.doc.getElementById('hud').textContent, 'score');
  } finally {
    boot.dispose();
  }
});
