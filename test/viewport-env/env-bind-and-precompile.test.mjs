import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTION_SCHEMA, SEC_ENV_BIND } from '../../tools/compiler/compile-templates.mjs';
import { ENV_BIND_STRIDE as IR_ENV_BIND_STRIDE, SEC_ENV_BIND as IR_SEC_ENV_BIND } from '../../src/ir-loader/format.mjs';
import {
  SEC_ENV_BIND_TYPE,
  ENV_BIND_STRIDE,
  ENV_BIND_FIELDS,
  BIND_FLAGS,
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  createEnvState,
  computeEnvMaskFromMediaQueries,
  evaluateMediaQuery,
  compileMediaQuery,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';

test('SEC_ENV_BIND (0x0001) constants and field order match compiler schema and spec §8.4/§8.5', () => {
  assert.equal(SEC_ENV_BIND, 0x0001);
  assert.equal(SEC_ENV_BIND_TYPE, SEC_ENV_BIND);
  assert.equal(IR_SEC_ENV_BIND, SEC_ENV_BIND);
  assert.equal(IR_ENV_BIND_STRIDE, 32);
  assert.equal(ENV_BIND_STRIDE, 32);
  assert.equal(SECTION_SCHEMA.SEC_ENV_BIND.stride, 32);
  assert.deepEqual(ENV_BIND_FIELDS, [...SECTION_SCHEMA.SEC_ENV_BIND.fields]);
  assert.deepEqual(ENV_BIND_FIELDS, [
    'bindFlags', 'layoutDprBits', 'renderScaleBits', 'viewportWidthBits',
    'viewportHeightBits', 'rootFontPxBits', 'baselineOffBits', 'reserved',
  ]);
  assert.deepEqual(BIND_FLAGS, {
    BIND_LOGIC_DPR: 1,
    BIND_RENDER_SCALE: 2,
    BIND_VIEWPORT_WH: 4,
    BIND_ROOT_FONT_PX: 8,
    STRICT_FONT_PROFILE: 16,
  });
});

test('registerTemplate precompiles once per query and does not re-parse strings on applyEnvChange', () => {
  const registry = new EnvDependencyRegistry({ envState: { width: 600, height: 800 } });
  const queries = ['(max-height: 850px) and (min-width: 400px)', '(hover: none)'];
  registry.registerTemplate('tpl-1', { mediaQueries: queries });

  const entry = registry.templates.get('tpl-1');
  const compiledRefs = entry.compiledQueries.slice();
  const originalMap = Array.prototype.map;
  let parsedStrings = 0;
  const origStringSlice = String.prototype.slice;
  String.prototype.slice = function patchedSlice(...args) {
    parsedStrings += 1;
    return origStringSlice.apply(this, args);
  };
  try {
    registry.applyEnvChange({ height: 900 });
    registry.applyEnvChange({ width: 650 });
    registry.applyEnvChange({ height: 860 });
  } finally {
    String.prototype.slice = origStringSlice;
  }
  assert.equal(parsedStrings, 0, 'applyEnvChange must not slice/parse query strings');
  assert.equal(entry.compiledQueries[0], compiledRefs[0]);
  assert.equal(entry.compiledQueries[1], compiledRefs[1]);
  assert.ok(typeof entry.compiledQueries[0].evaluate === 'function');
  void originalMap;
});

test('computeEnvMaskFromMediaQueries handles complex real-world 9-game media queries', () => {
  const cases = [
    ['(max-height: 720px) and (min-width: 981px)', ENV_H | ENV_W],
    ['(prefers-reduced-motion: reduce)', 1 << 6],
    ['(pointer: coarse), (hover: none)', (1 << 5) | (1 << 4)],
    ['(max-aspect-ratio: 4 / 3)', 1 << 8],
    ['(orientation: portrait)', 1 << 7],
  ];
  for (const [q, expected] of cases) {
    assert.equal(computeEnvMaskFromMediaQueries([q]), expected, q);
  }
  const combined = computeEnvMaskFromMediaQueries(cases.map(([q]) => q));
  assert.equal(combined & ENV_W, ENV_W);
  assert.equal(combined & ENV_H, ENV_H);
  assert.equal(combined & ENV_DPR, 0, 'none of these depend on DPR');
  assert.equal(combined & ENV_ROOT_PX, 0, 'none of these depend on rootPx');
});

test('evaluateMediaQuery boundary: square orientation is landscape per CSS spec', () => {
  const square = createEnvState({ width: 500, height: 500 });
  assert.equal(square.orientation, 'landscape');
  assert.equal(evaluateMediaQuery('(orientation: landscape)', square), true);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', square), false);
  const tall = createEnvState({ width: 499, height: 500 });
  assert.equal(tall.orientation, 'portrait');
  assert.equal(evaluateMediaQuery('(orientation: portrait)', tall), true);
});

test('instance-level actions returned by bindLayoutScheduler expose expected shape', () => {
  const calls = [];
  const mockScheduler = {
    calls,
    viewport: { width: 400, height: 800, dpr: 1, rootPx: 16, initialized: true },
    records: new Map(),
    setViewport(w, h, rootPx, opts) {
      calls.push([w, h, rootPx, opts]);
      this.viewport.width = w;
      this.viewport.height = h;
      this.viewport.rootPx = rootPx;
      return { changed: true, invalidated: 0 };
    },
  };
  const registry = new EnvDependencyRegistry({ envState: { width: 400, height: 800 } });
  registry.registerTemplate('t-width', { mediaQueries: ['(min-width: 600px)'] });
  registry.registerTemplate('t-static', { usesRootPx: false });
  const binding = registry.bindLayoutScheduler(mockScheduler);
  const out = binding.applyEnvChange({ width: 700 });
  assert.deepEqual(out.affectedTemplateIds, ['t-width']);
  assert.equal(out.actions.length, 2);
  for (const a of out.actions) {
    assert.ok('instanceIdOrTemplateId' in a);
    assert.ok(['relayout', 'media-flip', 'keep-g0'].includes(a.action));
    assert.equal(typeof a.reason, 'string');
  }
  assert.equal(calls.at(-1)[0], 700);
});
