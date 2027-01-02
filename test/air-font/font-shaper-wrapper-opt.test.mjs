/**
 * M1121 FONTSHAPERWRAPOPT: font-shaper.mjs fs_* wrapper marshalling allocation cuts.
 *
 * Differential parity against the pinned 40-hex BASELINE_COMMIT module (sha256 +
 * git cat-file -s verified, loaded from git show into a temp .mjs outside the repo),
 * explicit cross-call result ownership isolation, and deterministic non-wall-clock
 * allocation teeth (Symbol.iterator getter / iterator step counts on code-point inputs).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-font/font-shaper.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const BASELINE_COMMIT = 'f98f9faaea7796c71427c732f2038ecb8eb28534';
const BASELINE_SOURCE_SHA256 = '311d46630e9667aaf23d6a3695ef1db0fea47d57d884632f53128086246f3bd2';
const BASELINE_SOURCE_BYTES = 101684;

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_PRESENT = fs.existsSync(WASM_URL);
const WASM_BYTES = WASM_PRESENT ? new Uint8Array(fs.readFileSync(WASM_URL)) : null;

let baselineTempDir = null;
let baselineModulePromise = null;

async function loadBaselineModule() {
  if (baselineModulePromise) return baselineModulePromise;
  baselineModulePromise = (async () => {
    const spec = `${BASELINE_COMMIT}:src/air-font/font-shaper.mjs`;
    const raw = execFileSync('git', ['cat-file', 'blob', spec], {
      cwd: REPO_ROOT,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(raw.byteLength, BASELINE_SOURCE_BYTES, 'baseline git blob byte size matches pin');
    assert.equal(
      crypto.createHash('sha256').update(raw).digest('hex'),
      BASELINE_SOURCE_SHA256,
      'baseline git blob sha256 matches pin',
    );
    assert.ok(execFileSync('git', ['cat-file', '-s', spec], { cwd: REPO_ROOT }).toString().trim() !== '0');

    const graphemeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/grapheme-break.mjs')).href;
    const adapterUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/font-core-adapter.mjs')).href;
    let source = raw.toString('utf8');
    source = source
      .replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`)
      .replace(/from\s+'\.\/font-core-adapter\.mjs'/g, `from '${adapterUrl}'`);

    baselineTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1121-font-shaper-base-'));
    const filePath = path.join(baselineTempDir, 'font-shaper-baseline.mjs');
    fs.writeFileSync(filePath, source, { encoding: 'utf8' });
    return import(pathToFileURL(filePath).href);
  })();
  return baselineModulePromise;
}

test.after(() => {
  if (baselineTempDir) {
    try { fs.rmSync(baselineTempDir, { recursive: true, force: true }); } catch { /* best effort */ }
    baselineTempDir = null;
  }
});

function snapshotError(err) {
  return {
    threw: true,
    name: err && err.name,
    code: err && err.code,
    message: err && err.message,
    nativeCode: err && err.nativeCode,
    parseErrorCode: err && err.parseErrorCode,
  };
}

function capture(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (err) {
    return snapshotError(err);
  }
}

function serializableResult(value) {
  if (value instanceof Float32Array) return { f32: Array.from(value) };
  if (value instanceof Uint8Array) return { u8: Array.from(value) };
  if (Array.isArray(value)) return value.map(serializableResult);
  if (value && typeof value === 'object') {
    if (value.faceRec && value.face) return { handle: true, id: value.id };
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'fontHash') {
        out[key] = value[key];
      } else {
        out[key] = serializableResult(value[key]);
      }
    }
    return out;
  }
  return value;
}

function runScenario(mod) {
  const shaper = mod.createFontShaper({ wasmBytes: WASM_BYTES });
  const fontA = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const fontB = buildMinimalTtf({ unitsPerEm: 2048, includeKern: false });

  const steps = [];
  const record = (label, fn) => {
    const outcome = capture(fn);
    steps.push([label, outcome.threw ? outcome : serializableResult(outcome.value)]);
    return outcome.threw ? undefined : outcome.value;
  };

  record('no-face-metrics', () => shaper.getMetrics());
  record('no-face-advance', () => shaper.getAdvance(65));
  record('no-face-advances', () => shaper.getAdvances('AV'));
  record('no-face-kern', () => shaper.getKern(65, 86));
  record('no-face-check', () => shaper.checkShaping('AV'));

  const faceA = shaper.openFace(fontA, { family: 'Alpha', fontSizePx: 20, weight: 400 });
  const faceB = shaper.openFace(fontA, { family: 'Alpha', fontSizePx: 20, weight: 700, style: 'bold' });
  const faceC = shaper.openFace(fontB, { family: 'Beta', fontSizePx: 14, weight: 400 });
  const faceVar = shaper.openFace(fontA, { family: 'VarFam', fontSizePx: 24, variations: [{ tag: 'wght', value: 650 }] });

  const strings = [
    '',
    'A',
    'Hello AV ToWaRd',
    '中文测试中文字符',
    '😀A中V😀',
    'AV\n中\r\n😀\t混合文本\n',
    'A\uD800B\uDC00',
    'AV中😀断行边界测试文本 '.repeat(48),
  ];
  const sizes = [12, 16, 20, 36];
  const faces = [faceA, faceB, faceC, faceVar];
  const descriptors = [
    { family: 'Alpha', sizePx: 20, weight: 400 },
    { family: 'Alpha', sizePx: 32, weight: 'bold' },
    { family: 'Beta', fontSizePx: 18 },
    { family: 'Missing', fallbackFamilies: 'Beta', sizePx: 22 },
    { family: 'VarFam', sizePx: 24, variations: [{ tag: 'wght', value: 650 }] },
  ];

  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < strings.length; i += 1) {
      const s = strings[i];
      const face = faces[i % faces.length];
      const size = sizes[i % sizes.length];
      record(`adv-str-${round}-${i}-face`, () => shaper.getAdvances(face, s));
      record(`adv-str-${round}-${i}-def`, () => shaper.getAdvances(s));
      record(`adv-str-${round}-${i}-desc`, () => shaper.getAdvances(descriptors[i % descriptors.length], s));
      record(`check-str-${round}-${i}`, () => shaper.checkShaping(face, s));
      record(`check-str-def-${round}-${i}`, () => shaper.checkShaping(s));
      record(`metrics-${round}-${i}`, () => shaper.getMetrics({ family: face.family, sizePx: size, weight: face.weight }));
    }
  }

  const cpArrays = [
    [],
    [65],
    [65, 86, 0x4e2d, 0x1f600],
    ['A', '中', '😀'],
    Int32Array.from([65, 86, 65, 86]),
    Uint32Array.from([0x4e2d, 0x1f600, 0x41]),
    new Set([65, 86, 0x4e2d]),
    new Uint8Array([65, 86, 65]),
  ];
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < cpArrays.length; i += 1) {
      record(`arr-${round}-${i}`, () => shaper.getAdvances(faceA, cpArrays[i]));
      record(`arr-check-${round}-${i}`, () => shaper.checkShaping(faceA, cpArrays[i]));
    }
  }

  for (const size of sizes) {
    for (const cp of [65, 86, 0x4e00, 0x4e2d, 0x1f600, 0, 0x10ffff]) {
      record(`ga-${size}-${cp}-handle`, () => shaper.getAdvance(faceA, cp));
      record(`ga-${size}-${cp}-rev`, () => shaper.getAdvance(cp, { family: 'Alpha', sizePx: size }));
      record(`ga-${size}-${cp}-str`, () => shaper.getAdvance({ family: 'Alpha', sizePx: size }, String.fromCodePoint(cp)));
      record(`kern-${size}-${cp}`, () => shaper.getKern({ family: 'Alpha', sizePx: size }, 65, cp));
      record(`kern-alias-${size}-${cp}`, () => shaper.kern(faceA, 65, cp));
      record(`kerning-alias-${size}-${cp}`, () => shaper.getKerning(65, cp));
    }
    record(`numeric-size-adv-${size}`, () => shaper.getAdvance(size, 65));
    record(`font-metrics-desc-${size}`, () => shaper.fontMetrics({ family: 'Alpha', fontSizePx: size }));
    record(`font-metrics-bytes-${size}`, () => shaper.fontMetrics(fontA, { fontSizePx: size }));
  }
  record('font-metrics-tuple', () => shaper.fontMetrics(1000, -800, 200, -10));

  const out = new Float32Array(16).fill(-7);
  record('out-filled', () => shaper.getAdvances(faceA, 'AV中😀', out));
  steps.push(['out-tail', Array.from(out)]);
  record('out-2arg-short', () => shaper.getAdvances('AV中', new Float32Array(1)));

  const provider = shaper.toMetricsProvider({ family: 'Alpha', sizePx: 20 });
  record('provider-adv', () => provider.getAdvance(undefined, 65));
  record('provider-kern', () => provider.getKern({ family: 'Alpha', sizePx: 20 }, 65, 86));
  record('provider-metrics', () => provider.getMetrics({ family: 'Alpha', sizePx: 20 }));

  const layoutTexts = ['', 'AV ToWaRd 中文混排 😀 emoji wrap test', '中文字符自动换行边界测试文本，包含标点。第二行 AVATAR。'.repeat(6)];
  for (let i = 0; i < layoutTexts.length; i += 1) {
    for (const maxWidth of [40, 96, 180]) {
      const res = capture(() => layoutText({
        text: layoutTexts[i],
        font: { family: 'Alpha', sizePx: 16, weight: 400, style: 'normal' },
        maxWidth,
        lineHeightPx: 20,
        metricsProvider: provider,
      }));
      if (res.threw) {
        steps.push([`layout-${i}-${maxWidth}`, res]);
      } else {
        steps.push([`layout-${i}-${maxWidth}`, serializableResult({
          lines: res.value.lines.map((line) => ({ text: line.text, width: line.width, start: line.start, end: line.end })),
          width: res.value.width,
          height: res.value.height,
        })]);
      }
    }
  }

  const badCalls = [
    () => shaper.getAdvance(faceA, 'AV'),
    () => shaper.getAdvance(faceA, '😀A'),
    () => shaper.getAdvance(faceA, ''),
    () => shaper.getAdvance(faceA, -1),
    () => shaper.getAdvance(faceA, 0x110000),
    () => shaper.getAdvance(faceA, 1.5),
    () => shaper.getAdvance(faceA, null),
    () => shaper.getAdvance(faceA, {}),
    () => shaper.getAdvance(faceA, Symbol('x')),
    () => shaper.getKern(faceA, 'AB', 65),
    () => shaper.getKern(faceA, 65, -4),
    () => shaper.getAdvances(faceA, 123),
    () => shaper.getAdvances(faceA, [65, -1]),
    () => shaper.getAdvances(faceA, [65, 'AV']),
    () => shaper.getAdvances(faceA, 'AV', new Float32Array(1)),
    () => shaper.checkShaping(faceA, [65, 0x110000]),
    () => shaper.getMetrics({ family: 'NoSuchFamilyAtAll' }),
    () => shaper.openFace(new Uint8Array(0)),
    () => shaper.openFace(fontA, { fontSizePx: 0 }),
    () => shaper.openFace(fontA, { fontSizePx: -3 }),
    () => shaper.openFace(fontA, { faceIndex: -1 }),
    () => shaper.openFace(fontA, { variations: [{ tag: 'bad', value: 1 }] }),
    () => shaper.openFace(fontA, { variations: [{ tag: 'wght', value: NaN }] }),
    () => shaper.fontMetrics(new Uint8Array([1, 2, 3, 4]), { fontSizePx: 16 }),
    () => shaper.fontMetrics(0, -1, 'x', 0),
  ];
  for (let i = 0; i < badCalls.length; i += 1) {
    const outcome = capture(badCalls[i]);
    assert.ok(outcome.threw, `badCalls[${i}] expected to throw`);
    steps.push([`bad-${i}`, outcome]);
  }

  const disposed = mod.createFontShaper({ wasmBytes: WASM_BYTES });
  disposed.openFace(fontA, { family: 'Doomed', fontSizePx: 16 });
  disposed.dispose();
  steps.push(['disposed-advance', capture(() => disposed.getAdvance(65))]);
  steps.push(['disposed-metrics', capture(() => disposed.getMetrics())]);
  steps.push(['disposed-batch', capture(() => disposed.getAdvances('AV'))]);

  return steps;
}

test('M1121 integrity: fixed 40-hex BASELINE_COMMIT, pinned baseline blob, unchanged exports and fn.length, LF pure ESM', async () => {
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);
  assert.equal(BASELINE_COMMIT, 'f98f9faaea7796c71427c732f2038ecb8eb28534');
  const base = await loadBaselineModule();

  const baseExports = Object.keys(base).sort();
  const curExports = Object.keys(currentModule).sort();
  assert.deepStrictEqual(curExports, baseExports, 'exported names and count unchanged');

  for (const key of baseExports) {
    const b = base[key];
    const c = currentModule[key];
    if (typeof b === 'function') {
      assert.equal(typeof c, 'function', `${key} stays a function`);
      assert.equal(c.length, b.length, `${key}.length unchanged (${b.length})`);
      assert.equal(c.name, b.name, `${key}.name unchanged`);
    }
  }

  const protoKeys = Object.getOwnPropertyNames(base.AirFontShaper.prototype).sort();
  assert.deepStrictEqual(Object.getOwnPropertyNames(currentModule.AirFontShaper.prototype).sort(), protoKeys);
  for (const key of protoKeys) {
    if (key === 'constructor') continue;
    const b = base.AirFontShaper.prototype[key];
    const c = currentModule.AirFontShaper.prototype[key];
    if (typeof b === 'function') {
      assert.equal(typeof c, 'function', `prototype.${key} stays a function`);
      assert.equal(c.length, b.length, `prototype.${key}.length unchanged`);
    }
  }

  const srcUrl = new URL('../../src/air-font/font-shaper.mjs', import.meta.url);
  const raw = fs.readFileSync(srcUrl);
  assert.equal(raw.includes(Buffer.from('\r')), false, 'font-shaper.mjs uses pure LF');
  const text = raw.toString('utf8');
  assert.equal(/(?:from|import)\s*['"(]node:/.test(text), false, 'no node: imports');
  assert.equal(/\beval\s*\(/.test(text), false, 'no eval');
  assert.equal(/new\s+Function\b/.test(text), false, 'no new Function');

  const selfStat = fs.statSync(fileURLToPath(import.meta.url));
  assert.ok(selfStat.size > 1000, `test file size ${selfStat.size} > 1000B`);
});

test('M1121 differential parity vs BASELINE_COMMIT: CJK/emoji/long/empty/wrap/sizes/weights/errors deepStrictEqual', async (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const base = await loadBaselineModule();
  const baseSteps = runScenario(base);
  const curSteps = runScenario(currentModule);
  assert.equal(curSteps.length, baseSteps.length);
  assert.deepStrictEqual(curSteps, baseSteps);

  // Exercise an external system font when present (skipped cleanly when absent).
  const candidates = [
    'C:\\Windows\\Fonts\\msyh.ttc',
    'C:\\Windows\\Fonts\\simhei.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/System/Library/Fonts/PingFang.ttc',
  ];
  const fontPath = candidates.find((p) => fs.existsSync(p));
  if (!fontPath) {
    t.diagnostic('no external system font found; external-font parity item skipped (synthetic fixture parity ran in full)');
    return;
  }
  await t.test('external system font parity (non-skipped only when font exists)', () => {
    const bytes = new Uint8Array(fs.readFileSync(fontPath));
    const runExt = (mod) => {
      const shaper = mod.createFontShaper({ wasmBytes: WASM_BYTES });
      const face = shaper.openFace(bytes, { family: 'SysExt', fontSizePx: 22 });
      const sample = 'AV中文测试😀🙂边界 wrapping 123';
      return {
        metrics: serializableResult(shaper.getMetrics(face)),
        advances: Array.from(shaper.getAdvances(face, sample)),
        kern: shaper.getKern(face, 65, 86),
        check: serializableResult(shaper.checkShaping(face, sample)),
        wrapped: serializableResult(layoutText({
          text: sample.repeat(4),
          font: { family: 'SysExt', sizePx: 22 },
          maxWidth: 90,
          metricsProvider: shaper.toMetricsProvider(),
        }).lines.map((l) => ({ text: l.text, width: l.width }))),
      };
    };
    assert.deepStrictEqual(runExt(currentModule), runExt(base));
  });
});

test('M1121 ownership isolation: returned arrays/objects are independent across calls and paths', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const shaper = currentModule.createFontShaper({ wasmBytes: WASM_BYTES });
  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const face = shaper.openFace(fontBytes, { family: 'Own', fontSizePx: 20 });
  const text = 'AV中😀ToWaRd';
  const expected = Array.from(shaper.getAdvances(face, text));

  // All-cached path returns fresh unshared Float32Array buffers.
  const r1 = shaper.getAdvances(face, text);
  const r2 = shaper.getAdvances(face, text);
  assert.notStrictEqual(r1, r2);
  assert.notStrictEqual(r1.buffer, r2.buffer);
  assert.deepStrictEqual(Array.from(r1), expected);
  assert.deepStrictEqual(Array.from(r2), expected);
  r1.fill(-12345);
  assert.deepStrictEqual(Array.from(r2), expected, 'mutating call 1 result does not pollute call 2 result');
  assert.deepStrictEqual(Array.from(shaper.getAdvances(face, text)), expected, 'mutating call 1 result does not pollute call 3');

  // Mixed/uncached path also returns fresh unshared arrays.
  const m1 = shaper.getAdvances(face, 'AV中😀Zqx');
  const m2 = shaper.getAdvances(face, 'AV中😀Zqx');
  assert.notStrictEqual(m1, m2);
  assert.notStrictEqual(m1.buffer, m2.buffer);
  const m2Copy = Array.from(m2);
  m1[0] = -777;
  assert.deepStrictEqual(Array.from(m2), m2Copy);

  // Caller-supplied out array contract unchanged (returned by identity).
  const out = new Float32Array(expected.length);
  assert.strictEqual(shaper.getAdvances(face, text, out), out);

  // Object results (getMetrics / fontMetrics / checkShaping) are fresh per call.
  const g1 = shaper.getMetrics(face);
  const g2 = shaper.getMetrics(face);
  assert.notStrictEqual(g1, g2);
  g1.ascent = -999;
  assert.notEqual(shaper.getMetrics(face).ascent, -999);
  assert.equal(g2.ascent, shaper.getMetrics(face).ascent);

  const c1 = shaper.checkShaping(face, text);
  const c2 = shaper.checkShaping(face, text);
  assert.notStrictEqual(c1, c2);
  c1.code = 4242;
  c1.reason = 'corrupted';
  assert.notEqual(shaper.checkShaping(face, text).code, 4242);
  assert.notEqual(c2.code, 4242);

  const f1 = shaper.fontMetrics(face);
  const f2 = shaper.fontMetrics(face);
  assert.notStrictEqual(f1, f2);
});

test('M1121 allocation teeth: Array/Int32Array batches no longer invoke iterator protocol per call', async () => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const base = await loadBaselineModule();

  function measureIteratorMarshalling(mod) {
    const shaper = mod.createFontShaper({ wasmBytes: WASM_BYTES });
    const face = shaper.openFace(buildMinimalTtf({ unitsPerEm: 1000, includeKern: true }), { family: 'Iter', fontSizePx: 20 });
    let iteratorReads = 0;
    let iteratorSteps = 0;

    const makeTracked = (baseObj, protoIter) => {
      const arr = new Array(64);
      for (let i = 0; i < arr.length; i += 1) arr[i] = [65, 86, 0x4e2d, 0x1f600][i % 4];
      const tracked = baseObj === Array ? arr : Int32Array.from(arr);
      Object.defineProperty(tracked, Symbol.iterator, {
        configurable: true,
        get() {
          iteratorReads += 1;
          return () => {
            const inner = protoIter.call(tracked);
            return {
              next() {
                const r = inner.next();
                if (!r.done) iteratorSteps += 1;
                return r;
              },
              [Symbol.iterator]() { return this; },
            };
          };
        },
      });
      return tracked;
    };

    const arrInput = makeTracked(Array, Array.prototype[Symbol.iterator]);
    const i32Input = makeTracked(Int32Array, Int32Array.prototype[Symbol.iterator]);

    // Warm caches identically, then measure cold-ish mixed batches with fresh tail cp per iteration.
    const batches = [];
    const checks = [];
    for (let round = 0; round < 30; round += 1) {
      arrInput[0] = 0x2000 + round;
      i32Input[0] = 0x2100 + round;
      const beforeReads = iteratorReads;
      const beforeSteps = iteratorSteps;
      batches.push(Array.from(shaper.getAdvances(face, arrInput)));
      checks.push(shaper.checkShaping(face, i32Input));
      batches.push(Array.from(shaper.getAdvances(face, i32Input)));
      checks.push(shaper.checkShaping(face, arrInput));
      if (iteratorReads !== beforeReads || iteratorSteps !== beforeSteps) {
        // accumulate via counters above
      }
    }
    return { iteratorReads, iteratorSteps, batches, checks };
  }

  const b = measureIteratorMarshalling(base);
  const c = measureIteratorMarshalling(currentModule);
  assert.deepStrictEqual(c.batches, b.batches, 'getAdvances batches bit-identical with iterator getter present');
  assert.deepStrictEqual(c.checks, b.checks, 'checkShaping results bit-identical with iterator getter present');
  assert.ok(b.iteratorReads > 0 && b.iteratorSteps > 0, `baseline iterates via iterator protocol (reads=${b.iteratorReads}, steps=${b.iteratorSteps})`);
  assert.equal(c.iteratorReads, 0, `optimized Array/Int32Array batches read [Symbol.iterator] 0 times (got ${c.iteratorReads})`);
  assert.equal(c.iteratorSteps, 0, `optimized Array/Int32Array batches run 0 iterator steps (got ${c.iteratorSteps})`);
});

test('M1121 string mutations and shape-pinned internal scratch never leak through public returns', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const shaper = currentModule.createFontShaper({ wasmBytes: WASM_BYTES });
  const fontBytes = buildMinimalTtf();
  shaper.openFace(fontBytes, { family: 'Fast', fontSizePx: 16 });
  // Default-face path reuses internal resolution scratch; public numbers must be exact.
  const a65 = shaper.getAdvance(65);
  const a86 = shaper.getAdvance(86);
  assert.equal(typeof a65, 'number');
  assert.equal(typeof a86, 'number');
  assert.equal(shaper.getAdvance(65), a65);
  assert.notEqual(a65, a86);

  // Memory growth safety: grow linear memory after warm views and verify fresh fills still read live memory.
  const oracle = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  oracle.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(oracle.memory.buffer, oracle.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  assert.equal(oracle.fs_parse_face(0, 16), 0);

  shaper.getAdvances(faceHandleOf(shaper), 'AV中');
  shaper.exports.memory.grow(1);
  const fresh = shaper.getAdvances(faceHandleOf(shaper), 'AV中Q');
  assert.equal(fresh[3], oracle.fs_advance_of('Q'.charCodeAt(0)));
});

function faceHandleOf(shaper) {
  return shaper.face;
}

async function importMutatedCurrent(mutate) {
  const graphemeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/grapheme-break.mjs')).href;
  const adapterUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/font-core-adapter.mjs')).href;
  let source = fs.readFileSync(new URL('../../src/air-font/font-shaper.mjs', import.meta.url), 'utf8');
  source = source
    .replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`)
    .replace(/from\s+'\.\/font-core-adapter\.mjs'/g, `from '${adapterUrl}'`);
  source = mutate(source);
  const url = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  return import(url);
}

test('M1121 mutation negative cases: ownership-aliasing and iterator-loop regressions are caught', async (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }

  // Negative mutation 1: alias getAdvances result arrays onto one shared scratch array.
  const aliasedMod = await importMutatedCurrent((src) => {
    const target = '    const suppliedOut = out instanceof Float32Array ? out : null;\n    const result = suppliedOut !== null ? suppliedOut : new Float32Array(count);';
    assert.ok(src.includes(target), 'mutation 1 anchor found');
    return src.replace(target, '    const suppliedOut = out instanceof Float32Array ? out : null;\n    if (!this._aliasedBatch) this._aliasedBatch = new Float32Array(4096);\n    const result = suppliedOut !== null ? suppliedOut : this._aliasedBatch.subarray(0, count);');
  });
  const s1 = aliasedMod.createFontShaper({ wasmBytes: WASM_BYTES });
  const f1 = s1.openFace(buildMinimalTtf(), { family: 'Mut1', fontSizePx: 16 });
  const a1 = s1.getAdvances(f1, 'AV中');
  const a2 = s1.getAdvances(f1, 'AV中');
  let caughtAliasing = false;
  try {
    assert.notStrictEqual(a1.buffer, a2.buffer);
  } catch {
    caughtAliasing = true;
  }
  assert.equal(caughtAliasing, true, 'ownership-isolation assertion rejects shared-buffer aliasing mutant');

  // Negative mutation 2: force Array/Int32Array inputs back through the allocating iterator loop.
  const iterMod = await importMutatedCurrent((src) => {
    const target = '    } else if (Array.isArray(input) || input instanceof Int32Array || input instanceof Uint32Array) {';
    assert.ok(src.includes(target), 'mutation 2 anchor found');
    return src.replace(target, '    } else if (false && (Array.isArray(input) || input instanceof Int32Array || input instanceof Uint32Array)) {');
  });
  const s2 = iterMod.createFontShaper({ wasmBytes: WASM_BYTES });
  const f2 = s2.openFace(buildMinimalTtf(), { family: 'Mut2', fontSizePx: 16 });
  const arr = Int32Array.from([65, 86, 0x4e2d]);
  let iteratorReads = 0;
  Object.defineProperty(arr, Symbol.iterator, {
    configurable: true,
    get() {
      iteratorReads += 1;
      return () => {
        let i = 0;
        return {
          next() { return i < arr.length ? { value: arr[i++], done: false } : { value: undefined, done: true }; },
          [Symbol.iterator]() { return this; },
        };
      };
    },
  });
  s2.checkShaping(f2, arr);
  assert.ok(iteratorReads > 0, 'iterator-loop mutant still allocates/uses iterator protocol (caught by allocation teeth)');
});
