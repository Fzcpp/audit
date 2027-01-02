// M1062: tryApplyIncrementalDelta and resolveStyleFor hot-path optimization
// parity against the pinned pre-change module at fixed 40-char commit sha
// 1293d9dff79435cd2d29ac95c97923dddbc3351c using real committed wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as currentModule from '../../src/air-layout/rust-layout.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

const BASELINE_SHA = '1293d9dff79435cd2d29ac95c97923dddbc3351c';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const BASE_EXPORTS = new WebAssembly.Instance(WASM_MODULE, {}).exports;
const OUT_ROOT = path.join(REPO_ROOT, 'out');
const TEMP_DIRS = new Set();

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'columnGap', 'rowGap', 'flexBasis',
];
const ENUM_PROPS = [
  'display', 'position', 'boxSizing', 'overflowX', 'overflowY',
  'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace',
  'textAlign', 'verticalAlign',
];

function lenSpec(v) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object') {
    const u = String(v.unit === undefined ? 'px' : v.unit).toLowerCase();
    const unit = u === '%' ? 'percent' : u;
    return { value: Number(v.value), unit };
  }
  const s = String(v).trim().toLowerCase();
  if (s === 'auto' || s === 'none') return s;
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

function recV2(spec = {}) {
  const fields = {};
  for (const p of LENGTH_PROPS) if (spec[p] !== undefined) fields[p] = lenSpec(spec[p]);
  for (const p of ENUM_PROPS) if (spec[p] !== undefined) fields[p] = spec[p];
  for (const p of ['fontSize', 'opacity', 'flexGrow', 'flexShrink', 'aspectRatio', 'order', 'zIndex']) {
    if (spec[p] !== undefined) fields[p] = spec[p];
  }
  if (spec.gap !== undefined) { fields.columnGap = lenSpec(spec.gap); fields.rowGap = lenSpec(spec.gap); }
  if (spec.gapX !== undefined) fields.columnGap = lenSpec(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = lenSpec(spec.gapY);
  if (spec.margin !== undefined) {
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${s}`] = lenSpec(spec.margin);
  }
  if (spec.padding !== undefined) {
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${s}`] = lenSpec(spec.padding);
  }
  if (spec.border !== undefined) {
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${s}Width`] = lenSpec(spec.border);
  }
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.lineHeight !== undefined) {
    fields.lineHeight = typeof spec.lineHeight === 'number' ? { value: spec.lineHeight, unit: 'px' } : spec.lineHeight;
  }
  return encodeStyleRecordV2(fields);
}

function makeNode(fields, kids = []) {
  const record = recV2(fields);
  return { nodeType: 1, tagName: 'DIV', childNodes: kids, children: kids, styleRecordV2: record, record, __fields: { ...fields } };
}

function makeText(str) {
  return { nodeType: 3, data: str, text: str, textContent: str, __base: str };
}

function measureTextRun(input) {
  const t = String(input && input.text !== undefined ? input.text : '');
  const fs0 = input && input.style && Number.isFinite(input.style.fontSize) ? input.style.fontSize : 16;
  let width = 0;
  for (const ch of t) width += fs0 * (0.48 + (ch.codePointAt(0) % 5) * 0.06);
  return { width, height: input && input.style && Number.isFinite(input.style.lineHeight) ? input.style.lineHeight : fs0 * 1.2 };
}

function rewriteImports(source) {
  return source
    .replace(/\r\n?/g, '\n')
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
}

async function loadModuleFromSource(source, tag, extraExports = '') {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(OUT_ROOT, `m1062-${tag}-`));
  TEMP_DIRS.add(dir);
  try {
    const file = path.join(dir, 'rust-layout.mjs');
    fs.writeFileSync(file, rewriteImports(source) + extraExports, 'utf8');
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    TEMP_DIRS.delete(dir);
  }
}

process.on('exit', () => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* best effort */ }
  }
});

function baselineSource() {
  return execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/rust-layout.mjs`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

let baselinePromise = null;
function loadBaseline() {
  if (!baselinePromise) baselinePromise = loadModuleFromSource(baselineSource(), 'base');
  return baselinePromise;
}

function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function makeSpyExports(faults = null) {
  const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const proxy = {};
  for (const key of Object.keys(real)) proxy[key] = real[key];
  const calls = {
    trace: [],
    setTree: 0,
    applyDelta: 0,
    relayout: 0,
    setSideTables: 0,
    stageTextRun: 0,
    setPseudoSpecs: 0,
    deltaPayloads: [],
    dirtyLists: [],
    sidePayloads: [],
    relayoutAttemptsInPass: 0,
  };
  const faultState = faults || {};
  for (const name of Object.keys(real)) {
    if (!name.startsWith('air_layout_') || typeof real[name] !== 'function') continue;
    const raw = real[name];
    proxy[name] = (...args) => {
      calls.trace.push(name);
      if (name === 'air_layout_set_tree') {
        calls.setTree += 1;
        calls.relayoutAttemptsInPass = 0;
      } else if (name === 'air_layout_apply_delta') {
        calls.applyDelta += 1;
        const dv = new DataView(real.memory.buffer);
        const dp = args[1] >>> 0;
        const pc = dv.getUint32(dp + 76, true);
        const pp = dv.getUint32(dp + 36, true);
        const sc = dv.getUint32(dp + 88, true);
        const sip = dv.getUint32(dp + 48, true);
        const rc = dv.getUint32(dp + 104, true);
        const rp = dv.getUint32(dp + 60, true);
        const patches = [];
        for (let i = 0; i < pc; i += 1) {
          const b = pp + i * 52;
          patches.push([
            dv.getUint32(b + 4, true), dv.getUint32(b + 8, true), dv.getInt32(b + 12, true),
            dv.getUint32(b + 20, true), dv.getUint32(b + 24, true),
            dv.getFloat32(b + 28, true), dv.getFloat32(b + 32, true),
            dv.getUint32(b + 36, true), dv.getUint32(b + 40, true),
          ]);
        }
        const sids = [];
        for (let i = 0; i < sc; i += 1) sids.push(dv.getUint32(sip + i * 4, true));
        const rids = [];
        for (let i = 0; i < rc; i += 1) rids.push(dv.getUint32(rp + i * 72, true));
        calls.deltaPayloads.push({
          patches, sids, rids,
          hasGrow: dv.getUint32(dp + 96, true),
          newRuns: dv.getUint32(dp + 100, true),
        });
      } else if (name === 'air_layout_set_side_tables') {
        calls.setSideTables += 1;
        const ptr = args[1] >>> 0;
        const len = args[2] >>> 0;
        calls.sidePayloads.push(len > 0 && ptr ? Array.from(new Uint32Array(real.memory.buffer, ptr, len)) : []);
      } else if (name === 'air_layout_stage_text_run') {
        calls.stageTextRun += 1;
      } else if (name === 'air_layout_set_pseudo_specs') {
        calls.setPseudoSpecs += 1;
      } else if (name === 'air_layout_relayout') {
        calls.relayout += 1;
        calls.relayoutAttemptsInPass += 1;
        const cnt = args[3] >>> 0;
        const dp = args[2] >>> 0;
        calls.dirtyLists.push(cnt > 0 && dp ? Array.from(new Uint32Array(real.memory.buffer, dp, cnt)) : []);
      }
      let status = raw(...args);
      if ((status >>> 0) !== 0) return status;
      if (faultState.onStatus) {
        const forced = faultState.onStatus(name, args, calls);
        if (forced !== undefined && forced !== null) {
          if (faultState.once !== false) faultState.onStatus = null;
          return forced;
        }
      }
      if (faultState.onRelayoutOk && name === 'air_layout_relayout') {
        faultState.onRelayoutOk(args[0] >>> 0, calls.relayoutAttemptsInPass, real);
      }
      return status;
    };
  }
  return { layoutExports: { exports: proxy, memory: real.memory }, calls };
}

function cleanBox(box) {
  if (!box || typeof box !== 'object') return box;
  const out = {};
  for (const k of Object.keys(box)) {
    const v = box[k];
    if (k === 'lines' && Array.isArray(v)) {
      out.lines = v.map((line) => {
        const o = {};
        for (const lk of Object.keys(line)) {
          o[lk] = typeof line[lk] === 'number' ? [line[lk], f32Bits(line[lk])] : line[lk];
        }
        return o;
      });
    } else if (typeof v === 'number') {
      out[k] = [v, f32Bits(v)];
    } else if (Array.isArray(v)) {
      out[k] = v.map((n) => (typeof n === 'number' ? [n, f32Bits(n)] : n));
    } else if (v && typeof v === 'object' && k === 'meta') {
      out[k] = JSON.parse(JSON.stringify(v));
    } else {
      out[k] = v;
    }
  }
  return out;
}

function snapshotResult(res) {
  const labels = new Map();
  const labelOf = (node) => {
    if (!labels.has(node)) labels.set(node, `n${labels.size}`);
    return labels.get(node);
  };
  const nodes = [];
  for (const [node, box] of res.nodes) nodes.push([labelOf(node), cleanBox(box)]);
  const pseudos = [];
  for (const [node, byPseudo] of res.pseudos) {
    pseudos.push([labelOf(node), Array.from(byPseudo.entries()).map(([name, box]) => [name, cleanBox(box)])]);
  }
  const sticky = [];
  for (const [node, meta] of res.sticky) {
    sticky.push([labelOf(node), {
      parentNode: labelOf(meta.parentNode),
      insets: meta.insets,
      flags: meta.flags,
      recordRange: meta.recordRange,
      box: meta.box && typeof meta.box === 'object' ? cleanBox(meta.box) : meta.box,
      marginBox: meta.marginBox && typeof meta.marginBox === 'object' ? cleanBox(meta.marginBox) : meta.marginBox,
    }]);
  }
  return { keys: Object.keys(res), source: res.source, stats: { ...res.stats }, nodes, pseudos, sticky };
}

function transformRow(txPx, tyPx) {
  const unset = () => ({ unit: 0, value: 0, pxTerm: 0 });
  const lenPx = (v) => ({ unit: 1, value: v, pxTerm: 0 });
  return {
    matrix: [1, 0, 0, 1, txPx, tyPx],
    originX: lenPx(0),
    originY: lenPx(0),
    originZ: unset(),
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unset(),
  };
}

function buildScenarioTree(seed = 7) {
  let state = seed >>> 0;
  const rng = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  let nextId = 1;
  const pseudoRecords = new Map();

  const trackedMakeNode = (spec, kids = []) => {
    const n = makeNode(spec, kids);
    n.__id = nextId++;
    if (n.__id % 4 === 0) {
      pseudoRecords.set(n, {
        '::before': recV2({ display: 'inline-block', width: 18, height: 10 }),
        '::after': recV2({ display: 'block', width: 22, height: 8 }),
      });
    }
    return n;
  };

  const blockB = trackedMakeNode({ display: 'block', width: 240, height: 48, padding: 5, overflow: 'visible' }, [
    trackedMakeNode({ display: 'inline-block', width: 60, height: 20, marginLeft: 2, verticalAlign: 'middle' }, [makeText('alpha one')]),
    trackedMakeNode({ display: 'inline-block', width: 50, height: 18, padding: 3 }, [makeText('beta two')]),
    trackedMakeNode({ display: 'block', width: 110, height: 24, marginLeft: 6 }, [makeText('gamma three')]),
  ]);
  const flexBox = trackedMakeNode({ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 4, width: 320, padding: 4 }, [
    trackedMakeNode({ display: 'block', width: 70, height: 22, flexGrow: 1 }, [makeText('flex-a')]),
    trackedMakeNode({ display: 'block', width: 60, height: 28, marginLeft: 'auto' }, [makeText('flex-b')]),
    trackedMakeNode({ display: 'block', width: 50, height: 16 }, []),
  ]);
  const absBox = trackedMakeNode({ position: 'absolute', left: 30, top: 20, width: 80, height: 30, overflow: 'hidden' }, [makeText('abs text')]);
  const root = trackedMakeNode({ display: 'block', width: 560, height: 420, padding: 6, overflow: 'hidden' }, [
    blockB, flexBox, absBox,
    trackedMakeNode({ position: 'sticky', top: 4, width: 200, height: 26 }, [makeText('sticky')]),
  ]);

  const sideTablesState = { transforms: [] };
  let tick = 0;
  const scenario = {
    root,
    viewport: { width: 800, height: 600 },
    rootFontSize: 16,
    pseudoEnabled: false,
    styleSource: 'record',
    fault: null,
    lastKind: 'init',
  };

  function refreshTransforms() {
    sideTablesState.transforms = [];
    const walk = (n) => {
      if (n.nodeType === 1) {
        if (n.__transform) {
          const idx = sideTablesState.transforms.length;
          sideTablesState.transforms.push(n.__transform);
          const words = new Uint32Array(n.__fields ? recV2(n.__fields) : n.styleRecordV2);
          words[110] = idx + 1;
          n.styleRecordV2 = words;
          n.record = words;
        } else if (n.__hasTransform) {
          n.__hasTransform = false;
          n.styleRecordV2 = recV2(n.__fields);
          n.record = n.styleRecordV2;
        }
        if (n.__transform) n.__hasTransform = true;
        for (const k of n.childNodes) walk(k);
      }
    };
    walk(root);
  }

  function collectLive() {
    const els = [];
    const texts = [];
    const stack = [root];
    const seen = new Set();
    while (stack.length > 0) {
      const n = stack.pop();
      if (!n || seen.has(n)) continue;
      seen.add(n);
      if (n.nodeType === 3) texts.push(n);
      else els.push(n);
      const kids = n.childNodes || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    return { els, texts };
  }

  function removeNode(target) {
    const stack = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      const kids = cur.childNodes || [];
      const idx = kids.indexOf(target);
      if (idx >= 0) { kids.splice(idx, 1); return true; }
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    return false;
  }

  function step(stepIndex) {
    tick += 1;
    const kind = stepIndex % 25;
    const { els, texts } = collectLive();
    if (kind === 0 || kind === 12) return 'noop';
    if (kind === 1 || kind === 11) {
      const tn = texts.length > 0 ? pick(texts) : makeText('fresh');
      if (!texts.includes(tn) && els[0]) els[0].childNodes.push(tn);
      const val = `${tn.__base || 'txt'}-${tick}-地铁文本`;
      tn.data = val; tn.text = val; tn.textContent = val;
      return 'text';
    }
    if (kind === 2 || kind === 13 || kind === 20) {
      const candidates = els.filter((n) => n !== root);
      if (candidates.length > 0) {
        const el = pick(candidates);
        const base = el.__fields || { display: 'block' };
        const next = {
          ...base,
          width: randInt(30, 180),
          paddingLeft: randInt(0, 9),
          marginTop: randInt(0, 8),
          fontSize: pick([12, 14, 16, 18, 22]),
          whiteSpace: pick(['normal', 'nowrap', 'pre-wrap']),
          textAlign: pick(['left', 'center', 'right']),
        };
        if (stepIndex % 50 === 2) {
          next.overflow = pick(['visible', 'hidden', 'scroll']);
          next.position = pick(['static', 'relative', 'fixed']);
          next.order = randInt(-2, 5);
          next.lineHeight = pick([16, 20, { value: 1.4, unit: 'unitless' }]);
          next.flexGrow = pick([0, 1, 2]);
          next.aspectRatio = pick([undefined, 1.25, 'auto']);
          next.verticalAlign = pick([undefined, 'middle', 'bottom', 'baseline']);
        }
        el.__fields = next;
        const tRef = el.styleRecordV2 && el.styleRecordV2[110];
        el.styleRecordV2 = recV2(next);
        if (tRef) el.styleRecordV2[110] = tRef;
        el.record = el.styleRecordV2;
      }
      scenario.styleSource = stepIndex % 50 === 20 ? 'hook' : 'record';
      return 'style';
    }
    if (kind === 3 || kind === 16) {
      const parents = els.filter((n) => n !== absBox);
      const parent = pick(parents);
      parent.childNodes.splice(randInt(0, parent.childNodes.length), 0,
        trackedMakeNode({ display: 'block', width: randInt(40, 120), height: randInt(14, 32), margin: 2 }, [makeText(`inserted-${tick}`)]));
      return 'insert';
    }
    if (kind === 4 || kind === 17) {
      const candidates = els.filter((n) => n !== root);
      if (candidates.length > 0) removeNode(pick(candidates));
      return 'remove';
    }
    if (kind === 5 || kind === 18) {
      blockB.__transform = transformRow((tick % 7) * 3 - 9, (tick % 5) * 2);
      refreshTransforms();
      return 'transform';
    }
    if (kind === 6) {
      scenario.viewport = { width: 700 + randInt(0, 180), height: 520 + randInt(0, 120), dpr: pick([1, 1.5, 2]) };
      return 'viewport-resize';
    }
    if (kind === 7) {
      scenario.viewport = { ...scenario.viewport, scrollX: randInt(0, 30), scrollY: randInt(0, 20) };
      return 'viewport-scroll';
    }
    if (kind === 8) {
      scenario.rootFontSize = pick([14, 16, 18, 20]);
      const el = els[1] || root;
      const next = { ...el.__fields, width: { value: 10, unit: 'rem' }, marginTop: { value: 0.5, unit: 'rem' } };
      el.__fields = next;
      el.styleRecordV2 = recV2(next);
      el.record = el.styleRecordV2;
      return 'root-font-rem';
    }
    if (kind === 9 || kind === 21) {
      const parents = els.filter((n) => n.childNodes && n !== absBox);
      if (parents.length >= 2) {
        const from = pick(parents);
        const moving = from.childNodes.find((k) => k.nodeType === 1 && k !== root);
        const to = moving ? pick(parents.filter((p) => p !== from && p !== moving && !isDescendant(moving, p))) : null;
        if (moving && to) {
          from.childNodes.splice(from.childNodes.indexOf(moving), 1);
          to.childNodes.push(moving);
          return 'reparent';
        }
      }
      return 'reparent-skip';
    }
    if (kind === 10) {
      scenario.pseudoEnabled = !scenario.pseudoEnabled;
      return 'pseudo-toggle';
    }
    if (kind === 14) {
      const parent = els.find((n) => n.childNodes && n.childNodes.some((k) => k.nodeType === 1 && k !== blockB && k !== flexBox));
      if (parent) {
        const idx = parent.childNodes.findIndex((k) => k.nodeType === 1 && k !== blockB && k !== flexBox);
        parent.childNodes[idx] = makeText(`swapped-${tick}`);
        return 'swap-grow-run';
      }
      return 'swap-skip';
    }
    if (kind === 15) {
      const deep = els.find((n) => n !== root && n.childNodes && n.childNodes.length > 1);
      if (deep) deep.childNodes.length = 1;
      return 'shrink-set-tree';
    }
    if (kind === 19) {
      const el = pick(els);
      el.style = {
        marginLeft: tick % 2 === 0 ? 'auto' : `${randInt(0, 12)}px`,
        verticalAlign: pick(['middle', 'top', 'baseline', 'text-bottom']),
        aspectRatio: pick([undefined, 1.5, '2 / 1']),
      };
      return 'side-channel-style';
    }
    if (kind === 22) {
      scenario.fault = { kind: 'delta', status: 11 };
      return 'delta-status-11';
    }
    if (kind === 23) {
      blockB.__transform = transformRow(tick * 0.5, -tick);
      refreshTransforms();
      scenario.fault = { kind: 'side_tables', status: 11 };
      return 'side-status-11';
    }
    const leaf = els.find((n) => n !== root && (!n.childNodes || n.childNodes.length === 0));
    if (leaf) {
      if (leaf.styleRecordV2) {
        leaf.__savedV2 = leaf.styleRecordV2;
        delete leaf.styleRecordV2;
        delete leaf.record;
      } else if (leaf.__savedV2) {
        leaf.styleRecordV2 = leaf.__savedV2;
        leaf.record = leaf.__savedV2;
      }
    }
    return 'v2-default-or-stamp';
  }

  function isDescendant(ancestor, node) {
    const stack = [ancestor];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === node) return true;
      for (const k of cur.childNodes || []) stack.push(k);
    }
    return false;
  }

  function optsFor() {
    const base = {
      viewport: { ...scenario.viewport },
      rootFontSize: scenario.rootFontSize,
      measureTextRun,
      getStyleRecord: (node) => (node && node.record ? node.record : null),
    };
    if (scenario.styleSource === 'hook') {
      base.getStyleRecordV2 = (node) => (node && node.styleRecordV2) || (node && node.__savedV2) || null;
    }
    if (scenario.pseudoEnabled) {
      base.getStyleRecordV2 = (node, pseudo) => {
        if (pseudo) {
          const map = pseudoRecords.get(node);
          return (map && map[pseudo]) || null;
        }
        return (node && node.styleRecordV2) || null;
      };
      base.getPseudoStyle = (node, pseudo) => {
        const map = pseudoRecords.get(node);
        return (map && map[pseudo]) || (node && node.__id % 3 === 0 ? recV2({ display: 'inline-block', width: 16, height: 9 }) : null);
      };
      base.getPseudoContent = (_node, pseudo) => (pseudo === '::before' ? `p${scenario.tickSuffix || ''}${tick % 4}` : '');
    }
    if (sideTablesState.transforms.length > 0) base.styleRecordV2SideTables = sideTablesState;
    return base;
  }

  return { root, scenario, step, optsFor };
}

test('M1062 module exports, LF hygiene, and protected regions match baseline / stay untouched', async () => {
  const baseline = await loadBaseline();
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baseline).sort(), 'public export names/count unchanged');
  const curSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs'), 'utf8');
  const baseSource = baselineSource();
  assert.equal(curSource.includes('\r'), false, 'rust-layout.mjs pure LF');
  assert.equal(/^\s*import\s+[^;]*['"]node:/m.test(curSource), false, 'no node: imports');
  assert.equal(curSource.includes('new Function'), false, 'no new Function');
  assert.equal(curSource.includes('eval('), false, 'no eval(');
  for (const name of ['ust1RowKey', 'ust1RowKeyWithFields']) {
    assert.equal(extractFunctionSource(curSource, name), extractFunctionSource(baseSource, name), `${name} unchanged`);
  }
  const PINNED_BODY_SHA256 = {
    layoutTree: '744a8fa053bf9aba89a2f6f5a900801bce6bcc37cda0c03429a51487f8744758',
    layoutTreeInternal: 'a2461685ecf31bd6f25eddb596c23d326f2f4a6c8302fe5f1371dce985144cc2',
  };
  for (const [name, sha] of Object.entries(PINNED_BODY_SHA256)) {
    assert.equal(createHash('sha256').update(extractFunctionSource(curSource, name), 'utf8').digest('hex'), sha, `${name} sha256 body pin`);
  }
});

test('M1062 100-step incremental sequence (text/style/class/insert/remove/transform/viewport/pseudo/fallback) matches baseline', async () => {
  const baseline = await loadBaseline();
  let deltaSuccessSteps = 0;
  let fallbackSetTreeSteps = 0;
  let faultAFailed = false;
  for (const seed of [17, 53]) {
    const treeA = buildScenarioTree(seed);
    const treeB = buildScenarioTree(seed);
    const faultA = {};
    const faultB = {};
    const instA = makeSpyExports(faultA);
    const instB = makeSpyExports(faultB);
    const engineA = baseline.createRustLayout({ layoutExports: instA.layoutExports });
    const engineB = createRustLayout({ layoutExports: instB.layoutExports });
    try {
      for (let s = 0; s <= 100; s += 1) {
        if (s > 0) {
          const kindA = treeA.step(s);
          const kindB = treeB.step(s);
          assert.equal(kindB, kindA, `same step kind at ${s}`);
          if (treeA.scenario.fault && treeA.scenario.fault.kind === 'delta') {
            faultA.onStatus = (name) => (name === 'air_layout_apply_delta' ? treeA.scenario.fault.status : undefined);
            faultB.onStatus = (name) => (name === 'air_layout_apply_delta' ? treeB.scenario.fault.status : undefined);
          } else if (treeA.scenario.fault && treeA.scenario.fault.kind === 'side_tables') {
            faultA.onStatus = (name) => (name === 'air_layout_set_side_tables' ? treeA.scenario.fault.status : undefined);
            faultB.onStatus = (name) => (name === 'air_layout_set_side_tables' ? treeB.scenario.fault.status : undefined);
          }
        }
        const beforeSet = instB.calls.setTree;
        const isFaultStep = Boolean(treeA.scenario.fault && (treeA.scenario.fault.kind === 'delta' || treeA.scenario.fault.kind === 'side_tables'));
        const rA = engineA.layoutTree(treeA.root, treeA.optsFor());
        let bThrew = false;
        if (isFaultStep) {
          try { engineB.layoutTree(treeB.root, treeB.optsFor()); } catch (err) {
            bThrew = true;
            faultAFailed = true;
            assert.equal(err.name, 'RustLayoutError');
          }
        }
        if (!isFaultStep || !bThrew) {
          const rB = engineB.layoutTree(treeB.root, treeB.optsFor());
          const sB = snapshotResult(rB);
          const sA = snapshotResult(rA);
          if (faultAFailed) { sB.stats.layoutPasses = 0; sA.stats.layoutPasses = 0; }
          assert.deepEqual(sB, sA, `seed ${seed} step ${s} result parity`);
          if (!faultAFailed) {
            assert.deepEqual(engineB.getStats(), engineA.getStats(), `seed ${seed} step ${s} layoutCount/getStats parity`);
          }
        }
        faultA.onStatus = null;
        faultB.onStatus = null;
        treeA.scenario.fault = null;
        treeB.scenario.fault = null;
        if (!isFaultStep && !faultAFailed) {
          assert.deepEqual(instB.calls.trace, instA.calls.trace, `seed ${seed} step ${s} wasm call sequence parity`);
          assert.deepEqual(instB.calls.deltaPayloads, instA.calls.deltaPayloads, `seed ${seed} step ${s} delta payload parity`);
          assert.deepEqual(instB.calls.dirtyLists, instA.calls.dirtyLists, `seed ${seed} step ${s} dirty row list parity`);
          assert.deepEqual(instB.calls.sidePayloads, instA.calls.sidePayloads, `seed ${seed} step ${s} side table words parity`);
        }
        if (s > 0) {
          if (instB.calls.setTree === beforeSet) deltaSuccessSteps += 1;
          else fallbackSetTreeSteps += 1;
        }
      }
    } finally {
      engineA.dispose();
      engineB.dispose();
    }
  }
  assert.ok(deltaSuccessSteps >= 80, `expected >=80 incremental passes without set_tree, saw ${deltaSuccessSteps}`);
  assert.ok(fallbackSetTreeSteps >= 5, `expected >=5 explicit topology set_tree passes, saw ${fallbackSetTreeSteps}`);
});

test('M1062 delta parity retry / exhausted retry / status-11 fail-closed paths match baseline', async () => {
  const baseline = await loadBaseline();

  for (const mode of ['retry', 'exhaust']) {
    const plan = new Map(mode === 'exhaust' ? [[1, 3], [2, 1]] : [[1, 3]]);
    const makeInst = () => {
      const local = { trigger: false, relayouts: 0 };
      const inst = makeSpyExports({
        onRelayoutOk: (handle, _attempt, real) => {
          if (!local.trigger) return;
          local.relayouts += 1;
          const corruptRow = plan.get(local.relayouts);
          if (corruptRow === undefined) return;
          const outPtr = real.air_layout_output_ptr(handle) >>> 0;
          const outCount = real.air_layout_output_count(handle) >>> 0;
          if (!outPtr || corruptRow >= outCount) return;
          const dv = new DataView(real.memory.buffer);
          const off = outPtr + corruptRow * 136 + 8;
          dv.setFloat32(off, dv.getFloat32(off, true) + 1, true);
        },
      });
      inst.local = local;
      return inst;
    };
    const instA = makeInst();
    const instB = makeInst();
    const engineA = baseline.createRustLayout({ layoutExports: instA.layoutExports });
    const engineB = createRustLayout({ layoutExports: instB.layoutExports });
    try {
      const rootA = makeNode({ display: 'flex', flexDirection: 'column', width: 200, alignItems: 'center' }, [
        makeNode({ display: 'block', width: 60, height: 19.2 }),
        makeNode({ display: 'block', width: 100, height: 20 }),
        makeNode({ display: 'block', width: 50, height: 20 }),
        makeText('tail'),
      ]);
      const rootB = makeNode({ display: 'flex', flexDirection: 'column', width: 200, alignItems: 'center' }, [
        makeNode({ display: 'block', width: 60, height: 19.2 }),
        makeNode({ display: 'block', width: 100, height: 20 }),
        makeNode({ display: 'block', width: 50, height: 20 }),
        makeText('tail'),
      ]);
      const opts = { viewport: { width: 400, height: 300 }, measureTextRun };
      engineA.layoutTree(rootA, opts);
      engineB.layoutTree(rootB, opts);
      rootA.childNodes[1].styleRecordV2 = recV2({ display: 'block', width: 100, height: 40 });
      rootB.childNodes[1].styleRecordV2 = recV2({ display: 'block', width: 100, height: 40 });
      instA.local.relayouts = 0;
      instB.local.relayouts = 0;
      instA.local.trigger = true;
      instB.local.trigger = true;
      const rA = engineA.layoutTree(rootA, opts);
      if (mode === 'exhaust') {
        assert.throws(() => engineB.layoutTree(rootB, opts), (err) => {
          assert.equal(err.name, 'RustLayoutError');
          assert.equal(err.code, 'AIR_LAYOUT_DELTA_PARITY');
          return true;
        });
        instA.local.trigger = false;
        instB.local.trigger = false;
        assert.equal(instB.calls.setTree, 1, 'exhausted parity guard never falls back to set_tree');
        assert.equal(instB.local.relayouts, 2, 'exactly two delta relayout attempts before fail-closed throw');
      } else {
        const rB = engineB.layoutTree(rootB, opts);
        instA.local.trigger = false;
        instB.local.trigger = false;
        assert.deepEqual(snapshotResult(rB), snapshotResult(rA), `${mode} output parity`);
        assert.deepEqual(instB.calls.trace, instA.calls.trace, `${mode} wasm call sequence parity`);
        assert.equal(instB.calls.setTree, 1, 'retry repair stays on delta session without set_tree');
        assert.equal(instB.local.relayouts, 2, 'retry performs two relayout attempts');
      }
    } finally {
      engineA.dispose();
      engineB.dispose();
    }
  }

  // Full set_tree / relayout status 11 must fail closed identically (never swallowed).
  for (const failStage of ['air_layout_set_tree', 'air_layout_relayout']) {
    const faultA = { active: false, once: false };
    const faultB = { active: false, once: false };
    const instA = makeSpyExports(faultA);
    const instB = makeSpyExports(faultB);
    faultA.onStatus = (name) => (faultA.active && name === failStage ? 11 : undefined);
    faultB.onStatus = (name) => (faultB.active && name === failStage ? 11 : undefined);
    const engineA = baseline.createRustLayout({ layoutExports: instA.layoutExports });
    const engineB = createRustLayout({ layoutExports: instB.layoutExports });
    try {
      const rootA = makeNode({ width: 200, height: 100 }, [makeNode({ width: 50, height: 20 })]);
      const rootB = makeNode({ width: 200, height: 100 }, [makeNode({ width: 50, height: 20 })]);
      engineA.layoutTree(rootA, { viewport: { width: 400, height: 300 } });
      engineB.layoutTree(rootB, { viewport: { width: 400, height: 300 } });
      if (failStage === 'air_layout_set_tree') {
        rootA.childNodes.push(makeNode({ width: 40, height: 15 }));
        rootB.childNodes.push(makeNode({ width: 40, height: 15 }));
      } else {
        rootA.childNodes[0].styleRecordV2 = recV2({ width: 90, height: 20 });
        rootB.childNodes[0].styleRecordV2 = recV2({ width: 90, height: 20 });
      }
      faultA.active = true;
      faultB.active = true;
      let errA = null;
      let errB = null;
      try { engineA.layoutTree(rootA, { viewport: { width: 400, height: 300 } }); } catch (e) { errA = e; }
      try { engineB.layoutTree(rootB, { viewport: { width: 400, height: 300 } }); } catch (e) { errB = e; }
      assert.ok(errA, `${failStage} baseline threw`);
      assert.ok(errB, `${failStage} current threw`);
      assert.equal(errB.name, errA.name);
      assert.equal(errB.code, errA.code);
      assert.equal(errB.message, errA.message);
      assert.deepEqual({ ...errB.details, cause: undefined }, { ...errA.details, cause: undefined });
    } finally {
      faultA.active = false;
      faultB.active = false;
      engineA.dispose();
      engineB.dispose();
    }
  }
  void BASE_EXPORTS;
});

test('M1062 resolveStyleFor branch matrix (v2/hooks/default/pseudo/side-channel/rev1) matches baseline', async () => {
  const baseline = await loadBaseline();
  const side = {
    transforms: [transformRow(4, 7)],
  };
  const weirdVa = { verticalAlign: '  middle  ', 'vertical-align': 'text-bottom' };
  const gpVa = {
    cssText: 'vertical-align: top; margin-left: auto',
    getPropertyValue(prop) { if (prop === 'vertical-align') return 'text-bottom'; return ''; },
  };
  const makeTree = () => {
    const recA = recV2({ display: 'flex', flexWrap: 'wrap', width: 360, padding: 6, gap: 4 });
    const root = { nodeType: 1, tagName: 'DIV', styleRecordV2: recA, record: recA, childNodes: [
      makeNode({ display: 'block', width: 80, height: 20 }, [], {}),
      makeNode({ display: 'block', width: 80, height: 20 }, [], {}),
      makeNode({ display: 'block', width: 80, height: 20 }, [], {}),
      makeNode({ display: 'block', width: 80, height: 20, verticalAlign: 'middle' }, [], {}),
      makeNode({ display: 'inline-block', width: 40, height: 16, aspectRatio: 1.5, order: 2, flexBasis: 20 }, [], {}),
      (() => { const n = makeNode({ display: 'block', width: 120, height: 40 }); n.styleRecordV2 = null; n.style = { verticalAlign: 'bottom', marginTop: 'auto' }; return n; })(),
      { nodeType: 3, data: 'anonymous text run' },
    ] };
    root.childNodes[0].style = weirdVa;
    root.childNodes[1].style = gpVa;
    root.childNodes[2].style = 'margin: auto; vertical-align: super !important';
    root.childNodes[3].pseudoVerticalAlign = 'text-top';
    return root;
  };
  const rootA = makeTree();
  const rootB = makeTree();
  rootB.childNodes[3].styleRecordV2 = new Uint32Array(rootB.childNodes[3].styleRecordV2);
  rootB.childNodes[3].styleRecordV2[110] = 1;
  rootA.childNodes[3].styleRecordV2[110] = 1;
  rootA.childNodes[3].record = rootA.childNodes[3].styleRecordV2;
  rootB.childNodes[3].record = rootB.childNodes[3].styleRecordV2;

  const rev1RecA = new Uint32Array(rootA.childNodes[4].styleRecordV2);
  rev1RecA[0] = 1;
  rev1RecA[122] = 2;
  rev1RecA[123] = f32Bits(-4);
  rootA.childNodes[4].styleRecordV2 = rev1RecA;
  rootA.childNodes[4].record = rev1RecA;
  const rev1RecB = new Uint32Array(rev1RecA);
  rootB.childNodes[4].styleRecordV2 = rev1RecB;
  rootB.childNodes[4].record = rev1RecB;

  const run = (engine, root, variant) => {
    const opts = {
      viewport: { width: 500, height: 400 },
      measureTextRun,
      getStyleRecord: (n) => (n && n.record ? n.record : null),
      styleRecordV2SideTables: side,
      getPseudoStyle: (n) => (n === root.childNodes[0] ? recV2({ display: 'inline-block', width: 24, height: 12, verticalAlign: 'middle' }) : null),
      getPseudoContent: (_n, p) => (p === '::before' ? 'marker' : ''),
    };
    if (variant === 1) {
      opts.getStyleRecord = () => null;
      opts.getStyleRecordV2 = (n, pseudo) => (pseudo ? recV2({ display: 'inline-block', width: 20, height: 10 }) : (n && n.styleRecordV2) || null);
      opts.getVerticalAlign = () => 'baseline';
      opts.getAspectRatio = () => '4 / 3';
      opts.getFlexBasis = () => 'auto';
      opts.getMarginAuto = () => ({ left: true, right: false });
      opts.getFlexStyle = () => ({ alignSelf: 'center', order: 3 });
    } else if (variant === 2) {
      opts.getStyleRecord = () => null;
      for (const n of rootB.childNodes) n.styleRecordV2 = null;
      rootB.styleRecordV2 = null;
      opts.getStyleRecordV2 = () => { throw new Error('hook plain throw'); };
      opts.getMarginAuto = () => { throw new Error('ma plain throw'); };
      opts.getVerticalAlign = () => { throw new Error('va plain throw'); };
    }
    return engine.layoutTree(root, opts);
  };

  const engineA = baseline.createRustLayout({ layoutWasmBytes: WASM_BYTES });
  const engineB = createRustLayout({ layoutWasmBytes: WASM_BYTES });
  try {
    for (const variant of [0, 1, 0]) {
      const rA = run(engineA, rootA, variant);
      const rB = run(engineB, rootB, variant);
      assert.deepEqual(snapshotResult(rB), snapshotResult(rA), `resolveStyleFor variant ${variant} parity`);
    }
    // Variant 2 plain hook throws now propagate unchanged (ADR-037, no swallow).
    let hookThrow = null;
    try { run(engineB, rootB, 2); } catch (err) { hookThrow = err; }
    assert.ok(hookThrow && (hookThrow.message === 'hook plain throw' || hookThrow.message === 'ma plain throw' || hookThrow.message === 'va plain throw'), 'plain hook error propagates unchanged');
    const thrower = { get verticalAlign() { throw new Error('va boom'); } };
    assert.throws(() => engineB.layoutTree({ nodeType: 1, childNodes: [], style: thrower, styleRecordV2: recV2({ width: 100, height: 20 }) }, { viewport: { width: 500, height: 400 }, getStyleRecord: (n) => n.styleRecordV2 }), (err) => err && err.message === 'va boom');
    // Kernel resolver errors must propagate identically (fail-closed, never swallowed).
    let kA = null;
    let kB = null;
    for (const [engine, root, capture] of [[engineA, rootA, (e) => { kA = e; }], [engineB, rootB, (e) => { kB = e; }]]) {
      try {
        engine.layoutTree(root, {
          viewport: { width: 500, height: 400 },
          measureTextRun,
          getVerticalAlign: () => { const err = new Error('kernel va rejected'); err.code = 'STYLE_KERNEL_RESOLVER_ERROR'; throw err; },
        });
      } catch (err) { capture(err); }
    }
    assert.ok(kA && kB, 'kernel errors thrown');
    assert.equal(kB.code, kA.code);
    assert.equal(kB.message, kA.message);
  } finally {
    engineA.dispose();
    engineB.dispose();
  }
});

test('M1062 styleSnapshotFromV2 unit parity, fresh-copy independence, and reentrant hook safety', async () => {
  const extra = '\nexport { styleSnapshotFromV2 as __styleSnapshotFromV2 };\n';
  const baseMod = await loadModuleFromSource(baselineSource(), 'snapbase', extra);
  const curMod = await loadModuleFromSource(
    fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs'), 'utf8'),
    'snapcur',
    extra,
  );
  const template = recV2({ display: 'block', width: 100, lineHeight: 20, fontSize: 16 });
  const cases = [template];
  for (let code = 0; code < 12; code += 1) {
    const w = template.slice();
    w[STYLE_V2_WORD.WHITE_SPACE] = code;
    w[STYLE_V2_WORD.TEXT_ALIGN] = (code * 3) % 11;
    cases.push(w);
  }
  for (const kind of [0, 1, 2, 3, 99]) {
    const w = template.slice();
    w[STYLE_V2_WORD.LINE_HEIGHT_KIND] = kind;
    w[STYLE_V2_WORD.LINE_HEIGHT_VALUE] = f32Bits(kind === 99 ? NaN : 1.35);
    cases.push(w);
  }
  for (const w of cases) {
    assert.deepEqual(curMod.__styleSnapshotFromV2(w), baseMod.__styleSnapshotFromV2(w));
  }
  const s1 = curMod.__styleSnapshotFromV2(template);
  const s2 = curMod.__styleSnapshotFromV2(template);
  assert.notEqual(s1, s2, 'snapshot returns fresh object each call');

  // Reentrant layoutTree from getStyleRecordV2 hook (and after inner throw) while delta pass is live.
  const baseline = await loadBaseline();
  const instReA = makeSpyExports();
  const instReB = makeSpyExports();
  const engineA = baseline.createRustLayout({ layoutExports: instReA.layoutExports });
  const engineB = createRustLayout({ layoutExports: instReB.layoutExports });
  try {
    const hookChildA = { nodeType: 1, tagName: 'SPAN', reenter: true, childNodes: [] };
    const hookChildB = { nodeType: 1, tagName: 'SPAN', reenter: true, childNodes: [] };
    const ra = makeNode({ width: 200, height: 100 }, [hookChildA, makeNode({ width: 50, height: 20 }), makeText('outer')]);
    const rb = makeNode({ width: 200, height: 100 }, [hookChildB, makeNode({ width: 50, height: 20 }), makeText('outer')]);
    const inner = makeNode({ width: 40, height: 12 }, [makeText('inner')]);
    const optsFor = (engine, isOuterRef) => ({
      viewport: { width: 400, height: 300 },
      measureTextRun,
      getStyleRecordV2: (node) => {
        if (node && node.reenter && !node.reentered) {
          node.reentered = true;
          engine.layoutTree(inner, { viewport: { width: 200, height: 100 }, measureTextRun });
          if (node.throwAfterInner) throw new Error('outer hook throws after inner layout');
        }
        return node && node.styleRecordV2 ? node.styleRecordV2 : null;
      },
      getStyleRecord: (node) => (node && node.styleRecordV2) || null,
      __outerRef: isOuterRef,
    });
    engineA.layoutTree(ra, optsFor(engineA, true));
    engineB.layoutTree(rb, optsFor(engineB, false));
    hookChildA.reentered = false;
    hookChildB.reentered = false;
    const rA = engineA.layoutTree(ra, optsFor(engineA, true));
    const rB = engineB.layoutTree(rb, optsFor(engineB, false));
    assert.deepEqual(snapshotResult(rB), snapshotResult(rA), 'reentrant pass parity');
    assert.deepEqual(instReB.calls.trace, instReA.calls.trace, 'reentrant wasm sequence parity');
    hookChildA.reentered = false;
    hookChildB.reentered = false;
    hookChildA.throwAfterInner = true;
    hookChildB.throwAfterInner = true;
    // Plain hook error thrown after inner reentrant layout propagates unchanged (ADR-037).
    assert.throws(() => engineB.layoutTree(rb, optsFor(engineB, false)), (err) => err && err.message === 'outer hook throws after inner layout');
    hookChildA.throwAfterInner = false;
    hookChildB.throwAfterInner = false;
    // Next incremental pass after the throw must remain clean.
    const afterA = engineA.layoutTree(ra, { viewport: { width: 400, height: 300 }, measureTextRun });
    const afterB = engineB.layoutTree(rb, { viewport: { width: 400, height: 300 }, measureTextRun });
    const snapAfterA = snapshotResult(afterA);
    const snapAfterB = snapshotResult(afterB);
    snapAfterA.stats = null;
    snapAfterB.stats = null;
    assert.deepEqual(snapAfterB, snapAfterA, 'post-throw next explicit pass produces identical boxes');
  } finally {
    engineA.dispose();
    engineB.dispose();
  }
});
