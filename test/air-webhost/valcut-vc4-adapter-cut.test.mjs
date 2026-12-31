// M163 VALCUT VC4: rust-layout evaluateCalc and the computed-style value
// helpers (resolveVars / resolveLength / animation + transition shorthand
// serialization) run exclusively through the bound value-core kernel adapter
// (ADR-030/033). No JS value-oracle fallback exists: an unbound adapter throws
// a typed ValueCoreAdapterError, and typed kernel faults propagate instead of
// degrading into null / defaults.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_PATH));
const coreExports = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {}).exports;
const realAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const realInlineAdapter = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });

// Wrap the real exports table so a single kernel export can be fault-injected.
function wrapExports(overrides) {
  const wrapped = { memory: coreExports.memory };
  for (const key of Object.keys(coreExports)) {
    if (key === 'memory') continue;
    wrapped[key] = typeof coreExports[key] === 'function'
      ? (...args) => coreExports[key](...args)
      : coreExports[key];
  }
  return Object.assign(wrapped, overrides);
}

let priorProvider = null;
let priorInlineProvider = null;

before(() => {
  priorProvider = getValueCoreAdapterProvider();
  priorInlineProvider = getInlineCoreAdapterProvider();
  setValueCoreAdapterProvider(realAdapter);
  setInlineCoreAdapterProvider(realInlineAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorProvider);
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function withProvider(provider, fn) {
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(realAdapter);
  }
}

function assertAdapterUnbound(fn, operation) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${err && err.name}`);
    assert.equal(err.code, VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    assert.equal(err.operation, operation);
    assert.equal(err.reason, 'adapter-unbound');
    return true;
  });
}

// ---------------------------------------------------------------------------
// rust-layout: evaluateCalc expression-branch math decompositions
// ---------------------------------------------------------------------------

const VP = { width: 1000, height: 900, dpr: 1 };

function el(recordSpec, children = []) {
  const record = encodeStyleRecordV2(recordSpec);
  return { nodeType: 1, tagName: 'DIV', childNodes: children, styleRecordV2: record, record: null };
}

function layoutWithDecomp(root, decomp, options = {}) {
  const engine = createLayoutEngine({
    layoutWasmBytes: CORE_BYTES,
    measureTextRun: () => ({ width: 10, height: 10 }),
  });
  return engine.layoutTree(root, {
    viewport: VP,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    getMathLengthDecomps: (node) => (node === decomp.node ? decomp.table : undefined),
    ...options,
  });
}

test('VC4 rust-layout: expression-only math decomposition evaluates through the value-core adapter', () => {
  // 400px containing block; expression-only table (no pct/px shortcut fields)
  // forces the evaluateCalc expression branch: calc(100% - 40px) -> 360.
  const child = el({ width: 700, height: 10, maxWidth: 900, boxSizing: 'border-box' });
  const root = el({ width: 400, height: 20, boxSizing: 'border-box' }, [child]);
  child.parentNode = root;
  const decomp = {
    node: child,
    table: { maxWidth: { type: 'calc', expression: 'calc(100% - 40px)' } },
  };
  const res = layoutWithDecomp(root, decomp);
  assert.equal(res.nodes.get(child).w, 360, 'calc(100% - 40px) folds against the 400px parent');
});

test('VC4 rust-layout: min()/clamp() expression branches fold against the containing block', () => {
  const child = el({ width: 700, height: 10, maxWidth: 900, boxSizing: 'border-box' });
  const root = el({ width: 500, height: 20, boxSizing: 'border-box' }, [child]);
  child.parentNode = root;
  const decomp = {
    node: child,
    table: {
      maxWidth: {
        type: 'min',
        expression: 'min(540px, 100%)',
        branches: [
          { expression: 'calc(0px + 540px)' },
          { expression: 'calc(100%)' },
        ],
      },
    },
  };
  const res = layoutWithDecomp(root, decomp);
  assert.equal(res.nodes.get(child).w, 500, 'min(540px, 100% of 500px) = 500');
});

test('VC4 rust-layout: unbound value-core adapter fails closed on expression math', () => {
  const child = el({ width: 700, height: 10, maxWidth: 900, boxSizing: 'border-box' });
  const root = el({ width: 400, height: 20, boxSizing: 'border-box' }, [child]);
  child.parentNode = root;
  const decomp = {
    node: child,
    table: { maxWidth: { type: 'calc', expression: 'calc(100% - 40px)' } },
  };
  withProvider(null, () => {
    assertAdapterUnbound(() => layoutWithDecomp(root, decomp), 'evaluateCalc');
  });
});

test('VC4 rust-layout: typed kernel fault on evaluateCalc propagates (never swallowed to null)', () => {
  const child = el({ width: 700, height: 10, maxWidth: 900, boxSizing: 'border-box' });
  const root = el({ width: 400, height: 20, boxSizing: 'border-box' }, [child]);
  child.parentNode = root;
  const decomp = {
    node: child,
    table: { maxWidth: { type: 'calc', expression: 'calc(100% - 40px)' } },
  };
  const faultExports = wrapExports({
    air_style_value_evaluate_calc: () => 11,
    air_style_value_error_code: () => 11,
  });
  const faultAdapter = createValueCoreAdapter({ exports: faultExports, memory: coreExports.memory });
  withProvider(faultAdapter, () => {
    assert.throws(
      () => layoutWithDecomp(root, decomp),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && err.status === 11,
      'kernel status 11 propagates as typed OOB out of layoutTree',
    );
  });
});

// ---------------------------------------------------------------------------
// computed-style: custom property var() resolution (adapter.resolveVars)
// ---------------------------------------------------------------------------

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function kernelResolverView(cssTexts) {
  const compiled = compileCssTextsToRules(Array.isArray(cssTexts) ? cssTexts : [cssTexts]);
  const harness = createKernelTestHarness(compiled.rules);
  const fallbackViewport = { width: 800, height: 600 };
  const resolveOptionsOf = (options) => ({
    viewport: options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : fallbackViewport,
    allowNodeErrors: true,
  });
  const rootOf = (node) => {
    let cur = node;
    let top = node;
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      top = cur;
      if (!cur.parentNode) break;
      cur = cur.parentNode;
    }
    return top;
  };
  const view = {
    get styleKernelMode() { return 'kernel'; },
    get kernelFacade() { return harness.kernel; },
    resolveTree: (root, opts) => harness.resolveTree(root, resolveOptionsOf(opts)),
    resolveNode: (node, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node);
    },
    resolvePseudo: (node, pseudo, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, resolveOptionsOf(opts)),
    getPseudoRules: (...args) => harness.getPseudoRules(...args),
    getRawCustom: (node, pseudo, opts) => harness.getRawCustom(node, pseudo, opts),
    invalidate: () => 0,
    invalidateAll: () => harness.invalidateAll(),
    dispose: () => harness.dispose(),
  };
  class KernelCustomCache extends Map {
    get(node) {
      const rawCustom = harness.getRawCustom(node);
      return rawCustom instanceof Map ? { rawCustom } : undefined;
    }
  }
  class KernelPseudoCustomCache extends Map {
    get(node) {
      const byPseudo = new Map();
      for (const pseudo of harness.pseudoElementNames) {
        const rawCustom = harness.getRawCustom(node, pseudo);
        if (rawCustom instanceof Map) byPseudo.set(pseudo, { rawCustom });
      }
      return byPseudo;
    }
  }
  Object.defineProperty(view, '_cache', { value: new KernelCustomCache(), enumerable: false });
  Object.defineProperty(view, '_pseudoCache', { value: new KernelPseudoCustomCache(), enumerable: false });
  return view;
}

function makeService(css, bodyHtml) {
  const doc = buildDocumentFromHtml(
    `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`,
  );
  const resolver = kernelResolverView(css);
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
  });
  return { doc, service };
}

test('VC4 computed-style: custom property var() chains resolve through the adapter', () => {
  const { doc, service } = makeService(
    ':root { --accent: #a6e15c; --chain: var(--accent); --fwd: var(--later, 33px); --later: 44px; }'
    + ' .child { --accent: blue; }',
    '<div id="plain"></div><div id="kid" class="child"></div>',
  );
  try {
    const plain = service.getComputedStyle(doc.getElementById('plain'));
    assert.equal(plain.getPropertyValue('--accent'), '#a6e15c');
    assert.equal(plain.getPropertyValue('--chain'), '#a6e15c', 'var() substituted, not returned raw');
    assert.equal(plain.getPropertyValue('--fwd'), '44px', 'forward reference resolves');
    const kid = service.getComputedStyle(doc.getElementById('kid'));
    assert.equal(kid.getPropertyValue('--accent'), 'blue');
    assert.equal(kid.getPropertyValue('--chain'), '#123456'.length ? 'blue' : '', 'inherited var() resolves against child binding');
  } finally {
    service.dispose();
  }
});

test('VC4 computed-style: var() fallbacks, cycles and CSS-wide keywords keep computed-value rules', () => {
  const { doc, service } = makeService(
    ':root { --accent: #a6e15c; --cyclic: var(--cyclic); --gone: var(--nope); --init: initial; }'
    + ' .take { --accent: inherit; } .wipe { --accent: initial; } .drop { --accent: var(--nope); }'
    + ' .fb { --x: var(--missing, 7px); }',
    '<div id="plain"></div><div id="take" class="take"></div><div id="wipe" class="wipe"></div>'
    + '<div id="drop" class="drop"></div><div id="fb" class="fb"></div>',
  );
  try {
    const plain = service.getComputedStyle(doc.getElementById('plain'));
    assert.equal(plain.getPropertyValue('--cyclic'), '', 'cyclic var() is guaranteed-invalid');
    assert.equal(plain.getPropertyValue('--gone'), '', 'unresolvable var() without fallback is invalid');
    assert.equal(plain.getPropertyValue('--init'), '', 'initial custom property is invalid');
    assert.equal(service.getComputedStyle(doc.getElementById('take')).getPropertyValue('--accent'), '#a6e15c');
    assert.equal(service.getComputedStyle(doc.getElementById('wipe')).getPropertyValue('--accent'), '');
    assert.equal(service.getComputedStyle(doc.getElementById('drop')).getPropertyValue('--accent'), '');
    assert.equal(service.getComputedStyle(doc.getElementById('fb')).getPropertyValue('--x'), '7px', 'fallback resolves');
  } finally {
    service.dispose();
  }
});

test('VC4 computed-style: unbound adapter fails closed on custom property var() resolution', () => {
  const { doc, service } = makeService(
    ':root { --accent: #a6e15c; --chain: var(--accent); }',
    '<div id="plain"></div>',
  );
  try {
    withProvider(null, () => {
      assertAdapterUnbound(
        () => service.getComputedStyle(doc.getElementById('plain')),
        'resolveVars',
      );
    });
  } finally {
    service.dispose();
  }
});

test('VC4 computed-style: typed kernel fault on resolveVars propagates out of getComputedStyle', () => {
  const { doc, service } = makeService(
    ':root { --accent: #a6e15c; --chain: var(--accent); }',
    '<div id="plain"></div>',
  );
  try {
    const faultExports = wrapExports({
      air_style_value_resolve_vars: () => 11,
      air_style_value_error_code: () => 11,
    });
    const faultAdapter = createValueCoreAdapter({ exports: faultExports, memory: coreExports.memory });
    withProvider(faultAdapter, () => {
      assert.throws(
        () => service.getComputedStyle(doc.getElementById('plain')),
        (err) => err instanceof ValueCoreAdapterError
          && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
          && err.status === 11,
      );
    });
  } finally {
    service.dispose();
  }
});

// ---------------------------------------------------------------------------
// computed-style: clip-path length resolution (adapter.resolveLength)
// ---------------------------------------------------------------------------

test('VC4 computed-style: clip-path em/rem/vw/vh/ch lengths resolve through the adapter', () => {
  const { doc, service } = makeService(
    '.em { font-size: 20px; clip-path: inset(1em 2em 3em 4em); }'
    + '.vw { clip-path: inset(10vw 5vh); }'
    + '.rem { clip-path: circle(2rem at center); }'
    + '.ch { font-size: 20px; clip-path: inset(2ch); }',
    '<div id="em" class="em"></div><div id="vw" class="vw"></div>'
    + '<div id="rem" class="rem"></div><div id="ch" class="ch"></div>',
  );
  try {
    const em = service.getComputedStyle(doc.getElementById('em'));
    assert.equal(em.getPropertyValue('clip-path'), 'inset(20px 40px 60px 80px)', 'em resolves against the row font-size');
    const vw = service.getComputedStyle(doc.getElementById('vw'));
    assert.equal(vw.getPropertyValue('clip-path'), 'inset(80px 30px)', 'vw/vh resolve against the live viewport');
    const rem = service.getComputedStyle(doc.getElementById('rem'));
    assert.equal(rem.getPropertyValue('clip-path'), 'circle(32px)', 'rem resolves against the 16px root font-size');
    const ch = service.getComputedStyle(doc.getElementById('ch'));
    assert.equal(ch.getPropertyValue('clip-path'), 'inset(20px)', 'ch resolves through the adapter ch base');
  } finally {
    service.dispose();
  }
});

test('VC4 computed-style: unbound adapter fails closed on clip-path length resolution', () => {
  const { doc, service } = makeService(
    '.em { font-size: 20px; clip-path: inset(1em 2em 3em 4em); }',
    '<div id="em" class="em"></div>',
  );
  try {
    withProvider(null, () => {
      assertAdapterUnbound(
        () => service.getComputedStyle(doc.getElementById('em')),
        'resolveLength',
      );
    });
  } finally {
    service.dispose();
  }
});

// ---------------------------------------------------------------------------
// computed-style: animation / transition shorthand serialization
// ---------------------------------------------------------------------------

test('VC4 computed-style: animation and transition shorthands serialize through the adapter', () => {
  const { doc, service } = makeService(
    '.a { animation: spin 2s linear infinite; transition: opacity 0.3s ease; }'
    + '.b { animation: fade 300ms 50ms ease-in 2 reverse both paused; transition: transform 1s 0.05s ease-in; }',
    '<div id="a" class="a"></div><div id="b" class="b"></div>',
  );
  try {
    const a = service.getComputedStyle(doc.getElementById('a'));
    assert.equal(a.getPropertyValue('animation'), 'spin 2s linear infinite');
    assert.equal(a.getPropertyValue('transition'), 'opacity 0.3s');
    const b = service.getComputedStyle(doc.getElementById('b'));
    assert.equal(b.getPropertyValue('animation'), 'fade 0.3s 0.05s ease-in 2 reverse both paused');
    assert.equal(b.getPropertyValue('transition'), 'transform 1s 0.05s ease-in');
  } finally {
    service.dispose();
  }
});

test('VC4 computed-style: unbound adapter fails closed on shorthand serialization', () => {
  const { doc, service } = makeService(
    '.a { animation: spin 2s linear infinite; }',
    '<div id="a" class="a"></div>',
  );
  try {
    withProvider(null, () => {
      assertAdapterUnbound(
        () => service.getComputedStyle(doc.getElementById('a')),
        'serializeAnimationShorthand',
      );
    });
  } finally {
    service.dispose();
  }
});
