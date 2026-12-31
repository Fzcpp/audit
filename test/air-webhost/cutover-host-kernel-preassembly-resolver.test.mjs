// HOSTKR (M602): terminal host pre-assembly fallback cutover assertions.
//
//   1. Source hygiene for `src/air-webhost/host.mjs`: 0 `StyleResolver`
//      substrings, no JS engine module import (`'../air-style/resolver.mjs'`
//      exact path; the terminal kernel module `kernel-resolver.mjs` is the
//      expected clean static import), 0 `node:` imports, LF only.
//   2. Spy probe on the committed dist-v5 unified core
//      (`crates/audit-core/dist-v5/audit_core.wasm`): host-owned pre-assembly
//      `getComputedStyle` drives the Rust kernel resolve export
//      (`air_style_resolve`) and produces the expected computed CSS values
//      through the host-owned kernel resolver.
//   3. End-to-end boot smoke through the real `createAirGameBoot` with a
//      `<style>` rule baked into APR1 bytes: init-time script `getComputedStyle`
//      resolves the kernel result before the assembly handle exists, post-boot
//      `getComputedStyle` adopts the assembly kernel resolver view, the
//      assembly still mounts on the shared document and renders, and the
//      boot-level inline/value/query/hit/canvas consumers see the same core.
// Pure Node, LF only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
} from '../air-web-boot/helpers.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { decodePrecompiledRules } from '../../src/air-assembly/assembly.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

const HOST_SOURCE_PATH = fileURLToPath(new URL('../../src/air-webhost/host.mjs', import.meta.url));
const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
    const declarations = Array.isArray(rule.declarations)
      ? rule.declarations.map((decl) => ({
        prop: decl.prop,
        value: String(decl.value),
        important: decl.important === true,
      }))
      : Object.entries(rule.declarations).map(([prop, value]) => ({
        prop,
        value: String(value),
        important: false,
      }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: rule.order === undefined ? index : rule.order,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

function makeSpiedCore() {
  const bytes = new Uint8Array(readFileSync(CORE_WASM_PATH));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const raw = instance.exports;
  const memory = raw.memory;
  const capabilities = raw.air_core_capabilities() >>> 0;
  const calls = { resolve: 0, sessionNew: 0, sessionFree: 0, registerRules: 0 };
  const spied = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (key === 'air_style_resolve') {
      spied[key] = (...args) => { calls.resolve += 1; return value(...args); };
    } else if (key === 'air_style_session_new') {
      spied[key] = (...args) => { calls.sessionNew += 1; return value(...args); };
    } else if (key === 'air_style_session_free') {
      spied[key] = (...args) => { calls.sessionFree += 1; return value(...args); };
    } else if (key === 'air_style_register_rules') {
      spied[key] = (...args) => { calls.registerRules += 1; return value(...args); };
    } else {
      spied[key] = value;
    }
  }
  return { exports: spied, memory, capabilities, calls, binding: { exports: spied, memory } };
}

test('HOSTKR source hygiene: host.mjs has 0 StyleResolver, no JS engine import, 0 node: imports, LF only', () => {
  const source = readFileSync(HOST_SOURCE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'host.mjs must be LF only');
  assert.equal(source.includes('StyleResolver'), false, 'host.mjs must not mention the retired JS StyleResolver engine');
  assert.equal(source.includes('../air-style/resolver.mjs'), false, 'host.mjs must not import the JS engine resolver module');
  assert.equal(source.includes('./resolver.mjs'), false, 'host.mjs must not import a local resolver.mjs');
  assert.equal(source.includes('new StyleResolver'), false);
  // Clean static import of the terminal Rust style-kernel resolver facade.
  assert.match(source, /from '\.\.\/air-style\/kernel-resolver\.mjs';/);
  assert.match(source, /createStyleKernelResolver/);
  // No node: imports (static or dynamic).
  assert.equal(/from\s+['"]node:/.test(source), false, 'host.mjs must have 0 node: imports');
  assert.equal(/import\s*\(\s*['"]node:/.test(source), false, 'host.mjs must have 0 dynamic node: imports');
  assert.equal(source.includes("'node:"), false, 'host.mjs must not reference node: specifiers');
  assert.equal(source.includes('"node:'), false, 'host.mjs must not reference node: specifiers');
});

test('HOSTKR host-owned pre-assembly resolver drives air_style_resolve on real dist-v5 and produces kernel values', () => {
  const core = makeSpiedCore();
  const rules = apr1FromRules([
    {
      selector: '#x',
      declarations: {
        display: 'flex',
        width: '50px',
        height: '30px',
        color: 'rgb(10, 20, 30)',
        'background-color': 'rgb(1, 2, 3)',
      },
    },
    {
      selector: '#x::before',
      declarations: { content: '"pre"', display: 'block', color: 'rgb(200, 30, 40)' },
    },
    { selector: '.hud', declarations: { display: 'grid', color: 'rgb(200, 100, 50)' } },
  ]);
  const doc = buildDocumentFromHtml(
    '<html><head><style>#x { color: rgb(9, 9, 9); }</style></head>'
    + '<body><div id="x"></div><div class="hud"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    precompiledRules: rules,
    styleKernelBinding: core.binding,
    getComputedStyleResolver: () => null,
  });
  try {
    assert.equal(core.calls.resolve, 0, 'no kernel resolve before the first getComputedStyle');
    const x = doc.getElementById('x');
    const s = host.window.getComputedStyle(x);
    assert.ok(core.calls.resolve > 0, 'host-owned getComputedStyle drives air_style_resolve');
    assert.equal(core.calls.sessionNew, 1, 'one persistent kernel session opened for the host');
    assert.equal(core.calls.registerRules, 1, 'APR1 bytes registered once in the kernel session');
    assert.equal(s.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(s.display, 'flex');
    assert.equal(s.width, '50px');
    assert.equal(s.height, '30px');
    assert.equal(s.getPropertyValue('background-color'), 'rgb(1, 2, 3)');

    const resolveBefore = core.calls.resolve;
    const before = host.window.getComputedStyle(x, '::before');
    assert.ok(core.calls.resolve > resolveBefore, 'pseudo query also resolves through air_style_resolve');
    assert.equal(before.getPropertyValue('content'), '"pre"');
    assert.equal(before.color, 'rgb(200, 30, 40)');

    const hud = doc.querySelector('.hud');
    const hs = host.window.getComputedStyle(hud);
    assert.equal(hs.display, 'grid');
    assert.equal(hs.color, 'rgb(200, 100, 50)');
    assert.equal(core.calls.sessionNew, 1, 'session reused across all host-owned queries');
    assert.deepEqual(
      Object.keys(core.exports).filter((key) => key.includes('style') && key.includes('resolve')).sort(),
      [
        'air_style_resolve',
        'air_style_value_resolve_clip_path',
        'air_style_value_resolve_length',
        'air_style_value_resolve_vars',
      ],
      'the kernel style-resolve exports on dist-v5 are air_style_resolve plus the three M142 value-kernel resolve exports',
    );
    assert.equal(typeof core.exports.air_style_resolve, 'function', 'the kernel resolve export on dist-v5 is air_style_resolve');
  } finally {
    host.dispose();
  }
  assert.equal(core.calls.sessionFree, 1, 'host dispose frees the persistent kernel session once');
});

test('HOSTKR boot smoke: APR1 bytes + loaded unified core resolve init-time getComputedStyle via the Rust kernel and still mount the assembly', async () => {
  const core = makeSpiedCore();
  const CSS = '#box { display: flex; color: rgb(10, 20, 30); width: 50px; }';
  const baked = bakeCssTextsToPrecompiledTable([CSS]);
  const HTML = '<html><head><style>#box { color: rgb(9, 9, 9); }</style></head>'
    + '<body><div id="box"></div><script>probe</script></body></html>';

  function fontAssetBytes() {
    return encodeFontAsset({
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 40,
      xHeightUnits: 500,
      faceIndex: 0,
      fontHash: 0x0badf00d,
      codePoints: [0x20, 0x41],
      advancesUnits: [250, 620],
      kernPairsUnits: [],
      coverageIntervals: [{ start: 0x20, end: 0x7e }],
    });
  }

  const seen = {};
  let boot = null;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const el = win.document.getElementById('box');
      const cs = win.getComputedStyle(el);
      seen.pre = {
        color: cs.getPropertyValue('color'),
        display: cs.display,
        width: cs.width,
      };
      seen.resolveAtScript = core.calls.resolve;
      seen.sessionNewAtScript = core.calls.sessionNew;
      seen.runtimeHandleAtScript = Boolean(boot.runtimeHandle);
    },
  });
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  boot = createAirGameBoot({
    env: envBundle.env,
    options: {
      html: HTML,
      precompiledRules: baked.bytes,
      keyframes: [],
      fontAsset: fontAssetBytes(),
      fontAssetFamily: 'TestSans',
      evaluator: evaluator.evaluate,
      unifiedCore: core.binding,
    },
  });
  try {
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.equal(boot.core.exports, core.exports, 'boot uses the injected dist-v5 core exports');
    assert.ok(boot.unifiedCore === boot.core);

    // Init-time script getComputedStyle ran before the assembly handle existed
    // and drove the host-owned Rust kernel session through air_style_resolve.
    assert.equal(seen.runtimeHandleAtScript, false, 'script phase ran before the assembly handle existed');
    assert.equal(seen.pre.display, 'flex');
    assert.equal(seen.pre.color, 'rgb(10, 20, 30)');
    assert.equal(seen.pre.width, '50px');
    assert.ok(seen.resolveAtScript > 0, 'init-time getComputedStyle drove air_style_resolve');
    assert.equal(seen.sessionNewAtScript, 1, 'host-owned kernel session created pre-assembly');
    assert.equal(core.calls.registerRules, 2 + 0, 'host session and assembly session both register the APR1 bytes');

    // Post-boot the assembly kernel resolver view is adopted and the shared
    // document still resolves the kernel values.
    const el = boot.doc.getElementById('box');
    const resolveBeforePost = core.calls.resolve;
    const post = boot.window.getComputedStyle(el);
    assert.equal(post.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(post.display, 'flex');
    assert.equal(post.width, '50px');
    assert.ok(core.calls.resolve > resolveBeforePost, 'post-boot getComputedStyle resolves through the kernel');
    assert.ok(boot.runtimeHandle, 'assembly mounted');
    assert.equal(boot.runtimeHandle.doc, boot.doc, 'single shared document');
    assert.equal(boot.runtimeHandle.styleResolver.name, 'style-kernel-resolver');
    assert.equal(boot.runtimeHandle.styleResolver.styleKernelMode, 'kernel');
    assert.deepEqual(Array.from(boot.errors), []);
  } finally {
    boot.dispose();
  }
  const sessionFreeAfterDispose = core.calls.sessionFree;
  assert.ok(sessionFreeAfterDispose >= 2, `host-owned and assembly kernel sessions freed (${sessionFreeAfterDispose})`);
});

test('HOSTKR boot smoke: decoded { rules } table without APR1 bytes validates for the assembly but host-owned pre-assembly resolution fails closed', async () => {
  const CSS = '#box { display: flex; color: rgb(10, 20, 30); }';
  const baked = bakeCssTextsToPrecompiledTable([CSS]);
  const decoded = decodePrecompiledRules(baked.bytes);
  const HTML = '<html><body><div id="box">x</div><script>probe</script></body></html>';
  const seen = {};
  let boot = null;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const el = win.document.getElementById('box');
      try {
        const cs = win.getComputedStyle(el);
        seen.pre = { ok: true, color: cs.color };
      } catch (err) {
        seen.pre = {
          ok: false,
          name: err && err.name,
          code: err && err.code,
          message: err && err.message,
        };
      }
      seen.runtimeHandleAtScript = Boolean(boot.runtimeHandle);
    },
  });
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  boot = createAirGameBoot({
    env: envBundle.env,
    options: {
      html: HTML,
      precompiledRules: decoded,
      keyframes: [],
      fontAsset: encodeFontAsset({
        unitsPerEm: 1000, fontSizePx: 1000, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40,
        xHeightUnits: 500, faceIndex: 0, fontHash: 0x0badf00d,
        codePoints: [0x20, 0x41], advancesUnits: [250, 620], kernPairsUnits: [],
        coverageIntervals: [{ start: 0x20, end: 0x7e }],
      }),
      fontAssetFamily: 'TestSans',
      evaluator: evaluator.evaluate,
      unifiedCore: makeSpiedCore().binding,
    },
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(err.code, 'AIR_WEB_BOOT_ASSEMBLY_FAILED');
      return true;
    });
    assert.equal(seen.runtimeHandleAtScript, false, 'script phase ran before the assembly handle existed');
    assert.equal(seen.pre.ok, false, 'host-owned pre-assembly resolution fails closed on decoded { rules } without APR1 bytes');
    assert.equal(seen.pre.name, 'StyleKernelResolverError');
    assert.match(seen.pre.message, /decoded \{ rules \} tables without APR1 v1 bytes/);
    assert.equal(boot.runtimeHandle, null, 'assembly never mounts without APR1 bytes');
  } finally {
    boot.dispose();
  }
});
