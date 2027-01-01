/**
 * M15 fail-closed negative tests: unsupported features produce typed per-row
 * error codes (never silent defaults) and zeroed records, while supported
 * sibling nodes in the same table still resolve.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';
import { instantiateKernel, runKernel } from './wasm.mjs';

const VIEWPORT = { width: 1000, height: 800 };

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

test('M236 supported features resolve and unresolvable env() reports NODE_ERR_UNSUPPORTED (2) without poisoning other rows', async () => {
  const rules = [
    { selector: '.ok', declarations: { color: '#ff0000', width: '10px' } },
    { selector: '.rot', declarations: { transform: 'rotate(30deg)' } },
    { selector: '.anim', declarations: { animation: 'spin 1s linear' } },
    { selector: '.gridt', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
    { selector: '.gridrows', declarations: { 'grid-auto-rows': '40px' } },
    { selector: '.calc-env', declarations: { width: 'env(safe-area-inset-top)' } },
    { selector: '.envnofb', declarations: { width: 'env(no-such-var)' } },
  ];
  const root = doc([
    el('div', { className: 'ok' }),
    el('div', { className: 'rot' }),
    el('div', { className: 'anim' }),
    el('div', { className: 'gridt' }),
    el('div', { className: 'gridrows' }),
    el('div', { className: 'calc-env' }),
    el('div', { className: 'envnofb' }),
  ]);
  const run = await runKernel(
    rulesToApr1(rules),
    encodeTree(root, { viewport: VIEWPORT }),
  );
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    byClass.set(node.className, index);
  }
  const okIdx = byClass.get('ok');
  assert.equal(run.errors[okIdx], 0);
  // color #ff0000 -> color word 93 = 1.0f32 bits, width 10px -> px tag + 10.0f32 bits
  assert.equal(run.records[okIdx][93], 0x3f800000);
  assert.equal(run.records[okIdx][7], 1);
  assert.equal(run.records[okIdx][8], 0x41200000);
  // rotate / animation are supported in slice 2 and resolve with error 0.
  assert.equal(run.errors[byClass.get('rot')], 0, 'rotate transform resolves');
  assert.equal(run.errors[byClass.get('anim')], 0, 'animation resolves');
  // M236: grid templates and known safe-area env() resolve with error 0.
  assert.equal(run.errors[byClass.get('gridt')], 0, 'grid template resolves');
  assert.equal(run.errors[byClass.get('gridrows')], 0, 'grid auto tracks resolve');
  assert.equal(run.errors[byClass.get('calc-env')], 0, 'known safe-area env resolves');
  assert.equal(run.records[byClass.get('calc-env')][7], 1, 'env(safe-area-inset-top) width px');
  assert.equal(run.records[byClass.get('calc-env')][8], 0, 'default 0 insets -> 0px');
  assert.equal(
    run.sideTables.gridTracks.length,
    2,
    'gridTracks rows interned for the template grid and the grid-auto-rows payload node',
  );
  // Unknown env name without a fallback fails closed with the typed row error.
  const nofbIdx = byClass.get('envnofb');
  assert.equal(run.errors[nofbIdx], 2, 'unresolvable env() reports NODE_ERR_UNSUPPORTED');
  assert.ok(run.records[nofbIdx].every((w) => w === 0), 'envnofb record must be zeroed');
});

test('M15 invalid APR1/tree inputs are rejected atomically (previous rules/tree kept)', async () => {
  const goodRules = rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00' } }]);
  const treeBytes = encodeTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT });
  const run = await runKernel(goodRules, treeBytes);
  assert.equal(run.rulesStatus, 0);
  assert.equal(run.status, 0);
  assert.equal(run.errors[0] === undefined ? 0 : run.errors[0], 0);

  // Bad tree magic -> 100 + TREE_ERR_MAGIC(1) = 101; bad rules magic -> 2.
  const badTree = treeBytes.slice();
  badTree[0] = 0x58;
  const badRun = await runKernel(goodRules, badTree);
  assert.equal(badRun.treeStatus, 101);
  assert.equal(badRun.rulesStatus, 0);
  assert.equal(badRun.status, 0);

  const badRules = goodRules.slice();
  badRules[0] = 0x58;
  const badRulesRun = await runKernel(badRules, treeBytes);
  assert.equal(badRulesRun.rulesStatus, 2);
  assert.equal(badRulesRun.treeStatus, 0);
  // resolve is not called when registration failed -> no output rows
  assert.equal(badRulesRun.nodeCount, 0);
});

test('M236 grid track families resolve with error 0; invalid grid values follow JS drop/default parity', async () => {
  const cases = [
    ['grid-cols', { display: 'grid', 'grid-template-columns': '1fr 1fr' }],
    ['grid-rows', { display: 'grid', 'grid-template-rows': '1fr 2fr' }],
    ['grid-auto-rows', { 'grid-auto-rows': 'minmax(10px, 1fr)' }],
    ['grid-auto-cols', { 'grid-auto-columns': '50px' }],
    ['grid-rows-fr', { 'grid-template-rows': '1fr' }],
    ['grid-bad', { display: 'grid', 'grid-template-columns': 'subgrid 1fr', 'grid-auto-flow': 'bogus' }],
    ['grid-bad-line', { display: 'grid', 'grid-template-columns': '1fr', 'grid-column-start': '0' }],
    ['grid-initial', { display: 'grid' }],
    ['ok', { color: '#00ff00', display: 'block' }],
  ];
  const rules = cases.map(([cls, declarations], i) => ({
    selector: '.' + cls,
    declarations,
    index: i,
  }));
  const root = doc(cases.map(([cls]) => el('div', { className: cls })));
  const run = await runKernel(
    rulesToApr1(rules.map(({ selector, declarations, index }) => ({ selector, declarations, index }))),
    encodeTree(root, { viewport: VIEWPORT }),
  );
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    byClass.set(node.className, index);
  }
  for (const [cls] of cases) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 0, `${cls} resolves with error 0 (M236)`);
    assert.ok(run.records[idx].some((w) => w !== 0), `${cls} record must not be zeroed`);
  }
  // gridTracks side rows: 1fr 1fr (columns), 1fr 2fr (rows), 1fr (rows),
  // 1fr (columns, from grid-bad-line), plus the two placement/auto-track
  // payload rows for grid-auto-rows and grid-auto-cols (one implicit auto
  // track each). Invalid templates and CSS-initial grids emit no row.
  assert.equal(run.sideTables.gridTracks.length, 6);
  const axes = run.sideTables.gridTracks.map((row) => row.axis).sort();
  assert.deepEqual(axes, [1, 1, 1, 1, 2, 2]);
  assert.equal(run.records[byClass.get('grid-bad')][115], 0, 'invalid grid template emits no row');
  assert.equal(run.records[byClass.get('grid-initial')][115], 0, 'CSS-initial grid without payload emits no row');
  assert.ok(
    run.records[byClass.get('grid-auto-rows')][115] > 0,
    'non-default autoRows payload emits a 1-auto-track row',
  );
  assert.ok(
    run.records[byClass.get('grid-auto-cols')][115] > 0,
    'non-default autoColumns payload emits a 1-auto-track row',
  );
});

test('M236 env() resolves safe-area/fallback values across properties; unknown env without fallback fails closed (error 2)', async () => {
  const resolvable = [
    ['env-calc-pad', { 'padding-left': 'calc(10px + env(safe-area-inset-left))' }],
    ['env-fallback', { 'padding-left': 'env(unknown-var, 12px)' }],
    ['env-shorthand', { padding: 'env(unknown-var, 12px)' }],
    ['env-radius', { 'border-radius': 'calc(4px + env(safe-area-inset-left))' }],
    ['env-borderw', { 'border-width': 'env(unknown-var, 2px)' }],
    ['env-letter', { 'letter-spacing': 'env(unknown-var, 2px)' }],
    ['env-margin', { 'margin-top': 'calc(10px + env(safe-area-inset-left))' }],
    ['env-gap', { gap: 'calc(5px + env(safe-area-inset-left))' }],
    ['env-flex', { 'flex-basis': 'calc(5px + env(safe-area-inset-left))' }],
    ['env-font', { 'font-size': 'calc(5px + env(safe-area-inset-left))' }],
    ['env-lineheight', { 'line-height': 'calc(5px + env(safe-area-inset-left))' }],
    ['env-filter', { filter: 'blur(env(safe-area-inset-left))' }],
    ['env-filter-calc', { filter: 'blur(calc(5px + env(safe-area-inset-left)))' }],
    ['env-backdrop', { 'backdrop-filter': 'blur(env(unknown-var, 4px))' }],
    ['env-shadow', { 'box-shadow': '1px 1px calc(5px + env(safe-area-inset-left))' }],
    ['env-textshadow', { 'text-shadow': '1px 1px calc(5px + env(safe-area-inset-left))' }],
    ['env-transform', { transform: 'translateX(calc(5px + env(safe-area-inset-left)))' }],
    ['env-clip', { 'clip-path': 'inset(calc(5px + env(safe-area-inset-left)))' }],
    ['env-objpos', { 'object-position': 'calc(10px + env(safe-area-inset-left)) 25%' }],
    ['env-width', { width: 'env(safe-area-inset-top)' }],
    ['env-background-sh', { background: 'env(unknown-var, #ff0000)' }],
    ['env-background-grad', { background: 'linear-gradient(red, env(safe-area-inset-bottom))' }],
    ['env-var-pad', { '--x': 'env(unknown-var, 12px)', 'padding-left': 'var(--x)' }],
    ['env-var-filter', { '--x': 'blur(env(safe-area-inset-left))', filter: 'var(--x)' }],
  ];
  const failClosed = [
    ['env-nofb-pad', { 'padding-left': 'env(no-such-var)' }],
    ['env-nofb-width', { width: 'env(no-such-var)' }],
    ['env-nofb-filter', { filter: 'blur(env(no-such-var))' }],
    ['env-nofb-shadow', { 'box-shadow': '1px 1px env(no-such-var)' }],
    ['env-nofb-var', { '--x': 'env(no-such-var)', 'padding-left': 'var(--x)' }],
    ['env-nofb-mixed', { 'padding-left': 'calc(10px + env(no-such-var))' }],
    ['env-nofb-nested', { 'padding-left': 'env(a, env(no-such-var))' }],
  ];
  const cases = [...resolvable, ...failClosed];
  const rules = cases.map(([cls, declarations], i) => ({
    selector: '.' + cls,
    declarations,
    index: i,
  }));
  const root = doc(cases.map(([cls]) => el('div', { className: cls })));
  const run = await runKernel(
    rulesToApr1(rules.map(({ selector, declarations, index }) => ({ selector, declarations, index }))),
    encodeTree(root, { viewport: VIEWPORT }),
  );
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    byClass.set(node.className, index);
  }
  for (const [cls] of resolvable) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 0, `${cls} resolves with error 0 (M236)`);
    assert.ok(run.records[idx].some((w) => w !== 0), `${cls} record must not be zeroed`);
  }
  // Desktop default viewport has no safe-area insets -> 0px terms.
  const padIdx = byClass.get('env-calc-pad');
  assert.equal(run.records[padIdx][33], 1, 'padding-left px unit');
  assert.equal(run.records[padIdx][34], 0x41200000, 'calc(10px + 0px) = 10px');
  const fbIdx = byClass.get('env-fallback');
  assert.equal(run.records[fbIdx][34], 0x41400000, 'fallback 12px');
  for (const [cls] of failClosed) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 2, `${cls} must report NODE_ERR_UNSUPPORTED`);
    assert.ok(run.records[idx].every((w) => w === 0), `${cls} record must be zeroed`);
  }
});

test('M15 P2-2: parity-safe invalid values keep error 0 (JS drop/default semantics)', async () => {
  const rules = [
    { selector: '.unused-env-var', declarations: { '--x': 'env(unknown-var, 12px)', color: '#ff0000' } },
    { selector: '.bad-unit', declarations: { width: '2rch' } },
    { selector: '.table-bad', declarations: { 'caption-side': 'top-outside' } },
    // background shorthand values the JS expander rejects too: the declaration
    // is dropped on both sides (never a kernel-only silent divergence).
    { selector: '.bg-sh-bad', declarations: { background: 'bogus' } },
    { selector: '.bg-sh-two-colors', declarations: { background: 'red, blue' } },
  ];
  const root = doc([
    el('div', { className: 'unused-env-var' }),
    el('div', { className: 'bad-unit' }),
    el('div', { className: 'table-bad' }),
    el('div', { className: 'bg-sh-bad' }),
    el('div', { className: 'bg-sh-two-colors' }),
  ]);
  const run = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT }));
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    byClass.set(node.className, index);
  }
  for (const cls of ['unused-env-var', 'bad-unit', 'table-bad', 'bg-sh-bad', 'bg-sh-two-colors']) {
    assert.equal(run.errors[byClass.get(cls)], 0, `${cls} stays parity-safe (error 0)`);
  }
});

test('M15 P2-2: mid-emit error rolls back interned side rows (no orphans in the side-table stream)', async () => {
  const rules = [
    {
      selector: '.orphan',
      declarations: {
        'background-image': 'linear-gradient(90deg, #ff0000, #00ff00)',
        'background-repeat': 'bogus',
      },
    },
  ];
  const root = doc([el('div', { className: 'orphan' })]);
  const run = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT }));
  assert.equal(run.status, 0);
  // The style kernel reports the typed NODE_ERR_NON_REPRESENTABLE (1) row
  // error after it already interned the gradient row.
  assert.equal(run.errors[1], 1, 'invalid background-repeat reports error 1');
  assert.ok(run.records[1].every((w) => w === 0), 'record must stay zeroed');
  assert.deepEqual(run.sideTables.gradients, [], 'no orphan gradient row after rollback');
  assert.deepEqual(run.sideTables.backgroundLayers, [], 'no orphan backgroundLayers row');
  assert.deepEqual(run.sideTables.images, [], 'no orphan images row');
  assert.deepEqual(run.sideTables.textExtras, [], 'no orphan textExtras row');
});

test('M116/M182 mid-emit error rolls back UST1 string pool entries (no orphan ids)', async () => {
  const rules = [
    {
      selector: '.pools-ok',
      declarations: {
        'background-image': 'url("ok.png")',
        'font-family': '"Pool Font", monospace',
        animation: 'spin 1s linear',
        transition: 'opacity 0.3s ease',
      },
    },
    {
      selector: '.pools-orphan',
      declarations: {
        'background-image': 'url("orphan.png")',
        'background-repeat': 'bogus',
        animation: 'fade 1s linear',
        'font-family': '"Orphan Font", monospace',
        transition: 'transform 0.2s ease',
      },
    },
  ];
  const root = doc([el('div', { className: 'pools-ok' }), el('div', { className: 'pools-orphan' })]);
  const run = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT }));
  assert.equal(run.status, 0);
  assert.equal(run.errors[1], 0, 'supported sibling resolves');
  assert.equal(run.errors[2], 1, 'invalid background-repeat reports error 1');
  // Strings interned by the failing node are rolled back; the supported
  // sibling's pools and 1-based ids stay intact.
  assert.deepEqual(run.sideTables.resources, ['ok.png']);
  assert.deepEqual(run.sideTables.fontFamilies, ['"Pool Font", monospace']);
  assert.deepEqual(run.sideTables.keyframes, ['spin']);
  assert.deepEqual(run.sideTables.properties, ['opacity']);
  assert.ok(!run.sideTables.resources.includes('orphan.png'));
  assert.ok(!run.sideTables.keyframes.includes('fade'));
  assert.ok(!run.sideTables.properties.includes('transform'));
  // UST1 v1 header keeps the non-canonical layout: magic, version 1,
  // schemaRev 1, 12 tables.
  assert.equal(String.fromCharCode(...run.sideBytes.slice(0, 4)), 'UST1');
  const view = new DataView(run.sideBytes.buffer, run.sideBytes.byteOffset, run.sideBytes.byteLength);
  assert.equal(view.getUint32(4, true), 1);
  assert.equal(view.getUint32(8, true), 1);
  assert.equal(view.getUint32(28, true), 12);
});

test('M40 r3 P2-1: mixed-unit min/max/clamp percentage calc fails closed (error 1, zeroed rows); same-kind stays affine', async () => {
  const failCases = [
    ['bg-size-clamp', { 'background-image': 'linear-gradient(red, blue)', 'background-size': 'clamp(100px, 50%, 300px) 20%' }],
    ['bg-size-calc-add', { 'background-image': 'linear-gradient(red, blue)', 'background-size': 'calc(1px + clamp(10%, 5px, 20%)) 20%' }],
    ['bg-size-calc-sub', { 'background-image': 'linear-gradient(red, blue)', 'background-size': 'calc(clamp(10%, 5px, 20%) - 1px) 20%' }],
    ['bg-size-y-clamp', { 'background-image': 'linear-gradient(red, blue)', 'background-size': '20% clamp(100px, 50%, 300px)' }],
    ['bg-pos-clamp', { 'background-image': 'linear-gradient(red, blue)', 'background-position': 'left calc(1px + clamp(10%, 5px, 20%)) top' }],
    ['bg-sh-size-clamp', { background: 'linear-gradient(red, blue) -10px -20px / calc(1px + clamp(10%, 5px, 20%)) 20%' }],
    ['grad-center-clamp', { 'background-image': 'radial-gradient(circle at clamp(100px, 50%, 300px) 20%, red, blue)' }],
    ['grad-stop-clamp', { 'background-image': 'linear-gradient(red calc(clamp(10%, 5px, 20%) - 1px), blue)' }],
    ['grad-radius-clamp', { 'background-image': 'radial-gradient(clamp(100px, 50%, 300px) 30px, red, blue)' }],
    ['t-origin-clamp', { transform: 'rotate(10deg)', 'transform-origin': 'calc(1px + clamp(10%, 5px, 20%)) 20%' }],
    ['clip-clamp', { 'clip-path': 'inset(clamp(100px, 50%, 300px))' }],
    ['clip-calc-sub', { 'clip-path': 'inset(calc(clamp(10%, 5px, 20%) - 1px))' }],
  ];
  const okCases = [
    ['bg-size-min-kind', { 'background-image': 'linear-gradient(red, blue)', 'background-size': 'calc(min(10%, 100%) + 2px) 20%' }],
    ['bg-size-max-kind', { 'background-image': 'linear-gradient(red, blue)', 'background-size': 'calc(max(10%, 50%) + 2px) 20%' }],
    ['bg-size-clamp-pct', { 'background-image': 'linear-gradient(red, blue)', 'background-size': 'calc(clamp(10%, 20%, 30%) + 1px) 20%' }],
  ];
  const cases = [...failCases, ...okCases];
  const rules = cases.map(([cls, declarations], i) => ({
    selector: '.' + cls,
    declarations,
    index: i,
  }));
  const root = doc(cases.map(([cls]) => el('div', { className: cls })));
  const run = await runKernel(
    rulesToApr1(rules.map(({ selector, declarations, index }) => ({ selector, declarations, index }))),
    encodeTree(root, { viewport: VIEWPORT }),
  );
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    byClass.set(node.className, index);
  }
  // JS `calcLengthOrLinear` decomposes a `%` expression with
  // `decomposeAffinePercentCalc`; piecewise min()/max()/clamp() with mixed
  // %/px branches yields multiple segments -> null -> RangeError (error 1).
  for (const [cls] of failCases) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 1, `${cls} must report NODE_ERR_NON_REPRESENTABLE`);
    assert.ok(run.records[idx].every((w) => w === 0), `${cls} record must be zeroed`);
  }
  // Same-kind percentage min()/max()/clamp() stay single-segment affine.
  for (const [cls] of okCases) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 0, `${cls} must resolve`);
    assert.ok(run.records[idx].some((w) => w !== 0), `${cls} record must not be zeroed`);
  }
  const sizes = run.sideTables.backgroundLayers.flatMap((row) => row.layers).map((layer) => layer.sizeX);
  // unit 8 = linear (SIDE_V2_UNIT.linear): pct + pxTerm.
  assert.ok(sizes.some((s) => s.value === 10 && s.unit === 8 && s.pxTerm === 2), 'min(10%, 100%) + 2px -> linear 10 + pxTerm 2');
  assert.ok(sizes.some((s) => s.value === 50 && s.unit === 8 && s.pxTerm === 2), 'max(10%, 50%) + 2px -> linear 50 + pxTerm 2');
  assert.ok(sizes.some((s) => s.value === 20 && s.unit === 8 && s.pxTerm === 1), 'clamp(10%, 20%, 30%) + 1px -> linear 20 + pxTerm 1');
});

test('M15 P2-3: ABI bounds check returns status 11 for out-of-bounds ptr/len', async () => {
  const instance = await instantiateKernel();
  const ex = instance.exports;
  const session = ex.air_style_session_new();
  try {
    const memBytes = ex.memory.buffer.byteLength;
    assert.equal(ex.air_style_register_rules(session, memBytes + 16, 8), 11, 'ptr beyond memory -> 11');
    assert.equal(ex.air_style_register_rules(session, 0xfffffff0, 64), 11, 'u32 overflow -> 11');
    assert.equal(ex.air_style_register_rules(session, memBytes - 2, 4), 11, 'ptr+len crosses end -> 11');
    assert.equal(ex.air_style_set_tree(session, memBytes, 1), 11, 'set_tree OOB -> 11');
    assert.equal(ex.air_style_set_tree(session, 0xffffffff, 2), 11, 'set_tree overflow -> 11');
    assert.equal(ex.air_style_register_rules(0, memBytes + 16, 8), 10, 'bad handle is reported first');
    const ptr = ex.air_style_input_ensure(16);
    assert.notEqual(ptr, 0);
    assert.equal(ex.air_style_input_ptr(), ptr, 'air_style_input_ptr mirrors input_ensure');
    assert.equal(ex.air_style_register_rules(session, 999999999, 0), 1, 'len 0 is an empty (truncated) APR1 blob');
  } finally {
    ex.air_style_session_free(session);
  }
});
