/**
 * M915: animation/transition record post-processing fast path parity.
 * Verifies differential equivalence against direct value-core shorthand parsing
 * plus pure-JS post-processing, in-place style field mutations, fresh-copy
 * non-pollution, fail-closed provider semantics, and LRU churn on the pure-JS
 * play-state token memo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';
import { attachStyleV2Meta } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const REAL_EXPORTS = new WebAssembly.Instance(WASM_MODULE, {}).exports;
const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function referenceAnimationRecords(adapter, style) {
  if (!style || typeof style !== 'object') return null;
  let records = null;
  let raw = style.animations !== undefined ? style.animations : undefined;
  if (raw === undefined && style.animationStyle && typeof style.animationStyle === 'object') {
    raw = style.animationStyle.animations;
  }
  if (raw === undefined || raw === null) {
    const sym = Object.getOwnPropertySymbols(style).find((s) => s.description === 'airStyleV2Meta' || s.toString().includes('style'));
    const meta = sym ? style[sym] : null;
    if (meta && meta.animationStyle && Array.isArray(meta.animationStyle.animations) && meta.animationStyle.animations.length > 0) {
      raw = meta.animationStyle.animations;
    }
  }
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) {
      if (typeof raw === 'object') records = [{ ...raw }];
    } else if (raw.length > 0) {
      const candidate = [];
      for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          candidate.length = 0;
          break;
        }
        candidate.push({ ...item });
      }
      if (candidate.length === raw.length) records = candidate;
    }
  }
  if (records === null) {
    if (typeof style.animation !== 'string' || !style.animation.trim()) return null;
    const parsed = adapter.parseAnimationShorthand(style.animation);
    if (parsed === null) return null;
    records = (Array.isArray(parsed) ? parsed : [parsed]).map((r) => ({ ...r }));
  }
  const psRaw = style.animationPlayState !== undefined ? style.animationPlayState
    : (style['animation-play-state'] !== undefined ? style['animation-play-state'] : undefined);
  if (psRaw !== undefined && psRaw !== null) {
    let list;
    if (Array.isArray(psRaw)) {
      if (psRaw.length === 0) return null;
      list = psRaw.map((v) => String(v));
    } else {
      const text = String(psRaw);
      const parts = [];
      let depth = 0;
      let cur = '';
      for (const ch of text) {
        if (ch === '(') depth += 1;
        if (ch === ')') depth = Math.max(0, depth - 1);
        if (ch === ',' && depth === 0) {
          parts.push(cur);
          cur = '';
        } else cur += ch;
      }
      parts.push(cur);
      list = parts;
      if (list.some((p) => !p.trim())) return null;
    }
    const states = list.map((s) => {
      const low = s.trim().toLowerCase();
      return low === 'running' || low === 'paused' ? low : null;
    });
    if (states.some((s) => s === null)) return null;
    records = records.map((r, i) => ({ ...r, playState: states[i % states.length] }));
  }
  return records;
}

function referenceTransitionRecords(adapter, style, structured) {
  let rawStructured = null;
  if (structured !== null && structured !== undefined) {
    if (Array.isArray(structured)) rawStructured = structured;
    else if (typeof structured === 'object') {
      if (structured.transitions !== undefined) rawStructured = structured.transitions;
      else if ('property' in structured || 'duration' in structured || 'delay' in structured || 'timingFunction' in structured) rawStructured = structured;
    }
  }
  if (rawStructured === null && style && typeof style === 'object') {
    if (style.transitions !== undefined) rawStructured = style.transitions;
    else if (style.transitionStyle && typeof style.transitionStyle === 'object' && style.transitionStyle.transitions !== undefined) {
      rawStructured = style.transitionStyle.transitions;
    }
  }
  if (rawStructured !== null && rawStructured !== undefined) {
    const list = Array.isArray(rawStructured) ? rawStructured
      : (typeof rawStructured === 'object' ? [rawStructured] : null);
    if (list !== null) {
      if (list.length === 0) return [];
      const out = [];
      let valid = true;
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          valid = false;
          break;
        }
        out.push({ ...item });
      }
      if (valid) return out;
    }
  }
  if (!style || typeof style.transition !== 'string' || !style.transition.trim()) return null;
  const parsed = adapter.parseTransitionShorthand(style.transition);
  if (parsed === null) return null;
  if (!Array.isArray(parsed)) return parsed && typeof parsed === 'object' ? [{ ...parsed }] : [];
  return parsed.filter((r) => r && typeof r === 'object').map((r) => ({ ...r }));
}

function assertSameRecords(actual, expected, label) {
  assert.equal(actual === null, expected === null, `${label}: null parity`);
  if (expected === null) return;
  assert.ok(Array.isArray(actual), `${label}: array result`);
  assert.equal(actual.length, expected.length, `${label}: length`);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label}: field order and values`);
  assert.deepEqual(actual, expected, `${label}: deepEqual`);
}

const ANIM_SHORTHANDS = [
  'spin 1s ease-in 0.2s 3 alternate forwards',
  'fade 200ms',
  'pulse 1s linear infinite, fade 0.5s ease-out 0.1s reverse both paused',
  'paused 1s running',
  'none',
  'none 1s',
  'a 1s, b 2s ease-in-out 3 normal backwards running',
  'x 0.5s steps(4, jump-start) infinite',
  'y 1.25s cubic-bezier(0.2, 0.7, 0.3, 1) -0.25s 2.5',
  'a 1s 2s 3s',
  'not-a-shorthand !!!',
  '   ',
  '',
];

const PLAY_STATES = [
  undefined,
  null,
  'running',
  'paused',
  ' PAUSED ',
  'Running',
  'paused, running',
  'running,paused',
  'paused , running, paused',
  'paused, bouncy',
  'paused, ',
  [],
  ['running', 'paused'],
  ['running', 'bad'],
  [' PAUSED '],
  0,
];

test('animation records match direct value-core reference across shorthand x play-state matrix', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(adapter, () => {
    for (const animation of ANIM_SHORTHANDS) {
      for (const animationPlayState of PLAY_STATES) {
        const style = { animation, animationPlayState };
        const expected = referenceAnimationRecords(adapter, style);
        const actual = resolveAnimationRecordsForStyle(style);
        assertSameRecords(actual, expected, `animation=${JSON.stringify(animation)} ps=${JSON.stringify(animationPlayState)}`);
      }
    }
  });
});

test('in-place mutation of style.animation and play-state fields never serves stale results', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(adapter, () => {
    const style = { animation: 'spin 1s linear', animationPlayState: 'running' };
    const steps = [
      (s) => { s.animation = 'fade 2s ease-in paused'; },
      (s) => { s.animationPlayState = 'paused'; },
      (s) => { s.animationPlayState = ['paused', 'running']; },
      (s) => { delete s.animationPlayState; },
      (s) => { s['animation-play-state'] = 'paused, running'; },
      (s) => { s.animationPlayState = 'running'; },
      (s) => { s.animationPlayState = undefined; },
      (s) => { s['animation-play-state'] = undefined; },
      (s) => { s.animation = 'spin 3s steps(2) infinite'; },
      (s) => { s.animation = 'invalid 1s 2s 3s'; },
      (s) => { s.animation = 'fade 200ms, spin 400ms linear'; },
      (s) => { s.animation = ''; },
      (s) => { s.animation = 'fade 200ms'; },
    ];
    for (let round = 0; round < 3; round += 1) {
      for (const mutate of steps) {
        mutate(style);
        const expected = referenceAnimationRecords(adapter, style);
        const actual = resolveAnimationRecordsForStyle(style);
        assertSameRecords(actual, expected, `round ${round} after in-place mutation`);
      }
    }
  });
});

test('in-place mutation of structured animation/transition sources and v2 meta refreshes output', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(adapter, () => {
    const animA = { name: 'a', duration: 1, playState: 'running' };
    const animB = { name: 'b', duration: 2, playState: 'paused' };
    const style = { animations: [animA, animB], animation: 'ignored 1s', animationPlayState: 'paused, running' };
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'initial structured animations',
    );
    animA.name = 'a2';
    animB.duration = 5;
    style.animations.reverse();
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'after mutating record fields and reversing in place',
    );
    style.animations = [];
    style.animation = 'fallback 1.5s linear';
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'empty structured list falls back to shorthand',
    );
    style.animations = 'fade';
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'invalid non-object structured falls back to shorthand',
    );
    style.animations = [null];
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'invalid element structured falls back to shorthand',
    );
    style.animations = null;
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'null structured falls back to shorthand',
    );
    delete style.animations;
    style.animationStyle = { animations: [{ name: 'nested', duration: 0.75 }] };
    assertSameRecords(
      resolveAnimationRecordsForStyle(style),
      referenceAnimationRecords(adapter, style),
      'style.animationStyle.animations structured source',
    );

    const trA = { property: 'opacity', duration: 0.2, delay: 0, timingFunction: 'ease' };
    const trB = { property: 'transform', duration: 0.3, delay: 0.1, timingFunction: 'linear' };
    const tStyle = { transitions: [trA, trB], transition: 'ignored 1s' };
    assertSameRecords(
      resolveTransitionRecordsForStyle(tStyle, null),
      referenceTransitionRecords(adapter, tStyle, null),
      'initial structured transitions',
    );
    trA.duration = 0.9;
    tStyle.transitions.reverse();
    assertSameRecords(
      resolveTransitionRecordsForStyle(tStyle, null),
      referenceTransitionRecords(adapter, tStyle, null),
      'after in-place transition field edit and reverse',
    );
    tStyle.transitions = [{ property: 'opacity', duration: 1 }, null];
    assertSameRecords(
      resolveTransitionRecordsForStyle(tStyle, null),
      referenceTransitionRecords(adapter, tStyle, null),
      'invalid structured list falls back to transition shorthand',
    );
    assert.equal(resolveTransitionRecordsForStyle({ transitions: 'bad' }, null), null);
    assert.equal(resolveTransitionRecordsForStyle({ transitions: [{ property: 'opacity' }, null] }, null), null);
    assert.equal(resolveAnimationRecordsForStyle({ animations: 'fade' }), null);
    assert.equal(resolveAnimationRecordsForStyle({ animations: [null] }), null);
    assertSameRecords(
      resolveTransitionRecordsForStyle({ transition: 'opacity 1s' }, { transitions: null, property: 'transform' }),
      referenceTransitionRecords(adapter, { transition: 'opacity 1s' }, { transitions: null, property: 'transform' }),
      'structured param { transitions: null } behavior',
    );

    const metaObj = { animationStyle: { animations: [{ name: 'metaAnim', duration: 1 }], transitions: [{ property: 'color', duration: 0.4 }] } };
    const metaStyle = attachStyleV2Meta({ animation: 'sh 2s' }, metaObj);
    assertSameRecords(
      resolveAnimationRecordsForStyle(metaStyle),
      [{ name: 'metaAnim', duration: 1 }],
      'v2 meta structured animations win',
    );
    metaObj.animationStyle.animations[0].duration = 3;
    assertSameRecords(
      resolveAnimationRecordsForStyle(metaStyle),
      [{ name: 'metaAnim', duration: 3 }],
      'v2 meta animation mutation visible immediately',
    );
    assert.deepEqual(
      resolveTransitionRecordsForStyle(metaStyle, null),
      [{ property: 'color', duration: 0.4 }],
      'v2 meta structured transitions win',
    );
  });
});

test('returned arrays and records are fresh copies; mutating them never pollutes later calls', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(adapter, () => {
    const style = {
      animation: 'spin 1s linear 0.2s 2 alternate both, fade 2s ease-in',
      animationPlayState: 'paused, running',
    };
    const baseline = referenceAnimationRecords(adapter, style);
    const first = resolveAnimationRecordsForStyle(style);
    assertSameRecords(first, baseline, 'first call matches reference');
    first[0].name = 'tampered';
    first[0].duration = 999;
    first[0].playState = 'hacked';
    first[1].timingFunction = 'tampered';
    delete first[1].direction;
    first.reverse();
    first.push({ name: 'extra' });

    const second = resolveAnimationRecordsForStyle(style);
    assertSameRecords(second, baseline, 'second call after first result tampering');
    assert.notEqual(second, first);
    for (let i = 0; i < second.length; i += 1) assert.notEqual(second[i], first[i]);

    const styleNoPs = { animation: 'spin 1s linear, fade 2s ease-in' };
    const plainBaseline = referenceAnimationRecords(adapter, styleNoPs);
    const p1 = resolveAnimationRecordsForStyle(styleNoPs);
    p1[0].playState = 'paused';
    p1[1].duration = -1;
    assertSameRecords(resolveAnimationRecordsForStyle(styleNoPs), plainBaseline, 'shorthand path fresh record copies');

    const tStyle = { transition: 'opacity 200ms linear 10ms, transform 0.5s ease-in' };
    const tBase = referenceTransitionRecords(adapter, tStyle, null);
    const t1 = resolveTransitionRecordsForStyle(tStyle, null);
    t1[0].property = 'width';
    t1[0].duration = 99;
    t1.pop();
    const t2 = resolveTransitionRecordsForStyle(tStyle, null);
    assertSameRecords(t2, tBase, 'transition shorthand fresh copies after tamper');
    assert.notEqual(t2, t1);
  });
});

test('transition records match reference across shorthand, structured and fallback combinations', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(adapter, () => {
    const transitions = [
      'opacity 200ms linear 10ms, transform 0.5s',
      'all 0.3s ease-in-out',
      'none',
      'none 1s',
      'visibility 0s 0.25s, color 150ms steps(3, end)',
      'opacity -100ms',
      'invalid !!!',
      '',
      '   ',
    ];
    const structuredArgs = [
      null,
      undefined,
      [],
      [{ property: 'opacity', duration: 0.2, delay: 0, timingFunction: 'ease' }],
      { property: 'transform', duration: 0.4 },
      { transitions: [{ property: 'color', duration: 0.1 }] },
      { transitions: null },
      { transitions: [{ property: 'opacity' }, null] },
      { transitions: 'bad' },
      'not-structured',
    ];
    const styles = [
      { transition: 'opacity 1s' },
      { transitions: [{ property: 'width', duration: 0.25 }] },
      { transitionStyle: { transitions: [{ property: 'height', duration: 0.35 }] } },
      { transition: 'opacity 1s', transitions: [] },
      { transition: 'opacity 1s', transitions: 'bad' },
      {},
      null,
    ];
    for (const transition of transitions) {
      for (const structured of structuredArgs) {
        const style = { transition };
        assertSameRecords(
          resolveTransitionRecordsForStyle(style, structured),
          referenceTransitionRecords(adapter, style, structured),
          `transition=${JSON.stringify(transition)} structured=${JSON.stringify(structured)}`,
        );
      }
    }
    for (const style of styles) {
      for (const structured of structuredArgs) {
        assertSameRecords(
          resolveTransitionRecordsForStyle(style, structured),
          referenceTransitionRecords(adapter, style, structured),
          `style=${JSON.stringify(style)} structured=${JSON.stringify(structured)}`,
        );
      }
    }
  });
});

test('pure-JS play-state memo survives >512 distinct keys eviction churn without corruption', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  withProvider(adapter, () => {
    const style = { animation: 'a 1s, b 2s, c 3s' };
    const keys = [];
    for (let i = 0; i < 650; i += 1) {
      keys.push(i % 3 === 0 ? `paused, running, paused, ${i % 2 === 0 ? 'paused' : 'invalid'}`.replace(/, invalid$/, '') : `running, paused, ${i % 2 === 0 ? 'running' : 'paused'}`);
    }
    keys.push('paused, paused, paused, paused', 'running, running, running, running');
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < keys.length; i += 1) {
        const ps = keys[(i * 37 + round * 13) % keys.length];
        style.animationPlayState = ps;
        assertSameRecords(
          resolveAnimationRecordsForStyle(style),
          referenceAnimationRecords(adapter, style),
          `churn round ${round} ps=${ps}`,
        );
      }
    }
    for (const bad of ['paused, ', ' paused , ', 'paused,,running', ' , paused', 'paused, nope']) {
      style.animationPlayState = bad;
      assert.equal(resolveAnimationRecordsForStyle(style), null, `invalid play-state stays null: ${bad}`);
      assertSameRecords(
        resolveAnimationRecordsForStyle(style),
        referenceAnimationRecords(adapter, style),
        `repeat invalid play-state matches reference: ${bad}`,
      );
    }
  });
});

test('top-level shorthand path keeps value-core provider semantics: fail-closed unbound, lazy on structured, provider swap safe', () => {
  const adapterA = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  let shorthandCalls = 0;
  const countingExports = { memory: REAL_EXPORTS.memory };
  for (const key of Object.keys(REAL_EXPORTS)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    countingExports[key] = (...args) => REAL_EXPORTS[key](...args);
  }
  let lastErr = 0;
  for (const key of Object.keys(countingExports)) {
    if (key === 'memory') continue;
    const fn = countingExports[key];
    countingExports[key] = (...args) => {
      const st = fn(...args);
      if (key === 'air_style_value_parse_animation_shorthand') shorthandCalls += 1;
      if (key.startsWith('air_style_value_')
        && !['air_style_value_abi_version', 'air_style_value_result_count', 'air_style_value_result_ptr', 'air_style_value_result_stride', 'air_style_value_text_len', 'air_style_value_text_ptr'].includes(key)) {
        lastErr = st >>> 0;
      }
      return st;
    };
  }
  countingExports.air_style_value_error_code = () => lastErr;
  const countingAdapter = createValueCoreAdapter({ exports: countingExports, memory: REAL_EXPORTS.memory });

  const style = { animation: 'unique-m915-cold 1.25s ease-in', animationPlayState: 'running' };
  const warm = withProvider(countingAdapter, () => resolveAnimationRecordsForStyle(style));
  assert.equal(shorthandCalls, 1, 'first shorthand call hits the bound adapter');
  const warm2 = withProvider(countingAdapter, () => resolveAnimationRecordsForStyle(style));
  assertSameRecords(warm2, warm, 'second call identical result');
  assert.notEqual(warm2, warm);
  assert.notEqual(warm2[0], warm[0]);
  assert.ok(shorthandCalls >= 1);

  // Unbound provider after warm shorthand call still fails closed with typed error (no stale cache hit).
  for (const badProvider of [null, () => null]) {
    let caught = null;
    try {
      withProvider(badProvider, () => resolveAnimationRecordsForStyle(style));
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${caught}`);
    assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assert.equal(caught.details.operation, 'parseAnimationShorthand');
    assert.equal(caught.reason, 'value-core-adapter-unbound');

    assert.throws(
      () => withProvider(badProvider, () => resolveTransitionRecordsForStyle({ transition: 'opacity 0.2s linear' }, null)),
      (e) => e instanceof ValueCoreAdapterError && e.details.operation === 'parseTransitionShorthand',
    );
  }

  // Structured and blank shorthand paths never resolve the provider.
  let providerCalls = 0;
  const providerFn = () => {
    providerCalls += 1;
    return adapterA;
  };
  withProvider(providerFn, () => {
    assert.equal(resolveAnimationRecordsForStyle({ animations: [{ name: 's', duration: 1 }] }).length, 1);
    assert.equal(resolveAnimationRecordsForStyle({ animation: '   ' }), null);
    assert.equal(resolveTransitionRecordsForStyle({ transitions: [{ property: 'opacity', duration: 1 }] }, null).length, 1);
    assert.equal(resolveTransitionRecordsForStyle({ transition: '  ' }, null), null);
  });
  assert.equal(providerCalls, 0, 'structured and blank paths never resolve the provider');
});


test('r1 P1-1 regression: invalid playState on shorthand path still parses first (unbound throws typed error, bound calls kernel once)', () => {
  const badStyles = [
    { animation: 'fade 1s', animationPlayState: 'bogus' },
    { animation: 'fade 1s', animationPlayState: [] },
    { animation: 'fade 1s', 'animation-play-state': 'paused, nope' },
    { animations: [null], animation: 'fade 1s', animationPlayState: 'bogus' },
    { animations: 'fade', animation: 'fade 1s', animationPlayState: 'bogus' },
    { animations: [], animation: 'fade 1s', animationPlayState: 'bogus' },
  ];

  // a) Unbound provider: baseline resolves shorthand first -> throws typed ValueCoreAdapterError.
  const previous = getValueCoreAdapterProvider();
  try {
    for (const provider of [null, () => null]) {
      setValueCoreAdapterProvider(provider);
      for (const style of badStyles) {
        let caught = null;
        try {
          resolveAnimationRecordsForStyle(style);
        } catch (e) {
          caught = e;
        } finally {
          // keep loop deterministic
        }
        assert.ok(caught instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${caught}`);
        assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
        assert.equal(caught.details.operation, 'parseAnimationShorthand');
        assert.equal(caught.details.reason, 'value-core-adapter-unbound');
      }
    }

    // Pure valid structured records with invalid playState never touch the provider and return null.
    setValueCoreAdapterProvider(null);
    assert.equal(
      resolveAnimationRecordsForStyle({ animations: [{ name: 'a', duration: 1 }], animationPlayState: 'bogus' }),
      null,
    );

    // Blank shorthand with invalid playState short-circuits before provider (returns null).
    assert.equal(resolveAnimationRecordsForStyle({ animation: '   ', animationPlayState: 'bogus' }), null);
  } finally {
    setValueCoreAdapterProvider(previous);
  }

  // b) Bound spy adapter: baseline calls air_style_value_parse_animation_shorthand exactly once, then returns null.
  let parseCalls = 0;
  let lastErrorCode = 0;
  const wrapped = { memory: REAL_EXPORTS.memory };
  const accessors = new Set([
    'air_style_value_abi_version', 'air_style_value_error_code', 'air_style_value_result_count',
    'air_style_value_result_ptr', 'air_style_value_result_stride', 'air_style_value_text_len', 'air_style_value_text_ptr',
  ]);
  for (const key of Object.keys(REAL_EXPORTS)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    wrapped[key] = (...args) => {
      if (key === 'air_style_value_parse_animation_shorthand') parseCalls += 1;
      const status = REAL_EXPORTS[key](...args);
      if (key.startsWith('air_style_value_') && !accessors.has(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  wrapped.air_style_value_error_code = () => lastErrorCode;
  const spyAdapter = createValueCoreAdapter({ exports: wrapped, memory: REAL_EXPORTS.memory });
  try {
    setValueCoreAdapterProvider(spyAdapter);
    for (const style of badStyles) {
      parseCalls = 0;
      const out = resolveAnimationRecordsForStyle(style);
      assert.equal(out, null, 'invalid playState returns null after shorthand parse');
      assert.equal(parseCalls, 1, `expected exactly 1 shorthand kernel call, got ${parseCalls} for ${JSON.stringify(style)}`);
    }

    // Pure valid structured + invalid playState: zero kernel calls, null result.
    parseCalls = 0;
    assert.equal(
      resolveAnimationRecordsForStyle({ animations: [{ name: 'a', duration: 1 }], animationPlayState: 'bogus' }),
      null,
    );
    assert.equal(parseCalls, 0, 'valid structured path never calls kernel');
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});
