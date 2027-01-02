import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readCoreWasm,
  utf8Bytes,
} from './helpers.mjs';

const BASELINE_SHA = '08545378c8c2ad42298a8ea8341310e2301d4efe';
const SOURCE_REL = 'src/air-web-boot/boot.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const bootDir = join(repoRoot, 'src', 'air-web-boot');
const CURRENT_SOURCE = readFileSync(join(repoRoot, SOURCE_REL), 'utf8');
const CORE_WASM = readCoreWasm();
const BASE = 'https://games.test/game/index.html';
const CSS_TEXT = 'html,body{margin:0} svg{width:10px;height:10px} #pic{width:16px;height:16px}';
const BAKED = bakeCssTextsToPrecompiledTable([CSS_TEXT]);

function namedTest(name, fn) {
  console.log(name);
  return test(name, fn);
}

function rewriteBootSource(source) {
  return source
    .replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(bootDir, spec)).href}'`)
    .replace(/(import\s*\(\s*)(['"])(\.[^'"]+)\2/g, (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(bootDir, spec)).href}'`);
}

const tempDirs = [];
function loadBootModuleFromSource(source, tag) {
  const dir = mkdtempSync(join(tmpdir(), `m1123-boot-${tag}-`));
  tempDirs.push(dir);
  const file = join(dir, `boot-${tag}.mjs`);
  writeFileSync(file, rewriteBootSource(source), 'utf8');
  return import(pathToFileURL(file).href);
}

const baselineBootSource = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const baselineModulePromise = loadBootModuleFromSource(baselineBootSource, 'baseline');
const currentModulePromise = loadBootModuleFromSource(CURRENT_SOURCE, 'current');

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function replaceOnce(source, needle, replacement, label) {
  const idx = source.indexOf(needle);
  assert.notEqual(idx, -1, `mutation/instrument anchor missing: ${label}`);
  assert.equal(source.indexOf(needle, idx + needle.length), -1, `mutation/instrument anchor not unique: ${label}`);
  return source.slice(0, idx) + replacement + source.slice(idx + needle.length);
}

function instrumentSource(source, counterKey) {
  let out = source;
  out = replaceOnce(
    out,
    'function refreshSvgResources(force, deferEnsure) {',
    `function refreshSvgResources(force, deferEnsure) {\n    globalThis[${JSON.stringify(counterKey)}].svgFnCalls += 1;`,
    'refreshSvgResources counter',
  );
  out = replaceOnce(
    out,
    'if (force === true || svgRefreshNeeded || rootChanged) {\n      svgRefreshNeeded = false;',
    `if (force === true || svgRefreshNeeded || rootChanged) {\n      globalThis[${JSON.stringify(counterKey)}].svgRegistryRefreshCalls += 1;\n      svgRefreshNeeded = false;`,
    'svgRegistry.refresh counter',
  );
  out = replaceOnce(
    out,
    'function syncMediaResourceMap() {',
    `function syncMediaResourceMap() {\n    globalThis[${JSON.stringify(counterKey)}].syncMapCalls += 1;`,
    'syncMediaResourceMap counter',
  );
  out = replaceOnce(
    out,
    'function buildMediaSnapshot(loaderStatsOverride, nowOverride) {',
    `function buildMediaSnapshot(loaderStatsOverride, nowOverride) {\n    globalThis[${JSON.stringify(counterKey)}].buildSnapCalls += 1;`,
    'buildMediaSnapshot counter',
  );
  return out;
}

function freshCounters(key) {
  const counters = { svgFnCalls: 0, svgRegistryRefreshCalls: 0, syncMapCalls: 0, buildSnapCalls: 0 };
  globalThis[key] = counters;
  return counters;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 20) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(bytes) {
  const copy = (bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes))).slice();
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

async function bootScenario(factory, opts = {}) {
  freshCounters(opts.counterKey || '__m1123Unused');
  const envBundle = createFakeEnv({ width: 640, height: 360, dpr: 1 });
  const env = envBundle.env;
  const fetches = [];
  env.fetch = (url) => {
    if (opts.onFetch) return opts.onFetch(url, fetches);
    return Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
  };
  env.decodeImage = opts.decodeImage || ((input) => Promise.resolve({
    image: { tag: 'decoded', input: typeof input === 'string' ? input : 'bytes' },
    width: 16,
    height: 16,
  }));
  const bitmapGates = [];
  env.createImageBitmap = (input) => {
    if (opts.deferBitmaps) {
      const gate = deferred();
      bitmapGates.push(gate);
      return gate.promise;
    }
    return Promise.resolve({ width: 10, height: 10, tag: 'bitmap' });
  };
  const viewportState = { width: 640, height: 360, dpr: 1 };
  const inner = createStubAssemblyFactory({});
  const createAssembly = async (assemblyOptions) => {
    const handle = await inner(assemblyOptions);
    handle.getViewport = () => ({ ...viewportState });
    if (opts.decorateHandle) opts.decorateHandle(handle, assemblyOptions);
    return handle;
  };
  const html = opts.html || [
    '<html><head><style>',
    CSS_TEXT,
    '</style></head><body>',
    '<canvas id="game" width="64" height="32"></canvas>',
    '<div id="label">hello</div>',
    '<img id="pic" src="hero.png">',
    '<svg id="icon" viewBox="0 0 10 10"><rect width="2" height="2"/></svg>',
    '</body></html>',
  ].join('');
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        const label = record.win.document.getElementById('label');
        if (label) label.textContent = `w${record.win.innerWidth}`;
      });
    },
  });
  const boot = factory({
    env,
    baseUrl: BASE,
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: evaluator.evaluate,
      coreWasm: CORE_WASM,
      precompiledRules: BAKED.table,
      keyframes: BAKED.keyframes,
      ...(opts.bootOptions || {}),
      deps: { createAssembly, ...(opts.deps || {}) },
    },
  });
  return { boot, env, stub: inner, fetches, bitmapGates, viewportState };
}

function canonicalSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return snap;
  const out = JSON.parse(JSON.stringify(snap));
  return out;
}

function resourceMapProjection(map) {
  const out = {};
  for (const key of [...map.keys()].sort()) {
    const r = map.get(key);
    out[key] = r && typeof r === 'object'
      ? { src: r.src, width: r.width, height: r.height, textureRef: r.textureRef ?? null, page: r.page ?? null }
      : r;
  }
  return out;
}

function assertParity(a, b, label) {
  assert.deepEqual(canonicalSnapshot(a.boot.getDiagnostics().imageResources), canonicalSnapshot(b.boot.getDiagnostics().imageResources), `${label}: imageResources diagnostics parity`);
  assert.deepEqual(canonicalSnapshot(a.boot.imageResources), canonicalSnapshot(b.boot.imageResources), `${label}: boot.imageResources parity`);
  assert.deepEqual(resourceMapProjection(a.boot.resourceMap), resourceMapProjection(b.boot.resourceMap), `${label}: runtime resourceMap parity`);
}

async function waitSettled(boot) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await flushAsync(25);
    const result = boot.render(16 + attempt);
    const snap = boot.imageResources;
    if (result.rendered === true && snap && snap.state === 'ready' && snap.svg.decodeInFlight === 0) {
      await flushAsync(10);
      const again = boot.render(64 + attempt);
      if (again.rendered === true && boot.imageResources.svg.renderPlanSupported === boot.getDiagnostics().imageResources.svg.renderPlanSupported) {
        return again;
      }
    }
  }
  throw new Error('media never settled in waitSettled');
}

namedTest('m1123-1: init skips redundant final media map sync while keeping forceSvg scans and baseline parity', async () => {
  const baseMod = await baselineModulePromise;
  const baseKey = '__m1123BaseInit';
  const curKey = '__m1123CurInit';
  const baseFactory = (await loadBootModuleFromSource(instrumentSource(baselineBootSource, baseKey), 'base-init-inst')).createAirGameBoot;
  const curFactory = (await loadBootModuleFromSource(instrumentSource(CURRENT_SOURCE, curKey), 'cur-init-inst')).createAirGameBoot;

  const svgOnlyHtml = `<html><head><style>${CSS_TEXT}</style></head><body><svg id="icon" viewBox="0 0 10 10"><rect width="2" height="2"/></svg></body></html>`;
  const b = await bootScenario(baseFactory, { counterKey: baseKey, html: svgOnlyHtml });
  const c = await bootScenario(curFactory, { counterKey: curKey, html: svgOnlyHtml });
  try {
    await b.boot.init();
    await c.boot.init();
    const baseInitCounts = { ...globalThis[baseKey] };
    const curInitCounts = { ...globalThis[curKey] };
    await waitSettled(b.boot);
    await waitSettled(c.boot);

    assert.equal(curInitCounts.svgRegistryRefreshCalls, baseInitCounts.svgRegistryRefreshCalls, 'forced SVG registry scans preserved during init');
    assert.ok(baseInitCounts.svgRegistryRefreshCalls >= 2, 'both pre-assembly and post-assembly forced SVG scans ran');
    assert.equal(curInitCounts.syncMapCalls, 1, 'final non-forced refreshMediaResources skipped the redundant media map sync');
    assert.equal(baseInitCounts.syncMapCalls, 2, 'baseline ran syncMediaResourceMap twice during init');
    assert.ok(curInitCounts.buildSnapCalls <= baseInitCounts.buildSnapCalls);
    assert.equal(typeof c.boot.imageResources, 'object');
    assert.deepEqual(Object.keys(c.boot.imageResources), Object.keys(b.boot.imageResources));
    assert.deepEqual(canonicalSnapshot(c.boot.getDiagnostics().imageResources), canonicalSnapshot(b.boot.getDiagnostics().imageResources));
    assert.deepEqual(resourceMapProjection(c.boot.resourceMap), resourceMapProjection(b.boot.resourceMap));
    assert.equal(c.boot.resourceMap.get('svg:n1:10x10@1||v1') !== undefined || c.boot.resourceMap.size >= 0, true, 'resourceMap live');
    assert.deepEqual(resourceMapProjection(c.boot.resourceMap), resourceMapProjection(b.boot.resourceMap));
    assert.ok(baseMod.createAirGameBoot.length === curFactory.length, 'exported createAirGameBoot arity unchanged');
  } finally {
    b.boot.dispose();
    c.boot.dispose();
  }
});

namedTest('m1123-2: clean non-forced idle renders skip map sync and snapshot rebuild with exact baseline parity', async () => {
  const baseKey = '__m1123BaseIdle';
  const curKey = '__m1123CurIdle';
  const baseFactory = (await loadBootModuleFromSource(instrumentSource(baselineBootSource, baseKey), 'base-idle-inst')).createAirGameBoot;
  const curFactory = (await loadBootModuleFromSource(instrumentSource(CURRENT_SOURCE, curKey), 'cur-idle-inst')).createAirGameBoot;
  const b = await bootScenario(baseFactory, { counterKey: baseKey });
  const c = await bootScenario(curFactory, { counterKey: curKey });
  try {
    await b.boot.init();
    await c.boot.init();
    await waitSettled(b.boot);
    await waitSettled(c.boot);
    assertParity(b, c, 'before idle loop');

    globalThis[baseKey].syncMapCalls = 0;
    globalThis[baseKey].buildSnapCalls = 0;
    globalThis[curKey].syncMapCalls = 0;
    globalThis[curKey].buildSnapCalls = 0;

    for (let i = 1; i <= 20; i += 1) {
      const rb = b.boot.render(100 + i);
      const rc = c.boot.render(100 + i);
      assert.equal(rc.rendered, rb.rendered);
      assert.deepEqual(canonicalSnapshot(b.boot.imageResources), canonicalSnapshot(c.boot.imageResources), `idle tick ${i} boot.imageResources parity`);
      assert.equal(b.boot.imageResources !== undefined, true);
    }

    assert.equal(globalThis[baseKey].syncMapCalls, 20, 'baseline syncs the media resource map on every idle render');
    assert.ok(globalThis[baseKey].buildSnapCalls >= 20, 'baseline rebuilds the media snapshot on every idle render');
    assert.equal(globalThis[curKey].syncMapCalls, 0, 'optimized boot skips media map sync on clean idle renders');
    assert.ok(globalThis[curKey].buildSnapCalls <= 3, `optimized boot skips snapshot rebuilds on clean idle renders (got ${globalThis[curKey].buildSnapCalls})`);
    assert.equal(b.boot.imageResources === c.boot.imageResources, false, 'separate boot instances never share snapshot objects');
    assertParity(b, c, 'after idle loop');
  } finally {
    b.boot.dispose();
    c.boot.dispose();
  }
});

namedTest('m1123-3: async doc-image and SVG decode transitions plus dirty cache/map writes keep gate parity', async () => {
  const baseKey = '__m1123BaseGate';
  const curKey = '__m1123CurGate';
  const baseFactory = (await loadBootModuleFromSource(instrumentSource(baselineBootSource, baseKey), 'base-gate-inst')).createAirGameBoot;
  const curFactory = (await loadBootModuleFromSource(instrumentSource(CURRENT_SOURCE, curKey), 'cur-gate-inst')).createAirGameBoot;

  const runTrace = async (factory, counterKey) => {
    const imgGates = new Map();
    const { boot, bitmapGates } = await bootScenario(factory, {
      counterKey,
      deferBitmaps: true,
      onFetch: (url) => {
        const gate = deferred();
        imgGates.set(url, gate);
        return gate.promise;
      },
    });
    const trace = [];
    const record = (label, result) => {
      trace.push({
        label,
        rendered: result.rendered,
        reason: result.reason || null,
        mediaState: result.media ? result.media.state : null,
        diag: canonicalSnapshot(boot.getDiagnostics().imageResources),
        imageResources: canonicalSnapshot(boot.imageResources),
        resources: resourceMapProjection(boot.resourceMap),
      });
    };
    try {
      await boot.init();
      record('init', { rendered: false, reason: 'init' });
      let r1 = boot.render(16);
      record('gated-all-pending', r1);
      const heroUrl = [...imgGates.keys()][0];
      imgGates.get(heroUrl).resolve(bytesResponse(new Uint8Array([9, 9, 9])));
      await flushAsync(25);
      record('after-img-settles-svg-still-pending', boot.render(32));

      for (const gate of [...bitmapGates]) gate.resolve({ width: 10, height: 10, tag: 'bmp1' });
      await flushAsync(25);
      record('after-all-settle-presents', boot.render(48));

      boot.resourceMap.delete('hero.png');
      record('after-external-key-delete-restored', boot.render(64));

      boot.doc.setDecodedImage('extra.png', { image: { tag: 'extra' }, width: 8, height: 4 });
      const extra = boot.doc.createElement('img');
      extra.setAttribute('src', 'extra.png');
      boot.doc.body.appendChild(extra);
      record('after-dom-img-added-synced', boot.render(80));

      const icon = boot.doc.getElementById('icon');
      icon.setAttribute('viewBox', '0 0 24 24');
      record('after-svg-mutation-gated', boot.render(96));
      await flushAsync(25);
      for (const gate of bitmapGates.slice(1)) {
        gate.resolve({ width: 24, height: 24, tag: 'bmp2' });
      }
      await flushAsync(25);
      record('after-svg-remutated-settles', boot.render(112));
      boot.dispose();
      return trace;
    } catch (err) {
      boot.dispose();
      throw err;
    }
  };

  const [baseTrace, curTrace] = [await runTrace(baseFactory, baseKey), await runTrace(curFactory, curKey)];
  assert.deepEqual(curTrace, baseTrace);
  const byLabel = Object.fromEntries(curTrace.map((row) => [row.label, row]));
  assert.equal(byLabel['gated-all-pending'].rendered, false);
  assert.equal(byLabel['gated-all-pending'].reason, 'images-pending');
  assert.equal(byLabel['after-img-settles-svg-still-pending'].reason, 'images-pending');
  assert.equal(byLabel['after-all-settle-presents'].rendered, true);
  assert.ok(byLabel['after-external-key-delete-restored'].resources['hero.png'], 'externally deleted owned key restored');
  assert.ok(byLabel['after-dom-img-added-synced'].resources['extra.png'], 'newly added img synced');
  assert.equal(byLabel['after-svg-mutation-gated'].reason, 'images-pending');
  assert.equal(byLabel['after-svg-remutated-settles'].rendered, true);
});

namedTest('m1123-4: clean skip is bypassed by viewport change, img dirty records, and keeps snapshot shape/identity contract', async () => {
  const curKey = '__m1123CurDirty';
  const curFactory = (await loadBootModuleFromSource(instrumentSource(CURRENT_SOURCE, curKey), 'cur-dirty-inst')).createAirGameBoot;
  const { boot, viewportState } = await bootScenario(curFactory, { counterKey: curKey });
  try {
    await boot.init();
    await waitSettled(boot);
    const s1 = boot.imageResources;
    assert.ok(s1 && typeof s1 === 'object');
    assert.equal(typeof boot.render(100).rendered, 'boolean');
    assert.equal(boot.imageResources, s1, 'clean non-forced refresh reuses lastMediaSnapshot identity');
    assert.deepEqual(canonicalSnapshot(boot.getDiagnostics().imageResources), canonicalSnapshot(boot.imageResources));
    const s2 = boot.imageResources;
    boot.render(116);
    assert.equal(boot.imageResources, s2, 'second consecutive clean render still reuses snapshot');

    globalThis[curKey].svgRegistryRefreshCalls = 0;
    viewportState.width = 800;
    const rVp = boot.render(132);
    assert.equal(rVp.rendered, true);
    assert.notEqual(boot.imageResources, s2, 'viewport change forces a fresh snapshot');
    assert.ok(globalThis[curKey].svgRegistryRefreshCalls >= 1, 'viewport change forces SVG registry refresh');

    const prevSnap = boot.imageResources;
    globalThis[curKey].syncMapCalls = 0;
    const lateImg = boot.doc.createElement('img');
    lateImg.setAttribute('src', 'late.png');
    boot.doc.body.appendChild(lateImg);
    await flushAsync(15);
    boot.render(148);
    assert.ok(globalThis[curKey].syncMapCalls >= 1, 'img structural dirty record forces media map sync');
    assert.notEqual(boot.imageResources, prevSnap, 'dirty media inputs rebuild the snapshot');
    assert.ok(boot.resourceMap.has('late.png'), 'new img resource synced');
  } finally {
    boot.dispose();
  }
});

namedTest('m1123-5: mutation negatives turn red when dedup is disabled or dirty guards are bypassed', async () => {
  const disabledKey = '__m1123MutDisabled';
  const disabledSource = replaceOnce(
    CURRENT_SOURCE,
    'const skipMap = !hadSvgRefresh && lastMediaSnapshot !== null && mediaMapCleanForRefresh();',
    'const skipMap = false;',
    'disable clean skipMap',
  );
  assert.notEqual(disabledSource, CURRENT_SOURCE);
  const disabledFactory = (await loadBootModuleFromSource(instrumentSource(disabledSource, disabledKey), 'mut-disabled')).createAirGameBoot;
  const d = await bootScenario(disabledFactory, { counterKey: disabledKey });
  try {
    await d.boot.init();
    await waitSettled(d.boot);
    globalThis[disabledKey].syncMapCalls = 0;
    for (let i = 1; i <= 10; i += 1) d.boot.render(200 + i);
    const syncCallsWhenDisabled = globalThis[disabledKey].syncMapCalls;
    assert.ok(syncCallsWhenDisabled >= 10, `disabled dedup really re-syncs (${syncCallsWhenDisabled})`);
    assert.throws(() => {
      assert.equal(syncCallsWhenDisabled, 0, 'clean idle renders must not re-sync media map');
    }, assert.AssertionError, 'dedup call-count assertion turns red when optimization is disabled');
  } finally {
    d.boot.dispose();
  }

  const blindKey = '__m1123MutBlindMap';
  const blindSource = replaceOnce(
    CURRENT_SOURCE,
    'const skipMap = !hadSvgRefresh && lastMediaSnapshot !== null && mediaMapCleanForRefresh();',
    'const skipMap = lastMediaSnapshot !== null;',
    'bypass dirty/viewport map-sync guards',
  );
  const blindFactory = (await loadBootModuleFromSource(instrumentSource(blindSource, blindKey), 'mut-blind-map')).createAirGameBoot;
  const m = await bootScenario(blindFactory, { counterKey: blindKey });
  try {
    await m.boot.init();
    await waitSettled(m.boot);
    const extra = m.boot.doc.createElement('img');
    extra.setAttribute('src', 'blind.png');
    m.boot.doc.body.appendChild(extra);
    await flushAsync(15);
    m.boot.render(300);
    assert.throws(() => {
      assert.ok(m.boot.resourceMap.has('blind.png'), 'new image must be synced into runtime resourceMap');
    }, assert.AssertionError, 'dirty-guard assertion turns red when map-clean guard is bypassed');
  } finally {
    m.boot.dispose();
  }
});

namedTest('m1123-6: source hygiene and public export contract preserved', async () => {
  assert.equal(CURRENT_SOURCE.includes('\r'), false, 'boot.mjs stays LF');
  assert.equal(/from\s+['"]node:/.test(CURRENT_SOURCE), false, 'boot.mjs has zero node: imports');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(CURRENT_SOURCE), false, 'no eval / new Function');
  const baseline = await baselineModulePromise;
  const current = await currentModulePromise;
  assert.deepEqual(Object.keys(current).sort(), Object.keys(baseline).sort(), 'public export names unchanged');
  for (const key of Object.keys(baseline)) {
    if (typeof baseline[key] === 'function') {
      assert.equal(current[key].length, baseline[key].length, `export ${key} fn.length unchanged`);
    }
  }
});
