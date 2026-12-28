import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateOptInConfig,
  deepFreeze,
  isOptInEnabledForGame,
  resolveComponentOptIn,
} from '../../src/opt-in/index.mjs';

// M1153 invariant hardening for src/opt-in/config.mjs.
// These tests pin the safe-value surface: hostile getters must not leak
// foreign errors or flip modes mid-validation, error formatting must not
// invoke user code, and every u32/index surface must be range-checked on
// every map (not just the first), with -0 normalized to +0.

const slotConfig = (slot) => ({
  enabled: true,
  enabledGames: ['boxhead'],
  components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
});

const withGetter = (target, key, get, extra = {}) => {
  Object.defineProperty(target, key, { enumerable: true, configurable: true, get, ...extra });
  return target;
};

test('M1153 hostile field values never invoke user toString/primitive conversion in error paths', () => {
  const hostile = { toString() { throw new Error('SENTINEL_TOSTRING'); } };
  assert.throws(
    () => validateOptInConfig(slotConfig({ name: 's', type: hostile })),
    (err) => err instanceof Error && err.message.includes('type must be one of')
      && !err.message.includes('SENTINEL_TOSTRING'),
  );
  const hostileVersion = { toString() { throw new Error('SENTINEL_VERSION'); } };
  assert.throws(
    () => validateOptInConfig({ version: hostileVersion, enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && !err.message.includes('SENTINEL_VERSION'),
  );
  // No toString/valueOf at all (null-prototype object): original crashed with
  // TypeError "Cannot convert object to primitive value"; the hardened path
  // must surface the domain error instead.
  assert.throws(
    () => validateOptInConfig(slotConfig({ name: 's', type: Object.create(null) })),
    (err) => err instanceof Error && err.message.includes('type must be one of'),
  );
  assert.throws(
    () => validateOptInConfig({ version: 1n, enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && err.message.includes('1n'),
  );
  assert.throws(
    () => validateOptInConfig({ version: Symbol('v1153'), enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && err.message.includes('Symbol(v1153)'),
  );
});

test('M1153 -0 is normalized to +0 on every numeric surface (value and identity)', () => {
  const slot = validateOptInConfig(slotConfig({
    name: 's', type: 'state', index: -0, min: -0, max: -0, width: 5,
    stateMap: { on: -0 },
  })).components.w.slots[0];
  assert.equal(Object.is(slot.index, -0), false);
  assert.equal(Object.is(slot.min, -0), false);
  assert.equal(Object.is(slot.max, -0), false);
  assert.equal(Object.is(slot.stateMap.on, -0), false);
  assert.equal(slot.index + 0, 0);

  const budgetCfg = validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    budget: { maxL3PerWindow: -0 },
    components: {},
  });
  assert.equal(Object.is(budgetCfg.budget.maxL3PerWindow, -0), false);

  // Forged path must agree: a deep-frozen normalized-shaped config with -0
  // index is still recognized (raw -0 snapshot is not the hardened output,
  // but the value domain is unchanged: it is a valid u32).
  const frozen = (() => {
    const raw = slotConfig({ name: 's', type: 'state', index: -0, stateMap: { on: 1 } });
    const deep = (v) => { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deep(v[k]); Object.freeze(v); } return v; };
    return deep(raw);
  })();
  assert.equal(resolveComponentOptIn(frozen, 'boxhead', 'w').engaged, true);
});

test('M1153 slot index and budget counters are bounded to the u32/array-index domain', () => {
  for (const bad of [2 ** 53, 2 ** 32, 1e9 * 1e9, Number.MAX_SAFE_INTEGER]) {
    assert.throws(
      () => validateOptInConfig(slotConfig({ name: 's', type: 'text', index: bad })),
      (err) => err instanceof RangeError && err.message.includes('index'),
      `index ${bad} must be rejected`,
    );
  }
  assert.doesNotThrow(() => validateOptInConfig(slotConfig({ name: 's', type: 'text', index: 0xfffffffe })));
  assert.doesNotThrow(() => validateOptInConfig(slotConfig({ name: 's', type: 'text', index: 0xffffffff })));

  assert.throws(
    () => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      budget: { maxL3PerWindow: 2 ** 53 },
      components: {},
    }),
    (err) => err instanceof RangeError && err.message.includes('maxL3PerWindow'),
  );
  assert.doesNotThrow(() => validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    budget: { maxL3PerWindow: 0xffffffff },
    components: {},
  }));
});

test('M1153 every map is u32-checked, including the non-primary map and non-state slots', () => {
  // Both maps present, secondary map out of domain: the pre-hardening code
  // only checked (stateMap || valueMap), so this was silently admitted.
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'text', stateMap: { a: 1 }, valueMap: { b: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('valueMap'),
  );
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'progress', valueMap: { b: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('valueMap'),
  );
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'text', stateMap: { a: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('stateMap'),
  );
  // String/boolean map values stay admitted (documented behavior).
  assert.doesNotThrow(() => validateOptInConfig(slotConfig({
    name: 's', type: 'text', valueMap: { label: 'x', flag: true },
  })));
});

test('M1153 throwing getters surface as TypeError (never the foreign error object) and never flip mode', () => {
  const boom = new Error('SENTINEL_ENABLED_GETTER');
  const cfg = withGetter({ enabledGames: ['boxhead'], components: {} }, 'enabled', () => { throw boom; });
  assert.throws(
    () => validateOptInConfig(cfg),
    (err) => err instanceof TypeError && err !== boom && !String(err.message).includes('SENTINEL_ENABLED_GETTER'),
  );

  const slotBoom = new Error('SENTINEL_TYPE_GETTER');
  const slot = withGetter({ name: 's' }, 'type', () => { throw slotBoom; });
  assert.throws(
    () => validateOptInConfig(slotConfig(slot)),
    (err) => err instanceof TypeError && err !== slotBoom,
  );

  const mapBoom = new Error('SENTINEL_MAP_GETTER');
  const map = withGetter({}, 'on', () => { throw mapBoom; });
  assert.throws(
    () => validateOptInConfig(slotConfig({ name: 's', type: 'state', stateMap: map })),
    (err) => err instanceof TypeError && err !== mapBoom,
  );

  const optsBoom = new Error('SENTINEL_OPTS_GETTER');
  const opts = withGetter({}, 'allowedGames', () => { throw optsBoom; });
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: {} }, opts),
    (err) => err instanceof TypeError && err !== optsBoom,
  );

  // The fail-closed read paths agree: resolve/isEnabled must not throw.
  const good = validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: { w: { templateId: 't', mode: 'ir', slots: ['s'] } } });
  assert.equal(resolveComponentOptIn(good, 'boxhead', 'w', opts).engaged, false);
  assert.equal(isOptInEnabledForGame(good, 'boxhead', opts), false);
});

test('M1153 read-once memoization: a flipping getter cannot change the validated mode', () => {
  let reads = 0;
  const entry = { templateId: 't', slots: ['s'] };
  Object.defineProperty(entry, 'mode', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return reads <= 1 ? 'ir' : 'off'; },
  });
  const cfg = { enabled: true, enabledGames: ['boxhead'], components: { w: entry } };
  const out = validateOptInConfig(cfg);
  // Whichever value the first read produced must be the validated mode, and
  // the validated config must be internally consistent (mode ir requires a
  // slot, mode off is the disabled sentinel shape).
  assert.ok(out.components.w.mode === 'ir' || out.components.w.mode === 'off');
  if (out.components.w.mode === 'ir') {
    assert.equal(out.components.w.slots.length, 1);
  }
  // The getter must have been sampled through the memoizing wrapper: reads
  // during validation stay bounded (no repeated re-reads per access).
  assert.ok(reads <= 6, `getter sampled ${reads} times during validation`);
});

test('M1153 deepFreeze validates its seen argument and never invokes getters', () => {
  assert.throws(() => deepFreeze({ a: 1 }, null), TypeError);
  assert.throws(() => deepFreeze({ a: 1 }, {}), TypeError);
  assert.throws(() => deepFreeze({ a: 1 }, new Set()), TypeError);

  let getterCalls = 0;
  const obj = {};
  Object.defineProperty(obj, 'boom', {
    enumerable: true,
    configurable: true,
    get() { getterCalls += 1; throw new Error('SENTINEL_FREEZE_GETTER'); },
  });
  Object.defineProperty(obj, 'plain', { value: { nested: 1 }, enumerable: true, writable: true, configurable: true });
  const frozen = deepFreeze(obj);
  assert.equal(getterCalls, 0, 'deepFreeze must read data descriptors, not getters');
  assert.ok(Object.isFrozen(frozen));
  assert.ok(Object.isFrozen(frozen.plain));

  // Cyclic structures still freeze (seen-set contract unchanged).
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const out = deepFreeze(cyclic);
  assert.ok(Object.isFrozen(out));
  assert.equal(out.self, out);
});

test('M1153 cyclic knownTemplates items are deep-copied to an acyclic snapshot (no caller freeze)', () => {
  const item = { templateId: 'x' };
  item.self = item;
  const cfg = {
    enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: [item] } },
  };
  const out = validateOptInConfig(cfg);
  const snapItem = out.components.w.knownTemplates[0];
  assert.equal(Object.isFrozen(item), false, 'caller item must stay unfrozen');
  assert.ok(Object.isFrozen(snapItem), 'snapshot item must be frozen');
  // The snapshot must not preserve the caller's cycle by identity.
  assert.notEqual(snapItem.self, item);
  assert.notEqual(snapItem.self, snapItem);
});

test('M1153-R2 non-configurable getters are memoized read-once like every other property', () => {
  // Round-1 review P1-1: the wrapper's non-configurable branch re-sampled
  // the getter on every access, so a flipping mode getter was read 3 times
  // and validation threw spuriously ('off' read first, 'ir' thereafter).
  // Descriptor shape must not change read-once semantics.
  let reads = 0;
  const entry = { templateId: 't', slots: [] };
  Object.defineProperty(entry, 'mode', {
    enumerable: true,
    configurable: false,
    get() { reads += 1; return reads <= 1 ? 'off' : 'ir'; },
  });
  const out = validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: { w: entry } });
  assert.equal(out.components.w.mode, 'off');
  assert.equal(reads, 1);

  // Reverse flip: first (and only) sample 'ir' with a real slot stays a
  // consistent ir entry even though later samples would say 'off'.
  let reads2 = 0;
  const entry2 = { templateId: 't', slots: ['s'] };
  Object.defineProperty(entry2, 'mode', {
    enumerable: true,
    configurable: false,
    get() { reads2 += 1; return reads2 <= 1 ? 'ir' : 'off'; },
  });
  const out2 = validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: { w: entry2 } });
  assert.equal(out2.components.w.mode, 'ir');
  assert.equal(out2.components.w.slots.length, 1);
  assert.equal(reads2, 1);
});

test('M1153-R2 non-configurable non-writable data properties still validate (proxy invariant)', () => {
  // A non-configurable, non-writable data property must return its exact
  // value through the proxy get trap; returning a wrapper throws the
  // engine TypeError. Such properties are served (and memoized) raw
  // instead — pinned here for both an entry object and a slot map so the
  // exception stays deliberate and narrow.
  const child = { templateId: 't', mode: 'ir', slots: ['s'] };
  const comps = {};
  Object.defineProperty(comps, 'w', { enumerable: true, configurable: false, writable: false, value: child });
  const out = validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: comps });
  assert.deepEqual([...out.components.w.slots.map((s) => s.name)], ['s']);

  const map = { on: 1 };
  const slot = { name: 's', type: 'state' };
  Object.defineProperty(slot, 'stateMap', { enumerable: true, configurable: false, writable: false, value: map });
  const out2 = validateOptInConfig(slotConfig(slot));
  assert.equal(out2.components.w.slots[0].stateMap.on, 1);
});

test('M1153-R2 foreign TypeError sentinels never escape validateOptInConfig (options surface)', () => {
  // Round-1 review P1-2: assertOptionsKeys/normalizeAllowedGames rethrew
  // any TypeError unchanged, so a TypeError sentinel from an options getter
  // escaped by identity. Only errors this module minted may pass verbatim.
  const boom = new TypeError('SENTINEL_OPTS_TYPE');
  const opts = withGetter({}, 'allowedGames', () => { throw boom; });
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: {} }, opts),
    (err) => err instanceof TypeError && err !== boom && !err.message.includes('SENTINEL_OPTS_TYPE'),
  );

  const nestedBoom = new TypeError('SENTINEL_NESTED_TYPE');
  const entry = { templateId: 't', slots: [] };
  Object.defineProperty(entry, 'mode', { enumerable: true, configurable: true, get() { throw nestedBoom; } });
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: { w: entry } }),
    (err) => err instanceof TypeError && err !== nestedBoom && !err.message.includes('SENTINEL_NESTED_TYPE'),
  );

  // The module's own domain errors still surface with their exact types.
  assert.throws(
    () => validateOptInConfig({ version: 2, enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && err.message.includes('opt-in config version must be 1'),
  );
  assert.throws(
    () => validateOptInConfig({ bogus: 1 }),
    (err) => err instanceof Error && err.message.includes("unknown root key 'bogus'"),
  );
});

test('M1153-R2 pre-wrap proxy trap sentinels never escape (ownKeys / getPrototypeOf)', () => {
  // Round-1 review P1-2: assertPlainObject/looksLikeConfigRoot ran on the
  // raw config before wrapping, leaking whatever a throwing ownKeys or
  // getPrototypeOf trap threw. Root and options are now wrapped (and the
  // wrapability probe contained) before any sampling.
  const ownBoom = new Error('SENTINEL_OWNKEYS');
  const pOwn = new Proxy(
    { enabled: true, enabledGames: ['boxhead'], components: {} },
    { ownKeys() { throw ownBoom; } },
  );
  assert.throws(
    () => validateOptInConfig(pOwn),
    (err) => err instanceof TypeError && err !== ownBoom && !err.message.includes('SENTINEL_OWNKEYS'),
  );

  const protoBoom = new Error('SENTINEL_PROTO');
  const pProto = new Proxy(
    { enabled: true, enabledGames: ['boxhead'], components: {} },
    { getPrototypeOf() { throw protoBoom; } },
  );
  assert.throws(
    () => validateOptInConfig(pProto),
    (err) => err instanceof TypeError && err !== protoBoom && !err.message.includes('SENTINEL_PROTO'),
  );

  const optsBoom = new TypeError('SENTINEL_OPTS_PROTO');
  const pOpts = new Proxy({}, { getPrototypeOf() { throw optsBoom; } });
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: {} }, pOpts),
    (err) => err instanceof TypeError && err !== optsBoom && !err.message.includes('SENTINEL_OPTS_PROTO'),
  );

  const good = { enabled: true, enabledGames: ['boxhead'], components: { w: { templateId: 't', mode: 'ir', slots: ['s'] } } };
  assert.equal(resolveComponentOptIn(good, 'boxhead', 'w', pOpts).engaged, false);
  assert.equal(isOptInEnabledForGame(good, 'boxhead', pOpts), false);
});

test('M1153-R2 allowedGames elements are sampled once (validated id is the whitelisted id)', () => {
  // Round-1 review P1-2: normalizeAllowedGames read list[i] twice (assert,
  // then Set.add), so a flipping element getter could smuggle a second id
  // into the whitelist set than the one that was validated.
  let reads = 0;
  const list = [];
  Object.defineProperty(list, '0', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return reads <= 1 ? 'boxhead' : 'metro-dash'; },
  });
  list.length = 1;
  const cfg = { enabled: true, enabledGames: ['boxhead'], components: { w: { templateId: 't', mode: 'ir', slots: ['s'] } } };
  const out = validateOptInConfig(cfg, { allowedGames: list });
  assert.equal(out.components.w.mode, 'ir');
  assert.equal(reads, 1);
  // resolve() consults the options list twice (its own normalize, then the
  // isOptInEnabledForGame re-check) with a fresh wrapper each time; each
  // call samples the element exactly once into its whitelist. The sampled
  // id is now 'metro-dash', so the boxhead config fails closed — the
  // double-read smuggle would have needed two divergent reads in one call.
  assert.equal(resolveComponentOptIn(cfg, 'boxhead', 'w', { allowedGames: list }).engaged, false);
  assert.equal(reads, 3);

  // First sample is the bad id: validation must reject on that sample even
  // though a later read would return a whitelisted id.
  let badReads = 0;
  const badList = [];
  Object.defineProperty(badList, '0', {
    enumerable: true,
    configurable: true,
    get() { badReads += 1; return badReads <= 1 ? 'evil-game' : 'boxhead'; },
  });
  badList.length = 1;
  assert.throws(
    () => validateOptInConfig(cfg, { allowedGames: badList }),
    (err) => err instanceof Error && err.message.includes("unknown game id 'evil-game'") === false
      && err.message.includes("unknown game id 'boxhead'"),
  );
  assert.equal(badReads, 1);
});

test('M1153-R2 secondary slot map gets the full plain-object, value-type and u32 validation', () => {
  // Round-1 review P1-3: only the first present map was type-checked, so
  // valueMap:{b:<object>} beside a valid stateMap was admitted, referenced
  // by the snapshot, and frozen in place — a shape the forged-parity
  // checker (isNormalizedOptInConfig) rejects. Both maps are now checked.
  const callerObj = { nested: 1 };
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'state', stateMap: { a: 1 }, valueMap: { b: callerObj },
    })),
    (err) => err instanceof TypeError && err.message.includes('valueMap.b')
      && err.message.includes('must be a non-negative integer, string or boolean'),
  );
  assert.equal(Object.isFrozen(callerObj), false, 'rejected caller object must not be frozen');

  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'state', stateMap: { a: 1 }, valueMap: [1, 2],
    })),
    (err) => err instanceof TypeError && err.message.includes('valueMap must be a plain object'),
  );
  for (const badValue of [null, undefined, [], {}]) {
    assert.throws(
      () => validateOptInConfig(slotConfig({
        name: 's', type: 'state', stateMap: { a: 1 }, valueMap: { b: badValue },
      })),
      (err) => err instanceof TypeError && err.message.includes('valueMap.b'),
    );
  }
  class FakeMap { constructor() { this.on = 1; } }
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'state', stateMap: { a: 1 }, valueMap: new FakeMap(),
    })),
    (err) => err instanceof TypeError && err.message.includes('valueMap must be a plain object'),
  );
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'text', stateMap: { a: 1 }, valueMap: { b: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('valueMap.b'),
  );

  // A legitimate secondary map (string/boolean scalars, -0 normalized)
  // stays admitted on a state slot alongside a valid primary map.
  const out = validateOptInConfig(slotConfig({
    name: 's', type: 'state', stateMap: { a: 1 }, valueMap: { label: 'x', flag: true, zero: -0 },
  }));
  assert.equal(out.components.w.slots[0].valueMap.label, 'x');
  assert.equal(out.components.w.slots[0].valueMap.flag, true);
  assert.equal(Object.is(out.components.w.slots[0].valueMap.zero, -0), false);
});
