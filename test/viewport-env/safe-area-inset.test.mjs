import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
  ENV_ALL,
  ENV_BITS,
  SAFE_AREA_EDGE_BITS,
  createEnvState,
  getSafeAreaInset,
  getSafeAreaInsets,
  isKnownEnvFeature,
  parseSafeAreaEnvName,
  resolveSafeAreaEnv,
  resolveSafeAreaLengthPx,
  safeAreaEdgeForEnvName,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';
import { readFileSync } from 'node:fs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

// ADR-030/033: value math evaluation now runs on the real Rust value kernel
// through value-core-adapter (the retired JS value parser had no fallback).
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const evaluateCalc = (text, ctx) => valueCoreAdapter.evaluateCalc(text, ctx);

// M744: env(safe-area-inset-*) padding resolves to 0 in Node probes
// (M730 fruit B6 / M735 B5). The probes ran without a safe-area source, so
// `max(16px, env(safe-area-inset-top))` fell back to the plain length on
// notched devices. viewport-env now owns a configurable/simulated inset
// source plus the resolver; air-style math evaluation runs on the Rust value
// kernel (value-core-adapter) which consumes the same inset source.

const NOTCHED = { top: 47, right: 0, bottom: 34, left: 0 };

test('M744 bits: one ENV bit per safe-area edge, added to ENV_BITS/ENV_ALL', () => {
  const bits = [
    ENV_SAFE_AREA_INSET_TOP,
    ENV_SAFE_AREA_INSET_RIGHT,
    ENV_SAFE_AREA_INSET_BOTTOM,
    ENV_SAFE_AREA_INSET_LEFT,
  ];
  assert.equal(new Set(bits).size, 4, 'four distinct edge bits');
  for (const bit of bits) {
    assert.equal(ENV_ALL & bit, bit, `ENV_ALL carries bit ${bit}`);
    assert.ok(Object.values(ENV_BITS).includes(bit));
  }
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    assert.equal(SAFE_AREA_EDGE_BITS[edge], bits[['top', 'right', 'bottom', 'left'].indexOf(edge)]);
  }
});

test('M744 names: safe-area-inset-* (kebab/camel/edge) resolve to edges', () => {
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-top'), 'top');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetBottom'), 'bottom');
  assert.equal(safeAreaEdgeForEnvName('SAFE_AREA_INSET_LEFT'), 'left');
  assert.equal(safeAreaEdgeForEnvName('keyboard-inset-height'), null);
  assert.equal(parseSafeAreaEnvName('safe-area-inset-right, 8px'), 'safe-area-inset-right');
  assert.equal(parseSafeAreaEnvName('keyboard-inset-height'), null);
  assert.equal(isKnownEnvFeature('safe-area-inset-top'), true);
  assert.equal(isKnownEnvFeature('safeAreaInsetLeft'), true);
});

test('M744 constructor: safeAreaInsets / safeArea / wx-style safeArea rect sources', () => {
  const fromInsets = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.deepEqual(getSafeAreaInsets(fromInsets), NOTCHED);
  assert.equal(fromInsets.safeAreaInsetTop, 47);
  assert.equal(getSafeAreaInset(fromInsets, 'safe-area-inset-bottom'), 34);

  const fromKebab = createEnvState({ 'safe-area-inset-top': 20 });
  assert.equal(fromKebab.getSafeAreaInset('top'), 20);
  assert.equal(fromKebab.getSafeAreaInset('bottom'), 0);

  // wx safeArea rect: { left, top, right, bottom, width, height } — insets are
  // left/top/width-right/height-bottom, NOT the rect edges themselves.
  const fromRect = createEnvState({
    width: 390,
    height: 844,
    safeArea: { left: 0, right: 390, top: 44, bottom: 834, width: 390, height: 790 },
  });
  assert.deepEqual(getSafeAreaInsets(fromRect), { top: 44, right: 0, bottom: 10, left: 0 });

  const fromRectWindow = createEnvState({
    width: 390,
    height: 844,
    safeAreaInsets: { safeArea: { left: 0, right: 390, top: 44, bottom: 800, width: 390, height: 756 } },
  });
  assert.deepEqual(getSafeAreaInsets(fromRectWindow), { top: 44, right: 0, bottom: 44, left: 0 });

  const desktop = createEnvState({ width: 390, height: 844 });
  assert.deepEqual(getSafeAreaInsets(desktop), { top: 0, right: 0, bottom: 0, left: 0 });

  assert.throws(() => createEnvState({ safeAreaInsets: { top: -1 } }), /safeAreaInsets\.top/);
  assert.throws(() => createEnvState({ safeAreaInsets: { top: Number.NaN } }), /safeAreaInsets\.top/);
});

test('M744 setters: setSafeAreaInsets/setSafeAreaInset/setFeature return precise bits', () => {
  const env = createEnvState({ width: 390, height: 844 });
  assert.equal(env.setSafeAreaInsets(NOTCHED), ENV_SAFE_AREA_INSET_TOP | ENV_SAFE_AREA_INSET_BOTTOM);
  assert.equal(env.setSafeAreaInsets(NOTCHED), 0, 're-applying the same insets is a no-op');
  assert.equal(env.setSafeAreaInset('left', 3), ENV_SAFE_AREA_INSET_LEFT);
  assert.equal(env.setSafeAreaInset('safe-area-inset-left', 3), 0);
  assert.equal(env.setFeature('safe-area-inset-right', 2), ENV_SAFE_AREA_INSET_RIGHT);
  assert.equal(env.getFeature('safeAreaInsetRight'), 2);
  assert.equal(env.getSafeAreaInsets().left, 3);
  assert.throws(() => env.setSafeAreaInset('middle', 1), /setSafeAreaInset/);
  assert.throws(() => env.setSafeAreaInset('top', -4), /safeAreaInsets\.top/);

  const vpMask = env.setViewport({ safeAreaInsets: { top: 47, right: 2, bottom: 34, left: 9 } });
  assert.equal(vpMask & ENV_SAFE_AREA_INSET_LEFT, ENV_SAFE_AREA_INSET_LEFT);
  assert.equal(vpMask & ENV_SAFE_AREA_INSET_TOP, 0, 'unchanged top edge stays quiet');
  assert.equal(env.getSafeAreaInset('left'), 9);

  const snap = env.snapshot();
  assert.deepEqual(snap.safeAreaInsets, { top: 47, right: 2, bottom: 34, left: 9 });
  assert.equal(snap['safe-area-inset-top'], 47);
  assert.equal(Object.isFrozen(snap.safeAreaInsets), true);
});

test('M744 resolver: bare env() and M730/M735 max() shapes resolve against simulated insets', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.deepEqual(resolveSafeAreaEnv('env(safe-area-inset-top)', env), {
    value: 47, edge: 'top', name: 'safe-area-inset-top', fallback: null, known: true,
  });
  assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-top)', env), 47);
  // M730 fruit-ninja: padding-top: max(16px, env(safe-area-inset-top))
  assert.equal(resolveSafeAreaLengthPx('max(16px, env(safe-area-inset-top))', env), 47);
  // M735 metro-dash: bottom: max(18px, env(safe-area-inset-bottom))
  assert.equal(resolveSafeAreaLengthPx('max(18px, env(safe-area-inset-bottom))', env), 34);
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top) + 4px)', env), 51);
  assert.equal(resolveSafeAreaLengthPx('clamp(16px, env(safe-area-inset-top), 60px)', env), 47);
  // Plain snapshots (registry prev/next input) read the same source.
  assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-bottom)', env.snapshot()), 34);
});

test('M744 resolver: desktop default keeps the plain max() fallback (no fabricated notch)', () => {
  const desktop = createEnvState({ width: 1024, height: 768 });
  assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-top)', desktop), 0);
  assert.equal(resolveSafeAreaLengthPx('max(16px, env(safe-area-inset-top))', desktop), 16);
  assert.equal(resolveSafeAreaLengthPx('max(18px, env(safe-area-inset-bottom))', desktop), 18);
});

test('M744 resolver: unknown env() variables fail closed (null), known fallback text wins', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.deepEqual(resolveSafeAreaEnv('env(keyboard-inset-height)', env), {
    value: null, edge: null, name: 'keyboard-inset-height', fallback: null, known: false,
  });
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height)', env), null);
  assert.equal(resolveSafeAreaLengthPx('calc(env(keyboard-inset-height) + 2px)', env), null);
  assert.equal(resolveSafeAreaEnv('env(keyboard-inset-height, 12px)', env).fallback, '12px');
  assert.equal(resolveSafeAreaLengthPx('env(keyboard-inset-height, 12px)', env), 12);
  assert.equal(resolveSafeAreaLengthPx('calc(env(safe-area-inset-top, 99px) + 1px)', env), 48,
    'a known variable ignores its fallback');
  assert.equal(resolveSafeAreaEnv('16px', env), null, 'non-env text is not an env() call');
  assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-top', env), null, 'unbalanced env() fails closed');
  assert.equal(resolveSafeAreaLengthPx('env("safe-area-inset-top")', env), null, 'quoted name is not a variable');
});

test('M744 resolver: caller evaluator hook (air-style evaluateCalc shape) is honoured', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  const hook = (text, ctx) => evaluateCalc(text, {
    parentFontSize: ctx.parentFontSize,
    rootFontSize: ctx.rootFontSize,
    viewport: { width: 390, height: 844 },
    percentBase: ctx.percentBase,
  });
  assert.equal(resolveSafeAreaLengthPx('max(16px, env(safe-area-inset-top))', env, { evaluateMath: hook }), 47);
  assert.equal(resolveSafeAreaLengthPx('max(16px, env(safe-area-inset-top))', env), 47,
    'built-in fallback evaluator agrees');
  assert.equal(resolveSafeAreaLengthPx('calc(100vw - env(safe-area-inset-left))', env), 390);
});

test('M744 registry: safeAreaValues templates invalidate per-edge (fruit top vs touch-pad bottom)', () => {
  const registry = new EnvDependencyRegistry({
    envState: { width: 390, height: 844, safeAreaInsets: { top: 47, bottom: 0, left: 0, right: 0 } },
  });
  const hud = registry.registerTemplate('fruit-hud', {
    safeAreaValues: { 'padding-top': 'max(16px, env(safe-area-inset-top))' },
  });
  const pad = registry.registerTemplate('touch-pad', {
    safeAreaValues: { bottom: 'max(18px, env(safe-area-inset-bottom))' },
  });
  registry.registerTemplate('tpl-static', {});
  assert.equal(hud.envMask & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
  assert.equal(hud.envMask & ENV_SAFE_AREA_INSET_BOTTOM, 0, 'top-only template must not depend on bottom');
  assert.deepEqual(hud.dependencies, ['safe-area-inset-top']);
  assert.deepEqual(pad.dependencies, ['safe-area-inset-bottom']);
  assert.equal(registry.getTemplate('tpl-static').envMask, 0);

  const bottomOnly = registry.applyEnvChange({ safeAreaInsets: { top: 47, bottom: 20, left: 0, right: 0 } });
  assert.equal(bottomOnly.changedEnvBits, ENV_SAFE_AREA_INSET_BOTTOM);
  assert.deepEqual(bottomOnly.affectedTemplateIds, ['touch-pad']);
  assert.equal(bottomOnly.actions.find((a) => a.templateId === 'fruit-hud').action, 'keep-g0');
  const padAction = bottomOnly.actions.find((a) => a.templateId === 'touch-pad');
  assert.equal(padAction.action, 'relayout');
  assert.match(padAction.reason, /safe-area-inset-bottom/);
  assert.equal(bottomOnly.actions.find((a) => a.templateId === 'tpl-static').action, 'keep-g0');

  const noChange = registry.applyEnvChange({ safeAreaInsets: { top: 47, bottom: 20, left: 0, right: 0 } });
  assert.equal(noChange.changedEnvBits, 0);
  assert.ok(noChange.actions.every((a) => a.action === 'keep-g0'));

  const both = registry.setSafeAreaInsets({ top: 0, bottom: 20, left: 0, right: 0 });
  assert.equal(both.changedEnvBits, ENV_SAFE_AREA_INSET_TOP);
  assert.deepEqual(both.affectedTemplateIds, ['fruit-hud']);
});

test('M744 registry: usesSafeArea / per-edge opts flags and envMask opt-ins', () => {
  const registry = new EnvDependencyRegistry({ envState: { width: 390, height: 844 } });
  const all = registry.registerTemplate('tpl-all', { usesSafeArea: true });
  assert.equal(all.envMask & (ENV_SAFE_AREA_INSET_TOP | ENV_SAFE_AREA_INSET_BOTTOM
    | ENV_SAFE_AREA_INSET_LEFT | ENV_SAFE_AREA_INSET_RIGHT),
  ENV_SAFE_AREA_INSET_TOP | ENV_SAFE_AREA_INSET_BOTTOM | ENV_SAFE_AREA_INSET_LEFT | ENV_SAFE_AREA_INSET_RIGHT);

  const left = registry.registerTemplate('tpl-left', { envMask: ENV_SAFE_AREA_INSET_LEFT });
  assert.deepEqual(left.dependencies, ['safe-area-inset-left']);

  // Rejected patches roll the inset source back too.
  const before = registry.envState.getSafeAreaInset('top');
  assert.throws(() => registry.applyEnvChange({ safeAreaInsets: { top: -1 } }), /safeAreaInsets\.top/);
  assert.equal(registry.envState.getSafeAreaInset('top'), before);
  const recovered = registry.applyEnvChange({ safeAreaInsets: { top: 47 } });
  assert.equal(recovered.changedEnvBits & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
});

test('M789 air-style wiring: evaluateCalc consumes env(safe-area-inset-*) via viewport-env', () => {
  // M744 pinned the pre-wiring boundary (evaluateCalc returned null, the
  // M730/M735 symptom). M789 wired air-style evaluateCalc/resolveLength to
  // the viewport-env inset source, and the Rust value kernel now carries the
  // four safe-area insets in its LengthCtx: desktop (inset 0) keeps the
  // plain 16px length, notched (inset 47) wins the max().
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: NOTCHED });
  assert.deepEqual(evaluateCalc('max(16px, env(safe-area-inset-top))', { viewport: { width: 390, height: 844 } }), { value: 16, unit: 'px' });
  assert.deepEqual(evaluateCalc('max(16px, env(safe-area-inset-top))', { viewport: { width: 390, height: 844, safeAreaInsets: NOTCHED } }), { value: 47, unit: 'px' });
  assert.equal(resolveSafeAreaLengthPx('max(16px, env(safe-area-inset-top))', env), 47);
});

test('M744 regression (r1 P2-1): wx safeArea rect derives through setViewport/applyEnvChange safeArea keys', () => {
  const RECT = { left: 0, right: 390, top: 44, bottom: 834, width: 390, height: 790 };
  const DERIVED = { top: 44, right: 0, bottom: 10, left: 0 };

  // EnvState.setViewport({ safeArea | safe-area }): the value is a wx RECT
  // (window-relative edges), so insets are left/top/windowWidth-right/
  // windowHeight-bottom — never the rect edges verbatim (round-1 bug stored
  // bottom inset 834 / right inset 390 silently).
  const viaVp = createEnvState({ width: 390, height: 844 });
  const vpMask = viaVp.setViewport({ safeArea: RECT });
  assert.deepEqual(getSafeAreaInsets(viaVp), DERIVED);
  assert.equal(vpMask & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
  assert.equal(vpMask & ENV_SAFE_AREA_INSET_BOTTOM, ENV_SAFE_AREA_INSET_BOTTOM);
  assert.equal(vpMask & ENV_SAFE_AREA_INSET_RIGHT, 0, 'derived right inset is 0, not the rect edge 390');
  const viaVpKebab = createEnvState({ width: 390, height: 844 });
  viaVpKebab.setViewport({ 'safe-area': RECT });
  assert.deepEqual(getSafeAreaInsets(viaVpKebab), DERIVED);
  // Bare safeAreaInsets maps stay inset distances by contract.
  const bare = createEnvState({ width: 390, height: 844 });
  bare.setViewport({ safeAreaInsets: RECT });
  assert.deepEqual(getSafeAreaInsets(bare), { top: 44, right: 390, bottom: 834, left: 0 });
  // Geometry + rect in one call derives against the PATCHED window size.
  const resized = createEnvState({ width: 800, height: 600 });
  resized.setViewport({ width: 390, height: 844, safeArea: RECT });
  assert.deepEqual(getSafeAreaInsets(resized), DERIVED);

  // Registry applyEnvChange forms (top-level, kebab, viewport-nested).
  for (const partial of [
    { safeArea: RECT },
    { 'safe-area': RECT },
    { viewport: { safeArea: RECT } },
    { viewport: { 'safe-area': RECT } },
    { safeAreaInsets: { safeArea: RECT } },
    { viewport: { safeAreaInsets: { safeArea: RECT } } },
  ]) {
    const registry = new EnvDependencyRegistry({ envState: { width: 390, height: 844 } });
    const result = registry.applyEnvChange(partial);
    assert.deepEqual(getSafeAreaInsets(registry.envState), DERIVED, JSON.stringify(Object.keys(partial)));
    assert.equal(result.changedEnvBits, ENV_SAFE_AREA_INSET_TOP | ENV_SAFE_AREA_INSET_BOTTOM);
    assert.equal(resolveSafeAreaLengthPx('env(safe-area-inset-bottom)', registry.envState), 10);
  }
  const viaRegistrySetViewport = new EnvDependencyRegistry({ envState: { width: 390, height: 844 } });
  viaRegistrySetViewport.setViewport({ safeArea: RECT });
  assert.deepEqual(getSafeAreaInsets(viaRegistrySetViewport.envState), DERIVED);

  // Geometry + rect in one registry call derives against the patched size.
  const mixed = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  mixed.applyEnvChange({ width: 390, height: 844, safeArea: RECT });
  assert.deepEqual(getSafeAreaInsets(mixed.envState), DERIVED);
  assert.deepEqual([mixed.envState.width, mixed.envState.height], [390, 844]);

  // Rejected inset patch rolls back geometry too (registry capture/restore).
  const guarded = new EnvDependencyRegistry({ envState: { width: 390, height: 844 } });
  assert.throws(() => guarded.applyEnvChange({ width: 999, safeAreaInsets: { top: -1 } }), /safeAreaInsets\.top/);
  assert.equal(guarded.envState.width, 390);
  assert.deepEqual(getSafeAreaInsets(guarded.envState), { top: 0, right: 0, bottom: 0, left: 0 });
});

test('M806 camelCase scanner: safeAreaValues env(safeAreaInsetTop) tracks the top bit like kebab', () => {
  const registry = new EnvDependencyRegistry({
    envState: { width: 390, height: 844, safeAreaInsets: { top: 47, bottom: 0, left: 0, right: 0 } },
  });
  const camel = registry.registerTemplate('camel-hud', {
    safeAreaValues: { paddingTop: 'max(16px, env(safeAreaInsetTop))' },
  });
  const kebab = registry.registerTemplate('kebab-hud', {
    safeAreaValues: { 'padding-top': 'max(16px, env(safe-area-inset-top))' },
  });
  assert.equal(camel.envMask & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
  assert.deepEqual(camel.dependencies, ['safe-area-inset-top']);
  assert.equal(camel.envMask, kebab.envMask, 'camelCase and kebab spellings register the same mask');
  assert.deepEqual(camel.dependencies, kebab.dependencies);

  // snake/upper spelling and env-name-keyed numeric maps register too, while
  // unrelated text stays unregistered (no fabricated dependency).
  const upper = registry.registerTemplate('upper-hud', {
    safeAreaValues: { paddingBottom: 'max(18px, env(SAFE_AREA_INSET_BOTTOM))' },
  });
  assert.equal(upper.envMask & ENV_SAFE_AREA_INSET_BOTTOM, ENV_SAFE_AREA_INSET_BOTTOM);
  const keyed = registry.registerTemplate('keyed-pad', {
    envValues: { safeAreaInsetLeft: 3 },
  });
  assert.equal(keyed.envMask & ENV_SAFE_AREA_INSET_LEFT, ENV_SAFE_AREA_INSET_LEFT);
  const plain = registry.registerTemplate('plain-pad', {
    safeAreaValues: { paddingBottom: '18px' },
  });
  assert.equal(plain.envMask, 0);

  // The camelCase template actually invalidates on a top-only change, and not
  // on a bottom-only change.
  const topOnly = registry.applyEnvChange({ safeAreaInsets: { top: 10, bottom: 0, left: 0, right: 0 } });
  assert.deepEqual(topOnly.affectedTemplateIds, ['camel-hud', 'kebab-hud']);
  const bottomOnly = registry.applyEnvChange({ safeAreaInsets: { top: 10, bottom: 20, left: 0, right: 0 } });
  assert.equal(bottomOnly.changedEnvBits, ENV_SAFE_AREA_INSET_BOTTOM);
  assert.ok(!bottomOnly.affectedTemplateIds.includes('camel-hud'));
});

test('M806 atomicity: rejected EnvState.setViewport inset patch leaves geometry untouched (direct call)', () => {
  const env = createEnvState({
    width: 390, height: 844, rootPx: 16,
    safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
  });
  const before = env.snapshot();
  assert.throws(
    () => env.setViewport({
      width: 999, height: 200, dpr: 2, rootPx: 20, orientation: 'landscape',
      safeAreaInsets: { top: -1 },
    }),
    /safeAreaInsets\.top/,
  );
  // No partial geometry mutation: width/height/dpr/rootPx/orientation and the
  // inset source all keep their pre-call values on the direct EnvState path
  // (previously only the registry capture/restore hid this).
  assert.equal(env.width, before.width);
  assert.equal(env.height, before.height);
  assert.equal(env.dpr, before.dpr);
  assert.equal(env.rootPx, before.rootPx);
  assert.equal(env.orientation, before.orientation);
  assert.deepEqual(getSafeAreaInsets(env), { top: 47, right: 0, bottom: 34, left: 0 });
  assert.equal(env.safeAreaInsetTop, 47);

  // A wx rect wider than the PATCHED window also fails atomically.
  assert.throws(
    () => env.setViewport({ width: 300, height: 844, safeArea: { left: 0, right: 390, top: 44, bottom: 834 } }),
    /safeAreaInsets\.right/,
  );
  assert.equal(env.width, 390);
  assert.deepEqual(getSafeAreaInsets(env), { top: 47, right: 0, bottom: 34, left: 0 });

  // A valid combined patch still applies geometry + insets together.
  const mask = env.setViewport({ width: 800, height: 600, safeAreaInsets: { top: 5, bottom: 34, left: 0, right: 0 } });
  assert.equal(mask & ENV_W, ENV_W);
  assert.equal(mask & ENV_SAFE_AREA_INSET_TOP, ENV_SAFE_AREA_INSET_TOP);
  assert.deepEqual(getSafeAreaInsets(env), { top: 5, right: 0, bottom: 34, left: 0 });
});
