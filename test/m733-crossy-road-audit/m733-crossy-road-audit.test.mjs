// M733: crossy-road main-menu static rendering coverage (no Chrome).
//
// Static read-only audit: games/crossy-road game.html + styles.css +
// src/main.ts (Three.js WebGL2) mapped against audit AIR modules, plus the
// one concrete in-scope fix this audit surfaced:
//
//   A game-side `preserveDrawingBuffer: false` must not downgrade the M609
//   boot default. Three.js r160 always sends an explicit boolean for this
//   key (false when the game does not opt in), and crossy-road constructs
//   `new THREE.WebGLRenderer({ canvas, antialias: true, ... })` without the
//   key, so the boot's host-recreate merge honored false and silently
//   recreated the M609 zero-byte async-readback shape. The fix ignores a
//   game-side false in filterRequestedContextAttributes; an explicit
//   options.contextAttributes still wins (pinned here).
//
// The remaining tests pin the audit's structural claims so the ranking in
// audit/out/m733-crossy-road-audit/report.md cannot silently drift:
//   - the menu is a DOM overlay (#menu, body state class) over a shared
//     WebGL2 canvas, shown in loading/menu and hidden via [hidden];
//   - the main-menu path uses no backdrop-filter (shop/tutorial/records/
//     pause/over only), no static <img>, and no @import/url() CSS fetches;
//   - gradient / pseudo / shadow / filter parsing exists in air-style and
//     paint exists in air-render/air-runtime for the menu's idioms;
//   - gated ticks hold game rAF (M669), which crossy-road's clearing
//     Three.js menu pass depends on.
//
// Paths resolve relative to this file so the test runs in any checkout
// layout (worktree audit/ or standalone Fzcpp/audit). Game sources are
// read from the sibling games/crossy-road tree when present; when absent
// (standalone audit clone) the game-shape assertions are skipped and only
// the audit-module invariants run.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from '../air-web-boot/helpers.mjs';

const BAKED_RULES = bakeCssTextsToPrecompiledTable([]);

const here = dirname(fileURLToPath(import.meta.url)); // .../audit/test/m733-crossy-road-audit
const auditRoot = join(here, '..', '..');
const worktreeRoot = join(auditRoot, '..');
const gameRoot = join(worktreeRoot, 'games', 'crossy-road');
const hasGame = existsSync(join(gameRoot, 'game.html'));

function read(p) {
  return readFileSync(p, 'utf8').replace(/\r\n?/g, '\n');
}

function gameFile(name) {
  return read(join(gameRoot, name));
}

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';

// Three.js r160 WebGLRenderer context attributes (three.module.js
// getContext): always explicit booleans, preserveDrawingBuffer false when
// the game does not pass it. crossy-road/src/main.ts:116 passes only
// { canvas, antialias: true, powerPreference: 'high-performance' }.
const THREE_ATTRS = Object.freeze({
  alpha: true,
  depth: true,
  stencil: true,
  antialias: true,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  powerPreference: 'high-performance',
  failIfMajorPerformanceCaveat: false,
});

function ownedHostBoot(envBundle, gameAttrs, extraOptions = {}) {
  const captured = [];
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      evaluator: createRecordingEvaluator({
        run(record) {
          record.win.__gl = record.win.document.getElementById('gl').getContext('webgl2', gameAttrs);
        },
      }).evaluate,
      mode: 'webgl2-3d',
      precompiledRules: BAKED_RULES.bytes,
      keyframes: BAKED_RULES.keyframes,
      ...extraOptions,
      deps: {
        createAssembly: createStubAssemblyFactory({}),
        createBrowserHost: (hostEnv, hostOptions) => {
          captured.push({ env: hostEnv, options: hostOptions });
          return createFakeHost({ gl: envBundle.gl }).host;
        },
      },
    },
  });
  return { boot, captured };
}

function finalAttrs(captured) {
  assert.ok(captured.length >= 1, 'boot created its owned host through the factory seam');
  const last = captured[captured.length - 1];
  return last.options && last.options.contextAttributes;
}

test('game-side preserveDrawingBuffer:false (Three.js default) keeps the M609 boot default', async () => {
  const envBundle = createFakeEnv();
  const { boot, captured } = ownedHostBoot(envBundle, THREE_ATTRS);
  try {
    await boot.init();
    const attrs = finalAttrs(captured);
    assert.ok(attrs && typeof attrs === 'object', 'owned host received context attributes');
    assert.equal(attrs.preserveDrawingBuffer, true, 'game false must not downgrade the preserved-buffer default (M733)');
    assert.equal(attrs.depth, true, 'other Three.js attrs still merge through');
    assert.equal(attrs.antialias, true);
    assert.equal(attrs.powerPreference, 'high-performance');
  } finally {
    boot.dispose();
  }
});

test('explicit options.contextAttributes preserveDrawingBuffer:false still wins (escape hatch)', async () => {
  const envBundle = createFakeEnv();
  const { boot, captured } = ownedHostBoot(envBundle, THREE_ATTRS, {
    contextAttributes: { preserveDrawingBuffer: false },
  });
  try {
    await boot.init();
    const attrs = finalAttrs(captured);
    assert.equal(attrs.preserveDrawingBuffer, false, 'explicit caller opt-out is honored');
  } finally {
    boot.dispose();
  }
});

test('game-side preserveDrawingBuffer:true passes through unchanged', async () => {
  const envBundle = createFakeEnv();
  const { boot, captured } = ownedHostBoot(envBundle, { ...THREE_ATTRS, preserveDrawingBuffer: true });
  try {
    await boot.init();
    const attrs = finalAttrs(captured);
    assert.equal(attrs.preserveDrawingBuffer, true);
  } finally {
    boot.dispose();
  }
});

test('audit module invariants the menu path depends on (M609/M669)', () => {
  const boot = read(join(auditRoot, 'src/air-web-boot/boot.mjs'));
  assert.match(boot, /preserveDrawingBuffer:\s*true/, 'boot default preserves drawing buffer (M609)');
  assert.match(boot, /mediaGatedFrames/, 'boot counts media-gated frames');
  assert.match(boot, /images-pending/, 'boot gates ticks on pending media (M669 hold semantics)');
  assert.match(boot, /webgl2-3d/, 'boot resolves shared-context webgl2-3d mode');
});

test('air-style parses the menu gradient/shadow/filter idioms', () => {
  const wasmExports = new WebAssembly.Instance(
    new WebAssembly.Module(
      new Uint8Array(readFileSync(join(auditRoot, 'crates/audit-core/dist-v5/audit_core.wasm'))),
    ),
    {},
  ).exports;
  const values = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });

  const gradient = values.parseGradient('linear-gradient(180deg, rgba(0,0,0,0.4), rgba(0,0,0,0.7))');
  assert.ok(gradient, 'linear-gradient parsed by the Rust value kernel');
  assert.equal(gradient.type, 'linear');
  assert.equal(gradient.angle, 180);
  assert.equal(gradient.stops.length, 2);
  assert.equal(gradient.stops[0].color.a, Math.fround(0.4));
  assert.equal(gradient.stops[1].color.a, Math.fround(0.7));

  const repeating = values.parseGradient(
    'repeating-linear-gradient(90deg, rgba(4,8,14,0.88) 0%, rgba(4,8,14,0.12) 100%)',
  );
  assert.equal(repeating.type, 'linear');
  assert.equal(repeating.repeating, true);
  assert.equal(repeating.stops[0].position, 0);
  assert.equal(repeating.stops[1].position, 1);

  const layers = values.parseBackgroundImageLayers(
    'linear-gradient(180deg, rgba(0,0,0,0.4), rgba(0,0,0,0.7)), repeating-linear-gradient(90deg, red 0%, blue 25%)',
  );
  assert.equal(layers.length, 2);
  assert.equal(layers[0].type, 'gradient');
  assert.equal(layers[0].gradient.angle, 180);
  assert.equal(layers[1].type, 'gradient');
  assert.equal(layers[1].gradient.repeating, true);

  const filters = values.parseFilterList('blur(8px) drop-shadow(0 2px 4px rgba(0,0,0,0.5))');
  assert.deepEqual(filters.map((step) => step.type), ['blur', 'drop-shadow']);
  assert.equal(filters[0].value, 8);
  assert.equal(filters[1].offsetY, 2);
  assert.equal(filters[1].blur, 4);

  const harness = createKernelTestHarness([
    {
      selector: '.card',
      declarations: {
        boxShadow: '0 2px 4px rgba(0,0,0,0.3)',
        textShadow: '0 1px 1px #000',
        backdropFilter: 'blur(4px)',
      },
    },
    {
      selector: '.card::before',
      declarations: { content: '""', boxShadow: '0 0 6px rgba(255,0,0,0.5)' },
    },
    {
      selector: '.card::after',
      declarations: { content: '"x"', textShadow: '0 3px 2px rgba(0,0,255,0.25)' },
    },
  ]);
  try {
    const card = el('div', { className: 'card' });
    const viewport = { width: 1000, height: 800 };
    harness.resolveTree(doc([card]), { viewport });

    const box = harness.getComputedBox(card);
    assert.equal(box.boxShadow.length, 1);
    assert.equal(box.boxShadow[0].offsetY, 2);
    assert.equal(box.boxShadow[0].blur, 4);
    assert.equal(box.textShadow.length, 1);
    assert.equal(box.textShadow[0].offsetY, 1);
    assert.equal(box.textShadow[0].blur, 1);
    assert.deepEqual(box.backdropFilter, [{ type: 'blur', value: 4 }]);

    const beforeRow = harness.resolvePseudo(card, '::before', { viewport });
    assert.ok(beforeRow instanceof Uint32Array, '::before resolves to a v2 row');
    assert.equal(beforeRow.length, 128, '::before row is the 128-word v2 shape');
    assert.deepEqual(harness.getPseudoContent(card, '::before'), {
      kind: 'string',
      raw: '""',
      text: '',
      unsupported: [],
    });
    const beforeBox = harness.getComputedBox(card, '::before');
    assert.equal(beforeBox.boxShadow.length, 1);
    assert.equal(beforeBox.boxShadow[0].blur, 6);
    assert.equal(beforeBox.boxShadow[0].color.r, 1);

    const afterRow = harness.resolvePseudo(card, '::after', { viewport });
    assert.ok(afterRow instanceof Uint32Array, '::after resolves to a v2 row');
    assert.equal(afterRow.length, 128, '::after row is the 128-word v2 shape');
    const afterBox = harness.getComputedBox(card, '::after');
    assert.equal(afterBox.textShadow.length, 1);
    assert.equal(afterBox.textShadow[0].offsetY, 3);
    assert.equal(afterBox.textShadow[0].color.b, 1);
  } finally {
    harness.dispose();
  }
});

test('air-runtime/air-render paint backdrop-blur items and gradients', () => {
  const plan = read(join(auditRoot, 'src/air-runtime/render-plan-core.mjs'));
  assert.match(plan, /BACKDROP_BLUR/, 'BACKDROP_BLUR items emitted for backdrop-filter blur');
  assert.match(plan, /gradientFallback/, 'repeating-gradient fallbacks recorded');
  assert.match(plan, /angled-repeating/, 'angled repeating fallback reason present');
  const batch = read(join(auditRoot, 'src/air-render/batch.mjs'));
  assert.match(batch, /GRADIENT_REPEAT|gradient.*repeating/, 'repeating gradient instancing present');
});

test('crossy-road main menu shape: DOM overlay over shared WebGL2 canvas', { skip: !hasGame && 'games/crossy-road not present in this checkout' }, () => {
  const html = gameFile('game.html');
  assert.match(html, /<canvas id="stage"/, 'game canvas is #stage');
  assert.match(html, /<section class="screen menu-screen" id="menu">/, 'menu overlay is #menu.screen.menu-screen');
  assert.match(html, /id="play-btn"[^>]*disabled/, 'play button starts disabled (loading)');
  assert.match(html, /正在载入角色/, 'loading label present');
  assert.match(html, /天天过马路/, 'logo text present');
  assert.equal(/<img[\s>]/.test(html), false, 'no static <img> in game.html (thumbnails are runtime data: URLs)');
});

test('crossy-road state machine shows the menu in loading/menu only', { skip: !hasGame && 'games/crossy-road not present in this checkout' }, () => {
  const main = gameFile('src/main.ts');
  assert.match(main, /new THREE\.WebGLRenderer\(\{\s*canvas/, 'single Three.js WebGLRenderer on #stage');
  assert.equal(/preserveDrawingBuffer/.test(main), false, 'game never opts into preserveDrawingBuffer (boot default must carry it)');
  assert.match(main, /menuEl\.hidden = !\(next === 'menu' \|\| next === 'loading'\)/, 'menu visible only in menu/loading');
  assert.match(main, /document\.body\.className = `state-\$\{next\}`/, 'body state class drives HUD visibility');
  assert.match(main, /renderer\.render\(scene, camera\)/, 'menu pass renders the 3D stage each frame');
  assert.match(main, /buildCharacterThumbnails\(renderer,\s*templates\)/, 'thumbnails rendered offscreen after GLB load');
  assert.match(main, /requestAnimationFrame\(frame\)/, 'self-re-registering rAF loop');
});

test('crossy-road CSS: menu has no backdrop-filter; modal screens do', { skip: !hasGame && 'games/crossy-road not present in this checkout' }, () => {
  const css = gameFile('styles.css');
  const menuBlock = /\.menu-screen\s*\{[^}]*\}/.exec(css);
  assert.ok(menuBlock, '.menu-screen rule found');
  assert.equal(/backdrop-filter/.test(menuBlock[0]), false, 'main menu does not use backdrop-filter');
  assert.match(menuBlock[0], /linear-gradient\(90deg/, 'menu screen wash is a plain linear gradient');
  for (const sel of ['.shop-screen', '.tutorial-screen', '.pause-screen']) {
    const idx = css.indexOf(sel);
    assert.ok(idx >= 0, `${sel} present`);
    const window = css.slice(idx, idx + 600);
    assert.match(window, /backdrop-filter:\s*blur\(/, `${sel} uses backdrop blur (ranked blocker, modal-only)`);
  }
  assert.match(css, /\.screen\[hidden\]\s*\{\s*display:\s*none\s*!important/, 'hidden screens never paint');
  assert.match(css, /\.menu-panel::after/, 'menu panel road-stripes pseudo-element present');
  assert.match(css, /@media \(max-width: 700px\)/, 'narrow-screen menu variant present');
  assert.equal(/@import|url\(/.test(css), false, 'CSS has no @import/url() fetches (no media-gate contribution)');
});

test('report ranks blockers and records zero-Chrome evidence labels', { skip: !hasGame && 'games/crossy-road not present in this checkout' }, () => {
  const reportPath = join(auditRoot, 'out/m733-crossy-road-audit/report.md');
  assert.equal(existsSync(reportPath), true, 'M733 report exists in scope');
  const report = read(reportPath);
  assert.match(report, /# M733/, 'report title');
  assert.match(report, /\[P0\]/, 'has P0 ranked blocker');
  assert.match(report, /\[P1\]/, 'has P1 ranked blocker');
  assert.match(report, /未证实待验/, 'unverified claims labelled');
  assert.match(report, /代码实证/, 'code-proven claims labelled');
  assert.match(report, /windowValid=false/, 'no formal-window claim');
});
