// M726: parseBackgroundImageLayers gradient stop offset regression coverage.
//
// The background-image layer decoder materialises each gradient inside a fixed
// 300-word layer stride (kind===2 -> gradient payload at layer word 4) and reads
// the gradient header/stops from a DataView that already starts at that payload
// (gradBase). Stop lengths (kind 2, px or calc) must therefore be decoded with
// a base relative to that view, exactly like decodeGradient does for
// parseGradient. This file pins that px and calc stops decode identically to
// parseGradient for single-layer, multi-layer and multi-stop inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const adapter = createValueCoreAdapter({ exports: CORE_EXPORTS, memory: CORE_EXPORTS.memory });
const layers = (text) => adapter.parseBackgroundImageLayers(text);
const gradient = (text) => adapter.parseGradient(text);

const CALC_STOP = { value: 0, unit: 'calc', expression: 'calc(50% - 10px)' };

test('M726 single linear gradient px/calc stops decode like parseGradient', () => {
  const px = layers('linear-gradient(red 10px, blue)');
  assert.equal(px.length, 1);
  assert.equal(px[0].type, 'gradient');
  assert.equal(px[0].gradient.type, 'linear');
  assert.deepEqual(px[0].gradient.stops[0].length, { value: 10, unit: 'px' });
  assert.equal(px[0].gradient.stops[0].position, null);
  assert.equal(px[0].gradient.stops[1].position, null);
  assert.deepEqual(px[0].gradient.stops, gradient('linear-gradient(red 10px, blue)').stops);

  const calc = layers('linear-gradient(red calc(50% - 10px), blue)');
  assert.equal(calc.length, 1);
  assert.deepEqual(calc[0].gradient.stops[0].length, CALC_STOP);
  assert.deepEqual(calc[0].gradient.stops, gradient('linear-gradient(red calc(50% - 10px), blue)').stops);
});

test('M726 calc stop in a non-first layer does not overrun the DataView', () => {
  const list = layers('conic-gradient(red, blue), linear-gradient(red calc(50% - 10px), blue)');
  assert.equal(list.length, 2);
  assert.equal(list[0].gradient.type, 'conic');
  assert.equal(list[1].gradient.type, 'linear');
  assert.deepEqual(list[1].gradient.stops[0].length, CALC_STOP);
  assert.deepEqual(list[0].gradient.stops, gradient('conic-gradient(red, blue)').stops);
  assert.deepEqual(list[1].gradient.stops, gradient('linear-gradient(red calc(50% - 10px), blue)').stops);
});

test('M726 trailing calc stop and mixed px/calc stops match parseGradient', () => {
  const trailing = layers('linear-gradient(red, blue calc(50% - 10px))');
  assert.deepEqual(trailing[0].gradient.stops[1].length, CALC_STOP);
  assert.deepEqual(trailing[0].gradient.stops, gradient('linear-gradient(red, blue calc(50% - 10px))').stops);

  const mixed = layers('linear-gradient(red 10px, blue calc(50% - 10px), green 30%)');
  assert.deepEqual(mixed[0].gradient.stops[0].length, { value: 10, unit: 'px' });
  assert.deepEqual(mixed[0].gradient.stops[1].length, CALC_STOP);
  assert.ok(Math.abs(mixed[0].gradient.stops[2].position - 0.3) < 1e-6);
  assert.deepEqual(mixed[0].gradient.stops, gradient('linear-gradient(red 10px, blue calc(50% - 10px), green 30%)').stops);
});

test('M726 radial, repeating and conic gradient layers decode stops like parseGradient', () => {
  const srcs = [
    'radial-gradient(circle, red calc(50% - 10px), blue)',
    'repeating-linear-gradient(45deg, red 10px, blue 20px)',
    'conic-gradient(from 45deg at 50% 50%, red 10px, blue)',
  ];
  for (const src of srcs) {
    const list = layers(src);
    assert.equal(list.length, 1, src);
    assert.equal(list[0].gradient.type, gradient(src).type, src);
    assert.deepEqual(list[0].gradient, gradient(src), src);
  }
});

test('M726 multi-layer list with url and several gradient stops keeps per-layer stops aligned', () => {
  const list = layers(
    'conic-gradient(red, blue), linear-gradient(red 10px, blue), '
    + 'radial-gradient(circle, red calc(50% - 10px), blue), url(a.png), '
    + 'linear-gradient(red, blue calc(10% + 5px))',
  );
  assert.equal(list.length, 5);
  assert.equal(list[0].gradient.type, 'conic');
  assert.equal(list[1].gradient.type, 'linear');
  assert.equal(list[2].gradient.type, 'radial');
  assert.equal(list[3].type, 'url');
  assert.equal(list[3].url, 'a.png');
  assert.equal(list[4].gradient.type, 'linear');
  assert.deepEqual(list[0].gradient.stops, gradient('conic-gradient(red, blue)').stops);
  assert.deepEqual(list[1].gradient.stops, gradient('linear-gradient(red 10px, blue)').stops);
  assert.deepEqual(list[2].gradient.stops, gradient('radial-gradient(circle, red calc(50% - 10px), blue)').stops);
  assert.deepEqual(list[4].gradient.stops, gradient('linear-gradient(red, blue calc(10% + 5px))').stops);
  assert.deepEqual(list[4].gradient.stops[1].length, { value: 0, unit: 'calc', expression: 'calc(10% + 5px)' });
});
