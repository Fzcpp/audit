import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as liveNs from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  createCanvasBackend as createLiveBackend,
  parseShadowColorAlpha as liveParseShadowColorAlpha,
} from '../../src/air-canvas-host/canvas-backend.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const adapter = createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory });
const priorProvider = getValueCoreAdapterProvider();

let baselineNs;
let tmpDir = null;

before(async () => {
  setValueCoreAdapterProvider(adapter);
  const { execFileSync } = await import('node:child_process');
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..', '..');
  const rawSource = execFileSync(
    'git',
    ['show', `${BASELINE_SHA}:src/air-canvas-host/canvas-backend.mjs`],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const srcDir = join(repoRoot, 'src/air-canvas-host');
  const source = rawSource.replace(/(from\s+['"])(\.\.?\/[^'"]+)(['"])/g, (match, pre, spec, post) => {
    return `${pre}${pathToFileURL(resolve(srcDir, spec)).href}${post}`;
  });
  tmpDir = mkdtempSync(join(tmpdir(), 'canvas-backend-opt-baseline-'));
  const tmpModulePath = join(tmpDir, 'canvas-backend-baseline.mjs');
  writeFileSync(tmpModulePath, source, 'utf8');
  baselineNs = await import(pathToFileURL(tmpModulePath).href);
});

after(() => {
  setValueCoreAdapterProvider(priorProvider);
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

function describeError(err) {
  if (!err || typeof err !== 'object') return { thrown: String(err) };
  return {
    name: err.name,
    message: err.message,
    code: err.code,
    details: err.details === undefined ? undefined : JSON.parse(JSON.stringify(err.details)),
  };
}

function serializeValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number') return Number.isNaN(value) ? 'NaN' : (Object.is(value, -0) ? '-0' : value);
  if (t === 'bigint' || t === 'symbol' || t === 'boolean' || t === 'string') return String(value);
  if (t === 'function') return `[fn:${value.name || 'anonymous'}]`;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const arr = value.map((v) => serializeValue(v, seen));
    seen.delete(value);
    return arr;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'contexts2d' || key === 'ownerDocument') continue;
    const v = value[key];
    if (typeof v === 'function') continue;
    out[key] = serializeValue(v, seen);
  }
  seen.delete(value);
  return out;
}

function createRecorder() {
  const external = [];
  let objectSeq = 0;
  const ids = new WeakMap();
  function oid(obj) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return obj;
    if (!ids.has(obj)) ids.set(obj, ++objectSeq);
    return ids.get(obj);
  }
  function log(kind, name, args, extra) {
    const entry = { kind, name, args: serializeValue(args), oid: oid(extra && extra.target) };
    if (extra && extra.detail !== undefined) entry.detail = serializeValue(extra.detail);
    external.push(entry);
  }

  function makeContext2D(label, hostCanvas, options = {}) {
    const ctx = {
      __label: label,
      fillStyle: '#000000',
      strokeStyle: '#000000',
      shadowColor: 'rgba(0, 0, 0, 0)',
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      globalAlpha: 1,
      lineWidth: 1,
      lineDashOffset: 0,
      globalCompositeOperation: 'source-over',
      imageSmoothingEnabled: true,
      filter: 'none',
      font: '10px sans-serif',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      lineCap: 'butt',
      lineJoin: 'miter',
      miterLimit: 10,
      direction: 'inherit',
      saveStack: [],
    };
    const methods = [
      'fillRect', 'clearRect', 'strokeRect', 'fillText', 'strokeText', 'beginPath',
      'moveTo', 'lineTo', 'arc', 'closePath', 'fill', 'stroke', 'clip', 'rect',
      'setLineDash', 'clearPath', 'roundRect', 'bezierCurveTo', 'quadraticCurveTo',
    ];
    for (const m of methods) {
      if (m === 'clearPath') continue;
      ctx[m] = (...args) => {
        log('ctx2d', `${label}.${m}`, args, { target: ctx });
        return undefined;
      };
    }
    ctx.getLineDash = () => {
      log('ctx2d', `${label}.getLineDash`, [], { target: ctx });
      return [2, 4];
    };
    ctx.getTransform = () => {
      log('ctx2d', `${label}.getTransform`, [], { target: ctx });
      return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    };
    ctx.measureText = (text) => {
      log('ctx2d', `${label}.measureText`, [text], { target: ctx });
      return { width: String(text).length * 6 };
    };
    ctx.drawImage = (...args) => {
      log('ctx2d', `${label}.drawImage`, args.map((a) => (
        a && typeof a === 'object' ? { tag: a.tagName || a.__label || 'obj', w: a.width, h: a.height } : a
      )), { target: ctx });
    };
    ctx.putImageData = (...args) => {
      log('ctx2d', `${label}.putImageData`, args.map((a) => (a && a.data ? { w: a.width, h: a.height } : a)), { target: ctx });
    };
    ctx.getImageData = (x, y, w, h) => {
      log('ctx2d', `${label}.getImageData`, [x, y, w, h], { target: ctx });
      return { width: w, height: h, data: new Uint8ClampedArray(Math.max(0, w * h * 4)) };
    };
    ctx.save = () => {
      log('ctx2d', `${label}.save`, [], { target: ctx });
      const snap = {};
      for (const k of Object.keys(ctx)) {
        if (typeof ctx[k] !== 'function' && k !== 'saveStack' && k !== '__label') snap[k] = ctx[k];
      }
      ctx.saveStack.push(snap);
    };
    ctx.restore = () => {
      log('ctx2d', `${label}.restore`, [], { target: ctx });
      const snap = ctx.saveStack.pop();
      if (snap) Object.assign(ctx, snap);
    };
    ctx.translate = (x, y) => {
      log('ctx2d', `${label}.translate`, [x, y], { target: ctx });
    };
    ctx.scale = (x, y) => {
      log('ctx2d', `${label}.scale`, [x, y], { target: ctx });
    };
    ctx.rotate = (a) => {
      log('ctx2d', `${label}.rotate`, [a], { target: ctx });
    };
    ctx.transform = (...args) => {
      log('ctx2d', `${label}.transform`, args, { target: ctx });
    };
    ctx.setTransform = (...args) => {
      log('ctx2d', `${label}.setTransform`, args, { target: ctx });
    };
    ctx.resetTransform = () => {
      log('ctx2d', `${label}.resetTransform`, [], { target: ctx });
    };
    ctx.createPattern = (src) => {
      log('ctx2d', `${label}.createPattern`, [src && (src.tagName || src.__label)], { target: ctx });
      return { pattern: true };
    };
    return ctx;
  }

  function makeCanvas(label, width, height, canvasOpts = {}) {
    let w = width;
    let h = height;
    const contexts = {};
    const attrs = new Map();
    if (canvasOpts.attrWidth !== undefined) attrs.set('width', canvasOpts.attrWidth);
    if (canvasOpts.attrHeight !== undefined) attrs.set('height', canvasOpts.attrHeight);
    const canvas = {
      __label: label,
      tagName: 'CANVAS',
      getContext(kind, attrsArg) {
        log('canvas', `${label}.getContext`, [kind, attrsArg], { target: canvas });
        if (kind === '2d') {
          if (!contexts['2d']) contexts['2d'] = makeContext2D(`${label}:2d`, canvas, canvasOpts);
          return contexts['2d'];
        }
        return null;
      },
      toDataURL(...args) {
        log('canvas', `${label}.toDataURL`, args, { target: canvas });
        return `data:image/png;base64,${label}`;
      },
      getAttribute(name) {
        log('canvas', `${label}.getAttribute`, [name], { target: canvas });
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, value) {
        log('canvas', `${label}.setAttribute`, [name, value], { target: canvas });
        attrs.set(name, String(value));
      },
      _attrs: attrs,
    };
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      enumerable: true,
      get() { return w; },
      set(v) {
        log('canvas-write', `${label}.width`, [v], { target: canvas });
        w = v;
      },
    });
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      enumerable: true,
      get() { return h; },
      set(v) {
        log('canvas-write', `${label}.height`, [v], { target: canvas });
        h = v;
      },
    });
    return canvas;
  }

  function makeVElement(id, widthAttr, heightAttr) {
    const attrs = new Map();
    if (widthAttr !== undefined) attrs.set('width', widthAttr);
    if (heightAttr !== undefined) attrs.set('height', heightAttr);
    return {
      id,
      tagName: 'canvas',
      _attrs: attrs,
      ownerDocument: null,
      width: widthAttr === undefined ? 300 : Number.parseInt(widthAttr, 10) || 0,
      height: heightAttr === undefined ? 150 : Number.parseInt(heightAttr, 10) || 0,
      getAttribute(name) {
        log('vnode', `${id}.getAttribute`, [name]);
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, v) {
        log('vnode', `${id}.setAttribute`, [name, v]);
        attrs.set(name, String(v));
      },
      getContext(kind) {
        log('vnode', `${id}.getContext`, [kind]);
        return null;
      },
    };
  }

  function makeGL(label) {
    const glCanvas = makeCanvas(`${label}:glcanvas`, 640, 480);
    let lost = false;
    const gl = {
      __label: label,
      canvas: glCanvas,
      isContextLost() {
        log('gl', `${label}.isContextLost`, []);
        return lost;
      },
      clearColor(...args) {
        log('gl', `${label}.clearColor`, args);
      },
      clear(...args) {
        log('gl', `${label}.clear`, args);
      },
      viewport(...args) {
        log('gl', `${label}.viewport`, args);
      },
      _setLost(v) { lost = v; },
    };
    return gl;
  }

  return { external, log, makeCanvas, makeContext2D, makeVElement, makeGL };
}

function runScenario(ns, scenarioFn) {
  const rec = createRecorder();
  const outcome = scenarioFn(ns, rec);
  return { external: rec.external, outcome };
}

function deepCompareScenarios(name, scenarioFn) {
  const base = runScenario(baselineNs, scenarioFn);
  const live = runScenario(liveNs, scenarioFn);
  assert.deepStrictEqual(live.external, base.external, `${name}: external call/DOM/GL trace diverged from ${BASELINE_SHA}`);
  assert.deepStrictEqual(live.outcome, base.outcome, `${name}: returned state objects diverged from ${BASELINE_SHA}`);
}

function standardScenario(config) {
  return (ns, rec) => {
    const hosts = [];
    let hostIdx = 0;
    const sharedGl = rec.makeGL('sharedGL');
    const options = {
      createHostCanvas(w, h) {
        const c = rec.makeCanvas(`host${hostIdx}`, w, h);
        hostIdx += 1;
        hosts.push(c);
        return c;
      },
      contextAttributes: { alpha: false, desynchronized: true },
      maxCanvasSize: 4096,
      ...config,
      getWebGL2() {
        return sharedGl;
      },
    };
    const backend = ns.createCanvasBackend(options);
    const el1 = rec.makeVElement('el1', '320', '200');
    const el2 = rec.makeVElement('el2', '0', '12px');
    const adopted = rec.makeCanvas('adopted', 64, 64, { attrWidth: '64', attrHeight: '64' });
    adopted.ownerDocument = null;
    const results = {};

    const ctx1 = backend.getContext(el1, '2d');
    results.sameContext = backend.getContext(el1, '2D') === ctx1;
    results.aliasContext = backend.getContext({ canvasEl: el1 }, '2d') === ctx1;
    results.rawAliasContext = backend.getContext({ __raw: el1 }, '2d') === ctx1;

    ctx1.fillStyle = 'rgba(10, 20, 30, 0.5)';
    ctx1.strokeStyle = '#ff0000';
    ctx1.shadowColor = 'rgba(0, 0, 0, 0.25)';
    for (let frame = 0; frame < 6; frame += 1) {
      results[`dirtyPre${frame}`] = backend.getDirtyVersion(el1);
      results[`peek${frame}`] = backend.peekDirtyRect(el1);
      if (frame === 2) {
        el1.setAttribute('width', '333');
        el1.setAttribute('height', '211');
      }
      ctx1.translate(1, 2);
      ctx1.scale(1.25, 0.75);
      ctx1.rotate(0.25);
      ctx1.save();
      ctx1.fillRect(frame * 3, 4, 20, 10);
      ctx1.strokeRect(5, 6, 30, 12);
      ctx1.drawImage(hosts[0], -10, 5, 120, 80, 10, 20, 100, 60);
      ctx1.drawImage(hosts[0], 0, 0, 50, 50);
      ctx1.drawImage(hosts[0], 10, 10, 40, 40);
      ctx1.restore();
      ctx1.setTransform(1, 0, 0, 1, 0, 0);
      results[`consume${frame}`] = backend.consumeDirtyRects(el1, frame % 2 === 0 ? undefined : { reset: false });
      results[`dirtyPost${frame}`] = backend.getDirtyVersion(el1);
      results[`syncEl${frame}`] = backend.syncElement(el1);
      results[`hostCanvasIsSame${frame}`] = backend.getHostCanvas(el1) === backend.getHostCanvas({ canvas: el1 });
      results[`dirtyHostAlias${frame}`] = backend.getDirtyVersion(backend.getHostCanvas(el1));
      results[`stats${frame}`] = backend.getStats();
      backend.markDirty({ canvasEl: el1 });
      results[`afterMark${frame}`] = backend.getDirtyVersion({ __raw: backend.getHostCanvas(el1) });
      results[`resetDirty${frame}`] = backend.resetDirtyRects(el1);
      results[`peekAfterReset${frame}`] = backend.peekDirtyRect(el1);
    }

    const tctx2 = backend.getContext(el2, '2d');
    tctx2.font = '16px sans-serif';
    tctx2.fillText('hello world', 20, 30);
    results.textPeek = backend.peekDirtyRect(el2);
    results.dataUrl1 = backend.toDataURL(el1);
    results.dataUrl2 = backend.toDataURL(el1, 'image/jpeg', 0.8);
    results.rawCtx = ns.getUnwrappedContext2D(ctx1) === backend.getRawContext2D(el1);
    results.ctxKind1 = backend.getCanvasContextKind(el1);
    results.elementsCount = backend.getCanvasElements().length;
    results.primaryMatches = backend.getPrimaryElement() === el1;

    results.gl1 = backend.getContext({ tagName: 'CANVAS', id: 'glTarget' }, 'webgl2') === sharedGl;
    const glEl = { tagName: 'CANVAS', id: 'glEl' };
    results.gl2 = backend.getContext(glEl, 'webgl2') === sharedGl;
    results.glIsWebGL = backend.isWebGL2Element(glEl);
    results.glKind = backend.getCanvasContextKind(glEl);
    results.glDirty = backend.getDirtyVersion(glEl);
    results.glToDataUrl = backend.toDataURL(glEl, 'image/png');
    results.glStats = backend.getStats();

    try {
      const bad = ns.createCanvasBackend({
        createHostCanvas: () => rec.makeCanvas('capped', 10, 10),
        maxCanvasSize: 100,
      });
      const bigEl = rec.makeVElement('big', '500', '500');
      bad.getContext(bigEl, '2d');
      results.capError = 'no-error';
    } catch (err) {
      results.capError = describeError(err);
    }

    const disposed = ns.createCanvasBackend({ createHostCanvas: () => rec.makeCanvas('d', 10, 10) });
    disposed.dispose();
    results.disposedPeek = disposed.peekDirtyRect(el1);
    results.disposedConsume = disposed.consumeDirtyRects(el1);
    results.disposedReset = disposed.resetDirtyRects(el1);
    results.disposedStats = disposed.getStats();

    results.release = backend.release(el2);
    results.afterReleaseDirty = backend.getDirtyVersion(el2);
    results.statsEnd = backend.getStats();
    backend.dispose();
    return results;
  };
}

test('baseline oracle is pinned to fixed 40-char sha and export surface matches baseline', () => {
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  assert.ok(baselineNs && typeof baselineNs.createCanvasBackend === 'function');
  assert.deepStrictEqual(Object.keys(liveNs).sort(), Object.keys(baselineNs).sort());
});

test('size sync / DPR / dirty polling / host alias trace matches fixed-sha baseline (default options)', () => {
  deepCompareScenarios('default host sync', standardScenario({}));
});

test('adoptHostCanvasElement + wrapContexts:false trace matches fixed-sha baseline', () => {
  deepCompareScenarios('adoptHostCanvasElement plain', standardScenario({
    adoptHostCanvasElement: true,
    wrapContexts: false,
  }));
});

test('enhanceContext save/restore/transform/drawImage/label paths match fixed-sha baseline', () => {
  deepCompareScenarios('enhanceContext true', standardScenario({
    enhanceContext: true,
    contextAttributes: { alpha: true, willReadFrequently: true },
  }));
});

test('adopted host canvas element resize path matches fixed-sha baseline', () => {
  deepCompareScenarios('adopted host element', (ns, rec) => {
    const host = rec.makeCanvas('directHost', 100, 100, { attrWidth: '100', attrHeight: '100' });
    const backend = ns.createCanvasBackend({
      adoptHostCanvasElement: true,
      createHostCanvas: (w, h) => rec.makeCanvas('factoryShouldNotMint', w, h),
    });
    const ctx = backend.getContext(host, '2d');
    const out = [];
    for (const w of ['100', '120', '0', '80px']) {
      host.setAttribute('width', w);
      host.width = Number.parseInt(w, 10) || 0;
      ctx.fillRect(2, 2, 10, 10);
      out.push({
        v: backend.getDirtyVersion(host),
        peek: backend.peekDirtyRect(host),
        hostW: host.width,
        hostH: host.height,
      });
    }
    out.push(backend.getStats());
    return out;
  });
});

test('9-arg drawImage clipping, flips, hostile inputs and transforms match fixed-sha baseline', () => {
  deepCompareScenarios('drawImage matrix sweep', (ns, rec) => {
    const results = [];
    for (const enhanceContext of [false, true]) {
      for (const wrapContexts of [true]) {
        const host = rec.makeCanvas(`m-${enhanceContext}`, 300, 200);
        const sprite = rec.makeCanvas('sprite', 100, 80);
        Object.defineProperty(sprite, 'naturalWidth', { value: 100, configurable: true });
        Object.defineProperty(sprite, 'naturalHeight', { value: 80, configurable: true });
        const backend = ns.createCanvasBackend({
          createHostCanvas: () => host,
          enhanceContext,
          wrapContexts,
        });
        const el = { tagName: 'CANVAS', width: 300, height: 200, getAttribute() { return null; } };
        const ctx = backend.getContext(el, '2d');
        const rects = [
          [0, 0, 50, 40, 10, 20, 50, 40],
          [-20, -10, 60, 50, 5, 5, 30, 25],
          [80, 60, 50, 40, 0, 0, 25, 20],
          [10, 10, -40, -30, 50, 60, -20, -15],
          [10, 10, 40, 30, 50, 60, -20, -15],
          [-200, -200, 50, 50, 0, 0, 20, 20],
          [0, 0, 0, 50, 0, 0, 10, 10],
          [0, 0, 20, 20, 0, 0, 0, 10],
          [0, 0, 20, 20, NaN, 0, 10, 10],
          [0, 0, 20, 20, -0, 0, 10.5, -0],
        ];
        for (const r of rects) {
          ctx.drawImage(sprite, ...r);
          results.push({ enhanceContext, r: r.map(String), peek: backend.peekDirtyRect(el), v: backend.getDirtyVersion(el) });
        }
        ctx.setLineDash([3, 5]);
        const makers = enhanceContext ? [
          () => ctx.getTransform(),
          () => ctx.getTransform().translate(3, 4).scale(2, -1),
          () => ctx.getTransform().rotate(45).inverse(),
          () => ctx.getTransform().multiply({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }),
        ] : [
          () => ctx.getTransform(),
        ];
        for (const m of makers) {
          const dom = m();
          results.push({
            enhanceContext,
            a: dom.a, b: dom.b, c: dom.c, d: dom.d, e: dom.e, f: dom.f,
            is2D: dom.is2D, isIdentity: dom.isIdentity,
            str: String(dom),
            json: typeof dom.toJSON === 'function' ? dom.toJSON() : null,
            keys: Object.keys(dom),
          });
        }
        results.push({ dash: ctx.getLineDash(), enhanceContext });
      }
    }
    return results;
  });
});

test('presenter per-frame poll sequence (getContext/getDirtyVersion/syncElement/peek/consume/host alias) matches fixed-sha baseline', () => {
  deepCompareScenarios('presenter per-frame poll', (ns, rec) => {
    const factoryHosts = [];
    const backend = ns.createCanvasBackend({
      createHostCanvas(w, h) {
        const c = rec.makeCanvas(`backing-${factoryHosts.length}`, w, h);
        factoryHosts.push(c);
        return c;
      },
    });
    const el = rec.makeVElement('presentedCanvas', '400', '300');
    const frames = [];
    for (let frame = 0; frame < 30; frame += 1) {
      if (frame === 5) el.setAttribute('width', '401');
      if (frame === 10) {
        el.setAttribute('width', '400');
        el.setAttribute('height', '0');
      }
      if (frame === 15) el.setAttribute('height', '300');
      const ctx = backend.getContext(el, '2d');
      if (frame % 2 === 0) ctx.fillRect(10, 10, 30, 20);
      else ctx.clearRect(0, 0, 5, 5);
      const syncOk = backend.syncElement(el);
      const dirty = backend.getDirtyVersion(el);
      const host = backend.getHostCanvas(el);
      const peek = backend.peekDirtyRect(el);
      const consumed = backend.consumeDirtyRects(el);
      const peekAfter = backend.peekDirtyRect(el);
      frames.push({
        frame, syncOk, dirty,
        hostMatches: host === factoryHosts[0],
        hostW: host && host.width,
        hostH: host && host.height,
        peek, consumed, peekAfter,
        stats: backend.getStats(),
      });
    }
    return frames;
  });
});

test('kernel color preflight and shadowColor alpha match fixed-sha baseline (still kernel-backed)', () => {
  deepCompareScenarios('kernel color parse', (ns, rec) => {
    const host = rec.makeCanvas('colorHost', 200, 200);
    const backend = ns.createCanvasBackend({ createHostCanvas: () => host });
    const el = { tagName: 'CANVAS', width: 200, height: 200, getAttribute() { return null; } };
    const ctx = backend.getContext(el, '2d');
    const out = [];
    for (const color of ['#f00', 'rgba(10, 20, 30, 0.25)', 'not-a-color!!!', '', 'currentColor', 'hsl(120, 50%, 50%)']) {
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.shadowColor = color;
      ctx.fillRect(1, 1, 10, 10);
      out.push({ color, alpha: ns.parseShadowColorAlpha(color), peek: backend.peekDirtyRect(el), dirty: backend.getDirtyVersion(el) });
    }
    return out;
  });
  assert.equal(liveParseShadowColorAlpha('#f00'), baselineNs.parseShadowColorAlpha('#f00'));
  assert.equal(typeof createLiveBackend, 'function');
});
