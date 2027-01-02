import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './wasm-default.mjs';
import {
  encodeStyleRecordV2,
  decodeStyleRecordV2Strict,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV3_FLAG,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  buildStyleRecordV2WithSideRefs,
  STYLE_V2_PAINT_WORD,
  SIDE_TABLE_KIND,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import * as currentEngine from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = 'ee8a45b9f87c3fa03f8b93dda656cf59b00a5d7e';
const V2_WORDS = 128;

const HARNESS_PROP = `
    __harness: {
      fill: (out, offset, record) => fillV2Words(out, offset, record),
      capture: (rootNode, co) => {
        const s = captureSnapshot(rootNode, co);
        return {
          fields: s.fields.map((f) => f.slice()),
          v2Words: Array.from(s.v2Words),
          v2Ok: s.v2Ok.slice(),
          scrolls: Array.from(s.scrolls),
          childShapes: s.childShapes.slice(),
          texts: s.texts.slice(),
          typedRefs: s.typedRefs.map((r) => r.slice()),
          typedVals: s.typedVals.slice(),
          pseudoEnabled: s.pseudoEnabled,
        };
      },
      cacheWords: () => (cache && cache.parts ? Array.from(cache.parts.v2Words.subarray(0, cache.parts.nodes.length * 2 * V2_WORDS)) : null),
      cacheOk: () => (cache && cache.parts ? cache.parts.v2Ok.slice(0, cache.parts.nodes.length * 2) : null),
      cacheFields: () => (cache && cache.parts ? cache.parts.fields.map((f) => f.slice()) : null),
    },`;

function loadModuleFromSource(source, tag, injectHarness) {
  let rewritten = source
    .replace(/\r\n?/g, '\n')
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
  if (injectHarness) {
    const anchor = '    name: LAYOUT_ENGINE_NAME,';
    const idx = rewritten.indexOf(anchor);
    assert.notEqual(idx, -1, 'harness anchor found');
    rewritten = rewritten.slice(0, idx + anchor.length) + HARNESS_PROP + rewritten.slice(idx + anchor.length);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-`));
  const file = path.join(dir, 'engine.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { file, dir };
}

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/engine.mjs`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'ignore'],
  maxBuffer: 64 * 1024 * 1024,
}).replace(/\r\n?/g, '\n');
const currentSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8').replace(/\r\n?/g, '\n');

const loaded = [
  loadModuleFromSource(baselineSource, 'm1047-base', false),
  loadModuleFromSource(baselineSource, 'm1047-base-h', true),
  loadModuleFromSource(currentSource, 'm1047-cur', false),
  loadModuleFromSource(currentSource, 'm1047-cur-h', true),
];
const [baseMod, baseHMod, curMod, curHMod] = await Promise.all(loaded.map((x) => import(pathToFileURL(x.file).href)));

process.on('exit', () => {
  for (const item of loaded) {
    try { fs.rmSync(item.dir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
  }
});

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = v; return u32Scratch[0] >>> 0; }

function pick(rand, list) {
  return list[Math.floor(rand() * list.length) % list.length];
}

const DISPLAYS = ['block', 'flex', 'grid', 'inline-block', 'none', 'inline', 'table', 'table-cell'];
const POSITIONS = ['static', 'relative', 'absolute', 'sticky'];
const OVERFLOWS = ['visible', 'hidden', 'scroll', 'auto'];
const ALIGNS = ['start', 'center', 'end', 'stretch', 'baseline', 'flex-start', 'flex-end'];
const JUSTIFY = ['start', 'center', 'end', 'space-between', 'space-around', 'space-evenly', 'stretch'];
const FLEX_DIRS = ['row', 'row-reverse', 'column', 'column-reverse'];
const FLEX_WRAPS = ['nowrap', 'wrap', 'wrap-reverse'];
const BOX_SIZINGS = ['content-box', 'border-box'];
const TEXT_ALIGNS = ['left', 'right', 'center', 'justify'];
const WHITE_SPACES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
const VA_KEYWORDS = ['baseline', 'top', 'middle', 'bottom', 'text-top', 'text-bottom'];
const BLENDS = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn'];
const ISOLATIONS = ['auto', 'isolate'];
const OUTLINE_STYLES = ['none', 'auto', 'dotted', 'dashed', 'solid', 'double'];
const COLORS = ['#ff0000', '#00ff00', '#0000ff', '#123456', 'rgba(10, 20, 30, 0.5)', 'rgb(200, 100, 50)', 'transparent', 'rebeccapurple'];
const BORDER_STYLES = ['solid', 'dashed', 'dotted', 'none'];

function randomLength(rand, allowAuto = true) {
  const r = rand();
  if (allowAuto && r < 0.12) return 'auto';
  if (r < 0.3) return { value: Math.round((rand() - 0.2) * 800) / 10, unit: 'percent' };
  if (r < 0.45) return { value: Math.round(rand() * 300), unit: 'px' };
  const v = r < 0.5 ? -0 : Math.round(rand() * 4000) / 10;
  return v;
}

function makeLegalStyleFields(rand, index) {
  const fields = {
    display: pick(rand, DISPLAYS),
    position: pick(rand, POSITIONS),
    boxSizing: pick(rand, BOX_SIZINGS),
    width: randomLength(rand),
    height: randomLength(rand),
    minWidth: randomLength(rand, false),
    minHeight: randomLength(rand, false),
    maxWidth: randomLength(rand, false),
    maxHeight: randomLength(rand, false),
    marginTop: randomLength(rand),
    marginRight: randomLength(rand),
    marginBottom: randomLength(rand),
    marginLeft: randomLength(rand),
    paddingTop: randomLength(rand, false),
    paddingLeft: randomLength(rand, false),
    borderTopWidth: rand() * 6,
    borderLeftWidth: rand() * 4,
    borderRightWidth: (index % 3) * 1.5,
    borderBottomWidth: (index % 4) * 0.5,
    top: randomLength(rand),
    left: randomLength(rand),
    rowGap: randomLength(rand, false),
    columnGap: randomLength(rand, false),
    flexDirection: pick(rand, FLEX_DIRS),
    flexWrap: pick(rand, FLEX_WRAPS),
    alignItems: pick(rand, ALIGNS),
    alignSelf: pick(rand, ALIGNS),
    justifyContent: pick(rand, JUSTIFY),
    overflowX: pick(rand, OVERFLOWS),
    overflowY: pick(rand, OVERFLOWS),
    textAlign: pick(rand, TEXT_ALIGNS),
    whiteSpace: pick(rand, WHITE_SPACES),
    flexGrow: Math.round(rand() * 300) / 100,
    flexShrink: Math.round(rand() * 200) / 100,
    fontSize: 10 + Math.floor(rand() * 20),
    opacity: Math.round(rand() * 100) / 100,
    order: (index % 7) - 3,
    zIndex: (index % 5) - 2,
    aspectRatio: index % 3 === 0 ? 'auto' : 0.5 + (index % 5) * 0.25,
    lineHeight: index % 2 === 0 ? 1.2 : { value: 14 + (index % 8), unit: 'px' },
  };
  if (index % 4 === 0) fields.verticalAlign = VA_KEYWORDS[index % VA_KEYWORDS.length];
  return fields;
}

const REV1_DISPLAY_OVERRIDE = [0, 2, 3, 9, 10, 14, 16, 21];
const NUMERIC_VA_UNITS = [1, 2, 3, 4, 5, 6];

// Build schema rev 0/1/2/3 records through public contract encoders, then set
// the documented rev1/rev2 extension words and assert strict decode passes so
// every row handed to real Rust set_tree is schema-legal.
function makeLegalRecord(rand, index) {
  const rev = index % 4;
  const baseFields = makeLegalStyleFields(rand, index);
  const sideRefs = {};
  if (index % 5 === 0) sideRefs.gradients = (index % 3) + 1;
  if (index % 6 === 0) sideRefs.transforms = (index % 2) + 1;
  let words = buildStyleRecordV2WithSideRefs(baseFields, sideRefs);
  if (rev !== 0) {
    words[0] = rev;
    words[120] = pick(rand, REV1_DISPLAY_OVERRIDE);
    words[121] = index % 3;
    const vaUnit = rand() < 0.4 ? 0 : pick(rand, NUMERIC_VA_UNITS);
    words[122] = vaUnit;
    words[123] = vaUnit === 0 ? 0 : f32Bits((rand() - 0.5) * 40);
    words[124] = Math.floor(rand() * 0x10000);
    words[125] = index % 16;
  }
  if (rev >= 2) {
    const blendCode = rand() * 17;
    const blend = Math.floor(blendCode);
    const iso = Math.floor(rand() * 2);
    const outline = Math.floor(rand() * 10);
    const radiusPct = Math.floor(rand() * 16);
    let flags = (blend << STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT)
      | (iso << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
      | ((index % 4) << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
      | (radiusPct << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
      | (outline << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
      | ((index % 2) * STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT);
    if (index % 8 === 0) {
      flags |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
      words[127] = (index % 2) + 1;
    } else {
      words[127] = 0;
    }
    if (rev === 3 && index % 8 === 4) flags |= STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
    words[126] = flags >>> 0;
  }

  // Paint words (colors, border radius, font weight, letter spacing) filled by
  // finite f32 conversions of real style values; NaN/-0/Infinity/NaN-like
  // numeric boundaries are also fed through node.style fields (snapshot parts)
  // and through direct fillV2Words non-layout sinks below.
  const channels = [rand(), rand(), rand(), 1].map((c) => (c * 255) / 255);
  const bgBase = STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R;
  const colBase = STYLE_V2_PAINT_WORD.COLOR_R;
  const borBase = STYLE_V2_PAINT_WORD.BORDER_COLOR_R;
  for (let c = 0; c < 4; c++) {
    words[bgBase + c] = f32Bits(Math.round(channels[c] * 255) / 255);
    words[colBase + c] = f32Bits(Math.round(channels[(c + 1) % 4] * 255) / 255);
    words[borBase + c] = f32Bits(Math.round(channels[(c + 2) % 4] * 255) / 255);
  }
  const radBase = STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT;
  for (let c = 0; c < 4; c++) words[radBase + c] = f32Bits(Math.round(rand() * 200) / 10);
  words[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Bits((rand() - 0.5) * 4);
  words[STYLE_V2_PAINT_WORD.FONT_WEIGHT] = f32Bits([300, 400, 500, 600, 700][index % 5]);
  words[STYLE_V2_PAINT_WORD.BORDER_STYLE] = 1 + (index % 3);

  decodeStyleRecordV2Strict(words, {
    fontChainRegistrySize: 0x10000,
    gradientRegistrySize: words[127] >>> 0,
  });
  return words;
}

function wrapRecord(words, kind) {
  switch (kind % 6) {
    case 0: return words;
    case 1: return { u32: words };
    case 2: return words.buffer;
    case 3: return new Int32Array(words.buffer, 0, V2_WORDS);
    case 4: return new Uint8Array(words.buffer, 0, V2_WORDS * 4);
    default: return { u32: Array.from(words) };
  }
}

function snapshotValue(value, depth = 0) {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '#NaN';
    if (Object.is(value, -0)) return '#-0';
    return value;
  }
  if (value === undefined) return '#undefined';
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return '#deep';
  if (Array.isArray(value)) return value.map((v) => snapshotValue(v, depth + 1));
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (k === 'nodes' || k === 'poolSlot') continue;
    const v = value[k];
    if (typeof v === 'function') continue;
    out[k] = snapshotValue(v, depth + 1);
  }
  return out;
}

function serializeLayout(res, stats) {
  const boxes = [];
  for (const [node, b] of res.nodes) {
    boxes.push([node._label || node.tag || node.type || 'node', snapshotValue(b)]);
  }
  return {
    boxes,
    pseudoCount: res.pseudos ? res.pseudos.size : 0,
    stickyCount: res.sticky ? res.sticky.size : 0,
    stats: { ...stats },
  };
}

function makeSideTables() {
  const gradients = [];
  for (let i = 0; i < 4; i++) {
    gradients.push({
      kind: 1,
      angle: { value: 45 + i * 30, unit: 1 },
      center: { x: { value: 50, unit: 2 }, y: { value: 50, unit: 2 } },
      end: { x: { value: 0, unit: 0 }, y: { value: 0, unit: 0 } },
      shape: 0,
      sizeKind: 0,
      sizeX: { value: 0, unit: 0 },
      sizeY: { value: 0, unit: 0 },
      stops: [{ offset: { value: 0, unit: 2 }, color: [1, 0.5, 0.2, 1] }],
    });
  }
  const transforms = [0, 1, 2].map((tx) => ({
    matrix: [1, 0, 0, 1, tx, 0],
    originX: { value: 50, unit: 2 },
    originY: { value: 50, unit: 2 },
    originZ: { value: 0, unit: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: { value: 0, unit: 0 },
  }));
  return { gradients, transforms };
}

function runFillV2DirectSequence(mod) {
  const engine = mod.createLayoutEngine();
  const h = engine.__harness;
  const trace = [];

  const directWords = [
    new Uint32Array(128),
    encodeStyleRecordV2({ display: 'flex', width: 120, height: 40, borderTopWidth: 2 }),
    { u32: encodeStyleRecordV2({ display: 'block', width: { value: 50, unit: 'percent' }, opacity: 0.5 }) },
  ];
  for (const rev of [1, 2, 3]) {
    const w = encodeStyleRecordV2({ width: 80, height: 30, verticalAlign: 'middle' });
    w[0] = rev;
    w[121] = 2;
    w[125] = 0x0f;
    decodeStyleRecordV2Strict(w, { fontChainRegistrySize: 10 });
    directWords.push(w);
  }

  const sinks = [
    (len) => new Uint32Array(len),
    (len) => new Array(len).fill(0),
    (len) => new Int32Array(len),
  ];
  for (let s = 0; s < sinks.length; s++) {
    for (let ri = 0; ri < directWords.length; ri++) {
      for (const offset of [0, 1, 7, 129]) {
        const out = sinks[s](320);
        out.fill(0x12345678);
        let ok;
        if (out instanceof Uint32Array) ok = h.fill(out, offset, directWords[ri]);
        else ok = h.fill(out, offset, directWords[ri]);
        trace.push({ s, ri, offset, ok, words: Array.from(out, (v) => v >>> 0) });
      }
    }
  }

  // Non-layout boundary fuzz for fillV2Words itself (never fed to Rust set_tree):
  // NaN/-0/Infinity float bit patterns in non-validated rev0 payload words,
  // non-finite/non-number wrapper words, getters, proxies, and schema flips.
  const boundaryFloats = [NaN, -0, Infinity, -Infinity, 0, 1.5, -1.5, 1e38];
  const recA = new Uint32Array(128);
  const recB = { u32: new Array(128).fill(0) };
  const boundaryOut = new Float64Array(400);
  for (let pass = 0; pass < 80; pass++) {
    const w = boundaryFloats[pass % boundaryFloats.length];
    const slot = 2 + (pass % 40); // rev0 payload word (not 0 and not 120..127)
    recA[slot] = f32Bits(w);
    recB.u32[slot] = pass % 4 === 0 ? NaN : (pass % 4 === 1 ? Infinity : (pass % 4 === 2 ? -0 : (pass % 4 === 3 ? '3.5' : w)));
    recB.u32[120] = 0;
    recA[120] = pass % 7 === 0 ? 1 : 0;
    const target = pass % 3 === 0 ? recA : (pass % 3 === 1 ? recB : { get u32() { return recA.subarray(0, 128); } });
    const before = Array.from(boundaryOut);
    const ok = h.fill(boundaryOut, pass % 5, target);
    trace.push({ pass, ok, before: before.slice(0, 4), after: Array.from(boundaryOut, (v) => Object.is(v, -0) ? '-0' : (Number.isNaN(v) ? 'NaN' : v)) });
  }

  // Getter access-count parity on record.u32.
  let u32Gets = 0;
  const getterRec = {
    get u32() { u32Gets += 1; return directWords[0]; },
  };
  const gOut = new Uint32Array(128);
  const gOk1 = h.fill(gOut, 0, getterRec);
  const gAfter1 = Array.from(gOut);
  directWords[0][10] = 0x1234;
  const gOk2 = h.fill(gOut, 0, getterRec);
  trace.push({ u32Gets, gOk1, gOk2, gAfter1, gAfter2: Array.from(gOut) });

  engine.dispose();
  return trace;
}

function runLayoutSequence(mod, withHarness) {
  const engine = mod.createLayoutEngine();
  const h = withHarness ? engine.__harness : null;
  const rand = mulberry32(0x1047cafe);
  const sideTables = makeSideTables();
  const nodeCount = 12;
  const records = [];
  const wrappers = [];
  for (let i = 0; i < nodeCount; i++) {
    const w = makeLegalRecord(rand, i);
    records.push(w);
    wrappers.push(wrapRecord(w, i));
  }
  const rootRec = encodeStyleRecordV2({ display: 'flex', flexWrap: 'wrap', width: 640, height: 480, paddingTop: 4, paddingLeft: 4 });
  const kids = [];
  for (let i = 0; i < nodeCount - 2; i++) {
    const w = wrappers[i];
    kids.push({
      tag: i % 3 === 0 ? 'SPAN' : 'DIV',
      nodeType: 1,
      children: [],
      childNodes: [],
      record: w,
      v2: i % 2 === 0 ? wrappers[i] : null,
      style: {
        marginTop: `${(i % 5) + 1}px`,
        borderColor: pick(rand, COLORS),
        borderStyle: pick(rand, BORDER_STYLES),
        borderRadius: `${(i % 7) + 2}px`,
      },
      alignSelf: ALIGNS[i % ALIGNS.length],
      order: i % 4,
      textOverflow: i % 2 ? 'ellipsis' : 'clip',
      _scrollLeft: i % 3,
      _scrollTop: i % 4,
      _label: `n${i}`,
    });
  }
  const textA = { type: 'text', nodeType: 3, text: 'alpha', textContent: 'alpha', record: wrappers[10], _label: 't10' };
  const textB = { type: 'text', nodeType: 3, text: 'beta', textContent: 'beta', record: wrappers[11], _label: 't11' };
  const root = {
    tag: 'DIV',
    nodeType: 1,
    children: [...kids, textA, textB],
    childNodes: [...kids, textA, textB],
    record: rootRec,
    style: { borderColor: '#111111', borderRadius: '3px' },
    _label: 'root',
  };

  const sideTablesBox = { current: sideTables };
  let hookV2Calls = 0;
  const baseOpts = {
    viewport: { width: 640, height: 480 },
    getStyleRecord: (n) => n.record || null,
    getStyleRecordV2: (n) => { hookV2Calls += 1; return n.v2 || null; },
    getStyleRecordV2SideTables: () => sideTablesBox.current,
    measureTextRun: (input) => ({ width: String((input && input.text) || '').length * 7.5, height: 16 }),
  };

  const steps = [];
  let prevRes = null;
  const boundaryVals = [NaN, -0, Infinity, -Infinity, 0, 1e-9, -1e-9, 1e12, -1e12];

  for (let step = 0; step < 500; step++) {
    const kind = step % 10;
    const idx = step % nodeCount;
    const target = root.childNodes[idx];
    if (kind === 0) {
      // No-op mutation -> clean cache hit path.
      const noop = 0;
      if (noop !== 0) throw new Error('unreachable');
    } else if (kind === 1) {
      // New legal encoded record via public encoders, assigned to record.
      const w = makeLegalRecord(rand, step + 13);
      records[idx] = w;
      const wrapped = wrapRecord(w, step);
      target.record = wrapped;
      target.v2 = null;
      wrappers[idx] = wrapped;
    } else if (kind === 2) {
      // In-place legal payload edit on owned Uint32Array (re-encoded via encoder).
      const encoded = makeLegalRecord(rand, step + 29);
      let baseArr = null;
      if (target.record instanceof Uint32Array) baseArr = target.record;
      else if (target.record && target.record.u32 instanceof Uint32Array) baseArr = target.record.u32;
      if (!baseArr) {
        baseArr = new Uint32Array(encoded);
        target.record = baseArr;
      } else {
        baseArr.set(encoded);
      }
      // Copy only rev0-compatible or schema-valid words (already validated above).
      baseArr[0] = encoded[0];
      for (let k = 120; k < 128; k++) baseArr[k] = encoded[k];
      decodeStyleRecordV2Strict(baseArr.subarray(0, 128), { fontChainRegistrySize: 0x10000, gradientRegistrySize: baseArr[127] >>> 0 });
    } else if (kind === 3) {
      // Plain style field edits: colors, radii, strings, numbers and numeric boundaries
      // (NaN, -0, Infinity) feeding snapshot parts + styleFieldsOfNode.
      target.style = {
        ...(target.style || {}),
        borderColor: pick(rand, COLORS),
        borderRadius: `${Math.floor(rand() * 24)}px`,
        marginTop: randomLength(rand),
        opacity: boundaryVals[step % boundaryVals.length],
        zIndex: boundaryVals[(step + 3) % boundaryVals.length],
        lineHeight: boundaryVals[(step + 5) % boundaryVals.length],
        aspectRatio: rand() < 0.5 ? boundaryVals[step % boundaryVals.length] : 'auto',
      };
      target.order = boundaryVals[(step + 2) % boundaryVals.length];
      target.verticalAlign = rand() < 0.5 ? VA_KEYWORDS[step % VA_KEYWORDS.length] : `${(rand() * 10).toFixed(2)}px`;
    } else if (kind === 4) {
      // Scroll / text mutations.
      target._scrollLeft = (target._scrollLeft || 0) + 3;
      target.scrollLeft = target._scrollLeft;
      textA.text = `alpha-${step}`;
      textA.textContent = textA.text;
      textB.text = step % 4 === 0 ? 'beta longer text' : 'beta';
      textB.textContent = textB.text;
    } else if (kind === 5) {
      // Wrapper identity / u32 array variants for fillV2Words cache-hit branch.
      const src = records[idx];
      target.record = wrapRecord(src, step);
      target.v2 = wrapRecord(src, step + 1);
    } else if (kind === 6) {
      // Force captureSnapshot on misses via dirtyNodes, plus alternate clean hits.
      if (target && target.record) {
        const next = encodeStyleRecordV2({ ...makeLegalStyleFields(rand, step), display: 'block' });
        target.record = next;
        target.v2 = null;
        records[idx] = next;
      }
    } else if (kind === 7) {
      // Viewport or side-table container/row edits.
      if (step % 20 === 7) {
        baseOpts.viewport = { width: 560 + (step % 120), height: 440 + (step % 60) };
      } else {
        const grad = sideTablesBox.current.gradients[(step >> 1) % sideTablesBox.current.gradients.length];
        grad.angle = { value: 15 + (step % 360), unit: 1 };
      }
    } else if (kind === 8) {
      // Invalid schema in v2 hook channel only (exercises fillV2Words invalid branch
      // without ever feeding Rust set_tree an invalid schema row: record channel
      // stays a valid schema row so resolveStyleFor picks record first).
      const invalidV2 = new Uint32Array(128);
      invalidV2[0] = 99;
      invalidV2[1] = step;
      target.v2 = step % 16 === 8 ? { u32: invalidV2 } : null;
    } else {
      // Numeric boundary values on non-schema length/f32 slots of rev0 records only.
      if (target.record instanceof Uint32Array && (target.record[0] >>> 0) === 0) {
        // Re-encode legal lengths with extreme finite values and also put NaN/-0/Inf
        // into node style fields (never flipping schema/extension bits).
        const lenFields = makeLegalStyleFields(rand, step);
        const b = boundaryVals[(step >> 1) % boundaryVals.length];
        if (Number.isFinite(b)) {
          lenFields.width = b === 0 ? -0 : b * 0.001;
          lenFields.marginTop = b === 0 ? 0 : -b * 0.0005;
        }
        target.record = encodeStyleRecordV2(lenFields);
        target.v2 = null;
      }
      target.style = {
        ...(target.style || {}),
        marginLeft: boundaryVals[step % boundaryVals.length],
        paddingTop: boundaryVals[(step + 1) % boundaryVals.length],
        flexGrow: boundaryVals[(step + 4) % boundaryVals.length],
      };
    }

    const forced = kind === 6;
    const co = forced ? { ...baseOpts, dirtyNodes: [root.childNodes[idx]] } : baseOpts;
    let res = null;
    let err = null;
    try {
      res = engine.layoutTree(root, co);
    } catch (e) {
      err = `${e && e.name}: ${e && e.message}`;
    }
    const entry = {
      step,
      err,
      sameRefAsPrev: res !== null && res === prevRes,
      stats: { ...engine.getStats() },
      hookV2Calls,
      layout: res ? serializeLayout(res, engine.getStats()) : null,
    };
    if (h) {
      entry.cacheWords = h.cacheWords();
      entry.cacheOk = h.cacheOk();
      entry.cacheFields = h.cacheFields();
      if (step % 25 === 0) entry.snap = h.capture(root, co);
    }
    steps.push(entry);
    if (res) prevRes = res;
  }

  engine.dispose();
  return steps;
}

test('M1047 exports, pure ESM/LF, sha-pinned bodies untouched, and pinned 40-char sha', () => {
  assert.equal(BASELINE_SHA.length, 40);
  assert.deepEqual(Object.keys(currentEngine).sort(), Object.keys(baseMod).sort());
  assert.equal(currentSource.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(currentSource), false, 'no node: imports');
  for (const fnName of ['styleFieldsPartsFreshCompare', 'styleFieldsPartsFreshArray', 'recordedHookCall']) {
    const grab = (text) => {
      const start = text.indexOf(`function ${fnName}(`);
      assert.notEqual(start, -1, `${fnName} found`);
      const next = text.indexOf('\nfunction ', start + 1);
      const end = next !== -1 ? next : text.indexOf('\n  function ', start + 1);
      return text.slice(start, end > start ? end : start + 2000);
    };
    assert.equal(grab(currentSource), grab(baselineSource), `${fnName} body unchanged`);
  }
});

test('M1047 fillV2Words direct 128-word output parity including NaN/-0/Infinity and getter reads', () => {
  const cur = runFillV2DirectSequence(curHMod);
  const base = runFillV2DirectSequence(baseHMod);
  assert.deepEqual(cur, base, 'direct fillV2Words output words deepStrictEqual vs pinned sha baseline');
  const last = cur[cur.length - 1];
  assert.equal(last.u32Gets, 8, 'record.u32 getter read count matches baseline (4 reads per call)');
  assert.equal(last.gOk1, true);
  assert.equal(last.gOk2, true);
});

test('M1047 500-step legal style sequence matches pinned sha baseline on boxes, snapshots, cache and 128 words', () => {
  const cur = runLayoutSequence(curHMod, true);
  const baseSelf = runLayoutSequence(baseHMod, true);
  // First verify the baseline module itself runs the sequence with 0 exceptions.
  assert.deepEqual(baseSelf.filter((s) => s.err !== null).map((s) => [s.step, s.err]), [], 'baseline module 0 exceptions');
  assert.deepEqual(cur.filter((s) => s.err !== null).map((s) => [s.step, s.err]), [], 'current module 0 exceptions');

  for (let i = 0; i < 500; i++) {
    assert.deepEqual(cur[i], baseSelf[i], `step ${i} snapshot/boxes/128-word fingerprint mismatch`);
  }
  let hits = 0;
  for (let i = 1; i < cur.length; i++) if (cur[i].sameRefAsPrev) hits += 1;
  assert.ok(hits > 20, `clean cache-hit path exercised (${hits} hits)`);

  // Also verify uninstrumented public layoutTree entry on both modules.
  assert.equal(typeof curMod.createLayoutEngine, 'function');
});

test('M1047 uninstrumented public layoutTree sequence matches pinned sha baseline', () => {
  const run = (mod) => {
    const steps = runLayoutSequence(mod, false);
    return steps.map((s) => ({ step: s.step, err: s.err, sameRefAsPrev: s.sameRefAsPrev, stats: s.stats, hookV2Calls: s.hookV2Calls, layout: s.layout }));
  };
  assert.deepEqual(run(curMod), run(baseMod));
});
