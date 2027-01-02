import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as ns from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError } from '../../src/air-assembly/errors.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createInlineCoreAdapter, setInlineCoreAdapterProvider, getInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { createValueCoreAdapter, getValueCoreAdapterProvider, setValueCoreAdapterProvider, resolveValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { createFakePlatform, createMockGL2, createBackdropCapableGL2 } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const ASSEMBLY_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

let coreCache = null;
function distCore() {
  if (coreCache === null) {
    const buf = fs.readFileSync(CORE_WASM_URL);
    coreCache = loadCoreWasm({
      wasmBytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice(),
      abi: 5,
    });
  }
  return coreCache;
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function loadInternalHelpers() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1216-asm-fc-'));
  const filePath = path.join(dir, 'assembly-under-test.mjs');
  const asmHref = ASSEMBLY_URL.href;
  let source = fs.readFileSync(ASSEMBLY_URL, 'utf8');
  source = source.replace(/(from\s+['"])(\.[^'"]*)(['"])/g, (_m, pre, rel, post) => pre + new URL(rel, asmHref).href + post);
  source += '\nexport { adaptBackdropFilterExtrasForPaint, adaptClipPathExtrasForPaint, parseBackdropFilterList };\n';
  fs.writeFileSync(filePath, source, 'utf8');
  return import(pathToFileURL(filePath).href).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('M1216 ADR-037 pass 1 keeps export surface/length unchanged and removes swallow catches from assembly.mjs', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.deepEqual(Object.keys(ns).sort(), [
    'AIR1_ASSEMBLY_VERSION',
    'createAir1RuntimeAssembly',
    'decodePrecompiledRules',
    'default',
    'normalizePrecompiledRulesOption',
  ]);
  assert.equal(ns.createAir1RuntimeAssembly.length, 0);
  assert.equal(ns.decodePrecompiledRules.length, 1);
  assert.equal(ns.normalizePrecompiledRulesOption.length, 1);
  assert.equal(ns.default, ns.createAir1RuntimeAssembly);

  const raw = fs.readFileSync(ASSEMBLY_URL, 'utf8');
  assert.equal(raw.includes('\r'), false, 'pure LF');
  assert.equal(/from\s*['"]node:/.test(raw), false, 'no node: imports');
  assert.equal(/\bcatch\s*\{/.test(raw), false, 'no bare parameterless catch blocks');
  assert.equal(raw.includes('SAFE_READ_FAILED'), false, 'no safe-read swallow sentinel');
  assert.equal(raw.includes('best-effort'), false, 'no best-effort swallow comments');
});

test('M1216 ADR-037 extras recovery propagates throwing host getters/methods and value-core faults without returning stale extras', async () => {
  const helpers = await loadInternalHelpers();
  const core = distCore();
  const inlineAdapter = createInlineCoreAdapter({ exports: core.exports, memory: core.memory });
  const prevInline = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(inlineAdapter);
  const prevValue = getValueCoreAdapterProvider();
  try {
    const extras = { objectFit: 'fill', clipPath: null, backdropFilter: [] };
    const hostBoom = new Error('hostile getPropertyValue failure');
    const hostileStyleNode = {
      tagName: 'DIV',
      style: {
        clipPath: null,
        getPropertyValue() { throw hostBoom; },
      },
    };
    assert.throws(
      () => helpers.adaptClipPathExtrasForPaint(extras, null, hostileStyleNode, undefined, [], [], {}),
      (err) => err === hostBoom,
      'clip recovery must propagate style.getPropertyValue throw instead of returning extras',
    );

    const lookupBoom = new Error('hostile _lookupSideEntry failure');
    const hostileResolver = {
      _lookupSideEntry() { throw lookupBoom; },
    };
    assert.throws(
      () => helpers.adaptBackdropFilterExtrasForPaint(extras, hostileResolver, { tagName: 'DIV' }, undefined, [], [], {}, VIEWPORT),
      (err) => err === lookupBoom,
      'backdrop recovery must propagate resolver._lookupSideEntry throw instead of returning extras',
    );

    const attrBoom = new Error('hostile getAttribute failure');
    const hostileAttrNode = {
      tagName: 'DIV',
      style: null,
      getAttribute() { throw attrBoom; },
    };
    assert.throws(
      () => helpers.adaptBackdropFilterExtrasForPaint(extras, { _lookupSideEntry: () => null, resolveNode: () => ({ effective: new Map() }) }, hostileAttrNode, undefined, [], [], {}, VIEWPORT),
      (err) => err === attrBoom || (err && err.cause === attrBoom),
      'backdrop recovery must not swallow node.getAttribute throw',
    );

    setValueCoreAdapterProvider(createValueCoreAdapter({ exports: core.exports, memory: core.memory }));
    const sideResolver = { _lookupSideEntry: () => ({ dirty: false, effective: new Map([['backdrop-filter', 'blur(nope)']]) }) };
    assert.equal(
      helpers.adaptBackdropFilterExtrasForPaint(extras, sideResolver, { tagName: 'DIV' }, undefined, [], [], {}, VIEWPORT),
      extras,
      'CSS spec invalid filter syntax (null from value-core) still leaves extras unchanged',
    );
  } finally {
    setValueCoreAdapterProvider(prevValue);
    setInlineCoreAdapterProvider(prevInline);
  }
});

test('M1216 ADR-037 real assembly fails closed on throwing host onResize and renderer.getStats without fallback legs', async () => {
  const core = distCore();
  const baked = bakeCssTextsToPrecompiledTable(['#box { width: 120px; height: 40px; background-color: #204060; }']);
  const makeOptions = (extra) => ({
    platform: createFakePlatform({ gl: createBackdropCapableGL2(createMockGL2({})), viewport: VIEWPORT }),
    doc: buildDocumentFromHtml('<div id="box"></div>'),
    precompiledRules: baked.bytes,
    unifiedCore: core,
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
    ...extra,
  });

  const prevInline = getInlineCoreAdapterProvider();
  const prevValue = getValueCoreAdapterProvider();
  const resizeBoom = new Error('host onResize subscribe refused');
  const basePlatform = createFakePlatform({ gl: createBackdropCapableGL2(createMockGL2({})), viewport: VIEWPORT });
  let contextRequests = 0;
  const hostilePlatform = Object.create(basePlatform);
  hostilePlatform.onResize = () => { throw resizeBoom; };
  hostilePlatform.getWebGL2Context = () => {
    contextRequests += 1;
    return basePlatform.getWebGL2Context();
  };

  assert.throws(
    () => ns.createAir1RuntimeAssembly(makeOptions({ platform: hostilePlatform })),
    (err) => {
      assert.ok(err instanceof AirAssemblyError, `expected AirAssemblyError, got ${err && err.name}: ${err && err.message}`);
      assert.equal(typeof err.code, 'string');
      assert.ok(err.code.length > 0);
      let cursor = err;
      let sawCause = false;
      while (cursor) {
        if (cursor === resizeBoom) sawCause = true;
        cursor = cursor.cause || (cursor.details && cursor.details.cause) || null;
      }
      assert.equal(sawCause, true, 'typed AirAssemblyError cause chain reaches original host error');
      return true;
    },
    'host onResize throw must fail construction closed with typed error instead of being swallowed',
  );
  assert.equal(contextRequests, 1, 'WebGL2 context requested once with no fallback retry');
  assert.equal(getInlineCoreAdapterProvider(), prevInline, 'inline provider restored after construction failure');
  assert.equal(getValueCoreAdapterProvider(), prevValue, 'value provider restored after construction failure');

  const handle = ns.createAir1RuntimeAssembly(makeOptions({}));
  try {
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, `baseline frame renders: ${frame.error}`);
    const statsBoom = new Error('renderer.getStats exploded');
    handle.renderer.getStats = () => { throw statsBoom; };
    assert.throws(
      () => handle.getStats(),
      (err) => err === statsBoom,
      'renderer.getStats throw propagates instead of falling back to renderer:null stats',
    );
  } finally {
    handle.dispose();
  }
});
