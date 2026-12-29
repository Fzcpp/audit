# audit-font-metrics

Canonical font metrics authority shared by the audit font/shaping namespace and
the layout FontChain (M112 §3.5 / M139). Zero dependencies; compiles for native
tests and `wasm32-unknown-unknown`.

## Model

`FaceMetrics` carries the font identity (`font_hash`, `face_index`,
`metric_algo_version`), `units_per_em`, font-unit face metrics
(`ascender_units`, `descender_units` as non-negative magnitudes,
`line_gap_units` signed, optional `x_height_units`), derived px metrics at the
bake size, parallel `code_points` / `advances_units`, `kern_pairs_units`, three
inclusive interval tables (`coverage_intervals`, `prohibit_start_intervals`,
`prohibit_end_intervals`), `shaping_flags` and `coverage_source`.

Pixel conversion is pinned to one f32 operation order in `units_to_px` /
`advance_px` / `kern_px` / `metric_px`:

```
mul = f32(f32(units) * f32(font_size_px))
px  = f32(mul / f32(units_per_em))
```

`FaceMetrics::validate()` enforces every decoder invariant, including that the
stored `ascender_px` / `descender_px` / `line_gap_px` / `x_height_px` fields are
bit-identical to this derivation.

## FAF1 v2 wire format

128-byte little-endian header:

| Offset | Field |
| --- | --- |
| 0 | magic `"FAF1"` |
| 4 | version `2` |
| 8 | flags: bit0 `HAS_XHEIGHT`, bit1 `HAS_KERN`, bit2 `HAS_COVERAGE`; other bits rejected |
| 12 | headerBytes `128` |
| 16 | totalBytes |
| 20 | faceIndex |
| 24 | unitsPerEm (`> 0`) |
| 28 | fontSizePx (bake size, finite `> 0`) |
| 32 | ascenderUnits (finite `>= 0`, magnitude) |
| 36 | descenderUnits (finite `>= 0`, magnitude) |
| 40 | lineGapUnits (finite, signed) |
| 44 | xHeightUnits raw bits (`0xFFFFFFFF` sentinel iff `HAS_XHEIGHT` clear; else finite `>= 0`) |
| 48 | fontHash |
| 52 | glyphCount (`== advanceCount`) |
| 56 | advanceMode (`1` = sparse code point table) |
| 60 | advanceCount |
| 64 | kernCount |
| 68 | coverageIntervalCount |
| 72 | prohibitStartIntervalCount |
| 76 | prohibitEndIntervalCount |
| 80 | codePointsOffset (`128`) |
| 84 | advancesOffset |
| 88 | kernOffset |
| 92 | coverageOffset |
| 96 | prohibitStartOffset |
| 100 | prohibitEndOffset |
| 104 | checksum (FNV-1a32) |
| 108 | metricAlgoVersion (`>= 1`; `0` rejected) |
| 112 | shapingFlags (mask `0xF`: `1` GPOS_KERN, `2` KERN_TABLE, `4` GSUB_LIGA, `8` GSUB_CONTEXTUAL) |
| 116 | coverageSource (`0` NONE iff coverageCount == 0, else `1` CMAP_PROBE / `2` EXPLICIT / `3` ADVANCE_TABLE) |
| 120 | reserved `u32[2]` = 0 |

Checksum is FNV-1a32 (offset `0x811c9dc5`, prime `0x01000193`) over the whole
buffer `[0, totalBytes)` with bytes `104..108` fed as zero.

Payload sections start at offset 128 in canonical order and must match the
computed offsets/counts exactly:

- `codePoints` (`u32`): strictly ascending, `<= 0x10FFFF`, no surrogates.
- `advancesUnits` (`f32`): finite `>= 0`, canonical `+0.0` (no `-0.0`), parallel
  to `codePoints`.
- `kern` records (16 B): `{left u32, right u32, valueUnits f32, reserved u32}`;
  `valueUnits` finite `!= 0` (may be negative), `reserved == 0`, left/right valid
  non-surrogate code points, strictly sorted by `(left, right)`.
- `coverage` / `prohibitStart` / `prohibitEnd` intervals (8 B):
  `{start u32, end u32}` inclusive, sorted non-overlapping with adjacent
  mergeable intervals rejected (`start > prevEnd + 1`; canonical form requires
  at least a one-code-point gap), `<= 0x10FFFF`, no surrogate intersection.

All stored f32 unit fields are canonical: negative zero (`0x80000000`) is
rejected on decode and normalized to `+0.0` by encoders. Derived px values must
be finite at both encode and decode (overflow fails closed).

## API

- `encode_faf1_v2(&FaceMetrics) -> Result<Vec<u8>, FontMetricsError>` (strict:
  the model must already be canonical and valid)
- `FaceMetrics::canonicalize()` — JS-encoder-equivalent normalization (sorts
  code points/advances/kern pairs, drops zero kern pairs, normalizes `-0.0`
  units, sorts and merges adjacent/overlapping intervals, derives `*_px`);
  duplicate code points or kern pairs fail closed
- `decode_faf1_v2(bytes) -> Result<FaceMetrics, FontMetricsError>`
- `decode_faf1_v2_with_identity(bytes, &MetricsIdentity) -> Result<FaceMetrics, FontMetricsError>`
- `decode_faf1_v1(bytes) -> Result<LegacyFontAssetV1, FontMetricsError>` (read-only v1 migration adapter; accepts legacy adjacent intervals)

## Verification

```
cargo test --offline --locked
cargo build --offline --locked --release --target wasm32-unknown-unknown
```
