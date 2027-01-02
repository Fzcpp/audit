/**
 * M1052 INLINESTAGEOPT differential tests for `stageEncoded` / window staging in
 * `src/air-vnode/inline-core-adapter.mjs`.
 *
 * Pure Node tests (no browser, no cargo, no wall-clock thresholds):
 *   - loads the fixed-40-char-sha baseline `inline-core-adapter.mjs`,
 *     `style.mjs` and `kernel-tree-encode.mjs` via `git show <sha>:<path>` into a
 *     temporary mirror directory under this worktree's `out/` (cleaned up after
 *     the run) and imports them with `pathToFileURL`;
 *   - runs 1,000+ consecutive inline style encodings across 1/2/3-span shapes,
 *     short and long strings, Chinese, emoji, quotes, semicolons/colons,
 *     repetitions and random variations that trigger both encode-cache hits
 *     and FIFO evictions, comparing returned `Uint8Array` bytes
 *     (`deepStrictEqual`, `byteLength`, `byteOffset`), public return values,
 *     exact staged wasm span bytes, encode-cache counters and FIFO eviction
 *     counters against the baseline module;
 *   - proves cross-call independence: the first returned `Uint8Array` (and
 *     first `parseCssText` entries array) is kept by reference while 50 further
 *     distinct encodings run, then compared `deepStrictEqual` to its initial
 *     snapshot and to the baseline result;
 *   - checks `memory.grow` during `air_style_input_ensure` and lone-surrogate /
 *     invalid-input error type and message parity with the baseline.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentAdapterModule from '../../src/air-vnode/inline-core-adapter.mjs';
import { encodeTreeV2 as currentEncodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { createStyleDeclaration as currentCreateStyleDeclaration } from '../../src/air-vnode/style.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE_SHA = 'd5cdd9610067f89296de41a19c8292cc3259489e';
const MIRRORED_REL_FILES = [
  'src/air-vnode/inline-core-adapter.mjs',
  'src/air-vnode/style.mjs',
  'src/air-style/kernel-tree-encode.mjs',
];
const WASM_PATH = path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm');
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(fs.readFileSync(WASM_PATH)));

function gitShow(rel) {
  return execFileSync('git', ['show', `${BASELINE_SHA}:${rel}`], {
    cwd: REPO_ROOT,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
}

function rewriteImports(source, relInRepo, mirrorPathsByRel) {
  const subdir = path.posix.dirname(relInRepo);
  return source.replace(
    /(\bfrom\s*['"])(\.[^'"]+)(['"])/g,
    (full, pre, spec, post) => {
      const targetRel = path.posix.normalize(path.posix.join(subdir, spec));
      const mirrored = mirrorPathsByRel.get(targetRel);
      const targetAbs = mirrored || path.join(REPO_ROOT, ...targetRel.split('/'));
      return `${pre}${pathToFileURL(targetAbs).href}${post}`;
    },
  );
}

async function loadBaselineModules() {
  const outDir = path.join(REPO_ROOT, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(outDir, 'm1052-inline-stage-base-'));
  try {
    const mirrorPathsByRel = new Map();
    for (const rel of MIRRORED_REL_FILES) {
      const filePath = path.join(dir, ...rel.split('/'));
      mirrorPathsByRel.set(rel, filePath);
    }
    for (const rel of MIRRORED_REL_FILES) {
      const filePath = mirrorPathsByRel.get(rel);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const source = rewriteImports(gitShow(rel), rel, mirrorPathsByRel);
      fs.writeFileSync(filePath, source, 'utf8');
    }
    const adapter = await import(pathToFileURL(mirrorPathsByRel.get('src/air-vnode/inline-core-adapter.mjs')).href);
    const style = await import(pathToFileURL(mirrorPathsByRel.get('src/air-vnode/style.mjs')).href);
    const tree = await import(pathToFileURL(mirrorPathsByRel.get('src/air-style/kernel-tree-encode.mjs')).href);
    return { dir, adapter, style, tree };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRecordingBinding() {
  const ex = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const trace = [];
  const growEvery = { n: 0, next: 0 };
  const spanBytes = (ptr, len) => {
    const p = ptr >>> 0;
    const l = len >>> 0;
    return l > 0
      ? Array.from(new Uint8Array(ex.memory.buffer, p, l))
      : [];
  };
  const wrapped = {
    ...ex,
    air_style_input_ensure(bytes) {
      const size = bytes >>> 0;
      trace.push(['ensure', size]);
      if (growEvery.n > 0) {
        growEvery.next += 1;
        if (growEvery.next % growEvery.n === 0) {
          ex.memory.grow(1);
        }
      }
      return ex.air_style_input_ensure(size) >>> 0;
    },
    air_style_inline_parse_css_text(ptr, len) {
      trace.push(['parse', ptr >>> 0, len >>> 0, spanBytes(ptr, len)]);
      return ex.air_style_inline_parse_css_text(ptr, len) >>> 0;
    },
    air_style_inline_set_property(np, nl, vp, vl, pp, pl) {
      trace.push([
        'set',
        np >>> 0, nl >>> 0, spanBytes(np, nl),
        vp >>> 0, vl >>> 0, spanBytes(vp, vl),
        pp >>> 0, pl >>> 0, spanBytes(pp, pl),
      ]);
      return ex.air_style_inline_set_property(np, nl, vp, vl, pp, pl) >>> 0;
    },
    air_style_inline_validate_longhand(np, nl, vp, vl) {
      trace.push(['validate', np >>> 0, nl >>> 0, spanBytes(np, nl), vp >>> 0, vl >>> 0, spanBytes(vp, vl)]);
      return ex.air_style_inline_validate_longhand(np, nl, vp, vl) >>> 0;
    },
    air_style_inline_is_dynamic(p, l) {
      trace.push(['dynamic', p >>> 0, l >>> 0, spanBytes(p, l)]);
      return ex.air_style_inline_is_dynamic(p, l) >>> 0;
    },
  };
  return { ex, trace, growEvery, binding: { exports: wrapped, memory: ex.memory } };
}

function normalizeError(err) {
  return {
    name: err && err.name,
    code: err && err.code,
    message: err && err.message,
    operation: err && err.operation,
  };
}

function captureOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, error: normalizeError(err) };
  }
}

const OPTIONS = Object.freeze({
  viewport: Object.freeze({ width: 1280, height: 720 }),
  schemaRev: 3,
});

const CSS_TEXTS = [
  'color: red',
  'margin: 1px 2px; color: blue',
  'font-family: "PingFang SC", sans-serif; content: "🚀🎨"; --brand: #ff00aa',
  'content: "引号 \\"inner\\" ; 冒号: a:b:c"; color: rgb(1, 2, 3) !important',
  '--payload: {"k":"a;b:c","arr":[1,2,3]}; border: 1px solid rgba(0,0,0,0.5); padding: 3px 4px 5px 6px',
  'font-size: 14px',
  'background: linear-gradient(90deg, rgba(10,20,30,0.8), #abcdef) no-repeat center / cover, url("a;b:c.png")',
  '--中文自定义: "值:一;二"; content: "✨😀🎉中文混排"',
  `font-family: "${'长'.repeat(90)}😀"; content: "${'quote \\" ; : 混'.repeat(40)}"; --tail: end`,
  '   ',
  '',
];

const PROP_POOL = [
  ['color', 'red'],
  ['color', 'rgba(12, 34, 56, 0.75)'],
  ['backgroundColor', '#12ab34'],
  ['marginTop', '13px'],
  ['fontSize', '16px'],
  ['fontFamily', '"中文黑体", "Noto Sans 😀", sans-serif'],
  ['content', '"说 \\"你好\\"; a:b:c"'],
  ['--theme-json', '{"color":"red","sep":";:"}'],
  ['border', '1px solid #333'],
  ['width', 'calc(100% - 20px)'],
  ['zIndex', '42'],
  ['--emoji', '🚀🎨✨😀'],
];

function randomCssText(rng) {
  const count = 1 + Math.floor(rng() * 4);
  const parts = [];
  for (let i = 0; i < count; i++) {
    const [name, value] = PROP_POOL[Math.floor(rng() * PROP_POOL.length)];
    const kebab = name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
    const suffix = rng() < 0.3 ? ' !important' : '';
    parts.push(`${kebab}: ${value}${suffix}`);
  }
  if (rng() < 0.15) parts.push(`--dyn-${Math.floor(rng() * 400)}: "v:${Math.floor(rng() * 9999)};x"`);
  return parts.join('; ');
}

function buildTreeFor(styleValue) {
  return {
    nodeId: 1,
    tagName: '#DOCUMENT',
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    childNodes: [
      {
        nodeId: 2,
        tagName: 'DIV',
        textContent: '',
        className: 'item',
        attributes: { id: 'n1' },
        style: styleValue,
        childNodes: [],
      },
    ],
  };
}

function makeStyleVariant(kind, createDecl, rng, i) {
  if (kind === 0) return CSS_TEXTS[i % CSS_TEXTS.length];
  if (kind === 1) return randomCssText(rng);
  if (kind === 2) {
    const decl = createDecl();
    const n = 1 + (i % 4);
    for (let k = 0; k < n; k++) {
      const [name, value] = PROP_POOL[(i * 3 + k * 5) % PROP_POOL.length];
      decl.setProperty(name, value, (i + k) % 5 === 0 ? 'important' : '');
    }
    return decl;
  }
  if (kind === 3) {
    return {
      color: PROP_POOL[i % PROP_POOL.length][1],
      fontSize: `${10 + (i % 20)}px`,
      '--obj': `val:${i};"q"`,
    };
  }
  return CSS_TEXTS[(i * 7 + 3) % CSS_TEXTS.length];
}

const baseline = await loadBaselineModules();
const baseEnsurePrev = fs.existsSync(baseline.dir);

test.after(() => {
  if (baseEnsurePrev) fs.rmSync(baseline.dir, { recursive: true, force: true });
});

test('M1052 1,000+ inline style encodings match fixed-sha baseline bytes, staged spans and FIFO cache counters', () => {
  const baseEnv = makeRecordingBinding();
  const curEnv = makeRecordingBinding();
  baseEnv.growEvery.n = 17;
  curEnv.growEvery.n = 17;

  const baseAdapter = baseline.adapter.createInlineCoreAdapter(baseEnv.binding);
  const curAdapter = currentAdapterModule.createInlineCoreAdapter(curEnv.binding);

  const prevBaseProvider = baseline.adapter.getInlineCoreAdapterProvider();
  const prevCurProvider = currentAdapterModule.getInlineCoreAdapterProvider();
  try {
    baseline.adapter.clearInlineCoreAdapterEncodeCache();
    currentAdapterModule.clearInlineCoreAdapterEncodeCache();
    baseline.adapter.setInlineCoreAdapterProvider(() => baseAdapter);
    currentAdapterModule.setInlineCoreAdapterProvider(() => curAdapter);

    const rngBase = mulberry32(0x1052ab);
    const rngCur = mulberry32(0x1052ab);
    for (let i = 0; i < 1000; i++) {
      const kind = i % 5;
      const styleBase = makeStyleVariant(kind, baseline.style.createStyleDeclaration, rngBase, i);
      const styleCur = makeStyleVariant(kind, currentCreateStyleDeclaration, rngCur, i);
      const rootBase = buildTreeFor(styleBase);
      const rootCur = buildTreeFor(styleCur);

      const expectedBytes = baseline.tree.encodeTreeV2(rootBase, OPTIONS);
      const actualBytes = currentEncodeTreeV2(rootCur, OPTIONS);
      assert.ok(actualBytes instanceof Uint8Array, `iter ${i}: Uint8Array`);
      assert.equal(actualBytes.byteLength, expectedBytes.byteLength, `iter ${i}: byteLength`);
      assert.equal(actualBytes.byteOffset, expectedBytes.byteOffset, `iter ${i}: byteOffset`);
      assert.equal(actualBytes.buffer.byteLength, expectedBytes.buffer.byteLength, `iter ${i}: backing buffer byteLength`);
      assert.deepStrictEqual(actualBytes, expectedBytes, `iter ${i}: encodeTreeV2 bytes`);

      const css = CSS_TEXTS[i % CSS_TEXTS.length] || randomCssText(mulberry32(i + 1));
      const [name, value] = PROP_POOL[(i * 7) % PROP_POOL.length];
      const prio = i % 4 === 0 ? 'important' : '';
      assert.deepStrictEqual(
        captureOutcome(() => curAdapter.parseCssText(css)),
        captureOutcome(() => baseAdapter.parseCssText(css)),
        `iter ${i}: parseCssText outcome`,
      );
      assert.deepStrictEqual(
        captureOutcome(() => curAdapter.expandNewProperty(name, value, prio)),
        captureOutcome(() => baseAdapter.expandNewProperty(name, value, prio)),
        `iter ${i}: expandNewProperty outcome`,
      );
      assert.deepStrictEqual(
        captureOutcome(() => curAdapter.validateLonghand(name, value)),
        captureOutcome(() => baseAdapter.validateLonghand(name, value)),
        `iter ${i}: validateLonghand outcome`,
      );
      assert.deepStrictEqual(
        captureOutcome(() => curAdapter.isDynamic(value)),
        captureOutcome(() => baseAdapter.isDynamic(value)),
        `iter ${i}: isDynamic outcome`,
      );
      assert.deepStrictEqual(
        captureOutcome(() => curAdapter.serializeEntries([[name, value, prio], ['--x', `v${i};:😀`, '']])),
        captureOutcome(() => baseAdapter.serializeEntries([[name, value, prio], ['--x', `v${i};:😀`, '']])),
        `iter ${i}: serializeEntries outcome`,
      );
    }

    // Extra churn over >256 distinct tuples to force ring-buffer wrap-around and FIFO evictions.
    const churnRng1 = mulberry32(0xfeed01);
    const churnRng2 = mulberry32(0xfeed01);
    for (let i = 0; i < 700; i++) {
      const cssB = randomCssText(churnRng1);
      const cssC = randomCssText(churnRng2);
      assert.equal(cssC, cssB);
      const rB = captureOutcome(() => baseAdapter.parseCssText(cssB));
      const rC = captureOutcome(() => curAdapter.parseCssText(cssC));
      assert.deepStrictEqual(rC, rB, `churn ${i}: parseCssText`);
      const vB = captureOutcome(() => baseAdapter.validateLonghand('width', `${i % 97}px`));
      const vC = captureOutcome(() => curAdapter.validateLonghand('width', `${i % 97}px`));
      assert.deepStrictEqual(vC, vB, `churn ${i}: validateLonghand`);
    }

    assert.deepStrictEqual(
      currentAdapterModule.getInlineCoreAdapterEncodeCacheStats(),
      baseline.adapter.getInlineCoreAdapterEncodeCacheStats(),
      'encode cache counters and FIFO occupancy match baseline',
    );
    const stats = currentAdapterModule.getInlineCoreAdapterEncodeCacheStats();
    assert.ok(stats.hits > 0, 'warm encode-cache hits were exercised');
    assert.ok(stats.evictions > 0, 'FIFO evictions were exercised');

    const len = Math.min(baseEnv.trace.length, curEnv.trace.length);
    assert.equal(curEnv.trace.length, baseEnv.trace.length, 'kernel/ensure call count matches baseline');
    for (let i = 0; i < len; i++) {
      const b = baseEnv.trace[i];
      const c = curEnv.trace[i];
      if (b[0] === 'ensure' || b[0] === 'parse' && b[2] === 0) continue;
      assert.equal(c[0], b[0], `trace ${i} kind`);
      if (b[0] === 'parse' || b[0] === 'dynamic') {
        assert.deepStrictEqual(c[3], b[3], `trace ${i} span bytes`);
        assert.equal(c[2], b[2], `trace ${i} span len`);
      } else if (b[0] === 'validate') {
        assert.deepStrictEqual(c[3], b[3], `trace ${i} name bytes`);
        assert.deepStrictEqual(c[6], b[6], `trace ${i} value bytes`);
      } else if (b[0] === 'set') {
        assert.deepStrictEqual(c[3], b[3], `trace ${i} name bytes`);
        assert.deepStrictEqual(c[6], b[6], `trace ${i} value bytes`);
        assert.deepStrictEqual(c[9], b[9], `trace ${i} prio bytes`);
      }
    }
  } finally {
    baseline.adapter.setInlineCoreAdapterProvider(prevBaseProvider);
    currentAdapterModule.setInlineCoreAdapterProvider(prevCurProvider);
  }
});

test('M1052 first returned buffer and entries stay byte-identical after 50 subsequent distinct encodings', () => {
  const baseEnv = makeRecordingBinding();
  const curEnv = makeRecordingBinding();
  const baseAdapter = baseline.adapter.createInlineCoreAdapter(baseEnv.binding);
  const curAdapter = currentAdapterModule.createInlineCoreAdapter(curEnv.binding);

  const prevBaseProvider = baseline.adapter.getInlineCoreAdapterProvider();
  const prevCurProvider = currentAdapterModule.getInlineCoreAdapterProvider();
  try {
    baseline.adapter.setInlineCoreAdapterProvider(() => baseAdapter);
    currentAdapterModule.setInlineCoreAdapterProvider(() => curAdapter);

    const firstRootB = buildTreeFor(baseline.style.createStyleDeclaration());
    firstRootB.childNodes[0].style.cssText = 'color: red';
    const firstDeclC = currentCreateStyleDeclaration();
    firstDeclC.cssText = 'color: red';
    const firstRootC = buildTreeFor(firstDeclC);
    const firstBytes = currentEncodeTreeV2(firstRootC, OPTIONS);
    const firstBytesExpected = baseline.tree.encodeTreeV2(firstRootB, OPTIONS);
    const snapshot = firstBytes.slice();

    const firstEntries = curAdapter.parseCssText('color: teal; font-family: "中文 😀"; --k: "a;b:c"');
    const firstEntriesExpected = baseAdapter.parseCssText('color: teal; font-family: "中文 😀"; --k: "a;b:c"');
    const entriesSnapshot = firstEntries.map((e) => [e[0], e[1], e[2]]);

    for (let j = 0; j < 50; j++) {
      const css = `color: hsl(${j * 7}, 50%, 40%); margin: ${j}px ${j + 1}px; --step: "${j};:${'中'.repeat(j % 5)}"`;
      const declC = currentCreateStyleDeclaration();
      declC.cssText = css;
      const declB = baseline.style.createStyleDeclaration();
      declB.cssText = css;
      const rbC = buildTreeFor(declC);
      const rbB = buildTreeFor(declB);
      const outC = currentEncodeTreeV2(rbC, OPTIONS);
      const outB = baseline.tree.encodeTreeV2(rbB, OPTIONS);
      assert.deepStrictEqual(outC, outB, `follow-up ${j}: encodeTreeV2 bytes`);
      assert.notStrictEqual(outC.buffer, firstBytes.buffer, `follow-up ${j}: fresh backing ArrayBuffer`);
      assert.deepStrictEqual(curAdapter.parseCssText(css), baseAdapter.parseCssText(css), `follow-up ${j}: parseCssText`);
      assert.deepStrictEqual(
        curAdapter.expandNewProperty('background', `rgb(${j}, ${j + 1}, ${j + 2})`, ''),
        baseAdapter.expandNewProperty('background', `rgb(${j}, ${j + 1}, ${j + 2})`, ''),
        `follow-up ${j}: expandNewProperty`,
      );
    }

    assert.equal(firstBytes.byteOffset, snapshot.byteOffset);
    assert.equal(firstBytes.byteLength, snapshot.byteLength);
    assert.deepStrictEqual(firstBytes, snapshot, 'first returned Uint8Array was not overwritten by later encodings');
    assert.deepStrictEqual(firstBytes, firstBytesExpected, 'first returned Uint8Array still equals baseline bytes');
    assert.deepStrictEqual(firstEntries, entriesSnapshot, 'first parseCssText result was not mutated by later calls');
    assert.deepStrictEqual(firstEntries, firstEntriesExpected, 'first parseCssText result still equals baseline');
  } finally {
    baseline.adapter.setInlineCoreAdapterProvider(prevBaseProvider);
    currentAdapterModule.setInlineCoreAdapterProvider(prevCurProvider);
  }
});

test('M1052 invalid and lone-surrogate inputs throw baseline-identical error types and messages', () => {
  const baseEnv = makeRecordingBinding();
  const curEnv = makeRecordingBinding();
  const baseAdapter = baseline.adapter.createInlineCoreAdapter(baseEnv.binding);
  const curAdapter = currentAdapterModule.createInlineCoreAdapter(curEnv.binding);

  const badInputs = [
    '\ud800',
    '\udc00',
    'abc\ud800',
    'abc\ud800def',
    'a\udc00b',
    '中文\ud800尾',
    'ok😀\udc00bad',
  ];
  for (const s of badInputs) {
    assert.deepStrictEqual(
      captureOutcome(() => curAdapter.parseCssText(s)),
      captureOutcome(() => baseAdapter.parseCssText(s)),
      `parseCssText invalid input ${JSON.stringify(s)}`,
    );
    assert.deepStrictEqual(
      captureOutcome(() => curAdapter.isDynamic(s)),
      captureOutcome(() => baseAdapter.isDynamic(s)),
      `isDynamic invalid input ${JSON.stringify(s)}`,
    );
    assert.deepStrictEqual(
      captureOutcome(() => curAdapter.validateLonghand('color', s)),
      captureOutcome(() => baseAdapter.validateLonghand('color', s)),
      `validateLonghand invalid input ${JSON.stringify(s)}`,
    );
    assert.deepStrictEqual(
      captureOutcome(() => curAdapter.expandNewProperty('color', s, '')),
      captureOutcome(() => baseAdapter.expandNewProperty('color', s, '')),
      `expandNewProperty invalid input ${JSON.stringify(s)}`,
    );
    assert.deepStrictEqual(
      captureOutcome(() => curAdapter.expandNewProperty(s, 'red', '')),
      captureOutcome(() => baseAdapter.expandNewProperty(s, 'red', '')),
      `expandNewProperty invalid name ${JSON.stringify(s)}`,
    );
  }

  assert.deepStrictEqual(
    captureOutcome(() => curAdapter.expandNewProperty(123, 'red', '')),
    captureOutcome(() => baseAdapter.expandNewProperty(123, 'red', '')),
    'non-string name INVALID_INPUT',
  );
  assert.deepStrictEqual(
    captureOutcome(() => curAdapter.serializeEntries('nope')),
    captureOutcome(() => baseAdapter.serializeEntries('nope')),
    'serializeEntries non-array INVALID_INPUT',
  );
});

test('M1052 stageEncoded staging failure (air_style_input_ensure -> 0) matches baseline error', () => {
  const ex1 = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const ex2 = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const makeZeroEnsure = (ex) => ({
    exports: { ...ex, air_style_input_ensure: () => 0 },
    memory: ex.memory,
  });
  const a1 = baseline.adapter.createInlineCoreAdapter(makeZeroEnsure(ex1));
  const a2 = currentAdapterModule.createInlineCoreAdapter(makeZeroEnsure(ex2));
  assert.deepStrictEqual(
    captureOutcome(() => a2.validateLonghand('color', 'red')),
    captureOutcome(() => a1.validateLonghand('color', 'red')),
  );
});
