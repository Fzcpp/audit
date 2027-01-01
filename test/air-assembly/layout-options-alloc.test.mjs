// M754: hot-path allocation reduction in layout-options.mjs.
//
// Pins the behavior preserved by the per-node temporary-allocation cleanups:
//   - `createResolverLayoutHooks.getGridStyle` only builds the lazy calc
//     context (closure + option object) when the structured record actually
//     contains a calc track (directly or nested in minmax / fit-content /
//     repeat, in any of the four track lists); plain length/fr records adapt
//     through `adaptGridStyleRecord(structured)` with a null context.
//   - The per-call validation cache uses a shared miss sentinel instead of a
//     fresh `{ hit, entry }` wrapper per hook call; hits, misses, null and
//     undefined entries and resolver-owned cache records keep their lookup
//     and revalidation counts.
//   - `buildLayoutCallContext` falls back to a shared frozen empty options
//     object (no `{}` per call) when `userLayoutOptions` is not a plain
//     object, without mutating or leaking it.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  adaptGridStyleRecord,
  buildLayoutCallContext,
  createResolverLayoutHooks,
  serializeGridTrack,
} from '../../src/air-assembly/layout-options.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const wasmBytes = fs.readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
const priorValueProvider = getValueCoreAdapterProvider();

after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

const VP = { width: 400, height: 300 };
const NODE_A = { nodeType: 1, tagName: 'DIV' };
const NODE_B = { nodeType: 1, tagName: 'SPAN' };

const calcTrack = (expression) => ({ type: 'length', value: 0, unit: 'calc', expression });

function withRealValueAdapter(run) {
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory }));
  try {
    return run();
  } finally {
    setValueCoreAdapterProvider(priorValueProvider);
  }
}

function gridHooksFor(structured, resolverExtras = {}) {
  const resolver = {
    _lookupSideEntry: () => ({ fontSize: 16 }),
    getGridStyle: () => structured,
    ...resolverExtras,
  };
  return createResolverLayoutHooks(resolver, { viewport: VP });
}

// ---------------------------------------------------------------------------
// adaptGridStyleRecord: no-calc records do not need a context; calc records
// still evaluate through the lazy hook context.
// ---------------------------------------------------------------------------

test('M754 getGridStyle: plain structured record adapts identically to adaptGridStyleRecord without a context', () => {
  const structured = {
    templateColumns: [{ type: 'length', value: 40, unit: 'px' }, { type: 'fr', value: 1 }],
    templateRows: [{ type: 'auto' }],
    autoColumns: [{ type: 'length', value: 2, unit: 'ch' }],
    autoRows: [{ type: 'min-content' }, { type: 'max-content' }],
    columnGap: 6,
    rowGap: 3,
    justifyItems: 'center',
  };
  const snapshot = JSON.parse(JSON.stringify(structured));

  const hooks = gridHooksFor(structured);
  const adapted = hooks.getGridStyle(NODE_A, VP);
  const direct = adaptGridStyleRecord(structured);
  assert.deepEqual(adapted, direct);
  assert.deepEqual(adapted, {
    gridTemplateColumns: '40px 1fr',
    gridTemplateRows: 'auto',
    gridAutoColumns: '2ch',
    gridAutoRows: 'min-content max-content',
    columnGap: 6,
    rowGap: 3,
    justifyItems: 'center',
  });
  assert.deepEqual(structured, snapshot, 'structured record must not be mutated');
  assert.equal(hooks.getGridStyle(NODE_B, VP), adapted, 'adapted record cached by structured identity');
});

test('M754 getGridStyle: calc tracks in any track list still get the lazy calc context', () => {
  withRealValueAdapter(() => {
    const calcContext = () => ({ parentFontSize: 16, rootFontSize: 16, viewport: VP });
    const cases = [
      {
        label: 'templateColumns',
        structured: {
          templateColumns: [
            { type: 'minmax', min: { type: 'length', value: 10, unit: 'px' }, max: calcTrack('calc(10px + 5px)') },
            { type: 'fit-content', value: calcTrack('calc(2px * 3)') },
            { type: 'repeat', count: 2, tracks: [calcTrack('calc(1px + 2px)'), { type: 'fr', value: 1 }] },
          ],
          templateRows: [{ type: 'length', value: 20, unit: 'px' }],
          columnGap: 4,
        },
      },
      {
        label: 'templateRows',
        structured: {
          templateColumns: [{ type: 'fr', value: 1 }],
          templateRows: [{ type: 'length', value: 0, unit: 'calc', expression: 'calc(8px + 2px)' }],
        },
      },
      {
        label: 'autoColumns',
        structured: {
          templateColumns: [],
          templateRows: [],
          autoColumns: [{ type: 'length', value: 0, unit: 'calc', expression: 'calc(3px * 4)' }],
        },
      },
      {
        label: 'autoRows (nested in repeat)',
        structured: {
          templateColumns: [{ type: 'fr', value: 1 }],
          templateRows: [],
          autoRows: [{ type: 'repeat', count: 2, tracks: [calcTrack('calc(12px + 3px)')] }],
        },
      },
    ];
    for (const { label, structured } of cases) {
      const hooks = gridHooksFor(structured);
      const adapted = hooks.getGridStyle(NODE_A, VP);
      const direct = adaptGridStyleRecord(structured, { getCalcContext: calcContext });
      assert.deepEqual(adapted, direct, `${label}: hook path must match direct adaptation with context`);
    }
    // Spot-check that the kernel actually evaluated the calc tracks.
    const first = gridHooksFor(cases[0].structured).getGridStyle(NODE_A, VP);
    assert.equal(first.gridTemplateColumns, 'minmax(10px, 15px) fit-content(6px) repeat(2, 3px 1fr)');
    const rows = gridHooksFor(cases[1].structured).getGridStyle(NODE_A, VP);
    assert.equal(rows.gridTemplateRows, '10px');
    const autoCols = gridHooksFor(cases[2].structured).getGridStyle(NODE_A, VP);
    assert.equal(autoCols.gridAutoColumns, '12px');
    const autoRows = gridHooksFor(cases[3].structured).getGridStyle(NODE_A, VP);
    assert.equal(autoRows.gridAutoRows, 'repeat(2, 15px)');
  });
});

test('M754 getGridStyle: malformed structured records degrade the same on the calc-scan and direct paths', () => {
  withRealValueAdapter(() => {
    const calcContext = () => ({ parentFontSize: 16, rootFontSize: 16, viewport: VP });
    const records = [
      { templateColumns: [null, 5, 'auto', { type: 'bogus' }] },
      { templateColumns: [calcTrack('calc(50% + 5px)')] },
      { templateColumns: [calcTrack('')] },
      {
        templateColumns: [{ type: 'minmax', min: null, max: calcTrack('calc(4px + 4px)') }],
        templateRows: [{ type: 'fit-content', value: { type: 'fr', value: 1 } }],
        autoRows: [{ type: 'repeat', count: 1, tracks: 'not-an-array' }],
      },
      {
        templateColumns: [{ type: 'minmax', min: { type: 'fr', value: 1 }, max: { type: 'length', value: 0, unit: 'calc' } }],
        autoColumns: [{ type: 'repeat', count: 'auto-fill', tracks: [calcTrack('calc(2px + 2px)')] }],
      },
    ];
    for (const structured of records) {
      const snapshot = JSON.stringify(structured);
      const viaHook = gridHooksFor(structured).getGridStyle(NODE_A, VP);
      const viaDirect = adaptGridStyleRecord(structured, { getCalcContext: calcContext });
      assert.deepEqual(viaHook, viaDirect, `equivalence for ${snapshot}`);
      assert.equal(JSON.stringify(structured), snapshot, 'structured record must not be mutated');
    }
    // A calc track nested in an invalid `repeat` body still degrades to auto.
    assert.equal(
      serializeGridTrack(calcTrack('calc(4px + 4px)'), { getCalcContext: calcContext }),
      '8px',
    );
  });
});

// ---------------------------------------------------------------------------
// Validation cache: sentinel miss handling keeps lookup/revalidation counts.
// ---------------------------------------------------------------------------

function countingResolver(entryFactory, extras = {}) {
  const state = { lookups: 0, resolves: 0 };
  const resolver = {
    _lookupSideEntry: () => {
      state.lookups += 1;
      return entryFactory();
    },
    resolveNode: () => {
      state.resolves += 1;
      return null;
    },
    ...extras,
  };
  return { state, resolver };
}

test('M754 validation cache: one side-entry lookup per node per layout pass, including empty entries', () => {
  const entry = {
    effective: new Map([
      ['aspect-ratio', '3 / 4'],
      ['align-self', 'center'],
      ['order', '2'],
      ['vertical-align', 'middle'],
      ['text-overflow', 'ellipsis'],
    ]),
  };
  const { state, resolver } = countingResolver(() => entry);
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const ctx = buildLayoutCallContext({ viewport: VP }, hooks);

  assert.equal(ctx.getAspectRatio(NODE_A), '3 / 4');
  assert.deepEqual(ctx.getFlexStyle(NODE_A), { alignSelf: 'center', order: 2 });
  assert.equal(ctx.getAlignSelf(NODE_A), 'center');
  assert.equal(ctx.getFlexOrder(NODE_A), 2);
  assert.equal(ctx.getVerticalAlign(NODE_A), 'middle');
  assert.equal(ctx.getTextOverflow(NODE_A), 'ellipsis');
  assert.equal(state.lookups, 1, 'same node reuses the cached side entry across hook calls');

  assert.equal(ctx.getAspectRatio(NODE_B), '3 / 4');
  assert.equal(state.lookups, 2, 'a different node performs its own lookup');
  assert.equal(state.resolves, 0, 'fake entries without resolver freshness metadata are not revalidated');

  // A fresh pass gets its own validation token and looks the entry up again.
  const ctx2 = buildLayoutCallContext({ viewport: VP }, hooks);
  assert.equal(ctx2.getAspectRatio(NODE_A), '3 / 4');
  assert.equal(state.lookups, 3);

  // Direct hook callers (no token) keep looking the entry up per call.
  assert.equal(hooks.getAspectRatio(NODE_A, VP), '3 / 4');
  assert.equal(hooks.getAspectRatio(NODE_A, VP), '3 / 4');
  assert.equal(state.lookups, 5);
});

test('M754 validation cache: null and undefined side entries are cached hits, not repeated misses', () => {
  for (const missing of [null, undefined]) {
    const { state, resolver } = countingResolver(() => missing);
    const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
    const ctx = buildLayoutCallContext({ viewport: VP }, hooks);

    assert.equal(ctx.getAspectRatio(NODE_A), undefined);
    // Missing element entry: initial lookup + post-resolve lookup, then cached.
    assert.equal(state.lookups, 2, `missing entry ${String(missing)} refreshed once`);
    assert.equal(state.resolves, 1);
    assert.equal(ctx.getFlexStyle(NODE_A), undefined);
    assert.equal(ctx.getAlignSelf(NODE_A), undefined);
    assert.equal(ctx.getTextOverflow(NODE_A), undefined);
    assert.equal(ctx.getAspectRatio(NODE_A), undefined);
    assert.equal(state.lookups, 2, `missing entry ${String(missing)} cached across hook calls`);
    assert.equal(state.resolves, 1);
    assert.equal(ctx.getAspectRatio(NODE_B), undefined);
    assert.equal(state.lookups, 4);
  }
});

test('M754 validation cache: resolver-owned records revalidate once per pass, direct calls per call', () => {
  const makeRecord = () => ({
    dirty: true,
    effective: new Map([['aspect-ratio', '3 / 4'], ['order', '4']]),
  });
  const { state, resolver } = countingResolver(makeRecord);
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });

  const ctx = buildLayoutCallContext({ viewport: VP }, hooks);
  assert.equal(ctx.getAspectRatio(NODE_A), '3 / 4');
  assert.equal(ctx.getFlexOrder(NODE_A), 4);
  assert.equal(state.lookups, 2, 'lookup + post-revalidate lookup once per pass');
  assert.equal(state.resolves, 1, 'dirty resolver record revalidated once for the node in one pass');

  const ctx2 = buildLayoutCallContext({ viewport: VP }, hooks);
  assert.equal(ctx2.getAspectRatio(NODE_A), '3 / 4');
  assert.equal(state.resolves, 2, 'fresh pass revalidates the resolver-owned record again');

  assert.equal(hooks.getAspectRatio(NODE_A, VP), '3 / 4');
  assert.equal(hooks.getAspectRatio(NODE_A, VP), '3 / 4');
  assert.equal(state.resolves, 4, 'direct calls without a token revalidate every call');

  // Non-dirty records with a context key are resolver-owned too.
  const keyed = countingResolver(() => ({ contextKey: 'ctx', effective: new Map([['aspect-ratio', '1 / 2']]) }));
  const keyedHooks = createResolverLayoutHooks(keyed.resolver, { viewport: VP });
  assert.equal(keyedHooks.getAspectRatio(NODE_A, VP), '1 / 2');
  assert.equal(keyed.state.resolves, 1);
});

// ---------------------------------------------------------------------------
// buildLayoutCallContext: shared frozen empty user options fallback.
// ---------------------------------------------------------------------------

test('M754 buildLayoutCallContext: invalid userLayoutOptions fall back to an empty options object without leaking state', () => {
  function makeHooks() {
    const { resolver } = countingResolver(() => ({ effective: new Map([['aspect-ratio', '3 / 4']]) }));
    return createResolverLayoutHooks(resolver, { viewport: VP });
  }
  const hooks = makeHooks();
  for (const invalidUserOptions of [null, undefined, [], 'options', 42, true]) {
    const callOptions = { viewport: VP };
    const ctx = buildLayoutCallContext(callOptions, hooks, invalidUserOptions);
    assert.notEqual(ctx, callOptions, 'call context is a copy');
    assert.deepEqual(callOptions, { viewport: VP }, 'callOptions must not be mutated');
    assert.equal(ctx.getAspectRatio(NODE_A), '3 / 4');
    assert.equal(typeof ctx.getGridStyle, 'function');
    assert.equal(typeof ctx.getTextStyle, 'function');
    ctx.marker = true;
    const next = buildLayoutCallContext({ viewport: VP }, hooks, invalidUserOptions);
    assert.equal(next.marker, undefined, 'no state shared between call contexts');
  }

  // User layoutOptions hooks suppress the resolver-backed adapter (the engine
  // merges user options after the call context); per-call hooks stay on the call.
  const userHook = () => '16 / 9';
  const withUser = buildLayoutCallContext({ viewport: VP }, hooks, { getAspectRatio: userHook });
  assert.equal(withUser.getAspectRatio, undefined, 'user hook suppresses resolver adapter injection');
  const callHook = () => '4 / 3';
  const withCall = buildLayoutCallContext({ viewport: VP, getAspectRatio: callHook }, hooks, { getAspectRatio: userHook });
  assert.equal(withCall.getAspectRatio, callHook);
  // No hooks object: call context is just a copy of the call options.
  const bareOptions = { viewport: VP };
  const bare = buildLayoutCallContext(bareOptions, null, null);
  assert.deepEqual(bare, { viewport: VP });
  assert.notEqual(bare, bareOptions);
});
