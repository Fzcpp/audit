# audit-anim-kernel ABI — `air_anim_*` (namespace ABI v1, core ABI v2 Phase 6/4d)

Core capability bit: `CAP_ANIM = 0x400` (M199 §6). Namespace ABI version
`air_anim_abi_version() = 1`, independent of `air_core_abi_version` (v2).
Standalone wasm exports: 12 functions + `memory` / `__data_end` /
`__heap_base` = 15 exports, 0 imports.

## Exports

| export | signature | returns |
|---|---|---|
| `air_anim_abi_version` | `() -> u32` | `1` |
| `air_anim_session_new` | `() -> u32` | 1-based handle, `0` on failure |
| `air_anim_session_free` | `(handle: u32) -> u32` | `0` ok, `1` invalid handle |
| `air_anim_input_ensure` | `(bytes: u32) -> *mut u8` | staging base pointer (`0` on cap/alloc failure) |
| `air_anim_set_side_tables` | `(handle: u32, ptr: *const u32, word_count: u32) -> u32` | status |
| `air_anim_set_keyframes` | `(handle: u32, ptr: *const u32, word_count: u32) -> u32` | status |
| `air_anim_sample` | `(handle: u32, time_ms: f64, styles_ptr: *const u32, style_word_count: u32, tree_ptr: *const u32, node_word_count: u32, flags: u32) -> u32` | status |
| `air_anim_styles_ptr` | `(handle: u32) -> *const u32` | sampled rows (`node_count * 128` words), `0` when empty/invalid |
| `air_anim_styles_count` | `(handle: u32) -> u32` | sampled row count (= AnimNodeRow count) |
| `air_anim_side_tables_ptr` | `(handle: u32) -> *const u32` | output UST1 words, `0` when empty/invalid |
| `air_anim_side_tables_word_count` | `(handle: u32) -> u32` | output UST1 word count (`0` when no override) |
| `air_anim_last_status` | `(handle: u32) -> u32` | status of last mutating call (`1` invalid handle) |

### Status codes

| code | name | meaning |
|---:|---|---|
| 0 | `STATUS_OK` | success |
| 1 | `STATUS_INVALID_HANDLE` | zero or freed handle |
| 2 | `STATUS_INVALID_ARGUMENT` | bad flags, non-finite time, misaligned/null pointer with non-zero length, wasm memory out-of-bounds, misaligned row-table length, over-cap count |
| 3 | `STATUS_SIDE_TABLES_NOT_SET` | `sample` before a successful `set_side_tables` |
| 4 | `STATUS_INVALID_SIDE_TABLES` | UST1 decode/validation failed, canonical stream (header flag bit0 set), semantically invalid `animations` row, or input not re-encodable for output side tables |
| 5 | `STATUS_INVALID_KEYFRAMES` | KEY1 magic/version/flags/offsets/overlap/refs/UTF-8/duplicates/offset range/declaration syntax invalid |
| 6 | `STATUS_INVALID_STYLE_ROWS` | 128-word StyleRecord v2 row invalid (schema rev, reserved words, rev1 word 125 mask/row mismatch, enum/kind, non-finite paint value, out-of-range side ref) |
| 7 | `STATUS_INVALID_TREE` | 8-word AnimNodeRow table invalid (bounds, pseudo, flags/reserved, parent cycle) |
| 8 | `STATUS_INTERNAL_ERROR` | internal failure (e.g. output UST1 re-encode) |

Mutating calls (`set_side_tables`, `set_keyframes`, `sample`) are atomic: a
failed call leaves the previous side tables, keyframes, outputs and
transition registry state untouched and only updates `last_status`.
`sample` works on a snapshot of the transition registry and commits it only
after every node row and the output UST1 stream were produced, so a failure in
a later node (status 6/8) cannot advance tracks started by earlier nodes.
`air_anim_last_status` returns the last result code; successful calls set it
to 0.

### Pointer lifetime and staging

- Output pointers returned by `styles_ptr` / `side_tables_ptr` are valid
  until the next successful mutating call on that session or a
  `memory.grow`; JS must rebuild typed views from `memory.buffer` after any
  call.
- `air_anim_input_ensure(bytes)` returns a pointer into a per-namespace
  thread-local staging buffer (cap 64 MiB, inclusive; `bytes == 0` returns a
  valid non-null pointer; over-cap returns 0). The pointer is invalidated by
  the next `air_anim_input_ensure` call.
- `air_anim_sample` takes two input tables from one staging allocation: call
  `air_anim_input_ensure(styleBytes + nodeBytes)`, write the style words at
  `base` and the AnimNodeRow words at `base + styleBytes` (4-byte aligned),
  then pass both pointers. When a table's word count is 0 its pointer may be
  null.

## UST1 side-table input

`air_anim_set_side_tables` accepts a complete **non-canonical UST1 v1**
stream (see `crates/audit-ust1/README.md`): 16-word header, 12-table
directory, 12 typed tables, single merged UTF-8 string pool (StringId =
1-based index), FNV-1a checksum. Requirements:

- Header flag bit0 (canonical sorted/deduped rows) must be clear: runtime
  row ids must stay aligned with StyleRecord v2 side-ref words.
- All 12 tables are decoded and validated by `audit-ust1`; the stream must be
  re-encodable with the canonical field masks (needed when the output
  side-table stream is produced).
- Table 8 `animations` rows are decoded semantically and every row must be
  valid (fail-closed): entry kind 1 animation (`propertyId == 0`,
  keyframesRef string id 0 = `none`; easing kind 1 keyword / 2 cubic-bezier
  (x1,x2 ∈ [0,1]) / 3 steps (count ≥ 1, jump-none count ≥ 2); iteration kind
  1 finite (> 0) / 2 infinite; direction 1..4; fill mode 1..4; play state
  1..2) or entry kind 2 transition (`keyframesRef == 0`, `propertyId != 0`,
  iteration kind/count 0; easing as above).
- The merged string pool supplies keyframe names (`keyframesRef`) and
  transition property names (`propertyId`).

## KEY1 keyframes blob (u32 words, little-endian)

Header 12 words:

| word | field |
|---:|---|
| 0 | magic `0x3159454B` ("KEY1") |
| 1 | version `1` |
| 2 | flags (must be 0) |
| 3 | totalWords (must equal stream length) |
| 4 | stringCount |
| 5 | stringPoolOffsetWords (0 iff stringCount == 0) |
| 6 | keyframeCount |
| 7 | keyframeOffsetWords (0 iff keyframeCount == 0) |
| 8 | stopCount |
| 9 | stopOffsetWords (0 iff stopCount == 0) |
| 10..11 | reserved 0 |

- KeyframeRow stride 4 u32: `[name_string_id (nonzero), stop_start, stop_count (>=1), reserved 0]`.
  Names are trimmed; keyframes with the same lowercase name are rejected
  (`DuplicateKeyframe`); lookup is trim + lowercase.
- StopRow stride 4 u32: `[offset f32 bits (finite, 0..=1), declaration_string_id (nonzero), timing_function_string_id (0 = inherit), reserved 0]`.
- String pool: `stringCount` entries `[u32 byteLength, UTF-8 bytes padded to a 4-byte boundary]`;
  valid UTF-8 only, zero padding bytes, no duplicate strings, total byte
  length ≤ 64 MiB.
- Sections (header `[0,12)`, keyframes, stops, strings) must be in-bounds
  and pairwise non-overlapping.
- Declaration blocks are `"prop: value; ..."` lists (top-level `;` split,
  first top-level `:` separates the lowercase kebab-case property from the
  trimmed value; duplicate properties keep the last declaration; malformed
  segments without a top-level colon reject the blob).
- A stop's per-segment `animation-timing-function` comes from
  `timing_function_string_id` (falling back to a declaration
  `animation-timing-function` when the id is 0); invalid easing strings fall
  back to the animation-level timing function, matching `easeSegment`.
- Keyframe stops per property: frames without the property are removed,
  duplicate offsets keep the last declaration, stops sort ascending by
  offset; missing 0%/100% endpoints synthesize from the previous record's
  value or the static style.

## AnimNodeRow input (stride 8 u32)

| word | field |
|---:|---|
| 0 | parent i32 (`-1` root, else row index in range, not self) |
| 1 | child_start u32 |
| 2 | child_count u32 (`child_start + child_count <= row count`) |
| 3 | node_id i32 (external id; registry key component) |
| 4 | style_row u32 (index into the 128-word style rows) |
| 5 | pseudo u32 (0 none, 1 before, 2 after) |
| 6 | flags u32 (must be 0) |
| 7 | reserved u32 (must be 0) |

The table must be acyclic (every parent chain terminates at a root); cycles
and out-of-range parents/children/style rows fail with status 7.

## StyleRecord v2 row input (128 u32 words per row)

The kernel reads the paint/ref subset used by sampling:

| word(s) | field |
|---|---|
| 0 | schema rev: 0 (words 120..127 must be 0) or 1 (words 126..127 must be 0) |
| 35..42 | border width `(unit, value f32 bits)` × 4 sides; unit 0 → 0, unit 1 (px) → max(0, value); other units decode to 0 |
| 75/76 | fontSize scalar (kind 0 → 16, kind 1 → value; used as parentFontSize/percentBase) |
| 83/84 | opacity scalar (kind 0 → 1, kind 1 → clamp01(value)) |
| 86 | borderStyle (0 none, 1 solid, 2 dashed, 3 dotted) |
| 87 | visibility (0 visible, 1 hidden, 2 collapse) |
| 89..92 / 93..96 / 97..100 | background-color / color / border-color RGBA f32 |
| 101..104 | border radius f32 px (top-left, top-right, bottom-right, bottom-left) |
| 109 | shadows side-ref (1-based UST1 shadows row; 0 / `0xFFFFFFFF` = none) |
| 110 | transforms side-ref (1-based UST1 transforms row; 0 / `0xFFFFFFFF` = none) |
| 116 | animations side-ref (1-based UST1 animations row; 0 / `0xFFFFFFFF` = none) |
| 125 | rev1 `transformPctFlags` (subset of mask `0xF`; must equal the flags derived from the transforms row word 110 points to, 0 when none) |

Transform side rows resolve to the 6-float matrix (percentage translation
coefficients resolve against a zero box, exactly like `normalizeMatrix` with
no box size in `sampleAnimatedStyle`). Their static `origin_x/y/z` and
`perspective` lengths are captured and copied onto the transform rows the
kernel appends. Shadow side rows split into box/text
layers by `target` (1 box, 2 text, 3 combined with `boxLayers`/`textLayers`);
text layers drop fully transparent (alpha ≤ 0) entries.

Rev1 `transformPctFlags` (word 125) is validated fail-closed against the
transforms side row (`translateX` bit when `translatePercentX` or
`translatePercentCrossX` is nonzero, `translateY` bit when
`translatePercentY` or `translatePercentCrossY` is nonzero; 0 without a
transform ref), mirroring production `v2WordsConsistentWithRecord`. When a
transform override repoints word 110, word 125 is rewritten to the flags of
the new row (always 0: kernel-emitted transform rows carry no percentage
coefficients), so the output row passes production
`decodeStyleRecordV2Strict` with the derived expected flags.

## `air_anim_sample` flags and output

`flags`: bit0 = enable CSS animations, bit1 = enable CSS transitions, bits
2..31 must be 0 (otherwise status 2). `time_ms` must be finite; virtual clock
origin `startMs = 0`.

Output:

- `air_anim_styles_ptr` / `air_anim_styles_count`: one full 128-word
  StyleRecord v2 row per AnimNodeRow, in row order. The row is the input row
  with sampled overrides applied: opacity words 83/84 (kind 1), colors
  89..100, border widths 35..42 (all four sides = uniform px width), border
  style 86, radius 101..104, visibility 87, transform ref 110, shadow ref 109.
  Rows with no applicable animation/transition are copied byte-for-byte.
- `air_anim_side_tables_ptr` / `air_anim_side_tables_word_count`: 0 words
  when no transform/shadow/text-shadow override was applied. Otherwise a
  complete non-canonical UST1 v1 stream (same string pool and tables as the
  input, header flag bit0 clear) with appended `transforms` rows (matrix =
  sampled matrix, static `origin_x/y/z` + `perspective` copied from the input
  transform row, percentage coefficients 0) and/or `shadows` rows (box layers
  from the override or the static split; text layers from the override or the
  static split; target box 1 / text 2 / combined 3; empty box+text sets the
  row ref word 109 to 0) reused when an equal row already exists. The output
  rows' words 109/110 point into this stream (or the untouched input rows
  when no side-table override occurred); rev1 output rows keep word 125
  consistent with the repointed transform row.

## Transition registry semantics

Persistent per session, keyed by `(node_id i32, pseudo u32)`. On every
visit with transitions enabled (`flags` bit1):

1. Capture static computed values from the input row (opacity, transform,
   color, bgColor, borderColor, borderWidth = max side width, borderStyle,
   radius 4-tuple, visibility, box-shadow layers).
2. First visit: store the baseline snapshot, no overrides.
3. Later visits: settle elapsed tracks; diff each of the 10 transition kinds
   in order `[opacity, transform, color, bgColor, borderColor, borderWidth,
   borderStyle, radius, visibility, shadow]`; a changed kind matches the last
   transition record in the animations row whose property is `all` or one of
   the kind's CSS aliases (e.g. `background` for bgColor, `border`/border
   side shorthands for borderColor/borderWidth/borderStyle). A record with a
   positive duration starts a track (from = previous computed value) or
   retargets an active track from its exact interpolated value at the
   interruption instant; otherwise an active track is cancelled (settled).
   Track timing defaults to `ease`; delay/duration are in seconds.
4. Running tracks sample at `now_ms` (elapsed = now − start − delay; before
   elapsed > 0 returns `from`; elapsed ≥ duration returns `to` and settles).
   Visibility: exact eased 0 keeps `from`; otherwise any visible endpoint
   stays visible; border-style flips at eased < 0.5; shadows use the
   animation shadow mixer with inset-mismatch discrete flip.
5. Transition overrides apply after (on top of) animation overrides.
6. After the tree is processed, registry entries whose `node_id` was not
   visited in this sample are pruned (`pruneUnvisited` by node-id set). The
   registry snapshot is committed only when the whole sample succeeds; a
   failed sample leaves it (and all outputs) untouched.

## Embedding (`core_embed`)

`audit_anim_kernel::core_embed` exposes `NAMESPACE_PREFIX = "air_anim_"`,
`ABI_VERSION = 1`, `CAPABILITY_BIT = 0x400`, `EXPORT_FUNCTION_NAMES` (12
sorted names), `WASM_EXPORT_COUNT = 15`, `WASM_IMPORT_COUNT = 0`,
`export_symbols()`, `init()` and `force_link()` (the latter reference all 12
exports; `wasm-abi` feature gated, default on). `KernelSession` is the safe
session-owned Rust API. No `static mut`, no `#[no_mangle]` in `core_embed`;
state is thread-local.

## Build / provenance

- `cargo test --offline --locked` runs the Rust unit tests (easing, KEY1,
  tree, style row, sampling, transitions, ABI, and the reused values parser
  tests).
- `cargo build --release --target wasm32-unknown-unknown --offline --locked`
  produces the standalone `dist/audit_anim_kernel.wasm` (15 exports / 0
  imports) deterministically for a given checkout path: two fresh
  `CARGO_TARGET_DIR` builds from this worktree are byte-identical.
  M244 rebuild provenance (added the `grid.rs` path include needed by the
  M236 `values.rs` grid shorthand expansion): 468,851 B, sha256
  `214b1e0eab2d90e1e4071ca7d9cbd0f03768fc5d2f32d46b4d595a967b4713d6`;
  previous M224 rebuild provenance (renumbered audit-ust1 gridTracks mask):
  439,021 B, sha256
  `06ac74b2382396ef203b8dd2a1e96e7469fe5c2c4b1459d973b0ee57eefbce64`;
  previous M203 rework r1 provenance: 438,173 B, sha256
  `f61d8671343d989ac9e5117ec23fa480231e994a95f1a302f3b5aea12f202bb9`.
- Cross-checkout caveat: building the same source from a different absolute
  directory produces a different sha256 because (a) `audit-ust1` panic
  locations embed the absolute source path and (b) cargo's `-C metadata`
  crate disambiguator hashes the path package id; the export/import surface
  and behaviour are identical. `RUSTFLAGS="--remap-path-prefix=<repo-root>=/audit"`
  normalises the embedded path bytes (identical size) but not the cargo
  metadata hash, so byte-identical verification rebuilds in-place at the
  same path; the hygiene test asserts structural invariants and a 1 MiB
  ceiling instead of a pinned sha.
