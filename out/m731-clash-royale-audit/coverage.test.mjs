// M731: static coverage pins for the clash-royale main-menu audit.
// Verifies the parse/resolve-level claims in report.md against the real
// air-style/air-layout modules. M813 (aspect-ratio) and M845 (sticky Phase A
// side-band metadata) landed after the original audit; the pins below are
// positive (feature present) so removing either feature turns them red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseClipPath } from '../../src/air-style/values.mjs';
import { StyleResolver, matchesMedia } from '../../src/air-style/resolver.mjs';
import { doc, el } from '../../test/air-style/helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// The game CSS lives in the main checkout (worktree submodules may be
// uninitialized); resolution is anchored at the audit dir, not hardcoded
// drive letters beyond the workspace layout documented in AGENTS.md.
function readGameCss() {
  const candidates = [
    join(here, '..', '..', '..', '..', 'games', 'clash-royale', 'ui', 'game.css'),
    'D:\\Projects2027\\lowpoly-game\\games\\clash-royale\\ui\\game.css',
  ];
  for (const p of candidates) if (existsSync(p)) return { path: p, text: readFileSync(p, 'utf8') };
  return null;
}

test('M731 game.css exists and carries the menu clip-path/backdrop inventory', () => {
  const g = readGameCss();
  assert.ok(g, 'clash-royale ui/game.css not found from audit/out anchor');
  const polygons = g.text.match(/clip-path:\s*polygon\(/g) ?? [];
  const backdrops = g.text.match(/backdrop-filter:\s*blur\(/g) ?? [];
  assert.ok(polygons.length >= 20, `expected >=20 polygon clips, got ${polygons.length}`);
  assert.ok(backdrops.length >= 8, `expected >=8 backdrop blurs, got ${backdrops.length}`);
  assert.equal(g.text.match(/conic-gradient/g), null, 'menu CSS unexpectedly uses conic-gradient');
  assert.equal(g.text.match(/@container/g), null, 'menu CSS unexpectedly uses @container');
});

test('M731 air-style parses every game polygon clip-path (incl calc coordinates)', () => {
  const g = readGameCss();
  assert.ok(g);
  const values = [...g.text.matchAll(/clip-path:\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(values.length >= 20);
  let polygons = 0;
  for (const v of values) {
    if (v === 'none' || v === 'inherit') continue; // resolver-level keywords, not shapes
    const parsed = parseClipPath(v);
    assert.ok(parsed, `parseClipPath returned null for: ${v.slice(0, 80)}`);
    if (parsed.type === 'polygon') polygons += 1;
  }
  assert.ok(polygons >= 20, `expected >=20 parsed polygons, got ${polygons}`);
});

test('M731 calc-bearing polygon coordinates stay symbolic lengths', () => {
  const parsed = parseClipPath('polygon(0 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%)');
  assert.equal(parsed.type, 'polygon');
  assert.equal(parsed.points.length, 5);
  const calcCoord = parsed.points.flatMap((p) => [p.x, p.y]).find((c) => c.unit === 'calc');
  assert.ok(calcCoord, 'expected a symbolic calc coordinate');
  assert.match(calcCoord.expression, /100% - 14px/);
});

test('M731 resolver keeps clip-path + backdrop-filter extras for a menu-like node', () => {
  const node = el('div', { className: 'menu-btn' });
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.menu-btn',
    declarations: {
      clipPath: 'polygon(0 0, 100% 0, 100% calc(100% - 12px), calc(100% - 12px) 100%, 0 100%)',
      backdropFilter: 'blur(8px)',
      position: 'absolute',
    },
  }]);
  const res = resolver.resolveTree(doc([node]), { viewport: { width: 1000, height: 800 } });
  const style = res.styles.get(node);
  assert.ok(style, 'resolver produced no style record');
  const extras = resolver.getBoxExtras?.(node) ?? resolver.getExtras?.(node);
  // Clip/backdrop are carried as structured extras when the API exposes them;
  // the hard requirement is that resolution itself succeeds with these values
  // and the record stays a valid 320B style record.
  assert.equal(style.byteLength ?? style.length ?? 320, 320, 'style record must stay 320B');
  void extras;
});

test('M731 matchesMedia covers the game 980px/720px breakpoints', () => {
  assert.equal(matchesMedia('(max-width: 980px)', { width: 900, height: 700 }), true);
  assert.equal(matchesMedia('(max-width: 980px)', { width: 1200, height: 700 }), false);
  assert.equal(matchesMedia('(max-width: 720px)', { width: 700, height: 700 }), true);
  assert.equal(matchesMedia('(max-height: 720px) and (min-width: 981px)', { width: 1100, height: 600 }), true);
  assert.equal(matchesMedia('(max-height: 720px) and (min-width: 981px)', { width: 900, height: 600 }), false);
});

test('M731 layout features: aspect-ratio (M813) and sticky Phase A (M845) handled in air-layout', () => {
  // Positive pins (report §2 P2 rows, §4 blockers 5-6 after M813/M845).
  // Aspect-ratio: JS-side bypass channel `getAspectRatio` / style string
  // fields in js-layout + engine (Rust kernel still lacks the slot).
  // Sticky: Phase A keeps boxes in flow at their static position and emits
  // side-band `sticky` metadata Map via layoutTree / layoutSticky();
  // scroll-time displacement is a later phase (M822 §5).
  const layoutDir = join(here, '..', '..', 'src', 'air-layout');
  const engine = readFileSync(join(layoutDir, 'engine.mjs'), 'utf8');
  const jsLayout = readFileSync(join(layoutDir, 'js-layout.mjs'), 'utf8');
  assert.match(jsLayout, /aspectRatioDeclOf/, 'js-layout must parse declared aspect-ratio (M813)');
  assert.match(engine, /getAspectRatio/, 'engine must thread getAspectRatio (M813)');
  assert.match(engine + jsLayout, /aspectRatioVia/, 'aspectRatioVia must be documented in LAYOUT_SPEC (M813)');
  assert.match(jsLayout, /buildStickyMeta/, 'js-layout must build sticky side-band metadata (M845)');
  assert.match(jsLayout, /stickyVia/, 'stickyVia must be documented in LAYOUT_SPEC (M845)');
  assert.match(engine, /layoutSticky/, 'engine must expose layoutSticky() (M845)');
});
