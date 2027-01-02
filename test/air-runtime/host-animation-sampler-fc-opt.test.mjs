// ADR-037 (M1240): host-animation-sampler fail-closed zero-fallback pins.
//
// Verifies that provider, keyframes lookup and pause-callback exceptions are
// never swallowed into default/null/identity fallbacks:
//   - `animationStyleOf` failure throws HostAnimationSamplerError with `cause`
//     and never falls back to the visit's `style.animation` shorthand;
//   - `transitionStyleOf` failure throws with `cause` and never falls back to
//     `style.transition` shorthand;
//   - `keyframesOf` failure throws INVALID_KEYFRAMES with `cause`;
//   - `animationPauseEntryOf` failure throws with `cause` (both active and
//     removal paths);
//   - a real executable source mutation re-introducing the old swallow catch
//     re-enables the shorthand fallback (mutation negative), while BASE_SHA
//     documents the pre-cleanup provenance.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const BASE_SHA='60fd7707415d3928815a1e07062d46d5e45c8c6e';

import {
  createHostAnimationSampler,
  isHostAnimationSamplerError,
  HOST_SAMPLER_ERROR,
} from '../../src/air-runtime/host-animation-sampler.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const CORE = instantiate();
const VALUE_CORE_ADAPTER = createValueCoreAdapter({ exports: CORE.exports, memory: CORE.memory });
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = Math.fround(v);
  return u32Scratch[0] >>> 0;
}

function rev3Row(opacity = 1) {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[1] = STYLE_V2_ENUM.display.block;
  row[92] = f32Bits(1);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 0;
  return row;
}

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

const KEYFRAMES = {
  fade: [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ],
};
const keyframesOf = (name) => KEYFRAMES[name] || null;

const SAMPLER_URL = new URL('../../src/air-runtime/host-animation-sampler.mjs', import.meta.url);

async function importSamplerVariant(transform) {
  const baseDir = new URL('./', SAMPLER_URL);
  const src = readFileSync(SAMPLER_URL, 'utf8').replace(/\r\n?/g, '\n');
  const rewritten = src.replace(/from\s+(['"])(\.\.?\/[^'"]+)\1/g, (_m, _q, spec) => (
    `from '${new URL(spec, baseDir).href}'`
  ));
  const mutated = transform(rewritten);
  assert.notEqual(mutated, rewritten, 'source transform must change module source');
  const url = `data:text/javascript;base64,${Buffer.from(mutated, 'utf8').toString('base64')}`;
  return import(url);
}

test('ADR-037 animationStyleOf failure throws typed error with cause and never falls back to shorthand', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  const sentinel = new Error('provider-boom-animation');
  const node = { nodeId: 11, nodeType: 1 };
  try {
    assert.throws(
      () => sampler.sample({
        visits: [{
          node,
          styleRecordV2: rev3Row(1),
          style: { animation: 'fade 1000ms linear both' },
        }],
        tables: emptyTables(),
        timeMs: 250,
        keyframesOf,
        animationStyleOf: () => { throw sentinel; },
        transitions: false,
      }),
      (err) => {
        assert.ok(isHostAnimationSamplerError(err), 'typed HostAnimationSamplerError');
        assert.equal(err.code, HOST_SAMPLER_ERROR.INVALID_INPUT);
        assert.equal(err.cause, sentinel);
        assert.equal(err.visitIndex, 0);
        return true;
      },
    );
    assert.throws(() => sampler.sample(null), (err) => isHostAnimationSamplerError(err));
  } finally {
    sampler.dispose();
  }
});

test('ADR-037 transitionStyleOf failure throws typed error with cause and never falls back to transition shorthand', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  const sentinel = new Error('provider-boom-transition');
  const node = { nodeId: 12, nodeType: 1 };
  try {
    assert.throws(
      () => sampler.sample({
        visits: [{
          node,
          styleRecordV2: rev3Row(1),
          style: { transition: 'opacity 400ms linear' },
        }],
        tables: emptyTables(),
        transitionTimeMs: 100,
        transitionStyleOf: () => { throw sentinel; },
      }),
      (err) => {
        assert.ok(isHostAnimationSamplerError(err), 'typed HostAnimationSamplerError');
        assert.equal(err.code, HOST_SAMPLER_ERROR.INVALID_INPUT);
        assert.equal(err.cause, sentinel);
        return true;
      },
    );
  } finally {
    sampler.dispose();
  }
});

test('ADR-037 keyframesOf lookup and animationPauseEntryOf failures throw typed errors with cause', () => {
  const sampler = createHostAnimationSampler({ core: CORE });
  const lookupError = new Error('keyframes-store-unavailable');
  const pauseError = new Error('pause-registry-corrupt');
  const node = { nodeId: 13, nodeType: 1 };
  try {
    assert.throws(
      () => sampler.sample({
        visits: [{ node, styleRecordV2: rev3Row(1), style: { animation: 'fade 1000ms linear both' } }],
        tables: emptyTables(),
        timeMs: 250,
        keyframesOf: () => { throw lookupError; },
        transitions: false,
      }),
      (err) => {
        assert.ok(isHostAnimationSamplerError(err));
        assert.equal(err.code, HOST_SAMPLER_ERROR.INVALID_KEYFRAMES);
        assert.equal(err.cause, lookupError);
        return true;
      },
    );

    assert.throws(
      () => sampler.sample({
        visits: [{ node, styleRecordV2: rev3Row(1), style: { animation: 'fade 1000ms linear both' } }],
        tables: emptyTables(),
        timeMs: 250,
        keyframesOf,
        animationPauseEntryOf: () => { throw pauseError; },
        transitions: false,
      }),
      (err) => {
        assert.ok(isHostAnimationSamplerError(err));
        assert.equal(err.code, HOST_SAMPLER_ERROR.INVALID_INPUT);
        assert.equal(err.cause, pauseError);
        return true;
      },
    );

    assert.throws(
      () => sampler.sample({
        visits: [{ node, styleRecordV2: rev3Row(1), style: {} }],
        tables: emptyTables(),
        timeMs: 250,
        keyframesOf,
        animationPauseEntryOf: () => { throw pauseError; },
        transitions: false,
      }),
      (err) => {
        assert.ok(isHostAnimationSamplerError(err));
        assert.equal(err.cause, pauseError);
        return true;
      },
    );
  } finally {
    sampler.dispose();
  }
});

test('ADR-037 real source mutation negative: restoring swallow catch re-enables fallback (BASE_SHA provenance)', async () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const mutatedModule = await importSamplerVariant((src) => src.replace(
    /try \{\s*structured = animationStyleOf\(visit\.node, pseudo\);\s*\} catch \(error\) \{[\s\S]*?\n        \}/,
    'try {\n          structured = animationStyleOf(visit.node, pseudo);\n        } catch (_e) {\n          structured = null;\n        }',
  ));
  const mutatedSampler = mutatedModule.createHostAnimationSampler({ core: CORE });
  const sentinel = new Error('mutated-provider-boom');
  const node = { nodeId: 21, nodeType: 1 };
  try {
    const contract = mutatedSampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(1), style: { animation: 'fade 1000ms linear both' } }],
      tables: emptyTables(),
      timeMs: 0,
      keyframesOf,
      animationStyleOf: () => { throw sentinel; },
      transitions: false,
    });
    assert.equal(contract.active, true, 'mutated swallow-catch sampler silently continues');
    assert.ok(contract.rowOf(node), 'mutated swallow-catch sampler serves shorthand fallback row');
    assert.equal(contract.stats.sampledRows, 1);
  } finally {
    mutatedSampler.dispose();
  }
});
