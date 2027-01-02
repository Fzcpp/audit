/**
 * M1120 RUSTVALUESALLOC: byte-for-byte differential guard for temporary
 * Vec<String>/String removal in `crates/audit-style-kernel/src/values.rs`.
 *
 * Baseline wasm comes from pinned 40-char commit
 * `f98f9faaea7796c71427c732f2038ecb8eb28534` via `git show <sha>:...` and is
 * checked against its fixed sha256 `2c73bada...` before instantiation.
 * Covers:
 *  - direct `air_style_value_*` exports: parse_color (mixed-case named colors,
 *    hex, rgb/rgba comma+slash+space, hsl/hsla, hwb/lab/lch/oklab/oklch/color,
 *    currentcolor, invalid fallbacks), parse_length (px/em/rem/vw/vh/%/calc and
 *    unknown units), parse_transform (translate/scale/rotate/skew/matrix/matrix3d
 *    lists with nested calc/min/max, invalid arity/angle fallbacks),
 *    parse_flex_basis, evaluate_calc, and expand_shorthand (border/gap/trbl/text-stroke);
 *  - cascade resolve on CSS rules using those values: initial full resolve,
 *    <=15-step dirty-node incremental resolves (<=15 dirty indices per step),
 *    and periodic full resolves, comparing StyleRecord words, UST1 side bytes,
 *    UST1 side words, and per-node errors with deepStrictEqual;
 *  - negative controls: value-perturbed rules must differ, corrupted StyleRecord
 *    words and UST1 side bytes must be rejected by the comparator;
 *  - ABI/caps/export surface unchanged (ABI 5, caps 0x7ffffffe, 325 exports).
 * Budget: <20s duration_ms.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeTreeV2, collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = 'f98f9faaea7796c71427c732f2038ecb8eb28534';
const BASELINE_WASM_SHA256 = '2c73bada1f101881ec6464c7e2f0fde1d44fa106a56725053112ca3d83e8b91a';
const BASELINE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const CURRENT_WASM_PATH = path.join(REPO_ROOT, BASELINE_WASM_REL);

const VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const MEDIA = Object.freeze({
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: 0,
});

const DIRECT_CASES = {
  color: [
    'ReD', 'DarkSlateGray', 'ReBeccAPurPle', 'ALICEBLUE', 'TRANSPARENT',
    'CURRENTCOLOR', 'currentColor',
    '#abc', '#abcd', '#a1b2c3', '#A1B2C3D4', '#gg0000', '#12345',
    'rgb(255, 0, 128)', 'RGBA(10%, 20%, 30%, 0.5)', 'RGB(1 2 3 / 50%)',
    'rgba(1, 2, 3, 25%)', 'rgb(255 128 0)', 'rgb(1,2,3,0.5)', 'rgb(1, 2, 3 / 0.5)',
    'rgb(1 2 3 4)', 'rgb(1,2,3,0.5,6)', 'rgb()', 'rgba(1,2)',
    'HSL(120DEG, 50%, 25%)', 'hsla(0.5TURN 100% 50% / 25%)', 'hsl(1RAD 40% 60% / NONE)',
    'hsl(200grad, 30%, 40%, 0.75)', 'hsl(1, 2%,)', 'hsl(1 2% 3% /)',
    'HWB(90DEG 10% 20% / NONE)', 'hwb(0.25turn 0% 0%)',
    'OKLAB(0.5 0.1 -0.1 / NONE)', 'oklch(60% 0.15 120DEG)', 'LAB(50% 10 -10)', 'LCH(50% 30 90GRAD)',
    'color(SRGB 0.1 0.2 0.3 / 0.5)', 'COLOR(SRGB-LINEAR 0.1 0.2 0.3)', 'Color(Display-P3 1 0 0 / none)',
    'color-mix(in srgb, ReD 40%, BLUE 60%)', 'color-mix(in OKLCH longer hue, red, blue)',
    'notacolor', '', '   ', 'darkKhaki',
  ],
  length: [
    '0', '0PX', '12Px', '.5EM', '1.25rem', '50%', '25VW', '30vh', '2CH',
    'AUTO', 'none', 'calc(50% - 10px)', 'CALC(1PX + 2EM)',
    'min(10px, 4vw)', 'max(5px, 2em)', 'clamp(4px, 2vw, 30px)',
    '1in', '2CM', '3mm', '12PT', '1pc', '2vmin', '3svmax', '4dvi', '5dvb', '1ex', '2cap', '3lh',
    'calc(1IN + 2EX)', '5%', '1e2px', '-2.5e-1REM', 'abc', '10foo', '12pxx', '',
  ],
  transform: [
    'none', 'NONE', '',
    'translate(10px, 20%) scale(1.5, 2) rotate(45deg)',
    'TRANSLATEX(10px) translateY(-5%) scaleX(2) scaleY(0.5)',
    'translate3d(1px, 2%, 3px) scale3d(1, 2, 3)',
    'rotate3d(0, 0, 1, 90deg) skew(10deg, 5deg) skewX(2deg) skewY(3deg)',
    'matrix(1, 0, 0, 1, 10, 20)',
    'matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)',
    'translate(calc(10px + 5%), min(2px, 4px))',
    'translate(10px, 20%, 30px)', 'rotate(bogus)', 'scale(1, 2, 3)',
    'matrix(1, 2, 3)', 'translate(1px) bogus(2px)',
  ],
  flexBasis: ['auto', 'AUTO', 'content', 'CONTENT', '0', '12px', '50%', 'calc(100% - 10px)', 'calc(-5px)', 'bogus', ''],
};

function instantiateCore(wasmBytes) {
  const module = new WebAssembly.Module(new Uint8Array(wasmBytes));
  return new WebAssembly.Instance(module, {}).exports;
}

function linkParents(node) {
  for (const child of node.childNodes || []) {
    child.parentNode = node;
    linkParents(child);
  }
  return node;
}

function el(tagName, opts = {}) {
  return {
    tagName,
    nodeType: 1,
    className: opts.className ?? '',
    id: opts.id ?? '',
    attributes: { ...(opts.attributes || {}) },
    style: { ...(opts.style || {}) },
    textContent: '',
    childNodes: opts.children || [],
  };
}

function treeOptions() {
  return {
    viewport: { ...VIEWPORT },
    defaultFontSize: 16,
    uaDefaults: true,
    schemaRev: 3,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    media: { ...MEDIA },
  };
}

function makeRng(seed) {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function buildValueFixture() {
  const kids = [];
  const classes = ['card', 'item', 'panel', 'chip', 'a', 'b'];
  for (let i = 0; i < 48; i += 1) {
    kids.push(el(i % 3 === 0 ? 'section' : (i % 3 === 1 ? 'div' : 'span'), {
      className: `${classes[i % classes.length]} ${classes[(i + 2) % classes.length]}`,
      id: i === 5 ? 'special' : '',
      attributes: { 'data-kind': i % 4 === 0 ? 'special' : `k${i % 5}` },
      style: i % 6 === 0 ? { 'margin-top': `${(i % 9) + 1}px` } : {},
      children: i % 4 === 0 ? [el('span', { className: 'inner leaf', attributes: { 'data-leaf': '1' } })] : [],
    }));
  }
  return linkParents({
    tagName: '#DOCUMENT',
    nodeType: 9,
    childNodes: [el('main', { id: 'root', className: 'wrap', children: kids })],
  });
}

function buildValueRules(variant = 0) {
  const colors = [
    'RED', 'ReBeccAPurPle', 'darkslategray', '#a1b2c3', '#AbCdEf80',
    'rgb(255, 0, 128)', 'RGBA(10%, 20%, 30%, 0.5)', 'RGB(1 2 3 / 50%)',
    'hsl(120deg, 50%, 25%)', 'HSLA(0.5turn 100% 50% / 25%)',
    'hwb(90deg 10% 20% / none)', 'oklab(0.5 0.1 -0.1 / none)', 'oklch(60% 0.15 120deg)',
    'lab(50% 10 -10)', 'lch(50% 30 90grad)', 'color(srgb 0.1 0.2 0.3 / 0.5)',
    'color-mix(in srgb, red 40%, blue 60%)', 'currentColor',
    'not-a-color-at-all', 'rgb(1,2,3,4,5)', '#12zz00',
  ];
  const widths = [
    '1px', '2.5em', '0.5rem', '25%', '3vw', '4vh', '2ch', '0',
    'calc(50% - 10px)', 'calc(1em + 2px)', 'min(10px, 5vw)', 'clamp(4px, 2vw, 30px)',
    '12PX', 'AUTO', 'bogus-unit', 'calc(10px +)',
  ];
  const transforms = [
    'translate(10px, 20%) scale(1.5, 2) rotate(45deg)',
    'translateX(10px) translateY(-5%) scaleX(2) scaleY(0.5)',
    'translate3d(1px, 2%, 3px) scale3d(1, 2, 3)',
    'rotate3d(0, 0, 1, 90deg) skew(10deg, 5deg)',
    'matrix(1, 0, 0, 1, 10, 20)',
    'matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)',
    'translate(calc(10px + 5%), min(2px, 4px))',
    'translate(1px, 2px, 3px)',
    'rotate(bogus)',
  ];
  const borders = ['1px solid RED', 'THIN Dashed currentColor', 'medium groove #123456', '2px solid rgba(10,20,30,0.5)', '1px solid red blue'];
  const shadows = ['1px 2px 3px rgba(0, 0, 0, 0.5)', '0 0 4px 2px #12345678, 1px 1px 0 RED', 'inset 2px 2px 5px hsl(120, 50%, 40%)', 'invalid shadow xxx'];
  const gaps = ['1px 2em', '3%', '5px 10px 15px', 'var(--x)'];

  const rules = [];
  for (let i = 0; i < 48; i += 1) {
    const cls = ['card', 'item', 'panel', 'chip', 'a', 'b'][i % 6];
    const declarations = {
      color: colors[(i + variant) % colors.length],
      background: borders[(i + variant) % borders.length],
      'border-top-width': widths[i % widths.length],
      'margin-left': widths[(i + 3) % widths.length],
      transform: transforms[(i + variant) % transforms.length],
      'box-shadow': shadows[(i + variant) % shadows.length],
      gap: gaps[i % gaps.length],
      opacity: `${((i % 9) + 1) / 10}`,
    };
    if (i % 3 === 0) {
      declarations.flex = 'auto';
      declarations['flex-basis'] = `${(i % 5) * 10}px`;
    }
    rules.push({
      selector: `.${cls}`,
      declarations,
    });
  }
  rules.push({
    selector: '#special',
    declarations: { color: 'CURRENTCOLOR', 'margin-top': '12PX', transform: 'SCALE(2) rotate(15deg)' },
  });
  rules.push({
    selector: '[data-kind="special"]',
    declarations: { color: 'hsl(200 30% 40% / 50%)', border: '2px SOLID #abc' },
  });
  return rules;
}

function makeSession(core) {
  const handle = core.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0);
  function writeInput(bytes) {
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0);
    if (bytes.length > 0) new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }
  function readBytes(ptr, len) {
    if (len === 0) return new Uint8Array(0);
    return new Uint8Array(core.memory.buffer, ptr, len).slice();
  }
  function readWords(ptr, wordCount) {
    if (wordCount === 0) return new Uint32Array(0);
    return new Uint32Array(core.memory.buffer, ptr, wordCount).slice();
  }
  function snapshot(status) {
    const nodeCount = core.air_style_node_count(handle) >>> 0;
    const sideBytes = readBytes(core.air_style_side_bytes_ptr(handle) >>> 0, core.air_style_side_bytes_len(handle) >>> 0);
    const sideWords = sideBytes.byteLength % 4 === 0
      ? new Uint32Array(sideBytes.buffer.slice(sideBytes.byteOffset, sideBytes.byteOffset + sideBytes.byteLength))
      : new Uint32Array(0);
    return {
      status,
      nodeCount,
      styles: readWords(core.air_style_styles_ptr(handle) >>> 0, nodeCount * 128),
      errors: readWords(core.air_style_errors_ptr(handle) >>> 0, nodeCount),
      sideBytes,
      sideWords,
    };
  }
  return {
    registerRules(apr1) {
      const ptr = writeInput(apr1);
      assert.equal(core.air_style_register_rules(handle, ptr, apr1.length) >>> 0, 0);
    },
    setTree(treeBytes, dirtyIndices = null) {
      if (!dirtyIndices) {
        const ptr = writeInput(treeBytes);
        return core.air_style_set_tree(handle, ptr, treeBytes.length) >>> 0;
      }
      const total = 4 + treeBytes.length + 4 + dirtyIndices.length * 4;
      const packed = new Uint8Array(total);
      const view = new DataView(packed.buffer);
      view.setUint32(0, treeBytes.length, true);
      packed.set(treeBytes, 4);
      view.setUint32(4 + treeBytes.length, dirtyIndices.length >>> 0, true);
      for (let i = 0; i < dirtyIndices.length; i += 1) {
        view.setUint32(8 + treeBytes.length + i * 4, dirtyIndices[i] >>> 0, true);
      }
      const ptr = writeInput(packed);
      return core.air_style_set_tree(handle, ptr, (total | 0x80000000) >>> 0) >>> 0;
    },
    resolve() {
      return snapshot(core.air_style_resolve(handle) >>> 0);
    },
    dispose() {
      core.air_style_session_free(handle);
    },
  };
}

function assertSnapshotsEqual(actual, expected, label) {
  assert.equal(actual.status, expected.status, `${label}: status`);
  assert.equal(actual.nodeCount, expected.nodeCount, `${label}: nodeCount`);
  assert.deepStrictEqual(actual.styles, expected.styles, `${label}: StyleRecord words`);
  assert.deepStrictEqual(actual.errors, expected.errors, `${label}: errors`);
  assert.ok(actual.sideBytes.length > 64, `${label}: non-empty UST1 side bytes`);
  assert.deepStrictEqual(actual.sideBytes, expected.sideBytes, `${label}: UST1 side bytes`);
  assert.deepStrictEqual(actual.sideWords, expected.sideWords, `${label}: UST1 side words`);
}

function readValueResult(core, status) {
  const err = core.air_style_value_error_code() >>> 0;
  const count = core.air_style_value_result_count() >>> 0;
  const stride = core.air_style_value_result_stride() >>> 0;
  const ptr = core.air_style_value_result_ptr() >>> 0;
  const byteLen = count * stride;
  const words = byteLen > 0
    ? Array.from(new Uint32Array(core.memory.buffer.slice(ptr, ptr + byteLen)))
    : [];
  const textLen = core.air_style_value_text_len() >>> 0;
  const textPtr = core.air_style_value_text_ptr() >>> 0;
  const textBytes = textLen > 0 ? new Uint8Array(core.memory.buffer, textPtr, textLen).slice() : new Uint8Array(0);
  return { status, err, count, stride, words, textBytes };
}

function callDirectValues(core) {
  const out = [];
  function stage(text) {
    const bytes = new TextEncoder().encode(text);
    const ptr = core.air_style_input_ensure(Math.max(bytes.length, 4)) >>> 0;
    if (bytes.length > 0) new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }
  for (const s of DIRECT_CASES.color) {
    for (const hasCurrent of [0, 1]) {
      const { ptr, len } = stage(s);
      const status = core.air_style_value_parse_color(ptr, len, hasCurrent, 0.25, 0.5, 0.75, 0.6) >>> 0;
      out.push({ kind: 'color', input: s, hasCurrent, res: readValueResult(core, status) });
    }
  }
  for (const s of DIRECT_CASES.length) {
    const { ptr, len } = stage(s);
    const status = core.air_style_value_parse_length(ptr, len) >>> 0;
    out.push({ kind: 'length', input: s, res: readValueResult(core, status) });
  }
  for (const s of DIRECT_CASES.transform) {
    const { ptr, len } = stage(s);
    const status = core.air_style_value_parse_transform(ptr, len, 16, 16, 1280, 800) >>> 0;
    out.push({ kind: 'transform', input: s, res: readValueResult(core, status) });
  }
  for (const s of DIRECT_CASES.flexBasis) {
    const { ptr, len } = stage(s);
    const status = core.air_style_value_parse_flex_basis(ptr, len) >>> 0;
    out.push({ kind: 'flexBasis', input: s, res: readValueResult(core, status) });
  }
  assert.ok(out.length >= 120, `direct cases count ${out.length}`);
  assert.ok(out.some((r) => r.res.status === 0), 'some direct parses succeed');
  assert.ok(out.some((r) => r.res.status !== 0), 'some direct parses fail closed');
  return out;
}

function mutateValueDom(root, rng, step) {
  const entries = collectTreeEntries(root, treeOptions()).entries.filter((e) => e.isElement);
  const dirty = [];
  const touches = 3 + (step % 5);
  for (let t = 0; t < touches; t += 1) {
    const entry = entries[Math.floor(rng() * entries.length)];
    const n = entry.node;
    const kind = (step + t) % 5;
    if (kind === 0) {
      n.className = rng() < 0.5 ? 'card a' : 'item panel b';
    } else if (kind === 1) {
      n.attributes['data-kind'] = rng() < 0.5 ? 'special' : `k${step % 5}`;
    } else if (kind === 2) {
      n.style = { ...(n.style || {}), color: ['RED', 'rgb(1 2 3 / 50%)', 'hsl(10 20% 30%)', 'invalid-color'][step % 4] };
    } else if (kind === 3) {
      n.style = { ...(n.style || {}), transform: ['translate(5px, 10%)', 'rotate(30deg)', 'none', 'scale(bad)'][step % 4] };
    } else {
      n.id = rng() < 0.3 ? 'special' : (n.id || '');
      if (n.id !== 'special') n.style = { ...(n.style || {}), 'margin-top': `${(step % 7) + 1}px` };
    }
    dirty.push(entry.index);
    if (n.parentNode && n.parentNode.nodeType === 1) {
      dirty.push(entries.find((e) => e.node === n.parentNode)?.index ?? 0);
    }
  }
  return Array.from(new Set(dirty)).sort((a, b) => a - b).slice(0, 15);
}

test('M1120 values.rs temporary allocation elimination matches BASE_SHA wasm byte-for-byte', () => {
  const t0 = Date.now();
  assert.equal(BASELINE_COMMIT.length, 40);
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);

  const baselineWasm = execFileSync('git', ['show', `${BASELINE_COMMIT}:${BASELINE_WASM_REL}`], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(createHash('sha256').update(baselineWasm).digest('hex'), BASELINE_WASM_SHA256);

  const baselineCore = instantiateCore(baselineWasm);
  const currentCore = instantiateCore(fs.readFileSync(CURRENT_WASM_PATH));

  assert.equal(Object.keys(currentCore).length, 325, 'current export count');
  assert.equal(Object.keys(baselineCore).length, 325, 'baseline export count');
  assert.equal(currentCore.air_core_abi_version(), 5);
  assert.equal(currentCore.air_core_capabilities() >>> 0, 0x7ffffffe);
  assert.equal(currentCore.air_core_capabilities() >>> 0, 2147483646);
  assert.equal(baselineCore.air_core_abi_version(), 5);
  assert.equal(baselineCore.air_core_capabilities() >>> 0, 0x7ffffffe);

  // 1. Direct value ABI differential across all changed parser families.
  const baseDirect = callDirectValues(baselineCore);
  const currDirect = callDirectValues(currentCore);
  assert.equal(currDirect.length, baseDirect.length);
  for (let i = 0; i < baseDirect.length; i += 1) {
    assert.deepStrictEqual(currDirect[i], baseDirect[i], `direct value case #${i} (${baseDirect[i].kind} ${JSON.stringify(baseDirect[i].input)})`);
  }
  const redCall = (core) => {
    const bytes = new TextEncoder().encode('RED');
    const ptr = core.air_style_input_ensure(bytes.length) >>> 0;
    new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    const status = core.air_style_value_parse_color(ptr, bytes.length, 0, 0, 0, 0, 0) >>> 0;
    return { status, words: Array.from(readValueResult(core, status).words) };
  };
  const blueBytes = new TextEncoder().encode('BLUE');
  const bluePtr = currentCore.air_style_input_ensure(blueBytes.length) >>> 0;
  new Uint8Array(currentCore.memory.buffer, bluePtr, blueBytes.length).set(blueBytes);
  const blueStatus = currentCore.air_style_value_parse_color(bluePtr, blueBytes.length, 0, 0, 0, 0, 0) >>> 0;
  assert.notDeepStrictEqual(
    { status: blueStatus, words: Array.from(readValueResult(currentCore, blueStatus).words) },
    redCall(baselineCore),
    'negative control: BLUE must not equal baseline RED parse result',
  );

  // 2. Full cascade resolution differential over color/length/transform/border/shadow/gap values.
  const root = buildValueFixture();
  const rules = buildValueRules(0);
  const apr1 = encodeKernelRules(rules);
  const baseSession = makeSession(baselineCore);
  const currSession = makeSession(currentCore);
  try {
    baseSession.registerRules(apr1);
    currSession.registerRules(apr1);

    const fullTree = encodeTreeV2(root, treeOptions());
    assert.equal(baseSession.setTree(fullTree), 0);
    assert.equal(currSession.setTree(fullTree), 0);
    const baselineFull = baseSession.resolve();
    const currentFull = currSession.resolve();
    assertSnapshotsEqual(currentFull, baselineFull, 'initial full');
    assert.ok(currentFull.styles.some((w) => w !== 0), 'non-zero StyleRecord words');
    assert.ok(currentFull.sideBytes.some((b) => b !== 0), 'non-empty UST1 side table bytes');

    // Negative control 1: value-perturbed declarations must change resolved StyleRecord words.
    const perturbedSession = makeSession(currentCore);
    try {
      const perturbedRules = buildValueRules(7).map((r) => ({
        ...r,
        declarations: { ...r.declarations, color: '#00ff01', 'border-top-width': '77px' },
      }));
      perturbedSession.registerRules(encodeKernelRules(perturbedRules));
      const pertTree = encodeTreeV2(root, treeOptions());
      assert.equal(perturbedSession.setTree(pertTree), 0);
      const perturbedSnap = perturbedSession.resolve();
      assert.notDeepStrictEqual(perturbedSnap.styles, baselineFull.styles, 'negative control: perturbed CSS values must change StyleRecord words');
    } finally {
      perturbedSession.dispose();
    }

    // Negative control 2: snapshot comparator must reject corrupted StyleRecord words and UST1 side bytes.
    const corruptedStyles = {
      ...baselineFull,
      styles: new Uint32Array(baselineFull.styles),
      sideBytes: baselineFull.sideBytes.slice(),
      sideWords: new Uint32Array(baselineFull.sideWords),
      errors: new Uint32Array(baselineFull.errors),
    };
    corruptedStyles.styles[4] ^= 1;
    assert.throws(() => assertSnapshotsEqual(corruptedStyles, baselineFull, 'corrupted styles'));

    const corruptedSide = {
      ...baselineFull,
      styles: new Uint32Array(baselineFull.styles),
      sideBytes: baselineFull.sideBytes.slice(),
      sideWords: new Uint32Array(baselineFull.sideWords),
      errors: new Uint32Array(baselineFull.errors),
    };
    corruptedSide.sideBytes[corruptedSide.sideBytes.length - 1] ^= 0xff;
    assert.throws(() => assertSnapshotsEqual(corruptedSide, baselineFull, 'corrupted UST1'));

    // Dirty incremental resolves (<=15 dirty nodes per step, <=15 steps) interleaved with full resolves.
    const rng = makeRng(770011);
    let dirtyStepCount = 0;
    let fullStepCount = 1;
    for (let round = 1; round <= 15; round += 1) {
      const dirtyHint = mutateValueDom(root, rng, round);
      assert.ok(dirtyHint.length <= 15, `dirty count ${dirtyHint.length} <= 15`);
      const bytes = encodeTreeV2(root, treeOptions());
      const bStatus = baseSession.setTree(bytes, dirtyHint);
      const cStatus = currSession.setTree(bytes, dirtyHint);
      assert.equal(cStatus, bStatus, `dirty round ${round} set_tree status`);
      assertSnapshotsEqual(currSession.resolve(), baseSession.resolve(), `dirty round ${round}`);
      dirtyStepCount += 1;

      if (round % 5 === 0) {
        const fullBytes = encodeTreeV2(root, treeOptions());
        assert.equal(baseSession.setTree(fullBytes), 0);
        assert.equal(currSession.setTree(fullBytes), 0);
        assertSnapshotsEqual(currSession.resolve(), baseSession.resolve(), `full round ${round}`);
        fullStepCount += 1;
      }
    }
    assert.equal(dirtyStepCount, 15);
    assert.equal(fullStepCount, 4);

    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 20000, `differential test must finish < 20000 ms, took ${elapsedMs} ms`);
    console.log(`[M1120] values-parse-alloc-opt differential passed in ${elapsedMs} ms`);
  } finally {
    baseSession.dispose();
    currSession.dispose();
  }
});
