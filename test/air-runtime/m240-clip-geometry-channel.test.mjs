// M240 render-plan clip geometry channel: resolvedClipPath / clipBox left the
// BoxExtras contract and ride the explicit normalized-style computed channel.
// - normalizeBoxExtras no longer emits the pair;
// - normalizeStyle (v2 context path) reads the pair from the raw extras
//   record the runtime clip-resolution provider stamps, keeping the symbolic
//   clipPath and clearing orphan geometry when no symbolic clip exists;
// - plain styles carry the pair explicitly via style.resolvedClipPath /
//   style.clipBox (explicit computed channel) and win over extras;
// - retired BoxExtras fields on extras are ignored by normalization.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { attachResolvedClipPath } from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  normalizeBoxExtras,
  normalizeStyle,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  validateBoxExtrasRecord,
  validateClipGeometryRecord,
} from '../../src/air-contracts/side-records.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});
const parseClipPath = (text, options) => valueCoreAdapter.parseClipPath(text, options);

const VP = { width: 400, height: 300 };

function el(className) {
  return {
    nodeId: 1,
    nodeType: 1,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function doc(child) {
  const root = {
    nodeId: 2,
    nodeType: 9,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [child],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  child.parentNode = root;
  return root;
}

function resolveClipped() {
  const node = el('clippy');
  const resolver = createKernelTestHarness([{
    selector: '.clippy',
    declarations: {
      width: '100px',
      height: '40px',
      'clip-path': 'polygon(0 0, 100% 0, 0 100%)',
    },
  }]);
  const root = doc(node);
  const res = resolver.resolveTree(root, { viewport: VP });
  assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
  return { resolver, node, res };
}

test('M240 normalizeBoxExtras drops resolvedClipPath/clipBox and strict-validates', () => {
  const symbolic = parseClipPath('polygon(0 0, 100% 0, 0 100%)');
  const box = { x: 0, y: 0, w: 100, h: 40 };
  const attached = attachResolvedClipPath({ clipPath: symbolic }, box, { fontSize: 16, rootFontSize: 16, viewport: VP });
  assert.ok(attached.resolvedClipPath && attached.clipBox, 'producer still stamps geometry');
  assert.equal(validateBoxExtrasRecord(attached, { strict: true }).ok, false, 'attached geometry is not a BoxExtras field');
  assert.deepEqual(validateClipGeometryRecord({ resolvedClipPath: attached.resolvedClipPath, clipBox: attached.clipBox }, { strict: true }), { ok: true, errors: [] });
  const normalized = normalizeBoxExtras(attached);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'resolvedClipPath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'clipBox'), false);
  assert.deepEqual(normalized.clipPath, symbolic);
  assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
});

test('M240 v2 record normalization reads the computed clip geometry pair from raw extras', () => {
  const { resolver, node } = resolveClipped();
  try {
    const words = resolver.getStyleRecordV2(node);
    assert.ok(words instanceof Uint32Array, 'kernel emits a StyleRecord v2 row');
    const v2 = { words, tables: resolver.getStyleRecordV2SideTables() };
    const extras = resolver.getComputedBox(node);
    assert.equal(extras.clipPath && extras.clipPath.type, 'polygon', 'kernel computed box carries the symbolic clip');
    const box = { x: 0, y: 0, w: 100, h: 40 };
    const attached = attachResolvedClipPath(extras, box, { fontSize: 16, rootFontSize: 16, viewport: VP });
    assert.ok(attached.resolvedClipPath, 'fixture geometry resolved');
    const style = normalizeStyle(null, null, attached, v2);
    assert.equal(style.clipPath && style.clipPath.type, 'polygon', 'symbolic clip stays on the normalized style');
    assert.deepEqual(style.resolvedClipPath, attached.resolvedClipPath, 'computed geometry reaches the normalized style');
    assert.deepEqual(style.clipBox, attached.clipBox, 'computed clip box reaches the normalized style');
    // Without the geometry the symbolic clip survives alone.
    const bare = normalizeStyle(null, null, extras, v2);
    assert.equal(bare.clipPath && bare.clipPath.type, 'polygon');
    assert.equal(bare.resolvedClipPath, null);
    assert.equal(bare.clipBox, null);
  } finally {
    resolver.dispose();
  }
});

test('M240 plain-style explicit computed clip channel wins and orphan geometry is cleared', () => {
  const symbolic = parseClipPath('circle(20px at 50% 50%)');
  const geometryRaw = { type: 'circle', center: { x: 40, y: 20 }, radius: 10 };
  const geometryExtra = { type: 'circle', center: { x: 10, y: 10 }, radius: 5 };
  const clipBox = { x: 0, y: 0, w: 80, h: 40 };
  const explicitStyle = normalizeStyle({
    clipPath: symbolic,
    resolvedClipPath: geometryRaw,
    clipBox,
  }, null, null);
  assert.deepEqual(explicitStyle.resolvedClipPath, geometryRaw, 'explicit style.resolvedClipPath is the computed channel');
  assert.deepEqual(explicitStyle.clipBox, clipBox);
  // Explicit computed geometry beats the raw extras channel.
  const withExtras = normalizeStyle({
    clipPath: symbolic,
    resolvedClipPath: geometryRaw,
    clipBox,
  }, null, {
    clipPath: symbolic,
    resolvedClipPath: geometryExtra,
    clipBox: { x: 0, y: 0, w: 99, h: 99 },
  });
  assert.deepEqual(withExtras.resolvedClipPath, geometryRaw);
  assert.deepEqual(withExtras.clipBox, clipBox);
  // Plain style without explicit geometry falls back to the raw extras channel.
  const fromExtras = normalizeStyle({ clipPath: symbolic }, null, { clipPath: symbolic, resolvedClipPath: geometryRaw, clipBox });
  assert.deepEqual(fromExtras.resolvedClipPath, geometryRaw);
  assert.deepEqual(fromExtras.clipBox, clipBox);
  // Orphan geometry (no symbolic clip) is cleared in both paths.
  const orphanExplicit = normalizeStyle({ resolvedClipPath: geometryRaw, clipBox }, null, null);
  assert.equal(orphanExplicit.clipPath, null);
  assert.equal(orphanExplicit.resolvedClipPath, null);
  assert.equal(orphanExplicit.clipBox, null);
  const orphanExtras = normalizeStyle(null, null, { resolvedClipPath: geometryRaw, clipBox });
  assert.equal(orphanExtras.clipPath, null);
  assert.equal(orphanExtras.resolvedClipPath, null);
  assert.equal(orphanExtras.clipBox, null);
});

test('M240 retired BoxExtras fields in extras are ignored by normalization', () => {
  const symbolic = parseClipPath('polygon(0 0, 100% 0, 0 100%)');
  const geometry = { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }] };
  const clipBox = { x: 0, y: 0, w: 100, h: 40 };
  const style = normalizeStyle(null, null, {
    clipPath: symbolic,
    resolvedClipPath: geometry,
    clipBox,
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '2px 4px',
    captionSide: 'bottom',
    emptyCells: 'hide',
    backgroundSize: 'cover',
    backgroundPosition: 'center top',
  });
  assert.deepEqual(style.clipPath, symbolic);
  assert.deepEqual(style.resolvedClipPath, geometry);
  assert.deepEqual(style.clipBox, clipBox);
  for (const field of ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition']) {
    assert.equal(Object.prototype.hasOwnProperty.call(style, field), false, `${field} is not a normalized style field`);
  }
});
