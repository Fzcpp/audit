import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  VirtualDocument,
  createVirtualDocument,
} from '../../src/air-vnode/document.mjs';
import { VElement } from '../../src/air-vnode/nodes.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

const HIT_WASM = new WebAssembly.Module(
  new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
);
const HIT_INST = new WebAssembly.Instance(HIT_WASM, {});

test('ADR-037 provenance and target sources drop the BASE_SHA swallow catches', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA.length, 40);
  const docSrc = readFileSync(new URL('../../src/air-vnode/document.mjs', import.meta.url), 'utf8');
  const nodesSrc = readFileSync(new URL('../../src/air-vnode/nodes.mjs', import.meta.url), 'utf8');
  assert.equal(docSrc.includes('\r'), false);
  assert.equal(nodesSrc.includes('\r'), false);
  for (const needle of [
    'catch { return NaN; }',
    'best-effort release',
    'try { viewport = readViewportSize(this); } catch',
    'try { this.deliverDirtyBatch(); } catch',
    '调度失败不阻塞本次投递结果',
    '订阅者异常不打断宿主帧循环',
  ]) {
    assert.equal(docSrc.includes(needle), false, `document.mjs still contains ${needle}`);
  }
  for (const needle of [
    'catch { break; }',
    'fail soft',
    'catch { /* leave readable */ }',
    'non-configurable: leave readable',
    '非法 pattern 按规范忽略',
  ]) {
    assert.equal(nodesSrc.includes(needle), false, `nodes.mjs still contains ${needle}`);
  }
  assert.equal(VirtualDocument.prototype.elementFromPoint.length, 2);
  assert.equal(VirtualDocument.prototype.setHitCoreProvider.length, 1);
  assert.equal(createVirtualDocument.length, 0);
  assert.equal(typeof VElement, 'function');
});

test('mutation negative: kernel trap during hit test throws typed HitCoreAdapterError with cause and never invokes fallback', () => {
  const doc = createVirtualDocument();
  const trap = new WebAssembly.RuntimeError('synthetic hit kernel trap');
  trap.code = 'WASM_HIT_TRAP';
  const exportsWithTrap = {
    ...HIT_INST.exports,
    air_hit_test() { throw trap; },
  };
  doc.setHitCoreProvider({ exports: exportsWithTrap, memory: HIT_INST.exports.memory });
  doc._layoutProvider = () => ({ x: 0, y: 0, width: 200, height: 200 });

  let jsDomFallbackCalls = 0;
  doc.querySelectorAll = () => { jsDomFallbackCalls += 1; return [doc.body]; };
  doc.querySelector = () => { jsDomFallbackCalls += 1; return doc.body; };

  assert.throws(
    () => doc.elementFromPoint(10, 10),
    (err) => err
      && err.name === 'HitCoreAdapterError'
      && err.code === 'HIT_CORE_ADAPTER_EXPORT_CALL_FAILED'
      && err.cause === trap
      && err.cause.code === 'WASM_HIT_TRAP',
  );
  assert.throws(
    () => doc.elementsFromPoint(10, 10),
    (err) => err && err.code === 'HIT_CORE_ADAPTER_EXPORT_CALL_FAILED' && err.cause === trap,
  );
  assert.equal(jsDomFallbackCalls, 0, 'JS DOM query fallback oracle must never be invoked');
});

test('mutation negative: throwing hit core provider and invalid core surface fail closed on every call (no null/[] fallback, no cached failure)', () => {
  const doc = createVirtualDocument();
  const providerErr = new Error('hit provider offline');
  providerErr.code = 'HIT_PROVIDER_OFFLINE';
  let providerCalls = 0;
  doc.setHitCoreProvider(() => {
    providerCalls += 1;
    throw providerErr;
  });
  assert.throws(() => doc.elementFromPoint(5, 5), (err) => err === providerErr && err.code === 'HIT_PROVIDER_OFFLINE');
  assert.throws(() => doc.elementsFromPoint(5, 5), (err) => err === providerErr);
  assert.equal(providerCalls, 2, 'provider must be consulted (and throw) on each query');

  const invalidDoc = createVirtualDocument();
  invalidDoc.setHitCoreProvider({ brokenCore: true });
  for (let i = 0; i < 2; i += 1) {
    assert.throws(
      () => invalidDoc.elementFromPoint(5, 5),
      (err) => err && err.name === 'HitCoreAdapterError' && typeof err.code === 'string' && err.code.startsWith('HIT_CORE_ADAPTER_'),
    );
  }
  assert.equal(invalidDoc._hitCoreAdapter, null, 'failed adapter construction must not leave a half-built adapter cached');
});

test('mutation negative: hostile coordinate coercion and root/body getters propagate instead of becoming null/[]', () => {
  const doc = createVirtualDocument();
  const valueOfErr = new TypeError('hostile valueOf');
  valueOfErr.code = 'HOSTILE_VALUE_OF';
  let adapterLookups = 0;
  const origFor = doc._hitCoreAdapterFor.bind(doc);
  doc._hitCoreAdapterFor = () => { adapterLookups += 1; return origFor(); };

  assert.throws(
    () => doc.elementFromPoint({ [Symbol.toPrimitive]() { throw valueOfErr; } }, 10),
    (err) => err === valueOfErr,
  );
  assert.throws(
    () => doc.elementsFromPoint(10, { valueOf() { throw valueOfErr; } }),
    (err) => err === valueOfErr,
  );
  assert.equal(adapterLookups, 0, 'adapter lookup must not run after coordinate coercion failure');

  const rootErr = new Error('documentElement getter exploded');
  rootErr.code = 'ROOT_GETTER_FAIL';
  Object.defineProperty(doc, 'documentElement', { configurable: true, get() { throw rootErr; } });
  assert.throws(() => doc.elementFromPoint(1, 1), (err) => err === rootErr);

  const bodyErr = new Error('body getter exploded');
  bodyErr.code = 'BODY_GETTER_FAIL';
  Object.defineProperty(doc, 'documentElement', { configurable: true, value: null });
  Object.defineProperty(doc, 'body', { configurable: true, get() { throw bodyErr; } });
  assert.throws(() => doc.elementsFromPoint(1, 1), (err) => err === bodyErr);
});

test('mutation negative: canvas backing hook exceptions propagate on property write, setAttribute and removeAttribute', () => {
  const doc = createVirtualDocument();
  const hookErr = new Error('native backing resize rejected');
  hookErr.code = 'CANVAS_BACKING_FAIL';
  const seen = [];
  doc._canvasSizeHook = (el, key, value) => {
    seen.push([el, key, value]);
    throw hookErr;
  };
  const canvas = doc.createElement('canvas');
  assert.throws(() => { canvas.width = 320; }, (err) => err === hookErr && err.code === 'CANVAS_BACKING_FAIL');
  assert.throws(() => canvas.setAttribute('height', '240'), (err) => err === hookErr);
  assert.throws(() => canvas.setAttribute('width', '100'), (err) => err === hookErr);
  assert.throws(() => canvas.removeAttribute('width'), (err) => err === hookErr);

  assert.equal(seen.length, 4);
  assert.deepEqual(seen[0], [canvas, 'width', 320]);
  assert.deepEqual(seen[1], [canvas, 'height', 240]);
  assert.deepEqual(seen[2], [canvas, 'width', 100]);
  assert.deepEqual(seen[3], [canvas, 'width', 300]);

  const plainDoc = createVirtualDocument();
  const plainCanvas = plainDoc.createElement('canvas');
  plainCanvas.width = 640;
  assert.equal(plainCanvas.width, 640);
});

test('mutation negative: select.length growth propagates appendChild failure instead of silently breaking early', () => {
  const doc = createVirtualDocument();
  const select = doc.createElement('select');
  const appendErr = new Error('option insertion rejected');
  appendErr.code = 'OPTION_INSERT_FAIL';
  let appendCalls = 0;
  const origAppend = select.appendChild.bind(select);
  select.appendChild = (node) => {
    appendCalls += 1;
    if (appendCalls === 2) throw appendErr;
    return origAppend(node);
  };
  assert.throws(() => { select.length = 5; }, (err) => err === appendErr && err.code === 'OPTION_INSERT_FAIL');
  assert.equal(appendCalls, 2);

  const okSelect = doc.createElement('select');
  okSelect.length = 3;
  assert.equal(okSelect.length, 3);
  assert.equal(okSelect.children.length, 3);
});

test('mutation negative: dirty subscriber and frame-scheduler delivery errors fail closed with deterministic cleanup', () => {
  const doc = createVirtualDocument();
  const subErr = new Error('subscriber blew up');
  subErr.code = 'DIRTY_SUB_FAIL';
  let secondCalls = 0;
  doc.onDirtyBatch(() => { throw subErr; });
  doc.onDirtyBatch(() => { secondCalls += 1; });
  doc.markDirty(doc.body, DIRTY.ATTR);
  assert.throws(() => doc.flushDirtyBatch(), (err) => err === subErr && err.code === 'DIRTY_SUB_FAIL');
  assert.equal(doc._delivering, false, '_delivering guard must reset via finally');
  assert.equal(secondCalls, 0, 'later subscribers must not mask a failing subscriber via silent continuation');

  const frameDoc = createVirtualDocument();
  frameDoc.setFrameScheduler((cb) => cb());
  let delivered = 0;
  frameDoc.onDirtyBatch(() => { delivered += 1; throw subErr; });
  assert.throws(() => frameDoc.markDirty(frameDoc.body, DIRTY.ATTR), (err) => err === subErr);
  assert.equal(delivered, 1);
  assert.equal(frameDoc._deliveryScheduled, false, '_deliveryScheduled reset on throw');
  assert.equal(frameDoc._inScheduleCall, false, '_inScheduleCall reset on throw');
});

test('mutation negative: non-configurable HTML reflection surfaces throw during SVG namespace adoption', () => {
  const doc = createVirtualDocument();
  const script = doc.createElement('script');
  Object.defineProperty(script, 'src', { configurable: false, value: 'locked.js' });
  assert.throws(() => script._adoptNamespace(true), TypeError);

  const td = doc.createElement('td');
  Object.defineProperty(td, 'colSpan', { configurable: false, value: 2 });
  assert.throws(() => td._adoptNamespace(true), TypeError);

  const cleanScript = doc.createElement('script');
  cleanScript.setAttribute('src', 'a.js');
  cleanScript._adoptNamespace(true);
  assert.equal(Object.hasOwn(cleanScript, 'src'), false, 'configurable reflection property still removed');
});

test('spec contracts preserved: DOM/CSS non-exceptional nulls, InvalidCharacterError, and invalid pattern grammar ignored', () => {
  const doc = createVirtualDocument();
  assert.equal(doc.elementFromPoint(NaN, 10), null);
  assert.deepEqual(doc.elementsFromPoint(10, Infinity), []);
  assert.equal(doc.elementFromPoint(10, 10), null, 'no hit core installed remains non-throwing null');
  assert.deepEqual(doc.elementsFromPoint(10, 10), []);
  assert.equal(doc.getElementById('does-not-exist'), null);
  assert.throws(() => doc.createElement('bad tag'), (err) => err && err.name === 'InvalidCharacterError');
  assert.throws(() => doc.createElement(''), (err) => err && err.name === 'InvalidCharacterError');

  const invalidPat = doc.createElement('input');
  invalidPat.setAttribute('pattern', '[');
  invalidPat.value = 'abc';
  assert.equal(invalidPat.validity.patternMismatch, false);
  assert.equal(invalidPat.checkValidity(), true);

  const validPat = doc.createElement('input');
  validPat.setAttribute('pattern', '[0-9]+');
  validPat.value = 'abc';
  assert.equal(validPat.validity.patternMismatch, true);
  assert.equal(validPat.checkValidity(), false);
});
