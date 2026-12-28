import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGeometryStore,
  createGeometryTable,
  extractSoaEntries,
  setTableOrigin,
  syncGeometryTableFromSoA,
} from '../../src/layout-l2/geometry-sync.mjs';

// Round-2 residuals (M1169 rework): unbounded fake-length allocation,
// throwing-proxy nodeIds reads in sync, and frozen/sealed table writes.
// All three stay inside the module's never-crash contract.

function proxyThrowingOn(prop) {
  const target = createGeometryTable({ nodeIds: [1, 2], originX: 10, originY: 20 });
  return {
    target,
    proxy: new Proxy(target, {
      get(t, p) {
        if (p === prop) throw new Error(`trap-${String(prop)}`);
        return t[p];
      },
      set(t, p, v) {
        t[p] = v;
        return true;
      },
    }),
  };
}

test('invariant-2: fake huge lengths never drive unbounded allocation or iteration', () => {
  // createGeometryTable with a fabricated relativeRects length: previously
  // sized Float32Array(count*4) x3 from the fake length and hung.
  const fake = createGeometryTable({ relativeRects: { length: 4e9 } });
  assert.equal(fake.localRects.length, 4, 'fake-length relativeRects falls back to a minimal table');
  assert.deepEqual(Array.from(fake.relativeRects), [0, 0, 0, 0]);

  // Fake-length nodeIds (plain object claiming a huge length).
  const fakeIds = createGeometryTable({ nodeIds: { length: 4e9 } });
  assert.deepEqual(fakeIds.nodeIds, []);
  assert.equal(fakeIds.localRects.length, 4);

  // An infinite iterator must terminate: capped and discarded as empty.
  const infinite = {};
  let yielded = 0;
  Object.defineProperty(infinite, Symbol.iterator, {
    value() {
      let n = 0;
      return {
        next() {
          yielded += 1;
          n += 1;
          return { done: false, value: n };
        },
      };
    },
  });
  const capped = createGeometryTable({ nodeIds: infinite });
  assert.deepEqual(capped.nodeIds, [], 'over-cap iterator input is discarded, not walked forever');
  assert.ok(yielded <= (1 << 24) + 1, `iterator stopped near the cap (yielded ${yielded})`);

  // Real arrays keep working (control: the cap must not eat valid input).
  const real = createGeometryTable({ nodeIds: [1, 2, 3], relativeRects: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
  assert.deepEqual(real.nodeIds, [1, 2, 3]);
  assert.deepEqual(Array.from(real.relativeRects), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('invariant-2: extractSoaEntries caps fake-length boxRect/boxIds/flat/nodeIds', () => {
  // Fake-length boxRect: no entries, no hang (was: zero-filled per element).
  const fakeRect = extractSoaEntries({
    boxIds: new Uint32Array([1, 2]),
    boxRect: { length: 4e9 },
    fullSnapshot: true,
  });
  assert.equal(fakeRect.entries.length, 0);

  // SoA-shaped fake boxRect array (real array behind a length lying proxy).
  const fakeRectArray = new Proxy([0, 0, 10, 10], {
    get(t, p) {
      if (p === 'length') return 4e9;
      return t[p];
    },
  });
  const fakeArray = extractSoaEntries({ boxIds: [1], boxRect: fakeRectArray, fullSnapshot: true });
  assert.equal(fakeArray.entries.length, 0, 'over-cap array length reads as empty here');

  // Fake-length flat rects + nodeIds.
  const fakeFlat = extractSoaEntries({ rects: { length: 4e9 }, nodeIds: { length: 4e9 } });
  assert.equal(fakeFlat.entries.length, 0);

  // Fake-length ids cap against a real rect store: in the flat-array path the
  // capped length wins the min() against the rect count, so no entries are
  // fabricated from the bogus length (previously an unbounded loop here).
  const fakeIdsLen = extractSoaEntries(
    Float32Array.from([0, 0, 10, 10, 5, 5, 20, 20]),
    { nodeIds: { length: 4e9 } },
  );
  assert.equal(fakeIdsLen.entries.length, 0);

  // Control: real small payloads still extract (unchanged valid behavior).
  const real = extractSoaEntries(
    Float32Array.from([0, 0, 10, 10, 5, 5, 20, 20]),
    { nodeIds: [11, 12] },
  );
  assert.deepEqual(real.entries.map((e) => e.id), [11, 12]);
});

test('invariant-2: syncGeometryTableFromSoA tolerates a throwing-proxy nodeIds', () => {
  const { target, proxy } = proxyThrowingOn('nodeIds');
  assert.doesNotThrow(() => syncGeometryTableFromSoA(proxy, {
    boxIds: [1, 2],
    boxRect: [0, 0, 10, 10, 5, 5, 20, 20],
    fullSnapshot: true,
  }), 'sync must not crash on a throwing nodeIds trap');

  // Rect stores still synced through the proxy (index map drives placement).
  // nodeIds[0] is unreadable through the trap, so the root rect stays
  // unrebased (kernel root reads as the stored 0,0).
  assert.deepEqual(Array.from(target.relativeRects), [0, 0, 10, 10, 5, 5, 20, 20]);

  // With optNodeIds supplied, sync adopts them (nodeIdsLength reads as 0
  // through the throwing trap, so the valid option list wins).
  const second = proxyThrowingOn('nodeIds');
  assert.doesNotThrow(() => syncGeometryTableFromSoA(second.proxy, {
    boxIds: [7, 8],
    boxRect: [0, 0, 30, 30, 1, 1, 40, 40],
    fullSnapshot: true,
  }, { nodeIds: [7, 8] }));
  assert.deepEqual(Array.from(second.target.nodeIds), [7, 8]);
  assert.deepEqual(Array.from(second.target.relativeRects), [0, 0, 30, 30, 1, 1, 40, 40]);
});

test('invariant-2: frozen/sealed tables never throw from public writers', () => {
  const table = createGeometryTable({ nodeIds: [1], originX: 1, originY: 2 });
  Object.freeze(table);
  assert.doesNotThrow(() => setTableOrigin(table, 99, 88), 'setTableOrigin on a frozen table must not throw');
  assert.equal(setTableOrigin(table, 99, 88), table, 'frozen setTableOrigin still returns the table');
  assert.equal(table.originX, 1, 'frozen origin assignment is ignored (value preserved)');

  const frozen = createGeometryTable({ nodeIds: [1, 2], originX: 10, originY: 20 });
  Object.freeze(frozen);
  assert.doesNotThrow(() => syncGeometryTableFromSoA(frozen, {
    boxIds: [1, 2],
    boxRect: [0, 0, 10, 10, 5, 5, 20, 20],
    fullSnapshot: true,
  }), 'sync on a frozen table must not throw when adding _kernelRootX/lastSync');

  // Typed-array stores are unaffected by freezing the container: rects land
  // (root rebased to the origin), and screen rects refresh from origin.
  assert.deepEqual(Array.from(frozen.relativeRects), [0, 0, 10, 10, 5, 5, 20, 20]);
  assert.deepEqual(
    Array.from(frozen.screenRects),
    [10, 20, 10, 10, 15, 25, 20, 20],
    'frozen sync still refreshes screenRects from the preserved origin',
  );

  const sealed = createGeometryTable({ nodeIds: [1], originX: 3, originY: 4 });
  Object.seal(sealed);
  assert.doesNotThrow(() => setTableOrigin(sealed, 30, 40));
  assert.doesNotThrow(() => syncGeometryTableFromSoA(sealed, {
    boxIds: [1],
    boxRect: [0, 0, 50, 50],
    fullSnapshot: true,
  }));
  assert.equal(sealed.relativeRects[2], 50);
});

test('invariant-2: store updateOrigin tolerates frozen records/tables', () => {
  const store = buildGeometryStore();
  store.register('c', { nodeIds: [1, 2], originX: 1, originY: 2 });
  const table = store.getBinding('c').table;
  Object.freeze(table);
  const rec = { relativeRects: new Float32Array([0, 0, 40, 20]) };
  store.set('c', rec);
  Object.freeze(rec);
  assert.doesNotThrow(() => store.updateOrigin('c', 50, 60), 'updateOrigin must not throw on frozen table/record');
  assert.equal(store.updateOrigin('c', 50, 60), true);
});
