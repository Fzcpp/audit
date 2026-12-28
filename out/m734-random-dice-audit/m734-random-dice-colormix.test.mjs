// M734: pin the current color-mix gap that random-dice main-menu CSS hits.
// Lives under audit/out/m734-random-dice-audit/ (this mission's scope);
// run with: node --test out/m734-random-dice-audit/m734-random-dice-colormix.test.mjs
// These assertions describe TODAY's behavior (parseColor returns null for
// color-mix outside gradient stops). When the P0 fix lands in air-style
// `parseColor`, this file must flip to positive assertions — that red->green
// flip is the intended signal, not a regression.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseColor, parseShadowList, parseGradient } from '../../src/air-style/values.mjs';

const FALLBACK = { r: 1, g: 1, b: 1, a: 1 };
const LENGTH_CTX = {
  parentFontSize: 15,
  rootFontSize: 16,
  viewport: { width: 1000, height: 900 },
  percentBase: 1000,
};

function near(actual, expected, label) {
  assert.ok(actual && typeof actual === 'object', `${label}: expected object, got ${actual}`);
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) < 1e-6, `${label}.${k}: ${actual[k]} != ${expected[k]}`);
  }
}

test('M734 parseColor rejects color-mix (gap pin; flips green only after P0 fix)', () => {
  assert.equal(parseColor('color-mix(in srgb, #2ee6ff 42%, #232a55)', FALLBACK), null);
  assert.equal(parseColor('color-mix(in srgb, #2ee6ff 35%, transparent)', FALLBACK), null);
  assert.equal(parseColor('color-mix(in srgb, #ffc53d 24%, #0e1330)', FALLBACK), null);
});

test('M734 parseGradient DOES resolve color-mix stops (existing narrow path)', () => {
  const g = parseGradient('linear-gradient(color-mix(in srgb, #2ee6ff 50%, #000000 50%), #ffffff)');
  assert.ok(g, 'gradient parsed');
  const stop = g.stops[0].color;
  near(stop, { r: 0.1803921568627451 / 2, g: 0.9019607843137255 / 2, b: 0.5, a: 1 }, 'mix50');
});

test('M734 box-shadow with color-mix layer is dropped whole; plain layer survives', () => {
  const mixed = '0 0 18px color-mix(in srgb, #2ee6ff 35%, transparent), 0 12px 26px rgba(0, 0, 0, 0.65)';
  assert.equal(parseShadowList(mixed, { currentColor: FALLBACK, lengthCtx: LENGTH_CTX }), null);
  const plain = parseShadowList('0 12px 26px rgba(0, 0, 0, 0.65)', { currentColor: FALLBACK, lengthCtx: LENGTH_CTX });
  assert.ok(plain && plain.length === 1, 'plain shadow parses');
  assert.equal(plain[0].offsetY, 12);
  assert.equal(plain[0].blur, 26);
});

test('M734 text-shadow (floater shape) still parses', () => {
  const layers = parseShadowList('0 1px 2px rgba(0, 0, 0, 0.85), 0 0 10px #ffffff', {
    currentColor: FALLBACK,
    lengthCtx: LENGTH_CTX,
  });
  assert.ok(layers && layers.length === 2, 'two layers');
});

// game.css is outside this repo (games/random-dice submodule). Resolve it
// without hardcoded absolute paths, in order:
//   1. AUDIT_GAMES_ROOT / TYPORA_GAMES_ROOT env root (audit/AGENTS.md §1,
//      README §7) — points at the `games` dir containing `random-dice/`.
//   2. Repo-relative: this file sits at
//      <repo>/audit/out/m734-random-dice-audit/, so games/ is 3 levels up
//      (out/ -> audit/ -> repo root). Verified against import.meta.url
//      resolution: '../'x3 lands at <repo>/games/...
// Returns the first candidate that exists, or null when neither resolves
// (fresh clone without initialized submodule / no env root) — caller skips
// with an explicit message instead of failing on a missing sibling tree.
function resolveGameCss() {
  const rel = ['random-dice', 'styles', 'game.css'];
  const envRoots = [process.env.AUDIT_GAMES_ROOT, process.env.TYPORA_GAMES_ROOT].filter(Boolean);
  for (const root of envRoots) {
    const candidate = path.join(root, ...rel);
    if (existsSync(candidate)) return candidate;
  }
  const relative = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', 'games', ...rel,
  );
  return existsSync(relative) ? relative : null;
}

test('M734 random-dice menu CSS actually uses the gapped forms (fixture link)', (t) => {
  const cssPath = resolveGameCss();
  if (!cssPath) {
    t.skip(
      'games/random-dice/styles/game.css not found: init the submodule in this ' +
      'checkout, or set AUDIT_GAMES_ROOT (or TYPORA_GAMES_ROOT) to the games dir',
    );
    return;
  }
  let css = readFileSync(cssPath, 'utf8');
  css = css.replace(/\r\n?/g, '\n');
  const menuCss = css.slice(css.indexOf('.screen.menu'), css.indexOf('.panel {'));
  const mixes = menuCss.match(/color-mix\(/g) || [];
  assert.ok(mixes.length >= 2, `menu section uses color-mix (${mixes.length}x)`);
  assert.match(menuCss, /background-clip:\s*text/, 'logo h1 uses background-clip:text (R2)');
  assert.match(css, /color-mix\(in srgb, var\(--cyan\) 42%/, 'menu button border color-mix present');
  assert.match(css, /box-shadow:[^;]*color-mix/, 'a box-shadow carries color-mix (die-logo)');
  assert.equal((css.match(/color-mix\(/g) || []).length, 29, '29 color-mix sites total');
});
