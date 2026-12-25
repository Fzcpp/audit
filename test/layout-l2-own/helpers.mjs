import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
export const OWN_SRC_DIR = path.join(AUDIT_DIR, 'src', 'layout-l2-own');
export const OWN_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

export const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

export function readOwnWasm() {
  return readFileSync(OWN_WASM_PATH);
}

export function findBaselineFromEnv() {
  const root = process.env.AUDIT_TYPORA_ROOT;
  if (!root) return null;
  const dir = path.resolve(root);
  const wasmPath = path.join(dir, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  if (!existsSync(wasmPath) || !statSync(wasmPath).isFile()) return null;
  return { root: dir, wasmPath, bytes: readFileSync(wasmPath) };
}

export const FIXED_ADVANCE = 10;
export const FIXED_LINE_HEIGHT = 20;

export function makeFixedTextProvider(options = {}) {
  const advance = options.advance || FIXED_ADVANCE;
  const lineHeight = options.lineHeight || FIXED_LINE_HEIGHT;
  const spaceAdvance = options.spaceAdvance || Math.floor(advance * 0.8);
  const ascent = lineHeight - 5;
  const descent = 5;
  return (text, ctx) => {
    const str = String(text ?? '');
    const chars = Array.from(str);
    const advances = chars.map((ch) => (ch === ' ' ? spaceAdvance : advance));
    const width = advances.reduce((a, b) => a + b, 0);
    void ctx;
    const entry = {
      kind: 'text',
      width,
      ascent,
      descent,
      normalLineHeight: lineHeight,
      trimWidth: width,
      strutAscent: ascent,
      text: str,
      textOffset: 0,
      advances,
      lineAscent: ascent,
      lineBoxHeight: lineHeight,
      advanceOnly: false,
      naturalLineHeight: lineHeight,
    };
    const bundle = {
      text: str,
      inline: str.length > 0 ? [entry] : null,
      textMetrics: str.length > 0 ? {
        width, ascent, descent, normalLineHeight: lineHeight, xHeight: 8, strutAscent: ascent, lineAscent: ascent, lineBoxHeight: lineHeight,
      } : null,
      fontMetrics: {
        ascent, descent, strutAscent: ascent, normalLineHeight: lineHeight, lineAscent: ascent, lineBoxHeight: lineHeight,
        primaryNormalLineHeight: lineHeight, primaryLineAscent: ascent,
      },
      metricsRev: 1,
    };
    return {
      width,
      advances,
      textMetrics: bundle.textMetrics || { width: 0, ascent, descent, normalLineHeight: lineHeight, xHeight: 8, strutAscent: ascent, lineAscent: ascent, lineBoxHeight: lineHeight },
      fontMetrics: bundle.fontMetrics,
      inline: bundle.inline,
      bundle,
    };
  };
}

// Deterministic mixed block + flex(row) + grid + text scenario with boxSizing:'border-box' so closed-form math is exact.
export function buildMixedTree(overrides = {}) {
  const tree = {
    viewport: { ...VIEWPORT },
    nodes: [{
      key: 'root',
      tag: 'div',
      style: {
        display: 'block', width: '600px', height: '500px',
        paddingLeft: '20px', paddingTop: '10px', boxSizing: 'border-box',
      },
      children: [
        {
          key: 'blk',
          tag: 'div',
          style: {
            display: 'block', width: '300px', height: '50px',
            marginBottom: '10px', paddingLeft: '5px', boxSizing: 'border-box',
          },
          children: [{
            key: 'blkIn',
            tag: 'div',
            style: { display: 'block', width: '40%', height: '20px', boxSizing: 'border-box' },
          }],
        },
        {
          key: 'flx',
          tag: 'div',
          style: {
            display: 'flex', flexDirection: 'row', width: '400px', height: '80px',
            columnGap: '20px', paddingLeft: '10px', boxSizing: 'border-box',
          },
          children: [
            { key: 'fA', tag: 'div', style: { display: 'block', width: '50px', flexGrow: '1', height: '30px', boxSizing: 'border-box' } },
            { key: 'fB', tag: 'div', style: { display: 'block', width: '70px', flexGrow: '2', height: '30px', boxSizing: 'border-box' } },
          ],
        },
        {
          key: 'grd',
          tag: 'div',
          style: {
            display: 'grid', width: '500px', gridTemplateColumns: '100px 1fr 80px',
            columnGap: '10px', rowGap: '5px',
          },
          children: [
            { key: 'g1', tag: 'div', style: { display: 'block', height: '25px' } },
            { key: 'g2', tag: 'div', style: { display: 'block', height: '35px' } },
            { key: 'g3', tag: 'div', style: { display: 'block', height: '20px' } },
          ],
        },
        {
          key: 'txt',
          tag: 'p',
          style: { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px', boxSizing: 'border-box' },
          text: 'Hello',
        },
      ],
    }],
  };
  if (typeof overrides.mutate === 'function') return overrides.mutate(tree) || tree;
  return tree;
}

export const PATCH_MUTATION = (tree) => {
  const rootKids = tree.nodes[0].children;
  rootKids[0].style.height = '70px'; // blk height 50 -> 70 (next sibling flx moves down 20px: y 70 -> 90)
  rootKids[1].style.width = '500px'; // flx width 400 -> 500
  rootKids[1].children[0].style.flexGrow = '3'; // fA flexGrow 1 -> 3 (with fB flexGrow 2, free space 350 -> 210/140)
  rootKids[1].children[0].style.paddingLeft = '6px'; // fA paddingLeft 6
  rootKids[3].text = 'Hi there!'; // txt content: 'Hi there!' length 9 -> 3 spaces? 'H','i',' ','t','h','e','r','e','!' = 2 spaces, 7 non-space -> width = 7*10 + 2*8 = 86
  return tree;
};

// Independent closed-form box model solution (no kernel/session code):
export function expectedMixedRects(state = 'initial') {
  const isPatched = state === 'patched';
  const blkH = isPatched ? 70 : 50;
  const flxW = isPatched ? 500 : 400;
  const growA = isPatched ? 3 : 1;
  const flxY = 10 + blkH + 10; // root content top (10) + blk height + blk marginBottom(10)
  // flx inner content width = flxW - paddingLeft(10) = flxW - 10; single row gap = 20
  const innerItemsBudget = flxW - 10 - 20;
  const sumBasis = 50 + 70; // fA basis 50px, fB basis 70px
  const free = innerItemsBudget - sumBasis;
  const growB = 2;
  const wA = Math.fround(50 + (free * growA) / (growA + growB));
  const wB = Math.fround(70 + (free * growB) / (growA + growB));
  const xA = 20 + 10; // root paddingLeft 20 + flx paddingLeft 10
  const xB = Math.fround(xA + wA + 20);

  const grdY = Math.fround(flxY + 80);
  // grid: 100px 1fr 80px, columnGap 10 (two gaps -> 20px)
  const col2W = 500 - 100 - 80 - 20; // 300
  const g1 = [20, grdY, 100, 25];
  const g2 = [20 + 110, grdY, col2W, 35];
  const g3 = [20 + 110 + col2W + 10, grdY, 80, 20];
  const grdH = 35; // row1 max(25, 35, 20) = 35
  const txtY = grdY + grdH;
  // fontMetricsProvider: advance=10, spaceAdvance=8 -> 'Hi there!' (7 non-space + 2 spaces) = 86px
  const txtTextWidth = isPatched ? (7 * FIXED_ADVANCE + 2 * 8) : (5 * FIXED_ADVANCE);

  const out = new Map([
    ['root', [0, 0, 600, 500]],
    ['blk', [20, 10, 300, blkH]],
    ['blkIn', [25, 10, Math.fround((300 - 5) * 0.4), 20]],
    ['flx', [20, flxY, flxW, 80]],
    ['fA', [xA, flxY, wA, 30]],
    ['fB', [xB, flxY, wB, 30]],
    ['grd', [20, grdY, 500, grdH]],
    ['g1', g1],
    ['g2', g2],
    ['g3', g3],
    ['txt', [20, txtY, 200, 20]],
  ]);
  out.textNaturalWidth = txtTextWidth;
  return out;
}

export function bridgeResultToKeyRectMap(res) {
  const out = new Map();
  const soa = res.soa || res.boxesSoA;
  for (let i = 0; i < soa.boxCount; i += 1) {
    out.set(soa.nodeKeys[i], [soa.x[i], soa.y[i], soa.w[i], soa.h[i]]);
  }
  return out;
}

export function bridgeInstanceToKeyRectMap(bridge, instanceId) {
  const entry = bridge.getInstanceState(instanceId);
  const out = new Map();
  for (let i = 0; i < entry.orderedKeys.length; i += 1) {
    const b = i * 4;
    out.set(entry.orderedKeys[i], [
      entry.geometryTable.relativeRects[b],
      entry.geometryTable.relativeRects[b + 1],
      entry.geometryTable.relativeRects[b + 2],
      entry.geometryTable.relativeRects[b + 3],
    ]);
  }
  return out;
}

export function maxRectMapDiff(actualMap, expectedMap) {
  let maxErr = 0;
  for (const [key, exp] of expectedMap) {
    const act = actualMap.get(key);
    if (!act) return { maxErr: Infinity, missingKey: key };
    for (let i = 0; i < 4; i += 1) {
      maxErr = Math.max(maxErr, Math.abs(act[i] - exp[i]));
    }
  }
  return { maxErr, missingKey: null };
}

export function assertRectMapClose(assert, actualMap, expectedMap, tolerance = 0.01, label = '') {
  const { maxErr, missingKey } = maxRectMapDiff(actualMap, expectedMap);
  assert.equal(missingKey, null, `${label}: missing key ${String(missingKey)}`);
  assert.ok(maxErr <= tolerance, `${label}: max rect error ${maxErr}px exceeds ${tolerance}px`);
  return maxErr;
}

export async function runBaselineLk2Sequence(baselineBytes, treeBefore, treeAfterOrNull, bridgeNodeIds) {
  // Build baseline LK2 full/delta using bridge's own buildLk2FullForOracle helper on equivalent model.
  const { buildModelFromInput, buildLk2FullForOracle } = await import('../../src/layout-l2-own/descriptor.mjs');
  const { buildTextBundle } = await import('../../src/layout-l2/style-normalize.mjs');
  const provider = makeFixedTextProvider();

  const prepareModel = (tree) => {
    const attachBundles = (rawNode) => {
      if (rawNode.text !== undefined && !rawNode.textBundle) {
        const measured = provider(rawNode.text);
        rawNode.textBundle = measured.bundle;
        delete rawNode.text;
      }
      if (Array.isArray(rawNode.children)) rawNode.children.forEach(attachBundles);
    };
    const copy = JSON.parse(JSON.stringify(tree));
    (copy.nodes || []).forEach(attachBundles);
    return buildModelFromInput(copy, { viewport: VIEWPORT });
  };

  const m0 = prepareModel(treeBefore);
  const full0 = buildLk2FullForOracle(m0, bridgeNodeIds || null, { fontMetricsProvider: provider });
  const m1 = treeAfterOrNull ? prepareModel(treeAfterOrNull) : m0;
  const full1 = buildLk2FullForOracle(m1, bridgeNodeIds || null, { fontMetricsProvider: provider });

  const lk2FullOnly = await createLk2SessionFromWasm(baselineBytes, { capacity: 512, treeKeys: ['oracle:full'] });
  lk2FullOnly.sendFull({ ...full0, treeKey: 'oracle:full' });
  const rectById = new Map();
  const soaFull = lk2FullOnly.soa;
  for (let i = 0; i < soaFull.boxIds.length; i += 1) {
    const id = soaFull.boxIds[i];
    if (id) rectById.set(id, [soaFull.boxRect[i * 4], soaFull.boxRect[i * 4 + 1], soaFull.boxRect[i * 4 + 2], soaFull.boxRect[i * 4 + 3]]);
  }

  let deltaOps = [];
  const lk2 = lk2FullOnly;
  if (treeAfterOrNull) {
    deltaOps = buildBaselineDeltaOps(full0, full1);
    lk2.sendDelta({ treeKey: 'oracle:full', viewport: VIEWPORT, ops: deltaOps });
    const soaD = lk2.soa;
    for (let i = 0; i < soaD.boxIds.length; i += 1) {
      const id = soaD.boxIds[i];
      if (id && soaD.boxDirtyStamp[i] === soaD.frameStamp) {
        rectById.set(id, [soaD.boxRect[i * 4], soaD.boxRect[i * 4 + 1], soaD.boxRect[i * 4 + 2], soaD.boxRect[i * 4 + 3]]);
      }
    }
  }
  const byKey = new Map();
  const keyOrder = m1.orderedKeys || m1.order;
  const numericIds = keyOrder.map((k, i) => (bridgeNodeIds && bridgeNodeIds[i] !== undefined ? bridgeNodeIds[i] : (m1.idByKey.get(k) || i + 1)));
  keyOrder.forEach((k, i) => {
    const r = rectById.get(numericIds[i]);
    if (r) byKey.set(k, r);
  });
  return { session: lk2, byKey, deltaOps };
}

function buildBaselineDeltaOps(full0, full1) {
  const prevStyles = new Map(full0.styles.map((s) => [s.id, s.style]));
  const nextStyles = new Map(full1.styles.map((s) => [s.id, s.style]));
  const prevTexts = new Map(full0.texts.map((t) => [t.id, t.bundle]));
  const nextTexts = new Map(full1.texts.map((t) => [t.id, t.bundle]));
  const prevById = new Map(full0.nodes.map((n) => [n.id, n]));
  const ops = [];
  let nextSid = 50000;
  let nextTid = 60000;

  for (const n of full1.nodes) {
    const prev = prevById.get(n.id);
    if (!prev) continue;
    const styleChanged = JSON.stringify(prevStyles.get(prev.styleId)) !== JSON.stringify(nextStyles.get(n.styleId));
    if (styleChanged) {
      const sid = nextSid++;
      ops.push({ op: 'UpsertStyle', styleId: sid, style: nextStyles.get(n.styleId) }, { op: 'SetStyle', nodeId: n.id, styleId: sid });
    }
    const b1 = nextTexts.get(n.textRef);
    const b0 = prevTexts.get(prev.textRef);
    if (JSON.stringify(b1 || null) !== JSON.stringify(b0 || null)) {
      const tid = nextTid++;
      ops.push({ op: 'UpsertText', textId: tid, bundle: b1 }, { op: 'SetText', nodeId: n.id, textRef: tid });
    }
  }
  return ops;
}
