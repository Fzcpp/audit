import test from 'node:test';
import assert from 'node:assert/strict';

import {
  instrumentGL,
  UI_SCOPE,
  EXTERNAL_THREE_SCOPE,
  DRAW_METHOD_NAMES,
  COUNTED_METHOD_NAMES,
} from '../../src/gpu-uploader/renderer-stats.mjs';

function makeGL() {
  const calls = [];
  const gl = {
    FRAMEBUFFER: 0x8d40,
    DRAW_FRAMEBUFFER: 0x8ca9,
    READ_FRAMEBUFFER: 0x8caa,
    drawArrays() { calls.push('drawArrays'); },
    drawArraysInstanced() { calls.push('drawArraysInstanced'); },
    drawElements() { calls.push('drawElements'); },
    drawElementsInstanced() { calls.push('drawElementsInstanced'); },
    useProgram() {},
    bindFramebuffer() {},
    clear() {},
  };
  return { gl, calls };
}

const DRAW_CAP = {
  drawArrays: 'DrawArrays',
  drawArraysInstanced: 'DrawArraysInstanced',
  drawElements: 'DrawElements',
  drawElementsInstanced: 'DrawElementsInstanced',
};

test('draw hotpath: static field table preserves UI/external field increments for every draw method', () => {
  const { gl, calls } = makeGL();
  const stats = instrumentGL(gl);

  stats.drawArrays(4, 0, 3);
  stats.drawArraysInstanced(4, 0, 3, 5);
  stats.drawElements(4, 6, 0x1403, 0);
  stats.drawElementsInstanced(4, 6, 0x1403, 0, 7);

  stats.enterExternalThree();
  stats.drawArrays(4, 0, 3);
  stats.drawArraysInstanced(4, 0, 3, 2);
  stats.drawElements(4, 6, 0x1403, 0);
  stats.drawElementsInstanced(4, 6, 0x1403, 0, 3);
  stats.exitExternalThree();

  assert.equal(calls.length, 8, 'all wrapped draw calls still reach the raw gl');

  const s = stats.getFrameStats();
  assert.equal(s.uiDrawArrays, 1);
  assert.equal(s.uiDrawArraysInstanced, 1);
  assert.equal(s.uiDrawElements, 1);
  assert.equal(s.uiDrawElementsInstanced, 1);
  assert.equal(s.externalDrawArrays, 1);
  assert.equal(s.externalDrawArraysInstanced, 1);
  assert.equal(s.externalDrawElements, 1);
  assert.equal(s.externalDrawElementsInstanced, 1);
  assert.equal(s.drawArrays, 2);
  assert.equal(s.drawArraysInstanced, 2);
  assert.equal(s.drawElements, 2);
  assert.equal(s.drawElementsInstanced, 2);

  assert.equal(s.uiInstancesDrawn, 5 + 7);
  assert.equal(s.externalInstancesDrawn, 2 + 3);
  assert.equal(s.instancesDrawn, 5 + 7 + 2 + 3);

  for (const name of DRAW_METHOD_NAMES) {
    assert.equal(s.methodCounts[name], 2, `methodCounts.${name}`);
    assert.equal(s.uiMethodCounts[name], 1, `uiMethodCounts.${name}`);
    assert.equal(s.externalMethodCounts[name], 1, `externalMethodCounts.${name}`);
    assert.ok(DRAW_CAP[name], `expected cap mapping for ${name}`);
  }

  assert.equal(s.drawCalls, 8);
  assert.equal(s.uiDrawCalls, 4);
  assert.equal(s.externalDrawCalls, 4);
  assert.equal(s.drawCallsUi, 4);
  assert.equal(s.drawCallsExternal, 4);
  assert.equal(s.drawArraysTotal, 4);
  assert.equal(s.drawElementsTotal, 4);
  assert.equal(s.instancedDrawCalls, 4);
  assert.equal(s.drawCallsTotal, 8);
  assert.equal(s.glDrawCallsTotal, 8);

  const c = stats.getCumulativeStats();
  assert.equal(c.drawCalls, 8);
  assert.equal(c.uiDrawCalls, 4);
  assert.equal(c.externalDrawCalls, 4);
  assert.equal(c.instancesDrawn, 17);
  assert.equal(c.uiInstancesDrawn, 12);
  assert.equal(c.externalInstancesDrawn, 5);
});

test('draw hotpath: instanced draw argument positions and non-positive instance counts', () => {
  const { gl } = makeGL();
  const stats = instrumentGL(gl);

  stats.drawArraysInstanced(4, 0, 3, 0);
  stats.drawElementsInstanced(4, 6, 0x1403, 0, -2);
  stats.drawArraysInstanced(4, 0, 3, 1.9);
  stats.drawElementsInstanced(4, 6, 0x1403, 0, '4');

  const s = stats.getFrameStats();
  assert.equal(s.drawArraysInstanced, 2);
  assert.equal(s.drawElementsInstanced, 2);
  assert.equal(s.instancesDrawn, 1 + 4);
  assert.equal(s.uiInstancesDrawn, 5);
  assert.equal(s.externalInstancesDrawn, 0);

  stats.enterExternalThree();
  stats.drawArraysInstanced(4, 0, 3, 9);
  stats.drawElementsInstanced(4, 6, 0x1403, 0, 9);
  stats.exitExternalThree();

  const e = stats.getFrameStats();
  assert.equal(e.externalInstancesDrawn, 18);
  assert.equal(e.uiInstancesDrawn, 5);
  assert.equal(e.instancesDrawn, 23);
});

test('draw hotpath: getFrameStats returns a fresh complete snapshot each call', () => {
  const { gl } = makeGL();
  const stats = instrumentGL(gl);

  stats.drawArrays(4, 0, 3);
  stats.useProgram({});
  stats.clear(0x4000);

  const a = stats.getFrameStats();
  const b = stats.getFrameStats();
  assert.notEqual(a, b);
  assert.notEqual(a.draws, b.draws);
  assert.notEqual(a.methodCounts, b.methodCounts);
  assert.notEqual(a.uiMethodCounts, b.uiMethodCounts);
  assert.notEqual(a.externalMethodCounts, b.externalMethodCounts);

  const expectedKeys = [
    'drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced',
    'uiDrawArrays', 'uiDrawArraysInstanced', 'uiDrawElements', 'uiDrawElementsInstanced',
    'externalDrawArrays', 'externalDrawArraysInstanced', 'externalDrawElements', 'externalDrawElementsInstanced',
    'uiDrawCalls', 'externalDrawCalls', 'drawCalls', 'drawCallsTotal', 'glDrawCallsTotal',
    'drawCallsUi', 'drawCallsExternal', 'drawCallsOther', 'drawArraysTotal', 'drawElementsTotal',
    'instancedDrawCalls', 'instancesDrawn', 'uiInstancesDrawn', 'externalInstancesDrawn',
    'useProgram', 'programSwitches', 'bindFramebuffer', 'fboSwitches', 'fboSwitchCount',
    'framebufferSwitches', 'bindFramebufferSwitches', 'bufferSubData', 'bufferSubDataBytes',
    'bufferData', 'bufferDataBytes', 'texSubImage2D', 'texImage2D', 'clear', 'uniformCalls',
    'methodCounts', 'uiMethodCounts', 'externalMethodCounts',
    'draws', 'frameIndex', 'scope',
  ];
  for (const key of expectedKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(a, key), `snapshot missing field ${key}`);
  }
  assert.deepEqual(a.draws, {
    drawArrays: 1,
    drawArraysInstanced: 0,
    drawElements: 0,
    drawElementsInstanced: 0,
  });
  for (const name of COUNTED_METHOD_NAMES) {
    assert.equal(typeof a.methodCounts[name], 'number', `methodCounts.${name}`);
    assert.equal(typeof a.uiMethodCounts[name], 'number', `uiMethodCounts.${name}`);
    assert.equal(typeof a.externalMethodCounts[name], 'number', `externalMethodCounts.${name}`);
  }
  assert.equal(a.methodCounts.useProgram, 1);
  assert.equal(a.methodCounts.clear, 1);
  assert.equal(a.drawCalls, 1);
  assert.equal(a.scope, UI_SCOPE);
  assert.equal(a.frameIndex, 0);

  a.drawCalls = 999;
  a.draws.drawArrays = 999;
  a.methodCounts.drawArrays = 999;
  const c = stats.getFrameStats();
  assert.equal(c.drawCalls, 1, 'mutating a snapshot must not affect the live counters');
  assert.equal(c.draws.drawArrays, 1);
  assert.equal(c.methodCounts.drawArrays, 1);

  stats.resetFrameCounters();
  const fresh = stats.getFrameStats();
  assert.equal(fresh.drawCalls, 0);
  assert.equal(fresh.draws.drawArrays, 0);
  assert.equal(fresh.frameIndex, 1);
  assert.equal(fresh.scope, UI_SCOPE);
});

test('draw hotpath: onDraw still observes each draw with a copied args array and current scope', () => {
  const { gl } = makeGL();
  const seen = [];
  const stats = instrumentGL(gl, {
    onDraw(name, args, scope) {
      seen.push({ name, args, scope });
    },
  });

  const drawArgs = [4, 0, 3];
  stats.drawArrays(...drawArgs);
  drawArgs[2] = 99;

  stats.enterExternalThree();
  stats.drawElementsInstanced(4, 6, 0x1403, 0, 2);
  stats.exitExternalThree();

  assert.equal(seen.length, 2);
  assert.equal(seen[0].name, 'drawArrays');
  assert.deepEqual(seen[0].args, [4, 0, 3]);
  assert.equal(seen[0].scope, UI_SCOPE);
  assert.equal(seen[1].name, 'drawElementsInstanced');
  assert.deepEqual(seen[1].args, [4, 6, 0x1403, 0, 2]);
  assert.equal(seen[1].scope, EXTERNAL_THREE_SCOPE);

  const s = stats.getFrameStats();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.uiDrawCalls, 1);
  assert.equal(s.externalDrawCalls, 1);
});
