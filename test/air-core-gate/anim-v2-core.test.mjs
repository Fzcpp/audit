// M307 (S2h-1) core anim-v2 test: the rebuilt core ABI v2/v3 artifacts
// (`crates/audit-core/dist-v2/audit_core.wasm` and `dist-v3/audit_core.wasm`)
// link `audit-anim-kernel/anim-v2` (enabled from the core `abi-v2` Cargo
// feature, inherited by `abi-v3`). `air_anim_sample` therefore accepts the two
// additive flag bits without any export or capability change:
//   - bit2 (0x4) `SAMPLE_FLAG_CONTEXT`: node table is an `ANC1` context
//     table (16-word header + AnimNodeRows + trailing 8-word pause entries);
//   - bit3 (0x8) `SAMPLE_FLAG_METADATA`: `ANM1` metadata block appended
//     after the `nodeCount * 128` sampled rows.
// Bits 4..31 stay rejected with status 2 and the default `air_anim_sample`
// behaviour (flags 0/1/2/3, no trailing block) is unchanged. Export surfaces
// stay 159 (v2) / 178 (v3) with the frozen 12 `air_anim_*` exports and
// capability masks 0xffe / 0x1ffe; the v1 artifact links no anim namespace.
// M331 rebuilt `dist-v2`/`dist-v3` deterministically against the M309 style
// kernel, keeping the anim-v2 extension flags linked with no export change.
// M374 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M346 render-plan KG-vis visibility slice and M369 style kernel,
// keeping the anim-v2 extension flags linked with no export change.
// M382 rebuilt `dist-v2`/`dist-v3`/`dist-v4` deterministically against the
// merged M378 render-plan S2f conic/repeating/unit-context slice (render
// abi-v6 default-off in the core), keeping the anim-v2 extension flags
// linked with no export change.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STATUS_INVALID_ARGUMENT,
  STATUS_INVALID_TREE,
  STATUS_OK,
  STATUS_SIDE_TABLES_NOT_SET,
  animationEntry,
  concatRows,
  encodeKey1,
  encodeUst1Doc,
  f32OfWord,
  makeNodeRow,
  makeStringPool,
  makeStyleRow,
  transitionEntry,
} from '../air-anim-kernel/wasm.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

const CORE_PROFILES = Object.freeze([
  {
    abi: 2,
    label: 'dist-v2',
    wasmPath: path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm'),
    expectedAbiVersion: 2,
    expectedCapabilities: 0xffe,
    expectedExports: 159,
  },
  {
    abi: 3,
    label: 'dist-v3',
    wasmPath: path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm'),
    expectedAbiVersion: 3,
    expectedCapabilities: 0x1ffe,
    expectedExports: 178,
  },
]);

const ANIM_EXPORTS = Object.freeze([
  'air_anim_abi_version',
  'air_anim_input_ensure',
  'air_anim_last_status',
  'air_anim_sample',
  'air_anim_session_free',
  'air_anim_session_new',
  'air_anim_set_keyframes',
  'air_anim_set_side_tables',
  'air_anim_side_tables_ptr',
  'air_anim_side_tables_word_count',
  'air_anim_styles_count',
  'air_anim_styles_ptr',
]);

const SAMPLE_FLAG_ANIMATIONS = 1;
const SAMPLE_FLAG_TRANSITIONS = 2;
const SAMPLE_FLAG_CONTEXT = 4;
const SAMPLE_FLAG_METADATA = 8;

const CONTEXT_MAGIC = 0x31434e41;
const CONTEXT_VERSION = 1;
const CONTEXT_HEADER_WORDS = 16;
const CONTEXT_FLAG_VIEWPORT = 1;
const CONTEXT_FLAG_ROOT_FONT_SIZE = 2;
const CONTEXT_FLAG_START_MS = 4;
const CONTEXT_FLAG_PAUSE_ELAPSED = 8;

const METADATA_MAGIC = 0x314d4e41;
const METADATA_VERSION = 1;
const METADATA_HEADER_WORDS = 16;
const METADATA_NODE_RECORD_WORDS = 12;

const f64Scratch = new DataView(new ArrayBuffer(8));

function f64Words(value) {
  f64Scratch.setFloat64(0, value, true);
  return [f64Scratch.getUint32(0, true), f64Scratch.getUint32(4, true)];
}

function readF64(words, at) {
  const view = new DataView(words.buffer, words.byteOffset, words.byteLength);
  return view.getFloat64(at * 4, true);
}

function pushF64(out, value) {
  for (const word of f64Words(value)) out.push(word);
  return out;
}

function readWords(exports, ptr, count) {
  if (count === 0) return new Uint32Array(0);
  assert.notEqual(ptr, 0, 'non-zero word count must return a non-null pointer');
  return new Uint32Array(exports.memory.buffer, ptr, count).slice();
}

function stageWords(exports, words) {
  const arr = words instanceof Uint32Array ? words : Uint32Array.from(words);
  const bytes = arr.length * 4;
  const ptr = exports.air_anim_input_ensure(bytes);
  assert.notEqual(ptr, 0, `air_anim_input_ensure(${bytes}) must return a non-null pointer`);
  if (bytes > 0) {
    new Uint8Array(exports.memory.buffer, ptr, bytes)
      .set(new Uint8Array(arr.buffer, arr.byteOffset, bytes));
  }
  return ptr;
}

class CoreAnimHarness {
  constructor(profile, exports) {
    this.profile = profile;
    this.exports = exports;
    this.openSessions = new Set();
  }

  newSession() {
    const handle = this.exports.air_anim_session_new();
    assert.ok(Number.isInteger(handle) && handle > 0, `${this.profile.label}: air_anim_session_new`);
    this.openSessions.add(handle);
    return handle;
  }

  freeSession(handle) {
    this.openSessions.delete(handle);
    assert.equal(this.exports.air_anim_session_free(handle), STATUS_OK, `${this.profile.label}: session_free`);
  }

  setSideTables(handle, bytes) {
    assert.equal(bytes.length % 4, 0, 'UST1 byte length must be 4-aligned');
    const words = new Uint32Array(bytes.length / 4);
    new Uint8Array(words.buffer).set(bytes);
    const ptr = stageWords(this.exports, words);
    return this.exports.air_anim_set_side_tables(handle, ptr, words.length);
  }

  setKeyframes(handle, words) {
    const arr = words instanceof Uint32Array ? words : Uint32Array.from(words);
    const ptr = stageWords(this.exports, arr);
    return this.exports.air_anim_set_keyframes(handle, ptr, arr.length);
  }

  sampleRaw(handle, timeMs, stylesWords, nodeWords, flags) {
    const styles = stylesWords instanceof Uint32Array ? stylesWords : Uint32Array.from(stylesWords);
    const nodes = nodeWords instanceof Uint32Array ? nodeWords : Uint32Array.from(nodeWords);
    const styleBytes = styles.length * 4;
    const nodeBytes = nodes.length * 4;
    const base = this.exports.air_anim_input_ensure(styleBytes + nodeBytes);
    assert.notEqual(base, 0, `${this.profile.label}: air_anim_input_ensure`);
    if (styleBytes > 0) {
      new Uint8Array(this.exports.memory.buffer, base, styleBytes)
        .set(new Uint8Array(styles.buffer, styles.byteOffset, styleBytes));
    }
    if (nodeBytes > 0) {
      new Uint8Array(this.exports.memory.buffer, base + styleBytes, nodeBytes)
        .set(new Uint8Array(nodes.buffer, nodes.byteOffset, nodeBytes));
    }
    const status = this.exports.air_anim_sample(
      handle,
      timeMs,
      base,
      styles.length,
      base + styleBytes,
      nodes.length,
      flags,
    );
    const count = this.exports.air_anim_styles_count(handle);
    const ptr = this.exports.air_anim_styles_ptr(handle);
    const lastStatus = this.exports.air_anim_last_status(handle);
    const rows = [];
    if (count > 0) {
      const flat = readWords(this.exports, ptr, count * 128);
      for (let i = 0; i < count; i += 1) rows.push(flat.slice(i * 128, (i + 1) * 128));
    }
    const sideWordCount = this.exports.air_anim_side_tables_word_count(handle);
    const sidePtr = this.exports.air_anim_side_tables_ptr(handle);
    const sideWords = readWords(this.exports, sidePtr, sideWordCount);
    return { status, count, ptr, rows, sideWords, lastStatus };
  }

  metadataBlock(handle, count) {
    const ptr = this.exports.air_anim_styles_ptr(handle);
    assert.notEqual(ptr, 0, `${this.profile.label}: metadata styles_ptr must be non-null`);
    const header = readWords(this.exports, ptr + count * 128 * 4, METADATA_HEADER_WORDS);
    const totalWords = header[13];
    assert.ok(
      totalWords >= METADATA_HEADER_WORDS + count * METADATA_NODE_RECORD_WORDS,
      `${this.profile.label}: ANM1 totalWords=${totalWords}`,
    );
    return readWords(this.exports, ptr + count * 128 * 4, totalWords);
  }
}

const coreCache = new Map();

async function loadCore(profile) {
  if (!coreCache.has(profile.abi)) {
    const bytes = fs.readFileSync(profile.wasmPath);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    coreCache.set(profile.abi, new CoreAnimHarness(profile, instance.exports));
  }
  return coreCache.get(profile.abi);
}

function opacityOf(row) {
  assert.equal(row[83] >>> 0, 1, 'opacity kind must be explicit (kind 1)');
  return f32OfWord(row[84]);
}

function assertOpacity(row, expected, label) {
  const actual = opacityOf(row);
  assert.ok(Math.abs(actual - expected) < 1e-5, `${label}: opacity ${actual} !== ${expected}`);
}

function fadeFixture() {
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear', fillMode: 'both' })] }],
    strings: pool.strings,
  };
  const keyframes = encodeKey1({
    keyframes: [{
      name: 'fade',
      frames: [
        { offset: 0, declarations: { opacity: '0' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
  });
  return { doc, keyframes, styleRow: makeStyleRow({ opacity: 0.25, animationsRef: 1 }), node: makeNodeRow({ nodeId: 7, styleRow: 0 }) };
}

function transitionFixture() {
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [transitionEntry(pool, { property: 'opacity', duration: 0.5, timing: 'linear' })] }],
    strings: pool.strings,
  };
  return { doc, node: makeNodeRow({ nodeId: 7, styleRow: 0 }) };
}

function contextHeader({
  nodeCount,
  flags = 0,
  pauseCount = 0,
  viewportWidth = 0,
  viewportHeight = 0,
  rootFontSize = 0,
  startMs = 0,
}) {
  const words = [
    CONTEXT_MAGIC,
    CONTEXT_VERSION,
    CONTEXT_HEADER_WORDS,
    nodeCount,
    flags,
    pauseCount,
    0,
    0,
  ];
  pushF64(words, viewportWidth);
  pushF64(words, viewportHeight);
  pushF64(words, rootFontSize);
  pushF64(words, startMs);
  return Uint32Array.from(words);
}

function pauseEntry(nodeRow, recordIndex, elapsedMs) {
  const words = [nodeRow, recordIndex];
  pushF64(words, elapsedMs);
  words.push(0, 0, 0, 0);
  return Uint32Array.from(words);
}

function contextTable({ header, nodes, pauses = [] }) {
  return concatRows([header, ...nodes, ...pauses]);
}

test('M307 rebuilt core abi 2/3 accepts anim-v2 flags 4/8 and rejects bits 4..31', async () => {
  for (const profile of CORE_PROFILES) {
    const core = await loadCore(profile);
    const exports = core.exports;
    const exportedFunctions = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(profile.wasmPath)))
      .filter((entry) => entry.kind === 'function')
      .map((entry) => entry.name);
    assert.equal(exportedFunctions.length, profile.expectedExports - 3, `${profile.label}: function export count`);
    assert.deepEqual(
      exportedFunctions.filter((name) => name.startsWith('air_anim_')).sort(),
      [...ANIM_EXPORTS].sort(),
      `${profile.label}: air_anim_* export surface stays the frozen 12 functions`,
    );
    assert.equal(exports.air_core_abi_version(), profile.expectedAbiVersion, `${profile.label}: core abi version`);
    assert.equal(exports.air_core_capabilities(), profile.expectedCapabilities, `${profile.label}: core capabilities`);
    assert.equal(exports.air_anim_abi_version(), 1, `${profile.label}: anim namespace ABI stays 1`);

    const handle = core.newSession();
    try {
      // Flags are validated before the side-tables gate: accepted anim-v2
      // bits reach STATUS_SIDE_TABLES_NOT_SET (3), unknown bits return
      // STATUS_INVALID_ARGUMENT (2) exactly as the pre-M307 core did.
      const accepted = [
        [0, STATUS_SIDE_TABLES_NOT_SET],
        [1, STATUS_SIDE_TABLES_NOT_SET],
        [2, STATUS_SIDE_TABLES_NOT_SET],
        [3, STATUS_SIDE_TABLES_NOT_SET],
        [SAMPLE_FLAG_CONTEXT, STATUS_SIDE_TABLES_NOT_SET],
        [SAMPLE_FLAG_METADATA, STATUS_SIDE_TABLES_NOT_SET],
        [SAMPLE_FLAG_CONTEXT | SAMPLE_FLAG_METADATA, STATUS_SIDE_TABLES_NOT_SET],
        [SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_CONTEXT | SAMPLE_FLAG_METADATA, STATUS_SIDE_TABLES_NOT_SET],
      ];
      for (const [flags, expected] of accepted) {
        const basis = core.sampleRaw(handle, 0, [], [], flags);
        assert.equal(basis.status, expected, `${profile.label}: flags=${flags} status`);
        assert.equal(basis.lastStatus, expected, `${profile.label}: flags=${flags} last_status`);
      }
      for (const flags of [1 << 4, 1 << 5, 0x10 | SAMPLE_FLAG_ANIMATIONS, 0xffffffff]) {
        const res = core.sampleRaw(handle, 0, [], [], flags);
        assert.equal(res.status, STATUS_INVALID_ARGUMENT, `${profile.label}: flags=${flags} must be rejected`);
        assert.equal(res.lastStatus, STATUS_INVALID_ARGUMENT, `${profile.label}: flags=${flags} last_status`);
      }
    } finally {
      core.freeSession(handle);
    }
  }
});

test('M307 rebuilt core keeps default sampling behavior intact without flags 4/8', async () => {
  for (const profile of CORE_PROFILES) {
    const core = await loadCore(profile);
    const { doc, keyframes, styleRow, node } = fadeFixture();
    const handle = core.newSession();
    try {
      assert.equal(core.setSideTables(handle, encodeUst1Doc(doc)), STATUS_OK, `${profile.label}: set_side_tables`);
      assert.equal(core.setKeyframes(handle, keyframes), STATUS_OK, `${profile.label}: set_keyframes`);

      const off = core.sampleRaw(handle, 500, concatRows([styleRow]), concatRows([node]), 0);
      assert.equal(off.status, STATUS_OK, `${profile.label}: flags=0`);
      assert.equal(off.count, 1);
      assertOpacity(off.rows[0], 0.25, `${profile.label}: flags=0 static opacity`);

      const anim = core.sampleRaw(handle, 500, concatRows([styleRow]), concatRows([node]), SAMPLE_FLAG_ANIMATIONS);
      assert.equal(anim.status, STATUS_OK, `${profile.label}: flags=1`);
      assert.equal(anim.count, 1);
      assertOpacity(anim.rows[0], 0.5, `${profile.label}: flags=1 opacity at 500ms`);
      assert.equal(anim.sideWords.length, 0, `${profile.label}: flags=1 emits no output side tables`);

      const both = core.sampleRaw(handle, 500, concatRows([styleRow]), concatRows([node]), 3);
      assert.equal(both.status, STATUS_OK, `${profile.label}: flags=3`);
      assert.equal(both.count, 1);
      assert.deepEqual(both.rows[0], anim.rows[0], `${profile.label}: flags=3 row equals flags=1 without transitions`);
    } finally {
      core.freeSession(handle);
    }

    // Stateful transition registry (flags 2) still starts/settles tracks.
    const { doc: tdoc, node: tnode } = transitionFixture();
    const thandle = core.newSession();
    try {
      assert.equal(core.setSideTables(thandle, encodeUst1Doc(tdoc)), STATUS_OK, `${profile.label}: transition set_side_tables`);
      const frame = (timeMs, opacity, label) => {
        const row = makeStyleRow({ opacity, animationsRef: 1 });
        const res = core.sampleRaw(thandle, timeMs, concatRows([row]), concatRows([tnode]), SAMPLE_FLAG_TRANSITIONS);
        assert.equal(res.status, STATUS_OK, `${profile.label}: transition ${label}`);
        assert.equal(res.count, 1);
        return res;
      };
      assertOpacity(frame(0, 1, 'baseline').rows[0], 1.0, `${profile.label}: transition baseline`);
      assertOpacity(frame(100, 0, 'start').rows[0], 1.0, `${profile.label}: transition starts at from value`);
      assertOpacity(frame(350, 0, 'mid').rows[0], 0.5, `${profile.label}: transition mid value`);
      assertOpacity(frame(600, 0, 'settle').rows[0], 0.0, `${profile.label}: transition settled to value`);
    } finally {
      core.freeSession(thandle);
    }
  }
});

test('M307 SAMPLE_FLAG_METADATA appends the ANM1 block on the rebuilt core', async () => {
  for (const profile of CORE_PROFILES) {
    const core = await loadCore(profile);
    const { doc, keyframes, styleRow, node } = fadeFixture();
    const handle = core.newSession();
    try {
      assert.equal(core.setSideTables(handle, encodeUst1Doc(doc)), STATUS_OK);
      assert.equal(core.setKeyframes(handle, keyframes), STATUS_OK);

      const flags = SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_METADATA;
      const res = core.sampleRaw(handle, 500, concatRows([styleRow]), concatRows([node]), flags);
      assert.equal(res.status, STATUS_OK, `${profile.label}: flags=1|8`);
      assert.equal(res.count, 1, `${profile.label}: styles_count stays the node count`);
      assertOpacity(res.rows[0], 0.5, `${profile.label}: metadata flag leaves rows unchanged`);

      const meta = core.metadataBlock(handle, res.count);
      assert.equal(meta[0] >>> 0, METADATA_MAGIC, `${profile.label}: ANM1 magic`);
      assert.equal(meta[1], METADATA_VERSION, `${profile.label}: ANM1 version`);
      assert.equal(meta[2], METADATA_HEADER_WORDS, `${profile.label}: ANM1 headerWords`);
      assert.equal(meta[3], 1, `${profile.label}: ANM1 nodeCount`);
      assert.equal(meta[4], METADATA_NODE_RECORD_WORDS, `${profile.label}: ANM1 nodeRecordWords`);
      assert.equal(meta[5], 0, `${profile.label}: no track words (tracksOffsetWords)`);
      assert.equal(meta[6], 0, `${profile.label}: tracksWordCount`);
      assert.equal(meta[7], 0, `${profile.label}: totalStartedCount`);
      assert.equal(meta[8], 0, `${profile.label}: totalRetargetedCount`);
      assert.equal(meta[9], 0, `${profile.label}: totalSettledCount`);
      assert.equal(meta[10], 0, `${profile.label}: totalRunningCount`);
      assert.equal(meta[11], 0, `${profile.label}: trackRecordCount`);
      assert.equal(meta[12], 0, `${profile.label}: metadataFlags`);
      assert.equal(meta[13], 28, `${profile.label}: ANM1 totalWords = 16 + 12`);
      assert.equal(meta[14], 0);
      assert.equal(meta[15], 0);

      const record = meta.slice(16, 28);
      assert.equal(record[0], 1, `${profile.label}: overrideMask opacity bit 0`);
      assert.equal(record[1], 0, `${profile.label}: transitionMask`);
      assert.deepEqual([...record.slice(2, 7)], [0, 0, 0, 0, 0], `${profile.label}: transition counters`);
      assert.equal(record[7], 0, `${profile.label}: trackRecordOffset`);
      assert.equal(record[8], 0, `${profile.label}: trackRecordCount`);
      assert.equal(record[9], 7, `${profile.label}: nodeId`);
      assert.equal(record[10], 0, `${profile.label}: pseudo`);
      assert.equal(record[11], 0, `${profile.label}: reserved`);

      // Empty tree with the metadata flag: 16-word header only, styles_count 0,
      // styles pointer non-null (ABI.md ANM1 empty-tree rule).
      const empty = core.sampleRaw(handle, 0, [], [], SAMPLE_FLAG_METADATA);
      assert.equal(empty.status, STATUS_OK, `${profile.label}: empty tree metadata`);
      assert.equal(empty.count, 0);
      assert.notEqual(empty.ptr, 0, `${profile.label}: empty-tree metadata pointer must be non-null`);
      const emptyMeta = core.metadataBlock(handle, 0);
      assert.equal(emptyMeta.length, 16, `${profile.label}: empty-tree ANM1 header words`);
      assert.equal(emptyMeta[0] >>> 0, METADATA_MAGIC);
      assert.equal(emptyMeta[3], 0, `${profile.label}: empty-tree nodeCount`);
      assert.equal(emptyMeta[13], 16, `${profile.label}: empty-tree totalWords`);
    } finally {
      core.freeSession(handle);
    }
  }
});

test('M307 SAMPLE_FLAG_CONTEXT parses ANC1 startMs and pause elapsed and fails closed', async () => {
  for (const profile of CORE_PROFILES) {
    const core = await loadCore(profile);
    const { doc, keyframes, styleRow, node } = fadeFixture();
    const handle = core.newSession();
    try {
      assert.equal(core.setSideTables(handle, encodeUst1Doc(doc)), STATUS_OK);
      assert.equal(core.setKeyframes(handle, keyframes), STATUS_OK);
      const styles = concatRows([styleRow]);
      const nodes = [node];

      const plain = core.sampleRaw(handle, 600, styles, concatRows(nodes), SAMPLE_FLAG_ANIMATIONS);
      assert.equal(plain.status, STATUS_OK);
      assertOpacity(plain.rows[0], 0.6, `${profile.label}: plain t=600`);

      // startMs shifts the animation clock: elapsed = 600 - 100 = 500 -> 0.5.
      const startHeader = contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_START_MS, startMs: 100 });
      const shifted = core.sampleRaw(
        handle,
        600,
        styles,
        contextTable({ header: startHeader, nodes }),
        SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT,
      );
      assert.equal(shifted.status, STATUS_OK, `${profile.label}: startMs context`);
      assertOpacity(shifted.rows[0], 0.5, `${profile.label}: startMs=100 shifts elapsed to 500ms`);

      // Pause elapsed replaces the record elapsed regardless of the sample time.
      const pauseHeader = contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_PAUSE_ELAPSED, pauseCount: 1 });
      const paused = core.sampleRaw(
        handle,
        0,
        styles,
        contextTable({ header: pauseHeader, nodes, pauses: [pauseEntry(0, 0, 750)] }),
        SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT,
      );
      assert.equal(paused.status, STATUS_OK, `${profile.label}: pause elapsed context`);
      assertOpacity(paused.rows[0], 0.75, `${profile.label}: pause elapsed 750ms`);

      // Both fields together: pause elapsed wins over time - startMs.
      const bothHeader = contextHeader({
        nodeCount: 1,
        flags: CONTEXT_FLAG_START_MS | CONTEXT_FLAG_PAUSE_ELAPSED,
        pauseCount: 1,
        startMs: 100,
      });
      const bothCtx = core.sampleRaw(
        handle,
        600,
        styles,
        contextTable({ header: bothHeader, nodes, pauses: [pauseEntry(0, 0, 250)] }),
        SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT,
      );
      assert.equal(bothCtx.status, STATUS_OK, `${profile.label}: startMs + pause elapsed`);
      assertOpacity(bothCtx.rows[0], 0.25, `${profile.label}: pause elapsed overrides shifted clock`);

      // Context + metadata flags together: ANM1 block reflects the context sample.
      const combined = core.sampleRaw(
        handle,
        600,
        styles,
        contextTable({ header: bothHeader, nodes, pauses: [pauseEntry(0, 0, 250)] }),
        SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT | SAMPLE_FLAG_METADATA,
      );
      assert.equal(combined.status, STATUS_OK, `${profile.label}: context + metadata`);
      assertOpacity(combined.rows[0], 0.25, `${profile.label}: context + metadata row`);
      const combinedMeta = core.metadataBlock(handle, combined.count);
      assert.equal(combinedMeta[0] >>> 0, METADATA_MAGIC);
      assert.equal(combinedMeta[13], 28);
      assert.equal(combinedMeta[16], 1, `${profile.label}: combined overrideMask opacity`);

      // Fail-closed validation: malformed ANC1 tables return status 2 and
      // leave the previous successful outputs untouched.
      const prevRow = combined.rows[0].slice();
      const badCases = [
        ['bad magic', () => {
          const h = contextHeader({ nodeCount: 1 });
          h[0] = 0x31434e42;
          return contextTable({ header: h, nodes });
        }],
        ['bad version', () => {
          const h = contextHeader({ nodeCount: 1 });
          h[1] = 2;
          return contextTable({ header: h, nodes });
        }],
        ['bad headerWords', () => {
          const h = contextHeader({ nodeCount: 1 });
          h[2] = 12;
          return contextTable({ header: h, nodes });
        }],
        ['unknown context flag', () => contextTable({
          header: contextHeader({ nodeCount: 1, flags: 1 << 4 }),
          nodes,
        })],
        ['word count mismatch', () => concatRows([contextHeader({ nodeCount: 1 }), node, new Uint32Array(8)])],
        ['pause without flag bit3', () => contextTable({
          header: contextHeader({ nodeCount: 1, pauseCount: 1 }),
          nodes,
          pauses: [pauseEntry(0, 0, 100)],
        })],
        ['pause record out of range', () => contextTable({
          header: contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_PAUSE_ELAPSED, pauseCount: 1 }),
          nodes,
          pauses: [pauseEntry(0, 1, 100)],
        })],
        ['unsorted pause entries', () => contextTable({
          header: contextHeader({ nodeCount: 2, flags: CONTEXT_FLAG_PAUSE_ELAPSED, pauseCount: 2 }),
          nodes: [node, node],
          pauses: [pauseEntry(0, 1, 100), pauseEntry(0, 0, 200)],
        })],
        ['pause reserved word non-zero', () => {
          const entry = pauseEntry(0, 0, 100);
          entry[4] = 1;
          return contextTable({
            header: contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_PAUSE_ELAPSED, pauseCount: 1 }),
            nodes,
            pauses: [entry],
          });
        }],
        ['negative viewport', () => contextTable({
          header: contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_VIEWPORT, viewportWidth: -1 }),
          nodes,
        })],
        ['negative rootFontSize', () => contextTable({
          header: contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_ROOT_FONT_SIZE, rootFontSize: -4 }),
          nodes,
        })],
      ];
      // Non-finite startMs (NaN) with the startMs flag set is also rejected.
      const nanHeader = contextHeader({ nodeCount: 1, flags: CONTEXT_FLAG_START_MS });
      nanHeader.set(f64Words(Number.NaN), 14);
      badCases.push(['non-finite startMs', () => contextTable({ header: nanHeader, nodes })]);
      for (const [name, build] of badCases) {
        const res = core.sampleRaw(
          handle,
          600,
          styles,
          build(),
          SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT,
        );
        assert.equal(res.status, STATUS_INVALID_ARGUMENT, `${profile.label}: ${name} must fail closed`);
        assert.equal(res.lastStatus, STATUS_INVALID_ARGUMENT, `${profile.label}: ${name} last_status`);
      }
      const afterFailure = core.sampleRaw(
        handle,
        600,
        styles,
        contextTable({ header: bothHeader, nodes, pauses: [pauseEntry(0, 0, 250)] }),
        SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT,
      );
      assert.equal(afterFailure.status, STATUS_OK);
      assert.deepEqual(afterFailure.rows[0], prevRow, `${profile.label}: failed context samples are atomic`);

      // Malformed AnimNodeRow inside the ANC1 table is still STATUS_INVALID_TREE (7).
      const badNode = makeNodeRow({ nodeId: 7, styleRow: 0, pseudo: 3 });
      const badNodeRes = core.sampleRaw(
        handle,
        600,
        styles,
        contextTable({ header: contextHeader({ nodeCount: 1 }), nodes: [badNode] }),
        SAMPLE_FLAG_ANIMATIONS | SAMPLE_FLAG_CONTEXT,
      );
      assert.equal(badNodeRes.status, STATUS_INVALID_TREE, `${profile.label}: malformed node inside ANC1`);
      assert.equal(badNodeRes.lastStatus, STATUS_INVALID_TREE);
    } finally {
      core.freeSession(handle);
    }
  }
});

test('M307 SAMPLE_FLAG_METADATA reports transition counters and track records on the rebuilt core', async () => {
  for (const profile of CORE_PROFILES) {
    const core = await loadCore(profile);
    const { doc, node } = transitionFixture();
    const handle = core.newSession();
    try {
      assert.equal(core.setSideTables(handle, encodeUst1Doc(doc)), STATUS_OK);
      const flags = SAMPLE_FLAG_TRANSITIONS | SAMPLE_FLAG_METADATA;
      const sample = (timeMs, opacity) => {
        const row = makeStyleRow({ opacity, animationsRef: 1 });
        const res = core.sampleRaw(handle, timeMs, concatRows([row]), concatRows([node]), flags);
        assert.equal(res.status, STATUS_OK, `${profile.label}: transition metadata t=${timeMs}`);
        assert.equal(res.count, 1);
        const meta = core.metadataBlock(handle, res.count);
        assert.equal(meta[0] >>> 0, METADATA_MAGIC, `${profile.label}: ANM1 magic`);
        assert.equal(meta[1], METADATA_VERSION);
        assert.equal(meta[2], METADATA_HEADER_WORDS);
        assert.equal(meta[3], 1);
        assert.equal(meta[4], METADATA_NODE_RECORD_WORDS);
        assert.equal(meta[13], meta.length, `${profile.label}: header totalWords equals block length`);
        return { res, meta, record: meta.slice(16, 28) };
      };

      // Baseline t=0: no tracks, no counters.
      const baseline = sample(0, 1.0);
      assertOpacity(baseline.res.rows[0], 1.0, `${profile.label}: baseline`);
      assert.equal(baseline.meta[5], 0);
      assert.equal(baseline.meta[6], 0);
      assert.equal(baseline.meta[11], 0);
      assert.deepEqual([...baseline.record], [0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0]);

      // t=100 opacity 1 -> 0: a track starts at 100 and samples `from` (1.0).
      const started = sample(100, 0.0);
      assertOpacity(started.res.rows[0], 1.0, `${profile.label}: track starts at from`);
      assert.equal(started.meta[7], 1, `${profile.label}: totalStartedCount`);
      assert.equal(started.meta[8], 0);
      assert.equal(started.meta[9], 0);
      assert.equal(started.meta[10], 1, `${profile.label}: totalRunningCount`);
      assert.equal(started.meta[11], 1, `${profile.label}: trackRecordCount`);
      assert.equal(started.meta[5], 28, `${profile.label}: tracksOffsetWords = 16 + 12`);
      assert.equal(started.meta[6], 20, `${profile.label}: tracksWordCount = 20`);
      assert.equal(started.meta[13], 48, `${profile.label}: totalWords = 16 + 12 + 20`);
      assert.deepEqual(
        [...started.record],
        [1, 1, 1, 0, 0, 1, 1, 28, 1, 7, 0, 0],
        `${profile.label}: started node record`,
      );
      const track = started.meta.slice(28);
      assert.equal(track.length, 20, `${profile.label}: opacity track record words`);
      assert.equal(track[0], 0, `${profile.label}: opacity track kind 0`);
      assert.equal(track[1], 20, `${profile.label}: recordWords`);
      assert.ok(Math.abs(readF64(track, 2) - 100) < 1e-9, `${profile.label}: track startTimeMs 100`);
      assert.ok(Math.abs(readF64(track, 4) - 500) < 1e-9, `${profile.label}: track durationMs 500`);
      assert.ok(Math.abs(readF64(track, 6)) < 1e-9, `${profile.label}: track delayMs 0`);
      assert.deepEqual([...track.slice(8, 16)], [1, 1, 0, 0, 0, 0, 0, 0], `${profile.label}: linear easing`);
      assert.ok(Math.abs(readF64(track, 16) - 1) < 1e-9, `${profile.label}: track from 1`);
      assert.ok(Math.abs(readF64(track, 18)) < 1e-9, `${profile.label}: track to 0`);

      // t=350 mid track: value 0.5, no new counters, same track start.
      const mid = sample(350, 0.0);
      assertOpacity(mid.res.rows[0], 0.5, `${profile.label}: mid track value`);
      assert.equal(mid.meta[7], 0);
      assert.equal(mid.meta[11], 1);
      assert.deepEqual(
        [...mid.record.slice(0, 9)],
        [1, 1, 0, 0, 0, 1, 1, 28, 1],
        `${profile.label}: mid node record`,
      );
      assert.ok(Math.abs(readF64(mid.meta.slice(28), 2) - 100) < 1e-9, `${profile.label}: mid track start stays 100`);

      // t=400 retarget (opacity back to 1) while active: retarget from the
      // exact interpolated value 0.4 at the interruption instant; the new
      // track starts at 400.
      const retarget = sample(400, 1.0);
      assertOpacity(retarget.res.rows[0], 0.4, `${profile.label}: retarget value at 400ms`);
      assert.equal(retarget.meta[7], 0, `${profile.label}: retarget starts no new track`);
      assert.equal(retarget.meta[8], 1, `${profile.label}: totalRetargetedCount`);
      assert.equal(retarget.meta[9], 0);
      assert.equal(retarget.meta[10], 1);
      assert.equal(retarget.meta[11], 1);
      assert.deepEqual(
        [...retarget.record.slice(0, 9)],
        [1, 1, 0, 1, 0, 1, 1, 28, 1],
        `${profile.label}: retarget node record`,
      );
      const retargetTrack = retarget.meta.slice(28);
      assert.equal(retargetTrack[0], 0, `${profile.label}: retarget track kind`);
      assert.ok(Math.abs(readF64(retargetTrack, 2) - 400) < 1e-9, `${profile.label}: retarget start 400`);
      assert.ok(Math.abs(readF64(retargetTrack, 16) - 0.4) < 1e-6, `${profile.label}: retarget from 0.4`);
      assert.ok(Math.abs(readF64(retargetTrack, 18) - 1) < 1e-9, `${profile.label}: retarget to 1`);

      // t=950: the 400+500 track settled and dropped, no overrides.
      const settled = sample(950, 1.0);
      assertOpacity(settled.res.rows[0], 1.0, `${profile.label}: settled value`);
      assert.equal(settled.meta[5], 0, `${profile.label}: no track words after settle`);
      assert.equal(settled.meta[6], 0);
      assert.equal(settled.meta[7], 0);
      assert.equal(settled.meta[8], 0);
      assert.equal(settled.meta[9], 1, `${profile.label}: totalSettledCount`);
      assert.equal(settled.meta[10], 0);
      assert.equal(settled.meta[11], 0, `${profile.label}: no active tracks after settle`);
      assert.equal(settled.meta[13], 28, `${profile.label}: settled totalWords = 16 + 12`);
      assert.deepEqual(
        [...settled.record],
        [0, 0, 0, 0, 1, 0, 0, 0, 0, 7, 0, 0],
        `${profile.label}: settled node record`,
      );
    } finally {
      core.freeSession(handle);
    }
  }
});
