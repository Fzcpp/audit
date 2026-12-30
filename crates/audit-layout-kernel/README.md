# audit-layout-kernel

Own Rust layout kernel for the audit project (ADR-021 / ADR-030): ported
block/flex/grid/inline/table layout engine plus a persistent zero-copy ABI
(`air_layout_*`, 0 wasm imports, `cdylib` + `rlib` crate types). Linked into
`crates/audit-core` as an rlib through `core_embed`; standalone wasm artifacts
live in `dist/` (default / v1 profile) and are rebuilt deterministically when
default-feature source changes.

## Export surface by Cargo feature

| Feature set | `air_layout_*` functions | wasm module exports | Notes |
| --- | --- | --- | --- |
| default (`default = []`) | 34 | 37 | `memory`, `__data_end`, `__heap_base` + 34 functions; committed `dist/audit_layout_kernel.wasm` |
| `--features sticky-v1` | 38 | 41 | independent of `abi-v2`; +4 M423 STICKY-1 exports (`air_layout_sticky_set_scroll`, `air_layout_sticky_disp_count`, `air_layout_sticky_disp_ptr`, `air_layout_sticky_disp_stride_u32`) |
| `--features abi-v2` | 40 | 43 | +6 M205 CAP_TEXT exports (`air_layout_set_text_options`, `air_layout_glyphs_*`, `air_layout_text_out_*`) |
| `--features abi-v3` | 44 | 47 | implies `abi-v2`; +4 Stage 5 handoff exports (M242 consumers + M247 producers) |
| `--features text-layout-v1` | 45 | 48 | implies `abi-v2`; +5 M389 TEXT-1 slice exports (`air_layout_text_abi_version`, `air_layout_text_cluster_boundaries`, `air_layout_text_break_opportunities`, `air_layout_text_kinsoku_intervals`, `air_layout_text_measure`) |
| `--features hooks-v1` | 36 | 39 | independent of `abi-v2`; +2 M462 HOOKS-1 phase A exports (`air_layout_set_layout_extras`, `air_layout_layout_extras_stride_u32`): typed per-style-row layout extras table (margin-auto bits, table span col/row, text style codes + lineHeightPx, math decomposition rows, pseudo content string refs) |

Combining `sticky-v1` with the other additive features adds +4 to each
surface: `abi-v2` + `sticky-v1` = 44 / 47, `abi-v2` + `text-layout-v1` +
`sticky-v1` = 49 / 52, `abi-v3` + `sticky-v1` = 48 / 51, `abi-v3` +
`text-layout-v1` + `sticky-v1` = 53 / 56.
`hooks-v1` adds +2 to every surface above (`default` 36 / 39, `sticky-v1` 40 / 43,
`abi-v2` 42 / 45, `abi-v3` 46 / 49, `text-layout-v1` 47 / 50, `abi-v3` +
`text-layout-v1` 51 / 54, and +2 on each `sticky-v1` combination).

`abi-v2`, `abi-v3`, `text-layout-v1`, `sticky-v1` and `hooks-v1` are default
off, so the committed default `dist/` artifact and the core ABI v1/v2 profiles
keep their 34/37 export surface. `core_embed::EXPORTS` carries all twenty
feature-combination arms (M396 wired `text-layout-v1`; M423 added the
`sticky-v1` arms; M462 added the `hooks-v1` arms).

### M462 `hooks-v1` typed layout extras (`air_layout_set_layout_extras`)

- `air_layout_layout_extras_stride_u32() -> u32` — per-row stride in u32 words
  (16 = 64 B per style row).
- `air_layout_set_layout_extras(handle, words_ptr, row_count) -> u32` —
  installs one typed extras row per style row (`row_count == 0` clears). The
  arena-backed little-endian u32 stream is: 6-word header (`magic` `"EXTR"` =
  `0x5254_5845`, `version` 1, `row_count`, `math_row_count`, `string_count`,
  reserved 0) + `row_count * 16` row words + `math_row_count * 12` math words +
  `string_count` length-prefixed UTF-8 strings (format in
  `src/layout/extras.rs`). Row fields: flags, margin-auto bits (top/right/
  bottom/left), table span col/row, text style codes (fontStyle / wordBreak /
  overflowWrap) + `lineHeightPx` f32 bits, math range start/count, pseudo
  `::before` / `::after` content string refs. Malformed streams return
  `V2_ABI_ERR_INVALID_RECORD` (36) atomically (old table kept).

The kernel decodes rows into internal side records merged at style compile /
driver source-buffer time: margin-auto bits -> `CompiledStyle` margin-* `auto`
fields; text style + `lineHeightPx` -> `CompiledStyle` `fontStyle` /
`lineHeight` (+ `wordBreak` / `overflowWrap` raw extras); math decomposition
rows -> `width` / `height` / `min-*` / `max-*` / `left` / `right` / `top` /
`bottom` raw `min()/max()/clamp()/calc()` expressions resolved against the
containing block; table span col/row -> node `col_span` / `row_span` source
columns; pseudo content refs -> stored on the row side record. The JS adapter
(`src/air-assembly/layout-options.mjs` + `src/air-layout/rust-layout.mjs`)
feature-detects the exports and sends the typed rows; without them the
existing JS hook folding stays the fallback path.

### M242 `abi-v3` handoff consumers (S5-2a)

- `air_layout_set_tree_from_segments(handle, header_ptr, parent_index, style_id, flags, text_run_id, intrinsic_w, intrinsic_h, col_span, row_span, external_node_id, style_segment_id) -> u32`
  — header + 9 node columns stay borrowed from the shared Layout slot; the
  flat typed StyleTable is resolved from a `STYLE_ROWS` (kind 1) segment
  (`len == header.style_count * 512`, align 4) and passed as a borrowed
  `&[u32]` (single copy into the session).
- `air_layout_set_side_tables_ust1_from_segment(handle, segment_id) -> u32`
  — resolves a `STYLE_UST1` (kind 2) segment (`len % 4 == 0`, align 4),
  accepts only non-canonical UST1 streams (`"UST1"` magic, canonical flag
  clear; AIRS / canonical / malformed → `36`), atomic keep-old; empty segment
  clears the side tables.

### M247 `abi-v3` handoff producer (S5-2b)

- `air_layout_publish_segments(handle) -> u32` — atomically publishes the
  session-owned outputs of the last successful `relayout` as 9 `audit-arena`
  handoff segments through `audit_arena::handoff::publish_batch`, owned by
  `(slot = ArenaSlot::Layout, owner_ns = OWNER_NS_LAYOUT (2), owner_handle =
  handle, owner_generation = output_generation)`:

  | kind | name | payload | bytes per row | align |
  | --- | --- | --- | --- | --- |
  | 3 | `LAYOUT_ROWS` | `RichOutputRow` rows | 136 | 8 |
  | 4 | `LAYOUT_LINES` | `RichLineRow` rows | 40 | 4 |
  | 5 | `LAYOUT_GLYPHS` | `LayoutGlyphRow` rows (abi-v2) | 64 | 8 |
  | 6 | `LAYOUT_TEXT_OUT` | UTF-8 visual text bytes | 1 | 1 |
  | 8 | `LAYOUT_STICKY` | sticky table (LE u32 words) | 64 | 4 |
  | 9 | `LAYOUT_PSEUDO` | pseudo metadata (LE u32 words) | 12 | 4 |
  | 10 | `LAYOUT_CLIP_WORDS` | resolved clip shape word stream | 4 | 4 |
  | 11 | `LAYOUT_TREE_LINKS` | render node rows (12 u32) | 48 | 4 |
  | 12 | `LAYOUT_CHILDREN` | children CSR (u32 words) | 4 | 4 |

  Empty buffers publish `ptr = 0, len = 0`. `LAYOUT_TREE_LINKS` node rows are
  `[parent i32 (-1 root), child_start, child_count, node_id (= external_node_id),
  style_row (= style_id), run_row (= text_run_id; 0xffffffff = none), kind
  (0 element / 1 text from HAS_TEXT), rect_flags (bit0 has_rect), rect x, y, w,
  h f32 bits]` built at relayout commit from the base `V2Session` columns +
  validated children CSR and the output `rect_border` (display:none rows emit
  `rect_flags = 0` and a zero rect); `LAYOUT_CHILDREN` is the matching
  `child_index` CSR. When
  pseudo expansion makes the output row count differ from the base node
  count, `LAYOUT_TREE_LINKS` cannot be built and the whole publish fails
  closed with `44 + LenMismatch` (47).

  Status: `0` ok; `32` invalid handle; `33` no successful relayout output yet
  (`V2_ABI_ERR_SESSION_NOT_READY`); `44 + SegmentError::code()` (`45..=54`)
  on handoff rejection (`publish_batch` is atomic: on failure prior live
  segments and cached ids stay untouched). Same-generation republish
  atomically replaces the owner's whole segment set (prior ids become
  `STALE_GENERATION`).
- `air_layout_segment_id(handle, kind) -> u32` — current live segment id for
  kind `3..=6`, `8..=12`; `0` when none was published, the stored segment is
  stale/released/not owned by this handle, or the handle/kind is invalid.

Generation and invalidation:

- `output_generation: u32` starts at `0` and increments (saturating) on every
  successful `relayout` output; published segments carry it as
  `SegmentDesc::owner_generation`.
- Every mutating export invalidates the owner's live layout segments and
  clears the cached ids at entry (fail-closed, also when the mutation later
  fails): `register_font_asset`, `stage_text_run`, `set_tree`,
  `set_tree_flat_styles`, `set_tree_from_segments`, `apply_delta`, `relayout`,
  `relayout_viewport`, `set_text_options`, `set_pseudo_specs`,
  `set_clip_shapes`, `set_side_tables`, `set_side_tables_ust1_from_segment`
  and `session_free`.
- Sticky and pseudo tables are stored as little-endian `u32` words
  (`Vec<u32>`, 4-byte aligned) so the backing allocations satisfy the
  handoff alignment; `air_layout_sticky_ptr` / `air_layout_pseudo_ptr` expose
  the identical byte sequence and `sticky_row_bytes()` / `pseudo_row_bytes()`
  return the LE byte copy.

## Build, tests and provenance

```bash
# default / abi-v2 / abi-v3 / text-layout-v1 / sticky-v1 tests
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml --features abi-v2
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml --features abi-v3
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml --features text-layout-v1
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml --features sticky-v1

# default standalone artifact (deterministic; 0 imports, 34 functions / 37 exports)
CARGO_TARGET_DIR=out/layout-target cargo build --release --offline --locked \
  --target wasm32-unknown-unknown --manifest-path crates/audit-layout-kernel/Cargo.toml

# optional text-layout-v1 artifact for the JS wasm parity test (not committed)
CARGO_TARGET_DIR=out/layout-target-tv1 cargo build --release --offline --locked \
  --target wasm32-unknown-unknown --features text-layout-v1 \
  --manifest-path crates/audit-layout-kernel/Cargo.toml
mkdir -p out/text-layout-v1
cp out/layout-target-tv1/wasm32-unknown-unknown/release/audit_layout_kernel.wasm out/text-layout-v1/

# optional sticky-v1 artifact for the JS wasm parity test (not committed)
CARGO_TARGET_DIR=out/layout-target-sticky cargo build --release --offline --locked \
  --target wasm32-unknown-unknown --features sticky-v1 \
  --manifest-path crates/audit-layout-kernel/Cargo.toml
mkdir -p out/sticky-v1
cp out/layout-target-sticky/wasm32-unknown-unknown/release/audit_layout_kernel.wasm out/sticky-v1/

# optional abi-v3 standalone artifact for the JS wasm-surface tests (not committed)
CARGO_TARGET_DIR=out/layout-target-v3 cargo build --release --offline --locked \
  --target wasm32-unknown-unknown --features abi-v3 \
  --manifest-path crates/audit-layout-kernel/Cargo.toml
mkdir -p out/abi-v3-layout
cp out/layout-target-v3/wasm32-unknown-unknown/release/audit_layout_kernel.wasm out/abi-v3-layout/

# JS contract tests
node --test test/kernel/*.test.mjs test/air-layout/*.test.mjs
```

Provenance (size/SHA-256 are informational, not pinned in tests):

- Default `dist/audit_layout_kernel.wasm` (M462 rebuild with `hooks-v1`
  default-off: all `hooks-v1` code is cfg-gated, export surface unchanged
  34 `air_layout_*` functions / 37 exports, 0 imports; rebuild size/sha recorded
  in the M462 delivery report; a rebuild from a different worktree path has the
  same size but a different SHA-256 because panic-location strings embed the
  absolute path dependency paths).
- Previous default `dist/audit_layout_kernel.wasm` (M438 rebuild after accepting
  StyleRecord v2 schema rev 2: `typed_style_rev1_fields` / `typed_style_builder`
  now accept rev 0/1/2, keeping words 120..125 as the rev 1 payload and
  validating the rev 2 word 126/127 extras payload fail-closed; rev 3+ stays
  `UnsupportedSchemaRev`. Export surface unchanged 34 `air_layout_*` functions /
  37 exports, 0 imports): `1,023,507 B`, SHA-256
  `c458372b5e913cdd09b87359bb1433c2b6b197b976667dfbd784349ac4fc5133`,
  0 imports, 34 `air_layout_*` functions / 37 exports.
- Previous default `dist/audit_layout_kernel.wasm` (M423 rebuild after adding the
  default-off `sticky-v1` slice: all new code is cfg-gated so the default
  feature set keeps its 34 functions / 37 exports and the same
  `1,021,679 B` size as the M389 artifact; the SHA-256 differs only because
  the path dependencies embed the worktree path): `1,021,679 B`, SHA-256
  `fa3c8683618b334a1bd5c7717b73192e055089964c8ec71aab6b186b59e89a21`,
  0 imports, 34 `air_layout_*` functions / 37 exports.
- Optional `sticky-v1` standalone artifact (not committed; 38 functions / 41
  exports, 0 imports): `1,028,831 B`, SHA-256
  `4a4e2966ea34aaff12c594a0f5495423cd41c7b341577af7bafc26d59d569562`
  (`--features sticky-v1`, same worktree).
- Previous default `dist/audit_layout_kernel.wasm` (M389 rebuild after the
  TEXT-1 line-break slice: UAX #29 grapheme-cluster guard in
  `font_run_bridge::line_break_opportunities`; the `text-layout-v1` exports
  themselves stay behind the default-off feature): `1,021,679 B`, SHA-256
  `27fc62d6aef863a34635d0e4ecbe6491181229c0ea00e92675cfe72ac905b878`,
  0 imports, 34 `air_layout_*` functions / 37 exports (two clean
  `CARGO_TARGET_DIR` rebuilds in that worktree byte-identical). Note: the
  artifact embeds the absolute source paths of the `audit-ust1` / `audit-arena`
  path dependencies in panic-location strings, so a rebuild from a different
  worktree path has the same size/exports but a different SHA-256.
- Optional `text-layout-v1` standalone artifact (not committed; 45 functions /
  48 exports, 0 imports): `1,065,459 B`, SHA-256
  `c07bf3bd254300fe3a68863704094c4a92e12fe7018d2558bd0e3748d057f9dc`
  (`--features text-layout-v1`, same worktree).
- Previous default `dist/audit_layout_kernel.wasm` (M271 rebuild after the
  text-gap work: soft-hyphen line-end replacement, text-align justify
  expansion, ellipsis provider-glyph contract): `1,021,470 B`, SHA-256
  `11f74d413e8fed3760e4dbf5d0554d0996733563e798148a43f2c77084994566`,
  0 imports, 34 `air_layout_*` functions / 37 exports.
- M247 rebuild after aligned sticky/pseudo word buffers: `1,015,696 B`,
  SHA-256 `343763df1c6984a38f7738ba41cbd3dd30e9e5702877a58b3dfb75d8f7260324`,
  0 imports, 34 `air_layout_*` functions / 37 exports.
- M242 baseline (`abi-v3` 42-function S5-2a stage): `1,015,999 B`, SHA-256
  `8e437afc...2eb9f7`.

## M271 text gaps (export surfaces stay frozen 34/40/44)

All three gaps are encoded through existing inputs/outputs — no new wasm
export, no stride change; the 64 B `LayoutGlyphRow` keeps its layout
(`reserved0` at offset 56 is now the defined `justify_extra` f32 bits,
`V2_ABI_GLYPH_OFF_JUSTIFY_EXTRA`).

| Gap | Input / authority | Output encoding |
| --- | --- | --- |
| Soft hyphen U+00AD line-end replacement | UAX #14 BA break after U+00AD (`text.rs`/`inline.rs`); provider FontChain U+002D advance (`V2TextInput::soft_hyphen_advance`, internal; FontChain only, no guessed em) | `LINE_FLAG_SOFT_HYPHEN` (1<<4) on the soft-wrapped line; line `w` includes the hyphen advance; glyph row for the trailing U+00AD slot: `code_point = U+002D`, `V2_ABI_GLYPH_FLAG_SOFT_HYPHEN` (1<<7), `advance` = hyphen advance, `face_slot` resolved for U+002D, source U+00AD `char_start/end` + byte range. Fail-safe: no provider metric → hidden zero-width, no flag; `content + hyphen > limit` (JS M748) rejects the breakpoint and keeps the segment on one line; paragraph-end/hard-break soft hyphens never render. |
| `text-align: justify` | CSS Text 3 §7.3; typed style `textAlign` enum `justify` (align kind 3); expandable points are U+0020 space units only | `LINE_FLAG_JUSTIFY` (1<<3) on each soft-wrapped non-last line; line `w` = justified box width; glyph rows keep base `advance`, put `justify_extra` f32 bits in `reserved0` (offset 56) and expand `x` (`x[i+1] = x[i] + advance[i] + justify_extra[i]`; JS `glyph.justifyExtra` parity). Last line, hard-break lines and space-less lines are not stretched. |
| Ellipsis flag / metric authority (M253 S2c) | layout flag authority + provider ellipsis glyph authority: provider FontChain U+2026 advance & face (or legacy AIRS field 18 hint) | `FLAG_ELLIPSIS` (flags_out bit4) + `LINE_FLAG_ELLIPSIS` (1<<2) + reserved virtual slot `end_char - 1`; `EMIT_GLYPHS` virtual glyph slot: `code_point = U+2026`, `V2_ABI_GLYPH_FLAG_ELLIPSIS` (1<<1), `advance` = provider U+2026 advance, `face_slot` resolved for U+2026, empty byte range at the kept prefix end. No provider ellipsis glyph → fail-safe: no truncation, no flags. |

Note: the JS wrapper (`src/air-layout/rust-layout.mjs`, out of this crate's
scope) consumes `LINE_FLAG_ELLIPSIS` only; it does not yet read
`LINE_FLAG_JUSTIFY` / `LINE_FLAG_SOFT_HYPHEN` or glyph `justify_extra` (line
geometry already flows through `LineBox` width/x).

## M389 TEXT-1 `text-layout-v1` slice (default-off feature, additive exports)

First Rust text-layout slice (M353 survey TEXT-1): grapheme clusters, kinsoku
prohibit tables, sequence-level line-break opportunities, letter-spacing /
word-spacing / tabular-nums run measurement. Pure Rust API in
`src/text_layout.rs` (`cluster_boundaries`, `break_opportunities`,
`kinsoku_intervals`, `measure_text`) is always compiled; the 5 additive C ABI
exports are gated behind `text-layout-v1 = ["abi-v2"]` (default off; default
34/37 and abi-v2 40 / abi-v3 44 surfaces unchanged).

| Export | Inputs / outputs |
| --- | --- |
| `air_layout_text_abi_version()` | returns `TEXT_LAYOUT_ABI_VERSION` = 1 |
| `air_layout_text_cluster_boundaries(text_ptr, text_len, out_ptr, out_cap, out_count_ptr)` | UAX #29 cluster boundaries (u32 scalar indices, incl. 0 and count) |
| `air_layout_text_break_opportunities(handle, font_asset_id, text_ptr, text_len, preserve_spaces, out_ptr, out_cap, out_count_ptr)` | sequence-level break opportunities (u32 scalar indices) over the registered FontChain; kinsoku from the primary face's baked FAF1 tables |
| `air_layout_text_kinsoku_intervals(handle, font_asset_id, kind, out_ptr, out_cap, out_count_ptr)` | baked `(start, end)` u32 pairs; `kind` 0 = prohibit-start / 1 = prohibit-end; `out_cap` in u32 words (2 words per interval), `*out_count_ptr` = interval count |
| `air_layout_text_measure(handle, font_asset_id, text_ptr, text_len, options_ptr, out_advances_ptr, out_advances_cap, out_count_ptr, out_metrics_ptr)` | per-scalar f32 advances (same-face kern + cluster-tail letter-spacing + word-spacing + tabular-nums equalization) + `V2AbiTextLayoutMetrics` (32 B: ascent/descent/normal line height/line ascent/line box/x-height, NaN = absent); `V2AbiTextLayoutOptions` 32 B (font/letter/word/line-height, `white_space` = StyleRecord v2 word-80 code, `text_transform` 0 only, `tab_size` ≥ 1, `flags` bit0 kern / bit1 cluster letter-spacing / bit2 tabular-nums) |

Conventions: all pointers are validated against the shared `audit-arena`
Layout slot window (null → 29, misaligned → 30, out-of-window/stale → 43);
`out_cap == 0` + null `out_ptr` = query mode (`*out_count_ptr` = total count);
success writes `min(total, out_cap)` items and the total count; any failure is
atomic (no output written, count untouched). Output spans (`out_ptr` /
`out_count_ptr` / `out_metrics_ptr`) must not overlap each other (overlap →
`INVALID_RECORD` 36, `what = "text_layout.overlap"`). Strict UTF-8 input
(invalid → `INVALID_RECORD` 36); `V2AbiTextLayoutOptions.white_space` uses the
typed StyleRecord v2 word 80 `WHITE_SPACE` codes (`TYPED_STYLE_WHITE_SPACE_KEYWORDS`):
0 = unset sentinel → Normal (same default as the kernel style path), 1 normal,
2 nowrap, 3 pre, 4 pre-wrap, 5 pre-line, 6 break-spaces → PreWrap, ≥ 7 →
`INVALID_RECORD` (so TEXT-1b can pass `words[TYPED_STYLE_WORD_WHITE_SPACE]`
through without translation); `tab_size` has no sentinel — pass the CSS default
8, `0` → `INVALID_RECORD`; `text_transform` only 0 (none; else `FONT_RUN` 39).

Parity: `test/air-layout/text-layout-v1-corpus.mjs` builds
`tests/fixtures/text_layout_v1_font.faf1` + `text_layout_v1_parity_corpus.json`
from the JS oracle (`src/air-font/text-layout.mjs` `breakOpportunities` /
`layoutText`, `grapheme-break.mjs`, `buildLineBreakProhibitIntervals`);
`cargo test` embeds the corpus in `src/text_layout.rs` unit tests and
`tests/text_layout_v1_abi.rs` (`--features text-layout-v1`) drives the ABI;
`test/air-layout/text-layout-v1-contract.test.mjs` pins the contract/fixture
freshness and `test/air-layout/text-layout-v1-wasm-parity.test.mjs` runs the
full corpus through a feature-built wasm when one is present
(`AUDIT_LAYOUT_TEXT_V1_WASM` or `out/text-layout-v1/audit_layout_kernel.wasm`,
otherwise skipped).

Scope notes: the default inline packer (`inline.rs`) still uses pair-level
`can_break_between` (TEXT-1b wiring is a later slice); tabs in `measure` keep
the static tab-stop model (`space_advance * tab_size`, TEXT-1c); `text-transform`
is not implemented in the kernel slice (TEXT-1e); the JS oracle path is
unchanged apart from the additive read-only `breakOpportunities` export.

## M423 STICKY-1 `sticky-v1` slice (default-off feature, additive exports)

Per-frame sticky displacement table slice. Reuses the existing sticky solver
(`layout::positioning::solve_sticky_tree` / `resolve_sticky_box_details`) with
per-output-row scroll/viewport inputs and composes ancestor-or-self total
displacement; a scroll-only `set_scroll` solve never reflows, never mutates the
layout output tables and never bumps `relayout_count` / `output_generation`.
Pure Rust helpers live in `src/sticky_v1.rs`; the 4 C ABI exports are gated
behind `sticky-v1 = []` (independent of `abi-v2`; default 34/37 → 38/41).

| Export | Inputs / outputs |
| --- | --- |
| `air_layout_sticky_set_scroll(handle, rows_ptr, row_count) -> u32` | stage per-output-row scroll/viewport rows (stride 8 u32/f32 words: `[node_row, scroll_x f32, scroll_y f32, view_x f32, view_y f32, view_w f32, view_h f32, flags u32]`); `row_count == 0` clears overrides and falls back to the header scroll/viewport; otherwise `row_count` must equal the last relayout's output row count and every `node_row` must equal its index; all f32 finite, `view_w`/`view_h >= 0`, reserved `flags == 0` |
| `air_layout_sticky_disp_count(handle) -> u32` | displacement table row count (= output row count of the last successful relayout; 0 for invalid handle / no output) |
| `air_layout_sticky_disp_ptr(handle) -> *const u8` | read-only pointer (`count * 16` B; null when empty/invalid) |
| `air_layout_sticky_disp_stride_u32() -> u32` | displacement row stride in u32 words (= 4; 16 B) |

Displacement row layout (4 little-endian u32 words = 16 B, one row per output
row, ascending `node_row == index`):

`[node_row u32, dx f32 bits, dy f32 bits, flags u32]`

- `dx` / `dy`: ancestor-or-self composed total displacement
  (`total[i] = own_shift[i] + total[parent[i]]`, mirroring the JS runtime
  `stickyPaintLayoutOf` ancestor-or-self sum); non-sticky rows without a sticky
  ancestor are `0/0`, plain descendants of a sticky node inherit the ancestor's
  displacement.
- `flags`: the row's own `STICKY_FLAG_*` mask from `solve_sticky_tree`
  (`IS_STICKY` 1, `SHIFTED_X` 2, `SHIFTED_Y` 4, `CLAMPED_TOP` 8,
  `CLAMPED_BOTTOM` 16, `CLAMPED_LEFT` 32, `CLAMPED_RIGHT` 64); 0 for non-sticky
  rows even when their composed total is non-zero.

Validation/status: `0` ok; `32` invalid handle; `29`/`30`/`43` null/misaligned/
out-of-arena pointer; `31` capacity exceeded; `36` invalid row/count
(`INVALID_RECORD`, atomic keep-old); `40` sticky solver error (atomic keep-old).
Every mutating handle export (except `relayout` / `relayout_viewport`, which
recompute the table) invalidates the displacement table at entry (fail-closed);
`set_tree` / `apply_delta` / `set_text_options` drop the retained input snapshot
through `clear_output_state`. A relayout resets per-row overrides and re-solves
with the header scroll/viewport.

Precision contract (f32 vs f64): the kernel solver and displacement rows are
f32 (input geometry is already f32); the JS runtime `computeStickyDisplacement`
oracle computes in f64. Parity compares with `max(1e-3 px, 1e-5 * |expected|)`
(≈0.01 px at |d| = 1e4); the kernel does not emit f64.

Tests: `src/sticky_v1.rs` unit tests (composition / clamp flags / preorder row
mapping / decode matrix / atomic state), `tests/sticky_v1_abi.rs`
(`--features sticky-v1`, 7 tests) and
`test/air-layout/sticky-v1-wasm-parity.test.mjs` (optional feature-built wasm
via `AUDIT_LAYOUT_STICKY_V1_WASM` or `out/sticky-v1/audit_layout_kernel.wasm`,
otherwise skipped; 6-scene corpus vs JS f64 oracle + scroll-only invariance +
negative matrix). `v2_abi::tests::m423_sticky_v1_set_scroll_keeps_output_and_generation`
pins the no-reflow / no-generation-bump contract.

Scope notes: the JS runtime/adapter (`src/air-runtime/runtime.mjs`,
`src/air-layout/rust-layout.mjs`) and `crates/audit-core` are untouched; wiring
the displacement table into the JS paint path and the unified core profile is a
follow-up slice.

## M438 StyleRecord v2 schema rev 2 acceptance

`style.rs` `typed_style_rev1_fields` and `typed_style_builder` accept word 0
schema rev 0, 1 and 2 (rev 3+ → `TypedStyleError::UnsupportedSchemaRev`).
Rev 2 keeps the exact rev 1 payload in words 120..125 (displayOverride,
textOverflow, numeric verticalAlign, fontChainId, transformPctFlags) and
carries the extras-only payload in words 126/127, validated fail-closed like
the style/animation kernels and the JS `decodeStyleRecordV2Strict`:

- word 126 `extrasFlags`: known mask `1048575` (bits 20..31 must be zero),
  mixBlendMode 0..=16, isolation 0..=1, outlineStyle 0..=9 (out-of-range →
  `UnknownEnumCode`, reserved bits → `InvalidRev2Flags`);
- word 127 `extrasRef` (`textGradientRef`): presence bit 10 of word 126 must
  equal `word 127 != 0` (mismatch → `InconsistentRev2`).

The layout decoder only consumes words 0..86 plus the rev 1 payload in words
120..125; rev 2 extras are validated and ignored. The JS bridge
(`src/air-layout/rust-layout.mjs` `v2WordsSchemaValid`) mirrors the same
rev 0/1/2 grammar so rev 2 rows no longer fall back to the v1 conversion.

Tests: `style.rs` `rev2_keeps_rev1_payload_and_validates_extras_fail_closed`
plus `test/air-layout/m438-style-record-rev2-bridge.test.mjs` (rev 2 layout
parity with rev 1 for display-override / vertical-align / textOverflow /
extras rows; rev 2 extras and rev 3 fail-closed matrix).
