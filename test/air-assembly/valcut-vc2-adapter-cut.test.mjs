// M161 VALCUT VC2: clip-path.mjs, css-text.mjs (parseKeyframes only) and
// image-resources.mjs resolve every value-kernel operation through the bound
// value core adapter. Each of those three source files imports only its
// explicit allowlisted modules (no retired legacy JS value parser), and an
// unbound adapter fails closed with a typed
// `ValueCoreAdapterError` (`adapter-unbound`) instead of a JS fallback.
//
// All expected numbers below are computed independently from the CSS Shapes /
// CSS Backgrounds / CSS Animations specs (not copied from any JS oracle).

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  attachResolvedClipPath,
  clipShapeBounds,
  clipShapeContainsPoint,
  createClipPathKernelAdapter,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import {
  parseCssDeclarations,
  parseCssTextToRules,
} from '../../src/air-assembly/css-text.mjs';
import {
  resolveObjectFitConcrete,
  resolveObjectPositionOffsets,
} from '../../src/air-assembly/image-resources.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = readFileSync(WASM_URL);
const REAL_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
const REAL_EXPORTS = REAL_INSTANCE.exports;

const CLIP_SRC = new URL('../../src/air-assembly/clip-path.mjs', import.meta.url);
const CSS_TEXT_SRC = new URL('../../src/air-assembly/css-text.mjs', import.meta.url);
const IMAGE_SRC = new URL('../../src/air-assembly/image-resources.mjs', import.meta.url);

const EPS = 1e-9;
const BOX = Object.freeze({ x: 0, y: 0, w: 200, h: 100 });
const CTX = Object.freeze({ fontSize: 10, rootFontSize: 16, viewport: { width: 300, height: 200 } });

let adapter = null;
let savedProvider = null;

before(() => {
  savedProvider = getValueCoreAdapterProvider();
  adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  setValueCoreAdapterProvider(() => adapter);
});

after(() => {
  setValueCoreAdapterProvider(savedProvider);
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function close(actual, expected, label, eps = EPS) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `${label}: finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected}`);
}

// ---------------------------------------------------------------------------
// 1. Source hygiene: allowlisted imports only, LF only, no node: in src/
// ---------------------------------------------------------------------------

const MODULE_IMPORT_ALLOWLISTS = new Map([
  [CLIP_SRC.href, new Set([
    '../air-style/value-tokenize.mjs',
    '../air-style/value-core-adapter.mjs',
    '../air-contracts/ust1-codec.mjs',
    '../air-contracts/style-side-tables-core.mjs',
  ])],
  [CSS_TEXT_SRC.href, new Set([
    '../air-style/value-core-adapter.mjs',
  ])],
  [IMAGE_SRC.href, new Set([
    './errors.mjs',
    '../air-webhost/url.mjs',
    '../air-style/value-tokenize.mjs',
    '../air-style/value-core-adapter.mjs',
  ])],
]);

function collectImportSpecifiers(source) {
  const specs = [];
  for (const match of source.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},$]+)\s+from\s+['"]([^'"]+)['"]/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(match[1]);
  }
  return specs;
}

function isAllowlistedSpecifier(allowed, specifier) {
  return allowed.has(specifier);
}

test('VC2 source hygiene: allowlisted imports only, LF only, no node: imports', () => {
  for (const url of [CLIP_SRC, CSS_TEXT_SRC, IMAGE_SRC]) {
    const source = readFileSync(url, 'utf8');
    const name = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    const allowed = MODULE_IMPORT_ALLOWLISTS.get(url.href);
    assert.ok(allowed instanceof Set, `${name}: allowlist present`);
    const specs = collectImportSpecifiers(source);
    assert.deepEqual([...new Set(specs)].sort(), [...allowed].sort(), `${name}: imports equal the allowlist`);
    for (const spec of specs) {
      assert.ok(isAllowlistedSpecifier(allowed, spec), `${name}: import specifier ${spec} is outside the allowlist`);
    }
    assert.equal(
      isAllowlistedSpecifier(allowed, './evil-external-value-parser.mjs'),
      false,
      `${name}: mutation self-check rejects an unknown external value parser`,
    );
    assert.equal(source.includes('\r'), false, `${name}: LF only`);
    assert.equal(source.includes('node:'), false, `${name}: no node: imports`);
  }
});

test('VC2 exports preserved: clip-path, css-text and image-resources keep their public names', async () => {
  const clipPath = await import('../../src/air-assembly/clip-path.mjs');
  const cssText = await import('../../src/air-assembly/css-text.mjs');
  const imageResources = await import('../../src/air-assembly/image-resources.mjs');
  for (const name of [
    'MAX_RESOLVED_CLIP_POINTS', 'CLIP_GEOMETRY_BOXES', 'parseBasicClipPath',
    'resolveClipPathForBox', 'resolveClipPathString', 'attachResolvedClipPath',
    'clipShapeBounds', 'clipShapeContainsPoint', 'configureClipPathKernel',
    'clearClipPathKernel', 'getClipPathKernel', 'createClipPathKernelAdapter',
    'detectClipPathKernelAbiV8',
  ]) {
    assert.ok(name in clipPath, `clip-path exports ${name}`);
  }
  for (const name of [
    'NON_RENDERED_SELECTOR', 'HIDDEN_SELECTOR', 'BASE_HIDE_RULES', 'stripCssComments',
    'parseCssImport', 'splitTopLevelCss', 'parseCssDeclarations', 'combineMediaQueries',
    'parseCssTextToRules', 'collectStyleTexts',
  ]) {
    assert.ok(name in cssText, `css-text exports ${name}`);
  }
  for (const name of [
    'IMAGE_PAGE_BASE', 'resolveObjectPositionOffsets', 'resolveObjectFitConcrete',
    'normalizeImageDescriptors', 'createImageResourceLoader', 'extractCssUrlTarget',
  ]) {
    assert.ok(name in imageResources, `image-resources exports ${name}`);
  }
});

// ---------------------------------------------------------------------------
// 2. clip-path.mjs through the bound adapter (literal expected geometry)
// ---------------------------------------------------------------------------

test('VC2 clip-path parseBasicClipPath delegates to the adapter parseClipPath', () => {
  const tri = parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)');
  assert.equal(tri.type, 'polygon');
  assert.equal(tri.fillRule, 'nonzero');
  assert.deepEqual(tri.points.map((p) => [p.x.value, p.x.unit, p.y.value, p.y.unit]), [
    [0, 'px', 0, 'px'],
    [100, '%', 0, 'px'],
    [0, 'px', 100, '%'],
  ]);

  const circle = parseBasicClipPath('circle(50%)');
  assert.deepEqual(circle.radius, { type: 'length', value: 50, unit: '%' });
  assert.deepEqual(circle.position, {
    x: { type: 'keyword', value: 'center' },
    y: { type: 'keyword', value: 'center' },
  });

  assert.equal(parseBasicClipPath('none'), null);
  assert.equal(parseBasicClipPath('url(#svgclip)'), null);
  assert.equal(parseBasicClipPath('polygon(0 0)'), null, 'adapter null for invalid CSS stays null');
});

test('VC2 clip-path resolveClipPathString: polygon/inset/circle/ellipse literal geometry', () => {
  const tri = resolveClipPathString('polygon(0 0, 100% 0, 0 100%)', BOX, CTX);
  assert.deepEqual(tri, {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 0, y: 100 }],
  });

  // inset top=10 right=20 bottom=30 left=40 on 200x100
  const inset = resolveClipPathString('inset(10px 20px 30px 40px)', BOX, CTX);
  assert.equal(inset.type, 'inset');
  assert.deepEqual(inset.rect, { x: 40, y: 10, w: 140, h: 60 });
  assert.equal(inset.round, null);

  // circle(50%) radius = 50% of the CSS Shapes diagonal base
  // sqrt(w^2 + h^2) / sqrt(2) -> 0.5 * sqrt(200^2 + 100^2) / sqrt(2)
  const circle = resolveClipPathString('circle(50%)', BOX, CTX);
  assert.equal(circle.type, 'circle');
  close(circle.center.x, 100, 'circle center x');
  close(circle.center.y, 50, 'circle center y');
  close(circle.radius, 0.5 * Math.sqrt(200 * 200 + 100 * 100) / Math.SQRT2, 'circle radius');

  // ellipse(closest-corner at 50% 50%): rx = sqrt(2)*|dx| = sqrt(2)*100, ry = sqrt(2)*50
  const ellipse = resolveClipPathString('ellipse(closest-corner closest-corner at 50% 50%)', BOX, CTX);
  assert.equal(ellipse.type, 'ellipse');
  close(ellipse.center.x, 100, 'ellipse center x');
  close(ellipse.center.y, 50, 'ellipse center y');
  close(ellipse.radiusX, 100 * Math.SQRT2, 'ellipse rx');
  close(ellipse.radiusY, 50 * Math.SQRT2, 'ellipse ry');

  // Negative calc radius clamps to 0 (never negative geometry)
  const clamped = resolveClipPathString('circle(calc(50% - 2000px))', BOX, CTX);
  assert.equal(clamped.type, 'circle');
  assert.equal(clamped.radius, 0);
});

test('VC2 clip-path inset round resolves per axis and rect()/xywh() bridge stays canonical', () => {
  // inset(0 round 10%): horizontal 10% of width 200 = 20; vertical 10% of height 100 = 10
  const rounded = resolveClipPathString('inset(0 round 10%)', BOX, CTX);
  assert.deepEqual(rounded.rect, { x: 0, y: 0, w: 200, h: 100 });
  assert.deepEqual(rounded.round, {
    horizontal: [20, 20, 20, 20],
    vertical: [10, 10, 10, 10],
  });

  // inset(calc(10% + 2px)): top/bottom on height 100 -> 12; left/right on width 200 -> 22
  const calcInset = resolveClipPathString('inset(calc(10% + 2px))', BOX, CTX);
  assert.deepEqual(calcInset.rect, { x: 22, y: 12, w: 156, h: 76 });

  // rect(5px 90px 40px 10px): top=5, left=10, right inset = 200-90 = 110, bottom inset = 100-40 = 60
  const rect = resolveClipPathString('rect(5px 90px 40px 10px)', BOX, CTX);
  assert.deepEqual(rect.rect, { x: 10, y: 5, w: 80, h: 35 });

  // xywh(5px 5px 20px 20px) positions an explicit 20x20 rect at (5,5)
  const xywh = resolveClipPathString('xywh(5px 5px 20px 20px)', BOX, CTX);
  assert.deepEqual(xywh.rect, { x: 5, y: 5, w: 20, h: 20 });
});

test('VC2 clip-path var() substitution goes through adapter resolveVars (fallback, nesting, cycle)', () => {
  // calc(100% - 14px) on width 200 = 186; 14px stays 14
  const cut = resolveClipPathString(
    'polygon(0 0, calc(100% - var(--cut)) 0, 100% var(--cut), 100% 100%, 0 100%)',
    BOX,
    { ...CTX, vars: { '--cut': '14px' } },
  );
  assert.deepEqual(cut.points, [
    { x: 0, y: 0 }, { x: 186, y: 0 }, { x: 200, y: 14 }, { x: 200, y: 100 }, { x: 0, y: 100 },
  ]);

  // Fallback used when the custom property is absent
  const fallback = parseBasicClipPath('circle(var(--r, 25%))');
  assert.deepEqual(fallback.radius, { type: 'length', value: 25, unit: '%' });

  // Nested custom properties expand: --a -> var(--b) -> 20%
  const nested = parseBasicClipPath('circle(var(--a))', { vars: { '--a': 'var(--b)', '--b': '20%' } });
  assert.deepEqual(nested.radius, { type: 'length', value: 20, unit: '%' });

  // Cyclic var() fails closed to null
  assert.equal(
    resolveClipPathString('circle(var(--a))', BOX, { ...CTX, vars: { '--a': 'var(--b)', '--b': 'var(--a)' } }),
    null,
  );
  // Unresolvable var() without fallback fails closed to null
  assert.equal(resolveClipPathString('circle(var(--missing))', BOX, CTX), null);
});

test('VC2 clip-path reference box, inherit, attach and hit-test helpers stay intact', () => {
  const paddingBox = resolveClipPathString('padding-box inset(0)', BOX, {
    ...CTX,
    referenceInsets: { border: { top: 1, right: 1, bottom: 1, left: 1 }, padding: { top: 2, right: 2, bottom: 2, left: 2 } },
  });
  // padding-box = border box inset by the border widths only
  assert.deepEqual(paddingBox.rect, { x: 1, y: 1, w: 198, h: 98 });

  const inherited = resolveClipPathString('inherit', BOX, { ...CTX, parentClipPath: 'inset(5px)' });
  assert.deepEqual(inherited.rect, { x: 5, y: 5, w: 190, h: 90 });

  const extras = attachResolvedClipPath({ clipPath: parseBasicClipPath('circle(50%)'), other: 7 }, BOX, CTX);
  assert.equal(extras.other, 7);
  assert.equal(extras.resolvedClipPath.type, 'circle');
  close(extras.resolvedClipPath.radius, 0.5 * Math.sqrt(200 * 200 + 100 * 100) / Math.SQRT2, 'attached radius');
  assert.deepEqual(extras.clipBox, { x: 0, y: 0, w: 200, h: 100 });

  const tri = resolveClipPathForBox(parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)'), BOX, CTX);
  assert.deepEqual(clipShapeBounds(tri), { x: 0, y: 0, w: 200, h: 100 });
  assert.equal(clipShapeContainsPoint(tri, 10, 10), true);
  assert.equal(clipShapeContainsPoint(tri, 190, 90), false);
});

// ---------------------------------------------------------------------------
// 3. css-text.mjs: parseKeyframes via adapter, parseCssDeclarations untouched
// ---------------------------------------------------------------------------

test('VC2 css-text parseCssTextToRules captures @keyframes through the adapter', () => {
  const css = [
    '@keyframes fade { from { opacity: 0 } 50% { opacity: 0.5 } to { opacity: 1 } }',
    '@keyframes pair { 0%, 100% { opacity: 0.25 } }',
    '.a { width: 10px; }',
  ].join('\n');
  const parsed = parseCssTextToRules(css);
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].selector, '.a');
  assert.equal(parsed.keyframes.length, 2);

  assert.equal(parsed.keyframes[0].name, 'fade');
  assert.deepEqual(parsed.keyframes[0].frames.map((f) => f.offset), [0, 0.5, 1]);
  assert.deepEqual(parsed.keyframes[0].frames[0].declarations, { opacity: '0' });
  assert.deepEqual(parsed.keyframes[0].frames[1].declarations, { opacity: '0.5' });
  assert.deepEqual(parsed.keyframes[0].frames[2].declarations, { opacity: '1' });

  assert.equal(parsed.keyframes[1].name, 'pair');
  assert.deepEqual(parsed.keyframes[1].frames.map((f) => f.offset), [0, 1]);
  assert.deepEqual(parsed.keyframes[1].frames[0].declarations, { opacity: '0.25' });
});

test('VC2 css-text @keyframes inside @media/@supports still captured; malformed skipped', () => {
  const nested = parseCssTextToRules(
    '@media (prefers-reduced-motion: reduce) { @keyframes still { 0%, 100% { opacity: 1 } } .b { color: red; } }',
  );
  assert.equal(nested.keyframes.length, 1);
  assert.equal(nested.keyframes[0].name, 'still');
  assert.deepEqual(nested.keyframes[0].frames.map((f) => f.offset), [0, 1]);
  assert.equal(nested.rules[0].media, '(prefers-reduced-motion: reduce)');

  const malformed = parseCssTextToRules('@keyframes bad { bogus { opacity: 0 } } .ok { width: 10px; }');
  assert.equal(malformed.keyframes.length, 0);
  assert.equal(malformed.rules.length, 1);
  assert.equal(malformed.skippedRules, 1);
});

test('VC2 css-text parseCssDeclarations and keyframe-free CSS work with no adapter bound', () => {
  withProvider(null, () => {
    assert.deepEqual(parseCssDeclarations('width: 10px; color: red !important'), [
      { prop: 'width', value: '10px', important: false },
      { prop: 'color', value: 'red', important: true },
    ]);
    const parsed = parseCssTextToRules('.a { width: 10px }');
    assert.equal(parsed.rules.length, 1);
    assert.deepEqual(parsed.keyframes, []);
  });
});

test('VC2 css-text unbound adapter fails closed on @keyframes (no JS parseKeyframes fallback)', () => {
  withProvider(null, () => {
    assert.throws(
      () => parseCssTextToRules('@keyframes spin { from { opacity: 0 } to { opacity: 1 } }'),
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, 'typed ValueCoreAdapterError');
        assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
        assert.equal(error.details.operation, 'parseKeyframes');
        assert.equal(error.details.reason, 'adapter-unbound');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 4. image-resources.mjs: resolveLength via adapter, unbound fail-closed
// ---------------------------------------------------------------------------

test('VC2 image-resources resolveObjectPositionOffsets resolves lengths through the adapter', () => {
  // content 300x200, concrete 120x80 -> free space 180x120
  assert.deepEqual(resolveObjectPositionOffsets('50% 50%', 300, 200, 120, 80), { x: 90, y: 60 });
  // left 10px -> 10; top 20% -> 0.2 * 120 = 24
  assert.deepEqual(resolveObjectPositionOffsets('left 10px top 20%', 300, 200, 120, 80), { x: 10, y: 24 });
  // right 10px -> 180 - 10 = 170; bottom 5% -> 120 - 6 = 114
  assert.deepEqual(resolveObjectPositionOffsets('right 10px bottom 5%', 300, 200, 120, 80), { x: 170, y: 114 });
  // calc(100% - 10px) on x -> 180 - 10 = 170
  assert.deepEqual(resolveObjectPositionOffsets('calc(100% - 10px) 0', 300, 200, 120, 80), { x: 170, y: 0 });
  // 1em = 16px, 2rem = 32px (adapter default font sizes)
  assert.deepEqual(resolveObjectPositionOffsets('1em 2rem', 300, 200, 120, 80), { x: 16, y: 32 });
});

test('VC2 image-resources object-fit path routes object-position through the adapter', () => {
  const contain = resolveObjectFitConcrete({
    fit: 'contain',
    contentRect: { x: 0, y: 0, w: 200, h: 100 },
    natural: { width: 100, height: 100 },
    position: 'center',
  });
  // contain: scale = min(200/100, 100/100) = 1 -> 100x100, centered in 200x100 at x = 50
  assert.equal(contain.broken, false);
  assert.deepEqual(contain.concreteRect, { x: 50, y: 0, w: 100, h: 100 });
  assert.deepEqual(contain.visibleRect, { x: 50, y: 0, w: 100, h: 100 });
});

test('VC2 image-resources unbound adapter fails closed (no retired JS value-parser resolveLength fallback)', () => {
  withProvider(null, () => {
    assert.throws(
      () => resolveObjectPositionOffsets('10px 20px', 300, 200, 120, 80),
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, 'typed ValueCoreAdapterError');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Kernel faults propagate (never swallowed into null / centered fallback)
// ---------------------------------------------------------------------------

function makeFaultAdapter(faultName, faultStatus) {
  let lastStatus = 0;
  const exports = Object.create(null);
  for (const key of Object.keys(REAL_EXPORTS)) {
    const value = REAL_EXPORTS[key];
    if (key === 'air_style_value_error_code') {
      exports[key] = () => lastStatus;
    } else if (typeof value === 'function' && (key === faultName || key.startsWith('air_style_value_parse_'))) {
      exports[key] = (...args) => {
        const status = key === faultName ? faultStatus : value.apply(REAL_EXPORTS, args);
        lastStatus = typeof status === 'number' ? status >>> 0 : 0;
        return status;
      };
    } else {
      exports[key] = value;
    }
  }
  return createValueCoreAdapter({ exports, memory: REAL_EXPORTS.memory });
}

test('VC2 clip-path: kernel fault from parseClipPath propagates as ValueCoreAdapterError (not null)', () => {
  const faultAdapter = makeFaultAdapter('air_style_value_parse_clip_path', 11);
  withProvider(faultAdapter, () => {
    assert.throws(
      () => parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)'),
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, 'kernel fault is a ValueCoreAdapterError');
        assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.OOB);
        return true;
      },
    );
    assert.throws(
      () => resolveClipPathString('polygon(0 0, 100% 0, 0 100%)', BOX, CTX),
      (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.OOB,
    );
    assert.throws(
      () => attachResolvedClipPath({ clipPath: parseShape() }, BOX, CTX),
      (error) => error instanceof ValueCoreAdapterError,
    );
  });
});

test('VC2 clip-path: unbound adapter fails closed with adapter-unbound on every entry point', () => {
  withProvider(null, () => {
    for (const [label, fn] of [
      ['parseBasicClipPath', () => parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)')],
      ['resolveClipPathString', () => resolveClipPathString('inset(5px)', BOX, CTX)],
      ['resolveClipPathForBox', () => resolveClipPathForBox(parseShape(), BOX, CTX)],
    ]) {
      assert.throws(fn, (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, `${label}: typed ValueCoreAdapterError`);
        assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, `${label}: code`);
        assert.equal(error.details.reason, 'adapter-unbound', `${label}: reason`);
        return true;
      });
    }
  });
});

function parseShape() {
  // A hand-built symbolic record so resolveClipPathForBox can be probed with no provider.
  return {
    type: 'inset',
    top: { type: 'length', value: 5, unit: 'px' },
    right: { type: 'length', value: 5, unit: 'px' },
    bottom: { type: 'length', value: 5, unit: 'px' },
    left: { type: 'length', value: 5, unit: 'px' },
    round: null,
  };
}

test('VC2 clip-path: kernel fault from resolveClipPath propagates as ValueCoreAdapterError (not null)', () => {
  const faultAdapter = makeFaultAdapter('air_style_value_resolve_clip_path', 11);
  withProvider(faultAdapter, () => {
    assert.throws(
      () => resolveClipPathForBox(parseShape(), BOX, CTX),
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, 'kernel fault is a ValueCoreAdapterError');
        assert.equal(error.details.operation, 'resolveClipPath');
        return true;
      },
    );
  });
});

test('VC2 css-text: kernel fault from parseKeyframes propagates as ValueCoreAdapterError', () => {
  const faultAdapter = makeFaultAdapter('air_style_value_parse_keyframes', 11);
  withProvider(faultAdapter, () => {
    assert.throws(
      () => parseCssTextToRules('@keyframes spin { from { opacity: 0 } to { opacity: 1 } }'),
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, 'kernel fault is a ValueCoreAdapterError');
        assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.OOB);
        return true;
      },
    );
  });
});

test('VC2 clip-path: kernel adapter resolveClipPathString rethrows ValueCoreAdapterError when provider unbound', () => {
  const kernelAdapter = createClipPathKernelAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(null, () => {
    assert.throws(
      () => kernelAdapter.resolveClipPathString('polygon(0 0, 100% 0, 0 100%)', BOX, CTX),
      (error) => {
        assert.ok(error instanceof ValueCoreAdapterError, 'typed ValueCoreAdapterError');
        assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, 'code');
        assert.equal(error.details.reason, 'adapter-unbound', 'reason');
        return true;
      },
    );
    assert.equal(kernelAdapter.resolveClipPathString('none', BOX, CTX), null, 'none still resolves to null');
    assert.equal(kernelAdapter.resolveClipPathString('inherit', BOX, CTX), null, 'inherit still resolves to null');
  });
  assert.equal(kernelAdapter.resolveClipPathString('polygon(0 0)', BOX, CTX), null, 'non-adapter parse null still returns null');
});
