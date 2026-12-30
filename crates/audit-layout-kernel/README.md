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
| `--features abi-v2` | 40 | 43 | +6 M205 CAP_TEXT exports (`air_layout_set_text_options`, `air_layout_glyphs_*`, `air_layout_text_out_*`) |
| `--features abi-v3` | 44 | 47 | implies `abi-v2`; +4 Stage 5 handoff exports (M242 consumers + M247 producers) |

`abi-v2` and `abi-v3` are default off, so the committed default `dist/`
artifact and the core ABI v1/v2 profiles are unchanged.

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
# default / abi-v2 / abi-v3 tests
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml --features abi-v2
cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml --features abi-v3

# default standalone artifact (deterministic; 0 imports, 34 functions / 37 exports)
CARGO_TARGET_DIR=out/layout-target cargo build --release --offline --locked \
  --target wasm32-unknown-unknown --manifest-path crates/audit-layout-kernel/Cargo.toml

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

- Default `dist/audit_layout_kernel.wasm` (M271 rebuild after the text-gap
  work: soft-hyphen line-end replacement, text-align justify expansion,
  ellipsis provider-glyph contract): `1,021,470 B`, SHA-256
  `11f74d413e8fed3760e4dbf5d0554d0996733563e798148a43f2c77084994566`,
  0 imports, 34 `air_layout_*` functions / 37 exports (deterministic rebuild
  verified byte-identical from a clean target directory).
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
