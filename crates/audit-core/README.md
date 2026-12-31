# audit-core — unified persistent core (P6)

Single Rust `cdylib` + `rlib` wasm core combining `audit-layout-kernel`,
`audit-style-kernel`, `audit-render-plan-kernel` and `audit-font-shaper` into
one module with one shared linear memory and 0 imports. All four kernels are
linked as path dependencies; each namespace module re-exports the kernel's
`core_embed` surface and invokes its `init` / `force_link` hook so all 109 v1
(156 v2) C ABI exports survive LTO and wasm section GC.

Cargo feature `abi-v2` (default off, M211) selects the additive core ABI
version 2 profile: it enables the layout / render-plan `abi-v2` exports and
links the `audit-hit-kernel`, `audit-svg-kernel` and `audit-anim-kernel`
namespaces (159 exports = 156 functions + 3 linker exports, `air_core_abi_version`
= 2, `air_core_capabilities` = `0xffe`). M307 also enables
`audit-anim-kernel/anim-v2` inside `abi-v2` (inherited by `abi-v3`), so the
linked `air_anim_sample` accepts flag bit2 (`ANC1` context input) and bit3
(`ANM1` metadata output) while the 12 `air_anim_*` exports and capability
masks stay unchanged.

Cargo feature `abi-v3` (default off, M251; implies `abi-v2`; M289 adds
style content-info) selects the additive core ABI version 3 handoff
profile: 7 `air_arena_*` handoff registry exports, 4 layout / 5 style (2
handoff + 3 content-info) / 3 render-plan exports (178 exports = 175
functions + 3 linker exports, `air_core_abi_version` = 3,
`air_core_capabilities` = `0x1ffe`, bit 12 `CAP_ARENA_HANDOFF 0x1000`). The
3 content-info exports (`air_style_content_count`, `air_style_content_len`
and `air_style_content_ptr`) are an optional additive group: base 172
functions / 175 exports stay valid and a partial trio fails closed.

## Current exports (linked build, core ABI v1 default)

- `air_core_abi_version() -> u32` — returns `1` (returns `2` with feature
  `abi-v2`).
- `air_core_capabilities() -> u32` — linked-namespace bitmask; returns
  `0x7e` in this build (all four namespaces linked, shared memory, zero-copy
  arena):
  - bit 0 `0x01`: reserved, must be 0 under core ABI v1
  - bit 1 `0x02`: layout namespace (34 `air_layout_*` exports)
  - bit 2 `0x04`: style namespace (15 `air_style_*` exports)
  - bit 3 `0x08`: render-plan namespace (43 `air_render_*` exports)
  - bit 4 `0x10`: font-shaper namespace (15 `fs_*` exports)
  - bit 5 `0x20`: shared memory
  - bit 6 `0x40`: zero-copy arena
  - bits 7..31: reserved, must be 0 under core ABI v1 (known mask `0x7e`)
- linker exports: `memory` (one shared memory), `__data_end`, `__heap_base`.
- 0 imports; module instantiates with `{}`.
- Exactly 112 exports: 109 functions (2 core + 34 + 15 + 43 + 15) + 3 linker
  exports. The full union contract is in [`ABI.md`](ABI.md).

## Core ABI v2 (Cargo feature `abi-v2`, default off; M199 §7, M211)

The `abi-v2` Cargo feature links the additive v2 surface without changing the
default v1 build (`112` exports / ABI 1 / `0x7e`):

- `air_core_abi_version() -> u32` — returns `2`.
- `air_core_capabilities() -> u32` — returns `0xffe` (bits 1..11):
  - v1 bits: `CAP_LAYOUT 0x02`, `CAP_STYLE 0x04`, `CAP_RENDER_PLAN 0x08`,
    `CAP_FONT 0x10`, `CAP_SHARED_MEMORY 0x20`, `CAP_ZERO_COPY_ARENA 0x40`
  - v2 additive bits: `CAP_TEXT 0x80` (6 layout text-output exports),
    `CAP_HIT_TEST 0x100` (11 `air_hit_*` exports), `CAP_SVG 0x200`
    (9 `air_svg_*` exports), `CAP_ANIM 0x400` (12 `air_anim_*` exports),
    `CAP_RENDER_EXT 0x800` (9 additive render-plan exports: 7 Phase 4 +
    the 2 M231 text-shadow output exports)
  - bit 0 and bits 12..31 reserved (must be 0); known mask `0xffe`
    (`KNOWN_CAPABILITIES`), namespace mask `0x71e`
- 0 imports, one shared `memory`; exactly 159 exports = 156 function exports
  (2 core + 40 layout + 15 style + 52 render-plan + 15 font + 11 hit + 9 svg
  + 12 anim) + `memory`, `__data_end`, `__heap_base` (M234: the 2 M231
  render-plan text-shadow output exports join the 50-name surface).
- Namespace ABI versions: layout 2, style 1, render-plan 3, hit 1, svg 1,
  anim 1; font has no version export.
- Committed artifact: `dist-v2/audit_core.wasm` (+ deterministic Brotli twin
  `dist-v2/audit_core.wasm.br` and `dist-v2/wasm-core-pack.manifest.json`).
  The full v2 contract is ABI.md §10.

## Core ABI v3 (Cargo feature `abi-v3`, default off; M251, M289)

The `abi-v3` Cargo feature (implies `abi-v2`) links the additive handoff
surface and enables `audit-style-kernel/content-info` without changing the
v1 or v2 builds (`112` exports / ABI 1 / `0x7e` and `159` exports / ABI 2 /
`0xffe`):

- `air_core_abi_version() -> u32` — returns `3`.
- `air_core_capabilities() -> u32` — returns `0x1ffe` (bits 1..12):
  - v1 + v2 bits as above, plus bit 12 `CAP_ARENA_HANDOFF 0x1000`
    (7 `air_arena_*` registry exports + 9 kernel handoff segment exports)
  - bit 0 and bits 13..31 reserved (must be 0); known mask `0x1ffe`
    (`KNOWN_CAPABILITIES`), namespace mask stays `0x71e`
- 0 imports, one shared `memory`; 178 exports = 175 function exports
  (2 core + 7 arena + 44 layout + 20 style + 55 render-plan + 15 font +
  11 hit + 9 svg + 12 anim) + `memory`, `__data_end`, `__heap_base`. The
  base 172-function / 175-export surface stays valid: the 3 content-info
  exports are an optional additive group (all 3 or none; partial fails
  closed in the strict gates).
- Namespace ABI versions: layout 2, style 1, render-plan 3, hit 1, svg 1,
  anim 1, arena handoff registry 1; font has no version export.
- The 19 additive exports (16 handoff + 3 optional content-info):
  7 `air_arena_*` registry functions
  (`air_arena_handoff_abi_version`, `air_arena_segment_count`,
  `air_arena_segment_desc`, `air_arena_segment_ptr`,
  `air_arena_segment_validate`, `air_arena_segment_release`,
  `air_arena_segment_epoch`), 4 layout handoff exports
  (`air_layout_set_tree_from_segments`,
  `air_layout_set_side_tables_ust1_from_segment`,
  `air_layout_publish_segments`, `air_layout_segment_id`), 5 style exports
  (handoff `air_style_publish_segments`, `air_style_segment_id`; content-info
  `air_style_content_count`, `air_style_content_len`,
  `air_style_content_ptr`) and 3
  render-plan handoff exports (`air_render_set_styles_from_segment`,
  `air_render_set_side_tables_from_segment`,
  `air_render_set_tree_from_segments`).
- Committed artifact: `dist-v3/audit_core.wasm` (+ deterministic Brotli twin
  `dist-v3/audit_core.wasm.br` and `dist-v3/wasm-core-pack.manifest.json`).
  The full v3 contract is ABI.md §11.

## Core ABI v4 (Cargo feature `abi-v4`, default off; M367, M348 survey)

The `abi-v4` Cargo feature (implies `abi-v3`; enables
`audit-render-plan-kernel/abi-v5`, which implies render abi-v4 -> abi-v3 ->
abi-v2) aggregates the 13 S2e filters/groups exports (M297) and the 5 S2d
resources/image-item exports (M335) into one exact profile without changing
the v1/v2/v3 builds (`112` exports / ABI 1 / `0x7e`, `159` exports / ABI 2 /
`0xffe`, `178` exports / ABI 3 / `0x1ffe`):

- `air_core_abi_version() -> u32` — returns `4`.
- `air_core_capabilities() -> u32` — returns `0x7ffe` (bits 1..14):
  - v1/v2/v3 bits as above, plus bit 13 `CAP_RENDER_FILTERS_GROUPS 0x2000`
    (13 S2e render filters/groups exports) and bit 14
    `CAP_RENDER_RESOURCES 0x4000` (5 S2d render resources/image-item exports)
  - bit 0 and bits 15..31 reserved (must be 0); known mask `0x7ffe`
    (`KNOWN_CAPABILITIES`), namespace mask stays `0x71e`
- 0 imports, one shared `memory`; 196 exports = 193 function exports
  (2 core + 7 arena + 44 layout + 20 style + 73 render-plan + 15 font +
  11 hit + 9 svg + 12 anim) + `memory`, `__data_end`, `__heap_base`. Exact
  single surface: the 3 style content-info exports are required (no optional
  group).
- Namespace ABI versions: layout 2, style 1, render-plan 3 (unchanged;
  render abi-v4/v5 are additive exports under render ABI 3), hit 1, svg 1,
  anim 1, arena handoff registry 1; font has no version export.
- The 18 aggregated render exports: 13 S2e (`air_render_set_blend`, group
  table `air_render_group_*`, filter-state/step/function tables
  `air_render_filter_*`) + 5 S2d (`air_render_resource_stride_u32`,
  `air_render_set_resources`, `air_render_image_item_*`).
- Committed artifact: `dist-v4/audit_core.wasm` (+ deterministic Brotli twin
  `dist-v4/audit_core.wasm.br` and `dist-v4/wasm-core-pack.manifest.json`).
  The full v4 contract is ABI.md §12.

## Core ABI v5 (Cargo feature `abi-v5`, default off; M396, M439, M456, M518)

The `abi-v5` Cargo feature (implies `abi-v4`; enables
`audit-render-plan-kernel/abi-v13`, `audit-layout-kernel/text-layout-v1`,
`audit-layout-kernel/sticky-v1`, `audit-style-kernel/selector-parse`,
`audit-style-kernel/selector-query`, `audit-style-kernel/values-parse`,
`audit-style-kernel/inline-parse`, `audit-svg-kernel/svg-query` and
`audit-font-shaper/atlas-plan`) aggregates every default-off kernel feature
slice into one exact profile without changing the v1/v2/v3/v4 builds (`112`
exports / ABI 1 / `0x7e`, `159` exports / ABI 2 / `0xffe`, `178` exports /
ABI 3 / `0x1ffe`, `196` exports / ABI 4 / `0x7ffe`):

- `air_core_abi_version() -> u32` — returns `5`.
- `air_core_capabilities() -> u32` — returns `0x7ffffffe` (bits 1..30):
  - v1/v2/v3/v4 bits as above, plus bit 15 `CAP_RENDER_S2F_CONTEXT 0x8000`
    (4 S2f render abi-v6 exports), bit 16 `CAP_RENDER_S2I_INSTANCE_RANGE
    0x10000` (3 S2i Stage B render abi-v7 exports), bit 17
    `CAP_RENDER_GEOM_CLIP 0x20000` (2 GEOM-1 render abi-v8 exports), bit 18
    `CAP_LAYOUT_TEXT 0x40000` (5 layout text-layout-v1 exports), bit 19
    `CAP_STYLE_SELECTOR_PARSE 0x80000` (8 style selector-parse exports), bit
    20 `CAP_SVG_QUERY 0x100000` (6 SVG svg-query exports), bit 21
    `CAP_FONT_ATLAS_PLAN 0x200000` (3 font-shaper atlas-plan exports), bit 22
    `CAP_RENDER_FILTER_MATRIX 0x400000` (3 COMP-1 render abi-v9 composed
    filter-matrix exports), bit 23 `CAP_RENDER_BG_GEOMETRY 0x800000`
    (3 GEOM-2 render abi-v10 background-layer geometry exports), bit 24
    `CAP_LAYOUT_STICKY_V1 0x1000000` (4 layout sticky-v1 displacement
    exports), bit 25 `CAP_STYLE_SELECTOR_QUERY 0x2000000` (5 style
    selector-query VNODE-1b exports), bit 26
    `CAP_RENDER_FILTER_STEP_MATRIX 0x4000000` (3 COMP-1a render abi-v11
    filter-step-matrix exports), bit 27 `CAP_RENDER_BG_CONIC 0x8000000`
    (3 COMP-1b render abi-v12 conic exports), bit 28
    `CAP_RENDER_GROUP_BOUNDS 0x10000000` (7 COMP-1d render abi-v13
    group-bounds exports), bit 29 `CAP_STYLE_VALUES_PARSE 0x20000000`
    (11 style values-parse exports) and bit 30 `CAP_STYLE_INLINE_PARSE
    0x40000000` (11 style inline-parse exports)
  - bit 0 and bit 31 reserved (must be 0); known mask `0x7ffffffe`
    (`KNOWN_CAPABILITIES`), namespace mask stays `0x71e`
- 0 imports, one shared `memory`; 291 exports = 288 function exports
  (2 core + 7 arena + 53 layout + 69 style + 101 render-plan + 18 font +
  11 hit + 15 svg + 12 anim) + `memory`, `__data_end`, `__heap_base`. Exact
  single surface (no optional group).
- Namespace ABI versions: layout 2, style 1, render-plan 3, hit 1, svg 1,
  anim 1, arena handoff registry 1; font has no version export. The additive
  v5 slices carry their own slice version exports (`air_layout_text_abi_version`,
  `air_style_selector_abi_version`, `air_style_selector_query_abi_version`,
  `air_style_value_abi_version`, `air_style_inline_abi_version`,
  `air_svg_query_abi_version` = 1; `sticky-v1` has no version export).
- The 95 aggregated v5 exports: 5 layout text-layout + 4 layout sticky-v1,
  8 style selector-parse + 5 style selector-query + 11 style values-parse +
  9 style values-parse-ext + 11 style inline-parse + 3 style
  inline-parse-ext + 2 style clip-geometry-box refbox map exports (folded
  under `CAP_STYLE`, no new capability bit; M545 moved the
  `#[no_mangle]` test probe `air_style_clip_parse_box_kind` behind its own
  `clip-parse-box-probe` feature, so the probe is NOT compiled into the
  core), 28 render-plan (4 S2f + 3 S2i Stage B + 2 GEOM-1
  clip + 3 COMP-1 filter-matrix + 3 GEOM-2 bg-geometry + 3 COMP-1a
  filter-step-matrix + 3 COMP-1b bg-conic + 7 COMP-1d group-bounds), 6 SVG
  query and 3 font atlas-plan.
- Committed artifact: `dist-v5/audit_core.wasm` (+ deterministic Brotli twin
  `dist-v5/audit_core.wasm.br` and `dist-v5/wasm-core-pack.manifest.json`).
  The full v5 contract is ABI.md §13.

## File map

- `Cargo.toml`, `Cargo.lock` — isolated `[workspace]`, `cdylib` + `rlib`,
  path dependencies on the `audit-arena` leaf crate and the four v1 kernel
  crates (`audit-ust1` is linked transitively by `audit-layout-kernel` (M229
  UST1 side-table consumer), `audit-style-kernel`, `audit-render-plan-kernel`
  and `audit-anim-kernel` with `default-features = false`), `opt-level = "s"`, LTO,
  `codegen-units = 1`, `panic = "abort"`, `strip = true`. Feature `abi-v2`
  (default off) additionally enables `audit-layout-kernel/abi-v2`,
  `audit-render-plan-kernel/abi-v2`, `audit-hit-kernel/wasm-abi`,
  `audit-svg-kernel/wasm-abi`, `audit-svg-kernel/core-embed`,
  `audit-anim-kernel/wasm-abi` and (M307) `audit-anim-kernel/anim-v2`; the
  hit/svg/anim crates are linked with `default-features = false`. Feature
  `abi-v3` (default off, M251) implies `abi-v2` and additionally enables
  `audit-layout-kernel/abi-v3`, `audit-render-plan-kernel/abi-v3`,
  `audit-style-kernel/abi-v3` and `audit-style-kernel/content-info` (M289).
  Feature `abi-v4` (default off, M367) implies `abi-v3` and additionally
  enables `audit-render-plan-kernel/abi-v5` (which implies render abi-v4 ->
  abi-v3 -> abi-v2), aggregating the 13 S2e filters/groups exports and 5 S2d
  resources/image-item exports (render 73 / style 20 required / 193 functions
  / 196 exports / caps `0x7ffe`). Feature `abi-v5` (default off, M396; M439
  aggregates render `abi-v10`; M456 adds layout `sticky-v1` and style
  `selector-query`; M518 aggregates render `abi-v13` and style
  `values-parse` + `inline-parse`) implies `abi-v4` and additionally enables
  `audit-render-plan-kernel/abi-v13` (implies render abi-v12 -> abi-v11 ->
  abi-v10 -> abi-v9 -> abi-v8 -> abi-v7 -> abi-v6 -> abi-v5 -> abi-v4 ->
  abi-v3 -> abi-v2), `audit-layout-kernel/text-layout-v1` (implies layout
  abi-v2), `audit-layout-kernel/sticky-v1`,
  `audit-style-kernel/selector-parse`, `audit-style-kernel/selector-query`,
  `audit-style-kernel/values-parse`, `audit-style-kernel/values-parse-ext`,
  `audit-style-kernel/inline-parse`, `audit-style-kernel/inline-parse-ext`,
  `audit-style-kernel/clip-geometry-box` (M545 does not enable the
  style kernel's `clip-parse-box-probe` feature, so the test probe
  `air_style_clip_parse_box_kind` is not compiled into the core),
  `audit-svg-kernel/svg-query` and `audit-font-shaper/atlas-plan` (render 101 /
  layout 53 / style 69 / svg 15 / font 18 / 288 functions / 291 exports / caps
  `0x7ffffffe`).
- `src/lib.rs` — core ABI version/capability constants (v1 `1` / `0x7e` by
  default; v2 `2` / `0xffe` under feature `abi-v2`; v3 `3` / `0x1ffe` with
  `CAP_ARENA_HANDOFF 0x1000` under feature `abi-v3`; v4 `4` / `0x7ffe` with
  `CAP_RENDER_FILTERS_GROUPS 0x2000` and `CAP_RENDER_RESOURCES 0x4000` under
  feature `abi-v4`; v5 `5` / `0x7ffffffe` with `CAP_RENDER_S2F_CONTEXT 0x8000`,
  `CAP_RENDER_S2I_INSTANCE_RANGE 0x10000`, `CAP_RENDER_GEOM_CLIP 0x20000`,
  `CAP_LAYOUT_TEXT 0x40000`, `CAP_STYLE_SELECTOR_PARSE 0x80000`,
  `CAP_SVG_QUERY 0x100000`, `CAP_FONT_ATLAS_PLAN 0x200000`,
  `CAP_RENDER_FILTER_MATRIX 0x400000`, `CAP_RENDER_BG_GEOMETRY 0x800000`,
  `CAP_LAYOUT_STICKY_V1 0x1000000`, `CAP_STYLE_SELECTOR_QUERY 0x2000000`,
  `CAP_RENDER_FILTER_STEP_MATRIX 0x4000000`, `CAP_RENDER_BG_CONIC 0x8000000`,
  `CAP_RENDER_GROUP_BOUNDS 0x10000000`, `CAP_STYLE_VALUES_PARSE 0x20000000`
  and `CAP_STYLE_INLINE_PARSE 0x40000000` under feature `abi-v5`), the two
  `#[no_mangle] extern "C"` core exports, and `init_linked_namespaces`, which
  calls each namespace's init/force-link hook.
- `src/arena_handoff.rs` — feature `abi-v3` handoff registry namespace: the
  7 `air_arena_*` exports over the thread-local `audit_arena::handoff`
  registry (`handoff_abi_version`, `segment_count`, `segment_desc`,
  `segment_ptr`, `segment_validate`, `segment_release`, `segment_epoch`) and
  the export-name table `EXPORT_NAMES`.
- `src/layout.rs`, `src/style.rs`, `src/render_plan.rs`, `src/font.rs` —
  namespace modules re-exporting the linked kernel's `core_embed`, pinning
  the export-name lists (34 / 15 / 43 / 15 under v1; layout 40 and
  render-plan 52 under `abi-v2`; layout 44, style 20 and render-plan 55
  under `abi-v3`; render-plan 73 under `abi-v4`; layout 53, style 33,
  render-plan 88 and font 18 under `abi-v5`) and capability bits, and calling
  the kernel's `init` / `force_link`.
- `src/hit.rs`, `src/svg.rs`, `src/anim.rs` — feature `abi-v2` namespace
  modules for the 11 `air_hit_*`, 9 `air_svg_*` (15 under `abi-v5` with the
  6 `air_svg_query_*` exports) and 12 `air_anim_*` exports
  (re-export each kernel's `core_embed`, pin the export-name lists and
  capability bits `CAP_HIT_TEST` / `CAP_SVG` / `CAP_ANIM` (plus
  `CAP_SVG_QUERY` under `abi-v5`), and call `init`).
- `src/arena.rs` — glob re-export of the `audit-arena` leaf crate (M170):
  `CoreArena` shared linear-memory byte arena for the four fixed namespace
  slots (`FONT`/`STYLE`/`LAYOUT`/`RENDER`) plus the thread-local singleton
  staging API the kernels use: deterministic aligned slot layout, 64 MiB
  cap, `ensure`/`reserve`/`alloc` with bounds/alignment validation,
  relocation on growth, generation/epoch tracking and atomic frame
  staging/commit/rollback. Maximum guaranteed alignment is `SLOT_ALIGN`
  (64 B): `align > 64` is rejected fail-closed as `InvalidAlignment` by
  every alignment API and validator, because backing storage guarantees
  only 64-byte base alignment (the M104 SharedArena's 65536 cap is a
  different layer). The re-export adds no wasm exports (the 112-export
  contract is unchanged).
- `tests/arena.rs` — unit tests for deterministic slot layout, growth
  relocation and stale pointer/token rejection, multi-slot isolation,
  bounds/alignment validation, the 64 MiB cap, frame commit/rollback and
  generation/checkpoint handling.
- `tests/abi_contract.rs` — unit tests for core ABI version/capabilities,
  capability bits, export counts (109 unique names, prefixes), namespace
  linkage to the embedded `core_embed` tables, init/force-link idempotence,
  a linked-namespace ABI smoke, and `ABI.md` coverage; feature-gated
  (`#[cfg(all(feature = "abi-v2", not(feature = "abi-v3")))]`) v2
  live-linkage tests pin the 40 / 52 / 11 / 9 / 12 export tables,
  156-function union, `0xffe` capabilities and hit/svg/anim init + session
  lifecycles; feature-gated (`#[cfg(feature = "abi-v3")]`) v3 live-linkage
  tests pin the 44 / 20 / 55 / 7 export tables, 175-function union, `0x1ffe`
  capabilities and the live `air_arena_*` registry exports (including a
  `handoff::publish` round-trip); v4 and v5 live-linkage tests pin the 73 /
  101 render tables, the 53 / 69 / 15 / 18 v5 namespace tables, the 288-function
  union and the `0x7ffe` / `0x7ffffffe` capability masks.
- `scripts/build-wasm.mjs` — offline/locked wasm release build, dist install,
  verification, and optional two-build determinism check (`--abi 1|2|3|4|5`,
  `--out-dir`, `--verify-only`).
- `scripts/verify-wasm.mjs` — 0-import / exact-112-export (v1) or
  exact-159-export (v2) or v3 (base 175 exports / 172 functions, optional
  content-info trio all-or-nothing accepted -> 178 exports / 175 functions)
  or v4 (196 exports / 193 functions / `0x7ffe`) or v5 (291 exports / 288
  functions / `0x7ffffffe`)
  / ABI behavior verifier for
  `dist/audit_core.wasm`, `dist-v2/audit_core.wasm`,
  `dist-v3/audit_core.wasm`, `dist-v4/audit_core.wasm` or
  `dist-v5/audit_core.wasm`.
- `dist/audit_core.wasm` — committed linked v1 wasm artifact.
- `dist/audit_core.wasm.br` + `dist/wasm-core-pack.manifest.json` —
  committed deterministic Brotli twin of the v1 wasm and its core-pack
  manifest (schema `audit-wasm-core-pack/1`; M173, refreshed by M179,
  refreshed by M195, refreshed by M227, refreshed by M224, refreshed by
  M234, refreshed by M239, refreshed by M244, refreshed by M251, refreshed
  by M257, refreshed by M261, refreshed by M267, refreshed by M295, see
  Provenance).
- `dist-v2/audit_core.wasm` + `dist-v2/audit_core.wasm.br` +
  `dist-v2/wasm-core-pack.manifest.json` — committed deterministic core ABI
  v2 artifact (M211, refreshed by M227, refreshed by M224, refreshed by M234,
  refreshed by M239, refreshed by M244, refreshed by M251, refreshed by
  M257, refreshed by M261, refreshed by M267, refreshed by M295, refreshed
  by M307, refreshed by M331, refreshed by M374, refreshed by M382; 159 exports / ABI 2 / `0xffe`)
  and its Brotli twin and manifest.
- `dist-v3/audit_core.wasm` + `dist-v3/audit_core.wasm.br` +
  `dist-v3/wasm-core-pack.manifest.json` — committed deterministic core ABI
  v3 artifact (M251, refreshed by M257, refreshed by M261, refreshed by
  M267, refreshed by M289, refreshed by M295, refreshed by M307, refreshed
  by M331, refreshed by M374, refreshed by M382; 178 exports
  / 175 functions / ABI 3 / `0x1ffe`, base 175 / 172 surface still accepted)
  and its Brotli twin and manifest.
- `dist-v4/audit_core.wasm` + `dist-v4/audit_core.wasm.br` +
  `dist-v4/wasm-core-pack.manifest.json` — committed deterministic core ABI
  v4 artifact (M367, refreshed by M374, refreshed by M382; 196 exports / 193 functions / render 73 / style 20
  required / ABI 4 / `0x7ffe`) and its Brotli twin and manifest.
- `dist-v5/audit_core.wasm` + `dist-v5/audit_core.wasm.br` +
  `dist-v5/wasm-core-pack.manifest.json` — committed deterministic core ABI
  v5 artifact (M396, refreshed by M439, M456, M518, M531 and M545; 291 exports / 288
  functions / render 101 / layout 53 / style 69 / svg 15 / font 18 / ABI 5 /
  `0x7ffffffe`) and its Brotli twin and manifest.

## Build and test

```bash
cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-core/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-core/Cargo.toml
cargo test --offline --locked --features abi-v4 --manifest-path crates/audit-core/Cargo.toml
cargo test --offline --locked --features abi-v5 --manifest-path crates/audit-core/Cargo.toml
node crates/audit-core/scripts/build-wasm.mjs
node crates/audit-core/scripts/build-wasm.mjs --deterministic
node crates/audit-core/scripts/verify-wasm.mjs crates/audit-core/dist/audit_core.wasm
node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs --abi 2 crates/audit-core/dist-v2/audit_core.wasm
node crates/audit-core/scripts/build-wasm.mjs --abi 3 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs --abi 3 crates/audit-core/dist-v3/audit_core.wasm
node crates/audit-core/scripts/build-wasm.mjs --abi 4 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs --abi 4 crates/audit-core/dist-v4/audit_core.wasm
node crates/audit-core/scripts/build-wasm.mjs --abi 5 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs --abi 5 crates/audit-core/dist-v5/audit_core.wasm
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --br-auto --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --br-required --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist-v2/audit_core.wasm --abi 2 --br-required --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist-v3/audit_core.wasm --abi 3 --br-required --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist-v4/audit_core.wasm --abi 4 --br-required --probe-abi
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist/audit_core.wasm --out crates/audit-core/dist
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v2/audit_core.wasm --out crates/audit-core/dist-v2
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v3/audit_core.wasm --out crates/audit-core/dist-v3
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v4/audit_core.wasm --out crates/audit-core/dist-v4
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v5/audit_core.wasm --out crates/audit-core/dist-v5
```

`build-wasm.mjs` builds with
`cargo build --release --offline --locked --target wasm32-unknown-unknown`,
copies `audit_core.wasm` to `dist/` (or `dist-v2/` with `--abi 2`,
`dist-v3/` with `--abi 3`, `dist-v4/` with `--abi 4`, `dist-v5/` with
`--abi 5`, appending `--features abi-v2` / `--features abi-v3` /
`--features abi-v4` / `--features abi-v5`), and
verifies the artifact for the selected ABI profile.
`--deterministic` performs two fresh-target-directory rebuilds and requires
byte-identical output; `--verify-only` checks the committed artifact without
building.

## Provenance

- `dist/audit_core.wasm` (M295 rebuild): 1760881 B, sha256
  `82c23aceefa63877f19ab55e6b5261a67466921867f755e12c628632a4c376fc`,
  0 imports, 1 memory, 112 exports (`memory`, `__data_end`, `__heap_base` +
  109 function exports), `air_core_abi_version` (-> 1),
  `air_core_capabilities` (-> 0x7e). Rebuilt deterministically by M295
  (two fresh-target offline `--locked` builds byte-identical) together with
  `dist-v2` and `dist-v3` from the current merged kernels (M271 layout
  kernel text gaps: soft-hyphen line-end, text-align justify, ellipsis
  provider-glyph contract; M272 style kernel facade gap closure +
  fail-closed gridStyle alignment; M268 render-plan S2c text decorations,
  selection highlights, ellipsis contract and text-gradient fill; M295 also
  added the `contract.rs` path include to `audit-anim-kernel` for the M272
  `values.rs` `crate::contract::*` lookups and rebuilt its standalone dist;
  the render-plan surface stays 43 `air_render_*` under v1, 52 under v2 and
  55 under v3 — exports 112 / imports 0 / capabilities 0x7e are unchanged;
  previous M267 build: 1730941 B, sha256
  `9206717df4954e85e699e628ff76ceb2cf7c2c81cb1a963e8f39adb6de964d67`).
  The previous M267 rebuild was against the merged kernels (M262 render-plan
  S2a: mirror reattach contract, halo semantics and feature-gated
  `cfg(abi-v2)` clip-shape attachment to pseudo / text / descendant items
  via `WalkCtx.inherited_clip_shape`;
  previous M261 build:
  1730856 B, sha256
  `519d0740db0b91c26c6ffaf2597ce0c5c140bf340e19d19700493fc1be9c67ba`).
  The previous M261 rebuild (two fresh-target offline `--locked` builds
  byte-identical) was against the merged kernels (M258 render-plan
  pseudo-element slice: node kind 2 `::before`/`::after`, item words 68/69,
  role 8, feature codes 25..28; previous M257 build: 1722438 B, sha256
  `133a66379f4927860c01dff23a5a84c20b31a6cb435b2af0751d73de16a82238`).
  The previous M257 rebuild (two fresh-target offline `--locked` builds
  byte-identical) was against the merged kernels (M252 style content/counter
  resolution and always-on `content` / `counter-reset` / `counter-set` /
  `counter-increment` validation; the default-off `content-info` feature
  adds 3 content-info exports (`air_style_content_count`,
  `air_style_content_len`, `air_style_content_ptr`); v1/v2 do not enable it
  so the style
  surface stays 15 `air_style_*` under v1/v2, while the `abi-v3` profile
  enables it since M289 (20 `air_style_*` under v3); previous M251 build:
  1712640 B, sha256
  `3ce31d8cfcb29f638815b1262e280901fb1efb84e8ef45189a186359799ea74f`).
  The M251 rebuild (two fresh-target offline `--locked` builds
  byte-identical) was against the merged kernels (M241 arena
  `publish_batch`, M242/M247 layout abi-v3, M243 render abi-v3, M245 style
  abi-v3, M248 style AST1 media/state context; exports 112 / imports 0 /
  capabilities 0x7e unchanged; previous M244 build: 1707811 B, sha256
  `a75d7d164dbb392e7322199283f515a79270f7d0b715c6bf45f8720cab8bc46f`).
  The previous M244 rebuild (two fresh-target offline `--locked` builds
  byte-identical) was against the
  merged kernels (M236 `audit-style-kernel` gridTracks emission + env()
  safe-area support, standalone dist 674783 B sha256
  `3e7a69e13b07dd4a8e346c2e25d90458b58723e54d1459020debf335cb8fc2ec`;
  M229 layout kernel UST1 side-table consumer, M224 `audit-ust1` gridTracks
  renumber, M231 render-plan abi-v2 filters / backdrop / text-shadow, M213
  font-shaper arena zero-copy input — the v1 profile links the feature-off
  43-export render-plan surface). Exports 112 / imports 0 / capabilities
  0x7e are unchanged: the style namespace still exposes its 15
  `air_style_*` functions, layout 34, render-plan 43, font 15 (core 2).
  M244 also repaired the base tree's `audit-anim-kernel` source build
  (M236 moved grid shorthand expansion out of `values.rs` into `grid.rs`,
  but the anim crate's `#[path]` include had no `grid` module; M244 adds
  the matching `grid.rs` include and rebuilds its dist deterministically
  to 468851 B, sha256
  `214b1e0eab2d90e1e4071ca7d9cbd0f03768fc5d2f32d46b4d595a967b4713d6`),
  so both core profiles could link. Previous M239 build: 1655589 B /
  `580754ae50852bc9f305f93571f994ec2081c12c95dc62f6db978db54e7d3715`;
  previous M234 build: 1596009 B /
  `3b1b445d2ba8dfae75f90a23e19f4c54eb02e57c52202f12fe1ebfb2a5405e7e`;
  previous M224 build: 1591946 B /
  `9a72c3e4bd5e2bec363e1031e1c0154f6cb04da5061390a004497bbeb6428d66`;
  previous M227 build: 1592061 B /
  `a72a401e2aba483d53f5e1eb87051141e5b9a780bf6ba12f07e01f52347c70e0`.
  The M239 rebuild carried the M229 layout kernel UST1 side-table consumer
  (previously rejected with status 36 by the embedded pre-M229 kernel;
  `test/air-kernel-core/layout-ust1-core-consumer.test.mjs` pins UST1
  acceptance + AIRS parity through both committed cores) and added the
  `audit-ust1` edge to `audit-layout-kernel` in `Cargo.lock`.
  The M224 rebuild carried the renumbered `audit-ust1` gridTracks mask and
  the merged kernels (M209 layout zero-copy inputs, M210 render-plan abi-v2,
  M212 style zero-copy input, M214 svg adapter, M230 arena handoff
  registry); exports 112 / imports 0 / capabilities 0x7e are unchanged.
  The M227 rebuild carried M209 `audit-layout-kernel` zero-copy
  arena-borrowed layout inputs and M210 `audit-render-plan-kernel` abi-v2
  shadows / backgroundLayers expansion (previous M195 build: 1585210 B /
  `4a937cbcddf02979a08ec1fcbd49369826b4461d765a7c9da5145448a94bc7a7`).
  The M195
  rebuild followed the merged base carrying M180 `audit-font-shaper`
  Font-slot arena input staging (192752 B standalone, sha256
  `69bf392e8e1dde3a933fab2eac68938f1039e29f2a4777e73fc4fd46f7785cc6`) and
  M182 `audit-style-kernel` non-canonical UST1 v1 side-table payload with
  the `audit-ust1` feature gate (`default-features = false`, so the core
  keeps 0 `ust1_*` exports; 615803 B standalone, sha256
  `bcdc24bacbdecda756e1a162d76074116522672a15ac9ebed69ef8d28a90fd6e`);
  those changed kernel rlibs after the previous M179 build at 1523719 B /
  `c326576b5fbdb1515fc6cd2c2810edc0246aae941b6876d20d72934b6fc2c843`
  (which itself followed the M173 build at 1516513 B /
  `c977ebad77d6d2db39ef3c4ecac667748f349d1744474b08b735951570dfccf0`).
  `createStyleKernelBridge` resolves the live UST1 v1 payload through the
  unified core (`test/air-kernel-core/style-unified-core-sst1.test.mjs`).
- `dist/audit_core.wasm.br` (M173, refreshed by M179, refreshed by M195,
  refreshed by M227, refreshed by M224, refreshed by M234, refreshed by M239,
  refreshed by M244, refreshed by M251, refreshed by M257, refreshed by M261,
  refreshed by M267, refreshed by M295):
  deterministic Brotli twin of the committed `dist/audit_core.wasm`,
  produced by `tools/wasm-pack/pack-wasm-br.mjs --core` (schema
  `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic):
  478937 B, sha256
  `90effde6f71741fdad5f20c89433e71c3964866c1cc19acd322a988f0f468b8f`,
  ratio 0.272 vs the 1760881 B raw wasm (previous M267 twin: 469102 B /
  `61d3a09b81f8785c876f6cf8fab4aa4ed6d83798b0017a8b45236bef0c4a0eb8`;
  previous M261 twin: 469817 B /
  `b4d399540e4ced01b7d2a842ca85da2a0348108570d4bd0e8583f0399c388db2`;
  previous M257 twin: 466548 B /
  `28870d22d30b26837c52d7d52bbdd979364e669a64df0f8032fd9ea77538b0c0`;
  previous M251 twin: 464285 B /
  `db4c3a50d151d301b5b09f45fe99133d2bb2dc08ca505c31bcb7a1c7867d8bfa`;
  previous M244 twin: 462449 B /
  `36c3c4bb9170572dabd262a9019509a13352df02368aa03850a0b543bdf2a423`;
  previous M239 twin: 449732 B /
  `32deb9e8a402a9b26009e3afc7bc51dd39d88ad0afc1371150a3e849e9d5a67d`;
  previous M234 twin: 436546 B /
  `8c45dc8111bd6a7499428c0808a131a24aab4220e18349eaffcc40d74239982b`;
  previous M224 twin: 434695 B /
  `bdb9a1411562d80f5e438f5640dbc663028f92adceee96738fca7db9b73d1356`);
  decompresses byte-identically
  to `dist/audit_core.wasm`. The twin and its deterministic manifest
  `dist/wasm-core-pack.manifest.json` are committed together with the
  wasm. `test/air-core-gate/core-dist-pin.test.mjs` pins the twin
  present + round-trip in both `auto` and `required` gate modes and
  re-validates the manifest via `validateCoreManifest`.
- `dist-v2/audit_core.wasm` (M211, refreshed by M227, refreshed by M224,
  refreshed by M234, refreshed by M239, refreshed by M244, refreshed by M251,
  refreshed by M257, refreshed by M261, refreshed by M267, refreshed by
  M295, refreshed by M307, refreshed by M331, refreshed by M374, refreshed
  by M382):
  2357956 B, sha256
  `c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`,
  0 imports, 1 memory, 159 exports (`memory`, `__data_end`, `__heap_base` +
  156 function exports), `air_core_abi_version` (-> 2),
  `air_core_capabilities` (-> 0xffe). Rebuilt deterministically by M382 via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`)
  together with `dist-v3`/`dist-v4` from the current merged kernels (M378
  render-plan S2f conic/repeating/unit-context slice with render abi-v6
  default-off in the core, dist 165900 B / sha256 `f3288340…`; style kernel
  unchanged since M369; style still 15 `air_style_*` under v2; the M307
  `audit-anim-kernel/anim-v2` extension flags stay linked; export surface
  unchanged: 159 / 156 / ABI 2 / 0xffe; the v1 `dist/` artifact is
  unchanged). Previous M374 build: 2358013 B, sha256
  `36d13b60350ad9bb538a64a0d7b2ea098148c007c5caf1cc325c7c0324a5e296`,
  rebuilt deterministically together with `dist-v3`/`dist-v4` against the
  merged M346 render-plan KG-vis visibility slice + M369 style kernel.
  Previous M331 build:
  2352248 B, sha256
  `d709ac6909c6aa804fea63f70449b09fd5b08792f9752835b5d46c13ef6ff54a`,
  rebuilt deterministically together with `dist-v3` against the merged M309
  style kernel. Previous M307 build:
  2349007 B, sha256
  `7853331eb99bbc17695595654c2ce5aa40bf5a381c64f196cc3572fd82063b4c`
  (rebuilt deterministically via `build-wasm.mjs --abi 2 --deterministic`,
  both builds sha256
  `7853331eb99bbc17695595654c2ce5aa40bf5a381c64f196cc3572fd82063b4c`, after
  enabling `audit-anim-kernel/anim-v2` in the core `abi-v2` feature: the
  linked `air_anim_sample` accepts flag bit2 `ANC1` context and bit3 `ANM1`
  metadata). Previous M295 build: 2338256 B, sha256
  `51b91d5172ae213d2148aa63eb1d52d0da9a63ad5e6ebf307fba907f2ac0510d`
  (rebuilt deterministically via `build-wasm.mjs --abi 2 --deterministic`,
  both builds sha256
  `51b91d5172ae213d2148aa63eb1d52d0da9a63ad5e6ebf307fba907f2ac0510d`,
  together with `dist`/`dist-v3` from the merged kernels: M271
  layout text gaps, M272 style facade gap closure + fail-closed gridStyle
  alignment, M268 render-plan S2c text decorations/selection/ellipsis/
  text-gradient; render-plan stays 52 `air_render_*` functions). The
  previous M267 rebuild was via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `f27cdc9ad9d0c3b07fe2a19fcf2b2ac247c1d209ba9f18155be610ad2dc85c94`)
  together with `dist`/`dist-v3` from the current merged kernels (M262
  render-plan S2a mirror/halo/clip-shape attachment; render-plan stays 52
  `air_render_*` functions; export surface unchanged: 159 / 156 / ABI 2 /
  0xffe). The
  previous M261 rebuild was via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `514cd0cc4baa47a07a8ecd97e43c3a93565832dc74c8d5b7037045bc23ded6dc`)
  together with `dist`/`dist-v3` from the merged kernels (M258 render-plan
  pseudo-element slice; `content-info` default off, style still 15
  `air_style_*`; export surface unchanged). The
  previous M257 rebuild was via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `9ca21802e70e79a4ba219bf11401fd11b050dfb3639775c2882b89af031e4e85`)
  together with `dist`/`dist-v3` from the merged kernels (M252 style
  content/counters; `content-info` default off, style still 15 `air_style_*`
  functions; export surface unchanged). The
  previous M251 rebuild was via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `3ef816c909366bc73fad93c5ae70965af37aa83518fd33ca0a684c72f1bb6fda`, 2283360 B)
  together with `dist`/`dist-v3` from the current merged kernels
  (M241/M242/M243/M245/M247/M248; export surface unchanged). The previous
  M244 rebuild was via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `1ad647b431f93dadf61cd3eea990d0cafa0b9679eb33dabe92982a4f3afe0efc`, 2278696 B)
  against M236 style (gridTracks + env() safe-area, 15 `air_style_*`) /
  M229 layout (UST1 side-table consumer, 40 functions) / M224 ust1 / M231
  render-plan (52 functions) / M213 font kernels — export surface unchanged
  (style still 15, layout 40, render-plan 52, functions 156, exports 159 as
  in M239); previous M239 build: 2197205 B /
  `2f8df939a339254f5fb309ff4253beab4ee750ad3246d18d0644b9160824fe20`;
  previous M234 build: 2177994 B /
  `874e370c2d87a3fccccc54b50ff6b6eb801252345355474e87db3df318b9eb3c`;
  previous M224 build: 2157087 B /
  `a11b901e24495affbdab75e2a1acb47a4f32885bd80265cfa2ade51882fccb78`;
  previous M227 build: 2157453 B /
  `71d65b2a9555fec0507220aa78b65cf038c3afce47a03f41bbb27b94f071bed3`;
  M211 build: 2147427 B /
  `6d25d0783375996d75f2a5ccbcd4a56a8791fb3b4e0ad4e791cc1c92195953fc`),
  using the `abi-v2` Cargo feature linking `audit-layout-kernel/abi-v2` (+6
  exports), `audit-render-plan-kernel/abi-v2` (+9 exports: 7 Phase 4 +
  the 2 M231 text-shadow output exports), `audit-hit-kernel` (11
  `air_hit_*`), `audit-svg-kernel` (9 `air_svg_*`)
  and `audit-anim-kernel` (12 `air_anim_*`). Both profiles were rebuilt
  together by M227, M224, M234, M239, M244, M251, M257 and M261; the `abi-v2` feature stays
  default off, so the default build keeps 112 exports / ABI 1 / `0x7e` and
  the v2 build keeps 159 exports / ABI 2 / `0xffe`.
  `test/air-core-gate/core-v2-dist-pin.test.mjs` and
  `test/air-kernel-core/core-abi-v2-artifact.test.mjs` pin the v2 artifact,
  twin/manifest, CLI gates, live loader/bootstrap profiles and v1
  export-surface separation.
- `dist-v2/audit_core.wasm.br` (M211, refreshed by M227, refreshed by
  M224, refreshed by M234, refreshed by M239, refreshed by M244,
  refreshed by M251, refreshed by M257, refreshed by M261, refreshed by
  M267, refreshed by M295, refreshed by M307, refreshed by M331, refreshed
  by M374, refreshed by M382):
  deterministic Brotli twin of the
  committed `dist-v2/audit_core.wasm`, produced by
  `tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v2/audit_core.wasm --out crates/audit-core/dist-v2`
  (schema `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic):
  594810 B, sha256
  `9a92615ee0febcacd9338386e159dce702cae00de974904fca9265695a0fbd3a`,
  ratio 0.2523 vs the 2357956 B raw wasm (previous M374 twin: 595823 B /
  `804da86b14f41efd70ad67f28a929e4ea4156a46ac23a27672be2edcae241523`;
  previous M331 twin: 592735 B /
  `8f951ff263ad9218b545187733df259c1f24138b063e93b969376af579ad410b`;
  previous M307 twin: 592104 B /
  `949a4c70e6dbbdefdc04dd21d5f30daf9b6d7b33260c2bc2349c31faf667418f`;
  previous M295 twin: 589053 B /
  `0c187dd8eac9779bd1a02e8917b83a0a96d37d5dd60f03e764151e502db106e2`;
  previous M267 twin: 580357 B /
  `e939188a561a4e19f2e18655c27e065dd131581276058932775886d56534690f`;
  previous M261 twin: 578022 B /
  `1d16dd7da76370c67fd39b249e204011f04bd3ac5f31ca533dc378e8a45837e2`;
  previous M257 twin: 575349 B /
  `df3fb8fcddff7ddc3bba8818a80320c55650d962af5e80d64013e30bf64e7e5b`;
  previous M251 twin: 572942 B /
  `b39208a3eeadbb2248b2685586db17d6a4c4c4595e9e013b15b34680aa623bdf`;
  previous M244 twin: 573037 B /
  `10e6a6895a301d021cd1bfd9e9e54adcc71ef9e793d2ecaca3418f202c79eace`;
  previous M239 twin: 558910 B /
  `3ade25dd81cf7f4610e9deb4a9752bfc810af0c5035be776c46e267c6e6ab11b`;
  previous M234 twin: 553761 B /
  `2a9759808cf5144560c81c75c091e8ab008d01de9cde7beb744c984f7a8610c5`;
  previous M224 twin: 548527 B /
  `02fdcc86933ad68c0e6d7f246e73098eb93fa043672dd9f5d7fc0bfbace2afe1`);
  decompresses byte-identically to
  `dist-v2/audit_core.wasm`; manifest
  `dist-v2/wasm-core-pack.manifest.json` committed alongside.
- Size/sha256 are provenance only (no asserted size budget).
- Byte-identical rebuild holds for two fresh `CARGO_TARGET_DIR` offline
  `--locked` builds of the same source path; cross-path builds embed source
  paths and are not byte-pinned (M1406 note in
  `.github/workflows/pr-gate.yml`), so cross-path verification checks exports
  and ABI behavior. The same applies to the `.wasm.br` twin: identical
  input bytes + fixed brotli parameters reproduce it byte-for-byte.
- `dist-v3/audit_core.wasm` (M251, refreshed by M257, refreshed by M261, refreshed by M267, refreshed by M289, refreshed by M295, refreshed by M307, refreshed by M331, refreshed by M374, refreshed by M382): **2403805 B**, sha256
  `02d1b9f1661965dd65f2f15b08c852a2d86f0c6bc54c29ae4cc29e11a8f3ec1d`, 0 imports, 1 memory, 178 exports (`memory`, `__data_end`,
  `__heap_base` + 175 function exports), `air_core_abi_version` (-> 3),
  `air_core_capabilities` (-> 0x1ffe). Rebuilt deterministically by M382 via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 3 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `02d1b9f1661965dd65f2f15b08c852a2d86f0c6bc54c29ae4cc29e11a8f3ec1d`)
  together with `dist-v2`/`dist-v4` from the current merged kernels (M378
  render-plan S2f conic/repeating/unit-context slice with render abi-v6
  default-off in the core, dist 165900 B / sha256 `f3288340…`; style kernel
  unchanged since M369; the M307 `audit-anim-kernel/anim-v2` flag extension
  stays linked; style 20 / render 55 / anim 12 surfaces unchanged; 178
  exports = 175 functions + 3 linker exports). Previous M374 build: 2403862 B, sha256
  `fbd4e19999d7608ed74838860469fbc658d367255d24ee015588fa5f607b7586`,
  rebuilt deterministically together with `dist-v2`/`dist-v4` against the
  merged M346 render-plan KG-vis visibility slice + M369 style kernel.
  Previous M331 build: 2397872 B, sha256
  `de5f9f045fca43f1e07c382cf7e581bd2919061893d551010536a0b54fe1d939`,
  rebuilt deterministically together with `dist-v2` against the merged M309
  style kernel. Previous M307 build: 2394631 B, sha256
  `2f1f3c8a41f81d2b9b00836ef5f12b589d404739bc524f92dc6439a4e7652e13`
  (rebuilt deterministically via `build-wasm.mjs --abi 3 --deterministic`,
  both builds sha256
  `2f1f3c8a41f81d2b9b00836ef5f12b589d404739bc524f92dc6439a4e7652e13`, after
  enabling `audit-anim-kernel/anim-v2` in `abi-v2`, inherited by `abi-v3`).
  Previous M295 build: 2383881 B, sha256
  `54f6bb56f400b9f7fd719a277db02bdb28405486753887cf4bd9e2098c28d474`
  (rebuilt deterministically via `build-wasm.mjs --abi 3 --deterministic`,
  both builds sha256
  `54f6bb56f400b9f7fd719a277db02bdb28405486753887cf4bd9e2098c28d474`,
  together with `dist`/`dist-v2` from the merged kernels: M271
  layout text gaps, M272 style facade gap closure + fail-closed gridStyle
  alignment, M268 render-plan S2c text decorations/selection/ellipsis/
  text-gradient; M295 also added the `contract.rs` path include to
  `audit-anim-kernel`; `audit-style-kernel/content-info` enabled in `abi-v3`:
  style 20 `air_style_*` functions incl. the 3 optional content-info exports;
  render-plan stays 55 `air_render_*` functions under `abi-v3`; the base 172
  functions / 175 exports surface remains valid in the strict gates). The
  previous M289 rebuild was via `build-wasm.mjs --abi 3
  --deterministic` from the merged kernels (M289 enables
  `audit-style-kernel/content-info` inside `abi-v3`; previous M267 build:
  2326951 B,
  sha256 `08e479625079879b3a1414debc7ed0f6fccea2fc8e9e543b7992b7ad7a8bddc4`).
  The previous M267 rebuild was via `build-wasm.mjs --abi 3
  --deterministic` from the merged kernels (M262 render-plan S2a;
  render-plan stays 55 `air_render_*` functions under `abi-v3`; 175 exports /
  172 functions / ABI 3 / 0x1ffe unchanged; `content-info` not enabled).
  The previous M261 rebuild was via `build-wasm.mjs --abi 3
  --deterministic` from the merged kernels (M258 render-plan pseudo-element
  slice; `content-info` default off, style still 17 `air_style_*`
  functions).
  The M251 build used the
  `abi-v3` Cargo feature linking the 7 `air_arena_*` handoff registry
  exports plus the layout (44) / style (17) / render-plan (55) handoff
  segment exports on top of the 156-function v2 surface (172 functions total,
  capabilities `0x1ffe`).
- `dist-v3/audit_core.wasm.br` (M251, refreshed by M257, refreshed by M261, refreshed by M267, refreshed by M289, refreshed by M295, refreshed by M307, refreshed by M331, refreshed by M374, refreshed by M382): **605172 B**, sha256
  `6e62717c34b038901c14d3da51b9ed4134904e60f9ecdc951913eb19b52decff`, deterministic Brotli twin of the committed
  `dist-v3/audit_core.wasm` (schema `audit-wasm-core-pack/1`, brotli quality
  11 / lgwin 22 / generic; ratio 0.2518 vs the 2403805 B raw wasm; previous
  M374 twin: 606296 B /
  `92e480c4d3bbb5644b6ac1db6761d482480e9c98e544df8e24b15e672aa59766`;
  previous M331 twin: 603194 B /
  `4f8af4b363a2b9c74b459343ace84cba387fe2c2ea24b90abb9e7c828fa00523`;
  previous M307 twin: 602815 B /
  `182b031d90dc18bf02e82afbb56d8721b01e4105e5dca9af7a25da7c62b83862`;
  previous M295 twin: 599633 B /
  `64765230aca5fdf68d87264ffb14755203b0b84718fee4a0871801b80a661fa5`;
  previous M289 twin: 589652 B /
  `5a99cf828723844b4f9e48534b4ca0a8a643d65cbe350821cb606b7f1dd8a97c`;
  previous M267 twin: 586232 B /
  `17eb4d0f4af15e6857e474c2c61145f9068ddcc2374651075de56a944d236bce`;
  previous M261 twin: 584113 B /
  `c9ff5713735bb2363fab072374c4d8eb4c7d1ca77cc2992dcb25d8d0ce613495`;
  previous M257 twin: 581686 B /
  `0e6578f9597e4cfa5786ad669c2dd3e9105eac3eb2c001779859e3bb0ea5062a`;
  previous M251 twin: 578777 B / `76baa2a3ca65b5978407ae8b73b2db0fd7086054f4d09f410e4450ac37e60c9d`),
  manifest `dist-v3/wasm-core-pack.manifest.json` committed alongside.
- `dist-v4/audit_core.wasm` (M367, refreshed by M374, refreshed by M382): **2438594 B**, sha256
  `a56aab428fdff99a46fd34f33acdfe540d54b99d50d1a060dbfdc57026434242`, 0
  imports, 1 memory, 196 exports (`memory`, `__data_end`, `__heap_base` +
  193 function exports), `air_core_abi_version` (-> 4),
  `air_core_capabilities` (-> 0x7ffe). Rebuilt deterministically by M382 via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 4 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `a56aab428fdff99a46fd34f33acdfe540d54b99d50d1a060dbfdc57026434242`)
  against the current merged kernels (M378 render-plan S2f
  conic/repeating/unit-context slice with render abi-v6 default-off in the
  core, dist 165900 B / sha256 `f3288340…`; style kernel unchanged since
  M369; render 73 = 55 v3 + 13 S2e + 5 S2d; style 20 with the 3 content-info
  exports required; layout 44; arena 7; hit 11; svg 9; anim 12; font 15;
  previous M374 build: 2438651 B, sha256
  `889a2e8df0b31df1f5be702058a0de8a0cf72ffbca68a55ca2258ac602d60e4d`,
  rebuilt against the merged M346 render-plan KG-vis visibility slice + M369
  style kernel; previous M367 build: 2433006 B, sha256
  `862eb0e4628ef5640c84f192cfc9c5c793cca8788fd83a4f66ec62aebd0f5d67`).
  The committed v1 (`dist/`) artifact is unchanged by M367, M374 and M382;
  the v2 (`dist-v2/`) and v3 (`dist-v3/`) artifacts were rebuilt by M382.
- `dist-v4/audit_core.wasm.br` (M367, refreshed by M374, refreshed by M382): **613023 B**, sha256
  `5aa1651539432958b3dc104990a2449e955e2dd5b04ce3337cc40974ad5299bd`,
  deterministic Brotli twin of the committed `dist-v4/audit_core.wasm`
  (schema `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic;
  ratio 0.2514 vs the 2438594 B raw wasm; previous M374 twin: 614297 B /
  `9eed77e21681974545d208b6f9f81f474e47e4249389e3bd3de4f8096a041709`;
  previous M367 twin: 611149 B /
  `e76bc8d4a22b77b14d17a10beff418b770d52f99f4e31af70dedfaa78155d4b2`), manifest
  `dist-v4/wasm-core-pack.manifest.json` committed alongside.
  `test/air-core-gate/core-v4-dist-pin.test.mjs` pins presence, round-trip in
  `auto` and `required` modes, the manifest, the live ABI probe and the CLI
  gates.
- `dist-v5/audit_core.wasm` (M396, refreshed by M439 to aggregate render
  `abi-v10`, refreshed by M456 to add layout `sticky-v1` and style
  `selector-query`, refreshed by M518 to aggregate render `abi-v13` and style
  `values-parse` + `inline-parse`, refreshed by M531 to link style
  `clip-geometry-box`, refreshed by M545 to link style `values-parse-ext` +
  `inline-parse-ext` and drop the `clip-parse-box-probe` test probe):
  **2810471 B**, sha256
  `f584076556eccbb12d5498cf69c4c8cb9d43c207049c0219374ecadb1cc01c4b`, 0
  imports, 1 memory, 291 exports (`memory`, `__data_end`, `__heap_base` +
  288 function exports), `air_core_abi_version` (-> 5),
  `air_core_capabilities` (-> 0x7ffffffe). Rebuilt deterministically by M545
  via `node crates/audit-core/scripts/build-wasm.mjs --abi 5 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `f584076556eccbb12d5498cf69c4c8cb9d43c207049c0219374ecadb1cc01c4b`)
  against the current merged kernels (render 101 = 55 v3 + 13 S2e + 5 S2d +
  4 S2f + 3 S2i Stage B + 2 GEOM-1 clip + 3 COMP-1 filter-matrix + 3 GEOM-2
  bg-geometry + 3 COMP-1a filter-step-matrix + 3 COMP-1b bg-conic + 7 COMP-1d
  group-bounds; layout 53 = 44 v3 + 5 text-layout + 4 sticky-v1; style 69 =
  20 + 8 selector-parse + 5 selector-query + 11 values-parse + 9
  values-parse-ext + 11 inline-parse + 3 inline-parse-ext + 2 clip-geometry-box
  refbox map; svg 15 = 9 + 6 query; font 18 = 15 + 3 atlas-plan; arena 7;
  hit 11; anim 12; core 2). The committed v1 (`dist/`), v2 (`dist-v2/`),
  v3 (`dist-v3/`) and v4 (`dist-v4/`) artifacts are unchanged by M396, M439,
  M456, M518, M531 and M545. Previous M531 build: 2786132 B, sha256
  `308e784959ca01bb45d58f8b67b28697776bfe69755bd6e8245b0c0659fa5bba`
  (previous M456 build: 2654928 B, sha256
  `30d1d84ad98c21a143e816b46eb2ebe225a72afe191ce5ce6d2fb177ef743ef7`;
  previous M439 build: 2610600 B, sha256
  `1bcdceb8edc7b205c578dac404949327feac99437b8d117f5d2ccf3f1e445581`;
  M396/M435 build 2597230 B / `19093ce6e69fc20adb23562949e674d71735141d56a2507a51aaf5869c30bf14`).
- `dist-v5/audit_core.wasm.br` (M396, refreshed by M439, M456, M518, M531 and
  M545):
  **705098 B**, sha256
  `89e4c75be1a6b63851b8e4e2a98dabeaa554f4996194888d21f16c3b3c741fcf`,
  deterministic Brotli twin of the committed `dist-v5/audit_core.wasm`
  (schema `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic;
  ratio 0.2509 vs the 2810471 B raw wasm), manifest
  `dist-v5/wasm-core-pack.manifest.json` committed alongside.
- M382 rebuilt `dist-v2/audit_core.wasm` + twin (2357956 B / sha256
  `c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`; twin
  594810 B / `9a92615ee0febcacd9338386e159dce702cae00de974904fca9265695a0fbd3a`),
  `dist-v3/audit_core.wasm` + twin (2403805 B / sha256
  `02d1b9f1661965dd65f2f15b08c852a2d86f0c6bc54c29ae4cc29e11a8f3ec1d`; twin
  605172 B / `6e62717c34b038901c14d3da51b9ed4134904e60f9ecdc951913eb19b52decff`)
  and `dist-v4/audit_core.wasm` + twin (2438594 B / sha256
  `a56aab428fdff99a46fd34f33acdfe540d54b99d50d1a060dbfdc57026434242`; twin
  613023 B / `5aa1651539432958b3dc104990a2449e955e2dd5b04ce3337cc40974ad5299bd`)
  deterministically from the same source tree (two fresh-target offline
  `--locked` builds byte-identical per profile) against the merged M378
  render-plan S2f conic/repeating/unit-context slice (render abi-v6
  default-off in the core, render dist 165900 B / sha256 `f3288340…`) and
  the style kernel unchanged since M369. Export surfaces stay 159 = 156
  functions / ABI 2 / `0xffe` (v2), 178 = 175 functions / ABI 3 / `0x1ffe`
  (v3) and 196 = 193 functions / ABI 4 / `0x7ffe` (v4); the M307 anim-v2
  flag extension stays linked; the v1 `dist/audit_core.wasm` + twin
  (1760881 B / `82c23ace…`; 478937 B / `90effde6…`) were not rebuilt and
  stay the M295 artifacts.
- M374 rebuilt `dist-v2/audit_core.wasm` + twin (2358013 B / sha256
  `36d13b60350ad9bb538a64a0d7b2ea098148c007c5caf1cc325c7c0324a5e296`; twin
  595823 B / `804da86b14f41efd70ad67f28a929e4ea4156a46ac23a27672be2edcae241523`),
  `dist-v3/audit_core.wasm` + twin (2403862 B / sha256
  `fbd4e19999d7608ed74838860469fbc658d367255d24ee015588fa5f607b7586`; twin
  606296 B / `92e480c4d3bbb5644b6ac1db6761d482480e9c98e544df8e24b15e672aa59766`)
  and `dist-v4/audit_core.wasm` + twin (2438651 B / sha256
  `889a2e8df0b31df1f5be702058a0de8a0cf72ffbca68a55ca2258ac602d60e4d`; twin
  614297 B / `9eed77e21681974545d208b6f9f81f474e47e4249389e3bd3de4f8096a041709`)
  deterministically from the same source tree (two fresh-target offline
  `--locked` builds byte-identical per profile) against the merged M346
  render-plan KG-vis visibility slice and M369 style kernel (W3.5 S4b
  StyleRecord v2 rev2 extras slots). Export surfaces stay 159 = 156 functions
  / ABI 2 / `0xffe` (v2), 178 = 175 functions / ABI 3 / `0x1ffe` (v3) and
  196 = 193 functions / ABI 4 / `0x7ffe` (v4); the M307 anim-v2 flag
  extension stays linked; the v1 `dist/audit_core.wasm` + twin
  (1760881 B / `82c23ace…`; 478937 B / `90effde6…`) were not rebuilt and
  stay the M295 artifacts.
- M331 rebuilt `dist-v2/audit_core.wasm` + twin (2352248 B / sha256
  `d709ac6909c6aa804fea63f70449b09fd5b08792f9752835b5d46c13ef6ff54a`; twin
  592735 B / `8f951ff263ad9218b545187733df259c1f24138b063e93b969376af579ad410b`)
  and `dist-v3/audit_core.wasm` + twin (2397872 B / sha256
  `de5f9f045fca43f1e07c382cf7e581bd2919061893d551010536a0b54fe1d939`; twin
  603194 B / `4f8af4b363a2b9c74b459343ace84cba387fe2c2ea24b90abb9e7c828fa00523`)
  deterministically from the same source tree (two fresh-target offline
  `--locked` builds byte-identical per profile) after the M309 style kernel
  rebuilt its four dists (extras-only fail-closed + facade getters, existing
  outputs only). Export surfaces stay 159 = 156 functions / ABI 2 / `0xffe`
  (v2) and 178 = 175 functions / ABI 3 / `0x1ffe` (v3); the M307 anim-v2
  flag extension stays linked; the v1 `dist/audit_core.wasm` + twin
  (1760881 B / `82c23ace…`; 478937 B / `90effde6…`) were not rebuilt and
  stay the M295 artifacts.
- M307 (S2h-1) enabled `audit-anim-kernel/anim-v2` in the core `abi-v2`
  feature (inherited by `abi-v3`) and deterministically rebuilt
  `dist-v2/audit_core.wasm` + twin (2349007 B / sha256
  `7853331eb99bbc17695595654c2ce5aa40bf5a381c64f196cc3572fd82063b4c`; twin
  592104 B / `949a4c70e6dbbdefdc04dd21d5f30daf9b6d7b33260c2bc2349c31faf667418f`)
  and `dist-v3/audit_core.wasm` + twin (2394631 B / sha256
  `2f1f3c8a41f81d2b9b00836ef5f12b589d404739bc524f92dc6439a4e7652e13`; twin
  602815 B / `182b031d90dc18bf02e82afbb56d8721b01e4105e5dca9af7a25da7c62b83862`)
  from the same source tree (two fresh-target offline `--locked` builds
  byte-identical per profile). The linked `air_anim_sample` now accepts
  flag bit2 (`ANC1` context input) and bit3 (`ANM1` metadata output); the
  export surfaces stay 159 = 156 functions / ABI 2 / `0xffe` (v2) and
  178 = 175 functions / ABI 3 / `0x1ffe` (v3) with the frozen 12
  `air_anim_*` exports and no capability-bit change. The v1
  `dist/audit_core.wasm` + twin (1760881 B / `82c23ace…`; 478937 B /
  `90effde6…`) were not rebuilt and stay the M295 artifacts (the v1 profile
  links no animation namespace).
- M295 also rebuilt `dist/audit_core.wasm` + twin (1760881 B / sha256
  `82c23aceefa63877f19ab55e6b5261a67466921867f755e12c628632a4c376fc`; twin 478937 B /
  `90effde6f71741fdad5f20c89433e71c3964866c1cc19acd322a988f0f468b8f`),
  `dist-v2/audit_core.wasm` + twin (2338256 B / sha256
  `51b91d5172ae213d2148aa63eb1d52d0da9a63ad5e6ebf307fba907f2ac0510d`; twin 589053 B /
  `0c187dd8eac9779bd1a02e8917b83a0a96d37d5dd60f03e764151e502db106e2`) and
  `dist-v3/audit_core.wasm` + twin (2383881 B / sha256
  `54f6bb56f400b9f7fd719a277db02bdb28405486753887cf4bd9e2098c28d474`; twin 599633 B /
  `64765230aca5fdf68d87264ffb14755203b0b84718fee4a0871801b80a661fa5`)
  deterministically from the same current kernel sources (M271 layout text
  gaps, M272 style facade gap closure + fail-closed gridStyle alignment,
  M268 render-plan S2c text decorations/selection/ellipsis/text-gradient,
  with the audit-anim-kernel `contract.rs` path include) so all three
  profiles match the merged kernels; export surfaces stay 112 / 109 / 0x7e
  (v1), 159 / 156 / 0xffe (v2) and 178 = 175 / 0x1ffe (v3, full content-info
  trio).
- M267 also rebuilt `dist/audit_core.wasm` + twin (1730941 B / sha256
  `9206717df4954e85e699e628ff76ceb2cf7c2c81cb1a963e8f39adb6de964d67`; twin 469102 B /
  `61d3a09b81f8785c876f6cf8fab4aa4ed6d83798b0017a8b45236bef0c4a0eb8`) and
  `dist-v2/audit_core.wasm` + twin (2304056 B / sha256
  `f27cdc9ad9d0c3b07fe2a19fcf2b2ac247c1d209ba9f18155be610ad2dc85c94`; twin 580357 B /
  `e939188a561a4e19f2e18655c27e065dd131581276058932775886d56534690f`)
  deterministically from the same current kernel sources so all three
  profiles match the merged kernels (M262 render-plan S2a: mirror reattach
  contract, halo semantics and feature-gated `cfg(abi-v2)` clip-shape
  attachment to pseudo / text / descendant items via
  `WalkCtx.inherited_clip_shape`; export surfaces stay 112 / 109 / 0x7e (v1),
  159 / 156 / 0xffe (v2) and 175 / 172 / 0x1ffe (v3)). Previous M261 files:
  v1 1730856 B /
  `519d0740db0b91c26c6ffaf2597ce0c5c140bf340e19d19700493fc1be9c67ba` (twin 469817 B /
  `b4d399540e4ced01b7d2a842ca85da2a0348108570d4bd0e8583f0399c388db2`),
  v2 2303020 B /
  `514cd0cc4baa47a07a8ecd97e43c3a93565832dc74c8d5b7037045bc23ded6dc` (twin 578022 B /
  `1d16dd7da76370c67fd39b249e204011f04bd3ac5f31ca533dc378e8a45837e2`),
  v3 2325915 B /
  `de95392e55c23580aa7278277f5197c2547439abf2b4af6069eccdc7ecfd9567` (twin 584113 B /
  `c9ff5713735bb2363fab072374c4d8eb4c7d1ca77cc2992dcb25d8d0ce613495`).
- M261 also rebuilt `dist/audit_core.wasm` + twin (1730856 B / sha256
  `519d0740db0b91c26c6ffaf2597ce0c5c140bf340e19d19700493fc1be9c67ba`; twin 469817 B /
  `b4d399540e4ced01b7d2a842ca85da2a0348108570d4bd0e8583f0399c388db2`) and
  `dist-v2/audit_core.wasm` + twin (2303020 B / sha256
  `514cd0cc4baa47a07a8ecd97e43c3a93565832dc74c8d5b7037045bc23ded6dc`; twin 578022 B /
  `1d16dd7da76370c67fd39b249e204011f04bd3ac5f31ca533dc378e8a45837e2`)
  deterministically from the same current kernel sources so all three
  profiles match the merged kernels (M258 render-plan pseudo-element slice:
  node kind 2 `::before`/`::after`, item words 68/69, role 8, feature codes
  25..28; export surfaces stay 112 / 109 / 0x7e (v1), 159 / 156 / 0xffe (v2)
  and 175 / 172 / 0x1ffe (v3)). Previous M257 files: v1 1722438 B /
  `133a66379f4927860c01dff23a5a84c20b31a6cb435b2af0751d73de16a82238` (twin 466548 B /
  `28870d22d30b26837c52d7d52bbdd979364e669a64df0f8032fd9ea77538b0c0`),
  v2 2293158 B /
  `9ca21802e70e79a4ba219bf11401fd11b050dfb3639775c2882b89af031e4e85` (twin 575349 B /
  `df3fb8fcddff7ddc3bba8818a80320c55650d962af5e80d64013e30bf64e7e5b`),
  v3 2315944 B /
  `c0c563ebe2697ac431b8aea127500ec50938551ce9a096402a368c1055fed132` (twin 581686 B /
  `0e6578f9597e4cfa5786ad669c2dd3e9105eac3eb2c001779859e3bb0ea5062a`).
- M257 also rebuilt `dist/audit_core.wasm` + twin (1722438 B / sha256
  `133a66379f4927860c01dff23a5a84c20b31a6cb435b2af0751d73de16a82238`; twin 466548 B /
  `28870d22d30b26837c52d7d52bbdd979364e669a64df0f8032fd9ea77538b0c0`) and
  `dist-v2/audit_core.wasm` + twin (2293158 B / sha256
  `9ca21802e70e79a4ba219bf11401fd11b050dfb3639775c2882b89af031e4e85`; twin 575349 B /
  `df3fb8fcddff7ddc3bba8818a80320c55650d962af5e80d64013e30bf64e7e5b`)
  deterministically from the same current kernel sources so all three
  profiles match the merged kernels (M252 style content/counters; export
  surfaces stay 112 / 109 / 0x7e (v1), 159 / 156 / 0xffe (v2) and
  175 / 172 / 0x1ffe (v3)). Previous M251 files: v1 1712640 B /
  `3ce31d8cfcb29f638815b1262e280901fb1efb84e8ef45189a186359799ea74f` (twin 464285 B /
  `db4c3a50d151d301b5b09f45fe99133d2bb2dc08ca505c31bcb7a1c7867d8bfa`),
  v2 2283360 B /
  `3ef816c909366bc73fad93c5ae70965af37aa83518fd33ca0a684c72f1bb6fda` (twin 572942 B /
  `b39208a3eeadbb2248b2685586db17d6a4c4c4595e9e013b15b34680aa623bdf`),
  v3 2306129 B /
  `ca754a9ac5caca0486de95e318cc7c6c9bfd7c117ed8e6940214ba01a7305c97` (twin 578777 B /
  `76baa2a3ca65b5978407ae8b73b2db0fd7086054f4d09f410e4450ac37e60c9d`).
- M251 also rebuilt `dist/audit_core.wasm` + twin (1712640 B / sha256
  `3ce31d8cfcb29f638815b1262e280901fb1efb84e8ef45189a186359799ea74f`; twin 464285 B /
  `db4c3a50d151d301b5b09f45fe99133d2bb2dc08ca505c31bcb7a1c7867d8bfa`) and
  `dist-v2/audit_core.wasm` + twin (2283360 B / sha256
  `3ef816c909366bc73fad93c5ae70965af37aa83518fd33ca0a684c72f1bb6fda`; twin 572942 B /
  `b39208a3eeadbb2248b2685586db17d6a4c4c4595e9e013b15b34680aa623bdf`)
  deterministically from the same current kernel sources so all three
  profiles match the merged kernels (M241 arena publish_batch,
  M242/M247 layout abi-v3, M243 render abi-v3, M245 style abi-v3, M248
  style AST1 media/state context); export surfaces stay 112 / 109 / 0x7e
  (v1) and 159 / 156 / 0xffe (v2). Previous M244 files: v1 1707811 B /
  `a75d7d164dbb392e7322199283f515a79270f7d0b715c6bf45f8720cab8bc46f`
  (twin 462449 B /
  `36c3c4bb9170572dabd262a9019509a13352df02368aa03850a0b543bdf2a423`),
  v2 2278696 B /
  `1ad647b431f93dadf61cd3eea990d0cafa0b9679eb33dabe92982a4f3afe0efc`
  (twin 573037 B /
  `10e6a6895a301d021cd1bfd9e9e54adcc71ef9e793d2ecaca3418f202c79eace`).
