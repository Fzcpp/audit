# audit-style-kernel ABI — M537 `values-parse-ext` / `inline-parse-ext` profile

This file documents the M537 additive wasm export slices. All pre-existing
profiles (`default`, `abi-v3`, `content-info`, `selector-parse`,
`selector-query`, `values-parse`, `inline-parse`, `clip-geometry-box`) are
unchanged; the new exports are default-off Cargo features and only appear in
the new committed artifact `dist-values-ext/audit_style_kernel.wasm`.

## Cargo features

```toml
values-parse-ext = ["values-parse"]
inline-parse-ext = ["inline-parse"]
```

- `values-parse-ext` adds 33 exports (module `src/values_ext.rs` + cfg-gated
  `src/abi.rs` arms): the 9 M537 `air_style_value_parse_*` records plus the 24
  M142 VALABI value-kernel exports documented below. It implies
  `values-parse`, so the existing 11 `air_style_value_*` exports (input
  staging via the crate-wide `air_style_input_ensure` / `air_style_input_ptr`;
  result buffer accessors `air_style_value_result_ptr` / `_result_count` /
  `_result_stride` / `_text_ptr` / `_text_len` / `_error_code`) are present
  too.
- `inline-parse-ext` adds 3 `air_style_inline_serialize_*` exports (module
  `src/inline_ext.rs` + cfg-gated `src/abi.rs` arms). It implies
  `inline-parse`, so the existing 11 `air_style_inline_*` exports are present
  too.

Export counts (all 0 imports, ABI version 1):

| features | `air_style_*` functions | wasm exports | artifact |
| --- | --- | --- | --- |
| `values-parse-ext` | 15 + 11 + 33 = 59 | 62 | (not committed; build on demand) |
| `inline-parse-ext` | 15 + 11 + 3 = 29 | 32 | (not committed; build on demand) |
| `values-parse-ext,inline-parse-ext` | 15 + 11 + 11 + 33 + 3 = 73 | 76 | `dist-values-ext/audit_style_kernel.wasm` |

`core_embed::ABI_FUNCTION_EXPORT_COUNT` adds `+33` for `values-parse-ext` and
`+3` for `inline-parse-ext` (see `src/core_embed.rs`; the name arrays are
appended after the pre-existing blocks and `force_link` retains all new
symbols).

## Input staging / status codes / buffer lifetime

Every `air_style_value_parse_*` export takes the UTF-8 input text as
`(ptr: u32, len: u32)` borrowed from the shared `audit-arena` Style slot
window staged with `air_style_input_ensure(len)` (identical to
`air_style_value_parse_length`). `len == 0` is accepted at any pointer and
reports status `1` (empty input). Out-of-window spans report `11`, in-window
misaligned pointers `12`, non-UTF-8 bytes `3`.

| status | meaning |
| --- | --- |
| `0` | ok |
| `1` | empty input (whitespace-only or `len == 0`) |
| `2` | parser rejected the input (invalid CSS) |
| `3` | input is not valid UTF-8 |
| `4` | bounded limit exceeded (record cap, vertex/stop cap) or a numeric field not representable as finite f32 |
| `11` | out-of-bounds span |
| `12` | misaligned pointer |

Records are written into the persistent thread-local `Vec<u32>` exposed by
`air_style_value_result_ptr()` (4-byte aligned; `0` when empty);
`air_style_value_result_count()` is the record count and
`air_style_value_result_stride()` is the **byte** stride (words =
stride / 4). Auxiliary UTF-8 strings (canonical position/size text, gradient
descriptors, calc expressions, shorthand identifiers) are written into the
persistent thread-local buffer exposed by `air_style_value_text_ptr()` /
`air_style_value_text_len()`. Pointers are valid **until the next
`air_style_value_parse_*` call on this instance**; re-read `memory.buffer`
after any call that may grow memory. Every parse resets the previous result
fail-closed: on failure `result_ptr == 0`, `result_count == 0`,
`result_stride == 0`, `text_ptr == 0`, `text_len == 0`, and
`air_style_value_error_code()` equals the returned status.

Unit codes shared with `values_parse.rs` (record words named "unit code"):
`0` px, `1` em, `2` rem, `3` ch, `4` %, `5` vw, `6` vh, `7` auto, `8` none,
`9` calc. `NO_TEXT` is `0xffffffff` (string offset absent). f32 fields are
little-endian IEEE-754 bit patterns (`-0.0` normalized to `+0.0`).

`air_style_inline_serialize_*` return their UTF-8 result through
`air_style_inline_serialize_result_ptr()` / `_len()` (both `0` when the
result is the empty string `''`; valid until the next inline call).

## `values-parse-ext` exports (33 functions: 9 M537 + 24 M142 VALABI)

### `air_style_value_parse_shadow_list(ptr: u32, len: u32, has_current: u32, cur_r: f32, cur_g: f32, cur_b: f32, cur_a: f32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32) -> u32`

Parse `box-shadow` / `text-shadow` with `values::parse_shadow_list`. `none`
returns status `0` with count `0` (matching JS `parseShadowList('none') ->
[]`). Lengths are resolved to CSS px f32 via the supplied `LengthCtx`
(`parent_font_size`, `root_font_size`, `viewport_w`, `viewport_h`).
`has_current != 0` supplies the `currentcolor` fallback color from
`cur_r/g/b/a`.

Stride `SHADOW_STRIDE = 40` bytes = 10 words per shadow layer:
`[0]` offsetX f32, `[1]` offsetY f32, `[2]` blur f32, `[3]` spread f32,
`[4]` color r f32, `[5]` color g f32, `[6]` color b f32, `[7]` color a f32,
`[8]` flags (`1` = inset, `0` otherwise), `[9]` reserved `0`.
Limit: 256 layers (`VALUE_ERR_LIMIT`).

### `air_style_value_parse_font_style(ptr: u32, len: u32) -> u32`

Parse `font-style` with `values::parse_font_style`. Stride
`FONT_STYLE_STRIDE = 16` bytes = 4 words:
`[0]` kind (`1` normal, `2` italic, `3` oblique), `[1]` hasAngle (`1` only for
`oblique <angle>`), `[2]` angleDegrees f32 (from `values::parse_angle_degrees`;
`0.0` when absent), `[3]` reserved `0`. Count is always `1` on success.

### `air_style_value_parse_gradient(ptr: u32, len: u32, has_current: u32, cur_r: f32, cur_g: f32, cur_b: f32, cur_a: f32) -> u32`

Parse a `linear-gradient()` / `radial-gradient()` / `conic-gradient()` (plus
`-webkit-`/`-moz-`/`-ms-` and `repeating-` prefixes) with
`values::parse_gradient`. Stride `GRADIENT_STRIDE = 1184` bytes = 296 words =
8 header words + 32 stop slots x 9 words. Count is always `1` on success.
Limit: 32 stops (`VALUE_ERR_LIMIT`).

Header words: `[0]` kind (`1` linear, `2` radial, `3` conic), `[1]` repeating
(`0`/`1`), `[2]` hasAngle (`0`/`1`), `[3]` angle degrees f32, `[4]`
descriptor byte offset into the text buffer (`NO_TEXT` when absent), `[5]`
descriptor byte length, `[6]` stop count, `[7]` reserved `0`.

Stop slot `i` starts at word `8 + i * 9`: `[0]` r f32, `[1]` g f32, `[2]` b
f32, `[3]` a f32, `[4]` position kind (`0` omitted, `1` 0..1 fraction, `2`
length), `[5]` fraction f32 (kind 1) or length value f32 (kind 2), `[6]`
length unit code (kind 2 only; `0` otherwise), `[7]` calc expression byte
offset (`NO_TEXT` when the stop has no calc expression), `[8]` calc
expression byte length. Slots at or past `stopCount` are zero-filled except
`[7] = NO_TEXT`.

### `air_style_value_parse_object_position(ptr: u32, len: u32) -> u32`

Parse `object-position` with `values::parse_object_position` (1-2 values).
Stride `POSITION_STRIDE = 48` bytes = 12 words (one record, count `1`):
`[0]` x kind, `[1]` x keyword code, `[2]` x length value f32, `[3]` x length
unit code, `[4]` x text byte offset, `[5]` x text byte length, `[6]` y kind,
`[7]` y keyword code, `[8]` y length value f32, `[9]` y length unit code,
`[10]` y text byte offset, `[11]` y text byte length. Kinds: `0` none, `1`
keyword, `2` length, `3` keyword+length offset. Keyword codes: `0` none, `1`
left, `2` right, `3` top, `4` bottom, `5` center. The canonical `"x y"` text
is stored at text-buffer offset `0`; x/y offsets index into it.

### `air_style_value_parse_background_position(ptr: u32, len: u32) -> u32`

Parse `background-position` with `values::parse_background_position` (comma
layers). Stride `POSITION_STRIDE = 48` bytes = 12 words per layer; count =
layer count. Same 12-word layout as `object_position`; kind `3`
(keyword+length offset, e.g. `left 10px`) is produced for this parser. The
full canonical `"x y, x y"` text is at text-buffer offset `0`; layer text
offsets index into it. Limit: 256 layers.

### `air_style_value_parse_background_size(ptr: u32, len: u32) -> u32`

Parse `background-size` with `values::parse_background_size` (comma layers).
Stride `SIZE_STRIDE = 48` bytes = 12 words per layer; count = layer count.
Word layout: `[0]` layer kind (`1` cover, `2` contain, `3` explicit), `[1]`
width kind (`0` none, `1` auto, `2` length), `[2]` width value f32, `[3]`
width unit code (`7` auto, or `LEN_UNIT_*`), `[4]` height kind, `[5]` height
value f32, `[6]` height unit code, `[7]` layer canonical text byte offset,
`[8]` layer canonical text byte length, `[9..12]` reserved `0`. The full
canonical string (`"cover, 10px 20%"`) is at text-buffer offset `0`. Limit:
256 layers.

### `air_style_value_parse_clip_path(ptr: u32, len: u32) -> u32`

Parse `clip-path` (basic shape + optional `<geometry-box>` keyword, accepted
as prefix `padding-box inset(0)`, suffix `inset(0) padding-box` or bare
`padding-box` -> `inset(0)` on that box, mirroring
`values::parse_clip_path_with_box`) with `values::parse_clip_path`. Stride
`CLIP_STRIDE = 2496` bytes = 624 words (count `1`). `rect()` / `xywh()` are
not part of the parser grammar; shape kinds are `1` polygon, `2` inset, `3`
circle, `4` ellipse.

Word offsets:
- Header `0..15`: `[0]` shape kind, `[1]` reference-box code (`0` none, `1`
  border-box / margin-box / view-box, `2` padding-box, `3` content-box, `4`
  fill-box, `5` stroke-box — the same codes as `clip_geometry_box::
  CLIP_REFBOX_CODE_*` and `air_render_set_clip_refbox`), `[2]` fill rule (`0`
  nonzero, `1` evenodd; polygon), `[3]` polygon point count, `[4]` inset has
  round (`0`/`1`), `[5]` inset has round vertical (`0`/`1`), `[6..16]`
  reserved `0`.
- Inset lengths `16..63`: 12 `ClipLength` slots of 4 words each — `top` @16,
  `right` @20, `bottom` @24, `left` @28, `roundHorizontal[0..4]`
  @32/36/40/44, `roundVertical[0..4]` @48/52/56/60. `ClipLength` =
  `[value f32, unit code, calc expression byte offset, calc expression byte
  length]` (`NO_TEXT` / `0` when not calc).
- `ClipValue` slots `64..111`: 6 slots of 8 words — `radius` @64 (circle),
  `radiusX` @72 / `radiusY` @80 (ellipse), `positionX` @88, `positionY` @96,
  spare @104. `ClipValue` = `[kind, keyword code, length value f32, length
  unit code, calc expression byte offset, calc expression byte length,
  reserved 0, reserved 0]`; kind `0` none, `1` keyword, `2` length, `3`
  keyword+offset. Keyword codes: `0` none, `1` left, `2` right, `3` top, `4`
  bottom, `5` center, `6` closest-side, `7` farthest-side, `8`
  closest-corner, `9` farthest-corner.
- Polygon points `112..623`: up to 64 points of 8 words each — point `i` is
  `x` `ClipLength` @`112 + i * 8` and `y` `ClipLength` @`116 + i * 8`. Slots
  at or past the point count are zero-filled except their calc offset words
  (`NO_TEXT`).

Limit: 64 polygon vertices (`VALUE_ERR_LIMIT`).

### `air_style_value_parse_animation_shorthand(ptr: u32, len: u32) -> u32`

Parse `animation` shorthand with `values::parse_animation_shorthand` (comma
records). Stride `ANIMATION_STRIDE = 64` bytes = 16 words per record. Word
layout: `[0]` name byte offset (`NO_TEXT` when `animation-name: none`), `[1]`
name byte length, `[2]` duration f32 seconds, `[3]` delay f32 seconds, `[4]`
timing-function byte offset, `[5]` timing-function byte length, `[6]`
iteration kind (`0` finite, `1` infinite), `[7]` iteration count f32 (`0.0`
when infinite), `[8]`/`[9]` direction offset/length, `[10]`/`[11]` fill-mode
offset/length, `[12]`/`[13]` play-state offset/length, `[14]` timing kind
code, `[15]` reserved `0`. Timing kinds: `0` other, `1` linear, `2` ease, `3`
ease-in, `4` ease-out, `5` ease-in-out, `6` step-start, `7` step-end, `8`
cubic-bezier(, `9` steps(. All string offsets index the shared UTF-8 text
buffer. Limit: 256 records.

### `air_style_value_parse_transition_shorthand(ptr: u32, len: u32) -> u32`

Parse `transition` shorthand with `values::parse_transition_shorthand` (comma
records). Stride `TRANSITION_STRIDE = 48` bytes = 12 words per record. Word
layout: `[0]` property byte offset, `[1]` property byte length, `[2]`
duration f32 seconds, `[3]` delay f32 seconds, `[4]` timing-function byte
offset, `[5]` timing-function byte length, `[6]` timing kind code (same codes
as above), `[7..12]` reserved `0`. Limit: 256 records.

## M142 VALABI value-kernel exports (24 functions)

All 24 are `air_style_value_*` exports behind the existing `values-parse-ext`
feature (no new Cargo feature, no new accessor, no capability bit: they fold
under `CAP_STYLE_VALUES_PARSE` bit 29). Inputs are either UTF-8 text staged in
the shared Style-slot input window (`air_style_input_ensure` /
`air_style_input_ptr`) or a packed blob in the same window; outputs reuse the
shared result record buffer (`air_style_value_result_ptr` / `_result_count` /
`_result_stride`), the shared text buffer (`air_style_value_text_ptr` /
`_text_len`) and `air_style_value_error_code()`, resetting fail-closed on every
call. Status codes are the same `0/1/2/3/4/11/12` table as the M537 exports.

Numeric fields returned to JS are **f64** stored as two little-endian u32 words
(`lo`, `hi`); context scalar arguments stay f32 like the existing exports.

Record primitives (byte stride):
- `R16_F64` = 16B: `[flags u32, reserved u32, value f64 lo, hi]`
- `R16_BOOL` = 16B: `[valid u32, 0, 0, 0]`
- `R16_STR` = 16B: `[off u32, len u32, 0, 0]` (string in the text buffer)
- `R24_DECOMP` = 24B: `[flags=1, 0, pct f64, px f64]`
- `R32_SAMPLE` = 32B: `[flags u32(1), phaseCode u32(1 before/2 active/3 after), 0, progress f64, iteration f64, 0]`
- `R32_CONTENT` = 32B: rec0 `[kind(1 string/2 none/3 normal/4 unsupported), rawOff, rawLen, textOff, textLen, unsupCount, 0, 0]`; rec1..unsupCount each `[off, len, 0, 0, 0, 0, 0, 0]`
- Tagged streams (keyframes / resolved clip-path) use a 24B stride (6 words).
- `R64_ANIM` / `R48_TRANSITION` reuse the M537 layouts.

### `air_style_value_evaluate_calc(ptr, len, parentFontSize f32, rootFontSize f32, viewportW f32, viewportH f32, hasPercentBase u32, percentBase f32, safeTop f32, safeRight f32, safeBottom f32, safeLeft f32) -> u32`
`R16_F64` (`flags` bit0 = `is_length`). Input = expression UTF-8.

### `air_style_value_resolve_length(ptr, len, unit u32, value f32, ...ctx args...) -> u32`
`R16_F64` (`flags = 1`, resolved px). Input = expression UTF-8 when `unit == 9`
(calc), otherwise `len == 0`. `unit` = `values_parse::LEN_UNIT_*` 0..9.

### `air_style_value_resolve_vars(ptr, len, maxDepth u32) -> u32`
`R16_STR` (flags = 1), text = resolved string. Input blob =
`[u32 textLen, u32 entryCount, text UTF-8, entryCount x (u32 nameLen, u32 valueLen, name UTF-8, value UTF-8)]`.

### `air_style_value_expand_shorthand(ptr, len) -> u32`
N x `R16_STR` `[keyOff, keyLen, valOff, valLen]`. Input blob =
`[u32 propLen, u32 valueLen, prop UTF-8, value UTF-8]`; `currentColor` is always
absent (None). Supports margin/padding/inset TRBL, border, flex, gap, overflow,
font, background, text-stroke, place-items/place-self, logical
margin/padding/inset-inline/block, grid*, animation, transition.
`grid-template` also expands a rows-only track list to
`grid-template-rows` plus `grid-template-columns: none`.

### `air_style_value_decompose_affine_percent_calc(ptr, len, parentFontSize f32, rootFontSize f32, viewportW f32, viewportH f32) -> u32`
`R24_DECOMP` -> `{ pct, px }`. Input = expression UTF-8.

### `air_style_value_parse_background_image_layers(ptr, len, hasCurrent u32, curR f32, curG f32, curB f32, curA f32) -> u32`
N x 1200B layer records (300 words): `w0` kind (`1` url / `2` gradient),
`w1` urlOff, `w2` urlLen, `w3` reserved 0, `w4..299` inline `GRADIENT` record
(same layout as `air_style_value_parse_gradient`; all zero for url layers).
Count `0..256` (`none` -> 0).

### `air_style_value_parse_keyframes(ptr, len) -> u32`
Tagged stream, stride 24B: block `[1, nameOff, nameLen, frameCount, 0, 0]`;
frame `[2, offset f64 lo, hi, declCount, 0, 0]`; decl
`[3, keyOff, keyLen, valOff, valLen, 0]`. Order is block -> frames -> decls;
`count` = total record count; strings live in the text buffer.

### `air_style_value_resolve_clip_path(ptr, len, width f32, height f32, viewportW f32, viewportH f32, parentFontSize f32, rootFontSize f32) -> u32`
Input = 2496B CLIP record (same layout as `air_style_value_parse_clip_path`,
followed by the optional calc expression text bytes that the record's offsets
index into). Output tagged stream, stride 24B: header
`[1, shapeKind(1 polygon/2 inset/3 circle/4 ellipse), fillRule(0 nonzero/1 evenodd), itemCount, 0, 0]`;
scalar `[2, f64 lo, hi, 0, 0, 0]`; point `[3, x f64, y f64, 0]`. polygon:
header + N x point; inset: header + top,right,bottom,left (4 scalars) + round
(`itemCount = 4 + (hasRound ? 8 : 0)`, round order horizontal[0..4] then
vertical[0..4]); circle: header + radius, centerX, centerY; ellipse: header +
radiusX, radiusY, centerX, centerY.

### `air_style_value_serialize_animation_shorthand(ptr, len) -> u32`
`R16_STR` (flags = 1), text = canonical shorthand. Input blob:
`[u32 recordCount, u32 textLen, recordCount x 72B SER_ANIM records, text UTF-8]`;
SER_ANIM = 18 words: `[nameOff, nameLen, duration f64(2w), delay f64(2w),
iterationKind u32(0 finite/1 infinite), iterationCount f64(2w), timingOff,
timingLen, directionOff, directionLen, fillModeOff, fillModeLen, playStateOff,
playStateLen, reserved, reserved]`.

### `air_style_value_serialize_transition_shorthand(ptr, len) -> u32`
`R16_STR`. Input blob: `[u32 recordCount, u32 textLen, recordCount x 40B SER_TRANS records, text UTF-8]`;
SER_TRANS = 10 words: `[propOff, propLen, duration f64(2w), delay f64(2w),
timingOff, timingLen, reserved, reserved]`.

### `air_style_value_evaluate_timing_function(ptr, len, progress f64) -> u32`
`R16_F64` (`flags = 1`). Input = spec UTF-8 (`len == 0` / whitespace -> `ease`);
non-finite progress or unknown spec -> status 2. Shares
`audit-anim-kernel/src/easing.rs` via `#[path]` (`crate::easing`).

### `air_style_value_sample_animation_progress(ptr, len, elapsedMs f64) -> u32`
`R32_SAMPLE`. Input blob: 12-word header `[nameOff, nameLen, duration f64,
delay f64, iterationKind u32, iterationCount f64, directionCode u32(1
normal/2 reverse/3 alternate/4 alternate-reverse), fillModeCode u32(1 none/2
forwards/3 backwards/4 both), playStateCode u32, reserved]` + name UTF-8;
null -> status 2.

### `air_style_value_is_valid_mix_blend_mode(ptr, len) -> u32`
`R16_BOOL`.

### `air_style_value_is_valid_isolation(ptr, len) -> u32`
`R16_BOOL`.

### `air_style_value_is_valid_text_decoration(ptr, len) -> u32`
`R16_BOOL`.

### `air_style_value_normalize_grid_line(ptr, len) -> u32`
`R16_STR`.

### `air_style_value_parse_alignment_keyword(ptr, len) -> u32`
`R16_STR`. Input blob = `[u32 propLen, u32 textLen, prop UTF-8, text UTF-8]`.

### `air_style_value_parse_animation_longhands(ptr, len) -> u32`
K x 64B ANIMATION records (`1..256`), same layout as
`air_style_value_parse_animation_shorthand`. Input blob =
`[u32 entryCount, entryCount x (u32 keyLen, u32 valLen, key UTF-8, val UTF-8)]`.

### `air_style_value_parse_transition_longhands(ptr, len) -> u32`
K x 48B TRANSITION records; same input encoding as the animation longhands.

### `air_style_value_parse_flex_basis(ptr, len) -> u32`
`[kind u32(1 auto/2 content/3 length/4 calc), unit u32(length: LEN_UNIT 0..6;
calc = 9), value f64 lo, hi]`; for `calc` the expression is pushed into the
shared text buffer and its offset/length occupy the value f64 word slots
(`[2]` = off, `[3]` = len).

### `air_style_value_parse_font_variant_numeric(ptr, len) -> u32`
N x `R16_STR` (token off/len).

### `air_style_value_parse_css_content(ptr, len) -> u32`
Stride 32B `R32_CONTENT` (`count = 1 + unsupCount`).

### `air_style_value_parse_grid_auto_flow(ptr, len) -> u32`
`R16_STR`.

### `air_style_value_parse_grid_track_list(ptr, len, kindAuto u32) -> u32`
Preorder tagged stream, stride 32B (8 words): `w0` kind (`1` auto, `2`
min-content, `3` max-content, `4` length, `5` fr, `6` minmax, `7` fit-content,
`8` repeat, `9` line-names, `10` name), `w1` aux (length: unit 0..9 / repeat:
countKind 0 int, 1 auto-fill, 2 auto-fit), `w2-3` f64 value (length value / fr
factor / repeat integer count), `w4` exprOff, `w5` exprLen, `w6` childCount
(minmax = 2, fit-content = 1, repeat = track count, line-names = name count),
`w7` reserved 0; kind 10 name records carry `w2 = nameOff`, `w3 = nameLen`;
child records follow their parent. Limit 1024 records (status 4).

## `inline-parse-ext` exports (3 functions)

### `air_style_inline_serialize_entries() -> u32`

Serialize the current thread-local inline entry list (seeded by
`air_style_inline_parse_css_text` or `air_style_inline_set_property`) with
`inline::serialize_entries` — the exact JS `serializeEntries` / `cssText`
oracle, including the 9-longhand `background` shorthand synthesis when all
background longhands are present with one priority — into the thread-local
UTF-8 result buffer. Status: `0` ok; `2` serializer rejected the entry list;
`4` bounded limit exceeded. On failure the result buffer is cleared
fail-closed and the status is recorded in both this export's error slot and
`air_style_inline_error_code()`. An empty entry list serializes to `''` with
`result_ptr == 0` and `result_len == 0`.

### `air_style_inline_serialize_result_ptr() -> u32`

Pointer to the UTF-8 serialization result bytes (`0` when empty; valid until
the next inline call).

### `air_style_inline_serialize_result_len() -> u32`

Byte length of the serialization result (`0` when empty).

`_replaceEntries` semantics need no new Rust export: JS clears the kernel
entry list via `air_style_inline_parse_css_text(0, 0)` (status `1` empty) and
applies each entry with `air_style_inline_set_property`, which already
performs shorthand expansion and longhand validation in the kernel;
`air_style_inline_serialize_entries()` then yields the canonical `cssText`
for the same-value check.

## Rust-side helpers

Pointer/usize analogues for 64-bit Rust callers: `abi::values_ext_*_arena`
(`shadow_list`, `font_style`, `gradient`, `object_position`,
`background_position`, `background_size`, `clip_path`, `animation_shorthand`,
`transition_shorthand`), `abi::inline_serialize_entries_arena`, plus the
`values_ext::parse_*_record` / `inline_ext::serialize_entries_state` cores and
the `values_ext` stride/word constants.
