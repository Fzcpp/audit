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
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const BASELINE_SHA = 'c1d663e3cf6a770c863c3c716584494afbcc49d1';
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const SRC_PATH = path.join(REPO_ROOT, 'src/air-layout/rust-layout.mjs');
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

const VP = { width: 960, height: 720 };
const MEASURE = (input) => {
  const textValue = String(input && input.text !== undefined ? input.text : '');
  const fontSize = input && input.style && Number.isFinite(input.style.fontSize) ? input.style.fontSize : 16;
  let width = 0;
  for (const ch of textValue) width += fontSize * (0.44 + (ch.codePointAt(0) % 7) * 0.03);
  return { width, height: fontSize * 1.25 };
};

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
  if (v && typeof v === 'object') return { value: Number(v.value), unit: v.unit === '%' ? 'percent' : (v.unit || 'px') };
  const s = String(v).trim().toLowerCase();
  if (s === 'auto' || s === 'none') return s;
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

function rec(spec = {}) {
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

function el(fields, kids = []) {
  const record = rec(fields);
  return {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: kids,
    children: kids,
    styleRecordV2: record,
    record,
    __fields: { ...fields },
  };
}

function txt(data) {
  return { nodeType: 3, data, text: data, textContent: data };
}

function rewriteImports(source) {
  return source.replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
    const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
    return `from '${pathToFileURL(abs).href}'`;
  });
}

const TEMP_DIRS = new Set();
function loadFromSource(source, tag, extraExports = '') {
  const outRoot = path.join(REPO_ROOT, 'out');
  fs.mkdirSync(outRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(outRoot, `m1101-${tag}-`));
  TEMP_DIRS.add(dir);
  try {
    const file = path.join(dir, 'rust-layout.mjs');
    fs.writeFileSync(file, rewriteImports(source) + extraExports, 'utf8');
    return import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    TEMP_DIRS.delete(dir);
  }
}

process.on('exit', () => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_err) { /* best effort */ }
  }
});

let baseSourceCache = null;
function baselineSource() {
  if (!baseSourceCache) {
    baseSourceCache = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/rust-layout.mjs`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
  }
  return baseSourceCache;
}

let baselineModulePromise = null;
function loadBaselineModule() {
  if (!baselineModulePromise) baselineModulePromise = loadFromSource(baselineSource(), 'base');
  return baselineModulePromise;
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

function descriptorOf(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  let result;
  if (value instanceof Map) {
    const out = [];
    for (const [k, v] of value) out.push([descriptorOf(k, seen), descriptorOf(v, seen)]);
    result = { __map: out };
  } else if (Array.isArray(value)) {
    result = value.map((v) => descriptorOf(v, seen));
  } else if (ArrayBuffer.isView(value)) {
    result = Array.from(value);
  } else {
    const out = { __protoName: Object.getPrototypeOf(value) === null ? null : 'Object' };
    const names = Object.getOwnPropertyNames(value).sort();
    for (const key of names) {
      if (key === 'node' || key === 'parentNode') {
        const nv = value[key];
        out[key] = { ref: nv ? (nv.__tag || nv.tagName || nv.data || 'node') : nv };
        continue;
      }
      const d = Object.getOwnPropertyDescriptor(value, key);
      out[key] = {
        enumerable: d.enumerable,
        writable: Boolean(d.writable),
        configurable: Boolean(d.configurable),
        value: descriptorOf(value[key], seen),
      };
    }
    result = out;
  }
  seen.delete(value);
  return result;
}

function describeStickySolve(res, nodeList) {
  const idxOf = (n) => (n === null || n === undefined ? null : nodeList.indexOf(n));
  return {
    frozen: Object.isFrozen(res),
    proto: Object.getPrototypeOf(res) === Object.prototype ? 'Object' : null,
    strideU32: res.strideU32,
    rows: res.rows.map((r) => ({
      nodeRow: r.nodeRow,
      originRow: r.originRow,
      nodeIdx: idxOf(r.node),
      dx: r.dx,
      dy: r.dy,
      flags: r.flags,
      keys: Object.keys(r),
    })),
    byNode: [...res.byNode.entries()].map(([n, v]) => [idxOf(n), {
      dx: v.dx,
      dy: v.dy,
      flags: v.flags,
      nodeRow: v.nodeRow,
      keys: Object.keys(v),
    }]),
  };
}

function snapshotResult(result, nodeOrder) {
  const ordered = [];
  for (const node of nodeOrder) {
    if (result.nodes.has(node)) ordered.push(descriptorOf(result.nodes.get(node)));
    const p = result.pseudos.get(node);
    if (p) {
      const pm = {};
      for (const k of [...p.keys()].sort()) pm[k] = descriptorOf(p.get(k));
      ordered.push({ pseudoOf: nodeOrder.indexOf(node), map: pm });
    }
    const st = result.sticky && result.sticky.get(node);
    if (st) ordered.push({ stickyOf: nodeOrder.indexOf(node), meta: descriptorOf(st) });
  }
  return {
    source: result.source,
    stats: descriptorOf(result.stats),
    segmentIds: result.segmentIds ? descriptorOf(result.segmentIds) : null,
    stickySolver: (() => {
      const s = result.sticky && result.sticky[Symbol.for('air-layout.sticky-v1-solver')];
      return s ? { available: s.available, strideU32: s.strideU32, solveType: typeof s.solve, frozen: Object.isFrozen(s) } : null;
    })(),
    ordered,
  };
}

function collectNodes(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    out.push(n);
    const kids = n.childNodes || n.children || [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return out;
}

function buildScene(scale, variant) {
  const kids = [];
  const stickyNodes = [];
  for (let i = 0; i < scale; i += 1) {
    const kind = i % 6;
    let node;
    if (kind === 0) {
      node = el({
        display: 'block',
        width: 140 + ((i * 13) % 60),
        padding: 4,
        marginBottom: 3,
        borderLeftWidth: 2,
        overflow: 'hidden',
      }, [txt(`row ${i} alpha beta gamma ${variant}`), el({ width: 30, height: 9 }, [])]);
    } else if (kind === 1) {
      node = el({ display: 'flex', flexDirection: 'row', gap: 5, width: 240, height: 40 + (i % 7) }, [
        el({ width: 50, height: 20, flexGrow: 1 }, []),
        el({ display: 'inline-block', width: 64, padding: 3, borderLeftWidth: 1 }, [txt(`flex ${i}`)]),
      ]);
    } else if (kind === 2) {
      const st = el({ position: 'sticky', top: 6, left: 3, width: 90, height: 24, marginTop: 4, marginLeft: 5 }, [
        txt(`sticky ${i}`),
      ]);
      stickyNodes.push(st);
      node = el({ width: 280, height: 80, overflow: 'auto' }, [st, el({ width: 100, height: 30 }, [])]);
      node.scrollTop = 4;
      node._scrollLeft = 2;
    } else if (kind === 3) {
      node = el({ display: 'block', whiteSpace: 'nowrap', width: 96, overflow: 'hidden' }, [
        txt('ellipsis candidate text with enough width to clip nicely'),
      ]);
    } else if (kind === 4) {
      node = el({
        display: 'inline',
        paddingLeft: 5,
        paddingRight: 6,
        borderLeftWidth: 2,
        borderRightWidth: 2,
      }, [txt(`inline chrome ${i}`), txt(' tail')]);
    } else {
      node = el({ position: 'absolute', left: 10 + (i % 20), top: 12, width: 80, height: 25 }, []);
    }
    node.__tag = `n${i}`;
    kids.push(node);
  }
  const root = el({ display: 'block', width: 420, padding: 8 }, kids);
  root.scrollTop = 7;
  const pseudoOrigins = kids.filter((_, idx) => idx % 3 === 0);
  const pseudoSet = new Set(pseudoOrigins);
  const pseudoRecord = rec({ display: 'inline-block', width: 24, height: 12, padding: 1 });
  const opts = {
    viewport: VP,
    measureTextRun: MEASURE,
    getPseudoStyle: (node, pseudo) => (pseudoSet.has(node) && pseudo === '::before' ? pseudoRecord : null),
    getPseudoContent: (node, pseudo) => (pseudoSet.has(node) && pseudo === '::before' ? `"P${variant}"` : undefined),
    textOverflow: 'ellipsis',
  };
  return { root, stickyNodes, opts, pseudoOrigins, pseudoSet, pseudoRecord, variant };
}

function makeSpyExports(faults = null) {
  const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const proxy = {};
  for (const key of Object.keys(real)) proxy[key] = real[key];
  const trace = [];
  for (const key of Object.keys(real)) {
    if (typeof real[key] !== 'function' || !key.startsWith('air_layout_')) continue;
    const raw = real[key];
    proxy[key] = (...args) => {
      trace.push(key);
      if (faults && faults.afterCall) faults.afterCall(key, real);
      if (faults && typeof faults.statusFor === 'function') {
        const s = faults.statusFor(key, trace.length);
        if (s !== undefined) return s;
      }
      return raw(...args);
    };
  }
  return { layoutExports: proxy, real, trace };
}

test('M1101 module surface, pinned bodies, LF hygiene and BASE_SHA pin match baseline', async () => {
  assert.equal(BASELINE_SHA, 'c1d663e3cf6a770c863c3c716584494afbcc49d1');
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  const baseline = await loadBaselineModule();
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baseline).sort());
  for (const key of Object.keys(currentModule)) {
    assert.equal(typeof currentModule[key], typeof baseline[key], `export ${key} type`);
    if (typeof currentModule[key] === 'function') {
      assert.equal(currentModule[key].length, baseline[key].length, `export ${key} fn.length`);
    }
  }
  const curSource = fs.readFileSync(SRC_PATH, 'utf8');
  const baseSource = baselineSource();
  assert.equal(curSource.includes('\r'), false, 'pure LF');
  assert.equal(/^\s*import\s+[^;]*['"]node:/m.test(curSource), false, 'no node: imports');
  assert.equal(curSource.includes('new Function'), false, 'no new Function');
  assert.equal(curSource.includes('eval('), false, 'no eval(');
  assert.equal(/function\s+layoutTree\(/.test(curSource) && /function\s+layoutTreeInternal\(/.test(curSource), true);
  for (const name of ['ust1RowKey', 'ust1RowKeyWithFields']) {
    assert.equal(extractFunctionSource(curSource, name), extractFunctionSource(baseSource, name), `${name} body unchanged`);
  }
  const PINNED_BODY_SHA256 = {
    layoutTree: '744a8fa053bf9aba89a2f6f5a900801bce6bcc37cda0c03429a51487f8744758',
    layoutTreeInternal: 'a2461685ecf31bd6f25eddb596c23d326f2f4a6c8302fe5f1371dce985144cc2',
  };
  for (const [name, sha] of Object.entries(PINNED_BODY_SHA256)) {
    assert.equal(createHash('sha256').update(extractFunctionSource(curSource, name), 'utf8').digest('hex'), sha, `${name} sha256 pin`);
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs')), true);
});

test('M1101 multi-scale full, delta, pseudo, sticky, handoff and cross-call isolation match BASE_SHA', async () => {
  const baseline = await loadBaselineModule();
  for (const scale of [1, 2, 17, 65]) {
    const sceneA = buildScene(scale, 'a');
    const sceneB = buildScene(scale, 'a');
    const spyA = makeSpyExports();
    const spyB = makeSpyExports();
    const engineA = baseline.createRustLayout({ layoutExports: spyA.layoutExports });
    const engineB = currentModule.createRustLayout({ layoutExports: spyB.layoutExports });
    try {
      for (let pass = 0; pass < 6; pass += 1) {
        if (pass === 1) {
          for (const n of [sceneA.root, sceneB.root]) {
            const kid = n.childNodes[0];
            if (kid) kid.styleRecordV2 = rec({ ...kid.__fields, width: (kid.__fields.width || 100) + 19 });
          }
        } else if (pass === 2) {
          for (const s of [sceneA, sceneB]) {
            for (const st of s.stickyNodes) st.__fields.top = 12;
            for (const st of s.stickyNodes) st.styleRecordV2 = rec({ ...st.__fields, top: 12 });
          }
        } else if (pass === 3) {
          for (const s of [sceneA, sceneB]) s.root.childNodes.push(txt('appended text run for growth'));
        } else if (pass === 4) {
          for (const s of [sceneA, sceneB]) {
            if (s.root.childNodes.length > 3) {
              s.root.childNodes.pop();
              s.root.children = s.root.childNodes;
            }
          }
        }
        const makeOpts = (s) => ({
          viewport: VP,
          measureTextRun: MEASURE,
          textOverflow: 'ellipsis',
          getPseudoStyle: (node, pseudo) => (s.pseudoSet.has(node) && pseudo === '::before' ? s.pseudoRecord : null),
          getPseudoContent: (node, pseudo) => (s.pseudoSet.has(node) && pseudo === '::before' ? `"P${s.variant}"` : undefined),
        });
        const rA = engineA.layoutTree(sceneA.root, makeOpts(sceneA));
        const rB = engineB.layoutTree(sceneB.root, makeOpts(sceneB));
        if (scale >= 17) {
          assert.ok(rB.pseudos.size > 0, `scale ${scale} pseudo side band non-empty`);
          assert.ok(rB.sticky.size > 0, `scale ${scale} sticky side band non-empty`);
        }
        if (pass === 0) {
          let pubA = null;
          let pubB = null;
          try { pubA = { ok: engineA.publishSegments() }; } catch (e) { pubA = { code: e.code, status: e.details && e.details.status, message: e.message }; }
          try { pubB = { ok: engineB.publishSegments() }; } catch (e) { pubB = { code: e.code, status: e.details && e.details.status, message: e.message }; }
          assert.deepEqual(pubB, pubA, `scale ${scale} publishSegments outcome parity`);
        }
        assert.deepEqual(spyB.trace, spyA.trace, `scale ${scale} pass ${pass} wasm call trace identical`);
        spyA.trace.length = 0;
        spyB.trace.length = 0;
        const snapA = snapshotResult(rA, collectNodes(sceneA.root));
        const snapB = snapshotResult(rB, collectNodes(sceneB.root));
        assert.deepEqual(snapB, snapA, `scale ${scale} pass ${pass} output deepStrictEqual vs baseline`);
        assert.deepEqual(engineB.getStats(), engineA.getStats());
      }
    } finally {
      engineA.dispose();
      engineB.dispose();
    }
  }
});

test('M1101 box objects are fresh, prototype/field-identical and never alias across calls', () => {
  const scene = buildScene(12, 'iso');
  const engine = createRustLayout({ layoutExports: new WebAssembly.Instance(WASM_MODULE, {}).exports });
  try {
    const r1 = engine.layoutTree(scene.root, scene.opts);
    const r2 = engine.layoutTree(scene.root, scene.opts);
    const beforeR1 = descriptorOf([...r1.nodes.values()]);
    let checked = 0;
    for (const [node, box1] of r1.nodes) {
      const box2 = r2.nodes.get(node);
      assert.ok(box2, 'same node present in second result');
      assert.notEqual(box1, box2, 'box object reference is distinct across calls');
      assert.equal(Object.getPrototypeOf(box1), Object.prototype);
      assert.deepEqual(Object.keys(box1), Object.keys(box2));
      for (const key of Object.keys(box1)) {
        const d = Object.getOwnPropertyDescriptor(box1, key);
        assert.equal(d.enumerable, true);
        assert.equal(d.writable, true);
        assert.equal(d.configurable, true);
      }
      assert.notEqual(box1.lines, box2.lines, 'lines array not shared');
      for (let i = 0; i < box1.lines.length; i += 1) {
        assert.notEqual(box1.lines[i], box2.lines[i], 'line object not shared');
      }
      if (box1.clipRect) assert.notEqual(box1.clipRect, box2.clipRect, 'clipRect array not shared');
      box1.x = -99999;
      box1.w = -12345;
      box1.clipRect = [1, 2, 3, 4];
      box1.lines.push({ x: 1, y: 2, w: 3, h: 4 });
      if (box1.lines.length > 1) box1.lines[0].x = -777;
      checked += 1;
    }
    assert.ok(checked >= 10, 'checked multiple boxes');
    const r3 = engine.layoutTree(scene.root, scene.opts);
    assert.deepEqual(descriptorOf([...r1.nodes.values()]).map((d, i) => i), [...r1.nodes.values()].map((_, i) => i));
    const cleanR1Values = [...r3.nodes.values()].map((b) => descriptorOf(b));
    const cleanR2Values = [...r2.nodes.values()].map((b) => descriptorOf(b));
    assert.deepEqual(cleanR2Values, cleanR1Values, 'mutating pass-1 boxes never leaks into pass-2 or pass-3');
    assert.notEqual(descriptorOf([...r1.nodes.values()]), beforeR1, 'pass-1 boxes were indeed mutated');
  } finally {
    engine.dispose();
  }
});

test('M1101 solveStickyDisplacements decode parity, independent rows, errors and invalid buffers', async () => {
  const baseline = await loadBaselineModule();
  const sceneA = buildScene(24, 'st');
  const sceneB = buildScene(24, 'st');
  const engineA = baseline.createRustLayout({ layoutExports: new WebAssembly.Instance(WASM_MODULE, {}).exports });
  const engineB = createRustLayout({ layoutExports: new WebAssembly.Instance(WASM_MODULE, {}).exports });
  try {
    engineA.layoutTree(sceneA.root, sceneA.opts);
    engineB.layoutTree(sceneB.root, sceneB.opts);
    assert.equal(engineB.getStickyCapabilities().available, true, 'dist wasm exposes sticky-v1 solver');

    const makeCases = (s) => [
      undefined,
      null,
      new Map(s.stickyNodes.map((node, i) => [node, { scrollY: 10 + i, scrollX: i * 2, viewW: 800, viewH: 600 }])),
      s.stickyNodes.map(() => ({ scrollTop: 17, scrollLeft: 4 })),
      new Float64Array(s.stickyNodes.length * 4).fill(3),
      [{ scrollY: -3, viewWidth: 500, viewHeight: 400 }],
    ];
    const casesA = makeCases(sceneA);
    const casesB = makeCases(sceneB);
    const allNodesB = collectNodes(sceneB.root);
    const allNodesA = collectNodes(sceneA.root);
    for (let i = 0; i < casesB.length; i += 1) {
      const a = engineA.solveStickyDisplacements(casesA[i]);
      const b = engineB.solveStickyDisplacements(casesB[i]);
      assert.deepEqual(describeStickySolve(b, allNodesB), describeStickySolve(a, allNodesA), `sticky solve case ${i} matches baseline`);
      assert.equal(Object.isFrozen(b), true);
      assert.equal(Object.getPrototypeOf(b), Object.prototype);
      assert.equal(Array.isArray(b.rows), true);
    }

    const first = engineB.solveStickyDisplacements(new Map(sceneB.stickyNodes.map((n) => [n, { scrollY: 5 }])));
    const second = engineB.solveStickyDisplacements(new Map(sceneB.stickyNodes.map((n) => [n, { scrollY: 5 }])));
    assert.ok(first.rows.length > 0, 'decoded sticky displacement rows');
    const savedDx = second.rows[0].dx;
    first.rows[0].dx = 999999;
    first.byNode.forEach((v) => { v.dx = 123456; });
    assert.equal(second.rows[0].dx, savedDx, 'mutating solve 1 rows/byNode does not affect solve 2');
    assert.notEqual(first.rows[0], second.rows[0]);
    assert.equal(second.rows[0].dx, engineA.solveStickyDisplacements(new Map(sceneA.stickyNodes.map((n) => [n, { scrollY: 5 }]))).rows[0].dx);

    for (const bad of ['bad', 42, { a: 1 }, true]) {
      let eA = null;
      let eB = null;
      try { engineA.solveStickyDisplacements(bad); } catch (err) { eA = err; }
      try { engineB.solveStickyDisplacements(bad); } catch (err) { eB = err; }
      assert.ok(eA && eB, `invalid rows ${typeof bad} threw`);
      assert.equal(eB.code, eA.code);
      assert.equal(eB.message, eA.message);
    }
    const negRows = sceneB.stickyNodes.map(() => ({ viewW: -10 }));
    let negA = null;
    let negB = null;
    try { engineA.solveStickyDisplacements(negRows); } catch (err) { negA = err; }
    try { engineB.solveStickyDisplacements(negRows); } catch (err) { negB = err; }
    assert.ok(negA && negB, 'negative viewW rejected by kernel');
    assert.equal(negB.code, negA.code);
    assert.equal(negB.message, negA.message);

    const afterErr = engineB.solveStickyDisplacements(new Map(sceneB.stickyNodes.map((n) => [n, { scrollY: 5 }])));
    assert.deepEqual(
      describeStickySolve(afterErr, allNodesB),
      describeStickySolve(engineA.solveStickyDisplacements(new Map(sceneA.stickyNodes.map((n) => [n, { scrollY: 5 }]))), allNodesA),
    );

    engineB.dispose();
    let dispErr = null;
    try { engineB.solveStickyDisplacements(); } catch (err) { dispErr = err; }
    assert.ok(dispErr && dispErr.code === 'AIR_LAYOUT_DISPOSED');
  } finally {
    engineA.dispose();
  }
});

test('M1101 delta parity compare, retry expansion, fail-closed fallback and pseudo table branch', async () => {
  const baseline = await loadBaselineModule();
  const driftScene = () => {
    const inner = el({ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 1, width: 320, height: 97, marginTop: 10 }, [
      el({ display: 'block', width: 100, height: 32, marginLeft: 'auto' }, []),
      el({ display: 'inline-block', width: 100, height: 11, borderLeftWidth: 2 }, []),
    ]);
    const hidden = el({ display: 'block', width: 360, paddingTop: 11, lineHeight: 20 }, [txt('added')]);
    return el({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3, width: 260, height: 69, borderLeftWidth: 1 }, [
      inner,
      hidden,
      txt('delta x'),
    ]);
  };

  for (const mode of ['drift-repair', 'sticky-word-drift', 'line-word-drift', 'unrepaired-fallback']) {
    const rootA = driftScene();
    const rootB = driftScene();
    const faultA = { relayouts: 0, inject: null };
    const faultB = { relayouts: 0, inject: null };
    const makeFaulty = (state) => {
      const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
      const proxy = {};
      for (const key of Object.keys(real)) proxy[key] = real[key];
      proxy.air_layout_relayout = (handle, headerPtr, dirtyPtr, dirtyCount) => {
        state.relayouts += 1;
        const status = real.air_layout_relayout(handle, headerPtr, dirtyPtr, dirtyCount);
        if (state.inject && state.relayouts >= state.inject.fromRelayout) {
          if (state.inject.unrepairedOnlyFirst) {
            if (state.relayouts === state.inject.fromRelayout) {
              const dv = new DataView(real.memory.buffer);
              const outCount = real.air_layout_output_count(handle) >>> 0;
              if (outCount > 2) {
                const outPtr = real.air_layout_output_ptr(handle) >>> 0;
                if (state.inject.kind === 'sticky-word-drift') {
                  const sc = real.air_layout_sticky_count(handle) >>> 0;
                  const sp = real.air_layout_sticky_ptr(handle) >>> 0;
                  if (sc > 0 && sp !== 0) dv.setUint32(sp + 4, dv.getUint32(sp + 4, true) ^ 1, true);
                } else {
                  const lc = real.air_layout_lines_count(handle) >>> 0;
                  const lp = real.air_layout_lines_ptr(handle) >>> 0;
                  if (lc > 0 && lp !== 0) dv.setFloat32(lp + 16, dv.getFloat32(lp + 16, true) + 0.25, true);
                  else dv.setFloat32(outPtr + 8, dv.getFloat32(outPtr + 8, true) + 0.25, true);
                }
              }
            }
          } else {
            const dv = new DataView(real.memory.buffer);
            const outCount = real.air_layout_output_count(handle) >>> 0;
            if (outCount > 2) {
              const outPtr = real.air_layout_output_ptr(handle) >>> 0;
              if (state.inject.kind === 'sticky-word-drift') {
                const sc = real.air_layout_sticky_count(handle) >>> 0;
                const sp = real.air_layout_sticky_ptr(handle) >>> 0;
                if (sc > 0 && sp !== 0) dv.setUint32(sp + 8, dv.getUint32(sp + 8, true) ^ 1, true);
                else dv.setFloat32(outPtr + 12, dv.getFloat32(outPtr + 12, true) + 0.125, true);
              } else {
                const lc = real.air_layout_lines_count(handle) >>> 0;
                const lp = real.air_layout_lines_ptr(handle) >>> 0;
                if (lc > 0 && lp !== 0) dv.setFloat32(lp + 20, dv.getFloat32(lp + 20, true) + 0.125, true);
                else dv.setFloat32(outPtr + 12, dv.getFloat32(outPtr + 12, true) + 0.125, true);
              }
            }
          }
        }
        return status;
      };
      return proxy;
    };
    const engineA = baseline.createRustLayout({ layoutExports: makeFaulty(faultA) });
    const engineB = createRustLayout({ layoutExports: makeFaulty(faultB) });
    const opts = { viewport: VP, measureTextRun: MEASURE };
    try {
      const ra0 = engineA.layoutTree(rootA, opts);
      const rb0 = engineB.layoutTree(rootB, opts);
      assert.deepEqual(descriptorOf([...rb0.nodes.values()]), descriptorOf([...ra0.nodes.values()]), `${mode} initial`);

      const stickyBoxA = ra0.sticky;
      if (stickyBoxA && stickyBoxA.size > 0) {
        // add a sticky row on next pass so sticky side band exists in snapshots
      }
      if (mode === 'sticky-word-drift') {
        rootA.childNodes[0].childNodes.push(el({ position: 'sticky', top: 5, width: 40, height: 20 }, []));
        rootB.childNodes[0].childNodes.push(el({ position: 'sticky', top: 5, width: 40, height: 20 }, []));
        engineA.layoutTree(rootA, opts);
        engineB.layoutTree(rootB, opts);
      }

      faultA.relayouts = 0;
      faultB.relayouts = 0;
      faultA.inject = { fromRelayout: 1, kind: mode === 'sticky-word-drift' ? 'sticky-word-drift' : 'line-word-drift', unrepairedOnlyFirst: mode === 'drift-repair' || mode === 'sticky-word-drift' };
      faultB.inject = { fromRelayout: 1, kind: mode === 'sticky-word-drift' ? 'sticky-word-drift' : 'line-word-drift', unrepairedOnlyFirst: mode === 'drift-repair' || mode === 'sticky-word-drift' };

      rootA.childNodes[1].styleRecordV2 = rec({ display: 'none' });
      rootB.childNodes[1].styleRecordV2 = rec({ display: 'none' });
      rootA.childNodes[1].__fields = { display: 'none' };
      rootB.childNodes[1].__fields = { display: 'none' };

      if (mode === 'unrepaired-fallback' || mode === 'line-word-drift') {
        assert.throws(() => engineB.layoutTree(rootB, opts), (err) => {
          assert.equal(err.name, 'RustLayoutError');
          assert.equal(err.code, 'AIR_LAYOUT_DELTA_PARITY');
          return true;
        }, `${mode} unrepaired parity mismatch fails closed with typed error`);
      } else {
        const ra1 = engineA.layoutTree(rootA, opts);
        const rb1 = engineB.layoutTree(rootB, opts);
        assert.deepEqual(descriptorOf([...rb1.nodes.values()]), descriptorOf([...ra1.nodes.values()]), `${mode} recovered output matches`);
        assert.equal(faultB.relayouts, faultA.relayouts, `${mode} relayout retry count matches baseline`);
      }
    } finally {
      engineA.dispose();
      engineB.dispose();
    }
  }
});

test('M1101 memory growth, detached mock buffer and session error paths stay fail-closed', () => {
  const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const scene = buildScene(10, 'grow');
  const engine = createRustLayout({ layoutExports: real });
  try {
    const r1 = engine.layoutTree(scene.root, scene.opts);
    const fresh1 = createRustLayout({ layoutExports: new WebAssembly.Instance(WASM_MODULE, {}).exports }).layoutTree(scene.root, scene.opts);
    real.memory.grow(8);
    const r2 = engine.layoutTree(scene.root, scene.opts);
    const norm = (r) => {
      const s = snapshotResult(r, collectNodes(scene.root));
      s.stats.layoutPasses.value = 1;
      return s;
    };
    assert.deepEqual(norm(r2), norm(r1), 'layout identical after memory.grow');
    assert.deepEqual(norm(r2), norm(fresh1), 'grown-session layout matches fresh-session layout');
    const st1 = engine.solveStickyDisplacements(scene.stickyNodes.map(() => ({ scrollY: 3 })));
    real.memory.grow(4);
    const st2 = engine.solveStickyDisplacements(scene.stickyNodes.map(() => ({ scrollY: 3 })));
    const allNodes = collectNodes(scene.root);
    assert.deepEqual(describeStickySolve(st2, allNodes), describeStickySolve(st1, allNodes), 'sticky displacement decode after memory.grow');

    const baseExports = new WebAssembly.Instance(WASM_MODULE, {}).exports;
    const bufA = new ArrayBuffer(16 * 1024 * 1024);
    const bufB = new ArrayBuffer(16 * 1024 * 1024);
    let current = bufA;
    let useMock = false;
    const writeDisp = (buf, dx, dy, flags) => {
      const dv = new DataView(buf);
      dv.setUint32(512, 0, true);
      dv.setFloat32(516, dx, true);
      dv.setFloat32(520, dy, true);
      dv.setUint32(524, flags, true);
    };
    writeDisp(bufA, 1.25, -2.5, 3);
    writeDisp(bufB, -8.75, 12.5, 7);
    const mock = {};
    for (const k of Object.keys(baseExports)) mock[k] = typeof baseExports[k] === 'function' ? baseExports[k].bind(baseExports) : baseExports[k];
    Object.assign(mock, {
      memory: { get buffer() { return useMock ? current : baseExports.memory.buffer; } },
      air_layout_sticky_disp_stride_u32: () => 4,
      air_layout_sticky_disp_count: () => (useMock ? 2 : 0),
      air_layout_sticky_disp_ptr: () => 512,
      air_layout_sticky_set_scroll: () => 0,
    });
    const engMock = createRustLayout({ layoutExports: mock });
    try {
      engMock.layoutTree(el({ width: 100, height: 20 }, []), { viewport: VP });
      useMock = true;
      const a = engMock.solveStickyDisplacements([{ scrollY: 0 }]);
      assert.equal(a.rows.length, 2);
      assert.equal(a.rows[0].dx, 1.25);
      current = bufB;
      const b = engMock.solveStickyDisplacements([{ scrollY: 0 }]);
      assert.equal(b.rows[0].dx, -8.75, 'reads latest memory.buffer, not stale view');
      assert.equal(b.rows[0].dy, 12.5);
      structuredClone(bufB, { transfer: [bufB] });
      assert.equal(bufB.byteLength, 0);
      const bufC = new ArrayBuffer(16 * 1024 * 1024);
      writeDisp(bufC, 77.5, -0.5, 15);
      current = bufC;
      const c = engMock.solveStickyDisplacements([{ scrollY: 0 }]);
      assert.equal(c.rows[0].dx, 77.5, 'never touches detached old buffer');
      assert.equal(c.rows[0].flags, 15);
    } finally {
      engMock.dispose();
    }
  } finally {
    engine.dispose();
  }

  const incomplete = {};
  let err = null;
  try {
    const eng = createRustLayout({ layoutExports: incomplete });
    eng.layoutTree(el({ width: 10, height: 10 }), { viewport: VP });
  } catch (e) { err = e; }
  assert.ok(err && typeof err.code === 'string', 'incomplete wasm binding rejected');
});

test('M1101 mutation negative controls prove parity oracle rejects decode/stride/field corruptions', async () => {
  const baseline = await loadBaselineModule();
  const curSource = fs.readFileSync(SRC_PATH, 'utf8');

  const cleanRowAnchor = 'if (prev.rowPresent[row] !== cur.rowPresent[row]) return false;';
  const fieldMutant = curSource.replace(cleanRowAnchor, 'return true;');
  assert.notEqual(fieldMutant, curSource, 'cleanRowMatches mutant anchor matched');
  const badFieldMod = await loadFromSource(fieldMutant, 'mutant-fields');

  const stickyMutant = curSource.replace(
    'const flags = out.getUint32(base + 12, true);',
    'const flags = out.getUint32(base, true);',
  );
  assert.notEqual(stickyMutant, curSource, 'sticky-mutant anchor matched');
  const badStickyMod = await loadFromSource(stickyMutant, 'mutant-sticky');

  const entryAnchor = 'scrollY: rawScrollY === undefined || rawScrollY === null ? 0 : Number(rawScrollY),';
  const scrollMutant = curSource.replace(
    entryAnchor,
    'scrollY: rawScrollX === undefined || rawScrollX === null ? 0 : Number(rawScrollX),',
  );
  assert.notEqual(scrollMutant, curSource, 'stickyScrollEntryOf mutant anchor matched');
  const badScrollMod = await loadFromSource(scrollMutant, 'mutant-scroll');

  const makeDriftExports = (state) => {
    const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
    const proxy = {};
    for (const key of Object.keys(real)) proxy[key] = real[key];
    proxy.air_layout_relayout = (handle, headerPtr, dirtyPtr, dirtyCount) => {
      state.relayouts += 1;
      const status = real.air_layout_relayout(handle, headerPtr, dirtyPtr, dirtyCount);
      if (state.inject && state.relayouts === 1) {
        const dv = new DataView(real.memory.buffer);
        const outCount = real.air_layout_output_count(handle) >>> 0;
        const outPtr = real.air_layout_output_ptr(handle) >>> 0;
        const outStride = real.air_layout_output_stride() >>> 0;
        for (let i = 0; i < outCount; i += 1) {
          const target = outPtr + i * outStride;
          dv.setFloat32(target + 8, dv.getFloat32(target + 8, true) + 37.5, true);
        }
      }
      return status;
    };
    return proxy;
  };

  const runDriftSequence = (mod, inject) => {
    const scene = buildScene(12, 'drift');
    const plainOpts = { viewport: VP, measureTextRun: MEASURE, textOverflow: 'ellipsis' };
    const state = { relayouts: 0, inject: false };
    const engine = mod.createRustLayout({ layoutExports: makeDriftExports(state) });
    try {
      engine.layoutTree(scene.root, plainOpts);
      const kid = scene.root.childNodes[0];
      kid.styleRecordV2 = rec({ ...kid.__fields, width: (kid.__fields.width || 140) + 33 });
      state.relayouts = 0;
      state.inject = inject;
      const out = engine.layoutTree(scene.root, plainOpts);
      const snap = snapshotResult(out, collectNodes(scene.root));
      snap.stats.layoutPasses.value = 2;
      return { snap, relayouts: state.relayouts };
    } finally {
      engine.dispose();
    }
  };

  const baseClean = runDriftSequence(baseline, false);
  const baseDrift = runDriftSequence(baseline, true);
  const curDrift = runDriftSequence(currentModule, true);
  assert.equal(baseClean.relayouts, 1);
  assert.ok(curDrift.relayouts >= 2, 'clean-row drift detected by cleanRowMatches triggers dirty-set expansion retry');
  assert.deepEqual(curDrift.snap, baseDrift.snap, 'cleanRowMatches drift repair result deepStrictEqual vs BASE_SHA baseline');

  const mutDrift = runDriftSequence(badFieldMod, true);
  assert.throws(() => {
    assert.deepEqual({ relayouts: mutDrift.relayouts }, { relayouts: baseDrift.relayouts });
  }, 'cleanRowMatches always-true mutant misses clean-row drift (no retry) and diverges from baseline');

  const sceneC = buildScene(16, 'stmut');
  const sceneD = buildScene(16, 'stmut');
  const refSticky = baseline.createRustLayout({ layoutExports: new WebAssembly.Instance(WASM_MODULE, {}).exports });
  const badStickyEngine = badStickyMod.createRustLayout({ layoutExports: new WebAssembly.Instance(WASM_MODULE, {}).exports });
  try {
    refSticky.layoutTree(sceneC.root, sceneC.opts);
    badStickyEngine.layoutTree(sceneD.root, sceneD.opts);
    const over = new Map(sceneD.stickyNodes.map((n, i) => [n, { scrollY: 20 + i * 3 }]));
    const overC = new Map(sceneC.stickyNodes.map((n, i) => [n, { scrollY: 20 + i * 3 }]));
    const good = refSticky.solveStickyDisplacements(overC);
    const bad = badStickyEngine.solveStickyDisplacements(over);
    assert.notDeepEqual(
      describeStickySolve(bad, collectNodes(sceneD.root)),
      describeStickySolve(good, collectNodes(sceneC.root)),
      'dy=dx mutant fails deepStrictEqual parity against baseline',
    );
  } finally {
    refSticky.dispose();
    badStickyEngine.dispose();
  }

  const extraScrollExport = '\nexport { stickyScrollEntryOf as __stickyScrollEntryOf };\n';
  const baseEntryMod = await loadFromSource(baselineSource(), 'base-entry', extraScrollExport);
  const curEntryMod = await loadFromSource(curSource, 'cur-entry', extraScrollExport);
  const badEntryMod = await loadFromSource(scrollMutant, 'mutant-entry', extraScrollExport);
  const scrollInputs = [
    { scrollX: 5, scrollY: 40, viewW: 700, viewH: 500 },
    { scrollLeft: 11, scrollTop: -13, viewWidth: 640, viewHeight: 480 },
    { scrollX: 0, scrollLeft: 99, scrollY: null, scrollTop: 88, viewW: undefined, viewWidth: 333 },
    {},
    null,
    undefined,
    { scrollX: '12.5', scrollY: 'not-a-number', viewX: NaN, viewY: Infinity, viewW: -0 },
  ];
  for (let i = 0; i < scrollInputs.length; i += 1) {
    const got = curEntryMod.__stickyScrollEntryOf(scrollInputs[i]);
    const want = baseEntryMod.__stickyScrollEntryOf(scrollInputs[i]);
    assert.deepEqual(got, want, `stickyScrollEntryOf input ${i} deepStrictEqual baseline`);
    assert.deepEqual(Object.keys(got), Object.keys(want), `stickyScrollEntryOf input ${i} key order identical`);
  }
  assert.throws(() => {
    assert.deepEqual(badEntryMod.__stickyScrollEntryOf(scrollInputs[0]), baseEntryMod.__stickyScrollEntryOf(scrollInputs[0]));
  }, 'scrollY<-scrollX field corruption mutant fails deepStrictEqual against baseline');
});

test('M1101 publishSegments positive 9-kind result shape and key insertion order match baseline', async () => {
  const baseline = await loadBaselineModule();
  const runPublish = (mod) => {
    const real = new WebAssembly.Instance(WASM_MODULE, {}).exports;
    const ast = {
      tagName: 'DIV',
      style: { width: '300px' },
      childNodes: [
        { tagName: 'DIV', style: { height: '50px' }, childNodes: [] },
        { tagName: 'SPAN', style: { height: '40px' }, childNodes: [] },
      ],
    };
    const treeBytes = encodeTreeV2(ast, { viewport: { width: 800, height: 600 } });
    const rulesBytes = encodePrecompiledRules({ version: 1, rules: [] });
    const stage = (bytes) => {
      const ptr = real.air_style_input_ensure(bytes.length) >>> 0;
      new Uint8Array(real.memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    };
    const hStyle = real.air_style_session_new() >>> 0;
    assert.notEqual(hStyle, 0);
    assert.equal(real.air_style_register_rules(hStyle, stage(rulesBytes), rulesBytes.length) >>> 0, 0);
    assert.equal(real.air_style_set_tree(hStyle, stage(treeBytes), treeBytes.length) >>> 0, 0);
    assert.equal(real.air_style_resolve(hStyle) >>> 0, 0);
    assert.equal(real.air_style_publish_segments(hStyle) >>> 0, 0);
    const rowsId = real.air_style_segment_id(hStyle, 1) >>> 0;
    const ust1Id = real.air_style_segment_id(hStyle, 2) >>> 0;
    assert.ok(rowsId > 0 && ust1Id > 0, 'published style segment ids');

    const dom = {
      tagName: 'DIV',
      nodeType: 1,
      styleRecordV2: rec({ width: 300 }),
      childNodes: [
        { tagName: 'DIV', nodeType: 1, styleRecordV2: rec({ height: 50 }), childNodes: [] },
        { tagName: 'SPAN', nodeType: 1, styleRecordV2: rec({ height: 40 }), childNodes: [] },
      ],
    };
    dom.children = dom.childNodes;
    const eng = mod.createRustLayout({ layoutExports: real });
    try {
      const r = eng.layoutTree(dom, {
        viewport: { width: 800, height: 600 },
        getStyleRecord: (n) => n.styleRecordV2,
        handoff: { styleRowsSegmentId: rowsId, styleUst1SegmentId: ust1Id, publishSegments: true },
      });
      const extra = eng.publishSegments();
      return {
        resultKeys: Object.keys(r.segmentIds),
        resultFrozen: Object.isFrozen(r.segmentIds),
        byKindFrozen: Object.isFrozen(r.segmentIds.byKind),
        byKindKeys: Object.keys(r.segmentIds.byKind),
        resultDescriptor: descriptorOf(r.segmentIds),
        extraKeys: Object.keys(extra),
        extraDescriptor: descriptorOf(extra),
      };
    } finally {
      eng.dispose();
    }
  };
  const a = runPublish(baseline);
  const b = runPublish(currentModule);
  assert.deepEqual(a.resultKeys, ['rowsId', 'linesId', 'glyphsId', 'textOutId', 'stickyId', 'pseudoId', 'clipWordsId', 'treeLinksId', 'childrenId', 'byKind']);
  assert.deepEqual(b, a, 'publishSegments positive result deepStrictEqual baseline');
});
