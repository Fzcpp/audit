import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createResultSoA, readResultToSoA } from '../../src/lk2/result.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const OWN_WASM_PATH = path.resolve(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findBaselineRoot() {
  const candidates = [];
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(process.env.AUDIT_TYPORA_ROOT));
  candidates.push(path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'));
  candidates.push(path.resolve(AUDIT_DIR, '..', '..', 'typora-wt-audit'));
  let dir = AUDIT_DIR;
  for (let i = 0; i < 12; i += 1) {
    candidates.push(path.join(dir, 'typora-wt-audit'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (isFile(path.join(candidate, 'layout-kernel', 'dist', 'layout_kernel.wasm'))) return candidate;
  }
  return null;
}

function mkTextBundle(text, advances, overrides = {}) {
  const width = advances.reduce((a, b) => a + b, 0);
  return {
    text,
    inline: [{
      kind: 'text',
      width,
      ascent: 14,
      descent: 4,
      normalLineHeight: 20,
      trimWidth: width,
      strutAscent: 14,
      text,
      textOffset: 0,
      advances,
      lineAscent: 14,
      lineBoxHeight: 20,
      advanceOnly: false,
      naturalLineHeight: 20,
      ...overrides,
    }],
    textMetrics: {
      width, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20,
    },
    fontMetrics: {
      ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20,
      primaryNormalLineHeight: 20, primaryLineAscent: 14,
    },
    metricsRev: 1,
  };
}

export function buildScenarios() {
  return [
    {
      name: 'block-nesting-padding-margin',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'block', width: '400px', height: '260px', padding: '10px', margin: '15px', borderTopWidth: '2px', borderLeftWidth: '2px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { display: 'block', width: '50%', height: '40px', marginBottom: '10px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { display: 'block', width: '120px', height: '30px', marginLeft: '8px' } },
      ],
    },
    {
      name: 'flex-row-justify-align-gap',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'flex', width: '500px', height: '120px', columnGap: '12px', justifyContent: 'space-between', alignItems: 'center', padding: '5px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { width: '80px', height: '30px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { width: '100px', height: '60px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { width: '60px', height: '40px' } },
      ],
    },
    {
      name: 'flex-column-align-gap',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'flex', flexDirection: 'column', width: '300px', height: '300px', rowGap: '15px', alignItems: 'flex-end' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { width: '80px', height: '30px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { width: '140px', height: '50px' } },
      ],
    },
    {
      name: 'flex-wrap-multi-line',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'flex', flexWrap: 'wrap', width: '300px', columnGap: '10px', rowGap: '6px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { width: '90px', height: '30px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { width: '120px', height: '40px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { width: '80px', height: '25px' } },
        { id: 5, parentId: 1, order: 3, tag: 'div', style: { width: '110px', height: '35px' } },
      ],
    },
    {
      name: 'flex-grow-shrink',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'flex', width: '400px', height: '60px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { width: '100px', flexGrow: '1', height: '50px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { width: '150px', flexGrow: '2', height: '50px' } },
      ],
    },
    {
      name: 'grid-template-fr-three-columns',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'grid', width: '600px', gridTemplateColumns: '1fr 2fr 100px', columnGap: '10px', rowGap: '8px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { height: '30px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { height: '40px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { height: '25px' } },
        { id: 5, parentId: 1, order: 3, tag: 'div', style: { height: '35px' } },
      ],
    },
    {
      name: 'grid-column-span',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'grid', width: '300px', gridTemplateColumns: '100px 100px 100px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { gridColumn: 'span 2', height: '40px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { height: '40px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { gridColumn: '2 / 4', height: '30px' } },
      ],
    },
    {
      name: 'position-relative-absolute',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { position: 'relative', width: '400px', height: '300px', padding: '20px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { position: 'relative', left: '15px', top: '10px', width: '100px', height: '50px' } },
        { id: 3, parentId: 1, order: 1, tag: 'div', style: { position: 'absolute', left: '30px', top: '40px', width: '80px', height: '60px' } },
        { id: 4, parentId: 1, order: 2, tag: 'div', style: { position: 'absolute', right: '20px', bottom: '25px', width: '50px', height: '50px' } },
      ],
    },
    {
      name: 'text-wrap-with-advances',
      viewport: { width: 400, height: 400, dpr: 1 },
      nodes: [
        {
          id: 1,
          parentId: null,
          order: 0,
          tag: 'div',
          style: { display: 'block', width: '120px', fontSize: '14px', lineHeight: '20px' },
          textBundle: mkTextBundle('hello world abc def ghi', [8, 8, 8, 8, 8, 6, 8, 8, 8, 8, 8, 6, 8, 8, 8, 6, 8, 8, 8]),
        },
      ],
    },
    {
      name: 'percent-border-box',
      viewport: { width: 800, height: 600, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { width: '80%', height: '200px', boxSizing: 'border-box', padding: '10px', borderTopWidth: '5px', borderLeftWidth: '5px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { width: '50%', height: '50%', boxSizing: 'border-box', padding: '4px' } },
      ],
    },
    {
      name: 'inline-block-siblings',
      viewport: { width: 500, height: 400, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { display: 'block', width: '300px', fontSize: '14px' } },
        { id: 2, parentId: 1, order: 0, tag: 'span', style: { display: 'inline-block', width: '60px', height: '20px' } },
        { id: 3, parentId: 1, order: 1, tag: 'span', style: { display: 'inline-block', width: '90px', height: '24px' } },
      ],
    },
    {
      name: 'multicol-container',
      viewport: { width: 600, height: 400, dpr: 1 },
      nodes: [
        { id: 1, parentId: null, order: 0, tag: 'div', style: { columnCount: '3', columnGap: '20px', width: '300px' } },
        { id: 2, parentId: 1, order: 0, tag: 'div', style: { height: '80px' } },
      ],
    },
  ];
}

// M1505 (CSS 2.1 §10.8.1) intentionally upgrades the inline strut formula:
// strut ascent = (lineHeight - fontSize) / 2 + 0.8 * fontSize,
// strut descent = lineHeight - strut ascent.
// The locked typora baseline wasm predates M1505 and uses the old 0.8/0.2 split.
// `inline-block-siblings` has no font metrics: the parent 14px font with normal
// line-height 1.2em = 16.8px yields strut ascent 12.6 / descent 4.2. The two
// empty inline-block baselines are their bottom margin edges (20px and 24px),
// so the shared line baseline has ascent max(12.6, 20, 24) = 24 and descent
// max(4.2, 0, 0) = 4.2 -> root auto height = 24 + 4.2 = 28.2px. The old baseline
// wasm used descent 0.2 * 16.8 = 3.36 -> height 27.36px (0.84px lower).
// These frozen rects are the authoritative M1505 expectations for that scenario;
// every other box and all other scenarios keep the <= 0.05px baseline comparison.
const M1505_EXPECTED_RECTS = Object.freeze({
  'inline-block-siblings': Object.freeze({
    1: Object.freeze([0, 0, 300, 28.2]),
  }),
});

function toLk2FullPayload(treeKey, scenario) {
  const styles = new Map();
  const texts = new Map();
  const nodes = [];
  for (const n of scenario.nodes) {
    styles.set(n.id, n.style);
    const textId = n.textBundle ? (texts.size + 1) : 1;
    if (n.textBundle) texts.set(textId, n.textBundle);
    else if (!texts.has(1)) texts.set(1, { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 });
    nodes.push({
      id: n.id,
      parentId: n.parentId,
      order: n.order,
      styleId: n.id,
      textRef: n.textBundle ? textId : 1,
      tag: n.tag || 'div',
    });
  }
  return {
    treeKey,
    viewport: scenario.viewport,
    flags: 0x06,
    styles: Array.from(styles, ([id, style]) => ({ id, style })),
    texts: Array.from(texts, ([id, bundle]) => ({ id, bundle })),
    nodes,
  };
}

function toAuditDescriptor(scenario) {
  return {
    viewport: scenario.viewport,
    nodes: scenario.nodes.map((n) => ({
      key: `k${n.id}`,
      id: n.id,
      parentKey: n.parentId === null ? null : `k${n.parentId}`,
      order: n.order,
      tag: n.tag || 'div',
      style: n.style,
      textBundle: n.textBundle,
    })),
  };
}

function maxRectDiff(mapA, mapB) {
  let maxErr = 0;
  for (const [id, rectA] of mapA) {
    const rectB = mapB.get(id);
    if (!rectB) return { maxErr: Infinity, missingId: id };
    for (let j = 0; j < 4; j += 1) {
      maxErr = Math.max(maxErr, Math.abs(rectA[j] - rectB[j]));
    }
  }
  return { maxErr, missingId: null };
}

test('12 layout scenarios match locked baseline wasm (with documented M1505 expected rects) within <= 0.05px per box, plus negative control', async (t) => {
  const baselineRoot = findBaselineRoot();
  if (!baselineRoot) {
    t.skip('external read-only baseline wasm not found (set AUDIT_TYPORA_ROOT)');
    return;
  }
  const baselineWasmBytes = readFileSync(path.join(baselineRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
  const auditWasmBytes = readFileSync(OWN_WASM_PATH);
  const audit = await createAuditKernelSession(auditWasmBytes);

  const scenarios = buildScenarios();
  assert.ok(scenarios.length >= 10);
  const scenarioMaxErrors = [];
  let overallMax = 0;

  for (let i = 0; i < scenarios.length; i += 1) {
    const scenario = scenarios[i];
    const lk2 = await createLk2SessionFromWasm(baselineWasmBytes, { capacity: 64, treeKeys: [`scene:${i}`] });
    const fullSummary = lk2.sendFull(toLk2FullPayload(`scene:${i}`, scenario));
    assert.equal(fullSummary.status, 0, `${scenario.name}: baseline sendFull failed`);

    const baselineMap = new Map();
    for (let slot = 0; slot < lk2.soa.boxIds.length; slot += 1) {
      if (lk2.soa.boxDirtyStamp[slot] === lk2.soa.frameStamp && lk2.soa.boxIds[slot] !== 0) {
        const id = lk2.soa.boxIds[slot];
        baselineMap.set(id, Array.from(lk2.soa.boxRect.slice(slot * 4, slot * 4 + 4)));
      }
    }

    const treeKey = `audit:${i}`;
    const res = audit.mountTree(treeKey, toAuditDescriptor(scenario));
    assert.equal(res.status, 0, `${scenario.name}: audit mountTree status=${res.status}`);
    assert.equal(res.boxCount, fullSummary.boxCount, `${scenario.name}: boxCount mismatch`);

    const auditMap = new Map();
    for (let b = 0; b < res.boxCount; b += 1) {
      const externalKey = String(res.boxesSoA.nodeKeys[b]);
      const id = Number(externalKey.slice(1));
      auditMap.set(id, [
        res.boxesSoA.x[b],
        res.boxesSoA.y[b],
        res.boxesSoA.w[b],
        res.boxesSoA.h[b],
      ]);
    }

    const expectedOverrides = M1505_EXPECTED_RECTS[scenario.name] || null;
    let maxErr = 0;
    let missingId = null;
    let overridesChecked = 0;
    for (const [id, baseRect] of baselineMap) {
      const auditRect = auditMap.get(id);
      if (!auditRect) { missingId = id; break; }
      const expectedRect = expectedOverrides && expectedOverrides[id] ? expectedOverrides[id] : baseRect;
      if (expectedOverrides && expectedOverrides[id]) overridesChecked += 1;
      for (let j = 0; j < 4; j += 1) {
        maxErr = Math.max(maxErr, Math.abs(auditRect[j] - expectedRect[j]));
      }
    }
    assert.equal(missingId, null, `${scenario.name}: missing node ${missingId}`);
    if (expectedOverrides) {
      const expectedIds = Object.keys(expectedOverrides).map(Number);
      assert.equal(overridesChecked, expectedIds.length, `${scenario.name}: M1505 expected rects must all be evaluated`);
      for (const id of expectedIds) {
        assert.ok(auditMap.has(id), `${scenario.name}: missing override node ${id}`);
        const baseRect = baselineMap.get(id);
        const frozen = expectedOverrides[id];
        const baselineDiff = Math.max(...frozen.map((value, j) => Math.abs(value - baseRect[j])));
        assert.ok(
          baselineDiff > 0.05,
          `${scenario.name}: node ${id} M1505 expectation must intentionally differ from pre-M1505 baseline (diff ${baselineDiff}px)`,
        );
      }
    }
    scenarioMaxErrors.push({ name: scenario.name, boxCount: res.boxCount, maxErrorPx: maxErr });
    overallMax = Math.max(overallMax, maxErr);
    assert.ok(maxErr <= 0.05, `${scenario.name}: max error ${maxErr}px exceeds 0.05px`);

    audit.dispose(treeKey);
  }

  t.diagnostic(`scenario max errors: ${scenarioMaxErrors.map((s) => `${s.name}=${s.maxErrorPx.toFixed(6)}px`).join(', ')} (overall=${overallMax.toFixed(6)}px)`);

  // Negative control: mutate a child's width by +30px and verify comparison detects it.
  {
    const scenario = scenarios[1];
    const lk2 = await createLk2SessionFromWasm(baselineWasmBytes, { capacity: 64, treeKeys: ['neg:0'] });
    lk2.sendFull(toLk2FullPayload('neg:0', scenario));
    const baselineMap = new Map();
    for (let slot = 0; slot < lk2.soa.boxIds.length; slot += 1) {
      if (lk2.soa.boxDirtyStamp[slot] === lk2.soa.frameStamp && lk2.soa.boxIds[slot] !== 0) {
        baselineMap.set(lk2.soa.boxIds[slot], Array.from(lk2.soa.boxRect.slice(slot * 4, slot * 4 + 4)));
      }
    }
    const mutated = JSON.parse(JSON.stringify(toAuditDescriptor(scenario)));
    mutated.nodes[1].style.width = `${parseFloat(mutated.nodes[1].style.width) + 30}px`;
    const res = audit.mountTree('neg-audit', mutated);
    assert.equal(res.status, 0);
    const mutatedMap = new Map();
    for (let b = 0; b < res.boxCount; b += 1) {
      const id = Number(String(res.boxesSoA.nodeKeys[b]).slice(1));
      mutatedMap.set(id, [res.boxesSoA.x[b], res.boxesSoA.y[b], res.boxesSoA.w[b], res.boxesSoA.h[b]]);
    }
    const diff = maxRectDiff(baselineMap, mutatedMap);
    assert.ok(diff.maxErr >= 29.9, `negative control expected ~30px diff, got ${diff.maxErr}`);
    audit.dispose('neg-audit');
  }
});

test('microbenchmark: LKO2 DataView decode into SoA vs direct shared Float32Array read', async (t) => {
  const baselineRoot = findBaselineRoot();
  const ownWasm = readFileSync(OWN_WASM_PATH);
  const audit = await createAuditKernelSession(ownWasm);

  const boxCountTarget = 1000;
  const nodes = [{ key: 'root', style: { display: 'block', width: '900px', height: '40px' } }];
  const aStyles = [];
  for (let i = 1; i <= boxCountTarget; i += 1) {
    nodes.push({ key: `n${i}`, parentKey: 'root', order: i - 1, style: { display: 'block', width: `${200 + (i % 100)}px`, height: '18px' } });
    aStyles.push({ display: 'block', width: `${200 + (i % 100)}px`, height: '18px' });
  }
  const mounted = audit.mountTree('bench-audit', { viewport: { width: 1000, height: 800, dpr: 1 }, nodes });
  assert.equal(mounted.status, 0);
  assert.equal(mounted.boxCount, boxCountTarget + 1);

  let lk2DecodeMs = null;
  let boxesForBaseline = 0;
  if (baselineRoot) {
    const baselineWasm = readFileSync(path.join(baselineRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
    const lk2 = await createLk2SessionFromWasm(baselineWasm, { capacity: boxCountTarget + 64, treeKeys: ['bench:lk2'] });
    const lk2Nodes = nodes.map((n, idx) => ({
      id: idx + 1,
      parentId: idx === 0 ? null : 1,
      order: idx === 0 ? 0 : idx - 1,
      styleId: idx + 1,
      textRef: 1,
      tag: 'div',
    }));
    const styles = nodes.map((n, idx) => ({ id: idx + 1, style: n.style }));
    lk2.sendFull({
      treeKey: 'bench:lk2',
      viewport: { width: 1000, height: 800, dpr: 1 },
      flags: 0x06,
      styles,
      texts: [{ id: 1, bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 } }],
      nodes: lk2Nodes,
    });

    const api = lk2.exports;
    const { buildFullFrame } = await import('../../src/lk2/frame.mjs');
    const frame = buildFullFrame({
      treeKey: 'bench:raw',
      viewport: { width: 1000, height: 800, dpr: 1 },
      flags: 0x06,
      styles,
      texts: [{ id: 1, bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 } }],
      nodes: lk2Nodes,
    });
    const framePtr = api.alloc(frame.byteLength);
    new Uint8Array(api.memory.buffer, framePtr, frame.byteLength).set(frame);
    const outLen = api.kernel_step(framePtr, frame.byteLength);
    assert.ok(outLen > 0);
    boxesForBaseline = boxCountTarget + 1;

    const targetSoa = createResultSoA({ capacity: boxesForBaseline + 16, lineCapacity: boxesForBaseline * 2 + 16 });
    const iterations = 300;
    for (let i = 0; i < 30; i += 1) readResultToSoA(api.result_ptr(), outLen, targetSoa, { memory: api.memory });
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      readResultToSoA(api.result_ptr(), outLen, targetSoa, { memory: api.memory });
    }
    lk2DecodeMs = (performance.now() - t0) / iterations;
  }

  const iterations = 2000;
  const directCopyTimes = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    const n = audit.exports.audit_box_count() >>> 0;
    const stride = audit.exports.audit_output_stride() >>> 0;
    const src = new Float32Array(audit.exports.memory.buffer, audit.exports.audit_output_ptr() >>> 0, n * stride);
    const dst = new Float32Array(n * stride);
    dst.set(src);
    directCopyTimes.push(performance.now() - t0);
  }
  directCopyTimes.sort((a, b) => a - b);
  const directCopyMean = directCopyTimes.reduce((a, b) => a + b, 0) / directCopyTimes.length;
  const directCopyP50 = directCopyTimes[Math.floor(directCopyTimes.length / 2)];

  t.diagnostic(
    `SoA read/copy microbench (boxes=${mounted.boxCount}): `
      + `LKO2 readResultToSoA mean=${lk2DecodeMs === null ? 'n/a' : lk2DecodeMs.toFixed(4)}ms (baseline boxes=${boxesForBaseline}); `
      + `audit shared Float32Array -> TypedArray.set mean=${directCopyMean.toFixed(4)}ms, p50=${directCopyP50.toFixed(4)}ms`
      + (lk2DecodeMs !== null ? `; speedup=${(lk2DecodeMs / Math.max(directCopyMean, 1e-6)).toFixed(1)}x` : ''),
  );

  audit.dispose('bench-audit');
  assert.ok(existsSync(OWN_WASM_PATH));
  assert.ok(directCopyMean >= 0);
});

test('incremental updateDelta sequences match baseline LK2 sendDelta within <= 0.05px', async (t) => {
  const baselineRoot = findBaselineRoot();
  if (!baselineRoot) {
    t.skip('external read-only baseline wasm not found (set AUDIT_TYPORA_ROOT)');
    return;
  }
  const baselineWasmBytes = readFileSync(path.join(baselineRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
  const audit = await createAuditKernelSession(readFileSync(OWN_WASM_PATH));

  const baseTree = {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 'root', id: 1, parentId: null, tag: 'div', style: { display: 'flex', width: '500px', columnGap: '10px', flexWrap: 'wrap', padding: '10px' }, style: { display: 'flex', width: '500px', columnGap: '10px', flexWrap: 'wrap', padding: '10px' } },
      { key: 'a', id: 2, parentId: 1, tag: 'div', style: { width: '80px', height: '30px' } },
      { key: 'b', id: 3, parentId: 1, tag: 'div', style: { width: '120px', height: '40px' } },
      { key: 'c', id: 4, parentId: 1, tag: 'div', style: { width: '60px', height: '20px' } },
    ],
  };
  const treeKey = 'delta-cmp';
  const m0 = audit.mountTree(treeKey, { viewport: baseTree.viewport, nodes: baseTree.nodes.map((n) => ({ ...n })) });
  assert.equal(m0.status, 0);

  const lk2 = await createLk2SessionFromWasm(baselineWasmBytes, { capacity: 64, treeKeys: ['lk2-delta'] });
  const styleMap = new Map();
  for (const n of baseTree.nodes) styleMap.set(n.id, n.style);
  const full0 = lk2.sendFull({
    treeKey: 'lk2-delta',
    viewport: baseTree.viewport,
    flags: 0x06,
    styles: Array.from(styleMap, ([id, style]) => ({ id, style })),
    texts: [{ id: 1, bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 } }],
    nodes: baseTree.nodes.map((n) => ({ id: n.id, parentId: n.parentId, order: n.order ?? 0, styleId: n.id, textRef: 1, tag: n.tag })),
  });
  assert.equal(full0.status, 0);

  let liveBaseRects = new Map();
  for (let slot = 0; slot < lk2.soa.boxIds.length; slot += 1) {
    if (lk2.soa.boxDirtyStamp[slot] === lk2.soa.frameStamp && lk2.soa.boxIds[slot] !== 0) {
      liveBaseRects.set(lk2.soa.boxIds[slot], Array.from(lk2.soa.boxRect.slice(slot * 4, slot * 4 + 4)));
    }
  }

  const steps = [
    {
      auditPatch: { nodes: [{ key: 'b', style: { width: '190px', height: '40px' } }] },
      lk2Ops: [
        { op: 'UpsertStyle', styleId: 99, style: { width: '190px', height: '40px' } },
        { op: 'SetStyle', nodeId: 3, styleId: 99 },
      ],
    },
    {
      auditPatch: { ops: [{ op: 'InsertNode', record: { key: 'd', parentKey: 'root', order: 3, tag: 'div', style: { width: '50px', height: '25px' } } }] },
      lk2Ops: [
        { op: 'UpsertStyle', styleId: 100, style: { width: '50px', height: '25px' } },
        { op: 'InsertNode', record: { id: 5, parentId: 1, order: 3, styleId: 100, textRef: 1, tag: 'div' } },
      ],
    },
    {
      auditPatch: { ops: [{ op: 'RemoveNode', nodeId: 'a' }] },
      lk2Ops: [{ op: 'RemoveSubtree', nodeId: 2 }],
    },
    {
      auditPatch: { viewport: { width: 600, height: 600, dpr: 1 } },
      lk2Ops: [{ op: 'SetViewport', viewport: { width: 600, height: 600, dpr: 1 } }],
    },
  ];

  let maxErrAll = 0;
  for (let s = 0; s < steps.length; s += 1) {
    const ar = audit.updateDelta(treeKey, steps[s].auditPatch);
    assert.equal(ar.status, 0, `step ${s} audit failed`);
    const br = lk2.sendDelta({ frameId: 100 + s, viewport: ar.viewport, ops: steps[s].lk2Ops });
    assert.equal(br.status, 0, `step ${s} baseline failed`);

    const rectByNodeId = new Map(liveBaseRects);
    for (let i = 0; i < br.removedCount; i += 1) {
      rectByNodeId.delete(lk2.soa.removedIds[i]);
    }
    for (let slot = 0; slot < lk2.soa.boxIds.length; slot += 1) {
      if (lk2.soa.boxDirtyStamp[slot] === lk2.soa.frameStamp && lk2.soa.boxIds[slot] !== 0) {
        rectByNodeId.set(lk2.soa.boxIds[slot], Array.from(lk2.soa.boxRect.slice(slot * 4, slot * 4 + 4)));
      }
    }
    liveBaseRects = rectByNodeId;

    let maxErr = 0;
    assert.equal(ar.boxCount, liveBaseRects.size, `step ${s} boxCount mismatch`);
    const externalToOrig = { root: 1, a: 2, b: 3, c: 4, d: 5 };
    for (let i = 0; i < ar.boxCount; i += 1) {
      const externalKey = ar.boxesSoA.nodeKeys[i];
      const origId = externalToOrig[externalKey] || Number(externalKey);
      const rectB = liveBaseRects.get(origId);
      assert.ok(rectB, `step ${s} missing baseline box for ${externalKey} (origId=${origId})`);
      const av = [ar.boxesSoA.x[i], ar.boxesSoA.y[i], ar.boxesSoA.w[i], ar.boxesSoA.h[i]];
      for (let j = 0; j < 4; j += 1) {
        maxErr = Math.max(maxErr, Math.abs(av[j] - rectB[j]));
      }
    }
    assert.ok(maxErr <= 0.05, `step ${s} maxErr=${maxErr} exceeds 0.05px`);
    maxErrAll = Math.max(maxErrAll, maxErr);
  }
  t.diagnostic(`delta sequence max error across 4 steps = ${maxErrAll.toFixed(6)}px`);
  audit.dispose(treeKey);
});
