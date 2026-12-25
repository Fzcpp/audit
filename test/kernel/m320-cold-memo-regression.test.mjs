// M320 regression: cold-mount style memo + shapeText memo + normalized-bundle
// sniff fast paths must be bit-identical to the canonical paths, and the
// negative controls must keep the exact error contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_STATUS_OK,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  encodeStyleRecord,
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeTextBundle,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { findSystemFontPath, readFontShaperWasm } from '../mountir-kernel/helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function readWasm() {
  return readFileSync(WASM_PATH);
}

async function freshSession() {
  const instance = await WebAssembly.instantiate(readWasm());
  return createAuditKernelSessionSync(instance.instance.exports);
}

test('M320: repeated equal-content styles register once and encode byte-identical records', async () => {
  const session = await freshSession();
  try {
    // 241-node shape: many distinct objects with equal content (bridge output).
    const proto = { position: 'absolute', left: '10px', top: '20px', width: '100px', height: '40px', fontSize: '14px', fontFamily: 'Arial' };
    const variants = [];
    for (let i = 0; i < 40; i += 1) variants.push({ ...proto });
    const other = { position: 'absolute', left: '10px', top: '20px', width: '100px', height: '41px', fontSize: '14px', fontFamily: 'Arial' };
    let firstId = null;
    let seen = 0;
    for (const v of variants) {
      const r = session._registerStyle(v);
      if (firstId === null) firstId = r.id;
      assert.equal(r.id, firstId, 'equal-content style must reuse the registered id');
      if (seen > 0) assert.equal(r.isNew, false, 'repeat registrations must report isNew=false');
      seen += 1;
    }
    const rOther = session._registerStyle(other);
    assert.notEqual(rOther.id, firstId);
    assert.equal(session._stylesById.size, 3, 'default + proto + other');
    // byte identity vs canonical encoder
    const bytes = session._styleRecordBytes(firstId);
    assert.deepEqual(Array.from(bytes), Array.from(encodeStyleRecord(session._stylesById.get(firstId))));
    assert.equal(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2, true), computeFontMetricsId(session._stylesById.get(firstId)));
    // memo hit must not recompute font metrics ids
    const computesBefore = session._cacheStats.fontMetricsIdComputes;
    session._registerStyle({ ...proto });
    assert.equal(session._cacheStats.fontMetricsIdComputes, computesBefore);
  } finally {
    session.disposeAll();
  }
});

test('M320: style memo key is exact -- near-miss styles never collide', async () => {
  const session = await freshSession();
  try {
    const base = { width: '10px', fontSize: '14px', fontWeight: '400', letterSpacing: '0px' };
    const idBase = session._registerStyle({ ...base }).id;
    const nearMisses = [
      { ...base, letterSpacing: '0.1px' },
      { ...base, fontWeight: '401' },
      { ...base, width: '10.0px' },
      { ...base, fontSize: '14' },
      { ...base, extra: 'x' },
      { width: '10px' },
    ];
    for (const nm of nearMisses) {
      const r = session._registerStyle(nm);
      const canonical = encodeStyleRecord(session._stylesById.get(r.id));
      const fast = session._styleRecordBytes(r.id);
      assert.deepEqual(Array.from(fast), Array.from(canonical), `near-miss style record drift: ${JSON.stringify(nm)}`);
    }
    // undefined-valued field must memo-hit the base (normalizeStyle drops it)
    const withUndef = session._registerStyle({ ...base, fontStyle: undefined });
    assert.equal(withUndef.id, idBase);
    // key insertion order must not matter
    const reordered = {};
    for (const k of Object.keys(base).reverse()) reordered[k] = base[k];
    assert.equal(session._registerStyle(reordered).id, idBase);
  } finally {
    session.disposeAll();
  }
});

test('M320: style memo preserves the exact error contract for invalid styles', async () => {
  const session = await freshSession();
  try {
    const badStyles = [
      { width: { nested: 1 } },
      { width: [1, 2] },
      { width: () => 1 },
      { width: Symbol('s') },
      { width: 10n },
      { fontSize: NaN },
      { fontSize: Infinity },

    ];
    for (const bad of badStyles) {
      assert.throws(() => session._registerStyle(bad), (err) => err && typeof err.message === 'string');
    }
    // -0 is canonicalized to 0 by normalizeStyle (valid, registers).
    const negZero = session._registerStyle({ fontSize: -0 });
    assert.deepEqual(negZero.style, { fontSize: 0 });
    // non-object inputs go through the canonical normalizeStyle path; only
    // assert the ones that actually throw there (42/'x' fail normalizeStyle's
    // plain-object check; null/undefined register the default style).
    assert.throws(() => session._registerStyle(42));
    assert.throws(() => session._registerStyle('x'));
    // after errors, a valid style still registers
    const ok = session._registerStyle({ width: '5px' });
    assert.ok(Number.isInteger(ok.id) && ok.id > 0);
  } finally {
    session.disposeAll();
  }
});

test('M320: sniff fast path -- provider bundles normalize byte-identically', async (t) => {
  const syn = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const cases = [
    syn.textBundle('2:00', { fontSize: 20, lineHeight: 24 }),
    syn.textBundle('', { fontSize: 20 }),
    syn.textBundle('hello world', { fontSize: 16 }),
  ];
  const fontPath = findSystemFontPath();
  if (fontPath) {
    const tp = await createFontShaperTextProvider({ fontBytes: readFileSync(fontPath), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 });
    cases.push(tp.textBundle('2:00', { fontSize: 24 }));
    cases.push(tp.textBundle('WWW', { fontSize: 12, lineHeight: 20 }));
    cases.push(tp.textBundle('', { fontSize: 24 }));
  } else {
    t.diagnostic('no system font found; synthetic-only sniff cases');
  }
  for (const b of cases) {
    assert.equal(isAlreadyNormalizedBundleForMount(b), true, `provider bundle must sniff true: ${JSON.stringify(b.text)}`);
    const norm = normalizeTextBundle(b);
    assert.deepEqual(Array.from(encodeTextBundle(norm)), Array.from(encodeTextBundle(b)), 'fast-path bytes must equal canonical bytes');
    assert.equal(textBundleContentKey(norm), textBundleContentKey(b), 'fast-path content key must equal canonical key');
  }
});

test('M320: sniff rejects every non-canonical defect (negative control)', async () => {
  const syn = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const base = syn.textBundle('hi', { fontSize: 16 });
  const defects = [
    ['non-f32 width', (b) => { b.textMetrics.width = 0.1; }],
    ['-0 ascent', (b) => { b.textMetrics.ascent = -0; }],
    ['NaN descent', (b) => { b.inline[0].descent = NaN; }],
    ['string width', (b) => { b.textMetrics.width = '12'; }],
    ['missing xHeight', (b) => { delete b.textMetrics.xHeight; }],
    ['null textMetrics.width', (b) => { b.textMetrics.width = null; }],
    ['Infinity fontMetrics', (b) => { b.fontMetrics.ascent = Infinity; }],
    ['metricsRev -1', (b) => { b.metricsRev = -1; }],
    ['metricsRev float', (b) => { b.metricsRev = 1.5; }],
    ['inline kind bad', (b) => { b.inline[0].kind = 'weird'; }],
    ['advanceOnly string', (b) => { b.inline[0].advanceOnly = 'true'; }],
    ['advanceOnly missing', (b) => { delete b.inline[0].advanceOnly; b.inline[0].firstLine = null; }],
    ['textOffset negative', (b) => { b.inline[0].textOffset = -1; }],
    ['advances -0', (b) => { b.inline[0].advances = [1, -0]; }],
    ['element bad id', (b) => { b.inline = [{ kind: 'element', nodeId: 0 }]; }],
    ['firstLine string', (b) => { b.inline[0].firstLine = 'x'; }],
    ['bundle.text num', (b) => { b.text = 5; }],
    ['missing fontMetrics', (b) => { delete b.fontMetrics; }],
    ['missing textMetrics', (b) => { delete b.textMetrics; }],
    ['normalLineHeight string', (b) => { b.inline[0].normalLineHeight = '20px'; }],
    ['non-array inline', (b) => { b.inline = {}; }],
  ];
  for (const [label, mut] of defects) {
    const b = structuredClone(base);
    mut(b);
    assert.equal(isAlreadyNormalizedBundleForMount(b), false, `defect must not sniff true: ${label}`);
    // canonical behavior preserved: either throws, or encodes stably.
    let norm;
    try {
      norm = normalizeTextBundle(b);
    } catch {
      continue; // canonical error contract kept
    }
    assert.deepEqual(
      Array.from(encodeTextBundle(norm)),
      Array.from(encodeTextBundle(normalizeTextBundle(structuredClone(b)))),
      `defect ${label}: canonical encode must be stable`,
    );
  }
});

test('M320: mountTree with equal-content styles and provider bundles is box-stable across sessions', async () => {
  const syn = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const textBundle = syn.textBundle('12:34', { fontSize: 24 });
  const styleA = { display: 'block', width: '200px', height: '60px', fontSize: '24px' };
  const descriptor = {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: styleA },
      { key: 'a', parentKey: 'root', tag: 'span', style: { ...styleA }, textBundle },
      { key: 'b', parentKey: 'root', tag: 'span', style: { ...styleA }, textBundle: structuredClone(textBundle) },
      { key: 'c', parentKey: 'root', tag: 'span', style: { ...styleA }, text: '12:34', advances: [12, 6, 12, 12] },
    ],
  };
  const s1 = await freshSession();
  const s2 = await freshSession();
  try {
    const r1 = s1.mountTree('t', structuredClone(descriptor));
    const r2 = s2.mountTree('t', structuredClone(descriptor));
    assert.equal(r1.status, AUDIT_STATUS_OK);
    assert.equal(r2.status, AUDIT_STATUS_OK);
    assert.deepEqual(Array.from(r1.boxesSoA.raw), Array.from(r2.boxesSoA.raw), 'cross-session boxes must match bit-for-bit');
    const rec = s1._trees.get('t');
    assert.equal(rec.nodes.get('a').styleId, rec.nodes.get('b').styleId);
    assert.equal(rec.nodes.get('a').textRef, rec.nodes.get('b').textRef);
    // aux bytes: a/b/c bundle slices must be identical
    const aux = s1._auxScratch.subarray(0, s1._auxLength);
    const bundleBytes = encodeTextBundle(textBundle);
    const countOccurrences = (hay, needle) => {
      let n = 0;
      outer: for (let i = 0; i + needle.length <= hay.length; i += 1) {
        for (let j = 0; j < needle.length; j += 1) {
          if (hay[i + j] !== needle[j]) continue outer;
        }
        n += 1;
      }
      return n;
    };
    assert.equal(countOccurrences(aux, bundleBytes), 2, 'explicit-bundle nodes a/b carry identical bundle bytes; node c (raw text+advances) builds its own bundle in session');
  } finally {
    s1.disposeAll();
    s2.disposeAll();
  }
});

test('M320: failed-mount rollback purges raw-content memo (no dead style ids)', async () => {
  const session = await freshSession();
  try {
    const desc = {
      viewport: { width: 200, height: 200, dpr: 1 },
      nodes: [
        { key: 'a', tag: 'div', style: { width: '50px', height: '20px', fontFamily: 'RollbackFont', fontSize: '13px' } },
        { key: 'b', parentKey: 'a', tag: 'div', style: { width: '50px', height: '20px', fontFamily: 'RollbackFont', fontSize: '13px' } },
      ],
    };
    const api = session.exports;
    session.exports = { ...api, audit_step: () => 2 };
    let failed;
    try {
      failed = session.mountTree('fail', structuredClone(desc));
    } finally {
      session.exports = api;
    }
    assert.equal(failed.status, 2);
    assert.equal(session._stylesById.has(2), false, 'rolled-back style id must be gone');
    const ok = session.mountTree('ok', structuredClone(desc));
    assert.equal(ok.status, AUDIT_STATUS_OK, 'remount after rollback must succeed (no dead memo id)');
    assert.equal(ok.boxCount, 2);
    const rec = session._trees.get('ok');
    assert.ok(session._stylesById.has(rec.nodes.get('a').styleId), 'remounted style id must be live');
    assert.equal(rec.nodes.get('a').styleId, rec.nodes.get('b').styleId);
  } finally {
    session.disposeAll();
  }
});
