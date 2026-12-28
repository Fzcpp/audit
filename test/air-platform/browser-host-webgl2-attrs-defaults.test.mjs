import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WEBGL2_CONTEXT_ATTRIBUTES,
  createBrowserHost,
} from '../../src/air-platform/browser-host.mjs';
import { createFakeEnv } from './helpers.mjs';

// M1181 regression coverage: measured in a real Chrome AIR run (M1166
// clash-royale probe), the shared context reported depth:false /
// antialias:false because the BrowserHost default won and the boot
// host-recreate upgrade never ran when getSharedWebGL2 was injected. The host
// is the only side that creates the shared context, so the spec-standard
// depth:true / antialias:true requests a game makes at getContext time must
// already be honored by the host's creation attributes.

test('M1181 default WEBGL2_CONTEXT_ATTRIBUTES are the spec-standard true values', () => {
  assert.equal(WEBGL2_CONTEXT_ATTRIBUTES.depth, true);
  assert.equal(WEBGL2_CONTEXT_ATTRIBUTES.antialias, true);
  assert.equal(WEBGL2_CONTEXT_ATTRIBUTES.stencil, true);
  assert.equal(WEBGL2_CONTEXT_ATTRIBUTES.alpha, true);
  assert.equal(WEBGL2_CONTEXT_ATTRIBUTES.premultipliedAlpha, true);
  assert.equal(Object.isFrozen(WEBGL2_CONTEXT_ATTRIBUTES), true);
});

test('M1181 default host-created context requests depth:true and antialias:true', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const attrs = host.getContextAttributes();
  assert.equal(attrs.depth, true);
  assert.equal(attrs.antialias, true);
  assert.equal(attrs.stencil, true);
  assert.equal(attrs.alpha, true);
  assert.equal(attrs.premultipliedAlpha, true);

  host.getWebGL2Context();
  assert.equal(env.__record.getContextCalls.length, 1);
  const call = env.__record.getContextCalls[0];
  assert.equal(call.type, 'webgl2');
  assert.equal(call.attrs.depth, true, 'initial creation must carry depth:true');
  assert.equal(call.attrs.antialias, true, 'initial creation must carry antialias:true');
  assert.deepEqual(call.attrs, attrs);
  assert.deepEqual(call.attrs, WEBGL2_CONTEXT_ATTRIBUTES);
});

test('M1181 explicit game request { depth: true, antialias: true } is honored at creation', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, {
    contextAttributes: { depth: true, antialias: true },
  });
  assert.equal(host.getContextAttributes().depth, true);
  assert.equal(host.getContextAttributes().antialias, true);

  host.getWebGL2Context();
  assert.equal(env.__record.getContextCalls.length, 1);
  assert.equal(env.__record.getContextCalls[0].attrs.depth, true);
  assert.equal(env.__record.getContextCalls[0].attrs.antialias, true);
});

test('M1181 boot-merged attributes { depth, antialias, preserveDrawingBuffer: true } survive creation', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, {
    contextAttributes: { depth: true, antialias: true, preserveDrawingBuffer: true },
  });
  const attrs = host.getContextAttributes();
  assert.equal(attrs.depth, true);
  assert.equal(attrs.antialias, true);
  assert.equal(attrs.preserveDrawingBuffer, true);

  host.getWebGL2Context();
  const callAttrs = env.__record.getContextCalls[0].attrs;
  assert.equal(callAttrs.depth, true);
  assert.equal(callAttrs.antialias, true);
  assert.equal(callAttrs.preserveDrawingBuffer, true);
});

test('M1181 explicit depth:false / antialias:false overrides still win over the new defaults', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, {
    contextAttributes: { depth: false, antialias: false },
  });
  assert.equal(host.getContextAttributes().depth, false);
  assert.equal(host.getContextAttributes().antialias, false);

  host.getWebGL2Context();
  assert.equal(env.__record.getContextCalls[0].attrs.depth, false);
  assert.equal(env.__record.getContextCalls[0].attrs.antialias, false);
});

test('M1181 isolated context creation also requests depth:true and antialias:true', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  host.getWebGL2Context();
  const callsBefore = env.__record.getContextCalls.length;
  const probeElement = { id: 'probe-canvas' };
  host.getIsolatedWebGL2Context(probeElement);
  assert.equal(env.__record.getContextCalls.length, callsBefore + 1);
  const isolatedCall = env.__record.getContextCalls[callsBefore];
  assert.equal(isolatedCall.type, 'webgl2');
  assert.equal(isolatedCall.attrs.depth, true);
  assert.equal(isolatedCall.attrs.antialias, true);
});

test('M1181 repeated getWebGL2Context creates once with depth/antialias true', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const first = host.getWebGL2Context();
  const second = host.getWebGL2Context();
  assert.equal(first, second);
  assert.equal(env.__record.getContextCalls.length, 1);
  assert.equal(env.__record.getContextCalls[0].attrs.depth, true);
  assert.equal(env.__record.getContextCalls[0].attrs.antialias, true);
});
