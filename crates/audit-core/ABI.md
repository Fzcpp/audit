# audit-core — unified persistent core ABI contract (ABI 5 crates/audit-core/dist; versions 1–5 historical)

Status: **ABI 5 `dist` is the SOLE unified core profile and committed
artifact in this repository.** Production `src/` and `tools/` load only
`dist` (325 exports = 324 functions + the single `memory` export; 0 global
exports — `__data_end` / `__heap_base` are stripped by COREB2 — and
`air_core_abi_version() == 5`, `air_core_capabilities() == 0x7ffffffe`,
0 imports). `build-wasm.mjs` and
`verify-wasm.mjs` are ABI 5 `dist`-only (`--abi` omitted or `--abi 5`);
`--abi 1|2|3|4` fails closed with a non-zero exit before any write.

| Unified core profile | Core Cargo feature | Exports (fns + linker) | `air_core_abi_version` | `air_core_capabilities` | Committed artifact in tree |
| --- | --- | --- | --- | --- | --- |
| **ABI 5 (sole unified core profile)** | none — unified default build (`default = []`; kernel slice features pinned directly in `[dependencies]`) | **325** (324 + `memory`) | `5` | `0x7ffffffe` | **`crates/audit-core/dist/audit_core.wasm`** (+ `.wasm.br` + manifest) |

**Retired ABI 1–4 (artifacts removed from tree; retained as historical note only).**
The former ABI 1–4 unified core artifact directories — historically `dist/`
(v1), `dist-v2/` (v2), `dist-v3/` (v3) and `dist-v4/` (v4), including their
`.wasm`, `.wasm.br` and manifest files — have been physically deleted from
git tracking (M555). The current `crates/audit-core/dist/` directory holds
only the ABI 5 artifact and is the single canonical core artifact path. The former numeric core meta-features `abi-v2`,
`abi-v3`, `abi-v4` and `abi-v5` have been flattened away (M111): the
kernel feature closure that used to be reached through the `abi-v5` chain is
now pinned directly in the `[dependencies]` feature lists of
`crates/audit-core/Cargo.toml`, so the plain `cargo build` / `cargo test`
default build compiles the unified core ABI 5 surface (`air_core_abi_version()`
returns `5`, `air_core_capabilities() == 0x7ffffffe`, 324 functions + `memory`
= 325 combined exports). **No ABI 1–4 unified core wasm artifact is
committed, built, verified, or gated by this repository's scripts**, and no
ABI 1–4 Rust profile exists anymore. Sections §1–§7 are retained for the Rust
namespace contracts and §10–§12 as the **Retired ABI 1–4 (artifacts removed
from tree; retained as historical note only)** reference; §13 specifies the
sole committed ABI 5 `dist` artifact.

Historical ABI 2/3/4 notes (Retired ABI 1–4 — artifacts removed from tree;
retained as historical note only):

- Former core ABI v2 (M199 §7, M211; M231/M234 text-shadow exports) was
  selected by Cargo feature `abi-v2` (default off) and produced **156
  function exports + 3 linker exports = 159 exports**, ABI version `2`,
  capabilities `0xffe`. Its former `dist-v2/` artifact is retired and deleted.
- Former core ABI v3 (M251; M289 content-info) was selected by `abi-v3`
  (implies `abi-v2`) and produced **175 function exports + 3 linker exports =
  178 exports** (base 172 functions / 175 exports tolerated when the optional
  3-export content-info trio is absent), ABI version `3`, capabilities
  `0x1ffe` (bit 12 `CAP_ARENA_HANDOFF 0x1000`). Its former `dist-v3/` artifact
  is retired and deleted.
- Former core ABI v4 (M367) was selected by `abi-v4` (implies `abi-v3`) and
  produced **193 function exports + 3 linker exports = 196 exports**, ABI
  version `4`, capabilities `0x7ffe` (`CAP_RENDER_FILTERS_GROUPS` `0x2000`,
  `CAP_RENDER_RESOURCES` `0x4000`). Its former `dist-v4/` artifact is retired
  and deleted.

Core ABI version 5 (M396; M439 aggregates render `abi-v10`; M456 adds layout
`sticky-v1` and style `selector-query`; M518 aggregates render `abi-v13` and
style `values-parse` + `inline-parse`; M531 adds style `clip-geometry-box`; M486 adds style `svg-paint`)
is the unified default build of this crate (`default = []`; the kernel slice
features are pinned directly in `[dependencies]`, so there is no audit-core
Cargo feature to enable): it
aggregates every default-off kernel feature slice into one exact profile —
render-plan `abi-v13` (implies `abi-v12` -> `abi-v11` -> `abi-v10` -> `abi-v9`
-> `abi-v8` -> `abi-v7` -> `abi-v6` -> `abi-v5` -> `abi-v4` -> `abi-v3` ->
`abi-v2`; 4 S2f + 3 S2i Stage B + 2 GEOM-1 clip + 3 COMP-1 filter-matrix + 3
GEOM-2 bg-geometry + 3 COMP-1a filter-step-matrix + 3 COMP-1b bg-conic + 7
COMP-1d group-bounds exports on top of the 73 v4 render functions = 101),
layout `text-layout-v1` (5 additive text-layout exports), `sticky-v1` (4
additive sticky displacement exports) and `math-expr-v1` (1 additive native
math-expression override setter, M591) (= 54 layout functions), style
`selector-parse` (8 additive selector-parse exports), `selector-query` (5
additive VNODE-1b query exports, implies `selector-parse`), `values-parse`
(11 additive PARSE-1d value-parser exports), `values-parse-ext` (9 additive
M537 value-parser extensions plus the 24 M142 VALABI value-kernel C ABI
exports, folded under `CAP_STYLE_VALUES_PARSE`),
`inline-parse` (11 additive PARSE-1c inline CSSOM exports), `inline-parse-ext`
(3 additive M537 inline serialization exports, folded under
`CAP_STYLE_INLINE_PARSE`) and `clip-geometry-box` (2 additive per-node clip
reference-box map exports; M545 moved the `#[no_mangle]` test probe
`air_style_clip_parse_box_kind` behind its own `clip-parse-box-probe` feature
which the core does not enable, so the probe is NOT compiled into the linked
core) plus `computed-extras` (8 additive SCX1/SCR1 carrier exports, M591;
folded under `CAP_STYLE`) plus `svg-paint` (3 additive SGP1 SVG paint word-stream
exports, M486; folded under `CAP_STYLE`) (= 104 style functions), SVG `svg-query` (6 additive SVG query exports
= 15 SVG functions) and font-shaper `atlas-plan` (3 additive atlas-plan
exports = 18 font functions) — producing **324 function exports + `memory`
= 325 exports** (0 linker globals: `__data_end` / `__heap_base` are stripped),
`air_core_abi_version() == 5` and `air_core_capabilities() == 0x7ffffffe`
(bits 1..30: the v4 bits plus bit 15 `CAP_RENDER_S2F_CONTEXT` `0x8000`, bit
16 `CAP_RENDER_S2I_INSTANCE_RANGE` `0x10000`, bit 17 `CAP_RENDER_GEOM_CLIP`
`0x20000`, bit 18 `CAP_LAYOUT_TEXT` `0x40000`, bit 19
`CAP_STYLE_SELECTOR_PARSE` `0x80000`, bit 20 `CAP_SVG_QUERY` `0x100000`, bit
21 `CAP_FONT_ATLAS_PLAN` `0x200000`, bit 22 `CAP_RENDER_FILTER_MATRIX`
`0x400000`, bit 23 `CAP_RENDER_BG_GEOMETRY` `0x800000`, bit 24
`CAP_LAYOUT_STICKY_V1` `0x1000000`, bit 25 `CAP_STYLE_SELECTOR_QUERY`
`0x2000000`, bit 26 `CAP_RENDER_FILTER_STEP_MATRIX` `0x4000000`, bit 27
`CAP_RENDER_BG_CONIC` `0x8000000`, bit 28 `CAP_RENDER_GROUP_BOUNDS`
`0x10000000`, bit 29 `CAP_STYLE_VALUES_PARSE` `0x20000000` and bit 30
`CAP_STYLE_INLINE_PARSE` `0x40000000`; the 2 clip refbox map exports fold
under `CAP_STYLE`). §13 specifies the ABI 5 surface and its sole committed
artifact `dist/audit_core.wasm`; the ABI 1–4 unified core artifacts are
retired and removed from the tree.

## 1. Module-level contract

### 1.1 Artifact and target

- Crate: `crates/audit-core` (`[workspace]` isolated, `cdylib` + `rlib`), with
  path dependencies on the four kernel crates (`audit-layout-kernel`,
  `audit-style-kernel`, `audit-render-plan-kernel`, `audit-font-shaper`). Each
  namespace module re-exports the kernel's `core_embed` surface and calls its
  `init` / `force_link` hook so every C ABI export stays live through LTO and
  wasm section GC.
- Target: `wasm32-unknown-unknown`; **sole committed unified core artifact**
  `crates/audit-core/dist/audit_core.wasm` (built by the unified default
  build — kernel features pinned in `[dependencies]`, no `--features` flag —
  325 exports = 324 functions + `memory`, 0 global exports, ABI `5`, caps
  `0x7ffffffe`). The ABI 1–4 directories formerly committed here are retired
  and deleted (Retired ABI 1–4: artifacts removed from tree; retained as
  historical note only).
- **0 imports**: no WASI, no `env` host functions, tables, memories or
  globals. The module instantiates with an empty import object (`{}`).
- **Exactly one exported linear memory** named `memory`, shared by every
  namespace.
- Linker-generated exports: only `memory` (memory). The `__data_end` /
  `__heap_base` linker globals are stripped by COREB2 (M115), so the module
  has **0 global exports**. No `start` function.
- Committed `dist` export set is **exactly 325 entries**: the 324 function
  exports plus the single `memory` export (§13.2). The historical v1 base
  union (§2, retained as retired reference) was **112 combined exports**
  (109 functions: 2 core + 34 layout + 15 style + 43 render-plan + 15
  font-shaper, plus three linker exports then); in the live unified core the
  `air_style_` prefix has **104** function exports (§13.2). No extra global,
  table or memory exports.
- Export names are preserved verbatim from the four standalone crates: no
  renaming, no prefix rewriting, no duplicate names. Namespace prefixes are
  disjoint (`air_layout_`, `air_style_`, `air_render_`, `fs_`), plus the
  `air_core_` core ABI.
- No Rust panic may cross the FFI boundary: entry points validate handles,
  pointers, lengths and inputs and report typed status codes (each namespace
  keeps its own code table, summarized in §4–§7).

### 1.2 Core ABI exports (2)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_core_abi_version` | `air_core_abi_version() -> u32` | Core ABI version, always `1` for this contract |
| `air_core_capabilities` | `air_core_capabilities() -> u32` | Bitmask of linked namespaces, see §1.3 |

### 1.3 Capability bitmask (`air_core_capabilities`)

| Bit | Mask | Constant | Meaning |
| --- | --- | --- | --- |
| 0 | `0x01` | reserved | RESERVED under core ABI version 1; must always be `0` |
| 1 | `0x02` | `CAP_LAYOUT` | All 34 `air_layout_*` exports are linked and functional |
| 2 | `0x04` | `CAP_STYLE` | All 15 v1 base `air_style_*` exports are linked and functional in the retired v1 base (live unified core: 104 `air_style_*` exports, §13.2) |
| 3 | `0x08` | `CAP_RENDER_PLAN` | All 43 `air_render_*` exports are linked and functional |
| 4 | `0x10` | `CAP_FONT` | All 15 `fs_*` exports are linked and functional |
| 5 | `0x20` | `CAP_SHARED_MEMORY` | One shared linear memory (`memory`) is exported |
| 6 | `0x40` | `CAP_ZERO_COPY_ARENA` | The zero-copy arena layout is in use |
| 7..31 | — | reserved | Must be `0` under core ABI version 1; consumers must ignore unknown bits |

- Known mask (`KNOWN_CAPABILITIES`): `0x7e` (bits 1..6). Bit 0 is reserved
  and must be `0`; bits 7..31 are reserved and must be `0`.
- This build: `0x7e` (all four namespaces linked, shared memory, and
  zero-copy arena), equal to `LINKED_CAPABILITIES`. A build must never
  advertise a namespace whose exports are absent; consumers fail closed when
  a required bit is missing or when a required export is missing.
- Consumers should test bits with `(capabilities & MASK) !== 0`.

### 1.4 Namespace ABI versions

The namespace ABI versions are independent of the core ABI version:

| Namespace | Version export | Value |
| --- | --- | --- |
| Core | `air_core_abi_version()` | `1` |
| Layout | `air_layout_abi_version()` | `2` |
| Style | `air_style_abi_version()` | `1` |
| Render-plan | `air_render_abi_version()` | `3` |
| Font-shaper | none | no version export among the 15 `fs_*` functions |

### 1.5 Shared memory, pointers and lifetime rules

- All four namespaces share one linear memory and one wasm allocator. Any
  call that grows memory (`ensure_capacity`, large staging, session tables)
  invalidates every JS typed-array view created from the old
  `memory.buffer`; hosts must recreate views after every call and must never
  cache typed arrays across calls.
- Each namespace keeps its own input staging buffer inside the shared
  memory:
  - layout: `air_layout_input_ptr` / `air_layout_input_capacity` /
    `air_layout_input_ensure_capacity` (4-byte aligned, cap 64 MiB);
  - style: `air_style_input_ensure` / `air_style_input_ptr` (byte scratch);
  - render-plan: `air_render_input_ensure_capacity` /
    `air_render_input_capacity_u32` (u32-word staging, cap 1 GiB);
  - font: `fs_input_ptr` / `fs_input_capacity` /
    `fs_input_ensure_capacity` (font bytes or u32 little-endian code points).
  The buffers are distinct; do not assume one namespace's staging contents
  survive another namespace's call that may grow memory.
- Pointer-returning outputs are valid only until the next mutating call on
  the **same** namespace session (for example `set_tree`, `apply_delta`,
  `relayout`, `resolve`, `build`, `session_free`), except that any memory
  growth from any namespace still invalidates old JS views. Read output
  buffers immediately after the producing call.
- Zero-length inputs (`count == 0` / `len == 0`) never dereference the
  pointer. Zero-count outputs may return null or a dangling pointer; callers
  must gate every read on the matching count getter and never dereference a
  pointer whose count is `0`.
- Pointer parameters are offsets/pointers in the shared linear memory;
  alignment requirements of each namespace remain in force (u32/i32/f32/u16
  inputs require matching alignment where documented by the source crate).

### 1.6 Session handles

- Handles are opaque nonzero `u32` values scoped to their namespace. `0` is
  invalid. A handle from one namespace must never be passed to another.
- Layout allocates unique nonzero handles from a registry (wrapping allocator
  skipping live handles); style uses a 1-based session table (freed slots
  return error/zero); render-plan uses a 1-based table reusing freed slots.
- The font namespace is a single process-global (wasm single-thread)
  thread-local engine with no session handle; `fs_parse_face` replaces the
  active face state.

### 1.7 Fail-closed semantics

- Invalid handles, null/misaligned pointers, out-of-range lengths or protocol
  violations return nonzero typed status codes and, where the source crate
  documents atomicity, leave previous session state/output unchanged.
- Coverage gaps return typed unsupported-feature/protocol errors; they are
  never silently converted into defaults. See each namespace section and the
  source crate documentation for the exact tables.

## 2. Union export count — retired v1 base (109 functions; live unified core: 324 functions, §13.2)

| Namespace | Prefix | Exports | Capability bit | Source contract |
| --- | --- | --- | --- | --- |
| Core | `air_core_` | 2 | — | `crates/audit-core` (this document) |
| Layout | `air_layout_` | 34 | `0x02` | `crates/audit-layout-kernel/src/v2_abi.rs` (ABI v2) |
| Style | `air_style_` | 15 (retired v1 base; **104** in the live unified core, §13.2) | `0x04` | `crates/audit-style-kernel/src/abi.rs` (ABI v1) |
| Render-plan | `air_render_` | 43 | `0x08` | `crates/audit-render-plan-kernel/src/wasm_abi.rs`, `crates/audit-render-plan-kernel/ABI.md` (ABI v3) |
| Font-shaper | `fs_` | 15 | `0x10` | `crates/audit-font-shaper/src/lib.rs` |
| **Total** | | **109** | | 2 + 34 + 15 + 43 + 15 |

112 combined exports in the retired v1 integrated module = 109 functions +
`memory` + `__data_end` + `__heap_base` (that v1 artifact still carried the
two linker globals; the current `dist` module strips them — see §1.1 and
§13.2).

The v1 base counts above are the retired reference for §1–§7. In the sole
committed unified core (`dist/audit_core.wasm`, ABI 5, §13.2) the
`air_style_` prefix carries **104** function exports: 20 base (15 v1 + 3
`content-info` + 2 handoff `air_style_publish_segments` /
`air_style_segment_id`) + 8 `selector-parse` + 5 `selector-query` + 11
`values-parse` + 33 `values-parse-ext` (9 M537 + 24 M142 VALABI) + 11
`inline-parse` + 3 `inline-parse-ext` + 2 `clip-geometry-box` refbox map +
8 `computed-extras` + 3 `svg-paint` SGP1 exports (M486).

`crates/audit-core/tests/abi_contract.rs` pins these counts, the unique-name
union, the prefixes and the capability bits, and checks that this document
mentions every export signature.

## 3. Core ABI (2 functions)

- `air_core_abi_version() -> u32` — returns the core ABI version `1`.
  Independent of the namespace versions (`air_layout_abi_version` = 2,
  `air_style_abi_version` = 1, `air_render_abi_version` = 3).
- `air_core_capabilities() -> u32` — returns the linked-namespace bitmask
  described in §1.3 (`0x7e` in this build).

Both core exports call the idempotent `init_linked_namespaces` hook
(layout, style, render-plan and font-shaper `core_embed` initialization and
force-link), keeping all 109 v1 base function exports (324 in the live
unified core, §13.2) retained in the linked cdylib.

## 4. Layout namespace (34 functions, ABI v2)

Source: `crates/audit-layout-kernel/src/v2_abi.rs` (standalone artifact
`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`). All exports
take/return `u32`/`f32`/pointers. Status codes are the `V2_ABI_ERR_*` table
in the source (`0` OK, `1..40` typed errors such as invalid ABI version,
invalid viewport, tree/style/text errors, null/misaligned pointer, capacity
exceeded, invalid handle, session not ready, invalid record; `ffi_status`
maps panics to `37`; invalid/expired handles return `32` or null/zero
reads). Output pointer rules are in §1.5.

- `air_layout_abi_version() -> u32` — namespace ABI version, always `2`.
- `air_layout_output_stride() -> u32` — output row stride in bytes (`136`).
- `air_layout_lines_stride() -> u32` — line row stride in bytes (`40`).
- `air_layout_touched_stride() -> u32` — touched row-id element size in bytes (`4`).
- `air_layout_touched_range_stride() -> u32` — touched `[start, end]` pair size in bytes (`8`).
- `air_layout_session_new() -> u32` — create a session; returns a nonzero handle, or `0` on failure.
- `air_layout_session_free(handle: u32)` — free a session handle; `0`/invalid is a no-op.
- `air_layout_input_ptr() -> *mut u8` — 4-byte-aligned shared input staging pointer.
- `air_layout_input_capacity() -> u32` — input staging capacity in bytes.
- `air_layout_input_ensure_capacity(bytes: u32) -> *mut u8` — grow input staging to at least `bytes` bytes (cap 64 MiB) and return the pointer.
- `air_layout_register_font_asset(handle: u32, font_asset_id: u32, faf1_ptr: *const u8, faf1_len: u32) -> u32` — register single-face FAF1 FontAsset bytes for `font_asset_id` (`0xffffffff` invalid).
- `air_layout_stage_text_run(handle: u32, desc_ptr: *const V2AbiTextRunDesc) -> u32` — stage/upsert one text run descriptor.
- `air_layout_set_tree(handle: u32, header_ptr: *const V2AbiHeader, parent_index: *const i32, style_id: *const u32, flags: *const u32, text_run_id: *const u32, intrinsic_w: *const f32, intrinsic_h: *const f32, col_span: *const u16, row_span: *const u16, external_node_id: *const u32, style_table: *const u32) -> u32` — full tree setup: 12-word header, nine node columns, flat 128-word typed StyleTable; atomic on failure.
- `air_layout_set_tree_flat_styles(handle: u32, header_ptr: *const V2AbiHeader, parent_index: *const i32, style_id: *const u32, flags: *const u32, text_run_id: *const u32, intrinsic_w: *const f32, intrinsic_h: *const f32, col_span: *const u16, row_span: *const u16, external_node_id: *const u32, style_table: *const u32) -> u32` — alias of `air_layout_set_tree` with identical parameters and semantics.
- `air_layout_apply_delta(handle: u32, delta_ptr: *const V2AbiDeltaDesc) -> u32` — apply a node/style/text incremental delta; on success old output is cleared (relayout required); failure leaves state unchanged.
- `air_layout_relayout(handle: u32, header_ptr: *const V2AbiHeader, dirty_ptr: *const u32, dirty_count: u32) -> u32` — relayout with a full header plus optional dirty row ids (`dirty_count == 0` ignores the pointer).
- `air_layout_relayout_viewport(handle: u32, dirty_ptr: *const u32, dirty_count: u32, viewport_w: f32, viewport_h: f32, scroll_x: f32, scroll_y: f32, dpr: f32) -> u32` — relayout keeping the last header's counts/font asset, overriding viewport/scroll/dpr.
- `air_layout_output_ptr(handle: u32) -> *const u8` — output rows pointer (`count * 136` bytes); null for empty/invalid handle.
- `air_layout_output_count(handle: u32) -> u32` — output row count (`0` for invalid handle).
- `air_layout_lines_ptr(handle: u32) -> *const u8` — line rows pointer (`count * 40` bytes).
- `air_layout_lines_count(handle: u32) -> u32` — line row count.
- `air_layout_sticky_ptr(handle: u32) -> *const u8` — sticky table pointer (`count * 64` bytes).
- `air_layout_sticky_count(handle: u32) -> u32` — sticky row count.
- `air_layout_clip_ptr(handle: u32) -> *const u8` — resolved clip word-stream pointer.
- `air_layout_clip_count(handle: u32) -> u32` — resolved clip record count.
- `air_layout_pseudo_ptr(handle: u32) -> *const u8` — pseudo-box metadata pointer (12 bytes per output row).
- `air_layout_pseudo_count(handle: u32) -> u32` — pseudo-box metadata row count (equals output row count).
- `air_layout_set_pseudo_specs(handle: u32, descs_ptr: *const V2AbiPseudoSpecDesc, count: u32) -> u32` — set `::before`/`::after` pseudo specs; `count == 0` clears and ignores the pointer.
- `air_layout_set_clip_shapes(handle: u32, words_ptr: *const u32, word_count: u32) -> u32` — register the clipShapes side table as a u32 word stream; atomic on malformed input.
- `air_layout_set_side_tables(handle: u32, words_ptr: *const u32, word_count: u32) -> u32` — register AIRS layout side tables (grid tracks/placement, table attributes, raw display overrides); atomic on malformed input.
- `air_layout_touched_ptr(handle: u32) -> *const u8` — touched row-id table pointer (u32, stride 4).
- `air_layout_touched_count(handle: u32) -> u32` — touched row-id count.
- `air_layout_touched_ranges_ptr(handle: u32) -> *const u8` — touched `[start, end]` range table pointer (stride 8).
- `air_layout_touched_range_count(handle: u32) -> u32` — touched range count.

## 5. Style namespace (15 v1 base functions, ABI v1; 104 in the live unified core)

The 15 functions listed below are the retired v1 base style namespace. The
live unified core (`dist`, ABI 5) exports **104** `air_style_*` functions
under namespace ABI version `1`: the 15 base functions below plus 3
`content-info` (§11.12), 2 handoff (`air_style_publish_segments`,
`air_style_segment_id`, §11.8), 8 `selector-parse` (§13.6), 5
`selector-query` (§13.6a), 11 `values-parse` (§13.6b), 33 `values-parse-ext`
(9 M537 + 24 M142 VALABI, §13.6b-ext / §13.6b-valabi), 11 `inline-parse`
(§13.6c), 3 `inline-parse-ext` (§13.6c-ext), 2 `clip-geometry-box` (§13.6d),
8 `computed-extras` (§13.5c) and 3 `svg-paint` SGP1 exports (§13.6e).

Source: `crates/audit-style-kernel/src/abi.rs` and
`crates/audit-style-kernel/README.md`. Status codes: `0` OK, `1..9` APR1
decode errors, `10` bad handle, `11` out-of-bounds, `20` rules not set,
`21` tree not set, `30` side-table UST1 encode failed (atomic: previous
output and side bytes stay), `101..107` AST1 tree errors (`100 + tree_err`
with `tree_err` in `1..7`; `100` itself is never returned); per-node errors
written by `air_style_resolve` are `0` OK, `1` non-representable, `2`
unsupported feature. Pointers are `u32` linear-memory addresses.

- `air_style_abi_version() -> u32` — namespace ABI version, always `1`.
- `air_style_session_new() -> u32` — create a session; returns a 1-based handle.
- `air_style_session_free(handle: u32)` — free a session handle; `0` is a no-op.
- `air_style_input_ensure(len: u32) -> u32` — grow the shared input scratch to at least `len` bytes and return its pointer.
- `air_style_input_ptr() -> u32` — current shared input scratch pointer without resizing.
- `air_style_register_rules(handle: u32, ptr: u32, len: u32) -> u32` — decode APR1 v1 rules from the input buffer; atomic on error.
- `air_style_set_tree(handle: u32, ptr: u32, len: u32) -> u32` — decode an AST1 tree from the input buffer; atomic on error.
- `air_style_resolve(handle: u32) -> u32` — run selector matching, cascade and StyleRecord v2 + non-canonical UST1 v1 side-table emission; `0` OK.
- `air_style_node_count(handle: u32) -> u32` — node count (`0` for invalid handle).
- `air_style_styles_ptr(handle: u32) -> u32` — pointer to `node_count` rows of 128 u32 words (StyleRecord v2).
- `air_style_errors_ptr(handle: u32) -> u32` — pointer to `node_count` u32 per-node row error codes.
- `air_style_recomputed_count(handle: u32) -> u32` — number of elements successfully emitted.
- `air_style_side_bytes_ptr(handle: u32) -> u32` — pointer to the non-canonical UST1 v1 side-table stream (one deduplicated string pool; the JS bridge reconstructs the four category pools; legacy SST1 v2 dumps stay decodable by the bridge for migration).
- `air_style_side_bytes_len(handle: u32) -> u32` — UST1 stream byte length.
- `air_style_side_row_count(handle: u32, kind: u32) -> u32` — row count for side-table kind `0..11` (`0` invalid/out of range).

## 6. Render-plan namespace (43 functions, ABI v3)

Source: `crates/audit-render-plan-kernel/src/wasm_abi.rs` and
`crates/audit-render-plan-kernel/ABI.md` (input/output row layouts and the
full gap list). Status codes: `0` OK, `1` invalid handle, `2` protocol
error, `3` unsupported feature, `4` invalid argument. Builds are full
rebuilds.

- `air_render_abi_version() -> u32` — namespace ABI version, always `3`.
- `air_render_item_stride_floats() -> u32` — item row stride in f32 (`72`).
- `air_render_item_matrix_stride_floats() -> u32` — item matrix row stride in f32 (`8`).
- `air_render_instance_stride_floats() -> u32` — instance row stride in f32 (`44`).
- `air_render_batch_stride_u32() -> u32` — batch row stride in u32 (`8`).
- `air_render_node_stride_u32() -> u32` — node input row stride in u32 (`12`).
- `air_render_style_stride_u32() -> u32` — style input row stride in u32 (`128`).
- `air_render_run_stride_u32() -> u32` — text run input row stride in u32 (`16`).
- `air_render_glyph_stride_u32() -> u32` — glyph input row stride in u32 (`20`).
- `air_render_gradient_stride_u32() -> u32` — gradient input row stride in u32 (`32`).
- `air_render_gradient_stop_stride_u32() -> u32` — gradient stop input row stride in u32 (`8`).
- `air_render_transform_stride_u32() -> u32` — transform input row stride in u32 (`20`).
- `air_render_input_ensure_capacity(bytes: u32) -> *mut u8` — grow the u32-aligned staging buffer (cap 1 GiB) and return its pointer; null above the cap.
- `air_render_input_capacity_u32() -> u32` — staging capacity in u32 words.
- `air_render_session_new() -> u32` — create a session; returns a nonzero handle (freed slots are reused).
- `air_render_session_free(handle: u32) -> u32` — free a session handle; returns status.
- `air_render_set_viewport(handle: u32, width: f32, height: f32, dpr: f32, scroll_x: f32, scroll_y: f32) -> u32` — stage viewport/scroll/dpr.
- `air_render_set_tree(handle: u32, nodes_ptr: *const u32, node_word_count: u32, children_ptr: *const u32, child_word_count: u32) -> u32` — stage node rows and children CSR.
- `air_render_set_styles(handle: u32, rows_ptr: *const u32, style_word_count: u32) -> u32` — stage StyleRecord v2 rows.
- `air_render_set_text(handle: u32, runs_ptr: *const u32, run_word_count: u32, glyphs_ptr: *const u32, glyph_word_count: u32) -> u32` — stage text run and glyph rows.
- `air_render_set_gradients(handle: u32, rows_ptr: *const u32, row_word_count: u32, stops_ptr: *const u32, stop_word_count: u32) -> u32` — stage gradient and stop rows, replacing previous rows.
- `air_render_set_transforms(handle: u32, rows_ptr: *const u32, row_word_count: u32) -> u32` — stage transform rows, replacing previous rows.
- `air_render_build(handle: u32) -> u32` — run a full rebuild; failure clears outputs/item matrix/gradient table and only success increments `plan_version`.
- `air_render_item_count(handle: u32) -> u32` — emitted item count.
- `air_render_items_ptr(handle: u32) -> *const f32` — item rows pointer (stride 72 f32); gate on `air_render_item_count`.
- `air_render_item_matrices_ptr(handle: u32) -> *const f32` — item matrix/origin table pointer (stride 8 f32, row count = item count).
- `air_render_instance_count(handle: u32) -> u32` — packed instance count.
- `air_render_instances_ptr(handle: u32) -> *const f32` — packed instance rows pointer (stride 44 f32).
- `air_render_batch_count(handle: u32) -> u32` — batch count.
- `air_render_batches_ptr(handle: u32) -> *const u32` — batch rows pointer (stride 8 u32).
- `air_render_grad_table_present(handle: u32) -> u32` — `1` when a gradient table is present, else `0`.
- `air_render_grad_table_len(handle: u32) -> u32` — gradient table payload float count (`0` absent).
- `air_render_grad_table_ptr(handle: u32) -> *const f32` — gradient table payload pointer; gate on `air_render_grad_table_len`.
- `air_render_grad_table_width(handle: u32) -> u32` — gradient table texel width (`len / 4`).
- `air_render_grad_table_stop_count(handle: u32) -> u32` — stop count in the gradient table.
- `air_render_grad_table_used_texels(handle: u32) -> u32` — used texels (`stopCount * 2`).
- `air_render_grad_table_version(handle: u32) -> u32` — `1` for a fresh non-empty frame, `0` absent.
- `air_render_plan_version(handle: u32) -> u32` — plan version incremented on each successful build.
- `air_render_last_status(handle: u32) -> u32` — last build status code.
- `air_render_unsupported_feature(handle: u32) -> u32` — unsupported feature code from the last build (`0` none).
- `air_render_unsupported_node(handle: u32) -> i32` — offending node id from the last build (`-1` none).
- `air_render_protocol_error_ptr(handle: u32) -> *const u8` — static ASCII protocol error code pointer.
- `air_render_protocol_error_len(handle: u32) -> u32` — protocol error byte length.

## 7. Font-shaper namespace (15 functions)

Source: `crates/audit-font-shaper/src/lib.rs` and `src/shaper.rs`. No
session handle: one process-global engine; `fs_parse_face` parses font bytes
from the input buffer. Parse status codes: `0` OK, `1..9` (`ShaperError`:
unknown magic, face index out of bounds, malformed font, missing head/hhea/
maxp, invalid font size, zero units per em, unsupported cmap format).
`fs_glyph_bbox` codes: `0` OK, `1` no face, `2` no glyph, `3` no outline.
`fs_check_shaping` codes: `0` OK, `41` GSUB ligature match, `42` GSUB
contextual match.

- `fs_input_ptr() -> *mut u8` — shared input buffer pointer (font bytes or u32 little-endian code points).
- `fs_input_capacity() -> u32` — input buffer length in bytes.
- `fs_input_ensure_capacity(bytes: u32) -> *mut u8` — resize the input buffer to `bytes` bytes and return the pointer.
- `fs_parse_face(face_index: u32, font_size_px: f32) -> i32` — parse the staged font bytes (TTF/TTC) at the given face and size; `0` OK.
- `fs_units_per_em() -> u32` — units per em of the parsed face (`0` without a face).
- `fs_font_hash() -> u32` — FNV-1a 32-bit hash of the parsed font bytes (`0` without a face).
- `fs_ascender_px() -> f32` — ascender in px at the parsed size (`0.0` without a face).
- `fs_descender_px() -> f32` — descender in px (`0.0` without a face).
- `fs_line_height_px() -> f32` — line height in px (`0.0` without a face).
- `fs_advance_of(code_point: u32) -> f32` — advance in px for one code point (`0.0` without a face; unmapped code points use the `.notdef` advance).
- `fs_kern_of(left_cp: u32, right_cp: u32) -> f32` — direct pair kerning in px (`0.0` when no rule matches).
- `fs_glyph_bbox(code_point: u32) -> i32` — write `[x_min, y_min, x_max, y_max]` in font units as four f32 values into the output buffer; `0` OK, `1` no face, `2` no glyph, `3` no outline.
- `fs_output_ptr() -> *mut f32` — transient output buffer pointer; read immediately after `fs_fill_advances` or `fs_glyph_bbox`.
- `fs_fill_advances(code_point_count: u32) -> u32` — fill one f32 advance per staged u32 code point; returns the count written (`0` without a face or when out of range).
- `fs_check_shaping(code_point_count: u32) -> i32` — check staged code points for unsupported GSUB shaping; `0` ok, `41` ligature, `42` contextual.

## 8. Build and verification commands

ABI 5 `dist` is the only profile supported by `scripts/build-wasm.mjs`,
`scripts/verify-wasm.mjs`, and `tools/air-core-gate/check-core.mjs`. Omitting
`--abi` is equivalent to `--abi 5` and targets `dist`.

```bash
cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml
node crates/audit-core/scripts/build-wasm.mjs
node crates/audit-core/scripts/build-wasm.mjs --abi 5 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs
node crates/audit-core/scripts/verify-wasm.mjs --abi 5 crates/audit-core/dist/audit_core.wasm
node crates/audit-core/scripts/build-wasm.mjs --verify-only --abi 5
```

Raw cargo equivalent of the ABI 5 wasm build (no `--features`: the unified
kernel slice closure is pinned in `[dependencies]`):

```bash
cargo build --release --offline --locked --target wasm32-unknown-unknown \
  --manifest-path crates/audit-core/Cargo.toml
```

`scripts/build-wasm.mjs` builds offline/locked without any `--features` flag,
copies the artifact to `crates/audit-core/dist/audit_core.wasm` (or
`--out-dir <dir>`), and runs the verifier (`0` imports, exactly one `memory`
export, 0 global exports — `__data_end` / `__heap_base` are stripped —
exactly 325 exports with the 324 ABI 5 function names and no extras,
`air_core_abi_version() == 5`, `air_core_capabilities() == 0x7ffffffe`).
`--deterministic` builds twice into
two fresh target directories and requires byte-identical output.
`--verify-only` verifies the committed `dist` artifact without building.
Passing `--abi 1`, `--abi 2`, `--abi 3` or `--abi 4` to either script fails
immediately on stderr with `ABI v1..v4 unified core artifacts are retired;
build/verify ABI 5 dist only` and a non-zero exit code before any build
or filesystem write.

The unified-core export gate also accepts the committed `dist` artifact
(present brotli twin `audit_core.wasm.br` round-trips in both modes):

```bash
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --abi 5 --br-auto --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --abi 5 --br-required --probe-abi
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist/audit_core.wasm --out crates/audit-core/dist
```

**Retired ABI 1–4 (artifacts removed from tree; retained as historical note only).**
Former `build-wasm.mjs --abi 1|2|3|4`, `verify-wasm.mjs --abi 1|2|3|4` and
`check-core.mjs ... --abi 1|2|3|4` invocations against the former ABI 1–4
directories (`dist/` as v1, `dist-v2/`, `dist-v3/`, `dist-v4/`; all retired
and deleted) no longer work or produce committed artifacts. Historical
v2/v3/v4 contract details are kept in §10–§12 below.

## 9. Provenance and limitations — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

> Retired ABI 1–4 (artifacts removed from tree; retained as historical note only).
> All former ABI 1–4 directory hashes, sizes, twins and pack commands below
> (historically `dist/` for v1, plus `dist-v2/`, `dist-v3/` and `dist-v4/`)
> are historical build records of deleted artifacts; those directories no
> longer exist. The sole committed unified core artifact is the ABI 5
> `crates/audit-core/dist/` (§13.11).

- Historical v1 artifact record (retired and deleted; the `dist/` path now
  holds only the ABI 5 artifact) `dist/audit_core.wasm` (M295 rebuild; unchanged by M307, M331,
  M374 and M382, which only rebuilt the v2/v3/v4 profiles): **1760881 B**, sha256
  `82c23aceefa63877f19ab55e6b5261a67466921867f755e12c628632a4c376fc`,
  0 imports, 1 memory, 112 exports = the 109 function exports above +
  `memory` + `__data_end` + `__heap_base`; `air_core_abi_version() == 1`,
  `air_core_capabilities() == 0x7e`. Rebuilt deterministically by M295
  together with `dist-v2` and `dist-v3` from the current merged kernels
  (M271 layout kernel text gaps: soft-hyphen line-end, text-align justify,
  ellipsis provider-glyph contract; M272 style kernel facade gap closure +
  fail-closed gridStyle alignment; M268 render-plan S2c text decorations,
  selection highlights, ellipsis contract and text-gradient fill; M295 also
  added the `contract.rs` path include to `audit-anim-kernel` for the M272
  `values.rs` `crate::contract::*` lookups and rebuilt its standalone dist;
  the render-plan namespace still exports 43 `air_render_*` functions under
  v1, 52 under v2 and 55 under v3; export surface unchanged; previous M267
  build: 1730941 B /
  `9206717df4954e85e699e628ff76ceb2cf7c2c81cb1a963e8f39adb6de964d67`). The
  M267 rebuild carried the merged kernels
  (M262 render-plan S2a: mirror reattach contract, halo semantics and
  feature-gated `cfg(abi-v2)` clip-shape attachment to pseudo / text /
  descendant items via `WalkCtx.inherited_clip_shape`; previous M261 build:
  1730856 B /
  `519d0740db0b91c26c6ffaf2597ce0c5c140bf340e19d19700493fc1be9c67ba`). The
  M261 rebuild carried the merged kernels
  (M258 render-plan pseudo-element slice: node kind 2 `::before`/`::after`,
  item words 68/69, role 8, feature codes 25..28; previous M257 build:
  1722438 B / `133a66379f4927860c01dff23a5a84c20b31a6cb435b2af0751d73de16a82238`).
  The previous M257 rebuild carried the merged kernels
  (M252 style content/counter resolution and always-on `content` /
  `counter-reset` / `counter-set` / `counter-increment` validation; the
  default-off `content-info` feature adds 3 content-info exports (count /
  ptr / len accessors for the `SCT1` table); v1 and v2 still do not enable
  it, so the style namespace exports 15 `air_style_*` functions under
  v1/v2, while the `abi-v3` profile enables it (M289) and exports 20 style
  functions (17 + 3 content-info); previous M251 build: 1712640 B /
  `3ce31d8cfcb29f638815b1262e280901fb1efb84e8ef45189a186359799ea74f`).
  The M251 rebuild
  carried the merged kernels
  (M241 arena `publish_batch`, M242/M247 layout abi-v3, M243 render abi-v3,
  M245 style abi-v3, M248 style AST1 media/state context; export surface
  unchanged; previous M244 build: 1707811 B / `a75d7d16…`). The linked style namespace emits the
  non-canonical UST1 v1 side-table stream (12 side tables + one merged
  string pool; the bridge reconstructs the four category pools) and the
  linked font namespace stages inputs through the `audit-arena` Font slot
  (`audit-ust1` is linked with `default-features = false`, so the core
  exports no `ust1_*` symbols). Rebuilt deterministically by M244 (two
  fresh-target offline `--locked` builds byte-identical) against the
  merged kernels (M236 `audit-style-kernel` gridTracks emission + env()
  safe-area support with the optional fifth `gridLineNames` pool, standalone
  dist 674783 B sha256
  `3e7a69e13b07dd4a8e346c2e25d90458b58723e54d1459020debf335cb8fc2ec`;
  M229 layout kernel UST1 side-table consumer, M224 `audit-ust1` gridTracks
  renumber, M231 render-plan abi-v2 filters / backdrop / text-shadow, M213
  font-shaper arena zero-copy input; the v1 profile links the feature-off
  43-export render-plan surface). Exports 112 / imports 0 / capabilities
  0x7e are unchanged: the style namespace still exports 15 `air_style_*`
  functions. M244 also repaired the base tree's `audit-anim-kernel` source
  build (M236 moved grid shorthand expansion from `values.rs` into
  `grid.rs`, but the anim crate's `#[path]` include lacked a `grid` module;
  M244 adds the matching `grid.rs` include and rebuilds its dist
  deterministically to 468851 B, sha256
  `214b1e0eab2d90e1e4071ca7d9cbd0f03768fc5d2f32d46b4d595a967b4713d6`).
  Previous M239 build: 1655589 B /
  `580754ae50852bc9f305f93571f994ec2081c12c95dc62f6db978db54e7d3715`
  (M229 layout kernel UST1 side-table consumer; the embedded pre-M229
  kernel rejected `air_layout_set_side_tables` UST1 streams with status 36,
  and the M229 merge added the `audit-ust1` edge to `audit-layout-kernel`
  in `Cargo.lock`); previous M234 build: 1596009 B /
  `3b1b445d2ba8dfae75f90a23e19f4c54eb02e57c52202f12fe1ebfb2a5405e7e`;
  previous M224 build: 1591946 B /
  `9a72c3e4bd5e2bec363e1031e1c0154f6cb04da5061390a004497bbeb6428d66`;
  previous M227 build: 1592061 B /
  `a72a401e2aba483d53f5e1eb87051141e5b9a780bf6ba12f07e01f52347c70e0`.
  The M224 rebuild carried the
  renumbered `audit-ust1` gridTracks mask and the current merged kernels
  (M209 layout zero-copy inputs, M210 render-plan abi-v2, M212 style
  zero-copy input, M214 svg adapter, M230 arena handoff registry). The M227
  rebuild carried M209 `audit-layout-kernel` zero-copy arena-borrowed
  layout inputs and M210 `audit-render-plan-kernel` abi-v2 shadows /
  backgroundLayers expansion (previous M195 build: 1585210 B /
  `4a937cbcddf02979a08ec1fcbd49369826b4461d765a7c9da5145448a94bc7a7`).
  The M195 rebuild followed M180
  (`audit-font-shaper` Font-slot arena input staging, 192752 B standalone,
  sha256 `69bf392e8e1dde3a933fab2eac68938f1039e29f2a4777e73fc4fd46f7785cc6`)
  and M182 (`audit-style-kernel` UST1 payload + feature gate, 615803 B
  standalone, sha256
  `bcdc24bacbdecda756e1a162d76074116522672a15ac9ebed69ef8d28a90fd6e`)
  changed the kernel rlibs, without changing any export name or count
  (previous M179 build: 1523719 B /
  `c326576b5fbdb1515fc6cd2c2810edc0246aae941b6876d20d72934b6fc2c843`,
  itself after M175/M176/M177 arena-backed input staging; M173 build:
  1516513 B /
  `c977ebad77d6d2db39ef3c4ecac667748f349d1744474b08b735951570dfccf0`;
  M156 build: 1510458 B /
  `688341291553b3ba0c4e237476a4679d1273a7249cdf460030260bff1fa7d673`;
  M116 build: 1498628 B /
  `087db090b399dc4b368be3c86f0be1c3a5ded6f58da604a28a1af5c3355cfd03`).
- Committed `dist/audit_core.wasm.br`: **478937 B**, sha256
  `90effde6f71741fdad5f20c89433e71c3964866c1cc19acd322a988f0f468b8f`
  (brotli quality 11 / lgwin 22 / generic, ratio 0.272 vs the 1760881 B
  raw wasm; the twin first committed in M173, refreshed by M179, refreshed
  by M195, refreshed by M227, refreshed by M224, refreshed by M234,
  refreshed by M239, refreshed by M244, refreshed by M251, refreshed by M257, refreshed by M261, refreshed by M267 and refreshed by M295 together with the wasm above;
  previous M267 twin: 469102 B / `61d3a09b…`; previous M261 twin: 469817 B / `b4d39954…`; previous M257 twin: 466548 B / `28870d22…`; previous M251 twin: 464285 B / `db4c3a50…`; previous M244 twin: 462449 B / `36c3c4bb…`; previous M239 twin: 449732 B /
  `32deb9e8a402a9b26009e3afc7bc51dd39d88ad0afc1371150a3e849e9d5a67d`;
  previous M234 twin: 436546 B /
  `8c45dc8111bd6a7499428c0808a131a24aab4220e18349eaffcc40d74239982b`;
  previous M224 twin: 434695 B /
  `bdb9a1411562d80f5e438f5640dbc663028f92adceee96738fca7db9b73d1356`),
  generated deterministically by
  `node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist/audit_core.wasm --out crates/audit-core/dist`
  (schema `audit-wasm-core-pack/1`; manifest
  `dist/wasm-core-pack.manifest.json` committed alongside). The twin
  decompresses byte-identically to `dist/audit_core.wasm`;
  `test/air-core-gate/core-dist-pin.test.mjs` pins it present +
  round-tripping in gate `auto` and `required` modes and re-validates
  the manifest. The twin carries no ABI surface of its own — it is a
  byte-level compressed copy of the wasm above.
- Size and sha256 are provenance only; no size budget is asserted by tests
  or scripts.
- **Historical Core ABI v2 artifact (M211, refreshed by M227, refreshed by M224, refreshed by M234, refreshed by M239, refreshed by M244, refreshed by M251, refreshed by M257, refreshed by M261, refreshed by M267, refreshed by M295, refreshed by M307, refreshed by M331, refreshed by M374, refreshed by M382), former `crates/audit-core/dist-v2/` (retired directory, deleted)**:
  - `dist-v2/audit_core.wasm`: **2357956 B**, sha256
    `c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`,
    0 imports, 1 memory, 159 exports = the 156 function exports of §10 +
    `memory` + `__data_end` + `__heap_base`; `air_core_abi_version() == 2`,
    `air_core_capabilities() == 0xffe`. Rebuilt deterministically by M382 via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`)
    together with `dist-v3`/`dist-v4` from the current merged kernels (M378
    render-plan S2f conic/repeating/unit-context slice with render abi-v6
    default-off in the core, dist 165900 B / sha256 `f3288340…`; style
    kernel unchanged since M369; style still 15 `air_style_*` under v2; the
    M307 `audit-anim-kernel/anim-v2` extension flags stay linked; render-plan
    still 52 `air_render_*` functions; export surface unchanged: 159 / 156 /
    ABI 2 / 0xffe; previous M374 build: 2358013 B, sha256
    `36d13b60350ad9bb538a64a0d7b2ea098148c007c5caf1cc325c7c0324a5e296`,
    rebuilt against the merged M346 render-plan KG-vis visibility slice +
    M369 style kernel W3.5 S4b StyleRecord v2 rev2 extras slots; previous
    M331 build: 2352248 B, sha256
    `d709ac6909c6aa804fea63f70449b09fd5b08792f9752835b5d46c13ef6ff54a`,
    rebuilt against the M309 style kernel). The previous M331 rebuild was via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `d709ac6909c6aa804fea63f70449b09fd5b08792f9752835b5d46c13ef6ff54a`)
    together with `dist-v3` from the merged kernels (M309 style
    kernel extras-only fail-closed + facade getters, existing outputs only,
    style still 15 `air_style_*` under v2; the M307
    `audit-anim-kernel/anim-v2` extension flags stay linked; render-plan
    still 52 `air_render_*` functions; export surface unchanged: 159 / 156 /
    ABI 2 / 0xffe; previous M307 build: 2349007 B, sha256
    `7853331eb99bbc17695595654c2ce5aa40bf5a381c64f196cc3572fd82063b4c`,
    which enabled `audit-anim-kernel/anim-v2` in `abi-v2`). The previous
    M295 rebuild was via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `51b91d5172ae213d2148aa63eb1d52d0da9a63ad5e6ebf307fba907f2ac0510d`,
    2338256 B) together with `dist`/`dist-v3` from the merged kernels
    (M271 layout text gaps, M272 style facade gap closure + fail-closed
    gridStyle alignment, M268 render-plan S2c text decorations/selection/
    ellipsis/text-gradient; render-plan still 52 `air_render_*` functions;
    export surface unchanged: 159 / 156 / ABI 2 / 0xffe; previous M267
    build: 2304056 B /
    `f27cdc9ad9d0c3b07fe2a19fcf2b2ac247c1d209ba9f18155be610ad2dc85c94`). The
    previous M267 rebuild was via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `f27cdc9ad9d0c3b07fe2a19fcf2b2ac247c1d209ba9f18155be610ad2dc85c94`)
    together with `dist`/`dist-v3` from the current merged kernels
    (M262 render-plan S2a mirror/halo/clip-shape attachment; render-plan
    still 52 `air_render_*` functions; export surface unchanged: 159 / 156 /
    ABI 2 / 0xffe). The
    previous M261 rebuild was via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `514cd0cc4baa47a07a8ecd97e43c3a93565832dc74c8d5b7037045bc23ded6dc`, 2303020 B)
    together with `dist`/`dist-v3` from the merged kernels
    (M258 render-plan pseudo-element slice; render-plan still 52
    `air_render_*`; export surface unchanged). The
    previous M257 rebuild was via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `9ca21802e70e79a4ba219bf11401fd11b050dfb3639775c2882b89af031e4e85`, 2293158 B)
    together with `dist`/`dist-v3` from the merged kernels
    (M252 style content/counters; `content-info` default off, style still 15
    `air_style_*`; export surface unchanged). The
    previous M251 rebuild was via
    `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
    (two fresh-target offline `--locked` builds byte-identical, both sha256
    `3ef816c909366bc73fad93c5ae70965af37aa83518fd33ca0a684c72f1bb6fda`, 2283360 B)
    together with `dist`/`dist-v3` from the current merged kernels
    (M241/M242/M243/M245/M247/M248; export surface unchanged). The previous
    M244 rebuild was deterministically via `build-wasm.mjs --abi 2
    --deterministic` (2278696 B, sha256
    `1ad647b431f93dadf61cd3eea990d0cafa0b9679eb33dabe92982a4f3afe0efc`)
    against M236 style (gridTracks + env() safe-area, 15 functions) / M229
    layout (UST1 side-table consumer, 40 functions) / M224 ust1 / M231
    render-plan (52 functions) / M213 font kernels — export surface
    unchanged (render-plan 52 / functions 156 / exports 159 as in M239);
    previous M239 build: 2197205 B /
    `2f8df939a339254f5fb309ff4253beab4ee750ad3246d18d0644b9160824fe20`;
    previous M234 build: 2177994 B /
    `874e370c2d87a3fccccc54b50ff6b6eb801252345355474e87db3df318b9eb3c`;
    previous M224 build: 2157087 B /
    `a11b901e24495affbdab75e2a1acb47a4f32885bd80265cfa2ade51882fccb78`;
    previous M227 build: 2157453 B /
    `71d65b2a9555fec0507220aa78b65cf038c3afce47a03f41bbb27b94f071bed3`;
    M211 build: 2147427 B /
    `6d25d0783375996d75f2a5ccbcd4a56a8791fb3b4e0ad4e791cc1c92195953fc`),
    linking `audit-hit-kernel` (`wasm-abi`), `audit-svg-kernel`
    (`wasm-abi` + `core-embed`), `audit-anim-kernel` (`wasm-abi`) and the
    layout / render-plan `abi-v2` features.
  - `dist-v2/audit_core.wasm.br`: **594810 B**, sha256
    `9a92615ee0febcacd9338386e159dce702cae00de974904fca9265695a0fbd3a`
    (brotli quality 11 / lgwin 22 / generic, ratio 0.2523 vs the 2357956 B
    raw wasm; previous M374 twin: 595823 B / `804da86b…`; previous M331 twin: 592735 B / `8f951ff2…`; previous M307 twin: 592104 B / `949a4c70…`; previous M295 twin: 589053 B / `0c187dd8…`; previous M267 twin: 580357 B / `e939188a…`; previous M261 twin: 578022 B / `1d16dd7d…`; previous M257 twin: 575349 B / `df3fb8fc…`; previous M251 twin: 572942 B / `b39208a3…`; previous M244 twin: 573037 B / `10e6a689…`; previous M239 twin: 558910 B /
    `3ade25dd81cf7f4610e9deb4a9752bfc810af0c5035be776c46e267c6e6ab11b`;
    previous M234 twin: 553761 B /
    `2a9759808cf5144560c81c75c091e8ab008d01de9cde7beb744c984f7a8610c5`;
    previous M224 twin: 548527 B /
    `02fdcc86933ad68c0e6d7f246e73098eb93fa043672dd9f5d7fc0bfbace2afe1`),
    generated deterministically by
    `node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v2/audit_core.wasm --out crates/audit-core/dist-v2`
    with committed manifest `dist-v2/wasm-core-pack.manifest.json` (schema
    `audit-wasm-core-pack/1`). The twin decompresses byte-identically to
    `dist-v2/audit_core.wasm`; `test/air-core-gate/core-v2-dist-pin.test.mjs`
    pins presence, round-trip in `auto` and `required` modes, the manifest,
    the live ABI probe and the CLI gates.
  - The former v1 artifact `dist/audit_core.wasm` (retired and deleted; the
    path now holds only the ABI 5 artifact; 1760881 B, sha256
    `82c23aceefa63877f19ab55e6b5261a67466921867f755e12c628632a4c376fc`)
    and its former twin `dist/audit_core.wasm.br` (478937 B, sha256
    `90effde6f71741fdad5f20c89433e71c3964866c1cc19acd322a988f0f468b8f`)
    were rebuilt together with the v2 and v3 artifacts by M295 and are
    unchanged by M307, M331, M374 and M382 (which only rebuilt the v2/v3/v4
    profiles; M267 previously at 1730941 B / `9206717d…` and 469102 B / `61d3a09b…`;
    M261 previously at 1730856 B / `519d0740…` and 469817 B / `b4d39954…`;
    M257 previously at 1722438 B / `133a6637…` and 466548 B / `28870d22…`;
    M251 previously at 1712640 B / `3ce31d8c…` and 464285 B / `db4c3a50…`;
    M244 previously at 1707811 B / `a75d7d16…` and 462449 B / `36c3c4bb…`;
    M239 previously at
    1655589 B / `580754ae…` and 2197205 B / `2f8df939…`; M234 at 1596009 B /
    `3b1b445d…` and 2177994 B / `874e370c…`; M224 at 1591946 B /
    `9a72c3e4…` and 2157087 B / `a11b901e…`; M227 at 1592061 B /
    `a72a401e…` and 2157453 B / `71d65b2a…`); the `abi-v2` Cargo feature
    stays default off, so the default build still produces 112 exports /
    ABI 1 / `0x7e` and the v2 build 159 exports / ABI 2 / `0xffe`.
- Byte determinism is verified for two fresh `CARGO_TARGET_DIR` offline
  `--locked` rebuilds of the same source tree at the same path. Builds from
  different source paths are not byte-identical (embedded source paths; see
  `.github/workflows/pr-gate.yml` M1406 note), so cross-path consumers verify
  the export surface and ABI behavior instead of a byte hash.
- Not yet implemented in this build: the JS loader (separate scope) and any
  browser/wx runtime wiring. All four v1 namespaces (and under feature
  `abi-v2` the three additional v2 namespaces) are linked and export their
  C ABI over the shared linear memory; loading behavior in browser or wx
  hosts is not proved by the Rust build or the static gate.

## 10. Core ABI v2 (Cargo feature `abi-v2`, default off; M199 §7, M211) — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

> **Retired ABI 1–4 (artifacts removed from tree; retained as historical note only).**
> The former Cargo feature `abi-v2` has been removed by M111 (its kernel slice
> features are pinned directly in `[dependencies]`), and the unified ABI v2
> `dist-v2/` wasm artifact has been removed and is not built or verified by
> `build-wasm.mjs` / `verify-wasm.mjs`.

Core ABI version 2 is a strictly additive profile selected at compile time
by Cargo feature `abi-v2` (default off; `default = []`). `ABI_VERSION` is
`2`, `air_core_abi_version()` returns `2`, and `air_core_capabilities()`
returns `0xffe`. The default build without the feature remains core ABI
version 1 (`112` exports, `0x7e`) exactly as specified in §1–§7. M307
enables `audit-anim-kernel/anim-v2` inside `abi-v2` (inherited by
`abi-v3`), so the linked `air_anim_sample` accepts flag bit2 (`ANC1`
context input) and bit3 (`ANM1` metadata output) without adding exports or
capability bits.

### 10.1 Cargo feature wiring

- `audit-layout-kernel/abi-v2`: enables the 6 additive CAP_TEXT exports.
- `audit-render-plan-kernel/abi-v2`: enables the 9 additive CAP_RENDER_EXT
  exports (7 Phase 4 side-table / clip-table / draw-map exports from
  M206/M210 plus the 2 M231 text-shadow output exports).
- `audit-hit-kernel/wasm-abi`: enables the 11 `air_hit_*` exports (the
  dependency is linked with `default-features = false` so the v1 build
  leaks zero `air_hit_*` symbols).
- `audit-svg-kernel/wasm-abi` + `audit-svg-kernel/core-embed`: enables the
  9 `air_svg_*` exports and the embedding surface (dependency linked with
  `default-features = false`).
- `audit-anim-kernel/wasm-abi`: enables the 12 `air_anim_*` exports
  (dependency linked with `default-features = false`).
- `audit-anim-kernel/anim-v2` (M307): enables the additive
  `air_anim_sample` flag bits 2 (`SAMPLE_FLAG_CONTEXT`, `ANC1` context
  table) and 3 (`SAMPLE_FLAG_METADATA`, `ANM1` metadata block) described in
  `crates/audit-anim-kernel/ABI.md`; adds no exports and no capability bit.

The namespace modules `src/hit.rs`, `src/svg.rs`, `src/anim.rs` re-export
each kernel's `core_embed` surface, pin the export-name lists below and call
the kernel `init` hook from `init_linked_namespaces` (reachable from both
core exports) so every C ABI export survives LTO and wasm section GC.

### 10.2 Union export count under `abi-v2` (156 functions)

| Namespace | Prefix | Exports | Capability bit | Source contract |
| --- | --- | --- | --- | --- |
| Core | `air_core_` | 2 | — | `crates/audit-core` (this document) |
| Layout | `air_layout_` | 40 (+6) | `0x02` + `0x80` (`CAP_TEXT`) | `crates/audit-layout-kernel/src/v2_abi.rs` (`abi-v2`) |
| Style | `air_style_` | 15 | `0x04` | `crates/audit-style-kernel/src/abi.rs` (ABI v1) |
| Render-plan | `air_render_` | 52 (+9) | `0x08` + `0x800` (`CAP_RENDER_EXT`) | `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`abi-v2`) |
| Font-shaper | `fs_` | 15 | `0x10` | `crates/audit-font-shaper/src/lib.rs` |
| Hit-test | `air_hit_` | 11 | `0x100` (`CAP_HIT_TEST`) | `crates/audit-hit-kernel/src/wasm_abi.rs` (namespace ABI 1) |
| SVG | `air_svg_` | 9 | `0x200` (`CAP_SVG`) | `crates/audit-svg-kernel/src/wasm_abi.rs` (namespace ABI 1) |
| Animation | `air_anim_` | 12 | `0x400` (`CAP_ANIM`) | `crates/audit-anim-kernel/src/wasm_abi.rs` (namespace ABI 1) |
| **Total** | | **156** | | 2 + 40 + 15 + 52 + 15 + 11 + 9 + 12 |

159 combined exports in the integrated v2 module = 156 functions +
`memory` + `__data_end` + `__heap_base` (the same three linker exports as
§1.1). The 52 render-plan exports are the 43 v1 exports plus 9 additive
`CAP_RENDER_EXT` exports: 7 Phase 4 side-table / clip-table / draw-map
exports (M206/M210) and the 2 M231 text-shadow output exports
(`air_render_text_shadow_count`, `air_render_text_shadow_ptr`). Export
names stay verbatim from the standalone crates; the v2 surface
is a strict superset of the 109 v1 functions.

### 10.3 Capability bitmask under `abi-v2` (`air_core_capabilities`)

| Bit | Mask | Constant | Meaning |
| --- | --- | --- | --- |
| 0 | `0x01` | reserved | RESERVED under core ABI version 2; must always be `0` |
| 1 | `0x02` | `CAP_LAYOUT` | Layout namespace (`air_layout_*`, 40 exports with `CAP_TEXT`) |
| 2 | `0x04` | `CAP_STYLE` | Style namespace (15 `air_style_*` exports) |
| 3 | `0x08` | `CAP_RENDER_PLAN` | Render-plan namespace (52 exports with `CAP_RENDER_EXT`) |
| 4 | `0x10` | `CAP_FONT` | Font-shaper namespace (15 `fs_*` exports) |
| 5 | `0x20` | `CAP_SHARED_MEMORY` | One shared linear memory (`memory`) |
| 6 | `0x40` | `CAP_ZERO_COPY_ARENA` | Zero-copy arena layout in use |
| 7 | `0x80` | `CAP_TEXT` | 6 additive layout text-output exports are linked |
| 8 | `0x100` | `CAP_HIT_TEST` | 11 `air_hit_*` exports are linked |
| 9 | `0x200` | `CAP_SVG` | 9 `air_svg_*` exports are linked |
| 10 | `0x400` | `CAP_ANIM` | 12 `air_anim_*` exports are linked |
| 11 | `0x800` | `CAP_RENDER_EXT` | 9 additive render-plan exports are linked (7 Phase 4 + 2 M231 text-shadow output exports) |
| 12..31 | — | reserved | Must be `0` under core ABI version 2 |

- Known mask (`KNOWN_CAPABILITIES`): `0xffe` (bits 1..11). Bit 0 is
  reserved; bits 12..31 are reserved and must be `0`.
- This build: `LINKED_CAPABILITIES == KNOWN_CAPABILITIES == 0xffe`.
- `NAMESPACE_CAPABILITIES` under v2 is `0x71e` (bits for layout, style,
  render-plan, font, hit-test, SVG and animation); `CAP_TEXT` and
  `CAP_RENDER_EXT` are additive feature bits on the layout / render-plan
  namespaces.

### 10.4 Namespace ABI versions under `abi-v2`

| Namespace | Version export | Value |
| --- | --- | --- |
| Core | `air_core_abi_version()` | `2` |
| Layout | `air_layout_abi_version()` | `2` |
| Style | `air_style_abi_version()` | `1` |
| Render-plan | `air_render_abi_version()` | `3` |
| Font-shaper | none | no version export among the 15 `fs_*` functions |
| Hit-test | `air_hit_abi_version()` | `1` |
| SVG | `air_svg_abi_version()` | `1` |
| Animation | `air_anim_abi_version()` | `1` |

### 10.5 Additive layout exports under `abi-v2` (6, `CAP_TEXT`)

Source: `crates/audit-layout-kernel/src/v2_abi.rs` (`--features abi-v2`).

- `air_layout_set_text_options(handle: u32, flags: u32) -> u32` — set session text options; unknown flag bits fail closed (`41`).
- `air_layout_glyphs_stride() -> u32` — `LayoutGlyphRow` byte stride (`64`).
- `air_layout_glyphs_count(handle: u32) -> u32` — glyph row count (`0` invalid handle / option off / no text).
- `air_layout_glyphs_ptr(handle: u32) -> *const u8` — glyph rows pointer (`count * 64` bytes); valid until the next mutating call or `memory.grow`.
- `air_layout_text_out_ptr(handle: u32) -> *const u8` — normalized visual UTF-8 text buffer pointer (null for invalid handle / empty buffer).
- `air_layout_text_out_len(handle: u32) -> u32` — normalized visual text buffer byte length (`0` none/invalid).

### 10.6 Additive render-plan exports under `abi-v2` (9, `CAP_RENDER_EXT`)

Source: `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`--features abi-v2`).

- `air_render_set_side_tables(handle: u32, ptr: *const u32, word_count: u32) -> u32` — stage a complete non-canonical UST1 v1 side-table stream; validates atomically and rejects canonical streams fail-closed.
- `air_render_clip_table_len(handle: u32) -> u32` — clip table float count (`width * height * 4`; `0` absent).
- `air_render_clip_table_ptr(handle: u32) -> *const f32` — clip table payload pointer (gate on `clip_table_len`).
- `air_render_clip_table_width(handle: u32) -> u32` — clip table texel width (`0` absent).
- `air_render_clip_table_height(handle: u32) -> u32` — clip table row count (`0` absent).
- `air_render_draw_item_count(handle: u32) -> u32` — drawable item count after composite-marker exclusion.
- `air_render_draw_items_ptr(handle: u32) -> *const u32` — draw index map (`draw_i -> source item row index`, length `draw_item_count`).
- `air_render_text_shadow_count(handle: u32) -> u32` — M231 text-shadow output row count; each row is 8 f32 words `[itemIndex, x, y, blur, r, g, b, a]` matching glyph `item.textShadow` layers (`0` none/invalid handle).
- `air_render_text_shadow_ptr(handle: u32) -> *const f32` — M231 text-shadow output table pointer (f32; gate on `air_render_text_shadow_count`; valid until the next mutating call on the session; null when `0`/invalid).

### 10.7 Hit-test namespace (11 functions, `CAP_HIT_TEST`, namespace ABI 1)

Source: `crates/audit-hit-kernel/src/wasm_abi.rs`,
`crates/audit-hit-kernel/ABI.md` (HIT1 blob layout and semantics). Status
codes: `0` OK, `1` invalid handle, `2` invalid argument, `3` no scene,
`4` non-finite point, `10..16` typed HIT1 decode/validation errors.

- `air_hit_abi_version() -> u32` — namespace ABI version, always `1`.
- `air_hit_session_new() -> u32` — allocate/reuse an opaque nonzero session handle (`0` on exhaustion).
- `air_hit_session_free(handle: u32) -> u32` — free a session (`0` ok, `1` invalid handle).
- `air_hit_input_ensure(bytes: u32) -> *mut u8` — per-namespace thread-local staging buffer pointer (64 MiB fail-closed cap, `null` above cap).
- `air_hit_set_scene(handle: u32, ptr: *const u32, word_count: u32) -> u32` — atomically copy/decode/validate a HIT1 blob; on failure previous scene/results stay.
- `air_hit_test(handle: u32, x: f32, y: f32, flags: u32) -> u32` — run the hit test (`flags` bit 0 = `collectAll`); returns typed status.
- `air_hit_hit_count(handle: u32) -> u32` — number of hit node rows from the last test.
- `air_hit_hits_ptr(handle: u32) -> *const u32` — hit node-row indices pointer (length `hit_count`; null when 0/invalid).
- `air_hit_path_count(handle: u32) -> u32` — node rows in the topmost hit's element ancestor path.
- `air_hit_path_ptr(handle: u32) -> *const u32` — path node-row indices pointer (`root..target`; null when 0/invalid).
- `air_hit_last_status(handle: u32) -> u32` — typed status of the last mutating call (`1` invalid handle).

### 10.8 SVG namespace (9 functions, `CAP_SVG`, namespace ABI 1)

Source: `crates/audit-svg-kernel/src/wasm_abi.rs`,
`crates/audit-svg-kernel/README.md`. Status codes: `0` OK, `1` bad handle,
`2` invalid argument, `3` bad pointer, `4` input not set, `100..123` typed
SVG1 decode errors, `200..203` option errors.

- `air_svg_abi_version() -> u32` — namespace ABI version, always `1`.
- `air_svg_session_new() -> u32` — create a session (1-based handle, `0` on failure).
- `air_svg_session_free(handle: u32) -> u32` — free a session (`0` ok, `1` bad handle).
- `air_svg_input_ensure(bytes: u32) -> *mut u8` — per-namespace staging buffer pointer (64 MiB fail-closed cap).
- `air_svg_set_input(handle: u32, ptr: *const u32, word_count: u32) -> u32` — atomically decode/validate an SVG1 snapshot word stream.
- `air_svg_serialize(handle: u32) -> u32` — run the standalone serializer (`0` ok, `4` no input).
- `air_svg_output_ptr(handle: u32) -> *const u8` — serialized UTF-8 markup pointer (null when empty/bad handle).
- `air_svg_output_len(handle: u32) -> u32` — output byte length (gate on len).
- `air_svg_last_status(handle: u32) -> u32` — typed status of the last call.

### 10.9 Animation namespace (12 functions, `CAP_ANIM`, namespace ABI 1)

Source: `crates/audit-anim-kernel/src/wasm_abi.rs`,
`crates/audit-anim-kernel/ABI.md`. Status codes: `0` OK, `1` invalid handle,
`2` invalid argument, `3` side tables not set, `4` invalid side tables,
`5` invalid keyframes, `6` invalid style rows.

- `air_anim_abi_version() -> u32` — namespace ABI version, always `1`.
- `air_anim_session_new() -> u32` — create a session (1-based handle, `0` on failure).
- `air_anim_session_free(handle: u32) -> u32` — free a session (`0` ok, `1` invalid handle).
- `air_anim_input_ensure(bytes: u32) -> *mut u8` — per-namespace staging buffer pointer (`0` on cap/allocation failure).
- `air_anim_set_side_tables(handle: u32, ptr: *const u32, word_count: u32) -> u32` — stage a non-canonical UST1 v1 side-table stream with `animations` rows.
- `air_anim_set_keyframes(handle: u32, ptr: *const u32, word_count: u32) -> u32` — stage a KEY1 keyframes blob.
- `air_anim_sample(handle: u32, time_ms: f64, styles_ptr: *const u32, style_word_count: u32, tree_ptr: *const u32, node_word_count: u32, flags: u32) -> u32` — sample animated/transition styles at `time_ms`.
- `air_anim_styles_ptr(handle: u32) -> *const u32` — sampled 128-word StyleRecord v2 rows pointer (`0` when empty/invalid).
- `air_anim_styles_count(handle: u32) -> u32` — sampled row count.
- `air_anim_side_tables_ptr(handle: u32) -> *const u32` — output UST1 words pointer (`0` when empty/invalid).
- `air_anim_side_tables_word_count(handle: u32) -> u32` — output UST1 word count (`0` when no override).
- `air_anim_last_status(handle: u32) -> u32` — status of the last mutating call (`1` invalid handle).

With `audit-anim-kernel/anim-v2` linked (M307, part of `abi-v2` and
inherited by `abi-v3`), `air_anim_sample` additionally accepts `flags` bit2
(`SAMPLE_FLAG_CONTEXT`: the node table is an `ANC1` context table with a
16-word header + AnimNodeRows + trailing 8-word pause entries) and bit3
(`SAMPLE_FLAG_METADATA`: an `ANM1` metadata block appended after the
`nodeCount * 128` sampled rows and discoverable at
`air_anim_styles_ptr + styles_count * 128` words). Bits 4..31 stay rejected
with status `2`; flags 0..3 keep their pre-M307 behaviour. Without flag
bit3 the output is exactly `nodeCount * 128` words. The full `ANC1`/`ANM1`
layouts, validation rules and semantics are specified in
`crates/audit-anim-kernel/ABI.md` ("Opt-in `anim-v2` extension"). The 12
export names, namespace ABI version `1` and `CAP_ANIM` (`0x400`) are
unchanged.

### 10.10 Shared-memory, lifetime and fail-closed rules

All v2 namespaces share the same single `memory` export and follow §1.5 and
§1.7: hosts must recreate typed-array views after any call that can grow
memory; zero-length inputs never dereference pointers; callers gate every
read on the matching count/length getter; handles are namespace-scoped
nonzero `u32`s (`0` invalid); invalid handles, null/misaligned pointers,
out-of-range lengths and protocol violations fail closed with typed status
codes. The hit, SVG and animation namespaces keep their own per-namespace
thread-local staging buffers and session tables (no `CoreArena` slot change).

### 10.11 Build, verification and v2 artifact — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

No unified ABI v2 artifact is committed, built, or verified anymore; the
former `dist-v2/` build/verify/pack commands are retired and removed. Use the
ABI 5 `dist` commands in §8 and §13.11. The historical v2 artifact record
follows (Retired ABI 1–4 — artifacts removed from tree; retained as historical note only):

Historical (formerly committed, now deleted) `dist-v2/audit_core.wasm` (M211, refreshed by M227, refreshed by
M224, refreshed by M234, refreshed by M239, refreshed by M244, refreshed by
M251, refreshed by M257, refreshed by M261, refreshed by M267, refreshed by
M295, refreshed by M307, refreshed by M331, refreshed by M374, refreshed by
M382): **2357956 B**, sha256
`c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`,
0 imports, 1 memory, 159 exports (156 functions + 3 linker exports),
`air_core_abi_version() == 2`, `air_core_capabilities() == 0xffe`;
deterministic two-build rebuild via `build-wasm.mjs --abi 2 --deterministic`
(both builds byte-identical, sha256
`c03c56d8fa73a823606e80fc5a8cbda38008c9fb55296876ec5ed1255f2afe7e`)
after M382 rebuilt `dist-v2`/`dist-v3`/`dist-v4` against the merged kernels
(M378 render-plan S2f conic/repeating/unit-context slice with render abi-v6
default-off in the core, dist 165900 B / sha256 `f3288340…`; style kernel
unchanged since M369; style still 15 `air_style_*` under v2; the M307
`audit-anim-kernel/anim-v2` extension flags stay linked; render-plan still
52 `air_render_*`; export surface unchanged: 159 / 156 / ABI 2 / `0xffe`;
previous M374 build: 2358013 B, sha256
`36d13b60350ad9bb538a64a0d7b2ea098148c007c5caf1cc325c7c0324a5e296`,
rebuilt against the merged M346 render-plan KG-vis visibility slice + M369
style kernel W3.5 S4b StyleRecord v2 rev2 extras slots; previous M331 build:
2352248 B, sha256
`d709ac6909c6aa804fea63f70449b09fd5b08792f9752835b5d46c13ef6ff54a`, rebuilt
against the merged M309 style kernel; previous M307 build: 2349007 B, sha256
`7853331eb99bbc17695595654c2ce5aa40bf5a381c64f196cc3572fd82063b4c`, which
enabled `audit-anim-kernel/anim-v2` in `abi-v2`; previous M295 build:
2338256 B, sha256
`51b91d5172ae213d2148aa63eb1d52d0da9a63ad5e6ebf307fba907f2ac0510d`,
rebuilt together with `dist`/`dist-v3` from the merged kernels:
M271 layout text gaps, M272 style facade gap closure + fail-closed
gridStyle alignment, M268 render-plan S2c text decorations/selection/
ellipsis/text-gradient; render-plan still 52 `air_render_*`; previous M267
build: 2304056 B, sha256
`f27cdc9ad9d0c3b07fe2a19fcf2b2ac247c1d209ba9f18155be610ad2dc85c94`).
`dist-v2/audit_core.wasm.br`: **594810 B**,
sha256 `9a92615ee0febcacd9338386e159dce702cae00de974904fca9265695a0fbd3a`
(brotli quality 11 / lgwin 22 / generic, ratio 0.2523), with manifest
`dist-v2/wasm-core-pack.manifest.json` (schema `audit-wasm-core-pack/1`).
The committed v1 `dist/audit_core.wasm` (1760881 B, sha256
`82c23aceefa63877f19ab55e6b5261a67466921867f755e12c628632a4c376fc`) and its
twin (478937 B, sha256
`90effde6f71741fdad5f20c89433e71c3964866c1cc19acd322a988f0f468b8f`) were
rebuilt together with the v2 and v3 artifacts by M295 and are unchanged by
M307, M331, M374 and M382 (the v1 profile links no animation namespace; M331
only rebuilt the v2/v3 profiles against the M309 style kernel; M374 and M382
only rebuilt the v2/v3/v4 profiles; M267 previously at
1730941 B / `9206717d…` and 469102 B / `61d3a09b…`; M261 previously at
1730856 B / `519d0740…` and 469817 B / `b4d39954…`; M257 previously at
1722438 B / `133a6637…` and 466548 B / `28870d22…`; M251 previously at
1712640 B / `3ce31d8c…` and 464285 B / `db4c3a50…`; M244 previously at
1707811 B / `a75d7d16…` and 462449 B / `36c3c4bb…`; M236 style gridTracks +
env() safe-area kernel; style still 15 `air_style_*` functions; previous
M239: 1655589 B / `580754ae…`, 2197205 B / `2f8df939…`; previous M234:
1596009 B / `3b1b445d…`, 2177994 B / `874e370c…`; previous M224: 1591946 B
/ `9a72c3e4…`, 2157087 B / `a11b901e…`; previous M227: 1592061 B /
`a72a401e…`, 2157453 B / `71d65b2a…`): the default profile stays 112
exports / ABI 1 / `0x7e` and the v2 profile 159 exports / ABI 2 / `0xffe`.
Size and sha256 are provenance only; byte-identical rebuilds hold for the
same source path (cross-path builds embed source paths, see §9).

## 11. Core ABI v3 (Cargo feature `abi-v3`, default off; M251, M289) — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

> **Retired ABI 1–4 (artifacts removed from tree; retained as historical note only).**
> The former Cargo feature `abi-v3` has been removed by M111 (its kernel slice
> features are pinned directly in `[dependencies]`), and the unified ABI v3
> `dist-v3/` wasm artifact has been removed and is not built or verified by
> `build-wasm.mjs` / `verify-wasm.mjs`.

Core ABI version 3 is a strictly additive profile selected at compile time
by Cargo feature `abi-v3` (default off; `default = []`; `abi-v3` implies
`abi-v2`). `ABI_VERSION` is `3`, `air_core_abi_version()` returns `3`, and
`air_core_capabilities()` returns `0x1ffe` (bits 1..12). M289 enables the
style kernel's `content-info` feature inside `abi-v3`, adding the 3
`air_style_content_count`, `air_style_content_len` and
`air_style_content_ptr` exports as a tolerated optional additive group: the
base 172-function / 175-export surface stays valid and the full trio gives
175 functions / 178 exports. The v1 (§1–§9) and v2 (§10) contracts stay
authoritative for their profiles and their committed artifacts stay
byte-identical.

### 11.1 Cargo feature wiring

`crates/audit-core/Cargo.toml`:

```toml
abi-v3 = [
  "abi-v2",
  "audit-layout-kernel/abi-v3",
  "audit-render-plan-kernel/abi-v3",
  "audit-style-kernel/abi-v3",
  "audit-style-kernel/content-info",
]
```

`abi-v3` implies `abi-v2`, so the hit-test, SVG and animation namespaces
(including the M307 `audit-anim-kernel/anim-v2` extension flags) and the v2
layout/render-plan exports are linked as well. The kernel `abi-v3` and
`content-info` features are default off, so the standalone kernel artifacts
keep their default export surfaces (layout 34, style 15, render-plan 43).

### 11.2 Union export count under `abi-v3` (175 functions)

| Namespace | Prefix | Functions | Capability | Source |
| --- | --- | --- | --- | --- |
| Core | `air_core_` | 2 | — | `src/lib.rs` |
| Arena handoff registry | `air_arena_` | 7 (+7) | `0x1000` (`CAP_ARENA_HANDOFF`) | `src/arena_handoff.rs` |
| Layout | `air_layout_` | 44 (+4) | `0x02` + `0x80` (`CAP_TEXT`) | `crates/audit-layout-kernel/src/v2_abi.rs` (`abi-v3`) |
| Style | `air_style_` | 20 (+5) | `0x04` | `crates/audit-style-kernel/src/abi.rs` (`abi-v3` + `content-info`) |
| Render-plan | `air_render_` | 55 (+3) | `0x08` + `0x800` (`CAP_RENDER_EXT`) | `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`abi-v3`) |
| Font-shaper | `fs_` | 15 | `0x10` | `crates/audit-font-shaper/src/lib.rs` |
| Hit-test | `air_hit_` | 11 | `0x100` (`CAP_HIT_TEST`) | `crates/audit-hit-kernel/src/wasm_abi.rs` |
| SVG | `air_svg_` | 9 | `0x200` (`CAP_SVG`) | `crates/audit-svg-kernel/src/wasm_abi.rs` |
| Animation | `air_anim_` | 12 | `0x400` (`CAP_ANIM`) | `crates/audit-anim-kernel/src/wasm_abi.rs` |
| **Total** | | **175** | | 2 + 7 + 44 + 20 + 55 + 15 + 11 + 9 + 12 |

178 combined exports in the integrated v3 module = 175 functions +
`memory` + `__data_end` + `__heap_base`. The base v3 surface (172 functions
/ 175 exports) remains valid: the 3 style content-info exports are a
tolerated optional additive group (all 3 present or none; a partial trio
fails closed in the strict gates). The 19 additive v3 function exports are:

- arena handoff registry (7): `air_arena_handoff_abi_version`,
  `air_arena_segment_count`, `air_arena_segment_desc`,
  `air_arena_segment_ptr`, `air_arena_segment_validate`,
  `air_arena_segment_release`, `air_arena_segment_epoch`;
- layout (4): `air_layout_set_tree_from_segments`,
  `air_layout_set_side_tables_ust1_from_segment`,
  `air_layout_publish_segments`, `air_layout_segment_id`;
- style (5): `air_style_publish_segments`, `air_style_segment_id` (handoff)
  plus the optional content-info group `air_style_content_count`,
  `air_style_content_len`, `air_style_content_ptr` (see §11.12);
- render-plan (3): `air_render_set_styles_from_segment`,
  `air_render_set_side_tables_from_segment`,
  `air_render_set_tree_from_segments`.

### 11.3 Capability bitmask under `abi-v3` (`air_core_capabilities`)

| Bit | Mask | Constant | Meaning |
| --- | --- | --- | --- |
| 0 | `0x01` | reserved | RESERVED under core ABI version 3; must always be `0` |
| 1..11 | `0x02`..`0x800` | v2 bits | same as §10.3 (layout, style, render-plan, font, shared memory, zero-copy arena, `CAP_TEXT`, `CAP_HIT_TEST`, `CAP_SVG`, `CAP_ANIM`, `CAP_RENDER_EXT`) |
| 12 | `0x1000` | `CAP_ARENA_HANDOFF` | 7 `air_arena_*` registry exports + 9 kernel handoff segment exports are linked |
| 13..31 | — | reserved | Must be `0` under core ABI version 3 |

- Known mask (`KNOWN_CAPABILITIES`): `0x1ffe` (bits 1..12). Bit 0 is
  reserved; bits 13..31 are reserved and must be `0`.
- This build: `LINKED_CAPABILITIES == KNOWN_CAPABILITIES == 0x1ffe`.
- `NAMESPACE_CAPABILITIES` stays `0x71e` (layout, style, render-plan, font,
  hit-test, SVG, animation): `CAP_ARENA_HANDOFF` is a feature bit, not a
  namespace bit.

### 11.4 Namespace ABI versions under `abi-v3`

| Namespace | Version export | Value |
| --- | --- | --- |
| Core | `air_core_abi_version()` | `3` |
| Layout | `air_layout_abi_version()` | `2` |
| Style | `air_style_abi_version()` | `1` |
| Render-plan | `air_render_abi_version()` | `3` |
| Font-shaper | none | no version export among the 15 `fs_*` functions |
| Hit-test | `air_hit_abi_version()` | `1` |
| SVG | `air_svg_abi_version()` | `1` |
| Animation | `air_anim_abi_version()` | `1` |
| Arena handoff registry | `air_arena_handoff_abi_version()` | `1` |

### 11.5 Handoff registry namespace (7 functions, `CAP_ARENA_HANDOFF`)

Source: `crates/audit-core/src/arena_handoff.rs` over the thread-local
`audit_arena::handoff` registry (M230/M241). All seven exports operate on the
calling thread's registry; `wasm32-unknown-unknown` is single-threaded, so
every producer and consumer namespace shares one registry. Native Rust tests
must publish and resolve on the same thread (fresh threads start empty).

- `air_arena_handoff_abi_version() -> u32` — registry ABI version, always `1`.
- `air_arena_segment_count() -> u32` — number of live segments in the calling
  thread's registry.
- `air_arena_segment_desc(id: u32, out_ptr: *mut u32) -> u32` — write the
  32-byte `SegmentDesc` (`8 x LE u32`) of live segment `id` to `out_ptr`.
  `out_ptr` is validated first: null or `[out_ptr, out_ptr + 32)` outside
  the wasm32 linear memory returns `9` (`INVALID_ARGUMENT`); a non-4-byte
  aligned pointer returns `4` (`MISALIGNED`). Then `id` is looked up: an
  unknown, released or zero id returns `1` (`INVALID_ID`), stale segments
  return `5`/`6`. On any error `out_ptr` is never written. There is no
  dedicated staging export: hosts pass a 4-byte-aligned 32 B scratch
  pointer inside linear memory (for example from
  `air_render_input_ensure_capacity(8)`), noting that such a call resets
  that slot's cursor.
- `air_arena_segment_ptr(id: u32) -> *const u8` — raw pointer of live
  segment `id`; null for zero-length, invalid, stale or released segments.
- `air_arena_segment_validate(id: u32, kind: u32, expected_len: u32, align: u32) -> u32`
  — validate a live segment without borrowing its bytes; returns `0` or a
  `SegmentError` code (check order: id/staleness, kind, expected length,
  alignment).
- `air_arena_segment_release(id: u32) -> u32` — release a live segment
  (single-use); returns `0` or a `SegmentError` code (a second release
  returns `1` `INVALID_ID`; stale entries return `5`/`6`).
- `air_arena_segment_epoch() -> u32` — current registry epoch (`0` on a
  fresh thread; bumped by every state-changing publish, release or
  invalidation).

`SegmentDesc` byte layout (32 B, `repr(C)`, align 4; `8 x LE u32`):

| Offset | Field | Meaning |
| --- | --- | --- |
| 0 | `id` | 1-based monotonic segment id (never reused; `0` invalid) |
| 4 | `kind` | segment kind (`STYLE_ROWS`..`LAYOUT_CHILDREN`, see §11.6) |
| 8 | `slot` | producer slot (`0` Font, `1` Style, `2` Layout, `3` Render) |
| 12 | `owner_handle` | producer session handle (`0` only for the font engine) |
| 16 | `owner_generation` | producer output/session generation |
| 20 | `ptr` | linear-memory byte offset (`0` when `len == 0`) |
| 24 | `len` | segment length in bytes (`0` allowed) |
| 28 | `align` | declared element alignment in `1..=64`, power of two |

`SegmentError` codes (`0..=10`):

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | `OK` | success |
| 1 | `INVALID_ID` | unknown, zero, released or out-of-thread segment id |
| 2 | `KIND_MISMATCH` | requested kind does not match the descriptor |
| 3 | `LEN_MISMATCH` | requested expected length does not match `len` |
| 4 | `MISALIGNED` | bad alignment or pointer not aligned as declared |
| 5 | `STALE_GENERATION` | segment superseded or invalidated by its owner |
| 6 | `STALE_EPOCH` | segment invalidated with its slot |
| 7 | `TABLE_FULL_OR_OOM` | 64-entry table full, id exhausted or OOM |
| 8 | `INVALID_OWNER` | owner namespace or handle invalid for the slot |
| 9 | `INVALID_ARGUMENT` | invalid argument (kind, length/pointer, out_ptr) |
| 10 | `UNSUPPORTED` | reserved by the Stage 5 ABI plan |

### 11.6 Segment kinds

| Kind | Name | Producer | Row size / payload | Declared align |
| --- | --- | --- | --- | --- |
| 1 | `STYLE_ROWS` | style | 128-word rows (512 B) | 4 |
| 2 | `STYLE_UST1` | style | non-canonical UST1 v1 side-table words | 4 |
| 3 | `LAYOUT_ROWS` | layout | `RichOutputRow` 136 B rows | 8 |
| 4 | `LAYOUT_LINES` | layout | `RichLineRow` 40 B rows | 4 |
| 5 | `LAYOUT_GLYPHS` | layout | `LayoutGlyphRow` 64 B rows | 8 |
| 6 | `LAYOUT_TEXT_OUT` | layout | normalized visual UTF-8 bytes | 1 |
| 7 | `FONT_ADVANCES` | font | f32 advance words | 4 |
| 8 | `LAYOUT_STICKY` | layout | 64 B rows | 4 |
| 9 | `LAYOUT_PSEUDO` | layout | 12 B rows | 4 |
| 10 | `LAYOUT_CLIP_WORDS` | layout | u32 words | 4 |
| 11 | `LAYOUT_TREE_LINKS` | layout | 12 u32 = 48 B render node rows | 4 |
| 12 | `LAYOUT_CHILDREN` | layout | u32 children CSR | 4 |

Empty buffers are published with a null pointer and length `0`; zero-length
segments never dereference `ptr`.

### 11.7 Layout handoff exports under `abi-v3` (4, `CAP_ARENA_HANDOFF`)

Source: `crates/audit-layout-kernel/src/v2_abi.rs` (`--features abi-v3`).
Handoff errors map to status `44 + SegmentError::code()` (`45..=54`; the
`V2_ABI_ERR_HANDOFF_BASE` constant is `44`); an invalid handle returns `32`,
publish with no relayout output yet returns `33` (`SESSION_NOT_READY`).

- `air_layout_set_tree_from_segments(handle: u32, header_ptr: *const u32, parent_index: *const i32, style_id: *const u32, flags: *const u32, text_run_id: *const u32, intrinsic_w: *const f32, intrinsic_h: *const f32, col_span: *const u16, row_span: *const u16, external_node_id: *const u32, style_segment_id: u32) -> u32`
  — stage the node tree from the Layout slot staging window as in
  `air_layout_set_tree`, but read the `style_count * 512` B style rows from
  the `STYLE_ROWS` (kind 1) segment `style_segment_id` instead of the
  staged flat-style buffer.
- `air_layout_set_side_tables_ust1_from_segment(handle: u32, segment_id: u32) -> u32`
  — stage a non-canonical UST1 v1 side-table stream from the `STYLE_UST1`
  (kind 2) segment `segment_id` (malformed records fail closed with `36`,
  keeping the previous side tables).
- `air_layout_publish_segments(handle: u32) -> u32` — publish the session's
  9 output segments atomically under `(Layout, handle, output_generation)`:
  `LAYOUT_ROWS` (3), `LAYOUT_LINES` (4), `LAYOUT_GLYPHS` (5),
  `LAYOUT_TEXT_OUT` (6), `LAYOUT_STICKY` (8), `LAYOUT_PSEUDO` (9),
  `LAYOUT_CLIP_WORDS` (10), `LAYOUT_TREE_LINKS` (11) and `LAYOUT_CHILDREN`
  (12). Empty buffers publish null pointers with length `0`.
- `air_layout_segment_id(handle: u32, kind: u32) -> u32` — current live
  segment id for `handle` and `kind` (`3..=6`, `8..=12`); `0` when none was
  published, the stored segment is stale/released/not owned by this handle,
  or the handle/kind is invalid.

### 11.8 Style handoff exports under `abi-v3` (2, `CAP_ARENA_HANDOFF`)

Source: `crates/audit-style-kernel/src/abi.rs` (`--features abi-v3`).
Handoff errors map to status `31 + SegmentError::code()` (`31..=41`; the
`STATUS_HANDOFF_ERROR_BASE` constant is `31`); an invalid handle returns
`10`, publish before a successful resolve returns `22`
(`STATUS_OUTPUT_NOT_RESOLVED`).

- `air_style_publish_segments(handle: u32) -> u32` — publish the session's
  `STYLE_ROWS` (kind 1, `node_count * 512` B, align 4) and `STYLE_UST1`
  (kind 2, align 4) segments under `(Style, handle, output_generation)`.
  Empty buffers publish null pointers with length `0`. If the second publish
  fails, every live segment of this owner is invalidated and the stored ids
  are cleared (fail-closed).
- `air_style_segment_id(handle: u32, kind: u32) -> u32` — current live
  segment id for `kind` `1` (`STYLE_ROWS`) or `2` (`STYLE_UST1`); `0` when
  none/stale/released/invalid.

### 11.9 Render-plan handoff exports under `abi-v3` (3, `CAP_ARENA_HANDOFF`)

Source: `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`--features
abi-v3`). Handoff failures return `STATUS_PROTOCOL_ERROR` (`2`) and set the
protocol error string to `handoff-invalid-id`, `handoff-kind`,
`handoff-len`, `handoff-misaligned`, `handoff-stale`, `handoff-capacity`,
`handoff-owner`, `handoff-argument` or `handoff-unsupported`; an invalid
handle returns `1` (`STATUS_INVALID_HANDLE`). Failed calls leave session
state unchanged.

- `air_render_set_styles_from_segment(handle: u32, segment_id: u32) -> u32`
  — copy the `STYLE_ROWS` (kind 1) segment rows into the session style table
  in one copy.
- `air_render_set_side_tables_from_segment(handle: u32, segment_id: u32) -> u32`
  — copy the non-canonical UST1 v1 side-table stream from the `STYLE_UST1`
  (kind 2) segment; canonical/empty streams fail closed.
- `air_render_set_tree_from_segments(handle: u32, nodes_segment_id: u32, children_segment_id: u32) -> u32`
  — copy the render node rows from the `LAYOUT_TREE_LINKS` (kind 11)
  segment and the children CSR from the `LAYOUT_CHILDREN` (kind 12) segment.

### 11.10 Shared-memory, lifetime and fail-closed rules

All v3 namespaces share the single `memory` export and follow §1.5, §1.7
and §10.10. Handoff segments point at producer session-owned heap buffers
inside the same linear memory: producers invalidate their live segments
before mutating or freeing outputs, and consumers copy the borrowed bytes
once inside the call. `release` is single-use; stale or released ids report
`1`/`5`/`6` and never dereference memory. Segment ids are thread-local; the
`wasm32-unknown-unknown` module is single-threaded so producers and
consumers share one registry. Zero-length segments use a null pointer and
length `0` and never dereference `ptr`.

### 11.11 Build, verification and v3 artifact — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

No unified ABI v3 artifact is committed, built, or verified anymore; the
former `dist-v3/` build/verify/pack commands are retired and removed. Use the
ABI 5 `dist` commands in §8 and §13.11. The historical v3 artifact record
follows (Retired ABI 1–4 — artifacts removed from tree; retained as historical note only):

Historical (formerly committed, now deleted) `dist-v3/audit_core.wasm` (M251, refreshed by M257, refreshed by M261, refreshed by M267, refreshed by M289, refreshed by M295, refreshed by M307, refreshed by M331, refreshed by M374, refreshed by M382): **2403805 B**, sha256
`02d1b9f1661965dd65f2f15b08c852a2d86f0c6bc54c29ae4cc29e11a8f3ec1d`, 0 imports, 1 memory, 178 exports (175 functions + 3 linker
exports), `air_core_abi_version() == 3`, `air_core_capabilities() ==
0x1ffe`; deterministic two-build rebuild via `build-wasm.mjs --abi 3
--deterministic` (both builds byte-identical, sha256
`02d1b9f1661965dd65f2f15b08c852a2d86f0c6bc54c29ae4cc29e11a8f3ec1d`)
after M382 rebuilt `dist-v2`/`dist-v3`/`dist-v4` against the merged kernels
(M378 render-plan S2f conic/repeating/unit-context slice with render abi-v6
default-off in the core, dist 165900 B / sha256 `f3288340…`; style kernel
unchanged since M369; the M307 `audit-anim-kernel/anim-v2` flag extension
stays linked; export surface unchanged: 178 = 175 functions / ABI 3 /
`0x1ffe`; `audit-style-kernel/content-info` enabled in `abi-v3`: style 20
`air_style_*` functions incl. the 3 optional content-info exports;
render-plan 55 `air_render_*` functions under `abi-v3`; previous M374 build:
2403862 B, sha256
`fbd4e19999d7608ed74838860469fbc658d367255d24ee015588fa5f607b7586`,
rebuilt against the merged M346 render-plan KG-vis visibility slice + M369
style kernel W3.5 S4b StyleRecord v2 rev2 extras slots; previous M331 build:
2397872 B, sha256
`de5f9f045fca43f1e07c382cf7e581bd2919061893d551010536a0b54fe1d939`, rebuilt
against the merged M309 style kernel; previous M307 build: 2394631 B, sha256
`2f1f3c8a41f81d2b9b00836ef5f12b589d404739bc524f92dc6439a4e7652e13`, which
enabled `audit-anim-kernel/anim-v2` in `abi-v2` (inherited by `abi-v3`);
previous M295 build: 2383881 B, sha256
`54f6bb56f400b9f7fd719a277db02bdb28405486753887cf4bd9e2098c28d474`,
rebuilt deterministically together with `dist`/`dist-v2` from the merged
kernels: M271 layout text gaps, M272 style facade gap closure +
fail-closed gridStyle alignment, M268 render-plan S2c text decorations/
selection/ellipsis/text-gradient).
`dist-v3/audit_core.wasm.br`:
**605172 B**, sha256 `6e62717c34b038901c14d3da51b9ed4134904e60f9ecdc951913eb19b52decff` (brotli quality 11 / lgwin 22
/ generic, ratio 0.2518), with manifest
`dist-v3/wasm-core-pack.manifest.json` (schema
`audit-wasm-core-pack/1`). Previous M374 twin: 606296 B / sha256
`92e480c4d3bbb5644b6ac1db6761d482480e9c98e544df8e24b15e672aa59766`.
Previous M331 twin: 603194 B / sha256
`4f8af4b363a2b9c74b459343ace84cba387fe2c2ea24b90abb9e7c828fa00523`.
Previous M307 twin: 602815 B / sha256
`182b031d90dc18bf02e82afbb56d8721b01e4105e5dca9af7a25da7c62b83862`.
Previous M295 twin: 599633 B / sha256
`64765230aca5fdf68d87264ffb14755203b0b84718fee4a0871801b80a661fa5`.
Previous M289 build: 2349561 B / sha256
`2ab359ec7c80425327aab2b6cabce429c211467a15e5ebabc26ed69dbca2e6d5`
(twin 589652 B / `5a99cf828723844b4f9e48534b4ca0a8a643d65cbe350821cb606b7f1dd8a97c`).
Previous M267 build: 2326951 B / sha256
`08e479625079879b3a1414debc7ed0f6fccea2fc8e9e543b7992b7ad7a8bddc4`
(twin 586232 B / `17eb4d0f4af15e6857e474c2c61145f9068ddcc2374651075de56a944d236bce`).
Previous M261 build: 2325915 B / sha256
`de95392e55c23580aa7278277f5197c2547439abf2b4af6069eccdc7ecfd9567`
(twin 584113 B / `c9ff5713735bb2363fab072374c4d8eb4c7d1ca77cc2992dcb25d8d0ce613495`).
Previous M257 build: 2315944 B / sha256
`c0c563ebe2697ac431b8aea127500ec50938551ce9a096402a368c1055fed132`
(twin 581686 B / `0e6578f9597e4cfa5786ad669c2dd3e9105eac3eb2c001779859e3bb0ea5062a`).
Previous M251 build: 2306129 B / sha256
`ca754a9ac5caca0486de95e318cc7c6c9bfd7c117ed8e6940214ba01a7305c97`
(twin 578777 B / `76baa2a3ca65b5978407ae8b73b2db0fd7086054f4d09f410e4450ac37e60c9d`).
Size and sha256 are provenance only; tests gate
the export surface, ABI probe, brotli round-trip and manifest.

### 11.12 Style content-info exports under `abi-v3` (3, optional additive group; M252/M289)

Source: `crates/audit-style-kernel/src/abi.rs` (`--features content-info`,
enabled inside the core `abi-v3` profile by M289). The 3 exports read the
per-node `SCT1` v1 content table produced by `air_style_resolve` (ContentInfo
kind / raw / text / unsupported codes; see `crates/audit-style-kernel/README.md`).
They are an optional additive group in the strict core gates: a v3 artifact
exports either none of them (base 172 functions / 175 exports) or all three
(175 functions / 178 exports); a partial trio fails closed. Capability mask
stays `0x1ffe` (no new bit). An invalid handle returns `0` from all three;
before a successful resolve the count and length are `0` and the pointer is
`0`.

- `air_style_content_count(handle: u32) -> u32` — number of `SCT1` content
  rows (equals `air_style_node_count(handle)` after a successful resolve).
- `air_style_content_ptr(handle: u32) -> u32` — linear-memory pointer to the
  session-owned `SCT1` v1 table (header + UTF-8 string pool + 16-byte
  per-node rows); `0` before resolve or for a bad handle; valid until the
  next mutating call (`register_rules`, `set_tree`, `resolve`,
  `session_free`).
- `air_style_content_len(handle: u32) -> u32` — byte length of the `SCT1`
  table; `0` before resolve or for a bad handle.

## 12. Core ABI v4 (Cargo feature `abi-v4`, default off; M367, M348 survey) — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

> **Retired ABI 1–4 (artifacts removed from tree; retained as historical note only).**
> The former Cargo feature `abi-v4` has been removed by M111 (its kernel slice
> features are pinned directly in `[dependencies]`), and the unified ABI v4
> `dist-v4/` wasm artifact has been removed and is not built or verified by
> `build-wasm.mjs` / `verify-wasm.mjs`.

Core ABI version 4 is a strictly additive profile selected at compile time
by Cargo feature `abi-v4` (default off; `default = []`; `abi-v4` implies
`abi-v3`). It is ONE aggregated profile that enables the render-plan kernel's
`abi-v5` feature (which implies render `abi-v4` -> `abi-v3` -> `abi-v2`),
bringing the 13 S2e filters/groups exports (M297) and the 5 S2d
resources/image-item exports (M335) into the unified core. `ABI_VERSION` is
`4`, `air_core_abi_version()` returns `4`, and `air_core_capabilities()`
returns `0x7ffe`. The v1 (§1–§9), v2 (§10) and v3 (§11) contracts stay
authoritative for their profiles and their committed artifacts stay
byte-identical.

### 12.1 Cargo feature wiring

`crates/audit-core/Cargo.toml`:

```toml
abi-v4 = [
  "abi-v3",
  "audit-render-plan-kernel/abi-v5",
]
```

`abi-v4` implies `abi-v3`, so the 7 `air_arena_*` handoff registry exports,
the kernel handoff segment exports, the 3 style content-info exports and the
v2 namespaces (hit-test, SVG, animation with the `anim-v2` extension flags)
are linked as well. The render kernel's `abi-v5 = ["abi-v4"]` /
`abi-v4 = ["abi-v3"]` chain enables the 18 aggregated render exports on top
of the 55 v3 `air_render_*` functions (73 total). `air_render_abi_version()`
stays `3`; the render kernel's `abi-v4`/`abi-v5` features are additive
exports under render ABI 3 and add no new render namespace ABI version.

### 12.2 Union export count under `abi-v4` (193 functions)

| Namespace | Prefix | Functions | Capability | Source |
| --- | --- | --- | --- | --- |
| Core | `air_core_` | 2 | — | `src/lib.rs` |
| Arena handoff registry | `air_arena_` | 7 | `0x1000` (`CAP_ARENA_HANDOFF`) | `src/arena_handoff.rs` |
| Layout | `air_layout_` | 44 | `0x02` + `0x80` (`CAP_TEXT`) | `crates/audit-layout-kernel/src/v2_abi.rs` (`abi-v3`) |
| Style | `air_style_` | 20 | `0x04` | `crates/audit-style-kernel/src/abi.rs` (`abi-v3` + `content-info`, required) |
| Render-plan | `air_render_` | 73 | `0x08` + `0x800` (`CAP_RENDER_EXT`) + `0x2000` (`CAP_RENDER_FILTERS_GROUPS`) + `0x4000` (`CAP_RENDER_RESOURCES`) | `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`abi-v5`) |
| Font-shaper | `fs_` | 15 | `0x10` | `crates/audit-font-shaper/src/lib.rs` |
| Hit-test | `air_hit_` | 11 | `0x100` (`CAP_HIT_TEST`) | `crates/audit-hit-kernel/src/wasm_abi.rs` |
| SVG | `air_svg_` | 9 | `0x200` (`CAP_SVG`) | `crates/audit-svg-kernel/src/wasm_abi.rs` |
| Animation | `air_anim_` | 12 | `0x400` (`CAP_ANIM`) | `crates/audit-anim-kernel/src/wasm_abi.rs` |
| **Total** | | **193** | | 2 + 7 + 44 + 20 + 73 + 15 + 11 + 9 + 12 |

196 combined exports in the integrated v4 module = 193 functions +
`memory` + `__data_end` + `__heap_base`. This is an exact single surface:
the 3 style content-info exports (`air_style_content_count`,
`air_style_content_len`, `air_style_content_ptr`) are required (no optional
group), and the 18 additive render exports are:

- S2e filters/groups (13, render `abi-v4`, M297): `air_render_set_blend`,
  the group table trio `air_render_group_count`, `air_render_group_ptr`,
  `air_render_group_stride_floats`, and the 9 filter-state descriptor table
  exports `air_render_filter_state_count`, `air_render_filter_state_ptr`,
  `air_render_filter_state_stride_floats`, `air_render_filter_step_count`,
  `air_render_filter_step_ptr`, `air_render_filter_step_stride_floats`,
  `air_render_filter_function_count`, `air_render_filter_function_ptr`,
  `air_render_filter_function_stride_floats`;
- S2d resources/image-item (5, render `abi-v5`, M335):
  `air_render_resource_stride_u32`, `air_render_set_resources`,
  `air_render_image_item_count`, `air_render_image_item_ptr`,
  `air_render_image_item_stride_floats`.

### 12.3 Capability bitmask under `abi-v4` (`air_core_capabilities`)

| Bit | Mask | Constant | Meaning |
| --- | --- | --- | --- |
| 0 | `0x01` | reserved | RESERVED under core ABI version 4; must always be `0` |
| 1..12 | `0x02`..`0x1000` | v2/v3 bits | same as §10.3 and §11.3 (layout, style, render-plan, font, shared memory, zero-copy arena, `CAP_TEXT`, `CAP_HIT_TEST`, `CAP_SVG`, `CAP_ANIM`, `CAP_RENDER_EXT`, `CAP_ARENA_HANDOFF`) |
| 13 | `0x2000` | `CAP_RENDER_FILTERS_GROUPS` | 13 S2e render filters/groups exports are linked |
| 14 | `0x4000` | `CAP_RENDER_RESOURCES` | 5 S2d render resources/image-item exports are linked |
| 15..31 | — | reserved | Must be `0` under core ABI version 4 |

- Known mask (`KNOWN_CAPABILITIES`): `0x7ffe` (bits 1..14). Bit 0 is
  reserved; bits 15..31 are reserved and must be `0`.
- This build: `LINKED_CAPABILITIES == KNOWN_CAPABILITIES == 0x7ffe`.
- `NAMESPACE_CAPABILITIES` stays `0x71e` (layout, style, render-plan, font,
  hit-test, SVG, animation): `CAP_ARENA_HANDOFF`,
  `CAP_RENDER_FILTERS_GROUPS` and `CAP_RENDER_RESOURCES` are feature bits,
  not namespace bits.

### 12.4 Namespace ABI versions under `abi-v4`

| Namespace | Version export | Value |
| --- | --- | --- |
| Core | `air_core_abi_version()` | `4` |
| Layout | `air_layout_abi_version()` | `2` |
| Style | `air_style_abi_version()` | `1` |
| Render-plan | `air_render_abi_version()` | `3` |
| Font-shaper | none | no version export among the 15 `fs_*` functions |
| Hit-test | `air_hit_abi_version()` | `1` |
| SVG | `air_svg_abi_version()` | `1` |
| Animation | `air_anim_abi_version()` | `1` |
| Arena handoff registry | `air_arena_handoff_abi_version()` | `1` |

### 12.5 Additive render-plan exports under `abi-v4` (18)

Source: `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`--features
abi-v5`, which implies `abi-v4`); the full S2e / S2d contracts (input row
layouts, protocol error codes, role codes 11/12 and 13/14/15, item row stride
72 f32, word 119 images row) are documented in
`crates/audit-render-plan-kernel/ABI.md` ("ABI v4 — S2e filters / groups"
and "ABI v5 — S2d images / SVG / object-fit / background url layers"). The
18 exports below are additive over the 55 v3 `air_render_*` functions; the
render namespace ABI version stays `3`.

- `air_render_set_blend(handle: u32, ptr: *const u32, row_count: u32) -> u32` — stage per-node-row `[blendCode, isolationCode]` blend rows (stride 2 u32 words); `row_count` must be 0 or the current tree node row count; out-of-range codes fail closed.
- `air_render_group_count(handle: u32) -> u32` — group table row count (`0` when no group boundary was emitted).
- `air_render_group_ptr(handle: u32) -> *const f32` — group table payload pointer (gate on `air_render_group_count`; null when empty/invalid).
- `air_render_group_stride_floats() -> u32` — group table row stride in f32 words (`12`).
- `air_render_filter_state_count(handle: u32) -> u32` — filter-state descriptor table row count (`8` f32 words per row).
- `air_render_filter_state_ptr(handle: u32) -> *const f32` — filter-state descriptor table payload pointer (gate on `air_render_filter_state_count`).
- `air_render_filter_state_stride_floats() -> u32` — filter-state descriptor row stride in f32 words (`8`).
- `air_render_filter_step_count(handle: u32) -> u32` — filter step table row count (`4` f32 words per row `[itemIndex, stepIndex, kind, value]`).
- `air_render_filter_step_ptr(handle: u32) -> *const f32` — filter step table payload pointer (gate on `air_render_filter_step_count`).
- `air_render_filter_step_stride_floats() -> u32` — filter step row stride in f32 words (`4`).
- `air_render_filter_function_count(handle: u32) -> u32` — filter function table row count (`12` f32 words per row).
- `air_render_filter_function_ptr(handle: u32) -> *const f32` — filter function table payload pointer (gate on `air_render_filter_function_count`).
- `air_render_filter_function_stride_floats() -> u32` — filter function row stride in f32 words (`12`).
- `air_render_resource_stride_u32() -> u32` — S2d resource input row stride in u32 words (`16`).
- `air_render_set_resources(handle: u32, ptr: *const u32, row_count: u32) -> u32` — stage S2d resource rows (16 u32 words each); `row_count = 0` clears; malformed rows fail closed with `STATUS_PROTOCOL_ERROR`.
- `air_render_image_item_count(handle: u32) -> u32` — image-item descriptor table row count (`12` f32 words per row).
- `air_render_image_item_ptr(handle: u32) -> *const f32` — image-item descriptor table payload pointer (gate on `air_render_image_item_count`).
- `air_render_image_item_stride_floats() -> u32` — image-item descriptor row stride in f32 words (`12`).

### 12.6 Shared-memory, lifetime and fail-closed rules

All v4 namespaces share the single `memory` export and follow §1.5, §1.7,
§10.10 and §11.10. The render v4/v5 tables follow the same pointer/count
lifetime rules as the existing render outputs: gate every read on the matching
count getter, recreate typed-array views after any call that can grow memory,
and treat invalid handles as returning `0` / null without trapping.

### 12.7 Build, verification and v4 artifact — Retired ABI 1–4 (artifacts removed from tree; retained as historical note only)

No unified ABI v4 artifact is committed, built, or verified anymore; the
former `dist-v4/` build/verify/pack commands are retired and removed. Use the
ABI 5 `dist` commands in §8 and §13.11. The historical v4 artifact record
follows (Retired ABI 1–4 — artifacts removed from tree; retained as historical note only):

Historical (formerly committed, now deleted) `dist-v4/audit_core.wasm` (M367, refreshed by M374, refreshed by M382): **2438594 B**, sha256
`a56aab428fdff99a46fd34f33acdfe540d54b99d50d1a060dbfdc57026434242`, 0
imports, 1 memory, 196 exports (193 functions + 3 linker exports),
`air_core_abi_version() == 4`, `air_core_capabilities() == 0x7ffe`;
deterministic two-build rebuild via `build-wasm.mjs --abi 4
--deterministic` (both fresh-target offline `--locked` builds byte-identical,
both sha256
`a56aab428fdff99a46fd34f33acdfe540d54b99d50d1a060dbfdc57026434242`) against
the current merged kernels (M378 render-plan S2f conic/repeating/unit-context
slice with render abi-v6 default-off in the core, dist 165900 B / sha256
`f3288340…`; style kernel unchanged since M369; render 73 functions = 55 v3 +
13 S2e + 5 S2d; style 20 incl. the required content-info trio; previous M374
build: 2438651 B, sha256
`889a2e8df0b31df1f5be702058a0de8a0cf72ffbca68a55ca2258ac602d60e4d`,
rebuilt against the merged M346 render-plan KG-vis visibility slice + M369
style kernel W3.5 S4b StyleRecord v2 rev2 extras slots; previous M367 build:
2433006 B, sha256
`862eb0e4628ef5640c84f192cfc9c5c793cca8788fd83a4f66ec62aebd0f5d67`).
`dist-v4/audit_core.wasm.br`: **613023 B**,
sha256
`5aa1651539432958b3dc104990a2449e955e2dd5b04ce3337cc40974ad5299bd`
(brotli quality 11 / lgwin 22 / generic, ratio 0.2514), with manifest
`dist-v4/wasm-core-pack.manifest.json` (schema `audit-wasm-core-pack/1`).
Previous M374 twin: 614297 B / sha256
`9eed77e21681974545d208b6f9f81f474e47e4249389e3bd3de4f8096a041709`.
Previous M367 twin: 611149 B / sha256
`e76bc8d4a22b77b14d17a10beff418b770d52f99f4e31af70dedfaa78155d4b2`.
The former v1 (`dist/` as the retired v1 directory, 112 exports / ABI 1 /
`0x7e`) artifact was unchanged by M367, M374 and M382; the former v2
(`dist-v2/`, 159 exports / ABI 2 / `0xffe`) and v3 (`dist-v3/`, 178 exports /
ABI 3 / `0x1ffe`) artifacts were rebuilt by M382 (see §10.11 / §11.11). All
three former directories are retired and deleted. Size and sha256 are provenance
only; tests gate the export surface, ABI probe, brotli round-trip and
manifest.

## 13. Core ABI v5 — unified default build (M396, M439, M456, M518; M111 flattened core features)

Core ABI version 5 is the single unified build profile of this crate. The
former numeric core meta-features `abi-v2`, `abi-v3`, `abi-v4` and `abi-v5`
are retired: `crates/audit-core/Cargo.toml` declares `default = []` and no
core ABI features at all — the kernel slice feature closure is pinned
directly in the `[dependencies]` feature lists, so plain `cargo build` /
`cargo test` / `build-wasm.mjs` compile the exact unified surface below. It
enables every default-off kernel
feature slice: the render-plan kernel's `abi-v13` (implies render `abi-v12` ->
`abi-v11` -> `abi-v10` -> `abi-v9` -> `abi-v8` -> `abi-v7` -> `abi-v6` ->
`abi-v5` -> `abi-v4` -> `abi-v3` -> `abi-v2`), the layout kernel's
`abi-v2`, `abi-v3`, `text-layout-v1` (implies layout `abi-v2`), `sticky-v1`
and `math-expr-v1`, the style
kernel's `abi-v3`, `content-info`, `selector-parse`, `selector-query` (implies `selector-parse`),
`values-parse`, `values-parse-ext`, `inline-parse`, `inline-parse-ext`,
`clip-geometry-box`, `computed-extras` and `svg-paint`, the SVG kernel's `core-embed` and
`svg-query`, the animation kernel's `wasm-abi` and `anim-v2`, the hit-test
kernel's `wasm-abi`, and the font-shaper's `atlas-plan`. `ABI_VERSION` is `5`,
`air_core_abi_version()` returns `5`, and `air_core_capabilities()` returns
`0x7ffffffe`. The v1 (§1–§9), v2 (§10), v3 (§11) and v4 (§12) sections are
retained as historical namespace contract reference only.

### 13.1 Cargo feature wiring

`crates/audit-core/Cargo.toml` has no `abi-v2..abi-v5` features; the unified
kernel slice closure is pinned directly on the path dependencies:

```toml
[features]
default = []

[dependencies]
audit-anim-kernel = { path = "../audit-anim-kernel", default-features = false, features = ["wasm-abi", "anim-v2"] }
audit-arena = { path = "../audit-arena" }
audit-font-shaper = { path = "../audit-font-shaper", features = ["atlas-plan"] }
audit-hit-kernel = { path = "../audit-hit-kernel", default-features = false, features = ["wasm-abi"] }
audit-layout-kernel = { path = "../audit-layout-kernel", features = ["abi-v2", "abi-v3", "text-layout-v1", "sticky-v1", "math-expr-v1"] }
audit-render-plan-kernel = { path = "../audit-render-plan-kernel", features = ["abi-v2", "abi-v3", "abi-v4", "abi-v5", "abi-v6", "abi-v7", "abi-v8", "abi-v9", "abi-v10", "abi-v11", "abi-v12", "abi-v13"] }
audit-style-kernel = { path = "../audit-style-kernel", features = ["abi-v3", "content-info", "selector-parse", "selector-query", "values-parse", "values-parse-ext", "inline-parse", "inline-parse-ext", "clip-geometry-box", "computed-extras", "svg-paint"] }
audit-svg-kernel = { path = "../audit-svg-kernel", default-features = false, features = ["wasm-abi", "core-embed", "svg-query"] }
```

The resolved non-core package feature sets are identical to the former
meta-feature build, and the compiled wasm is byte-identical.

M545 deliberately does NOT enable the style kernel's probe-only feature
`clip-parse-box-probe` (it implies `clip-geometry-box`): the `#[no_mangle]`
test probe `air_style_clip_parse_box_kind` is therefore not compiled into the
linked core, and the dist surface drops it cleanly (the standalone
`dist-clip-geometry-box` artifact is built with `--features
clip-parse-box-probe` and keeps its original 21 exports including the probe).

The unified build links the hit-test, SVG and animation namespaces
(`audit-hit-kernel/wasm-abi`, `audit-svg-kernel/wasm-abi` + `core-embed` +
`svg-query`, `audit-anim-kernel/wasm-abi` + `anim-v2`), the handoff exports
(7 `air_arena_*` registry exports, kernel handoff segments, the 3 required
style content-info exports) and the render S2e/S2d exports (18). The
layout and font kernels' `core_embed` embedding surfaces were extended (M396)
to retain the additive `text-layout-v1` (5) and `atlas-plan` (3) exports;
M456 adds the layout kernel's `sticky-v1` (4) and the style kernel's
`selector-query` (5) features (the kernels' `core_embed` surfaces already
carried those tables); the style kernel's `core_embed` already retained its
`selector-parse` exports and the render kernel's `core_embed` already carried
its `abi-v9` / `abi-v10` tables (M415 / M424); M518 adds the render kernel's
`abi-v13` aggregation (its `core_embed` already carries the `abi-v11` /
`abi-v12` / `abi-v13` tables from M478 / M488 / M506) and the style kernel's
`values-parse` / `inline-parse` features (its `core_embed` already carries
the `VALUES_PARSE` / `INLINE_PARSE` tables from M489 / M501); M531 adds the
style kernel's `clip-geometry-box` feature (its `core_embed` already carries
the `CLIP_GEOMETRY_BOX` map table from M519, +2 exports folded under
`CAP_STYLE` with no new capability bit); M545 adds the style kernel's
`values-parse-ext` (9 M537 value-parser extension exports, folded under
`CAP_STYLE_VALUES_PARSE`) and `inline-parse-ext` (3
`air_style_inline_serialize_entries` / `_result_ptr` / `_result_len`
serialization exports, folded under
`CAP_STYLE_INLINE_PARSE`) features and drops the `clip-parse-box-probe` test
probe; M486 links the style kernel's `svg-paint` feature (3 SGP1 SVG paint
word-stream exports folded under `CAP_STYLE`, no new capability bit); the SVG
kernel's `core_embed::force_link_query` hook is invoked by `src/svg.rs`
unconditionally. Namespace ABI versions are unchanged:
`air_render_abi_version()` stays `3`, `air_layout_abi_version()` stays `2`,
`air_style_abi_version()` stays `1`, `air_svg_abi_version()` stays `1`; the
additive v5 slices carry their own slice version exports
(`air_layout_text_abi_version()`, `air_style_selector_abi_version()`,
`air_style_selector_query_abi_version()`, `air_style_value_abi_version()`,
`air_style_inline_abi_version()`, `air_style_svg_paint_abi_version()` and
`air_svg_query_abi_version()` all return `1`; `sticky-v1` has no version
export).

### 13.2 Union export count under the unified core (324 functions)

| Namespace | Prefix | Functions | Capability | Source |
| --- | --- | --- | --- | --- |
| Core | `air_core_` | 2 | — | `src/lib.rs` |
| Arena handoff registry | `air_arena_` | 7 | `0x1000` (`CAP_ARENA_HANDOFF`) | `src/arena_handoff.rs` |
| Layout | `air_layout_` | 54 | `0x02` + `0x80` (`CAP_TEXT`) + `0x40000` (`CAP_LAYOUT_TEXT`) + `0x1000000` (`CAP_LAYOUT_STICKY_V1`); the `math-expr-v1` `air_layout_set_math_expressions` export folds under `0x02` | `crates/audit-layout-kernel/src/v2_abi.rs` + `src/text_layout.rs` + `src/sticky_v1.rs` (`abi-v3` + `text-layout-v1` + `sticky-v1` + `math-expr-v1`) |
| Style | `air_style_` | 104 | `0x04` + `0x80000` (`CAP_STYLE_SELECTOR_PARSE`) + `0x2000000` (`CAP_STYLE_SELECTOR_QUERY`) + `0x20000000` (`CAP_STYLE_VALUES_PARSE`) + `0x40000000` (`CAP_STYLE_INLINE_PARSE`); the 2 clip-geometry-box map exports, the 8 M591 computed-extras (SCX1/SCR1) exports, the 24 M142 VALABI value-kernel exports and the 3 M486 svg-paint SGP1 exports fold under `0x04` / `0x20000000` | `crates/audit-style-kernel/src/abi.rs` (`abi-v3` + `content-info` + `selector-parse` + `selector-query` + `values-parse` + `values-parse-ext` + `inline-parse` + `inline-parse-ext` + `clip-geometry-box` + `computed-extras` + `svg-paint`) |
| Render-plan | `air_render_` | 101 | `0x08` + `0x800` (`CAP_RENDER_EXT`) + `0x2000` (`CAP_RENDER_FILTERS_GROUPS`) + `0x4000` (`CAP_RENDER_RESOURCES`) + `0x8000` (`CAP_RENDER_S2F_CONTEXT`) + `0x10000` (`CAP_RENDER_S2I_INSTANCE_RANGE`) + `0x20000` (`CAP_RENDER_GEOM_CLIP`) + `0x400000` (`CAP_RENDER_FILTER_MATRIX`) + `0x800000` (`CAP_RENDER_BG_GEOMETRY`) + `0x4000000` (`CAP_RENDER_FILTER_STEP_MATRIX`) + `0x8000000` (`CAP_RENDER_BG_CONIC`) + `0x10000000` (`CAP_RENDER_GROUP_BOUNDS`) | `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`abi-v13`) |
| Font-shaper | `fs_` | 18 | `0x10` + `0x200000` (`CAP_FONT_ATLAS_PLAN`) | `crates/audit-font-shaper/src/lib.rs` + `src/atlas_plan.rs` (`atlas-plan`) |
| Hit-test | `air_hit_` | 11 | `0x100` (`CAP_HIT_TEST`) | `crates/audit-hit-kernel/src/wasm_abi.rs` |
| SVG | `air_svg_` | 15 | `0x200` (`CAP_SVG`) + `0x100000` (`CAP_SVG_QUERY`) | `crates/audit-svg-kernel/src/wasm_abi.rs` (`svg-query`) |
| Animation | `air_anim_` | 12 | `0x400` (`CAP_ANIM`) | `crates/audit-anim-kernel/src/wasm_abi.rs` |
| **Total** | | **324** | | 2 + 7 + 54 + 104 + 101 + 18 + 11 + 15 + 12 |

325 combined exports in the integrated v5 module = 324 functions +
`memory` (0 global exports: `__data_end` / `__heap_base` are stripped by
COREB2). This is an exact single surface (no optional export group). The 131
additive v5 exports are:

- Layout `text-layout-v1` (5, M389): `air_layout_text_abi_version`,
  `air_layout_text_cluster_boundaries`, `air_layout_text_break_opportunities`,
  `air_layout_text_kinsoku_intervals`, `air_layout_text_measure`;
- Layout `sticky-v1` (4, M423): `air_layout_sticky_set_scroll`,
  `air_layout_sticky_disp_count`, `air_layout_sticky_disp_ptr`,
  `air_layout_sticky_disp_stride_u32`;
- Layout `math-expr-v1` (1, M591): `air_layout_set_math_expressions`;
- Style `computed-extras` (8, M591, folded under `CAP_STYLE`, no new
  capability bit): `air_style_extras_count`, `air_style_extras_ptr`,
  `air_style_extras_len`, `air_style_extras_stride_u32`,
  `air_style_custom_props_count`, `air_style_custom_props_ptr`,
  `air_style_custom_props_len`, `air_style_custom_props_stride_u32`;
- Style `selector-parse` (8, M392): `air_style_selector_abi_version`,
  `air_style_selector_parse`, `air_style_selector_program_ptr`,
  `air_style_selector_program_len`, `air_style_selector_error_code`,
  `air_style_selector_error_position`,
  `air_style_selector_error_message_ptr`,
  `air_style_selector_error_message_len`;
- Style `selector-query` (5, M432): `air_style_selector_query_abi_version`,
  `air_style_selector_query_program_ensure`, `air_style_selector_query`,
  `air_style_selector_query_result_count`,
  `air_style_selector_query_result_ptr`;
- Style `values-parse` (11, M489): `air_style_value_abi_version`,
  `air_style_value_parse_length`, `air_style_value_parse_color`,
  `air_style_value_parse_filter`, `air_style_value_parse_transform`,
  `air_style_value_result_ptr`, `air_style_value_result_count`,
  `air_style_value_result_stride`, `air_style_value_text_ptr`,
  `air_style_value_text_len`, `air_style_value_error_code`;
- Style `values-parse-ext` (9, M537, linked into core `abi-v5` by M545;
  folded under `CAP_STYLE_VALUES_PARSE` bit 29, no new capability bit):
  `air_style_value_parse_shadow_list`, `air_style_value_parse_font_style`,
  `air_style_value_parse_gradient`, `air_style_value_parse_object_position`,
  `air_style_value_parse_background_position`,
  `air_style_value_parse_background_size`, `air_style_value_parse_clip_path`,
  `air_style_value_parse_animation_shorthand`,
  `air_style_value_parse_transition_shorthand`;
- Style `values-parse-ext` VALABI (24, M142, folded under
  `CAP_STYLE_VALUES_PARSE` bit 29, no new capability bit):
  `air_style_value_evaluate_calc`, `air_style_value_resolve_length`,
  `air_style_value_resolve_vars`, `air_style_value_expand_shorthand`,
  `air_style_value_decompose_affine_percent_calc`,
  `air_style_value_parse_background_image_layers`,
  `air_style_value_parse_keyframes`, `air_style_value_resolve_clip_path`,
  `air_style_value_serialize_animation_shorthand`,
  `air_style_value_serialize_transition_shorthand`,
  `air_style_value_evaluate_timing_function`,
  `air_style_value_sample_animation_progress`,
  `air_style_value_is_valid_mix_blend_mode`,
  `air_style_value_is_valid_isolation`,
  `air_style_value_is_valid_text_decoration`,
  `air_style_value_normalize_grid_line`,
  `air_style_value_parse_alignment_keyword`,
  `air_style_value_parse_animation_longhands`,
  `air_style_value_parse_transition_longhands`,
  `air_style_value_parse_flex_basis`,
  `air_style_value_parse_font_variant_numeric`,
  `air_style_value_parse_css_content`,
  `air_style_value_parse_grid_auto_flow`,
  `air_style_value_parse_grid_track_list`;
- Style `inline-parse` (11, M501): `air_style_inline_abi_version`,
  `air_style_inline_parse_css_text`, `air_style_inline_set_property`,
  `air_style_inline_validate_longhand`, `air_style_inline_is_dynamic`,
  `air_style_inline_entry_count`, `air_style_inline_entry_stride_u32`,
  `air_style_inline_entry_ptr`, `air_style_inline_text_pool_ptr`,
  `air_style_inline_text_pool_len`, `air_style_inline_error_code`;
- Style `inline-parse-ext` (3, M537, linked into core `abi-v5` by M545;
  folded under `CAP_STYLE_INLINE_PARSE` bit 30, no new capability bit):
  `air_style_inline_serialize_entries`,
  `air_style_inline_serialize_result_ptr`,
  `air_style_inline_serialize_result_len`;
- Style `clip-geometry-box` (2, M514/M519, linked into core `abi-v5` by M531;
  folded under `CAP_STYLE`, no new capability bit):
  `air_style_clip_refbox_map_ptr`, `air_style_clip_refbox_map_len`.
  M545 moved the `#[no_mangle]` test/diagnostic probe
  `air_style_clip_parse_box_kind` behind its own probe-only feature
  `clip-parse-box-probe` (implies `clip-geometry-box`) which the core
  `abi-v5` profile does not enable, so the probe is NO LONGER part of the
  linked core surface (it remains in the standalone `dist-clip-geometry-box`
  profile, which is built with `--features clip-parse-box-probe`);
- Style `svg-paint` (3, M486, folded under `CAP_STYLE`, no new capability
  bit): `air_style_svg_paint_abi_version`, `air_style_svg_paint_ptr`,
  `air_style_svg_paint_len`;
- Render-plan `abi-v6` S2f (4, M378): `air_render_set_context`,
  `air_render_bg_layer_info_count`, `air_render_bg_layer_info_ptr`,
  `air_render_bg_layer_info_stride_floats`;
- Render-plan `abi-v7` S2i Stage B (3, M381):
  `air_render_item_instance_range_count`,
  `air_render_item_instance_range_ptr`,
  `air_render_item_instance_range_stride_u32`;
- Render-plan `abi-v8` GEOM-1 (2, M390): `air_render_clip_refbox_stride_u32`,
  `air_render_set_clip_refbox`;
- Render-plan `abi-v9` COMP-1 phase 2 (3, M415):
  `air_render_filter_matrix_count`, `air_render_filter_matrix_ptr`,
  `air_render_filter_matrix_stride_floats`;
- Render-plan `abi-v10` GEOM-2 G2-b (3, M424):
  `air_render_bg_geometry_count`, `air_render_bg_geometry_ptr`,
  `air_render_bg_geometry_stride_floats`;
- Render-plan `abi-v11` COMP-1a (3, M478):
  `air_render_filter_step_matrix_count`,
  `air_render_filter_step_matrix_ptr`,
  `air_render_filter_step_matrix_stride_floats`;
- Render-plan `abi-v12` COMP-1b (3, M488): `air_render_bg_conic_count`,
  `air_render_bg_conic_ptr`, `air_render_bg_conic_stride_floats`;
- Render-plan `abi-v13` COMP-1d (7, M506):
  `air_render_group_bounds_abi_version`, `air_render_group_shadow_outset`,
  `air_render_group_blur_outset`, `air_render_group_bounds_in_stride_floats`,
  `air_render_group_bounds_out_stride_floats`,
  `air_render_group_bounds_compute`, `air_render_group_bounds_max_dimension`;
- SVG `svg-query` (6, M393): `air_svg_query_abi_version`,
  `air_svg_query_input_ensure`, `air_svg_query_last_status`,
  `air_svg_query_output_len`, `air_svg_query_output_ptr`,
  `air_svg_query_run`;
- Font-shaper `atlas-plan` (3, M395): `fs_atlas_plan`,
  `fs_atlas_plan_output_ptr`, `fs_atlas_plan_output_len`.

### 13.3 Capability bitmask under `abi-v5` (`air_core_capabilities`)

| Bit | Mask | Constant | Meaning |
| --- | --- | --- | --- |
| 0 | `0x01` | reserved | RESERVED under core ABI version 5; must always be `0` |
| 1..14 | `0x02`..`0x4000` | v2/v3/v4 bits | same as §10.3, §11.3 and §12.3 (layout, style, render-plan, font, shared memory, zero-copy arena, `CAP_TEXT`, `CAP_HIT_TEST`, `CAP_SVG`, `CAP_ANIM`, `CAP_RENDER_EXT`, `CAP_ARENA_HANDOFF`, `CAP_RENDER_FILTERS_GROUPS`, `CAP_RENDER_RESOURCES`) |
| 15 | `0x8000` | `CAP_RENDER_S2F_CONTEXT` | 4 S2f render `abi-v6` context/bg-layer exports are linked |
| 16 | `0x10000` | `CAP_RENDER_S2I_INSTANCE_RANGE` | 3 S2i Stage B render `abi-v7` instance-range exports are linked |
| 17 | `0x20000` | `CAP_RENDER_GEOM_CLIP` | 2 GEOM-1 render `abi-v8` clip-refbox exports are linked |
| 18 | `0x40000` | `CAP_LAYOUT_TEXT` | 5 layout `text-layout-v1` exports are linked |
| 19 | `0x80000` | `CAP_STYLE_SELECTOR_PARSE` | 8 style `selector-parse` exports are linked |
| 20 | `0x100000` | `CAP_SVG_QUERY` | 6 SVG `svg-query` exports are linked |
| 21 | `0x200000` | `CAP_FONT_ATLAS_PLAN` | 3 font-shaper `atlas-plan` exports are linked |
| 22 | `0x400000` | `CAP_RENDER_FILTER_MATRIX` | 3 COMP-1 phase 2 render `abi-v9` composed filter-matrix exports are linked |
| 23 | `0x800000` | `CAP_RENDER_BG_GEOMETRY` | 3 GEOM-2 G2-b render `abi-v10` background-layer geometry exports are linked |
| 24 | `0x1000000` | `CAP_LAYOUT_STICKY_V1` | 4 layout `sticky-v1` sticky displacement exports are linked |
| 25 | `0x2000000` | `CAP_STYLE_SELECTOR_QUERY` | 5 style `selector-query` VNODE-1b exports are linked |
| 26 | `0x4000000` | `CAP_RENDER_FILTER_STEP_MATRIX` | 3 COMP-1a render `abi-v11` per-step filter-matrix exports are linked |
| 27 | `0x8000000` | `CAP_RENDER_BG_CONIC` | 3 COMP-1b render `abi-v12` conic procedural-params exports are linked |
| 28 | `0x10000000` | `CAP_RENDER_GROUP_BOUNDS` | 7 COMP-1d render `abi-v13` group paint bounds / outsets exports are linked |
| 29 | `0x20000000` | `CAP_STYLE_VALUES_PARSE` | 11 style `values-parse` PARSE-1d exports plus 9 style `values-parse-ext` M537 exports and the 24 M142 VALABI value-kernel exports are linked |
| 30 | `0x40000000` | `CAP_STYLE_INLINE_PARSE` | 11 style `inline-parse` PARSE-1c exports plus 3 style `inline-parse-ext` M537 serialization exports are linked |
| 31 | — | reserved | Must be `0` under core ABI version 5 |

- Known mask (`KNOWN_CAPABILITIES`): `0x7ffffffe` (bits 1..30). Bit 0 is
  reserved; bit 31 is reserved and must be `0`.
- This build: `LINKED_CAPABILITIES == KNOWN_CAPABILITIES == 0x7ffffffe`.
- `NAMESPACE_CAPABILITIES` stays `0x71e` (layout, style, render-plan, font,
  hit-test, SVG, animation): all sixteen v5 bits are feature bits, not
  namespace bits. The 2 `clip-geometry-box` map exports
  (`air_style_clip_refbox_map_ptr` / `air_style_clip_refbox_map_len`) and the
  8 `computed-extras` (SCX1/SCR1) exports plus the `math-expr-v1`
  `air_layout_set_math_expressions` export fold under their existing
  `CAP_STYLE` (`0x04`) / `CAP_LAYOUT` (`0x02`) namespace bits; no capability
  bit is allocated for them (bits 1..30 are used and bit 31 stays reserved). M545: the
  `values-parse-ext` / `inline-parse-ext` exports fold under bits 29 / 30 and
  the `clip-parse-box-probe` test probe `air_style_clip_parse_box_kind` is
  not compiled into the core. The 24 M142 VALABI value-kernel exports fold
  under bit 29 (`CAP_STYLE_VALUES_PARSE`) as well. The 3 M486 `svg-paint` SGP1
  exports fold under `CAP_STYLE` (`0x04`) as well.

### 13.4 Namespace and slice ABI versions under `abi-v5`

| Namespace | Version export | Value |
| --- | --- | --- |
| Core | `air_core_abi_version()` | `5` |
| Layout | `air_layout_abi_version()` | `2` |
| Layout text-layout slice | `air_layout_text_abi_version()` | `1` |
| Style | `air_style_abi_version()` | `1` |
| Style selector-parse slice | `air_style_selector_abi_version()` | `1` |
| Style selector-query slice | `air_style_selector_query_abi_version()` | `1` |
| Style values-parse slice | `air_style_value_abi_version()` | `1` |
| Style inline-parse slice | `air_style_inline_abi_version()` | `1` |
| Style svg-paint slice | `air_style_svg_paint_abi_version()` | `1` |
| Render-plan | `air_render_abi_version()` | `3` |
| Font-shaper | none | no namespace version export |
| Hit-test | `air_hit_abi_version()` | `1` |
| SVG | `air_svg_abi_version()` | `1` |
| SVG query slice | `air_svg_query_abi_version()` | `1` |
| Animation | `air_anim_abi_version()` | `1` |
| Arena handoff registry | `air_arena_handoff_abi_version()` | `1` |

The `sticky-v1` slice has no version export (it is identified by the
`CAP_LAYOUT_STICKY_V1` capability bit).

### 13.5 Additive layout `text-layout-v1` exports (5)

Source: `crates/audit-layout-kernel/src/text_layout.rs` (M389; wired into
`core_embed` by M396). All pointer arguments are validated against the shared
`audit-arena` Layout slot window; status codes are the `V2_ABI_ERR_*` family
and failures are atomic (no output written). The full contract is documented
in `crates/audit-layout-kernel/TEXT_LAYOUT_ABI.md`.

- `air_layout_text_abi_version() -> u32` — text-layout slice ABI version (`1`).
- `air_layout_text_cluster_boundaries(text_ptr: *const u8, text_len: u32, out_ptr: *mut u32, out_cap: u32, out_count_ptr: *mut u32) -> u32` — UAX #29 extended grapheme cluster boundaries (u32 scalar indices, including 0 and the scalar count) of strict UTF-8 text.
- `air_layout_text_break_opportunities(handle: u32, font_asset_id: u32, text_ptr: *const u8, text_len: u32, preserve_spaces: u32, out_ptr: *mut u32, out_cap: u32, out_count_ptr: *mut u32) -> u32` — sequence-level soft line-break opportunities (u32 scalar indices); `preserve_spaces != 0` selects `pre` / `pre-wrap` semantics.
- `air_layout_text_kinsoku_intervals(handle: u32, font_asset_id: u32, kind: u32, out_ptr: *mut u32, out_cap: u32, out_count_ptr: *mut u32) -> u32` — primary-face FAF1 baked kinsoku intervals as u32 `(start, end)` pairs (`kind` 0 = prohibit-start, 1 = prohibit-end).
- `air_layout_text_measure(handle: u32, font_asset_id: u32, text_ptr: *const u8, text_len: u32, options_ptr: *const V2AbiTextLayoutOptions, out_advances_ptr: *mut f32, out_advances_cap: u32, out_count_ptr: *mut u32, out_metrics_ptr: *mut V2AbiTextLayoutMetrics) -> u32` — per-scalar advances (f32 words; same-face kern + letter-spacing / word-spacing / tabular-nums) plus line-box metrics (32 B `V2AbiTextLayoutMetrics`).

### 13.5a Additive layout `sticky-v1` exports (4)

Source: `crates/audit-layout-kernel/src/sticky_v1.rs` + `src/v2_abi.rs` (M423;
wired into the core `abi-v5` profile by M456). The displacement table is
re-solved from the existing `solve_sticky_tree` solver over per-output-row
scroll/viewport inputs without reflowing or bumping the layout output
generation; pointer arguments are validated against the shared `audit-arena`
Layout slot window and failures are atomic (old overrides/table kept).

- `air_layout_sticky_set_scroll(handle: u32, rows_ptr: *const u32, row_count: u32) -> u32` — stage `row_count` per-output-row scroll/viewport rows (8 u32 words each: `[node_row u32, scroll_x f32, scroll_y f32, view_x f32, view_y f32, view_w f32, view_h f32, flags u32]`) and re-solve the sticky displacement table; `row_count == 0` clears the overrides and falls back to the header scroll/viewport. Status `0` ok; `32` invalid handle; `29`/`30`/`43` null/misaligned/out-of-arena pointer; `31` capacity exceeded; `36` invalid row/count (`INVALID_RECORD`, atomic keep-old); `40` sticky solver error (atomic keep-old).
- `air_layout_sticky_disp_count(handle: u32) -> u32` — displacement table row count (one row per output row of the last successful relayout; `0` for invalid handles or no output yet).
- `air_layout_sticky_disp_ptr(handle: u32) -> *const u8` — read-only pointer to the displacement table (`count * 16` B; null when empty/invalid); valid until the next mutating call on the session or `memory.grow`.
- `air_layout_sticky_disp_stride_u32() -> u32` — displacement table row stride in u32 words (`4`: `[node_row u32, dx f32 bits, dy f32 bits, flags u32]`).

### 13.5b Additive layout `math-expr-v1` export (1)

Source: `crates/audit-layout-kernel/src/v2_abi.rs` + `src/v2_layout_driver.rs`
(M591, `math-expr-v1` feature — independent of `text-layout-v1`/`abi-v2`, so
the standalone default and text-layout profiles keep their exact surfaces).

- `air_layout_set_math_expressions(ptr: *const u8, len: u32) -> u32` — install (or clear) the native CSS math-expression override table (`MXM1` v1 byte stream). `ptr` reads `len` bytes from wasm linear memory with an immediate read-only `slice::from_raw_parts` + owned copy (caller memory never retained or freed). `len == 0` clears all overrides (any `ptr`, including null). Status `0` ok; `29` (`V2_ABI_ERR_NULL_POINTER`) null pointer with `len > 0` or out-of-memory span; `31` (`V2_ABI_ERR_CAPACITY_EXCEEDED`) `len > 64 MiB`; `55 + code` (`56..=71`, `V2_ABI_ERR_MATH_EXPR_BASE`) malformed stream. Atomic: on any failure the previous table stays.

`MXM1` v1 byte stream (all u32/f32 little-endian): 24-byte header
`[magic 0x314D584D "MXM1", version 1, mathRecordCount C, marginRecordCount M, flags 0, reserved 0]`;
then `M` margin records (28 B each: `[styleKey u32, origMarginTopPx f32bits,
origMarginRightPx f32bits, origMarginBottomPx f32bits, origMarginLeftPx
f32bits, marginAutoMask u32 0..=0xf, reserved 0]`); then `C` math records
packed with no padding (`[styleKey u32, propCode u32 1..=10, byteLen u32,
utf8Bytes[byteLen]]`). `propCode` 1..=10 = width, height, minWidth, maxWidth,
minHeight, maxHeight, left, right, top, bottom. Total byte length must equal
`24 + M * 28 + sum(12 + byteLen)` exactly (no trailing bytes); duplicate
`(styleKey, propCode)` or duplicate margin `styleKey` records fail closed.
`styleKey` is the layout StyleTable style row id. Layout applies the raw CSS
math strings (`calc/min/max/clamp`) via `CompiledStyle` field overrides so
`style::resolved` / `eval_math` evaluates them against the actual
containing-block basis (N-arg `min`/`max`, nested `calc`/`clamp` natively).
When a math override applies to an inset (`left`/`right`/`top`/`bottom`), the
matching margin is restored from `origMarginPx` / `marginAutoMask` so the calc
px folded into v2 margin words by the cascade is not applied twice. The
setter is layout-only: v2 words, UST1 side tables and render inputs are
UNCHANGED.

### 13.5c Additive style `computed-extras` exports (8)

Source: `crates/audit-style-kernel/src/computed_extras.rs` + `src/abi.rs`
(M591, `computed-extras` feature; session-owned `Vec<u8>` buffers rebuilt
atomically on every successful `KernelSession::resolve`). Both buffers stay
valid until the next `register_rules` / `set_tree` / `resolve` /
`session_free` call on that session; two sessions on one wasm instance never
alias. Before `resolve` or for a bad/freed handle all counts / pointers /
lengths are `0`. `SCX1` and `SCR1` are session side tables aligned with the
StyleRecord rows (`node_index` order, one row per tree node, including pseudo
rows); they never change schema_rev, v2 words 120..127 or UST1.

- `air_style_extras_count(handle: u32) -> u32` — SCX1 row count: equals `air_style_node_count(handle)` after a successful `resolve`, `0` before `resolve` or for a bad handle.
- `air_style_extras_ptr(handle: u32) -> u32` — pointer to the session-owned SCX1 v1 buffer (`0` before `resolve` or for a bad handle).
- `air_style_extras_len(handle: u32) -> u32` — byte length of the SCX1 v1 buffer: `24 + align4(poolBytes) + count * 192` after `resolve`, `0` before/bad handle.
- `air_style_extras_stride_u32() -> u32` — SCX1 row stride in u32 words (`48`, 192 B/row).
- `air_style_custom_props_count(handle: u32) -> u32` — total SCR1 entry count `E` across all nodes (`0` before `resolve`, bad handle, or no custom properties; equals the SCR1 header `entryCount`).
- `air_style_custom_props_ptr(handle: u32) -> u32` — pointer to the session-owned SCR1 v1 buffer (`0` before `resolve` or for a bad handle; after `resolve` with `E == 0` it points at the valid 20-byte header).
- `air_style_custom_props_len(handle: u32) -> u32` — byte length of the SCR1 v1 buffer: `20 + E * 20 + poolByteLen` exactly (`20` when `E == 0` after `resolve`, `0` before/bad handle).
- `air_style_custom_props_stride_u32() -> u32` — SCR1 entry stride in u32 words (`5`, 20 B/entry).

`SCX1` v1 wire layout (stride 48 u32 = 192 B/row; header 24 B):
- Header (`6 u32`): `[magic 0x31584353 "SCX1", version 1, nodeCount,
  stringCount, poolBytes (unpadded), flags 0]`.
- String pool at offset 24: `stringCount` records of `[u32 byteLen][UTF-8
  bytes]` packed with no inner padding; string id `0` = empty/unset, ids
  `1..=stringCount` deduped in encounter order.
- Rows start at `rowsOffset = 24 + align4(poolBytes)` (0 padding bytes); total
  byte length = `rowsOffset + nodeCount * 192` exactly.
- Row words `[0..47]`: `[0]` flags (bit 0 TRANSLATE_RAW, bit 1 ROTATE_RAW,
  bit 2 SCALE_RAW, bit 3 PERSPECTIVE_RAW, bit 4 OUTLINE_COLOR_SPECIFIED, bit
  5 OUTLINE_WIDTH_SPECIFIED; bits 6..31 = 0) · `[1]` cursorCode `0..36` (0/1 =
  auto, then CURSOR_KEYWORDS_V1 1..36; invalid cursor fails soft to 1) · `[2]`
  cursorUrlPrefixStringId (empty or ends with `", "`) · `[3]` directionCode
  (0/1 ltr, 2 rtl) · `[4]` writingModeCode (0/1 horizontal-tb, 2 vertical-rl,
  3 vertical-lr, 4 sideways-rl, 5 sideways-lr) · `[5]` wordSpacingKind (0
  normal, 1 px, 2 percent) · `[6]` wordSpacingValue f32 · `[7]` outlineWidthPx
  f32 (thin 1, medium 3, thick 5) · `[8]` outlineOffsetPx f32 (negative ok) ·
  `[9..12]` outlineColor R,G,B,A `0..255` · `[13]` outlineColorMode (0
  explicit rgba, 1 currentcolor) · `[14]` translateKind (0 none, 1 two-comp on
  `[15],[16]`, 2 three-comp on `[15..17]`) · `[18]` 0 · `[19]` translateRawStringId
  · `[20]` rotateKind (0 none, 1 deg on `[21]`) · `[22]` 0 · `[23]`
  rotateRawStringId · `[24]` scaleKind (0 none, 1 one-comp `[25]`, 2 two-comp,
  3 three-comp with `[28]` sz) · `[25]` sx · `[26]` sy · `[27]` scaleRawStringId ·
  `[28]` sz · `[29]` perspectiveKind (0 none, 1 px on `[30]` > 0) · `[30]`
  perspectivePx · `[31]` perspectiveRawStringId · `[32..41]` layout math
  stringIds in EXACT order width, height, minWidth, maxWidth, minHeight,
  maxHeight, left, right, top, bottom (nonzero only when the post-var trimmed
  effective value matches `/^(calc|min|max|clamp)\s*\(/i` and is a valid math
  length; string = trimmed verbatim CSS math expression) · `[42..45]`
  origMarginTop/Right/Bottom/LeftPx f32 BEFORE the cascade calc px fold · `[46]`
  marginAutoMask (bits 0..3 top/right/bottom/left auto) · `[47]` 0.

`SCR1` v1 wire layout (20 B header, fixed 5-word entries first, string pool
last): header `[magic 0x31524353 "SCR1", version 1, entryCount E, stringCount,
poolByteLen]`; `E` entries at offset 20 (`[rowIndex u32 < nodeCount,
non-decreasing; nameStringId u32 1..=stringCount, non-empty starting "--" and
len >= 3; valueStringId u32 0 = empty string or 1..=stringCount; flags 0;
reserved 0]`); string pool at `20 + E * 20` (`[u32 byteLen][UTF-8 bytes]`
packed, shared/deduped across names and values). Total length = `20 + E * 20
+ poolByteLen` exactly (no trailing padding). When `E == 0` and the session
resolved (nodeCount >= 0) the buffer is a valid 20-byte header (`entryCount 0`, `stringCount 0`, `poolByteLen 0`), so `count == 0`, `len == 20`, `ptr != 0`.
Rows for nodes with no resolved entry or `errors[node_index] != 0` are
zero/default rows.

### 13.6 Additive style `selector-parse` exports (8)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/selector_parse.rs`
(M392; the style kernel's `core_embed` already retained these exports). The
parser borrows selector text from the shared `audit-arena` Style slot window
and stores the deterministic CSP1 program in thread-local state.

- `air_style_selector_abi_version() -> u32` — selector-parse slice ABI version (`1`).
- `air_style_selector_parse(ptr: u32, len: u32, dialect: u32) -> u32` — parse staged selector text in `dialect` (`0` style, `1` query); status `0` ok, `1..=9` parse error categories, `11` out-of-bounds span, `12` misaligned pointer; on failure the previous program is cleared fail-closed.
- `air_style_selector_program_ptr() -> u32` — linear-memory pointer to the CSP1 program bytes of the last successful parse (`0` when none).
- `air_style_selector_program_len() -> u32` — byte length of the CSP1 program (`0` when none).
- `air_style_selector_error_code() -> u32` — status code of the last selector parse (`0` after success).
- `air_style_selector_error_position() -> u32` — UTF-16 code-unit offset of the last parse error (`0xffffffff` when absent or after success).
- `air_style_selector_error_message_ptr() -> u32` — pointer to the UTF-16LE error message of the last parse error (`0` when empty).
- `air_style_selector_error_message_len() -> u32` — byte length of the UTF-16LE error message (`units * 2`; `0` when empty).

### 13.6a Additive style `selector-query` exports (5)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/selector_query.rs`
(M432 VNODE-1b; wired into the core `abi-v5` profile by M456). Runs a CSP1
query program over a VQ1 snapshot staged in the shared `audit-arena` Style
slot and stores the matched node indices in thread-local state; any failure
clears the result buffer fail-closed. Status: `0` ok; `1` invalid snapshot;
`2` invalid snapshot graph; `3` invalid program; `4` invalid mode; `5`
invalid target index; `6` invalid scope index; `7` result overflow; `8` empty
program; `11` out-of-bounds pointer/len; `12` misaligned pointer.

- `air_style_selector_query_abi_version() -> u32` — selector-query slice ABI version (`1`).
- `air_style_selector_query_program_ensure(len: u32) -> u32` — stage a `len`-byte CSP1 query program buffer in the thread-local query state and return its 4-byte-aligned base pointer (`0` fail-closed for `len == 0`, oversized requests or allocation failure); resets the previous program and result buffer.
- `air_style_selector_query(snapshot_ptr: u32, snapshot_len: u32, program_ptr: u32, program_len: u32, mode: u32, target_index: u32, scope_index: u32) -> u32` — run a CSP1 query program over a VQ1 snapshot (`mode` `0` ALL, `1` FIRST, `2` MATCHES, `3` CLOSEST; `scope_index == 0xffffffff` = non-element scope); on success the matched node indices are stored in the result buffer.
- `air_style_selector_query_result_count() -> u32` — number of matched node indices from the last successful query (`0` after a failure or before any query).
- `air_style_selector_query_result_ptr() -> u32` — pointer to the `u32` node-index result array (`0` when empty); valid until the next `air_style_selector_query` / `program_ensure` call.

### 13.6b Additive style `values-parse` exports (11)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/values_parse.rs` (M489
PARSE-1d; wired into the core `abi-v5` profile by M518). Bounded C ABI over
`src/values.rs`: value text is borrowed from the shared `audit-arena` Style
slot input window and parsed into thread-local 16-byte length records, 44-byte
filter step records or a 48-byte transform record. Status codes: `0` ok;
`3` invalid UTF-8; `4` bounded limit exceeded; `11` out-of-bounds span;
`12` misaligned pointer; parse failures clear the result buffer fail-closed.
The full contract is documented in `crates/audit-style-kernel/README.md`.

- `air_style_value_abi_version() -> u32` — values-parse slice ABI version (`1`).
- `air_style_value_parse_length(ptr: u32, len: u32) -> u32` — parse a CSS length into one 16-byte length record (unit code + f32 value).
- `air_style_value_parse_color(ptr: u32, len: u32, has_current: u32, r: f32, g: f32, b: f32, a: f32) -> u32` — parse a CSS color (with optional currentColor RGBA) into one 16-byte record.
- `air_style_value_parse_filter(ptr: u32, len: u32, cur_r: f32, cur_g: f32, cur_b: f32, cur_a: f32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32) -> u32` — parse a `filter` / `backdrop-filter` function chain into 44-byte step records.
- `air_style_value_parse_transform(ptr: u32, len: u32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32) -> u32` — parse a CSS transform list into one 48-byte matrix / percent-coefficient record.
- `air_style_value_result_ptr() -> u32` — pointer to the thread-local values record buffer (`0` when empty).
- `air_style_value_result_count() -> u32` — record count of the last successful parse (`0` after failure).
- `air_style_value_result_stride() -> u32` — record byte stride of the current values buffer (`16` length / color, `44` filter, `48` transform).
- `air_style_value_text_ptr() -> u32` — pointer to the thread-local interned text pool (`0` when empty).
- `air_style_value_text_len() -> u32` — byte length of the interned text pool (`0` when empty).
- `air_style_value_error_code() -> u32` — status code of the last values parse (`0` after success).

### 13.6b-ext Additive style `values-parse-ext` exports (9, M537; linked into core `abi-v5` by M545)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/values_ext.rs` (M537).
Same shared `audit-arena` Style slot input window, the same thread-local
result buffer (`air_style_value_result_ptr` / `_count` / `_stride`) and text
pool (`air_style_value_text_ptr` / `_len`) as §13.6b; records are 4-byte
aligned, stride is in bytes (words = stride / 4), and every failure clears
the buffers fail-closed and records the status in
`air_style_value_error_code()`. Status codes as in §13.6b. The exports fold
under `CAP_STYLE_VALUES_PARSE` (bit 29). The full per-record layouts are
documented in `crates/audit-style-kernel/ABI.md` ("values-parse-ext exports").

- `air_style_value_parse_shadow_list(ptr: u32, len: u32, has_current: u32, cur_r: f32, cur_g: f32, cur_b: f32, cur_a: f32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32) -> u32` — parse `box-shadow` / `text-shadow` into 40-byte (10-word) layer records (`none` -> status 0 with count 0; limit 256 layers).
- `air_style_value_parse_font_style(ptr: u32, len: u32) -> u32` — parse `font-style` into one 16-byte (4-word) record (kind 1 normal / 2 italic / 3 oblique, hasAngle, angle degrees, reserved; count always 1 on success).
- `air_style_value_parse_gradient(ptr: u32, len: u32, has_current: u32, cur_r: f32, cur_g: f32, cur_b: f32, cur_a: f32) -> u32` — parse a linear/radial/conic gradient (plus vendor / `repeating-` prefixes) into one 1184-byte (296-word) record (8 header words + 32 stop slots x 9 words; limit 32 stops).
- `air_style_value_parse_object_position(ptr: u32, len: u32) -> u32` — parse `object-position` (1-2 values) into one 48-byte (12-word) record with the canonical `"x y"` text in the text pool.
- `air_style_value_parse_background_position(ptr: u32, len: u32) -> u32` — parse `background-position` (comma layers) into 48-byte (12-word) layer records with the full canonical `"x y, ..."` text (limit 256 layers).
- `air_style_value_parse_background_size(ptr: u32, len: u32) -> u32` — parse `background-size` (comma layers) into 48-byte (12-word) layer records with the canonical string (limit 256 layers).
- `air_style_value_parse_clip_path(ptr: u32, len: u32) -> u32` — parse `clip-path` (basic shape + optional `<geometry-box>` keyword) into one 2496-byte (624-word) record (shape kind 1 polygon / 2 inset / 3 circle / 4 ellipse; limit 64 polygon vertices).
- `air_style_value_parse_animation_shorthand(ptr: u32, len: u32) -> u32` — parse the `animation` shorthand (comma records) into 64-byte (16-word) records (limit 256 records).
- `air_style_value_parse_transition_shorthand(ptr: u32, len: u32) -> u32` — parse the `transition` shorthand (comma records) into 48-byte (12-word) records (limit 256 records).

### 13.6b-valabi Additive style `values-parse-ext` VALABI exports (24, M142)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/values_ext.rs` (M142,
gated on the same `values-parse-ext` feature as §13.6b-ext and linked into
core `abi-v5`). Same shared `audit-arena` Style slot input window, the same
thread-local result buffer (`air_style_value_result_ptr` / `_result_count` /
`_result_stride`), text pool (`air_style_value_text_ptr` / `_text_len`) and
`air_style_value_error_code()` as §13.6b; every failure clears the buffers
fail-closed. Numeric fields are returned as **f64** stored in two
little-endian u32 words (`lo`, `hi`); scalar context arguments are f32. The
exports fold under `CAP_STYLE_VALUES_PARSE` (bit 29). Full per-record layouts
are documented in `crates/audit-style-kernel/ABI.md` ("M142 VALABI
value-kernel exports").

- `air_style_value_evaluate_calc(ptr: u32, len: u32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32, has_percent_base: u32, percent_base: f32, safe_top: f32, safe_right: f32, safe_bottom: f32, safe_left: f32) -> u32` — evaluate a CSS math expression into one 16-byte `R16_F64` record (`flags` bit 0 = `is_length`).
- `air_style_value_resolve_length(ptr: u32, len: u32, unit: u32, value: f32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32, has_percent_base: u32, percent_base: f32, safe_top: f32, safe_right: f32, safe_bottom: f32, safe_left: f32) -> u32` — resolve a length (`unit` = `values_parse::LEN_UNIT_*` 0..9; `unit == 9` calc reads expression text) into one 16-byte `R16_F64` record.
- `air_style_value_resolve_vars(ptr: u32, len: u32, max_depth: u32) -> u32` — resolve `var()` references in a packed blob into one 16-byte `R16_STR` record pointing at the resolved text.
- `air_style_value_expand_shorthand(ptr: u32, len: u32) -> u32` — expand a shorthand property/value blob into `N` 16-byte `R16_STR` `[keyOff, keyLen, valOff, valLen]` records.
- `air_style_value_decompose_affine_percent_calc(ptr: u32, len: u32, parent_font_size: f32, root_font_size: f32, viewport_w: f32, viewport_h: f32) -> u32` — split a percent/calc affine expression into one 24-byte `R24_DECOMP` `{ pct, px }` record.
- `air_style_value_parse_background_image_layers(ptr: u32, len: u32, has_current: u32, cur_r: f32, cur_g: f32, cur_b: f32, cur_a: f32) -> u32` — parse comma-separated background image layers into `0..=256` 1200-byte layer records (kind 1 url / 2 inline gradient record).
- `air_style_value_parse_keyframes(ptr: u32, len: u32) -> u32` — parse an `@keyframes` block into a tagged stream (stride 24 B: block, frame, declaration records) with strings in the text pool.
- `air_style_value_resolve_clip_path(ptr: u32, len: u32, width: f32, height: f32, viewport_w: f32, viewport_h: f32, parent_font_size: f32, root_font_size: f32) -> u32` — resolve a 2496-byte CLIP record into a tagged stream (stride 24 B: header, scalar, point records).
- `air_style_value_serialize_animation_shorthand(ptr: u32, len: u32) -> u32` — serialize a packed `SER_ANIM` blob into one 16-byte `R16_STR` canonical shorthand record.
- `air_style_value_serialize_transition_shorthand(ptr: u32, len: u32) -> u32` — serialize a packed `SER_TRANS` blob into one 16-byte `R16_STR` canonical shorthand record.
- `air_style_value_evaluate_timing_function(ptr: u32, len: u32, progress: f64) -> u32` — evaluate a timing-function spec at `progress` into one 16-byte `R16_F64` record (empty/whitespace spec = `ease`; non-finite progress or unknown spec = status 2).
- `air_style_value_sample_animation_progress(ptr: u32, len: u32, elapsed_ms: f64) -> u32` — sample an animation at `elapsed_ms` from a 12-word header + name blob into one 32-byte `R32_SAMPLE` record.
- `air_style_value_is_valid_mix_blend_mode(ptr: u32, len: u32) -> u32` — validate `mix-blend-mode` text into one 16-byte `R16_BOOL` record.
- `air_style_value_is_valid_isolation(ptr: u32, len: u32) -> u32` — validate `isolation` text into one 16-byte `R16_BOOL` record.
- `air_style_value_is_valid_text_decoration(ptr: u32, len: u32) -> u32` — validate `text-decoration` text into one 16-byte `R16_BOOL` record.
- `air_style_value_normalize_grid_line(ptr: u32, len: u32) -> u32` — normalize a CSS grid line into one 16-byte `R16_STR` record.
- `air_style_value_parse_alignment_keyword(ptr: u32, len: u32) -> u32` — parse an alignment keyword from a property/text blob into one 16-byte `R16_STR` record.
- `air_style_value_parse_animation_longhands(ptr: u32, len: u32) -> u32` — parse `animation-*` longhand entries into `1..=256` 64-byte ANIMATION records.
- `air_style_value_parse_transition_longhands(ptr: u32, len: u32) -> u32` — parse `transition-*` longhand entries into 48-byte TRANSITION records.
- `air_style_value_parse_flex_basis(ptr: u32, len: u32) -> u32` — parse `flex-basis` into one 16-byte record (kind 1 auto / 2 content / 3 length / 4 calc, unit, f64 value or text offset/length).
- `air_style_value_parse_font_variant_numeric(ptr: u32, len: u32) -> u32` — parse `font-variant-numeric` into `N` 16-byte `R16_STR` token records.
- `air_style_value_parse_css_content(ptr: u32, len: u32) -> u32` — parse `content` into `1 + unsupCount` 32-byte `R32_CONTENT` records.
- `air_style_value_parse_grid_auto_flow(ptr: u32, len: u32) -> u32` — parse `grid-auto-flow` into one 16-byte `R16_STR` record.
- `air_style_value_parse_grid_track_list(ptr: u32, len: u32, kind_auto: u32) -> u32` — parse a grid track list into a preorder tagged stream (stride 32 B, limit 1024 records).

### 13.6c Additive style `inline-parse` exports (11)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/inline.rs` +
`src/inline_grammar.rs` (M501 PARSE-1c; wired into the core `abi-v5` profile
by M518). Bounded C ABI port of the `src/air-vnode/style.mjs` inline parsing /
`SHORTHAND_LONGHANDS` expansion and the `style-grammar.mjs` longhand
validators. Input text is borrowed from the shared `audit-arena` Style slot
window; parsed entries (8 u32 words each) and the text pool live in
thread-local state. Status codes: `0` ok; `2` declaration rejected (entries
unchanged); `3` invalid UTF-8; `4` bounded limit exceeded (entries cleared
fail-closed); `5` no change (entries unchanged); `11` out-of-bounds span;
`12` misaligned pointer. The full contract is documented in
`crates/audit-style-kernel/README.md`.

- `air_style_inline_abi_version() -> u32` — inline-parse slice ABI version (`1`).
- `air_style_inline_parse_css_text(ptr: u32, len: u32) -> u32` — parse a CSS declaration list into expanded longhand entries.
- `air_style_inline_set_property(name_ptr: u32, name_len: u32, value_ptr: u32, value_len: u32, prio_ptr: u32, prio_len: u32) -> u32` — set one property (with optional `!important` priority) on the inline style state.
- `air_style_inline_validate_longhand(name_ptr: u32, name_len: u32, value_ptr: u32, value_len: u32) -> u32` — validate one camelCase longhand declaration (`1` valid, `0` rejected, or a typed input status).
- `air_style_inline_is_dynamic(ptr: u32, len: u32) -> u32` — whole-declaration dynamic / CSS-wide pass-through predicate (`1` dynamic, `0` static, or a typed input status).
- `air_style_inline_entry_count() -> u32` — number of stored inline entries.
- `air_style_inline_entry_stride_u32() -> u32` — inline entry row stride in u32 words (`8`).
- `air_style_inline_entry_ptr() -> u32` — pointer to the inline entry table (`0` when empty).
- `air_style_inline_text_pool_ptr() -> u32` — pointer to the inline text pool (`0` when empty).
- `air_style_inline_text_pool_len() -> u32` — byte length of the inline text pool (`0` when empty).
- `air_style_inline_error_code() -> u32` — status code of the last inline call (`0` after success).

### 13.6c-ext Additive style `inline-parse-ext` exports (3, M537; linked into core `abi-v5` by M545)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/inline_ext.rs` (M537).
Serializes the current thread-local inline entry list (seeded by
`air_style_inline_parse_css_text` or `air_style_inline_set_property`) with
`inline::serialize_entries` into a thread-local UTF-8 result buffer. Status:
`0` ok; `2` serializer rejected the entry list; `4` bounded limit exceeded.
On failure the result buffer is cleared fail-closed. An empty entry list
serializes to `''` with `result_ptr == 0` and `result_len == 0`. The exports
fold under `CAP_STYLE_INLINE_PARSE` (bit 30).

- `air_style_inline_serialize_entries() -> u32` — serialize the current inline entry list into the thread-local UTF-8 result buffer (status codes above).
- `air_style_inline_serialize_result_ptr() -> u32` — pointer to the UTF-8 serialization result bytes (`0` when empty; valid until the next inline call).
- `air_style_inline_serialize_result_len() -> u32` — byte length of the serialization result (`0` when empty).

### 13.6d Additive style `clip-geometry-box` exports (2)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/clip_geometry_box.rs`
(M514/M519; linked into the core `abi-v5` profile by M531). The UST1
`clipShapes` row field set is frozen (no reference-box kind field), so the
explicit CSS `clip-path` `<geometry-box>` keyword chosen by the cascade rides
a thread-local packed map of `[nodeIndex, code, ...]` u32 pairs rebuilt at the
start of every `resolve` build. `nodeIndex` is the 0-based node row index
matching the StyleRecord rows (`air_style_styles_ptr` /
`air_style_node_count`, node 0 = document root); `code` is the CSS
reference-box code `1` border-box (also `margin-box` / `view-box`), `2`
padding-box, `3` content-box, `4` fill-box, `5` stroke-box. Plain shapes
without an explicit geometry-box keyword are omitted (map absence means the
CSS default border-box). Consumers translate `4` -> `3` and `5` -> `1` before
staging `air_render_set_clip_refbox` rows. The map exports fold under
`CAP_STYLE` (bit 2); no dedicated capability bit exists. The full contract is
documented in `crates/audit-style-kernel/README.md`.

- `air_style_clip_refbox_map_ptr() -> u32` — pointer to the thread-local packed `[nodeIndex, code, ...]` clip reference-box map rebuilt by the last resolve (`0` when empty; valid until the next resolve).
- `air_style_clip_refbox_map_len() -> u32` — number of `u32` words in the packed clip reference-box map (`0` when empty; always even when non-zero).

> M545 probe removal: the `#[no_mangle]` test/diagnostic probe
> `air_style_clip_parse_box_kind` that used to ride the `clip-geometry-box`
> cfg is now gated on its own probe-only feature `clip-parse-box-probe`
> (implies `clip-geometry-box`). The core `abi-v5` profile does not enable
> it, so the probe is not compiled into `dist` and is absent from the
> linked core export surface. The standalone
> `crates/audit-style-kernel/dist-clip-geometry-box/audit_style_kernel.wasm`
> profile is built with `--features clip-parse-box-probe` and keeps its
> original 21 exports (probe included). Render paths must not call it (the
> refbox map exports above are the production channel).

### 13.6e Additive style `svg-paint` SGP1 exports (3, M486)

Source: `crates/audit-style-kernel/src/abi.rs` + `src/svg_paint.rs` (M486;
feature `svg-paint`, linked into the unified core `[dependencies]`). SGP1 is
the per-node SVG paint word stream emitted beside the SCX1/SCR1 carriers: it
is not a 13th UST1 table kind and not a StyleRecord word, so the 128-word
StyleRecord stride and the 12-kind UST1 table count stay untouched. The three
exports fold under `CAP_STYLE` (bit 2); no dedicated capability bit exists.
Namespace ABI version `air_style_abi_version()` stays `1`; the slice version
export is `air_style_svg_paint_abi_version() == 1`. Before a successful
`resolve` or for a bad/freed handle all three return `0`. Every pointer
points into the target session's owned `svg_paint_bytes` `Vec<u8>` and stays
valid until the next `register_rules` / `set_tree` / `resolve` /
`session_free` on that session (buffers are never shared across sessions).
The full contract is documented in `crates/audit-style-kernel/README.md`.

- `air_style_svg_paint_abi_version() -> u32` — SGP1 carrier ABI version (`1`).
- `air_style_svg_paint_ptr(handle: u32) -> u32` — linear-memory pointer to the session-owned SGP1 v1 word stream (`0` before resolve or for a bad handle; gate every read on `air_style_svg_paint_len`).
- `air_style_svg_paint_len(handle: u32) -> u32` — byte length of the SGP1 v1 word stream (`0` before resolve or for a bad handle).

SGP1 binary layout (all words little-endian u32, offsets in word units): a
12-word header (`[0]` magic `0x31504753` = `"SGP1"` LE bytes, `[1]` version
`1`, `[2]` schemaRev `1`, `[3]` nodeCount, `[4]` flags with bit 0 = canonical
rows, `[5]` totalWords, `[6]` rowDirOffsetWords = `12`, `[7]`
stringPoolOffsetWords, `[8]` stringCount, `[9]` stringPoolWordCount, `[10]`
checksum32 = FNV-1a-32 over the whole stream with word 10 zeroed, `[11]`
reserved `0`); a row directory of `nodeCount` x 2 words `[rowOffsetWords,
rowWordCount]` (both `0` = no entries for that node, `rowOffsetWords`
absolute from word 0); per-node rows `[entryCount u32][flags u32 = 0]
[reserved u32 = 0]` followed by entries (`word0` = propId bits 0..15 |
origin bits 16..23 | valueKind bits 24..31; `word1` = bit 0 `!important` |
bits 8..31 auxiliary paint kind; then value words by kind: NONE 0, COLOR 4
f32, PAINT 4 f32 + 1 StringId word, OPACITY 1 f32, NUMBER 1 f32, LENGTH 3
words `[unit u32, value f32, pxTerm f32]`, KEYWORD 1 u32, IDENT 1 StringId,
DASH_LIST 1 count + count x `[value f32, unit u32]`, URL_REF 1 StringId);
and a string pool after the last row with `(stringCount + 1)` u32 byte
offsets relative to the byte area start followed by UTF-8 bytes zero-padded
to a u32 boundary. f32 payload words are finite only and `-0.0` is
normalized to `+0.0`. Origin codes are cascade provenance (NONE 0,
INHERITED_ONLY 1, DIRECT 2, RESET_INITIAL 3, RESET_INHERIT 4,
RESET_INHERIT_NO_ANCESTOR 5, UNRESOLVED_VAR 6, UNSET_INHERITED 7,
UNSET_NON_INHERITED 8); an entry is present only when origin != NONE.

### 13.7 Additive render-plan exports under `abi-v5` (28)

Source: `crates/audit-render-plan-kernel/src/wasm_abi.rs` (`--features
abi-v13`, which implies `abi-v12` -> `abi-v11` -> `abi-v10` -> `abi-v9` ->
`abi-v8` -> `abi-v7` -> `abi-v6` -> `abi-v5` -> `abi-v4` -> `abi-v3` ->
`abi-v2`). The full contracts (input rows, stride words, status codes) are
documented in `crates/audit-render-plan-kernel/ABI.md` ("ABI v6 — S2f conic /
repeating / unit context", "ABI v7 — S2i Stage B instance-range table", "ABI v8
— GEOM-1 clip-path resolution", "ABI v9 — COMP-1 phase 2 composed
filter-matrix table", "ABI v10 — GEOM-2 G2-b background-layer geometry table",
"ABI v11 — COMP-1a per-step filter-matrix table", "ABI v12 — COMP-1b conic
procedural-params table" and "ABI v13 — COMP-1d group paint bounds /
outsets"). The render namespace ABI version stays `3`.

- `air_render_set_context(handle: u32, root_font_size: f32, max_gradient_repeat_tiles: u32) -> u32` — stage the build-wide gradient context; NaN / infinite / negative `root_font_size` fails closed with `STATUS_INVALID_ARGUMENT`.
- `air_render_bg_layer_info_count(handle: u32) -> u32` — background-layer info table row count (each row is 12 f32 words, item-ordered over emitted backgroundLayers gradient items).
- `air_render_bg_layer_info_ptr(handle: u32) -> *const f32` — background-layer info table payload pointer (gate on `air_render_bg_layer_info_count`; null when empty/invalid).
- `air_render_bg_layer_info_stride_floats() -> u32` — background-layer info row stride in f32 words (`12`).
- `air_render_item_instance_range_count(handle: u32) -> u32` — per-item instance-range table row count (equals `air_render_item_count` after a successful build; `0` when no items or after a failed build).
- `air_render_item_instance_range_ptr(handle: u32) -> *const u32` — per-item instance-range table payload pointer (gate on `air_render_item_instance_range_count`; null when empty/invalid).
- `air_render_item_instance_range_stride_u32() -> u32` — per-item instance-range row stride in u32 words (`2`: `[instanceStart, instanceCount]`).
- `air_render_clip_refbox_stride_u32() -> u32` — per-node clip reference box input row stride in u32 words (`16`).
- `air_render_set_clip_refbox(handle: u32, ptr: *const u32, row_count: u32) -> u32` — stage per-node clip reference box / border / padding inset rows (16 u32 words each); `row_count` must be 0 (clear) or the staged node count; malformed rows fail closed with `STATUS_PROTOCOL_ERROR`.
- `air_render_filter_matrix_count(handle: u32) -> u32` — composed filter-matrix table row count; equals `air_render_filter_state_count` (one row per filter-state descriptor row, same order); `0` for invalid handles or when no filter states were emitted.
- `air_render_filter_matrix_ptr(handle: u32) -> *const f32` — f32 pointer to the composed filter-matrix table (gate on `air_render_filter_matrix_count`; valid until the next mutating call; null for invalid handles).
- `air_render_filter_matrix_stride_floats() -> u32` — composed filter-matrix row stride in f32 words (`20`: `[itemIndex, matrix 9, offset 3, alpha, blurPx, flags, reserved 4]`).
- `air_render_bg_geometry_count(handle: u32) -> u32` — background-layer geometry table row count (one row per concrete tile, or one summary row per layer when the layer resolves to keep-legacy / budget / empty).
- `air_render_bg_geometry_ptr(handle: u32) -> *const f32` — f32 pointer to the background-layer geometry table (gate on `air_render_bg_geometry_count`; valid until the next mutating call; null for invalid handles).
- `air_render_bg_geometry_stride_floats() -> u32` — background-layer geometry row stride in f32 words (`24`: `[nodeId, layerIndex, layerCount, tileIndex, tileCount, layerKind, sizeKind, repeatX, repeatY, clip, origin, flags, tileRect 4, areaRect 4, imageRect 4]`).
- `air_render_filter_step_matrix_count(handle: u32) -> u32` — per-step matrix table row count; equals `air_render_filter_step_count` (one row per filter-step descriptor row, same order).
- `air_render_filter_step_matrix_ptr(handle: u32) -> *const f32` — f32 pointer to the per-step matrix table (gate on `air_render_filter_step_matrix_count`; null for invalid handles).
- `air_render_filter_step_matrix_stride_floats() -> u32` — per-step matrix row stride in f32 words (`16`: `[kind, matrix 9, offset 3, alpha, flags, reserved]`).
- `air_render_bg_conic_count(handle: u32) -> u32` — conic header row count (one per painted conic `backgroundLayers` layer); invalid handles return `0`.
- `air_render_bg_conic_ptr(handle: u32) -> *const f32` — f32 pointer to the conic table payload (gate on `air_render_bg_conic_count`; null for invalid handles).
- `air_render_bg_conic_stride_floats() -> u32` — conic header row stride in f32 words (`16`).
- `air_render_group_bounds_abi_version() -> u32` — group-bounds slice ABI version (`1`).
- `air_render_group_shadow_outset(dx: f32, dy: f32, blur: f32, spread: f32, inset_flag: u32) -> f32` — one shadow layer's paint outset; inset returns the skip sentinel `-1.0`, non-finite input returns `16384.0`.
- `air_render_group_blur_outset(blur: f32) -> f32` — `blur()` filter reach `3 * max(0, blur) / 2` (non-finite input returns `16384.0`).
- `air_render_group_bounds_in_stride_floats() -> u32` — group-bounds input row stride in f32 words (`8`).
- `air_render_group_bounds_out_stride_floats() -> u32` — group-bounds output row stride in f32 words (`5`).
- `air_render_group_bounds_compute(in_ptr: u32, item_count: u32, out_ptr: u32) -> u32` — union of the content rect plus child rects / outsets; writes one 5-f32 output row at `out_ptr` and returns a typed status.
- `air_render_group_bounds_max_dimension() -> u32` — `16384` (the non-finite outset sentinel and the per-axis cap).

### 13.8 Additive SVG `svg-query` exports (6)

Source: `crates/audit-svg-kernel/src/wasm_abi.rs` (`--features svg-query`,
M393; retained through `core_embed::force_link_query`). Stateless SVGQ request
blob queries (var()/custom-scope resolution, `svgIntrinsicSizeOf`,
`svgAspectRatioOf`, `svgCssWidthPxOf`, resolved style signature).

- `air_svg_query_abi_version() -> u32` — SVG query slice ABI version (`1`).
- `air_svg_query_input_ensure(bytes: u32) -> *mut u8` — grow the query request staging buffer to at least `bytes` bytes and return its pointer (null above the 64 MiB cap or on allocation failure).
- `air_svg_query_run(ptr: *const u32, word_count: u32) -> u32` — run one SVGQ request from `word_count` little-endian u32 words at `ptr`; returns `0` (OK), `309` `INPUT_TOO_LARGE`, `2`/`3` pointer errors, or a typed query status `300..=310`.
- `air_svg_query_output_ptr() -> *const u8` — pointer to the query output of the last `air_svg_query_run` call (null when empty).
- `air_svg_query_output_len() -> u32` — byte length of the query output buffer (`0` when empty).
- `air_svg_query_last_status() -> u32` — typed status of the last `air_svg_query_run` call (`0` OK).

### 13.9 Additive font-shaper `atlas-plan` exports (3)

Source: `crates/audit-font-shaper/src/atlas_plan.rs` (`--features
atlas-plan`, M395; wired into `core_embed` by M396). Shelf-packing planner
over `glyph_count` staged `[width, height]` u32 pairs in the shared Font slot;
the full contract is documented in
`crates/audit-font-shaper/ATLAS_PLAN_ABI.md`.

- `fs_atlas_plan(page_width: u32, page_height: u32, padding: u32, gap: u32, max_pages: u32, glyph_count: u32) -> i32` — plan glyph-atlas shelf placements; returns `0` on success or a negative fail-closed code; on any failure the output buffer is cleared.
- `fs_atlas_plan_output_ptr() -> *mut u32` — base pointer of the last plan output words (valid until the next `fs_atlas_plan` call).
- `fs_atlas_plan_output_len() -> u32` — number of u32 words in the last plan output buffer (`0` after a failed call or before the first call).

### 13.10 Shared-memory, lifetime and fail-closed rules

All v5 namespaces share the single `memory` export and follow §1.5, §1.7,
§10.10, §11.10 and §12.6. The additive v5 tables follow the same
pointer/count lifetime rules as the existing outputs: gate every read on the
matching count getter, recreate typed-array views after any call that can grow
memory, and treat invalid handles as returning `0` / null without trapping.

### 13.11 Build, verification and committed v5 artifact

```bash
cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml
node crates/audit-core/scripts/build-wasm.mjs --abi 5 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs --abi 5 crates/audit-core/dist/audit_core.wasm
node crates/audit-core/scripts/verify-wasm.mjs
node crates/audit-core/scripts/build-wasm.mjs --verify-only --abi 5
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --abi 5 --br-required --probe-abi
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist/audit_core.wasm --out crates/audit-core/dist
```

Committed `dist/audit_core.wasm` (M396; refreshed by M439 to aggregate
render `abi-v10`; refreshed by M456 to add layout `sticky-v1` and style
`selector-query`; refreshed by M518 to aggregate render `abi-v13` and style
`values-parse` + `inline-parse`; refreshed by M531 to link style
`clip-geometry-box` on top of the rebased M523 149 named colors + M530 filter
vw/vh kernels; refreshed by M545 to link style `values-parse-ext` +
`inline-parse-ext` and drop the `clip-parse-box-probe` test probe; refreshed by
M591 to link style `computed-extras` SCX1/SCR1 carriers and layout
`math-expr-v1`; refreshed by M142 to link the 24 VALABI value-kernel C ABI
exports into style `values-parse-ext`; refreshed by M486 to link style
`svg-paint`, 3 SGP1 SVG paint word-stream exports folded under `CAP_STYLE`):
**3014789 B**, sha256
`05c69d90985a26061f5496da3c9f3e79ed9e8caad5409f9be8bbd437dd9a6afc`, 0
imports, 1 memory, 0 global exports, 325 exports (324 functions + `memory`),
`air_core_abi_version() == 5`, `air_core_capabilities() == 0x7ffffffe`
(built against the current merged kernels: render 101 = 55 v3 + 13 S2e + 5 S2d +
4 S2f + 3 S2i Stage B + 2 GEOM-1 clip + 3 COMP-1 filter-matrix + 3 GEOM-2
bg-geometry + 3 COMP-1a filter-step-matrix + 3 COMP-1b bg-conic + 7 COMP-1d
group-bounds; layout 54 = 44 v3 + 5 text-layout + 4 sticky-v1 + 1
math-expr-v1; style 104 = 20 + 8 selector-parse + 5 selector-query + 11
values-parse + 33 values-parse-ext (9 M537 + 24 M142 VALABI) + 11
inline-parse + 3 inline-parse-ext + 2 clip-geometry-box refbox map + 8
computed-extras + 3 svg-paint SGP1; M545: the `clip-parse-box-probe` test probe is
not compiled into the core; svg 15 = 9 + 6 query; font 18 = 15 + 3 atlas-plan; arena 7;
hit 11; anim 12; core 2).
`dist/audit_core.wasm.br`: **745759 B**, sha256
`4067b76061650853bac7c2ff3a3968fa7c07746b9b10b9e102280a8d2355807f`
(brotli quality 11 / lgwin 22 / generic, ratio 0.2474), with manifest
`dist/wasm-core-pack.manifest.json` (schema `audit-wasm-core-pack/1`).
Previous M142 build: 2957154 B, sha256
`bbcd1aeb35d7ccc7c6928a365bbf64b8d149342b215345803b17af79f6017a19` (twin
734728 B / `8ae3a381f893685e02e8ed41ade15a24dc88c036273226196a6cb5d30582378e`).
Previous M591 build: 2853733 B, sha256
`251be4a7ad17d5dd899bdcdf1872d1aeca33884ea5ba3cc217539a7300241d09` (twin
713040 B / `81dda91df094c594fc02892fcfaf609729390daedaa8302b5dc5a2fae9796be4`).
Previous M591 pre-cascade-fix build: 2853216 B, sha256
`456689052e7e6b96760e9cb08101defd8f68dac101159404f07082e7f683621b` (twin
712423 B / `2e1756bffb36589602f2eee31a21e2e0c04357e4928880c4a5d394b96ba54e24`);
previous M545 build: 2810471 B, sha256
`f584076556eccbb12d5498cf69c4c8cb9d43c207049c0219374ecadb1cc01c4b` (twin
705098 B / `89e4c75be1a6b63851b8e4e2a98dabeaa554f4996194888d21f16c3b3c741fcf`).
Previous M531 build: 2786132 B, sha256
`308e784959ca01bb45d58f8b67b28697776bfe69755bd6e8245b0c0659fa5bba` (twin
697641 B / `417ba9b844384486e5a547726ff0636871aa656026c7a08c216aa9a97c7d48cc`;
previous M456 build: 2654928 B, sha256
`30d1d84ad98c21a143e816b46eb2ebe225a72afe191ce5ce6d2fb177ef743ef7` (twin
670140 B / `cbd0f5fc0735ed3196b8aa81cd823f178da9937a09ab487c0fe467fc61b6eda6`;
previous M439 build: 2610600 B, sha256
`1bcdceb8edc7b205c578dac404949327feac99437b8d117f5d2ccf3f1e445581` (twin
658414 B / `2f6a10d7675f91abd8f2628d4f98075ea70fb658ee64d85adafacf1691732ca5`;
M396/M435 build 2597230 B / `19093ce6e69fc20adb23562949e674d71735141d56a2507a51aaf5869c30bf14`;
M396 first build 2596901 B / `2f7f13d6…`)). At the time of those milestones
the former v1 (`dist/` as the retired v1 directory, 112 exports / ABI 1 /
`0x7e`), v2 (`dist-v2/`, 159 exports / ABI 2 / `0xffe`), v3 (`dist-v3/`, 178
exports / ABI 3 / `0x1ffe`) and v4 (`dist-v4/`, 196 exports / ABI 4 /
`0x7ffe`) artifacts were left unchanged; those former directories are now
**Retired ABI 1–4 (artifacts removed from tree; retained as historical note
only)** and no longer exist in the repository. `crates/audit-core/dist/` is
the sole committed unified core artifact. Size and sha256 are
provenance only; tests gate the export surface, ABI probe, brotli round-trip
and manifest.
