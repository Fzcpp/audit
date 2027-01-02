import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './wasm-default.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import * as currentEngine from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = '75492271800b2739a7bc4cd027103ede5ecfb1ba';
const WASM_BYTES = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

const HARNESS_ANCHOR = '    name: LAYOUT_ENGINE_NAME,';
const HARNESS_INJECT = `    __harness: {
      nodeFields(rootNode, co) {
        const nodes = collectNodes(rootNode);
        const getter = styleGetterOf(co);
        const out = [];
        for (let i = 0; i < nodes.length; i++) {
          const rec = recordFor(nodes[i], getter);
          out.push(styleFieldsOfNode(nodes[i], rec, []).slice());
        }
        return out;
      },
      snapshotFields(rootNode, co) {
        const snap = captureSnapshot(rootNode, co);
        return snap.fields.map((f) => f.slice());
      },
    },
`;

function loadModuleFromSource(source, tag, injectHarness) {
  let rewritten = source
    .replace(/\r\n?/g, '\n')
    .replace(/from\s+['"](\.[^'"]+)['"]/g, (_m, rel) => {
      const abs = path.resolve(REPO_ROOT, 'src/air-layout', rel).split(path.sep).join('/');
      return `from '${pathToFileURL(abs).href}'`;
    });
  if (injectHarness) {
    const idx = rewritten.indexOf(HARNESS_ANCHOR);
    assert.notEqual(idx, -1, 'harness anchor present');
    rewritten = rewritten.slice(0, idx + HARNESS_ANCHOR.length)
      + HARNESS_INJECT
      + rewritten.slice(idx + HARNESS_ANCHOR.length);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-`));
  const file = path.join(dir, 'engine.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { file, dir };
}

async function withInlineAdapter(fn) {
  const prior = getInlineCoreAdapterProvider();
  const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  const adapter = createInlineCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
  setInlineCoreAdapterProvider(adapter);
  try {
    return await fn(adapter);
  } finally {
    setInlineCoreAdapterProvider(prior);
  }
}

let modulesPromise = null;
function getModules() {
  if (modulesPromise) return modulesPromise;
  modulesPromise = (async () => {
    const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/engine.mjs`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
    const currentSource = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8');
    const written = [];
    const cleanup = () => {
      while (written.length > 0) {
        const item = written.pop();
        try { fs.rmSync(item.dir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
      }
    };
    try {
      const bPlain = loadModuleFromSource(baselineSource, 'm1025-base', false);
      written.push(bPlain);
      const bHarness = loadModuleFromSource(baselineSource, 'm1025-base-h', true);
      written.push(bHarness);
      const cHarness = loadModuleFromSource(currentSource, 'm1025-cur-h', true);
      written.push(cHarness);
      const [baseMod, baseHMod, curHMod] = await Promise.all([
        import(pathToFileURL(bPlain.file).href),
        import(pathToFileURL(bHarness.file).href),
        import(pathToFileURL(cHarness.file).href),
      ]);
      return { baseMod, baseHMod, curHMod, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  })();
  return modulesPromise;
}

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

function makeRecord(spec = {}) {
  const fields = {};
  for (const p of ['width', 'height', 'marginTop', 'marginLeft', 'marginRight', 'paddingTop', 'paddingLeft']) {
    if (spec[p] !== undefined) fields[p] = len(spec[p]);
  }
  for (const p of ['display', 'boxSizing', 'flexDirection', 'alignItems', 'justifyContent', 'position']) {
    if (spec[p] !== undefined) fields[p] = spec[p];
  }
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  return encodeStyleRecordV2(fields);
}

function charMeasurer(charWidth = 8, lineHeight = 16) {
  return (input) => ({ width: String((input && input.text) || '').length * charWidth, height: lineHeight });
}

function el(tag, record, kids = [], extra = {}) {
  return Object.assign({
    tag,
    nodeType: 1,
    children: kids,
    childNodes: kids,
    record,
    styleRecordV2: record,
  }, extra);
}

function buildScenario() {
  const trace = { getAttr: [], gets: 0, ownKeys: 0 };
  const attrSpy = (attrs, retMap) => function getAttribute(name) {
    trace.getAttr.push(name);
    if (Object.prototype.hasOwnProperty.call(retMap, name)) return retMap[name];
    return attrs && Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
  };

  const tdRecord = makeRecord({ display: 'block', width: 60, height: 24, paddingLeft: 2 });
  const tdA = el('td', tdRecord, [], {
    colSpan: 2, colspan: '2', rowSpan: 1, span: 3,
    attributes: new Map([['colspan', '2'], ['viewBox', '0 0 2 2']]),
    _attrs: { colspan: '2', rowSpan: '1' },
    getAttribute: attrSpy(null, { colspan: '2', rowspan: '1' }),
    style: { marginTop: '2px', ' MARGIN-LEFT ': '3px', '2col': 'skip-me', color: 'red' },
  });
  const tdB = el('th', tdRecord, [], {
    COLSPAN: 4, ROWSPAN: 2,
    attributes: { colSpan: '4', span: '2' },
    _attrs: new Map([['rowspan', '2']]),
    getAttribute: attrSpy(null, { colSpan: '4' }),
    style: { cssText: 'margin-top: 4px', marginAll: '1px', margins: { marginLeft: '5px' } },
  });
  const tr = el('tr', makeRecord({ display: 'block', width: 200, height: 30 }), [tdA, tdB], {
    style: 'margin: 1px 2px',
  });
  const table = el('table', makeRecord({ display: 'block', width: 260, height: 120, borderSpacing: 2 }), [tr], {
    tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: 2, captionSide: 'top',
    style: new Uint32Array(makeRecord({ width: 260, height: 120 }).buffer, 0, 32),
  });

  const svgAttrs = new Map([['viewBox', '0 0 24 24'], ['width', '24'], ['height', '24'], ['other', 'x']]);
  const svg = el('svg', makeRecord({ width: 24, height: 24 }), [], {
    _tagLower: 'svg',
    viewBox: '0 0 24 24',
    naturalWidth: 24, naturalHeight: 24,
    getAttribute: attrSpy({ viewbox: '0 0 24 24', width: '24', height: 24 }, {}),
    attributes: svgAttrs,
    _attrs: { viewbox: '0 0 12 12', Height: '12' },
  });

  const decl = createStyleDeclaration();
  decl.setProperty('margin-left', '6px');
  decl.setProperty('aspect-ratio', '16 / 9');
  const styledBox = el('div', makeRecord({ display: 'block', width: 80, height: 20 }), [], {
    style: decl,
    aspectRatio: '16 / 9', verticalAlign: 'middle', textOverflow: 'ellipsis', order: 2,
    alignSelf: 'flex-end', alignContent: 'center',
  });

  const proxyStyle = new Proxy({ marginTop: '3px', marginRight: '4px', order: 1 }, {
    get(t, k, r) { trace.gets += 1; return Reflect.get(t, k, r); },
    ownKeys(t) { trace.ownKeys += 1; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  const proxyBox = el('div', makeRecord({ display: 'block', width: 50, height: 18 }), [], {
    style: proxyStyle,
    'text-overflow': 'clip', columnSpan: '2', viewBox: [0, 0, 10, 10],
  });

  const root = el('div', makeRecord({ display: 'block', width: 320, height: 240 }), [table, svg, styledBox, proxyBox], {
    style: { margin: '0px', 'MARGINALL': '1px', '\u00a0marginRight\u00a0': '2px', '\u200btop': '9px' },
  });

  return {
    root,
    nodes: { tdA, tdB, svg, styledBox, proxyBox },
    decl,
    svgAttrs,
    trace,
    styleSources: () => [
      tdA.style, tdB.style, tr.style, table.style, svg.style,
      styledBox.style, proxyBox.style, root.style,
    ],
  };
}

function summarizeResult(res, stats) {
  const boxes = [];
  for (const [node, b] of res.nodes) {
    boxes.push({
      tag: node.tag || node.type || '',
      colSpan: node.colSpan ?? node.colspan ?? null,
      x: b.x, y: b.y, w: b.w, h: b.h,
    });
  }
  return {
    boxes,
    pseudoCount: res.pseudos ? res.pseudos.size : 0,
    stickyCount: res.sticky ? res.sticky.size : 0,
    source: res.source,
    stats,
  };
}

function runScenario(mod) {
  const engine = mod.createLayoutEngine({ layoutWasmBytes: WASM_BYTES });
  const s = buildScenario();
  const co = {
    getStyleRecord: (n) => (n && n.record ? n.record : null),
    viewport: { width: 640, height: 480 },
    measureTextRun: charMeasurer(8, 16),
  };
  const steps = [];
  const h = engine.__harness;
  const snapParts = () => s.styleSources().map((src) => mod.styleFieldsPartsSnapshot(src));

  const record = (label, res, prev) => {
    steps.push({
      label,
      sameAsPrev: prev ? res === prev : null,
      parts: snapParts(),
      nodeFields: h.nodeFields(s.root, co),
      layout: summarizeResult(res, engine.getStats()),
      trace: {
        getAttr: s.trace.getAttr.slice(),
        gets: s.trace.gets,
        ownKeys: s.trace.ownKeys,
      },
    });
  };

  const r1 = engine.layoutTree(s.root, co);
  record('initial-miss', r1, null);

  const r2 = engine.layoutTree(s.root, co);
  record('clean-hit', r2, r1);

  const r3 = engine.layoutTree(s.root, { ...co, dirtyNodes: [s.nodes.tdA] });
  record('forced-capture', r3, r2);

  s.nodes.tdA.style = { ...s.nodes.tdA.style };
  const r4 = engine.layoutTree(s.root, co);
  record('identity-swap-same-values', r4, r3);

  s.nodes.tdA.style.marginTop = '14px';
  s.nodes.tdA.getAttribute = function getAttribute(name) {
    s.trace.getAttr.push(name);
    return name === 'colspan' ? '3' : null;
  };
  s.nodes.tdA.colSpan = 3;
  const r5 = engine.layoutTree(s.root, co);
  record('td-style-colspan-mutation', r5, r4);

  const r6 = engine.layoutTree(s.root, co);
  record('post-mutation-hit', r6, r5);

  s.svgAttrs.set('viewBox', '0 0 48 48');
  s.nodes.svg.viewBox = '0 0 48 48';
  const r7 = engine.layoutTree(s.root, co);
  record('svg-viewbox-mutation', r7, r6);

  s.decl.setProperty('margin-left', 'auto');
  const r8 = engine.layoutTree(s.root, co);
  record('vstyle-margin-auto', r8, r7);

  const r9 = engine.layoutTree(s.root, { ...co, viewport: { width: 500, height: 400 } });
  record('viewport-change', r9, r8);

  engine.invalidateCache();
  const r10 = engine.layoutTree(s.root, { ...co, viewport: { width: 500, height: 400 } });
  record('invalidate-then-layout', r10, r9);

  engine.dispose();
  return steps;
}

test('M1025 exports, pure ESM/LF and protected M1011 function bodies match baseline sha', async () => {
  const { baseMod, cleanup } = await getModules();
  try {
    assert.deepEqual(Object.keys(currentEngine).sort(), Object.keys(baseMod).sort());
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src/air-layout/engine.mjs'), 'utf8');
    assert.equal(src.includes('\r'), false, 'pure LF');
    assert.equal(/from\s+['"]node:/.test(src), false, 'no node: imports');
    const baseSrc = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-layout/engine.mjs`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\r\n?/g, '\n');
    for (const fnName of ['styleFieldsPartsFreshCompare', 'styleFieldsPartsFreshArray', 'recordedHookCall']) {
      const grab = (text) => {
        const start = text.indexOf(`function ${fnName}(`);
        assert.notEqual(start, -1, `${fnName} found`);
        const next = text.indexOf('\nfunction ', start + 1);
        const end = next !== -1 ? next : text.indexOf('\n  function ', start + 1);
        return text.slice(start, end > start ? end : start + 2000);
      };
      assert.equal(grab(src), grab(baseSrc), `${fnName} body unchanged`);
    }
  } finally {
    cleanup();
  }
});

test('M1025 styleFields parts, snapshot fields and layout cache hit/miss sequence match pinned baseline', async () => {
  const { baseHMod, curHMod, cleanup } = await getModules();
  return withInlineAdapter(() => {
    try {
      const baseSteps = runScenario(baseHMod);
      const curSteps = runScenario(curHMod);
      assert.deepEqual(curSteps, baseSteps);
      assert.equal(baseSteps.length, 10);
      assert.equal(baseSteps[1].sameAsPrev, true, 'clean pass hits result cache');
      assert.equal(baseSteps[5].sameAsPrev, true, 'post-mutation clean pass hits again');
      assert.equal(baseSteps[4].sameAsPrev, false, 'colspan/style mutation invalidates cache');
      assert.ok(curSteps[0].parts.some((p) => p.length > 0), 'style parts captured');
      assert.equal(curSteps[0].nodeFields.length, 8, 'per-node snapshot fields captured for all 8 nodes');
    } finally {
      cleanup();
    }
  });
});
