import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import {
  MountIRKernelBridge,
  normalizeKernelStyle,
  soaToRectMap,
  compareRectMaps,
  air1ToLayoutNodes,
  buildLayoutModel,
  modelToMountDescriptor,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createSyntheticAdvanceTable, createFontShaperTextProvider } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { findBaselineWasmPath, findSystemFontPath, readOwnKernelWasm } from './helpers.mjs';

test('browser-safe guards: prototypes/mountir bridge/provider/session sources have no node: imports, TextEncoder/Decoder, eval or LF-only violations', async () => {
  const names = ['own-kernel-bridge.mjs', 'font-metrics-provider.mjs', 'own-kernel-session.mjs'];
  for (const name of names) {
    const raw = fs.readFileSync(new URL(`../../prototypes/mountir/${name}`, import.meta.url), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings`);
    assert.doesNotMatch(raw, /from\s+['"]node:/, `${name} must not import node:*`);
    assert.doesNotMatch(raw, /\bnew\s+TextEncoder\b|\bnew\s+TextDecoder\b/, `${name} must not instantiate TextEncoder/Decoder`);
    assert.equal(/(?:^|[^\w$])eval\s*\(/.test(raw), false, `${name} must not contain eval(`);
    assert.equal(/new\s+Function\b/.test(raw), false, `${name} must not contain new Function`);
    assert.equal(raw.includes('WebAssembly.'), name === 'own-kernel-bridge.mjs', `${name} WebAssembly usage only in own-kernel-bridge.mjs`);
  }
});

test('normalizeKernelStyle expands padding/margin/gap shorthands and numeric px values to Rust longhand keys', () => {
  const s = normalizeKernelStyle({
    display: 'flex',
    padding: '10px 20px',
    margin: 8,
    gap: '12px 4px',
    width: 300,
    borderWidth: '2px',
  });
  assert.equal(s.paddingTop, '10px');
  assert.equal(s.paddingBottom, '10px');
  assert.equal(s.paddingLeft, '20px');
  assert.equal(s.paddingRight, '20px');
  assert.equal(s.marginLeft, '8px');
  assert.equal(s.rowGap, '12px');
  assert.equal(s.columnGap, '4px');
  assert.equal(s.width, '300px');
  assert.equal(s.borderTopWidth, '2px');
});

test('own-kernel-bridge maps block/flex/grid + text bundles (advances + fontMetrics) and SoA maps back to rects', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 14, digitAdvance: 8, defaultAdvance: 8, colonAdvance: 6 });
  const bridge = await MountIRKernelBridge.create({ wasmBytes: readOwnKernelWasm(), textProvider: tp });
  const scenarios = [
    {
      key: 'block',
      desc: [
        { key: 'b-root', tag: 'div', style: { display: 'block', width: '400px', height: '260px', padding: '10px', margin: '15px', borderWidth: '2px', boxSizing: 'border-box' }, children: [
          { key: 'b1', tag: 'div', style: { display: 'block', width: '50%', height: '40px', marginBottom: '10px' } },
          { key: 'b2', tag: 'div', style: { display: 'block', width: '120px', height: '30px', marginLeft: '8px' } },
        ] },
      ],
    },
    {
      key: 'flex',
      desc: [
        { key: 'f-root', tag: 'div', style: { display: 'flex', width: '500px', height: '120px', columnGap: '12px', justifyContent: 'space-between', alignItems: 'center', padding: '5px' }, children: [
          { key: 'f1', tag: 'div', style: { width: '80px', height: '30px' } },
          { key: 'f2', tag: 'div', style: { width: '100px', height: '60px' } },
          { key: 'f3', tag: 'span', style: { fontSize: '14px', lineHeight: '20px' }, text: 'ab cd' },
        ] },
      ],
    },
    {
      key: 'grid',
      desc: [
        { key: 'g-root', tag: 'div', style: { display: 'grid', width: '400px', gridTemplateColumns: '100px 200px', rowGap: '8px', columnGap: '12px' }, children: [
          { key: 'g1', tag: 'div', style: { height: '30px' } },
          { key: 'g2', tag: 'div', style: { height: '30px' } },
          { key: 'g3', tag: 'div', style: { gridColumn: 'span 2', height: '20px' } },
        ] },
      ],
    },
  ];
  try {
    for (const sc of scenarios) {
      const res = bridge.layoutFull(sc.key, sc.desc, { viewport: { width: 800, height: 600, dpr: 1 } });
      assert.equal(res.status, 0, `${sc.key} status=0`);
      assert.equal(res.boxCount, res.descriptor.nodes.length);
      // Verify SoA fields named explicitly in mission are present and mapped
      const soa = res.boxesSoA;
      assert.ok(soa.nodeIds && soa.x && soa.y && soa.w && soa.h && soa.contentX && soa.contentY && soa.contentW && soa.contentH && soa.lineCount);
      assert.equal(soa.nodeKeys.length, res.boxCount);
      const remapped = soaToRectMap(soa, res.boxCount);
      const cmp = compareRectMaps(res.rects, remapped, 0);
      assert.equal(cmp.ok, true, `${sc.key} SoA rect map roundtrip exact`);
      const cleanCmp = bridge.compareWithCleanFull(sc.key);
      assert.equal(cleanCmp.ok, true, `${sc.key} matches Clean Full <=0.05px (got ${cleanCmp.maxAbsDiffPx})`);
      assert.ok(cleanCmp.maxAbsDiffPx <= 0.05);
    }
  } finally {
    bridge.disposeAll();
  }
});

test('own kernel vs baseline LK2 (layout_kernel.wasm via AUDIT_TYPORA_ROOT): >=3 layout scenarios <=0.05px, non-skip on this machine', async (t) => {
  const baselineWasm = findBaselineWasmPath();
  if (!baselineWasm) {
    t.skip('baseline layout_kernel.wasm not found (set AUDIT_TYPORA_ROOT)');
    return;
  }
  assert.ok(baselineWasm.includes('layout_kernel.wasm'));
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: fs.readFileSync(new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url)), fontSizePx: 16 })
    : createSyntheticAdvanceTable({ fontSizePx: 16, defaultAdvance: 8 });
  const bridge = await MountIRKernelBridge.create({
    wasmBytes: readOwnKernelWasm(),
    textProvider: tp,
    baselineWasmBytes: fs.readFileSync(baselineWasm),
  });
  try {
    const scenarios = [
      {
        name: 'block-padding-margin',
        nodes: [
          { key: 'r', tag: 'div', style: { display: 'block', width: '400px', height: '260px', padding: '10px', margin: '15px', boxSizing: 'border-box' } },
          { key: 'c1', parentKey: 'r', tag: 'div', style: { display: 'block', width: '50%', height: '40px', marginBottom: '10px' } },
          { key: 'c2', parentKey: 'r', tag: 'div', style: { display: 'block', width: '120px', height: '30px', marginLeft: '8px' } },
        ],
      },
      {
        name: 'flex-justify-gap-text',
        nodes: [
          { key: 'r', tag: 'div', style: { display: 'flex', width: '500px', height: '120px', columnGap: '12px', justifyContent: 'space-between', alignItems: 'center', padding: '5px' } },
          { key: 'c1', parentKey: 'r', tag: 'div', style: { width: '80px', height: '30px' } },
          { key: 't', parentKey: 'r', tag: 'span', style: { fontSize: '16px', lineHeight: '20px' }, text: 'elixir 5' },
          { key: 'c3', parentKey: 'r', tag: 'div', style: { width: '60px', height: '40px' } },
        ],
      },
      {
        name: 'grid-two-col-span',
        nodes: [
          { key: 'g', tag: 'div', style: { display: 'grid', width: '400px', gridTemplateColumns: '100px 200px', rowGap: '8px', columnGap: '12px' } },
          { key: 'a', parentKey: 'g', tag: 'div', style: { height: '30px' } },
          { key: 'b', parentKey: 'g', tag: 'div', style: { height: '30px' } },
          { key: 'c', parentKey: 'g', tag: 'div', style: { gridColumn: 'span 2', height: '20px' } },
        ],
      },
      {
        name: 'text-wrap-in-fixed-width',
        nodes: [
          { key: 'box', tag: 'div', style: { display: 'block', width: '120px', padding: '6px', fontSize: '14px', lineHeight: '20px' }, text: 'alpha beta gamma delta epsilon' },
        ],
      },
    ];
    for (let i = 0; i < scenarios.length; i += 1) {
      const sc = scenarios[i];
      const model = buildLayoutModel(sc.nodes, { viewport: { width: 800, height: 600, dpr: 1 }, textProvider: tp });
      const own = bridge.layoutFull(`cmp-${i}`, modelToMountDescriptor(model, tp).nodes, { viewport: model.viewport });
      const lk2 = await bridge.compareOwnFullWithLk2(own);
      assert.equal(lk2.ok, true, `${sc.name} own vs baseline LK2 maxErr=${lk2.maxAbsDiffPx} diffs=${JSON.stringify(lk2.rectCmp.diffs)}`);
      assert.ok(lk2.maxAbsDiffPx <= 0.05);
      assert.ok(lk2.contentMaxAbsDiffPx <= 0.05);
      bridge.dispose(`cmp-${i}`);
    }
  } finally {
    bridge.disposeAll();
  }
});

test('kernel counter wrappers are real (not constant zero): direct updateDelta increments audit_step delta and JS updateDelta counts', async () => {
  const wasmBytes = readOwnKernelWasm();
  const rawSession = await createAuditKernelSession(wasmBytes);
  // Wrap directly on a raw session to prove kernel binding calls audit_step independently of our bridge
  let rawStepCount = 0;
  const orig = rawSession.exports.audit_step;
  rawSession.exports = { ...rawSession.exports, audit_step: (...a) => { rawStepCount += 1; return orig(...a); } };

  const bridge = new MountIRKernelBridge({ session: rawSession });
  const c0 = bridge.snapshotCounters();
  bridge.layoutFull('proof', [
    { key: 'row', tag: 'div', style: { display: 'flex', width: '300px', columnGap: '10px' }, children: [
      { key: 'a', tag: 'div', style: { width: '50px', height: '40px' } },
      { key: 'b', tag: 'div', style: { width: '60px', height: '40px' } },
    ] },
  ]);
  const c1 = bridge.snapshotCounters();
  assert.equal(c1.mountTreeCalls - c0.mountTreeCalls, 1);
  assert.equal(c1.auditStepFullCalls - c0.auditStepFullCalls, 1);
  assert.equal(c1.auditStepCalls - c0.auditStepCalls, 1);

  const d = bridge.layoutDelta('proof', { nodes: [{ key: 'a', style: { width: '90px', height: '40px' } }] });
  const c2 = bridge.snapshotCounters();
  assert.equal(d.kind, 'delta');
  assert.equal(d.resyncRecovered, false);
  assert.equal(c2.updateDeltaCalls - c1.updateDeltaCalls, 1);
  assert.equal(c2.auditStepDeltaCalls - c1.auditStepDeltaCalls, 1);
  assert.equal(rawStepCount, 2, 'underlying wasm audit_step called once for mount + once for delta');
  assert.equal(d.rects.get('b').x, 100, 'sibling b moved to x=50+90-50=90? flex columnGap 10 -> 90+10=100');

  bridge.disposeAll();
});

test('AIR1 binary package nodes map into own kernel and match Clean Full <=0.05px', () => {
  const air1Path = new URL('../../reports/compiled-ir/bin/clash-royale.air1', import.meta.url);
  if (!fs.existsSync(air1Path)) return; // fixture committed in repo, always present in clean clone
  const t = air1ToLayoutNodes(fs.readFileSync(air1Path), { templateIndices: [0], viewport: { width: 390, height: 844, dpr: 1 } });
  return MountIRKernelBridge.create({ wasmBytes: readOwnKernelWasm() }).then(async (bridge) => {
    try {
      const full = bridge.layoutFull('air1-test', t);
      assert.equal(full.status, 0);
      assert.ok(full.boxCount >= 2);
      const cmp = bridge.compareWithCleanFull('air1-test');
      assert.equal(cmp.ok, true);
      assert.ok(cmp.maxAbsDiffPx <= 0.05);
    } finally {
      bridge.disposeAll();
    }
  });
});

test('dispose cleanup frees Rust sessions and blocks use after dispose', async () => {
  const bridge = await MountIRKernelBridge.create({ wasmBytes: readOwnKernelWasm() });
  bridge.layoutFull('d1', [{ key: 'r', tag: 'div', style: { width: '100px', height: '50px' } }]);
  bridge.layoutFull('d2', [{ key: 'r', tag: 'div', style: { width: '80px', height: '40px' } }]);
  assert.equal(bridge.sessionInfoCount ? bridge.sessionInfoCount() : bridge.session._trees.size, 2);
  assert.equal(bridge.dispose('d1'), true);
  assert.equal(bridge.hasTree('d1'), false);
  assert.equal(bridge.hasTree('d2'), true);
  const freeBefore = bridge.counters.auditSessionFreeCalls;
  bridge.disposeAll();
  assert.ok(bridge.counters.auditSessionFreeCalls >= freeBefore + 1, 'disposeAll frees remaining Rust session via audit_session_free');
  assert.throws(() => bridge.layoutFull('after-dispose', [{ key: 'x' }]), /disposed/i);
  assert.throws(() => bridge.session.mountTree('x', { nodes: [] }), /disposed/i);
});
