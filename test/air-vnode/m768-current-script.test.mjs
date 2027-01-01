/**
 * M768 (follow-up to the M759 webhost R6 finding): document.currentScript is
 * never set by webhost/scripts execution. The air-vnode side of that
 * cross-scope gap lands here as the tracking API a host evaluator wrapper
 * drives: a read-only `currentScript` getter plus stack-shaped
 * enter/exit/withCurrentScript helpers. The webhost-side wiring (wrapping
 * the three evaluator call sites in scripts.mjs) is documented in
 * audit/out/m768-air-vnode/report.md and stays for the webhost owner.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

test('currentScript is null outside script execution and read-only', () => {
  const doc = createVirtualDocument();
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  const s = doc.createElement('script');
  // Assignment is ignored (read-only IDL surface), never installs a value.
  doc.currentScript = s;
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  // Even while a script is active, assignment cannot replace it.
  doc.withCurrentScript(s, () => {
    doc.currentScript = doc.createElement('script');
    assert.equal(doc.currentScript, s);
  });
  assert.equal(doc.currentScript, null);
});

test('withCurrentScript exposes the element synchronously and restores after', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  const seen = doc.withCurrentScript(s, () => {
    assert.equal(doc._currentScript, s); // synced cache tracks the getter inside
    return doc.currentScript;
  });
  assert.equal(seen, s);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  // Return values pass through untouched.
  assert.equal(doc.withCurrentScript(s, () => 42), 42);
  // Non-function callback is a TypeError before any stack mutation.
  assert.throws(() => doc.withCurrentScript(s), TypeError);
  assert.throws(() => doc.withCurrentScript(s, 'nope'), TypeError);
  assert.equal(doc.currentScript, null);
});

test('withCurrentScript restores the previous script on throw (sync)', () => {
  const doc = createVirtualDocument();
  const outer = doc.createElement('script');
  const inner = doc.createElement('script');
  const boom = new Error('boom');
  let caught = null;
  doc.withCurrentScript(outer, () => {
    assert.equal(doc.currentScript, outer);
    try {
      doc.withCurrentScript(inner, () => {
        assert.equal(doc.currentScript, inner);
        throw boom;
      });
    } catch (err) {
      caught = err;
    }
    // Inner failure unwound to the outer script, not to null.
    assert.equal(doc.currentScript, outer);
  });
  assert.equal(caught, boom);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('withCurrentScript holds across async evaluation and restores on rejection', async () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pending = doc.withCurrentScript(s, async () => {
    assert.equal(doc.currentScript, s);
    await gate;
    // Still current after the await suspension (async evaluator prefix).
    assert.equal(doc.currentScript, s);
    return 'done';
  });
  release();
  assert.equal(await pending, 'done');
  assert.equal(doc.currentScript, null);

  const boom = new Error('async boom');
  await assert.rejects(
    doc.withCurrentScript(s, async () => { throw boom; }),
    (err) => err === boom,
  );
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('nested withCurrentScript stacks and unwinds in LIFO order', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('script');
  const b = doc.createElement('script');
  const seq = [];
  doc.withCurrentScript(a, () => {
    seq.push(doc.currentScript === a);
    doc.withCurrentScript(b, () => {
      seq.push(doc.currentScript === b);
      // Re-entering the same element stacks a second frame for it.
      doc.withCurrentScript(b, () => seq.push(doc.currentScript === b));
      seq.push(doc.currentScript === b);
    });
    seq.push(doc.currentScript === a);
  });
  assert.deepEqual(seq, [true, true, true, true, true]);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('non-script and SVG script entries normalize to null on the stack', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  const s = doc.createElement('script');
  // A div (or null/garbage) still pushes a frame so nested unwind stays
  // aligned, but currentScript reads null rather than the div.
  assert.equal(doc.withCurrentScript(div, () => doc.currentScript), null);
  assert.equal(doc.withCurrentScript(null, () => doc.currentScript), null);
  assert.equal(doc.withCurrentScript(undefined, () => doc.currentScript), null);
  assert.equal(doc.withCurrentScript('script', () => doc.currentScript), null);
  // Inside a real script, a non-script frame shadows to null (spec: only the
  // currently executing HTML script element is exposed), then restores.
  doc.withCurrentScript(s, () => {
    assert.equal(doc.currentScript, s);
    assert.equal(doc.withCurrentScript(div, () => doc.currentScript), null);
    assert.equal(doc.currentScript, s);
  });
  // SVG <script> is not an HTML script element: no stack exposure, no
  // script reflection surface.
  const svgScript = doc.createElementNS('http://www.w3.org/2000/svg', 'script');
  assert.equal(svgScript._tagLower, 'script');
  assert.equal(svgScript.src, undefined);
  assert.equal(doc.withCurrentScript(svgScript, () => doc.currentScript), null);
  assert.equal(doc.currentScript, null);
});

test('cross-document script elements are rejected without stack mutation', () => {
  const doc = createVirtualDocument();
  const other = createVirtualDocument();
  const foreign = other.createElement('script');
  assert.throws(() => doc.withCurrentScript(foreign, () => 1), TypeError);
  assert.throws(() => doc.enterScript(foreign), TypeError);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
  // A detached element whose ownerDocument matches (this doc) is accepted;
  // connection to the tree is not required (host may run detached scripts).
  const detached = doc.createElement('script');
  assert.equal(doc.withCurrentScript(detached, () => doc.currentScript), detached);
});

test('enterScript/exitScript are a matched pair; mismatches throw and preserve the stack', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('script');
  const b = doc.createElement('script');
  assert.throws(() => doc.exitScript(a), TypeError); // empty stack
  assert.equal(doc.enterScript(a), a);
  assert.equal(doc.currentScript, a);
  assert.equal(doc._currentScript, a);
  // Exiting with the wrong element (or a non-script) must not pop.
  assert.throws(() => doc.exitScript(b), TypeError);
  assert.throws(() => doc.exitScript(doc.createElement('div')), TypeError);
  assert.equal(doc.currentScript, a);
  assert.equal(doc._currentScriptStack.length, 1);
  assert.equal(doc.exitScript(a), null);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  // Null frames pair with null exits (enter null is legal, mirrors with(null)).
  assert.equal(doc.enterScript(null), null);
  assert.equal(doc.exitScript(null), null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('HTMLScriptElement reflections: src/type strings, async/defer/noModule booleans', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  assert.equal(s.src, '');
  assert.equal(s.type, '');
  assert.equal(s.async, false);
  assert.equal(s.defer, false);
  assert.equal(s.noModule, false);
  s.src = 'js/app.js';
  assert.equal(s.getAttribute('src'), 'js/app.js');
  s.type = 'module';
  assert.equal(s.getAttribute('type'), 'module');
  assert.equal(s.type, 'module');
  s.async = true;
  s.defer = true;
  s.noModule = true;
  assert.equal(s.hasAttribute('async'), true);
  assert.equal(s.hasAttribute('defer'), true);
  assert.equal(s.getAttribute('nomodule'), '');
  s.async = false;
  s.defer = 0;
  s.noModule = null;
  assert.equal(s.hasAttribute('async'), false);
  assert.equal(s.hasAttribute('defer'), false);
  assert.equal(s.hasAttribute('nomodule'), false);
  s.src = null;
  assert.equal(s.src, '');
  // Attribute path reads back identically (single source of truth).
  s.setAttribute('src', 'b.js');
  s.setAttribute('type', 'text/javascript');
  s.setAttribute('defer', '');
  assert.equal(s.src, 'b.js');
  assert.equal(s.type, 'text/javascript');
  assert.equal(s.defer, true);
  // Non-script elements keep the undefined surface.
  assert.equal(doc.createElement('div').src, undefined);
  assert.equal(doc.createElement('img').type, undefined);
  assert.equal(doc.createElement('div').async, undefined);
});

test('parsed scripts carry reflections and can drive currentScript directly', () => {
  const doc = buildDocumentFromHtml(
    '<html><body><script id="a" src="a.js"></script><script id="b">inline()</script></body></html>',
  );
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  assert.equal(a.src, 'a.js');
  assert.equal(b.src, '');
  assert.equal(doc.scripts.length, 2);
  // Host-style drive: the element the runner picked is the current script
  // for exactly the evaluation window.
  const observed = [];
  for (const el of doc.scripts) {
    doc.withCurrentScript(el, () => observed.push(doc.currentScript && doc.currentScript.id));
  }
  assert.deepEqual(observed, ['a', 'b']);
  assert.equal(doc.currentScript, null);
});

test('out-of-order async settle removes own frames by identity (no leak, value/rejection identity kept)', async () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('script');
  const b = doc.createElement('script');
  let releaseA;
  let releaseB;
  const gateA = new Promise((r) => { releaseA = r; });
  const gateB = new Promise((r) => { releaseB = r; });
  const pA = doc.withCurrentScript(a, async () => { await gateA; return 'A'; });
  const pB = doc.withCurrentScript(b, async () => { await gateB; return 'B'; });
  // LIFO-held stack is [A, B]; settle A first (out of nested order).
  releaseA();
  assert.equal(await pA, 'A');
  // A's frame is gone; B's later frame still shows (resync, no leak).
  assert.equal(doc.currentScript, b);
  releaseB();
  assert.equal(await pB, 'B');
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);

  // Rejections keep identity too, also out of order.
  const boomA = new Error('A boom');
  const boomB = new Error('B boom');
  let rA2;
  let rB2;
  const gA2 = new Promise((r) => { rA2 = r; });
  const gB2 = new Promise((r) => { rB2 = r; });
  const qA = doc.withCurrentScript(a, async () => { await gA2; throw boomA; });
  const qB = doc.withCurrentScript(b, async () => { await gB2; throw boomB; });
  rA2();
  await assert.rejects(qA, (err) => err === boomA);
  rB2();
  await assert.rejects(qB, (err) => err === boomB);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('unawaited import settles importer while nested null module frame is on top', async () => {
  const doc = createVirtualDocument();
  const classic = doc.createElement('script');
  let release;
  const gate = new Promise((r) => { release = r; });
  // Importer (classic) returns a promise that settles when gate opens; inside,
  // a dynamic import was started without await, so a null module frame (held
  // by its own withCurrentScript below) settled after the importer. Remove by
  // identity must not strand the classic frame.
  let moduleSeen = 'unset';
  let importSettled = false;
  const importPromise = (async () => { await gate; moduleSeen = doc.currentScript; })();
  const importer = doc.withCurrentScript(classic, async () => {
    void importPromise.then(() => { importSettled = true; });
    return 'importer-done';
  });
  // Simulate the module evaluation's null frame held across its own settle:
  const moduleOuter = doc.withCurrentScript(null, async () => {
    await gate;
    return 'mod';
  });
  release();
  assert.equal(await importer, 'importer-done');
  assert.equal(await moduleOuter, 'mod');
  assert.equal(importSettled, true);
  await importPromise;
  assert.equal(moduleSeen, null);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('fn that already exited its own frame: settle keeps original value/error', async () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  // Sync: fn manually exits, wrapper's settle must not re-exit/mask.
  const v = doc.withCurrentScript(s, () => {
    doc.exitScript(s);
    return 7;
  });
  assert.equal(v, 7);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);

  const boom = new Error('sync original');
  assert.throws(() => doc.withCurrentScript(s, () => {
    doc.exitScript(s);
    throw boom;
  }), (err) => err === boom);
  assert.equal(doc._currentScriptStack.length, 0);

  // Async: fn exits before returning its promise's value.
  const va = await doc.withCurrentScript(s, async () => {
    doc.exitScript(s);
    return 'async kept';
  });
  assert.equal(va, 'async kept');
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('manual exitScript keeps strict-LIFO TypeError semantics', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('script');
  const b = doc.createElement('script');
  doc.enterScript(a);
  doc.enterScript(b);
  assert.throws(() => doc.exitScript(a), TypeError);
  assert.equal(doc.currentScript, b);
  assert.equal(doc._currentScriptStack.length, 2);
  assert.equal(doc.exitScript(b), b === doc._currentScript ? a : a);
  assert.equal(doc.exitScript(a), null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('HTML script adopted into SVG subtree loses reflection surface', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  s.setAttribute('src', 'x.js');
  s.setAttribute('defer', '');
  // Surface exists while HTML-owned.
  assert.equal(s.src, 'x.js');
  assert.equal(s.defer, true);
  // Adopt into an SVG subtree (createElement wrapper, un-fixed namespace).
  const svg = doc.createElement('svg');
  svg.appendChild(s);
  assert.equal(s._svgNamespace, true);
  assert.equal(s.src, undefined);
  assert.equal(s.type, undefined);
  assert.equal(s.async, undefined);
  assert.equal(s.defer, undefined);
  assert.equal(s.noModule, undefined);
  // Writing through attributes still works; reflections stay gone.
  s.setAttribute('src', 'y.js');
  assert.equal(s.src, undefined);
  // And the stack normalizes this former HTML script to a null frame.
  assert.equal(doc.withCurrentScript(s, () => doc.currentScript), null);
});

test('cloneNode keeps the script reflections (attributes are the state)', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  s.setAttribute('src', 'c.js');
  s.setAttribute('defer', '');
  const copy = s.cloneNode(false);
  assert.equal(copy.src, 'c.js');
  assert.equal(copy.defer, true);
  assert.equal(doc.withCurrentScript(copy, () => doc.currentScript), copy);
});
