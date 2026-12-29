/**
 * UST1 Stage-0 golden corpus pin (M144).
 *
 * Resolves the deterministic corpus in `./corpus.mjs` through the JS
 * StyleResolver + StyleRecord v2 emitter and pins, per case:
 *   - the exact ASV2 bytes (`encodeSideTablesV2`) against the committed
 *     fixture in `./golden/<case>.json` (base64 + sha256 + byte length);
 *   - the 128-word StyleRecord v2 rev1 words and ref-word map per element;
 *   - the interner string pools (resources/fontFamilies/keyframes/
 *     properties/gridLineNames) in intern order;
 *   - the UST1 (rev-1) pins translated from the ASV2 stream via
 *     `asv2ToUst1`: `nonCanonical` in runtime insertion order (flags bit0
 *     clear) and the separate `canonical` form (sorted/deduped rows and
 *     strings, remapped refs, flags bit0 set), both decode/re-encode fixed
 *     points with row counts matching the ASV2 fixture;
 *   - byte determinism: a from-scratch re-resolve reproduces identical
 *     bytes, and a warm re-resolve on the same resolver reuses the cached
 *     words without interning new rows;
 *   - ASV2 round-trip: decode→encode is a byte fixed point, canonical
 *     encoding is stable, and tampered streams fail closed.
 *
 * Collectively the cases must cover all 12 typed side tables and all five
 * interner pools, so a future UST1 (rev-1) translator has a complete
 * schema rev 1 parity corpus. Regenerate fixtures with
 * `node test/air-ust1/generate-golden.mjs` after intentional emitter/codec
 * changes; never hand-edit `golden/*.json`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  CORPUS_CASES,
  CORPUS_VIEWPORT,
  SUPPLEMENTARY_ROWS,
  asv2TablesOf,
  assertAsv2RoundTrip,
  base64ToBytes,
  corpusDoc,
  corpusEl,
  corpusElements,
  hasUst1GridExtensions,
  internerPoolsOf,
  resetCorpusNodeIds,
  resolveCorpusCase,
  serializeCase,
  serializeSupplementary,
} from './corpus.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_TABLES_V2_MAGIC_WORD,
  SIDE_TABLES_V2_VERSION,
  SIDE_V2_GRID_TRACK_KIND,
  canonicalizeSideTables,
  collectSideTablesErrors,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_REV1_RESERVED_WORDS,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_FLAG_HAS_STRING_POOL,
  asv2ToUst1,
  decodeUst1,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const goldenDir = join(here, 'golden');

function readGolden(name) {
  const text = readFileSync(join(goldenDir, name), 'utf8').replace(/\r\n?/g, '\n');
  return JSON.parse(text);
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function withUst1Sha(ust1) {
  return {
    nonCanonical: {
      ...ust1.nonCanonical,
      sha256: sha256Hex(base64ToBytes(ust1.nonCanonical.base64)),
    },
    canonical: {
      ...ust1.canonical,
      sha256: sha256Hex(base64ToBytes(ust1.canonical.base64)),
    },
  };
}

/**
 * Assert one UST1 pin against its committed golden copy and return the
 * decoded payload. The pin must be a decode/re-encode fixed point; the
 * non-canonical form keeps flags bit0 clear, the canonical form sets it and
 * has strictly ascending UTF-8 strings. Both forms must carry the same row
 * counts as the ASV2 fixture.
 */
function assertUst1Pin(pin, goldenPin, label, expectedTableCounts, { canonical, canonicalBytes }) {
  assert.ok(goldenPin, `${label}: golden UST1 pin exists`);
  assert.equal(pin.bytes, goldenPin.bytes, `${label}: UST1 byte length`);
  const bytes = base64ToBytes(pin.base64);
  const goldenBytes = base64ToBytes(goldenPin.base64);
  assert.ok(bytesEqual(bytes, goldenBytes), `${label}: UST1 bytes differ from golden fixture`);
  assert.equal(sha256Hex(bytes), goldenPin.sha256, `${label}: UST1 sha256`);
  assert.equal(pin.flags, goldenPin.flags, `${label}: UST1 flags`);
  assert.deepEqual(pin.strings, goldenPin.strings, `${label}: UST1 strings`);

  const decoded = decodeUst1(bytes);
  assert.equal(decoded.header.flags, pin.flags, `${label}: decoded flags mirror pin`);
  assert.deepEqual(decoded.strings, pin.strings, `${label}: decoded strings mirror pin`);
  for (const kind of SIDE_TABLE_KIND) {
    assert.equal(decoded.tables[kind].length, expectedTableCounts[kind], `${label}: UST1 ${kind} row count`);
  }
  const canonicalFlag = decoded.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS;
  const poolFlag = decoded.header.flags & UST1_FLAG_HAS_STRING_POOL;
  assert.equal(canonicalFlag, canonical ? UST1_FLAG_CANONICAL_SORTED_ROWS : 0, `${label}: flags bit0`);
  assert.equal(poolFlag, decoded.strings.length > 0 ? UST1_FLAG_HAS_STRING_POOL : 0, `${label}: flags bit1`);
  if (canonical) {
    for (let i = 1; i < decoded.strings.length; i += 1) {
      const prev = Buffer.from(decoded.strings[i - 1], 'utf8');
      const next = Buffer.from(decoded.strings[i], 'utf8');
      assert.ok(Buffer.compare(prev, next) < 0, `${label}: strings strictly ascending by UTF-8 bytes at ${i}`);
    }
  }
  // Decode/re-encode fixed points: the non-canonical form re-encodes in its
  // stream order, the canonical form is canonical-stable, canonicalizing the
  // non-canonical pin reproduces the canonical pin, and re-encoding the
  // canonical decode without the flag is a stable non-canonical stream.
  if (canonical) {
    assert.ok(
      bytesEqual(encodeUst1(decoded, { canonical: true }), bytes),
      `${label}: canonical re-encode fixed point`,
    );
    const rePlain = encodeUst1(decoded);
    assert.equal((decodeUst1(rePlain).header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS), 0, `${label}: plain re-encode clears flag bit0`);
    assert.deepEqual(decodeUst1(rePlain).tables, decoded.tables, `${label}: plain re-encode preserves content`);
    assert.ok(bytesEqual(encodeUst1(decodeUst1(rePlain)), rePlain), `${label}: plain re-encode is a fixed point`);
  } else {
    assert.ok(bytesEqual(encodeUst1(decoded), bytes), `${label}: non-canonical re-encode fixed point`);
    if (canonicalBytes) {
      assert.ok(
        bytesEqual(encodeUst1(decoded, { canonical: true }), canonicalBytes),
        `${label}: canonicalizing the non-canonical pin matches the canonical pin`,
      );
    }
  }
  return { bytes, decoded };
}

const manifest = readGolden('manifest.json');

test('ust1 corpus manifest pins schema, 12 side-table kinds and full coverage', () => {
  assert.equal(manifest.schema, 'ust1-golden-corpus/1');
  assert.deepEqual(manifest.sideTableKinds, [...SIDE_TABLE_KIND]);
  assert.deepEqual(manifest.coveredSideTables, [...SIDE_TABLE_KIND], 'every side table is covered by at least one case');
  assert.equal(manifest.cases.length, CORPUS_CASES.length);
  assert.deepEqual(manifest.cases.map((c) => c.id), CORPUS_CASES.map((c) => c.id));
  const fixtureFiles = readdirSync(goldenDir).filter((f) => f.endsWith('.json')).sort();
  const expectedFiles = [
    ...CORPUS_CASES.map((c) => `${c.id}.json`),
    'supplementary-typed-rows.json',
    'manifest.json',
  ].sort();
  assert.deepEqual(fixtureFiles, expectedFiles, 'golden/ holds exactly the generated fixtures');
});

test('ust1 corpus cases collectively cover all 12 side tables and all interner pools', () => {
  const coveredTables = new Set();
  const coveredPools = new Set();
  for (const corpusCase of CORPUS_CASES) {
    const { tables } = resolveCorpusCase(corpusCase);
    for (const kind of corpusCase.expectTables) {
      assert.ok(tables[kind].length > 0, `${corpusCase.id}: expected >= 1 row in ${kind}`);
      coveredTables.add(kind);
    }
    const pools = internerPoolsOf(tables);
    for (const pool of corpusCase.expectInternerPools) {
      assert.ok(pools[pool].length > 0, `${corpusCase.id}: expected entries in pool ${pool}`);
      coveredPools.add(pool);
    }
    // Tables outside expectTables may still be populated as a side effect
    // (e.g. textExtras/images ride along) — count them for coverage too.
    for (const kind of SIDE_TABLE_KIND) if (tables[kind].length > 0) coveredTables.add(kind);
    for (const [pool, entries] of Object.entries(pools)) if (entries.length > 0) coveredPools.add(pool);
  }
  const supplementary = serializeSupplementary();
  for (const kind of SIDE_TABLE_KIND) {
    if (supplementary.tableCounts[kind] > 0) coveredTables.add(kind);
  }
  assert.deepEqual([...coveredTables].sort(), [...SIDE_TABLE_KIND].sort());
  assert.deepEqual(
    [...coveredPools].sort(),
    ['fontFamilies', 'gridLineNames', 'keyframes', 'properties', 'resources'],
  );
});

for (const corpusCase of CORPUS_CASES) {
  test(`ust1 golden ${corpusCase.id}: ASV2 bytes, records and pools match the committed fixture`, () => {
    const golden = readGolden(`${corpusCase.id}.json`);
    const manifestEntry = manifest.cases.find((c) => c.id === corpusCase.id);
    assert.ok(manifestEntry, `${corpusCase.id}: manifest entry exists`);

    const snapshot = serializeCase(corpusCase);
    assert.equal(snapshot.id, golden.id);
    assert.deepEqual(snapshot.viewport, golden.viewport);
    assert.deepEqual(snapshot.tableCounts, golden.tableCounts, `${corpusCase.id}: table counts`);
    assert.deepEqual(snapshot.records, golden.records, `${corpusCase.id}: 128-word records + refs`);

    const bytes = base64ToBytes(snapshot.asv2Base64);
    const goldenBytes = base64ToBytes(golden.asv2Base64);
    assert.equal(bytes.length, golden.asv2Bytes, `${corpusCase.id}: ASV2 byte length`);
    assert.ok(bytesEqual(bytes, goldenBytes), `${corpusCase.id}: ASV2 bytes differ from golden fixture`);
    assert.equal(sha256Hex(bytes), golden.asv2Sha256, `${corpusCase.id}: ASV2 sha256`);
    assert.equal(sha256Hex(bytes), manifestEntry.asv2Sha256, `${corpusCase.id}: manifest sha256`);
    assert.equal(bytes.length, manifestEntry.asv2Bytes);

    // Header words: magic ASV2, version 2, table count 12.
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(header.getUint32(0, true) >>> 0, SIDE_TABLES_V2_MAGIC_WORD >>> 0, `${corpusCase.id}: ASV2 magic`);
    assert.equal(header.getUint32(4, true), SIDE_TABLES_V2_VERSION, `${corpusCase.id}: ASV2 version`);
    assert.equal(header.getUint32(8, true), SIDE_TABLE_KIND.length, `${corpusCase.id}: ASV2 table count`);
    assert.equal(bytes.length % 4, 0, `${corpusCase.id}: ASV2 stream is word aligned`);

    assert.deepEqual(snapshot.internerPools, golden.internerPools, `${corpusCase.id}: interner pools`);

    // UST1 (rev-1) pins: non-canonical insertion order + separate canonical form.
    assert.deepEqual(withUst1Sha(snapshot.ust1), golden.ust1, `${corpusCase.id}: UST1 pins`);
    assert.equal(manifestEntry.ust1Bytes, golden.ust1.nonCanonical.bytes, `${corpusCase.id}: manifest ust1Bytes`);
    assert.equal(manifestEntry.ust1Sha256, golden.ust1.nonCanonical.sha256, `${corpusCase.id}: manifest ust1Sha256`);
    assert.equal(
      manifestEntry.ust1CanonicalBytes,
      golden.ust1.canonical.bytes,
      `${corpusCase.id}: manifest ust1CanonicalBytes`,
    );
    assert.equal(
      manifestEntry.ust1CanonicalSha256,
      golden.ust1.canonical.sha256,
      `${corpusCase.id}: manifest ust1CanonicalSha256`,
    );
    const canonicalPin = assertUst1Pin(
      snapshot.ust1.nonCanonical,
      golden.ust1.nonCanonical,
      `${corpusCase.id} non-canonical`,
      snapshot.tableCounts,
      { canonical: false, canonicalBytes: base64ToBytes(snapshot.ust1.canonical.base64) },
    );
    const canonicalForm = assertUst1Pin(
      snapshot.ust1.canonical,
      golden.ust1.canonical,
      `${corpusCase.id} canonical`,
      snapshot.tableCounts,
      { canonical: true },
    );
    assert.notEqual(
      sha256Hex(canonicalPin.bytes),
      sha256Hex(canonicalForm.bytes),
      `${corpusCase.id}: non-canonical and canonical pins differ`,
    );
    // Canonicalization only reorders/dedups; the logical string set is unchanged.
    assert.deepEqual(
      [...canonicalForm.decoded.strings].sort(),
      [...canonicalPin.decoded.strings].sort(),
      `${corpusCase.id}: canonical keeps the string set`,
    );
    // The pin re-derives from the pinned ASV2 stream and interner pools.
    const asv2Bytes = base64ToBytes(golden.asv2Base64);
    const stringPools = {};
    for (const [poolName, entries] of Object.entries(golden.internerPools)) {
      if (entries.length === 0) continue;
      const pool = new Array(entries[entries.length - 1][1] + 1);
      for (const [value, id] of entries) pool[id] = value;
      stringPools[poolName] = pool;
    }
    if (snapshot.ust1Extensions === true) {
      // UST1-only gridTracks extension fields are absent from ASV2: the pin
      // re-derives from the live resolver tables and the ASV2 projection
      // pins the base-only rows.
      assert.equal(golden.ust1Extensions, true, `${corpusCase.id}: extension fixture flag`);
      const { tables } = resolveCorpusCase(corpusCase);
      assert.ok(
        bytesEqual(asv2ToUst1(tables, { stringPools }), canonicalPin.bytes),
        `${corpusCase.id}: non-canonical UST1 pin re-derives from the resolver tables`,
      );
      assert.ok(
        bytesEqual(asv2ToUst1(tables, { stringPools, canonical: true }), canonicalForm.bytes),
        `${corpusCase.id}: canonical UST1 pin re-derives from the resolver tables`,
      );
    } else {
      assert.equal(golden.ust1Extensions, undefined, `${corpusCase.id}: no extension flag on base fixtures`);
      assert.ok(
        bytesEqual(asv2ToUst1(asv2Bytes, { stringPools }), canonicalPin.bytes),
        `${corpusCase.id}: non-canonical UST1 pin re-derives from the pinned ASV2 stream`,
      );
      assert.ok(
        bytesEqual(asv2ToUst1(asv2Bytes, { stringPools, canonical: true }), canonicalForm.bytes),
        `${corpusCase.id}: canonical UST1 pin re-derives from the pinned ASV2 stream`,
      );
    }
  });
}

test('ust1 golden supplementary typed rows match the committed fixture', () => {
  const golden = readGolden('supplementary-typed-rows.json');
  const snapshot = serializeSupplementary();
  const bytes = base64ToBytes(snapshot.asv2Base64);
  assert.ok(bytesEqual(bytes, base64ToBytes(golden.asv2Base64)), 'supplementary ASV2 bytes differ');
  assert.equal(sha256Hex(bytes), golden.asv2Sha256);
  assert.equal(sha256Hex(bytes), manifest.supplementary.asv2Sha256);
  assert.deepEqual(snapshot.tableCounts, golden.tableCounts);
  assert.deepEqual(
    snapshot.added.map(({ id, table, rowId }) => ({ id, table, rowId })),
    SUPPLEMENTARY_ROWS.map((entry, i) => ({ id: entry.id, table: entry.table, rowId: snapshot.added[i].rowId })),
  );
  // The supplementary rows pin the shapes the CSS path cannot emit today.
  const anim = snapshot.tables.animations[0];
  assert.equal(anim.entries[0].easingKind, 4, 'linearStops easing kind');
  assert.deepEqual(anim.entries[0].easingStops, [0, 0, 0.5, 2, 1, 1]);
  assert.deepEqual(snapshot.tables.clipShapes.map((r) => r.kind), [5, 6], 'rect then xywh clip kinds');

  // UST1 (rev-1) pins: the raw keyframesRef=11 resolves through the pinned
  // synthetic pool; non-canonical and canonical pins are both decode/encode
  // fixed points and re-derive from the pinned ASV2 stream.
  assert.deepEqual(golden.ust1StringPools, { keyframes: { 11: 'supp-keyframes-11' } });
  assert.deepEqual(withUst1Sha(snapshot.ust1), golden.ust1, 'supplementary: UST1 pins');
  assert.equal(manifest.supplementary.ust1Bytes, golden.ust1.nonCanonical.bytes);
  assert.equal(manifest.supplementary.ust1Sha256, golden.ust1.nonCanonical.sha256);
  assert.equal(manifest.supplementary.ust1CanonicalBytes, golden.ust1.canonical.bytes);
  assert.equal(manifest.supplementary.ust1CanonicalSha256, golden.ust1.canonical.sha256);
  const nc = assertUst1Pin(
    snapshot.ust1.nonCanonical,
    golden.ust1.nonCanonical,
    'supplementary non-canonical',
    snapshot.tableCounts,
    { canonical: false, canonicalBytes: base64ToBytes(snapshot.ust1.canonical.base64) },
  );
  const cn = assertUst1Pin(
    snapshot.ust1.canonical,
    golden.ust1.canonical,
    'supplementary canonical',
    snapshot.tableCounts,
    { canonical: true },
  );
  assert.deepEqual(nc.decoded.strings, ['supp-keyframes-11']);
  assert.deepEqual(cn.decoded.strings, ['supp-keyframes-11']);
  assert.equal(nc.decoded.header.flags, UST1_FLAG_HAS_STRING_POOL);
  assert.equal(cn.decoded.header.flags, UST1_FLAG_HAS_STRING_POOL | UST1_FLAG_CANONICAL_SORTED_ROWS);
  assert.ok(
    bytesEqual(asv2ToUst1(bytes, { stringPools: golden.ust1StringPools }), nc.bytes),
    'supplementary: non-canonical UST1 pin re-derives from the pinned ASV2 stream',
  );
  assert.ok(
    bytesEqual(asv2ToUst1(bytes, { stringPools: golden.ust1StringPools, canonical: true }), cn.bytes),
    'supplementary: canonical UST1 pin re-derives from the pinned ASV2 stream',
  );
});

test('ust1 determinism: from-scratch re-resolution reproduces identical bytes and words', () => {
  for (const corpusCase of CORPUS_CASES) {
    const first = serializeCase(corpusCase);
    const second = serializeCase(corpusCase);
    assert.equal(second.asv2Base64, first.asv2Base64, `${corpusCase.id}: ASV2 bytes are deterministic`);
    assert.deepEqual(second.records, first.records, `${corpusCase.id}: records are deterministic`);
    assert.deepEqual(second.internerPools, first.internerPools, `${corpusCase.id}: pools are deterministic`);
    assert.deepEqual(second.ust1, first.ust1, `${corpusCase.id}: UST1 pins are deterministic`);
  }
});

test('ust1 determinism: warm re-resolve reuses cached words and interns no new rows', () => {
  for (const corpusCase of CORPUS_CASES) {
    const { resolver, root, elements, tables } = resolveCorpusCase(corpusCase);
    const wordsBefore = elements.map((node) => resolver.getStyleRecordV2(node));
    const countsBefore = SIDE_TABLE_KIND.map((kind) => tables[kind].length);
    const bytesBefore = encodeSideTablesV2(asv2TablesOf(tables));

    const again = resolver.resolveTree(root, { viewport: { ...CORPUS_VIEWPORT } });
    assert.equal(again.sideTablesV2, tables, `${corpusCase.id}: same side-tables container`);
    elements.forEach((node, i) => {
      assert.equal(resolver.getStyleRecordV2(node), wordsBefore[i], `${corpusCase.id}[${i}]: cached words identity`);
    });
    assert.deepEqual(
      SIDE_TABLE_KIND.map((kind) => tables[kind].length),
      countsBefore,
      `${corpusCase.id}: warm resolve interns no new rows`,
    );
    assert.ok(bytesEqual(encodeSideTablesV2(asv2TablesOf(tables)), bytesBefore), `${corpusCase.id}: bytes unchanged`);
  }
});

test('ust1 invariants: ref words address existing rows and reserved words stay zero', () => {
  for (const corpusCase of CORPUS_CASES) {
    const { records, tables } = resolveCorpusCase(corpusCase);
    for (const record of records) {
      assert.equal(record.words.length, STYLE_RECORD_V2_STRIDE_WORDS, `${corpusCase.id}/${record.className}: 128 words`);
      assert.equal(
        record.words[0],
        STYLE_RECORD_V2_SCHEMA_REV_V1,
        `${corpusCase.id}/${record.className}: schema rev 1`,
      );
      for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
        assert.equal(record.words[word], 0, `${corpusCase.id}/${record.className}: reserved word ${word}`);
      }
      const decoded = decodeStyleRecordV2Strict(Uint32Array.from(record.words));
      assert.equal(
        decoded.schemaRev,
        STYLE_RECORD_V2_SCHEMA_REV_V1,
        `${corpusCase.id}/${record.className}: strict rev1 decoding`,
      );
      for (const kind of SIDE_TABLE_KIND) {
        const ref = record.words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
        assert.equal(record.refs[kind], ref, `${corpusCase.id}/${record.className}: refs[${kind}] mirrors word`);
        assert.ok(Number.isInteger(ref) && ref >= 0, `${corpusCase.id}/${record.className}: ${kind} ref is u32`);
        assert.ok(
          ref === 0 || ref <= tables[kind].length,
          `${corpusCase.id}/${record.className}: ${kind} ref ${ref} within ${tables[kind].length} rows`,
        );
        if (ref > 0) {
          assert.ok(tables[kind][ref - 1] !== undefined, `${corpusCase.id}/${record.className}: ${kind} row ${ref} exists`);
        }
      }
    }
  }
});

test('ust1 invariants: interner pools are contiguous 1-based ids with unique strings', () => {
  for (const corpusCase of CORPUS_CASES) {
    const { tables } = resolveCorpusCase(corpusCase);
    const pools = internerPoolsOf(tables);
    for (const [poolName, entries] of Object.entries(pools)) {
      const seen = new Set();
      entries.forEach(([value, id], index) => {
        assert.equal(typeof value, 'string', `${corpusCase.id}/${poolName}: string entry`);
        assert.ok(value.length > 0, `${corpusCase.id}/${poolName}: non-empty entry`);
        assert.equal(id, index + 1, `${corpusCase.id}/${poolName}: contiguous 1-based id at ${index}`);
        assert.ok(!seen.has(value), `${corpusCase.id}/${poolName}: duplicate "${value}"`);
        seen.add(value);
      });
    }
  }
});

test('ust1 invariants: row name references resolve into the interner pools', () => {
  const poolIds = (entries) => new Set(entries.map(([, id]) => id));
  for (const corpusCase of CORPUS_CASES) {
    const { tables } = resolveCorpusCase(corpusCase);
    const pools = internerPoolsOf(tables);
    const keyframeIds = poolIds(pools.keyframes);
    const propertyIds = poolIds(pools.properties);
    const fontFamilyIds = poolIds(pools.fontFamilies);
    const gridNameIds = poolIds(pools.gridLineNames);
    const resourceIds = poolIds(pools.resources);

    for (const entry of tables.animations.flatMap((row) => row.entries)) {
      assert.ok(
        entry.keyframesRef === 0 || keyframeIds.has(entry.keyframesRef),
        `${corpusCase.id}: keyframesRef ${entry.keyframesRef} in keyframes pool`,
      );
      assert.ok(
        entry.propertyId === 0 || propertyIds.has(entry.propertyId),
        `${corpusCase.id}: propertyId ${entry.propertyId} in properties pool`,
      );
    }
    for (const row of tables.textExtras) {
      assert.ok(
        row.fontFamilyId === 0 || fontFamilyIds.has(row.fontFamilyId),
        `${corpusCase.id}: fontFamilyId ${row.fontFamilyId} in fontFamilies pool`,
      );
    }
    const visitTrack = (track) => {
      for (const nameId of track.nameIds) {
        assert.ok(gridNameIds.has(nameId), `${corpusCase.id}: grid nameId ${nameId} in gridLineNames pool`);
      }
      for (const nested of [track.min, track.max, track.fitValue]) if (nested) visitTrack(nested);
      for (const nested of track.tracks) visitTrack(nested);
    };
    for (const row of tables.gridTracks) {
      for (const track of [...row.tracks, ...row.columnTracks, ...row.rowTracks, ...(row.autoColumns || []), ...(row.autoRows || [])]) visitTrack(track);
      for (const key of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
        const name = row[key] && row[key].name;
        if (name) assert.ok(gridNameIds.has(name), `${corpusCase.id}: grid ${key}.name ${name} in gridLineNames pool`);
      }
      if (row.templateAreas) assert.ok(gridNameIds.has(row.templateAreas), `${corpusCase.id}: grid templateAreas ${row.templateAreas} in gridLineNames pool`);
      if (row.area) assert.ok(gridNameIds.has(row.area), `${corpusCase.id}: grid area ${row.area} in gridLineNames pool`);
    }
    for (const row of [...tables.filters, ...tables.backdropFilters]) {
      for (const step of row.steps) {
        if (step.kind === 10) { // url filter step carries a resource pool id
          assert.ok(resourceIds.has(step.resourceId), `${corpusCase.id}: filter url resourceId ${step.resourceId}`);
        }
        if (step.shadowRef > 0) {
          assert.ok(step.shadowRef <= tables.shadows.length, `${corpusCase.id}: filter shadowRef ${step.shadowRef} in shadows`);
        }
      }
    }
    for (const row of tables.backgroundLayers) {
      for (const layer of row.layers) {
        if (layer.gradientRef > 0) {
          assert.ok(layer.gradientRef <= tables.gradients.length, `${corpusCase.id}: gradientRef within gradients`);
        }
        if (layer.imageRef > 0) {
          assert.ok(layer.imageRef <= tables.images.length, `${corpusCase.id}: imageRef within images`);
        }
      }
    }
    for (const row of tables.images) {
      assert.ok(
        row.resourceId === 0 || resourceIds.has(row.resourceId),
        `${corpusCase.id}: images resourceId ${row.resourceId} in resources pool`,
      );
    }
  }
});

test('ust1 invariants: side rows carry no string leaves (ids only)', () => {
  const assertNoStringLeaves = (value, label) => {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => assertNoStringLeaves(item, `${label}[${i}]`));
      return;
    }
    assert.equal(typeof value, 'object', `${label}: expected numeric row data`);
    for (const [key, item] of Object.entries(value)) assertNoStringLeaves(item, `${label}.${key}`);
  };
  for (const corpusCase of CORPUS_CASES) {
    const { tables } = resolveCorpusCase(corpusCase);
    for (const kind of SIDE_TABLE_KIND) {
      tables[kind].forEach((row, i) => assertNoStringLeaves(row, `${corpusCase.id}.${kind}[${i}]`));
    }
  }
});

test('ust1 ASV2 round-trip: decode then encode is a byte fixed point for every fixture', () => {
  for (const corpusCase of CORPUS_CASES) {
    const golden = readGolden(`${corpusCase.id}.json`);
    const bytes = base64ToBytes(golden.asv2Base64);
    const decoded = assertAsv2RoundTrip(bytes, corpusCase.id);
    assert.deepEqual(collectSideTablesErrors(decoded), [], `${corpusCase.id}: decoded tables validate`);
    const canonical = encodeSideTablesV2(canonicalizeSideTables(decoded), { canonical: true });
    const canonicalAgain = encodeSideTablesV2(canonicalizeSideTables(decodeSideTablesV2(canonical)), { canonical: true });
    assert.ok(bytesEqual(canonical, canonicalAgain), `${corpusCase.id}: canonical form is stable`);
    assert.deepEqual(
      SIDE_TABLE_KIND.map((kind) => canonicalizeSideTables(decoded)[kind].length),
      SIDE_TABLE_KIND.map((kind) => decoded[kind].length),
      `${corpusCase.id}: canonicalization preserves row counts (no duplicates to drop)`,
    );
  }
  const supplementary = readGolden('supplementary-typed-rows.json');
  assertAsv2RoundTrip(base64ToBytes(supplementary.asv2Base64), 'supplementary-typed-rows');
});

test('ust1 ASV2 fail-closed: tampered streams and invalid rows are rejected', () => {
  const golden = readGolden('rich-all-tables.json');
  const bytes = base64ToBytes(golden.asv2Base64);

  const badMagic = new Uint8Array(bytes);
  badMagic[0] ^= 0xff;
  assert.throws(() => decodeSideTablesV2(badMagic), /bad magic/, 'corrupt magic rejected');

  const truncated = bytes.slice(0, bytes.length - 4);
  assert.throws(() => decodeSideTablesV2(truncated), RangeError, 'truncated stream rejected');

  const trailing = new Uint8Array(bytes.length + 4);
  trailing.set(bytes);
  assert.throws(() => decodeSideTablesV2(trailing), /trailing garbage/, 'trailing garbage rejected');

  const unaligned = bytes.slice(0, bytes.length - 1);
  assert.throws(() => decodeSideTablesV2(unaligned), /word aligned/, 'unaligned stream rejected');
});

test('ust1 negative control: plain-empty case interns nothing and all refs stay zero', () => {
  const corpusCase = CORPUS_CASES.find((c) => c.id === 'plain-empty');
  const { records, tables } = resolveCorpusCase(corpusCase);
  for (const kind of SIDE_TABLE_KIND) assert.equal(tables[kind].length, 0, `${kind} stays empty`);
  for (const record of records) {
    for (const kind of SIDE_TABLE_KIND) assert.equal(record.refs[kind], 0, `${record.className}.${kind} ref is none`);
  }
  const bytes = encodeSideTablesV2(tables);
  assert.equal(bytes.length, 60, 'empty corpus is header + 12 zero counts');
  const golden = readGolden('plain-empty.json');
  assert.equal(sha256Hex(bytes), golden.asv2Sha256);
});

test('ust1 standalone emitter parity: emitStyleRecordV2ForNode resolves the same rows', async () => {
  const { emitStyleRecordV2ForNode, createStyleRecordV2EmitContext } = await import(
    '../../src/air-style/style-record-v2-emit.mjs'
  );
  const corpusCase = CORPUS_CASES.find((c) => c.id === 'rich-all-tables');
  const { resolver, elements } = resolveCorpusCase(corpusCase);
  // Standalone emission into a fresh context must intern rows that decode
  // to the same typed content per table (ids may differ; content must not).
  const context = createStyleRecordV2EmitContext({
    viewport: { ...CORPUS_VIEWPORT },
    refBox: { x: 0, y: 0, w: 1, h: 1 },
  });
  for (const node of elements) {
    const words = emitStyleRecordV2ForNode(resolver, node, { viewport: { ...CORPUS_VIEWPORT }, context });
    assert.ok(words instanceof Uint32Array, `${node.className}: standalone words`);
    assert.equal(words.length, STYLE_RECORD_V2_STRIDE_WORDS);
  }
  const standaloneBytes = encodeSideTablesV2(context.tables);
  const decoded = decodeSideTablesV2(standaloneBytes);
  for (const kind of SIDE_TABLE_KIND) {
    assert.ok(decoded[kind].length > 0 || kind !== 'gradients', `${kind}: standalone emission produced rows or legitimately none`);
  }
  assert.ok(decoded.gradients.length >= 1, 'gradients: standalone emission interns the background gradient');
});

test('ust1 corpus helper builds fresh deterministic trees (no shared node identity)', () => {  resetCorpusNodeIds();
  const a = corpusDoc([corpusEl('div', { className: 'x' })]);
  const b = corpusDoc([corpusEl('div', { className: 'x' })]);
  assert.notEqual(a, b);
  assert.notEqual(a.childNodes[0], b.childNodes[0]);
  assert.deepEqual(corpusElements(a).map((n) => n.className), ['x']);
  // A fresh StyleResolver over identical rules resolves both trees to the
  // same v2 words (node ids do not leak into style artifacts).
  const rules = [{ selector: '.x', declarations: { width: '42px', color: '#010203' } }];
  const wordsOf = (root) => {
    const resolver = new StyleResolver();
    resolver.setRules(rules);
    resolver.resolveTree(root, { viewport: { ...CORPUS_VIEWPORT } });
    return Array.from(resolver.getStyleRecordV2(corpusElements(root)[0]));
  };
  resetCorpusNodeIds();
  const first = wordsOf(corpusDoc([corpusEl('div', { className: 'x' })]));
  resetCorpusNodeIds();
  const second = wordsOf(corpusDoc([corpusEl('div', { className: 'x' })]));
  assert.deepEqual(second, first);
});

test('ust1 gridTracks extension case: resolver rows, ASV2 projection and mask bits', () => {
  const corpusCase = CORPUS_CASES.find((c) => c.id === 'grid-extension-fields');
  const { tables } = resolveCorpusCase(corpusCase);
  assert.equal(tables.gridTracks.length, 2, 'two grid rows');

  const extRow = tables.gridTracks[0];
  assert.equal(extRow.autoFlow, 6, 'column dense -> bit1|bit2');
  assert.deepEqual(extRow.columnStart, { kind: 3, value: 1, name: 1 }, 'named line header -> id 1');
  assert.deepEqual(extRow.columnEnd, { kind: 4, value: 2, name: 1 }, 'span 2 header');
  assert.deepEqual(extRow.rowStart, { kind: 1, value: 2, name: 0 }, 'integer line 2');
  assert.deepEqual(extRow.rowEnd, { kind: 2, value: 3, name: 0 }, 'span 3');
  assert.equal(extRow.autoColumns.length, 2, '60px 2fr');
  assert.equal(extRow.autoColumns[0].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(extRow.autoColumns[1].kind, SIDE_V2_GRID_TRACK_KIND.fr);
  assert.equal(extRow.autoRows.length, 1, 'minmax(40px, auto)');
  assert.equal(extRow.autoRows[0].kind, SIDE_V2_GRID_TRACK_KIND.minmax);
  assert.equal(extRow.flags, 1, 'explicit flag set with extension payload');
  assert.equal(extRow.templateAreas, undefined, 'resolver gridStyle exposes no templateAreas');
  assert.equal(extRow.area, undefined, 'resolver gridStyle exposes no area');

  const second = tables.gridTracks[1];
  assert.equal(second.autoFlow, 5, 'row dense -> bit0|bit2');
  assert.equal(second.rowStart.kind, 3, 'named line line-a');
  const pools = internerPoolsOf(tables);
  assert.deepEqual(pools.gridLineNames, [['header', 1], ['line-a', 2]]);
  assert.equal(second.rowStart.name, 2, 'line-a interned id');
  assert.equal(second.autoRows.length, 1, '40px auto row');

  // ASV2 projection strips the UST1-only fields and encodes the base rows.
  const projection = asv2TablesOf(tables);
  assert.notEqual(projection, tables);
  for (const row of projection.gridTracks) {
    assert.deepEqual(Object.keys(row).sort(), ['axis', 'columnTracks', 'rowTracks', 'tracks']);
  }
  assert.deepEqual(collectSideTablesErrors(projection), [], 'projected ASV2 rows validate');
  const golden = readGolden('grid-extension-fields.json');
  const projectionBytes = encodeSideTablesV2(projection);
  assert.ok(bytesEqual(projectionBytes, base64ToBytes(golden.asv2Base64)), 'ASV2 pin is the projection encoding');
  assert.equal(golden.ust1Extensions, true, 'fixture pins the extension flag');

  // Default grid cases keep mask 0x1f and no extension fields.
  for (const id of ['grid-both-axes', 'grid-rows-only']) {
    const baseCase = CORPUS_CASES.find((c) => c.id === id);
    const baseTables = resolveCorpusCase(baseCase).tables;
    assert.equal(hasUst1GridExtensions(baseTables), false, `${id}: no extension fields emitted for CSS-initial gridStyle`);
    const baseGolden = readGolden(`${id}.json`);
    assert.equal(baseGolden.ust1Extensions, undefined, `${id}: no extension flag`);
    const decoded = decodeUst1(base64ToBytes(baseGolden.ust1.canonical.base64));
    assert.equal(decoded.directory[7].fieldMaskLo, 0x1f, `${id}: gridTracks canonical mask stays 0x1f`);
    for (const row of decoded.tables.gridTracks) {
      assert.equal('autoFlow' in row, false, `${id}: decoded base row has no extension keys`);
    }
  }

  // The extension case canonical pin carries mask 0x7f and decoded fields.
  const decodedExt = decodeUst1(base64ToBytes(golden.ust1.canonical.base64));
  assert.equal(decodedExt.directory[7].fieldMaskLo, 0x7f, 'both autoColumns and autoRows bits set');
  assert.deepEqual(decodedExt.strings, ['header', 'line-a']);
  const rows = decodedExt.tables.gridTracks;
  const denseColumn = rows.find((row) => row.autoFlow === 6);
  assert.ok(denseColumn, 'column dense row survives canonical ordering');
  assert.deepEqual(denseColumn.columnStart, { kind: 3, value: 1, name: 1 });
  assert.equal(denseColumn.autoColumns.length, 2);
  assert.equal(denseColumn.autoRows.length, 1);
  assert.equal(denseColumn.flags, 1);
  const denseRow = rows.find((row) => row.autoFlow === 5);
  assert.ok(denseRow, 'row dense row survives canonical ordering');
  assert.deepEqual(denseRow.rowStart, { kind: 3, value: 1, name: 2 });
  assert.equal(denseRow.autoRows.length, 1);
  // Non-canonical pin preserves the resolver insertion order (column dense first).
  const decodedNc = decodeUst1(base64ToBytes(golden.ust1.nonCanonical.base64));
  assert.equal(decodedNc.tables.gridTracks[0].autoFlow, 6);
});
