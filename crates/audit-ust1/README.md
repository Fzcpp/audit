# audit-ust1 — UST1 unified side-table codec (M112 Stage 0)

Dependency-free, wasm-compatible Rust implementation of the UST1 unified
side-table binary stream (M134 Stage 0, derived from the M112 unified
side-table design and the M135 JS/Rust wire-format alignment): this README
is the normative description of the wire layout: 12 canonical StyleRecord
v2 side tables, one validated UTF-8 string pool, versioned table directory,
FNV-1a checksum, strict fail-closed decode/validate and deterministic
canonical sort/dedup.

Stage 0 only: no production wiring, no ABI exports; the crate is an `rlib`
ready to be linked into `audit-core` and mirrored by the M135 JS UST1 codec
(`src/air-contracts/ust1-codec.mjs`).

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
  the row encoding of that table. The encoder always writes the canonical
  full masks (`0x1f` / `0x01` / `0`), never content-derived masks; a decoder
  also accepts any subset of known bits in non-canonical streams, defaulting
  absent extension fields to zero:
  - `gridTracks` (kind 7) known mask `0x1f`: bit0 `autoFlow`, bit1 placement
    lines (`columnStart/columnEnd/rowStart/rowEnd`), bit2 `templateAreas`,
    bit3 `area`, bit4 `flags`.
  - `textExtras` (kind 9) known mask `0x01`: bit0 `fontChainId`.
  - all other kinds must use mask `0`.
- Canonical mask (written by this encoder and required when flag bit0 is set):
  `0x1f` for gridTracks, `0x01` for textExtras, `0` for every other table.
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
- bit2: `templateAreas StringId`
- bit3: `area StringId`
- bit4: `flags u32` (bit0 explicit, bit1 templateAreasPresent; known `0x3`;
  rule: `templateAreasPresent` clear requires `template_areas == 0`, set
  allows `0` for explicit-empty or a valid StringId; `explicit` must be set
  whenever any extension payload is non-default or `templateAreasPresent`
  is set; `explicit` set with an all-default payload means explicitly
  declared empty grid data and is valid; unknown flag bits rejected)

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
sets flag bit0 and emits canonical masks; `decode` with flag bit0 verifies
canonical masks, strictly ascending rows and strictly ascending strings.

## Strictness / fail-closed

`decode` rejects empty streams with `EmptyStream` (distinct from a truncated
non-empty header, `TruncatedHeader`); `decode_clearable` maps an empty byte
slice to `Ok(None)` (clear semantics) while keeping non-empty malformed
headers as errors. A stream shorter than the full 16-word header plus 72-word
table directory (word 88) fails with `Truncated { context: "tableDirectory" }`
even when its header and checksum are valid; every directory entry is read
through a bounds-checked slice. Every count is checked against limits and
remaining words before allocation; non-finite f32, invalid bools, unknown
enums, invalid UTF-8, non-monotonic/out-of-bounds string offsets, non-zero
padding, duplicate strings/rows, unsorted canonical streams, bad checksum,
bad header/directory fields, cross-table/StringId refs out of range and
semantic row violations all fail closed with a typed `Ust1Error`.
