// M538: computed-style coverage for v2 properties that already have real
// StyleRecord v2 word slots. The kernel style resolver (kernel-only path, no
// JS engine fallback path) emits align-self / justify-self / align-content /
// justify-items (alignment enum words 69..72), order (kind 65 / i32 word 66),
// aspect-ratio (kind 73 / f32 word 74) and text-overflow (rev1 word 121).
// `getComputedStyle` must decode them from the 128-word v2 row and fall back
// to CSS initial values when a word is unset. Rows come from the committed
// dist unified core (`crates/audit-core/dist/audit_core.wasm`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  COMPUTED_STYLE_INITIAL_VALUES,
  COMPUTED_STYLE_PROPERTIES,
  createComputedStyleService,
} from '../../src/air-webhost/computed-style.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  STYLE_V2_KIND,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

let cachedCoreBytes = null;
function coreWasmBytes() {
  if (cachedCoreBytes === null) cachedCoreBytes = new Uint8Array(readFileSync(CORE_WASM_PATH));
  return cachedCoreBytes;
}

const ADDED_PROPERTIES = Object.freeze([
  'align-self',
  'justify-self',
  'align-content',
  'justify-items',
  'order',
  'aspect-ratio',
  'text-overflow',
]);

function makeService(css, bodyHtml) {
  const doc = buildDocumentFromHtml(
    `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`,
  );
  const baked = bakeCssTextsToPrecompiledTable([css]);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(coreWasmBytes()), {});
  const core = { exports: instance.exports, memory: instance.exports.memory };
  const facade = createStyleKernelResolver({ core, precompiledRules: baked.bytes });
  const resolver = createStyleKernelResolverView(facade);
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
  });
  return { doc, resolver, service, facade };
}

test('M538: the 7 v2-backed properties are listed and carry CSS initial values', () => {
  for (const prop of ADDED_PROPERTIES) {
    assert.ok(COMPUTED_STYLE_PROPERTIES.includes(prop), `${prop} listed in COMPUTED_STYLE_PROPERTIES`);
    assert.equal(
      typeof COMPUTED_STYLE_INITIAL_VALUES[prop],
      'string',
      `${prop} has an initial value`,
    );
  }
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES['align-self'], 'auto');
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES['justify-self'], 'auto');
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES['align-content'], 'normal');
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES['justify-items'], 'normal');
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES.order, '0');
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES['aspect-ratio'], 'auto');
  assert.equal(COMPUTED_STYLE_INITIAL_VALUES['text-overflow'], 'clip');
});

test('M538: kernel-emitted v2 rows decode authored values for all 7 properties', () => {
  const css = `
    html, body { margin: 0; }
    .styled {
      align-self: center;
      justify-self: end;
      align-content: space-between;
      justify-items: start;
      order: -3;
      aspect-ratio: 2;
      text-overflow: ellipsis;
    }
    .grid { display: grid; }
  `;
  const { doc, resolver, service, facade } = makeService(
    css,
    '<div id="styled" class="styled"></div><div id="grid" class="grid"></div><div id="plain"></div>',
  );
  try {
    const styled = doc.getElementById('styled');
    const snap = service.getComputedStyle(styled);
    const row = resolver.getStyleRecordV2(styled);
    assert.ok(row instanceof Uint32Array && row.length === 128, 'kernel emits a 128-word v2 row');
    assert.equal(row[STYLE_V2_WORD.ALIGN_SELF], 4, 'align-self center enum code');
    assert.equal(row[STYLE_V2_WORD.JUSTIFY_SELF], 7, 'justify-self end enum code');
    assert.equal(row[STYLE_V2_WORD.ALIGN_CONTENT], 10, 'align-content space-between enum code');
    assert.equal(row[STYLE_V2_WORD.JUSTIFY_ITEMS], 6, 'justify-items start enum code');
    assert.equal(row[STYLE_V2_WORD.ORDER_KIND], STYLE_V2_KIND.order.integer, 'order kind integer');
    assert.equal(row[STYLE_V2_WORD.ORDER_VALUE] | 0, -3, 'order signed i32 bits');
    assert.equal(row[STYLE_V2_WORD.ASPECT_RATIO_KIND], STYLE_V2_KIND.aspectRatio.ratio);
    assert.equal(row[STYLE_V2_WORD.ASPECT_RATIO_VALUE], 0x40000000, 'aspect-ratio 2 as f32 bits');
    assert.equal(row[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 2, 'text-overflow ellipsis rev1 code');

    assert.equal(snap.getPropertyValue('align-self'), 'center');
    assert.equal(snap.getPropertyValue('justify-self'), 'end');
    assert.equal(snap.getPropertyValue('align-content'), 'space-between');
    assert.equal(snap.getPropertyValue('justify-items'), 'start');
    assert.equal(snap.getPropertyValue('order'), '-3');
    assert.equal(snap.getPropertyValue('aspect-ratio'), '2');
    assert.equal(snap.getPropertyValue('text-overflow'), 'ellipsis');

    assert.equal(snap.alignSelf, 'center');
    assert.equal(snap.justifySelf, 'end');
    assert.equal(snap.alignContent, 'space-between');
    assert.equal(snap.justifyItems, 'start');
    assert.equal(snap.order, '-3');
    assert.equal(snap.aspectRatio, '2');
    assert.equal(snap.textOverflow, 'ellipsis');
    for (const prop of ADDED_PROPERTIES) {
      const camel = prop.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      assert.equal(snap.getPropertyValue(camel), snap.getPropertyValue(prop), `${camel} agrees with kebab`);
    }

    // A grid container fills its alignment words from the grid style defaults.
    const gridSnap = service.getComputedStyle(doc.getElementById('grid'));
    assert.equal(gridSnap.getPropertyValue('align-self'), 'auto');
    assert.equal(gridSnap.getPropertyValue('justify-items'), 'normal');
    assert.equal(gridSnap.getPropertyValue('justify-self'), 'auto');

    // An unstyled element returns the CSS initial values.
    const plainSnap = service.getComputedStyle(doc.getElementById('plain'));
    for (const prop of ADDED_PROPERTIES) {
      assert.equal(
        plainSnap.getPropertyValue(prop),
        COMPUTED_STYLE_INITIAL_VALUES[prop],
        `${prop} unset word reads CSS initial`,
      );
    }
    assert.equal(plainSnap.getPropertyValue('align-self'), 'auto');
    assert.equal(plainSnap.getPropertyValue('justify-self'), 'auto');
    assert.equal(plainSnap.getPropertyValue('align-content'), 'normal');
    assert.equal(plainSnap.getPropertyValue('justify-items'), 'normal');
    assert.equal(plainSnap.getPropertyValue('order'), '0');
    assert.equal(plainSnap.getPropertyValue('aspect-ratio'), 'auto');
    assert.equal(plainSnap.getPropertyValue('text-overflow'), 'clip');
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('M538: explicit zero/auto/clip values decode instead of falling back to defaults', () => {
  const css = `
    html, body { margin: 0; }
    .zero { order: 0; aspect-ratio: auto; text-overflow: clip; }
    .ratio { aspect-ratio: 16 / 9; order: 7; align-self: auto; justify-self: stretch; }
  `;
  const { doc, service, facade } = makeService(
    css,
    '<div id="zero" class="zero"></div><div id="ratio" class="ratio"></div>',
  );
  try {
    const zero = service.getComputedStyle(doc.getElementById('zero'));
    assert.equal(zero.getPropertyValue('order'), '0');
    assert.equal(zero.getPropertyValue('aspect-ratio'), 'auto');
    assert.equal(zero.getPropertyValue('text-overflow'), 'clip');

    const ratio = service.getComputedStyle(doc.getElementById('ratio'));
    assert.equal(ratio.getPropertyValue('order'), '7');
    assert.equal(ratio.getPropertyValue('aspect-ratio'), '1.777778', 'f32 ratio serializes with ~7 significant digits');
    assert.equal(ratio.getPropertyValue('align-self'), 'auto');
    assert.equal(ratio.getPropertyValue('justify-self'), 'stretch');
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('M538: rows without the added words fail closed to initial values (no v1 slots, no cascade)', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
  const zeroRow = new Uint32Array(128);
  zeroRow[0] = 1; // schema rev 1, all payload words unset
  const fakeResolver = {
    resolveNode: () => zeroRow,
    getStyleRecordV2: () => zeroRow,
    getStyleRecordV2SideTables: () => ({}),
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: fakeResolver,
  });
  try {
    const snap = service.getComputedStyle(doc.getElementById('x'));
    for (const prop of ADDED_PROPERTIES) {
      assert.equal(snap.getPropertyValue(prop), COMPUTED_STYLE_INITIAL_VALUES[prop], `${prop} unset`);
    }
  } finally {
    service.dispose();
  }
});
