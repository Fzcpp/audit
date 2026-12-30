# audit-font-shaper `atlas-plan` profile (M395 RES-1)

Default-off additive glyph-atlas shelf-packing planner exports behind the
`atlas-plan` Cargo feature. The default `dist/audit_font_shaper.wasm` (15
`fs_*` functions / 18 exports, sha256 `17abff9b…80e0`, 197,284 B) is unchanged;
the feature profile artifact is `dist-atlas-plan/audit_font_shaper.wasm`.

## What it computes

Pure integer Rust port of the canonical JS glyph page shelf allocator
(`src/air-texture/atlas-dirty.mjs` `createGlyphPageSurface.alloc`) plus the
fresh-atlas multi-page allocation loop of `src/air-font/glyph-atlas.mjs`
(`addGlyph` -> `ensureSpaceFor` / `fitsBlankPage`) for `overflowPolicy: 'fail'`
with no preset pages and no LRU eviction:

- shelf packing: left-to-right on the current shelf, wrapping to
  `cursorY + shelfHeight + gap` when `nextX + w > pageWidth - padding &&
  nextX > padding`; a rect that does not fit returns `None` and leaves the
  shelf untouched;
- page allocation: per glyph, `glyph-too-large` when `padding + w > pageWidth -
  padding || padding + h > pageHeight - padding`, otherwise scan pages from
  the last one back to the first, then create a page while `pages < maxPages`
  (`max-pages` otherwise); failed glyphs never mutate shelf state;
- zero-size glyphs (`w == 0 || h == 0`) consume no shelf space and are
  recorded at `(0, 0)` on the last page (creating the first page when the
  fresh atlas has none).

The JS implementation stays the oracle and the production default path; this
profile is an additive slice for later kernel wiring (no JS caller is switched
to it here).

## Exports (additive, `--features atlas-plan` only)

| Export | Kind | Contract |
|---|---|---|
| `fs_atlas_plan(page_width, page_height, padding, gap, max_pages, glyph_count) -> i32` | function | Reads `glyph_count` staged little-endian `u32` pairs `[width, height]` from the shared `audit-arena` Font slot (stage with `fs_input_ensure_capacity(glyph_count * 8)` + `fs_input_ptr()`), plans placements in input order. Returns `0` on success, or `-1` invalid params, `-2` glyph cap, `-3` staged input unavailable, `-4` allocation failure; any failure clears the output buffer. |
| `fs_atlas_plan_output_ptr() -> *mut u32` | function | Base pointer of the last plan output words (crate-owned, valid until the next `fs_atlas_plan` call; never free). |
| `fs_atlas_plan_output_len() -> u32` | function | Number of output `u32` words (`0` after a failed call or before the first call). |

Output word layout:

- header `3` words: `[page_count, placed_count, failed_count]`
- `glyph_count` glyph records x `4` words: `[page_index, x, y, status]`
  (`status`: `0` placed, `1` glyph-too-large, `2` max-pages)
- `page_count` page records x `3` words: `[cursor_x, cursor_y, shelf_height]`
  (final shelf state after the whole request sequence)

Parameter bounds (fail-closed `-1`): page dims `1..=0x7fff_ffff`, `max_pages >= 1`,
padding/gap `<= 0x7fff_ffff`, and `page_dim + padding + gap <= u32::MAX` so
every emitted cursor word is representable. Safety cap:
`ATLAS_PLAN_MAX_GLYPHS = 1 << 18` (262,144 glyphs per request; `-2` above it).

Memory safety: input is read only through the crate's fail-closed
`FontSlotWindow::staged_slice` window check (no `Vec::from_raw_parts` on shared
input); internal vectors and the output buffer reserve with `try_reserve_exact`
and fail closed (`-4`) instead of aborting the `panic = "abort"` wasm build.

## Build and provenance

Profile artifact (M395, deterministic: two clean temp `CARGO_TARGET_DIR`
builds are byte-identical):

```
CARGO_TARGET_DIR=<temp> cargo build --release --offline --locked \
  --target wasm32-unknown-unknown \
  --manifest-path crates/audit-font-shaper/Cargo.toml --features atlas-plan
cp <temp>/wasm32-unknown-unknown/release/audit_font_shaper.wasm \
  crates/audit-font-shaper/dist-atlas-plan/audit_font_shaper.wasm
```

- artifact: `dist-atlas-plan/audit_font_shaper.wasm`
- size: **201,484 B**, sha256
  `e33e4fd8727a71d542f2ceca2a8aed5242b004b37ff00befbe1891af64d824f6`
- surface: **21 exports** (the default 15 `fs_*` + `memory` + `__data_end` +
  `__heap_base`, plus `fs_atlas_plan`, `fs_atlas_plan_output_ptr`,
  `fs_atlas_plan_output_len`), **0 imports**, single `memory`
- toolchain: `rustc 1.96.1 (31fca3adb 2026-06-26)` / `cargo 1.96.1`
  (wasm32-unknown-unknown, release profile `opt-level="s"`, `lto=true`,
  `codegen-units=1`, `panic="abort"`, `strip=true`)
- base: `3773e8cf` (M395 worktree)

The default `dist/audit_font_shaper.wasm` was not rebuilt: a local rebuild of
the unmodified default profile with this toolchain yields 197,330 B (toolchain
drift vs the committed 197,284 B / `17abff9b…80e0`), and the default export
surface stays 18 exports / 0 imports with no `fs_atlas_*` exports either way.

## Unified core rebuild

`crates/audit-core` depends on `audit-font-shaper` with default features
(`atlas-plan` off), so `crates/audit-core/dist*` artifacts and their export
gates are unaffected by this slice. Enabling `atlas-plan` in a core ABI
profile (v5 or later) would require a core profile decision plus a `dist-*`
rebuild, `.br` refresh, manifest update and export-gate update; not part of
M395.

## Verification

- `cargo test --offline --locked --manifest-path crates/audit-font-shaper/Cargo.toml --features atlas-plan`
  — 74 unit + 5 `tests/atlas_plan.rs` + existing integration suites, 0 failed
- `cargo test --offline --locked --manifest-path crates/audit-font-shaper/Cargo.toml`
  — 68 unit (default profile; `tests/atlas_plan.rs` compiles empty), 0 failed
- `node --test test/air-texture/*.test.mjs` — 467 pass / 0 fail (includes the
  new `atlas-plan-kernel.test.mjs` adapter/ABI contract suite and
  `atlas-plan-parity.test.mjs` Rust-vs-JS oracle parity suite)
- `node --test test/air-core-gate/*.test.mjs test/air-kernel-core/*.test.mjs`
  — 320 pass / 0 fail (export-surface gates unchanged)
- `node --test test/air-font/*.test.mjs` — 494 pass / 0 fail (JS oracle suites)
