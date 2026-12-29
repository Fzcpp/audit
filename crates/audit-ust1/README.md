# audit-ust1 — UST1 unified side-table codec (M112 Stage 0)

Dependency-free, wasm-compatible Rust implementation of the UST1 unified
side-table binary stream (M134 Stage 0, derived from the M112 unified
side-table design and the M135 JS/Rust wire-format alignment): this README
is the normative description of the wire layout: 12 canonical StyleRecord
v2 side tables, one validated UTF-8 string pool, versioned table directory,
FNV-1a checksum, strict fail-closed decode/validate and deterministic
canonical sort/dedup.

Stage 0 only: no production wiring. The crate builds as an `rlib` (ready to be
linked into `audit-core`) and as a standalone `cdylib`
(`dist/audit_ust1.wasm`) whose minimal `ust1_*` byte-stream ABI exists solely
for the M168 cross-language parity harness, which drives the Rust codec from
Node against the M135 JS UST1 codec (`src/air-contracts/ust1-codec.mjs`) —
see "Cross-language parity" below. The `ust1_*` exports are test-harness-only,
gated behind the default `wasm-abi` feature, and are not linked into
`audit-core` or any runtime bundle (M182 links this crate as an rlib with
`default-features = false`).

## Binary layout (all words are little-endian u32, 4-byte aligned)

### Header (16 words, offset 0)

| word | field | value |
| ---- | ----- | ----- |
| 0 | magic | `0x31545355` (LE bytes `55 53 54 31` = `"UST1"`) |
| 1 | version | `1` |
| 2 | schemaRev | `1` |
| 3 | styleSchemaRev | `1` |
| 4 | flags | bit0 `canonicalSortedRows`, bit1 `hasStringPool`; other bits rejected |
| 5 | totalWords | exact stream length in u32 words |
| 6 | styleCount | caller metadata (u32) |
| 7 | tableCount | must be `12` |
| 8 | stringCount | number of strings; StringId i maps to `strings[i-1]` |
| 9 | stringPoolOffsetWords | pool word offset, or `0` when no pool |
| 10 | stringPoolWordCount | pool word length, or `0` when no pool |
| 11 | tableDirOffsetWords | must be `16` |
| 12 | tableDirWordCount | must be `72` (12 entries x 6 words) |
| 13 | reserved0 | must be `0` |
| 14 | checksum32 | FNV-1a-32 over all stream bytes with bytes 56..60 zeroed |
| 15 | reserved1 | must be `0` |

`hasStringPool` is set iff `stringCount > 0`; when clear, `stringCount`,
`stringPoolOffsetWords` and `stringPoolWordCount` must all be zero. No
separate empty-pool encoding exists.

### Table directory (72 words at word 16, 12 entries x 6 words in kind order)

`[kind, tableVersion, fieldMaskLo, fieldMaskHi, rowCount, rowsOffsetWords]`

- `kind` must equal the entry index 0..11 (unknown/duplicate/out-of-order kinds
  are rejected).
- `tableVersion` must be `1` for every table.
- `fieldMaskHi` must be `0`; `fieldMaskLo` may only carry known v1 extension
  bits. `fieldMask` declares which optional/extension fields are present in
  the row encoding of that table. The encoder writes the canonical base
  masks (`0x07` / `0x01` / `0`); for `gridTracks` bits 3/4 are derived from
  the table payload (set iff at least one row carries a non-empty list).
  A decoder accepts any subset of known bits 0..2 in non-canonical streams,
  defaulting absent extension fields to zero; bits 3/4 must match the
  decoded payload in every stream (mismatch fails closed as
  `NonCanonicalFieldMask`):
  - `gridTracks` (kind 7) known mask `0x1f`: bit0 `autoFlow`, bit1 placement
    lines (`columnStart/columnEnd/rowStart/rowEnd`), bit2 `flags`, bit3
    `autoColumns`, bit4 `autoRows`.
  - `textExtras` (kind 9) known mask `0x01`: bit0 `fontChainId`.
  - all other kinds must use mask `0`.
- Canonical mask: gridTracks requires base bits 0..2 (`0x07`) plus bits 3/4
  derived from the payload (`0x07 | (autoColumns payload ? 0x08 : 0) |
  (autoRows payload ? 0x10 : 0)`); textExtras requires `0x01`; every other
  table requires `0`.
- `rowsOffsetWords` must equal the running cursor: rows start at word 88 and
  every table's rows are contiguous in kind order (empty tables point at the
  current cursor).

### String pool (when `hasStringPool`)

Starts at `stringPoolOffsetWords` immediately after the last table's rows and
ends at `totalWords`. Layout:

- `stringCount + 1` u32 byte offsets relative to the byte area start
  (`pool[0] == 0`, monotonic, last offset = unpadded byte length);
- packed UTF-8 byte area, zero-padded to a u32 boundary.

String slices must be valid UTF-8 and non-duplicated. When flag bit0 is set
the strings are strictly ascending by UTF-8 byte order.

### Checksum

FNV-1a-32 (offset basis `0x811c9dc5`, prime `0x01000193`) over the complete
byte stream in order, treating header word 14 (bytes 56..60) as zero.
`compute_checksum` rejects inputs shorter than the 16-word header with
`TruncatedHeader`, so the zeroed checksum word is always present in the
hashed range.

### Numbers

`f32` values are raw IEEE-754 little-endian bits and must be finite (NaN,
+Inf, -Inf are rejected). `-0.0` is normalized to `+0.0` on decode and
encode; canonical streams (flag bit0 set) reject `-0.0` bit patterns.
Booleans are word `0` or `1`; enums/u32/i32 are raw u32 words.

## Row field order (canonical, ASV2-compatible with UST1 additions)

M224 ASV2 layout note: the ASV2 binary codec keeps version `2` but
`gridTracks` rows now unconditionally encode the extension fields in the
same order as UST1 (autoFlow, four GridLines, flags, autoColumns, autoRows)
after the base fields; pre-M224 ASV2 v2 streams carrying gridTracks rows
fail closed on decode (no compatibility reader is kept), and the regenerated
golden corpus is the only pinned v2 gridTracks byte source. Pre-M224 UST1
streams with gridTracks rows also fail closed (`0x7f` unknown bits; old
canonical base `0x1f` now means base `0x07` plus payload-derived bits
`0x18` without payload -> non-canonical).

Shared shapes:

- `Length` = `[unit u32, value f32, pxTerm f32]` (3 words)
- `Color` = `[r f32, g f32, b f32, a f32]` (4 words)
- `Axis` = `[kind u32, keyword u32, unit u32, value f32, pxTerm f32]` (5 words).
  Position axes (`positionX`/`positionY` on clipShapes and backgroundLayers,
  `objectPositionX`/`objectPositionY` on images) use the ASV2 position-axis
  mapping: `kind 0` unset (all zero), `1` keyword (`keyword 1..=5`, `unit 0`,
  `value 0`), `2` length (`keyword 0`, `unit 1..=9`), `3` edge + offset
  (`keyword 1..=5`, `unit 1..=9`). Clip-shape radii (`radius`/`radiusX`/
  `radiusY`) use the ASV2 radius mapping: `kind 0` unset (all zero), `1`
  length (`keyword 0`, `unit 1..=9`, `value >= 0` unless `unit == 8` linear),
  `2` keyword (`keyword 1..=4`, `unit 0`, `value 0`); `kind > 2` is rejected.
  For both forms `value`/`pxTerm` must be finite and `pxTerm` must be `0`
  unless `unit == 8` (linear).
- `StringId` = u32, `0` = none, otherwise 1..=`stringCount`
- `TableRef` = u32 1-based row id in the referenced table, `0` = none

Table 0 `gradients`:
`kind, angle(Length/angle unit), center.x, center.y, end.x, end.y, shape,
sizeKind, sizeX, sizeY, stops[count, (offset, color)*]`

Table 1 `shadows`:
`target, boxLayers, textLayers, layers[count, (offsetX, offsetY, blur,
spread, color, inset)*]`

Table 2 `transforms`:
`matrix[6], originX, originY, originZ, translatePercentX, translatePercentY,
translatePercentCrossX, translatePercentCrossY, perspective`

Table 3 `clipShapes`:
`kind, fillRule, points[count, (x, y)*], insetTop, insetRight, insetBottom,
insetLeft, roundHorizontal[count, Length*], roundVertical[count, Length*],
radius(Axis, radius mapping), radiusX, radiusY, positionX (position
mapping), positionY, refBoxX, refBoxY, refBoxW, refBoxH`

Table 4 `filters` / Table 5 `backdropFilters`:
`steps[count, (kind, value, resourceId(StringId), shadowRef(shadows TableRef),
offsetX, offsetY, blur, color)*]`

Table 6 `backgroundLayers`:
`layers[count, (kind, color, gradientRef(gradients TableRef), imageRef(images
TableRef), sizeKind, sizeX, sizeY, positionX, positionY, repeatX, repeatY,
clip, origin, attachment)*]`

Table 7 `gridTracks`:
`axis, tracks[count, TrackNode*], columnTracks[count, TrackNode*],
rowTracks[count, TrackNode*]` then extension fields in bit order:
- bit0: `autoFlow u32` (bit0 row, bit1 column, bit2 dense; known `0x7`)
- bit1: `columnStart, columnEnd, rowStart, rowEnd` (`GridLine` = `[kind u32,
  value u32, name StringId]`, kind 0 auto / 1 integer / 2 span / 3 named /
  4 span named; mirrors AIRS line payload kinds)
- bit2: `flags u32` (bit0 explicit; known `0x1`; rule: `explicit` must be set
  whenever any extension payload is non-default (including non-empty
  `autoColumns`/`autoRows` lists); `explicit` set with an all-default payload
  means explicitly declared empty grid data and is valid; unknown flag bits
  rejected)
- bit3: `autoColumns` track list (`count u32, TrackNode*`; payload-derived
  mask bit, non-empty when set, empty/absent means the CSS initial `auto`
  track). Track node rules match `tracks` (count 1..=4096, depth <= 8,
  StringIds into the pool).
- bit4: `autoRows` track list (same encoding and rules as bit3).

`TrackNode` = `kind, unit, value f32, pxTerm f32, countKind, count,
[minPresent, TrackNode?], [maxPresent, TrackNode?],
[fitValuePresent, TrackNode?], tracks[count, TrackNode*],
nameIds[count, StringId*]`.

Table 8 `animations`:
`entries[count, (entryKind, keyframesRef(StringId), propertyId(StringId),
duration, delay, easingKind, easingKeyword, bezierX1, bezierY1, bezierX2,
bezierY2, stepsCount, stepsPosition, iterationKind, iterationCount, direction,
fillMode, playState, easingStops[count, f32*])*]`

Table 9 `textExtras`:
`hasTextStroke(bool), textStrokeWidth, textStrokeColor, hasTextFillColor(bool),
textFillColor, fontVariantNumericMask, fontFamilyId(StringId), fontStyle,
whiteSpace, wordBreak, overflowWrap, flexBasisKind, flexBasisValue,
flexBasisPxTerm`, then extension bit0: `fontChainId u32`.

Table 10 `tableStyles`:
`tableLayout, borderCollapse, borderSpacingX, borderSpacingY,
borderSpacingCount, captionSide, emptyCells`

Table 11 `images`:
`resourceId(StringId), intrinsicWidth, intrinsicHeight, objectFit,
objectPositionX, objectPositionY`

## Canonicalization

`canonicalize` sorts/dedups the string pool by UTF-8 byte order and remaps
every StringId, then processes tables in dependency order (shadows,
gradients, images first; remap filter `shadowRef` and background layer
`gradientRef`/`imageRef`; then every remaining table), deduplicating rows by
canonical encoded bytes and sorting them by little-endian byte lexicographic
order. Row ids are 1-based positions in the canonical table. `encode_canonical`
sets flag bit0 and emits canonical masks (gridTracks bits 3/4 derive from the
table payload); `decode` with flag bit0 verifies canonical masks, strictly
ascending rows and strictly ascending strings. Canonicalization remaps
StringIds inside `autoColumns`/`autoRows` track nodes too.

## Strictness / fail-closed

`decode` rejects empty streams with `EmptyStream` (distinct from a truncated
non-empty header, `TruncatedHeader`); `decode_clearable` maps an empty byte
slice to `Ok(None)` (clear semantics) while keeping non-empty malformed
headers as errors. A stream shorter than the full 16-word header plus 72-word
table directory (word 88) fails with `TruncatedTableDirectory` even when its
header and checksum are valid; every directory entry is read through a
bounds-checked slice. Every count is checked against limits and remaining
words before allocation; non-finite f32, invalid bools, unknown enums,
invalid UTF-8, non-monotonic/out-of-bounds string offsets, non-zero padding,
duplicate strings/rows, unsorted canonical streams, bad checksum, bad
header/directory fields, cross-table/StringId refs out of range and semantic
row violations all fail closed with a typed `Ust1Error`.

Check order and `Display` wording mirror the JS codec so the same corrupt
input reports the same error class and (except the documented float
`invalid value` token below) the same message: header identity fields →
reserved words → `totalWords` → checksum → table count/dir offsets → string
pool flag consistency → table directory length (`TruncatedTableDirectory`) →
directory entries/rows → string pool → row validation → per-table duplicate /
canonical-order checks. `RowCountLimit` renders the `1048576` limit, and
`TruncatedTableDirectory` renders `truncated UST1 table directory`, matching
`src/air-contracts/ust1-codec.mjs`. Known residual wording difference: an
`InvalidValue` on an f32 field renders the f32 bit pattern in Rust
(`invalid value 1065353216 at …`) while JS renders the JS number
(`invalid value 1 at …`); the error class and context suffix still align.

## Cross-language parity & wasm ABI (M168)

The minimal `ust1_*` wasm ABI is gated behind the default Cargo feature
`wasm-abi` (`[features] default = ["wasm-abi"]; wasm-abi = []`;
`#[cfg(feature = "wasm-abi")] pub mod wasm_abi`). Embedders that link this
crate as an rlib (e.g. `crates/audit-style-kernel` since M182) use
`default-features = false` so rustc does not re-export the 11 `ust1_*`
`#[no_mangle]` functions from their own wasm artifacts; building this crate
itself (default features) still produces the standalone parity harness wasm.

`crates/audit-ust1/dist/audit_ust1.wasm` is the committed `cdylib` artifact
(0 imports, 11 functions + `memory`/`__data_end`/`__heap_base`, built from
this crate's source with `cargo build --release --offline --locked --target
wasm32-unknown-unknown`). Provenance of the committed bytes (M224): 216,960 B,
sha256 `6b6d59ab7876c462625466ba78d96791b2e26d0b877bd74e0f9cbc4917642d7c`,
rustc 1.96.1 (two fresh `CARGO_TARGET_DIR` builds of the same source tree
were byte-identical; gridTracks extension bits 2..4 after deleting the dead
templateAreas/area fields). Previous M207 provenance: 217,608 B,
sha256 `daafcbf344eafbd89558682c700bac1136d38971b6c1544c020815c30b0b110a`.
Previous M182 provenance: 215,871 B, sha256
`d61b4308d20e700081cd23bdb86e6ecb39fceec70f55b4a7ac5ad1ece67d4abb`. The
committed bytes were regenerated in M182 after the
wasm ABI was feature-gated (`[features] default = ["wasm-abi"]`; a crate
linked with `default-features = false`, such as `audit-style-kernel`, gets
the codec without the `ust1_*` `#[no_mangle]` exports); the default-feature
build keeps the exact same size, 0 imports and export list as the M168 build
(the previous sha256 was
`ea0192ecc8133846220506ab73dc5a22725ac0778d9f3d1cef3cbe73f4f9ed9a`). No test
pins the exact size/sha; the parity test checks structural invariants (0
imports, exact export list, 1024 B < size < 512 KiB).

Minimal byte-stream ABI (`src/wasm_abi.rs`, `#![deny(unsafe_code)]` with the
`no_mangle` lint allowed only on that module; no raw-pointer reads, the
staged `Vec<u8>` is read through safe slices):

| export | contract |
| ------ | -------- |
| `ust1_abi_version()` | `1` |
| `ust1_input_ensure_capacity(bytes)` | grow shared staging `Vec<u8>` to `bytes`, returns pointer (null above 64 MiB = `UST1_MAX_WORDS * 4`) |
| `ust1_input_capacity()` | current staged capacity in bytes |
| `ust1_output_ptr()` / `ust1_output_len()` | last successful `ust1_encode` output (ptr null when empty) |
| `ust1_error_ptr()` / `ust1_error_len()` / `ust1_error_class()` | last error `Display` UTF-8 bytes (ptr null when none) and stable class `1..=44` in `error.rs` declaration order, `0` when none |
| `ust1_encode(input_len, canonical)` | decode staged stream, re-encode: `canonical = 0` preserves stream order (flags bit0 clear), `canonical = 1` emits `encode_canonical`; status `0` ok / `1` codec error / `2` invalid arg |
| `ust1_decode(input_len)` | strict decode+validate only (output cleared); status `0` ok / `1` error / `2` invalid arg |
| `ust1_decode_clearable(input_len)` | clear semantics: status `0` decoded / `1` cleared (empty stream) / `2` error / `3` invalid arg |

The ABI is stream-level: it proves decode/validate/re-encode/canonicalize
parity on wire bytes (non-canonical insertion order vs separate canonical
form); Rust encode-side document validation and duplicate-row/string dedup on
raw documents stay covered by `crates/audit-ust1/tests/*` and the JS codec
tests.

`test/air-ust1/ust1-rust-js-parity.test.mjs` loads this wasm and checks: M144
golden-corpus UST1 pins (non-canonical + canonical bytes for all fixtures and
the supplementary rows), insertion-order/canonical separation, an error-class
matrix covering all 44 `Ust1Error` classes, and deterministic corruption
sweeps (single-byte flips, word-aligned prefixes, header/directory word
flips, PRNG fuzz). The UST1 pins live in `test/air-ust1/golden/*.json` and are
regenerated (never hand-edited) by `node test/air-ust1/generate-golden.mjs`.
