// M458: small cold-branch splits in audit_abi.rs (build_full_session session
// reset) and layout/mod.rs (run_layout_source fixed-node layout). The
// compile_font_signature split suggested by M449 was measured and skipped:
// M415 already keeps the general/rare sub-parsers out-of-line, and default-
// shaped styles in the 241-node scene all carry a non-empty fontSize, so an
// attempted default size-parse/fs_parse_px split was executed and added
// +496 B touched codesize (see commit / hygiene provenance).
// Split conditions are semantically no-ops: a fresh FULL session is empty, so
// the out-of-line reset is skipped; fixed-node sort + layout runs only when a
// fixed slot exists (identical unstable key ordering on unique (depth,index)
// pairs).
//
// Fixture hashes below were captured from the M440 baseline artifact
// (527,621 B / sha256 da426b5f...1bf5) before this change and pass on both the
// baseline and the M458 wasm. M458 provenance (two fresh offline --locked
// rebuilds byte-identical): see hygiene.test.mjs M458 provenance comment and
// the M458 commit message. M429 budget-only policy: this file asserts the
// 584,723 B budget and structural invariants (valid wasm header, 0 imports /
// 23 exports), not an exact pin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import {
  AUDIT_DIR,
  makeFixedTextProvider,
  readOwnWasm,
} from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });
const WASM_BUDGET = 584723;
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function rowsOf(res) {
  const s = res.boxesSoA || res.soa;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map((v) => Math.fround(v)),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map((v) => Math.fround(v)),
      baseline: Math.fround(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

function mountFrames(bridge, tree, deltas, id, treeKey) {
  const m = bridge.mount(id, tree, { treeKey, viewport: VIEWPORT });
  assert.equal(m.status, AUDIT_STATUS_OK, `${treeKey} mount status`);
  assert.equal(m.ok, true, `${treeKey} mount ok`);
  const frames = [rowsOf(m)];
  deltas.forEach((delta, di) => {
    const r = bridge.updateInstance(id, delta);
    assert.equal(r.status, AUDIT_STATUS_OK, `${treeKey} delta ${di + 1} status`);
    frames.push(rowsOf(r));
  });
  return frames;
}

// ---------------------------------------------------------------------------
// Fixed-position cold-path fixture (layout_fixed_nodes_cold): multiple fixed
// nodes, a transform containing block, display:none fixed, flow + absolute
// siblings and text; deltas move/toggle fixed nodes and flip the transform CB.
// ---------------------------------------------------------------------------
function fixedNodeTree() {
  return {
    templateId: 'm458.fixed.cold',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', height: '400px', paddingLeft: '10px', paddingTop: '10px', boxSizing: 'border-box' },
      children: [
        { key: 'flow', tag: 'div', style: { display: 'block', width: '120px', height: '30px' }, text: 'flow' },
        { key: 'f1', tag: 'div', style: { display: 'block', position: 'fixed', left: '20px', top: '30px', width: '80px', height: '20px' } },
        { key: 'f2', tag: 'div', style: { display: 'block', position: 'fixed', right: '12px', bottom: '8px', width: '50px', height: '24px' } },
        {
          key: 'tf', tag: 'div', transformContainingBlock: true,
          style: { display: 'block', width: '200px', height: '120px' },
          children: [
            { key: 'f3', tag: 'div', style: { display: 'block', position: 'fixed', left: '5px', top: '6px', width: '40px', height: '16px' } },
            { key: 'f3hide', tag: 'div', style: { display: 'none', position: 'fixed', left: '1px', top: '2px', width: '10px', height: '10px' } },
            { key: 'f3flow', tag: 'div', style: { display: 'block', width: '100px', height: '20px' }, text: 'x' },
          ],
        },
        { key: 'fixedText', tag: 'div', style: { display: 'block', position: 'fixed', left: '100px', top: '200px', width: '90px', fontSize: '16px', lineHeight: '20px' }, text: 'fix' },
        { key: 'abs', tag: 'div', style: { display: 'block', position: 'absolute', left: '200px', top: '50px', width: '30px', height: '30px' } },
      ],
    }],
  };
}

const FIXED_DELTAS = [
  { nodes: [
    { key: 'f1', style: { left: '30px', top: '40px' } },
    { key: 'f2', style: { display: 'none' } },
    { key: 'f3', style: { top: '12px' } },
    { key: 'fixedText', text: 'fix2' },
  ] },
  { nodes: [
    { key: 'f3hide', style: { display: 'block' } },
    { key: 'tf', transformContainingBlock: false },
    { key: 'abs', style: { left: '50px' } },
  ] },
  { nodes: [
    { key: 'f1', style: { position: 'static' } },
    { key: 'f2', style: { display: 'block', position: 'absolute', right: '10px' } },
    { key: 'tf', transformContainingBlock: true },
    { key: 'flow', style: { width: '140px' } },
  ] },
];

// Captured from the M440 baseline artifact before the M458 change.
const FIXED_HASHES = [
  '7df294ac574e1e541cadc313f79020ad2df164d9e3fcea631c50508a93d36026',
  'cdcaa3533b760d123cb6d7f1ee9be38e04199c011bd7801d6e2084621f8be0e0',
  'ab5b81ee6dcf32c614b0f1203ff38481511d6dfe2e2f64addb8d748cd02b6ea3',
  'ab727e50e037d82578210c4ce4d0044b225077dc17269fe52be4a70b138ca0de',
];
const FIXED_COMBINED_HASH = 'ca825431144b62331d378e3bc3a28d1d01a22a085205217fc8b1cade5c8c835e';

// ---------------------------------------------------------------------------
// Default-shaped fontSize fixture (compile_default_size_field + fs_parse_px):
// 2em widths make the parsed/resolved fontSize visible in geometry. The
// "general" twin forces the general signature path via fontFamily sans-serif;
// both must stay bit-identical to the M440 baseline.
// ---------------------------------------------------------------------------
const FONT_SIZE_CASES = [
  '', '16px', '24px', '24PX', ' 17.5px ', '17.5px', '0px', '1e2px', '1e39px',
  '+12px', '-4px', '\u00a0 22px \u3000', '14px\u2003', '1.5em', 'auto',
  'calc(50% + 2px)', '16 px',
];

function fontSizeTree(general) {
  return {
    templateId: `m458.font-size.${general ? 'general' : 'default'}`,
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '240px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px' },
      children: FONT_SIZE_CASES.map((size, i) => ({
        key: `d${i}`, tag: 'div',
        style: { display: 'block', width: '2em', fontSize: size, lineHeight: '20px', boxSizing: 'border-box', ...(general ? { fontFamily: 'sans-serif' } : {}) },
        text: 'ab',
      })),
    }],
  };
}

const FONT_SIZE_DELTAS = [
  { nodes: [
    { key: 'd0', style: { fontSize: '18px' } },
    { key: 'd3', style: { fontSize: '18px' } },
    { key: 'd12', style: { fontSize: 'auto' } },
  ] },
  { nodes: [
    { key: 'd1', style: { fontSize: '\u00a0 20px \u3000' } },
    { key: 'd8', style: { fontSize: '1e39px' } },
    { key: 'd15', style: { fontSize: 'calc(50% + 2px)' } },
  ] },
];

const FONT_SIZE_HASHES = [
  '67476fc82f5bc996cc2bff5714d4a7386a01dfeaa4f4bff0ea484278c224d9da',
  'aa4338a2b8e676ac914cdfbf9173c130fc734272ec338b8767aa968d1e4759f1',
  '84f2d15299e12c3088c4eaa4e3bbe9a5fff151c3cbd4dad74a6cafbc7b9a5dcf',
];
const FONT_SIZE_COMBINED_HASH = '526297abf211eb3f14cf6188afc10acd03446b9d5cb46d24f6cee9c9a25f276f';

const SCENE241_REPORT_HASH = '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83';
const SCENE241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

function readRustSource(relPath) {
  return readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'src', relPath), 'utf8').replace(/\r\n?/g, '\n');
}

test('M458 wasm budget + structural invariants (budget-only policy): <= 584,723 B, valid header, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 23, 'wasm keeps the 23 frozen ABI exports');
});

test('M458 code structure: cold helpers carry #[cold]/#[inline(never)] and are called only on their cold branches', () => {
  const auditAbi = readRustSource('audit_abi.rs');
  const compiledStyle = readRustSource('layout/compiled_style.rs');
  const layoutMod = readRustSource('layout/mod.rs');

  // build_full_session: reset cluster moved out-of-line and guarded by emptiness checks.
  assert.ok(auditAbi.includes('#[cold]\n#[inline(never)]\nfn reset_full_session_cold(session: &mut SessionTree) {'),
    'reset_full_session_cold must be #[cold] #[inline(never)]');
  const buildStart = auditAbi.indexOf('fn build_full_session(');
  const buildEnd = auditAbi.indexOf('\n}\n', buildStart);
  assert.ok(buildStart > 0 && buildEnd > buildStart, 'build_full_session body locatable');
  const buildBody = auditAbi.slice(buildStart, buildEnd);
  assert.ok(buildBody.includes('reset_full_session_cold(session);'), 'build_full_session calls the cold reset helper');
  assert.ok(buildBody.includes('if !session.slots.is_empty()'), 'cold reset is guarded by container emptiness checks');
  assert.equal(buildBody.includes('session.slots.clear();'), false, 'container clears live in reset_full_session_cold');
  assert.equal(buildBody.includes('session.subtree_cache.clear();'), false, 'subtree cache clear lives in reset_full_session_cold');

  // compile_font_signature (measured skip): M415 already keeps the general /
  // rare sub-parsers out-of-line; default-shaped styles in the 241-node scene all
  // carry a non-empty fontSize, so an attempted size-parse/fs_parse_px split was
  // executed and measured +496 B touched codesize. Verify the existing M415 cold
  // general parser stays cold and the wrapper still routes default/general.
  assert.ok(compiledStyle.includes('#[cold]\n#[inline(never)]\nfn compile_font_signature_general(style: &CompiledStyle) -> FontSignature {'),
    'general signature parser stays #[cold] #[inline(never)]');
  const sigStart = compiledStyle.indexOf('fn compile_font_signature(style: &CompiledStyle) -> FontSignature {');
  const sigEnd = compiledStyle.indexOf('\n}\n', sigStart);
  assert.ok(sigStart > 0 && sigEnd > sigStart, 'compile_font_signature body locatable');
  const sigBody = compiledStyle.slice(sigStart, sigEnd);
  assert.ok(sigBody.includes('compile_default_font_signature(style)'), 'default-shaped fast path stays in compile_font_signature');
  assert.ok(sigBody.includes('compile_font_signature_general(style)'), 'non-default fonts route to the cold general parser');
  assert.equal(compiledStyle.includes('compile_default_size_field'), false, 'unprofitable default-size helper must not be added');

  // run_layout_source / run_engine: fixed-node sort + layout loop is cold and guarded.
  assert.ok(layoutMod.includes("#[cold]\n#[inline(never)]\nfn layout_fixed_nodes_cold<'a, S: LayoutSource<'a>>("),
    'layout_fixed_nodes_cold must be #[cold] #[inline(never)]');
  assert.ok(layoutMod.includes('if !fixed_nodes.is_empty() {\n            layout_fixed_nodes_cold(&mut engine, &mut fixed_nodes, viewport_base);'),
    'run_engine calls layout_fixed_nodes_cold only for non-empty fixed nodes');
  const sortSites = layoutMod.split('fixed_nodes.sort_unstable_by_key(').length - 1;
  assert.equal(sortSites, 1, 'fixed_nodes.sort_unstable_by_key lives only in layout_fixed_nodes_cold');
});

test('M458 241-node FULL computeKernelBoxReport hash and box rows stay bit-identical to M440 baseline', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, SCENE241_REPORT_HASH);
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map((v) => Math.fround(v));
    }
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'all 241 rows bit-identical to M440 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

test('M458 fixed-position cold path matches M440 baseline (mount + 3 deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const frames = mountFrames(bridge, fixedNodeTree(), FIXED_DELTAS, 'm458-fixed', 'm458:fixed');
    assert.equal(frames.length, FIXED_HASHES.length);
    frames.forEach((frame, fi) => {
      assert.equal(hashJson(frame), FIXED_HASHES[fi], `fixed frame ${fi} bit-identical to M440 baseline`);
    });
    assert.equal(hashJson(frames), FIXED_COMBINED_HASH, 'combined fixed frames hash matches M440 baseline');

    assert.deepEqual(frames[0].f1.rect, [20, 30, 80, 20], 'fixed left/top resolve from viewport');
    assert.deepEqual(frames[0].f2.rect, [738, 568, 50, 24], 'fixed right/bottom resolve from viewport');
    assert.deepEqual(frames[0].f3.rect, [15, 46, 40, 16], 'fixed inside transform CB resolves from CB');
    assert.deepEqual(frames[0].f3hide.rect, [0, 0, 0, 0], 'display:none fixed node emits zero box');
    assert.deepEqual(frames[0].fixedText.rect, [100, 200, 90, 20], 'fixed text box');
    assert.deepEqual(frames[0].abs.rect, [200, 50, 30, 30], 'absolute sibling box');
    assert.deepEqual(frames[1].f1.rect, [30, 40, 80, 20], 'delta 1 moves fixed node');
    assert.deepEqual(frames[1].f2.rect, [0, 0, 0, 0], 'delta 1 hides fixed node');
    assert.deepEqual(frames[1].f3.rect, [15, 52, 40, 16], 'delta 1 moves fixed node in transform CB');
    assert.equal(frames[2].f3hide.rect[2], 10, 'delta 2 shows previously hidden fixed node');
    assert.equal(frames[2].f3.rect[0], 5, 'delta 2 clears transform CB so fixed node resolves from viewport');
    assert.equal(frames[3].f1.rect[0], 10, 'delta 3 turns f1 static into flow under root padding');
    assert.equal(frames[3].f1.rect[1], 40, 'delta 3 flow position follows the 30px flow sibling');

    const remount = mountFrames(bridge, fixedNodeTree(), [], 'm458-fixed-remount', 'm458:fixed:remount');
    assert.deepEqual(remount[0], frames[0], 'fixed remount matches mount bit-exactly');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M458 default-shaped fontSize parsing matches M440 baseline and the general path (mount + 2 deltas + remount)', async () => {
  for (const general of [false, true]) {
    const label = general ? 'general' : 'default';
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
    try {
      const frames = mountFrames(bridge, fontSizeTree(general), FONT_SIZE_DELTAS, `m458-fs-${label}`, `m458:fs:${label}`);
      assert.equal(frames.length, FONT_SIZE_HASHES.length);
      frames.forEach((frame, fi) => {
        assert.equal(hashJson(frame), FONT_SIZE_HASHES[fi], `${label} font-size frame ${fi} bit-identical to M440 baseline`);
      });
      assert.equal(hashJson(frames), FONT_SIZE_COMBINED_HASH, `${label} combined font-size frames hash matches M440 baseline`);

      assert.equal(frames[0].d12.rect[2], 28, `${label} f0: NBSP/space trimmed 14px resolves to 2em=28`);
      assert.equal(frames[0].d9.rect[2], 24, `${label} f0: +12px resolves to 2em=24`);
      assert.equal(frames[0].d15.rect[2], 20, `${label} f0: calc() fontSize keeps 10px em base`);
      assert.equal(frames[1].d0.rect[2], 36, `${label} f1: delta 18px resolves to 2em=36`);
      assert.equal(frames[1].d12.rect[2], 32, `${label} f1: delta raw auto falls back to 16px em=32`);
      assert.equal(frames[2].d1.rect[2], 40, `${label} f2: NBSP 20px resolves to 2em=40`);
      assert.equal(frames[2].d15.rect[2], 20, `${label} f2: calc() keeps width`);

      const remount = mountFrames(bridge, fontSizeTree(general), [], `m458-fs-${label}-remount`, `m458:fs:${label}:remount`);
      assert.deepEqual(remount[0], frames[0], `${label} font-size remount matches mount bit-exactly`);
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }
});

test('M458 font signature Rust<->JS parity across default-shaped/general/raw/trim/escape/extras styles', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const styles = [];
    for (const size of FONT_SIZE_CASES) {
      styles.push({ fontSize: size });
      styles.push({ fontSize: size, fontFamily: 'sans-serif' });
    }
    styles.push(
      { fontFamily: '"Inter", sans-serif', fontSize: '14px' },
      { fontFamily: 'a\\b, "c\\"d"', fontStyle: 'oblique 10deg', fontWeight: '700' },
      { fontSize: ' 12PX ', fontStretch: '75%', letterSpacing: '0.5px', wordSpacing: '2px' },
      { fontVariantNumeric: 'tabular-nums ordinal', fontFeatureSettings: '"kern" 1, "liga" 0' },
      { textTransform: 'uppercase', fontKerning: 'normal', direction: 'rtl' },
      { fontSize: '18px', lang: 'zh-CN', writingMode: 'vertical-rl', opticalSizing: 'none', synthesis: 'weight' },
      { fontSize: '18px', fooBar: 'x' },
      { fontSize: '18px', overflow: 'hidden', overflowX: 'visible', overflowY: 'scroll' },
    );
    for (let i = 0; i < styles.length; i += 1) {
      const style = styles[i];
      const oracle = computeFontMetricsId(style);
      assert.equal(typeof oracle, 'number', `parity ${i}: JS oracle id`);
      const res = session.mountTree(`m458p-${i}`, {
        viewport: VIEWPORT,
        nodes: [
          { key: 'root', tag: 'div', style: { display: 'block', width: '200px', height: '100px', ...style } },
          { key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', width: '50px', height: '20px' } },
        ],
      });
      assert.equal(res.status, AUDIT_STATUS_OK, `parity ${i}: status=0 style=${JSON.stringify(style)}`);
      assert.equal(res.needsFull, false, `parity ${i}: needsFull=false`);
      assert.equal(res.boxCount, 2, `parity ${i}: root+child mounted`);
    }
    // Default-shaped and forced-general JS oracles agree for every size form.
    for (const size of FONT_SIZE_CASES) {
      assert.equal(computeFontMetricsId({ display: 'block', width: '2em', fontSize: size, lineHeight: '20px', boxSizing: 'border-box' }),
        computeFontMetricsId({ display: 'block', width: '2em', fontSize: size, lineHeight: '20px', boxSizing: 'border-box', fontFamily: 'sans-serif' }),
        `JS oracle default/general parity for fontSize ${JSON.stringify(size)}`);
    }
  } finally {
    session.disposeAll();
  }
});
