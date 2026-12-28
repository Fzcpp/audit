// M735 — metro-dash main-menu static rendering coverage (read-only, no Chrome).
//
// Static inventory of games/metro-dash (already-built `site/` + `src/` +
// `index.html`/`styles.css`) mapped against the audit/air modules that would
// paint it under AIR web-boot. Every assertion below is a *static fact* about
// the game sources or a pure-function result over the real CSS strings —
// nothing launches a browser, nothing writes outside this file's directory.
//
// Game root resolution: AUDIT_GAMES_ROOT env wins; otherwise the worktree's
// sibling `games/metro-dash` (worktree root is ../.. from audit/), otherwise
// the main checkout D:/Projects2027/lowpoly-game/games/metro-dash. The test
// SKIPS the game-inventory tests (not fails) when no game tree is found, so
// it stays green in a bare audit checkout; the module-contract tests always run.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseGradient, parseFilterList, sampleAnimationProgress } from '../../src/air-style/values.mjs';
import { backdropBlurFromFilterChain } from '../../src/air-runtime/render-plan.mjs';

const here = dirname(fileURLToPath(import.meta.url)); // audit/out/m735-metro-dash-audit
const auditRoot = resolve(here, '..', '..'); // audit/

function findGameRoot() {
  const candidates = [];
  if (process.env.AUDIT_GAMES_ROOT) candidates.push(join(process.env.AUDIT_GAMES_ROOT, 'metro-dash'));
  candidates.push(resolve(auditRoot, '..', 'games', 'metro-dash')); // worktree / tower root
  candidates.push('D:/Projects2027/lowpoly-game/games/metro-dash'); // main checkout (read-only)
  for (const c of candidates) {
    if (existsSync(join(c, 'index.html')) && existsSync(join(c, 'styles.css'))) return c;
  }
  return null;
}

const GAME = findGameRoot();
const gameTest = GAME ? test : test.skip;

function readGame(rel) {
  return readFileSync(join(GAME, rel), 'utf8').replace(/\r\n?/g, '\n');
}

// ---------------------------------------------------------------- inventory

gameTest('M735 inventory: main menu is DOM overlay over a fixed WebGL2 canvas', () => {
  const html = readGame('index.html');
  const css = readGame('styles.css');
  const main = readGame('src/main.ts');

  // The menu the audit would have to paint: #start-overlay (not hidden),
  // .panel.start-panel, h1 with <br><em>, keys, start button (disabled until
  // GLB load), best line. Pause/over overlays start hidden.
  assert.match(html, /<canvas id="stage"/);
  assert.match(html, /<div class="overlay" id="start-overlay">/);
  assert.match(html, /<div class="overlay" id="pause-overlay" hidden>/);
  assert.match(html, /<div class="overlay" id="over-overlay" hidden>/);
  assert.match(html, /id="start-btn"[^>]*disabled/);
  assert.match(html, /<h1>地铁<br><em>疾跑 3D<\/em><\/h1>/);
  assert.match(html, /<script type="module" src="game\.js/);
  assert.match(html, /<link rel="stylesheet" href="styles\.css\?v=3">/);

  // Boot contract: body class state-ready, overlay grid-centered, z-index 20.
  assert.match(html, /<body class="state-ready">/);
  assert.match(css, /\.overlay \{[^}]*position: fixed;[^}]*z-index: 20;/s);
  assert.match(css, /body\.state-ready \.hud,\s*body\.state-over \.hud \{ opacity: 0;/);
  assert.match(main, /document\.body\.className = `state-\$\{next\}`/);

  // Three.js entry: explicit canvas, no preserveDrawingBuffer request.
  assert.match(main, /new THREE\.WebGLRenderer\(\{ canvas, antialias: true, powerPreference: 'high-performance' \}\)/);
  assert.doesNotMatch(main, /preserveDrawingBuffer/);
  // EffectComposer + bloom present; GLB load is top-level awaited.
  assert.match(main, /EffectComposer/);
  assert.match(main, /UnrealBloomPass/);
  assert.match(main, /await Promise\.all\(/);
  assert.equal((main.match(/loader\.loadAsync/g) || []).length, 7);
  // Start button only enables after models load; innerHTML swaps its label.
  assert.match(main, /startBtn\.disabled = false;/);
  assert.match(main, /startBtn\.innerHTML = '开始奔跑 <kbd>Enter<\/kbd>';/);
});

gameTest('M735 inventory: CSS feature census the AIR pipeline must cover', () => {
  const css = readGame('styles.css');
  const count = (re) => (css.match(re) || []).length;
  assert.equal(count(/backdrop-filter:/g), 7);
  assert.equal(count(/radial-gradient\(/g), 4);
  assert.equal(count(/linear-gradient\(/g), 7);
  assert.equal(count(/text-shadow:/g), 2);
  assert.equal(count(/box-shadow:/g), 8); // 8 declarations; 2 more lines name it in transitions
  assert.equal(count(/@keyframes/g), 3);
  assert.equal(count(/clamp\(/g), 5);
  assert.equal(count(/::before|::after/g), 4);
  assert.equal(count(/:hover/g), 4);
  assert.equal(count(/tabular-nums/g), 3);
  assert.equal(count(/display: grid/g), 4);
  assert.equal(count(/display: flex/g), 7);
  assert.equal(count(/position: fixed/g), 7);
  assert.equal(count(/url\(/g), 0);
  // The only env() is the touch-pad safe-area inset (hidden in ready state).
  assert.equal(count(/env\(/g), 1);
  assert.match(css, /bottom: max\(18px, env\(safe-area-inset-bottom\)\)/);
  // Media queries: coarse pointer, narrow width, reduced motion.
  assert.match(css, /@media \(pointer: coarse\), \(hover: none\)/);
  assert.match(css, /@media \(max-width: 700px\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  // No <img>/<svg> content in the menu; favicon is a link, not document media.
  const html = readGame('index.html');
  assert.doesNotMatch(html, /<img[\s>]/);
  assert.doesNotMatch(html, /<svg[\s>]/);
});

// ------------------------------------------------------------- pure helpers

test('M735 pure: metro-dash gradients parse through air-style', () => {
  const vignette = parseGradient('radial-gradient(120% 90% at 50% 38%, transparent 48%, rgba(2, 5, 12, .52) 100%)');
  assert.equal(vignette.type, 'radial');
  assert.equal(vignette.descriptor, '120% 90% at 50% 38%');
  assert.equal(vignette.stops.length, 2);
  assert.equal(vignette.stops[0].position, 0.48);
  assert.equal(vignette.stops[1].position, 1);

  const overlayLin = parseGradient('linear-gradient(180deg, rgba(4, 7, 16, .25), transparent 22%, transparent 74%, rgba(4, 7, 16, .5))');
  assert.equal(overlayLin.type, 'linear');
  assert.equal(overlayLin.angle, 180);
  assert.equal(overlayLin.stops.length, 4);

  const panelLin = parseGradient('linear-gradient(155deg, rgba(17, 26, 46, .96), rgba(8, 13, 25, .97))');
  assert.equal(panelLin.angle, 155);
  assert.equal(panelLin.stops.length, 2);
});

test('M735 pure: backdrop-filter blur chains resolve to radii (3px menu, 12px HUD)', () => {
  assert.deepEqual(parseFilterList('blur(3px)'), [{ type: 'blur', value: 3 }]);
  assert.deepEqual(parseFilterList('blur(12px)'), [{ type: 'blur', value: 12 }]);
  assert.equal(backdropBlurFromFilterChain(parseFilterList('blur(3px)')), 3);
  assert.equal(backdropBlurFromFilterChain(parseFilterList('blur(12px)')), 12);
  assert.equal(backdropBlurFromFilterChain(parseFilterList('blur(7px)')), 7);
  assert.equal(backdropBlurFromFilterChain([]), 0);
});

test('M735 pure: overlay-in sampling matches the .28s fade contract (origin caveat)', () => {
  // Spec shape used by air-style (duration in seconds). At elapsed 0 the
  // progress is 0 (opacity 0); at/after 280ms it is 1 (fill both holds end).
  const spec = { duration: 0.28, delay: 0, iterationCount: 1, direction: 'normal', fillMode: 'both' };
  assert.equal(sampleAnimationProgress(spec, 0).progress, 0);
  assert.equal(sampleAnimationProgress(spec, 280).progress, 1);
  assert.equal(sampleAnimationProgress(spec, 5000).progress, 1);
  assert.equal(sampleAnimationProgress(spec, 5000).phase, 'after');
});

// ------------------------------------------------------- module contracts

test('M735 contract: air-web-boot always preserves the shared buffer by default', () => {
  const boot = readFileSync(join(auditRoot, 'src/air-web-boot/boot.mjs'), 'utf8');
  // Default attributes include preserveDrawingBuffer:true; the owned-host path
  // forwards them unless the caller explicitly overrides (M609).
  assert.match(boot, /preserveDrawingBuffer: true/);
  assert.match(boot, /BOOT_WEBGL2_CONTEXT_ATTRIBUTES/);
  // Game-requested attrs are filtered (booleans + powerPreference only) and
  // merged over the defaults, then the owned host is recreated if needed —
  // so metro-dash's `{antialias:true, powerPreference:'high-performance'}` request
  // (no preserveDrawingBuffer key) keeps the preserved default.
  assert.match(boot, /filterRequestedContextAttributes/);
  assert.match(boot, /tryRecreateHostForContextAttributes/);
  // browser-host defaults omit preserveDrawingBuffer (undefined => false in WebGL),
  // which is why the boot-level default above is load-bearing.
  const host = readFileSync(join(auditRoot, 'src/air-platform/browser-host.mjs'), 'utf8');
  assert.match(host, /WEBGL2_CONTEXT_ATTRIBUTES = Object\.freeze\(\{[^}]*antialias: false/s);
  assert.doesNotMatch(host.match(/WEBGL2_CONTEXT_ATTRIBUTES = Object\.freeze\(\{[\s\S]*?\}\);/)[0], /preserveDrawingBuffer/);
});

test('M735 contract: air-web-boot passes its own composite hook, shadowing the assembly default pipeline', () => {
  const boot = readFileSync(join(auditRoot, 'src/air-web-boot/boot.mjs'), 'utf8');
  const assembly = readFileSync(join(auditRoot, 'src/air-assembly/assembly.mjs'), 'utf8');
  const runtime = readFileSync(join(auditRoot, 'src/air-runtime/runtime.mjs'), 'utf8');
  // Boot always supplies `composite: compositeHook` to the assembly; when no
  // user composite is configured the hook only records stats and returns.
  assert.match(boot, /composite: compositeHook/);
  assert.match(boot, /const userComposite = cfg\.composite;/);
  // The assembly default pipeline is only built when options.composite is absent.
  assert.match(assembly, /if \(composite\) \{\s*runtimeComposite = composite;/);
  assert.match(assembly, /createCompositePipeline\(\{ gl, viewport: initialViewport \}\)/);
  // Runtime composites AFTER drawPlan (backdrop snapshot would see UI already
  // painted over the 3D scene in webgl2-3d mode).
  const drawAt = runtime.indexOf('renderer.drawPlan');
  const compositeAt = runtime.indexOf("phase = 'composite'");
  assert.ok(drawAt > 0 && compositeAt > drawAt, 'composite phase must follow the draw phase');
});

test('M735 contract: media gate holds game rAF before drain (M669/M683); metro-dash has no document media', () => {
  const boot = readFileSync(join(auditRoot, 'src/air-web-boot/boot.mjs'), 'utf8');
  assert.match(boot, /mediaGate\.gated/);
  assert.match(boot, /pendingGameCallbacks/);
  assert.match(boot, /drain = gameFrameQueue \? gameFrameQueue\.drain\(ts\)/);
  const gateAt = boot.indexOf('mediaGate.gated');
  const drainAt = boot.indexOf('gameFrameQueue.drain(ts)');
  assert.ok(gateAt > 0 && drainAt > gateAt, 'gate check must precede the drain');
  // Metro-dash menu has zero <img>/<svg> and zero CSS url() backgrounds, so
  // the pending-media episode should be empty; the GLBs load via fetch in the
  // game module, not via document media.
  if (GAME) {
    const html = readGame('index.html');
    assert.doesNotMatch(html, /<img[\s>]/);
    assert.doesNotMatch(html, /<svg[\s>]/);
  }
});

test('M735 contract: top-level await in the game module is awaited by the webhost module runtime', () => {
  const scripts = readFileSync(join(auditRoot, 'src/air-webhost/scripts.mjs'), 'utf8');
  const modules = readFileSync(join(auditRoot, 'src/air-webhost/modules.mjs'), 'utf8');
  assert.match(scripts, /passthrough module whose awaited evaluator result is thenable is awaited/);
  assert.match(modules, /The host\s*\n\s*\* awaits the evaluator result/);
  assert.match(modules, /topLevelAwait \? `\(async function/);
  if (GAME) {
    const main = readGame('src/main.ts');
    assert.match(main, /await Promise\.all\(/);
  }
});

test('M735 contract: animation origin defaults to 0 in assembly (overlay-in starts at first tick)', () => {
  const assembly = readFileSync(join(auditRoot, 'src/air-assembly/assembly.mjs'), 'utf8');
  assert.match(assembly, /origin `options\.animationStartMs`, default 0/);
  const plan = readFileSync(join(auditRoot, 'src/air-runtime/render-plan.mjs'), 'utf8');
  assert.match(plan, /const animationStartMs = Number\.isFinite\(Number\(input\.animationStartMs\)\) \? Number\(input\.animationStartMs\) : 0;/);
});
