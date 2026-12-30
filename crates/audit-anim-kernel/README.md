# audit-anim-kernel

Standalone Rust kernel for core ABI v2 Phase 6/4d animation/transition
sampling (M199 §6, M203): namespace `air_anim_*`, ABI version 1, 12 exports,
0 imports, capability bit `CAP_ANIM` (`0x400`). Linked into `audit-core`
under the core `abi-v2` / `abi-v3` profiles (12 `air_anim_*` exports); since
M307 those profiles also enable the `anim-v2` extension flags. The crate
ships its own `cdylib`/`rlib` build, `core_embed` embedding surface and
committed standalone `dist/audit_anim_kernel.wasm` (default features).

## What it does

- `air_anim_set_side_tables` decodes a **non-canonical UST1 v1** side-table
  stream (`crates/audit-ust1`) fail-closed, rejecting canonical streams and
  semantically invalid `animations` rows. Table 8 `animations` rows carry
  structured animation/transition entries (M112 StyleRecord v2 side table);
  the merged UTF-8 string pool carries the `keyframesRef` keyframe names and
  the transition `propertyId` names.
- `air_anim_set_keyframes` decodes a **KEY1** keyframes blob (header +
  KeyframeRow + StopRow + string pool) fail-closed.
- `air_anim_sample(handle, time_ms: f64, styles, style_word_count, tree,
  node_word_count, flags)` samples every AnimNodeRow at a virtual clock
  (`startMs = 0`):
  - bit0 enables pure per-time CSS animation sampling
    (`sampleAnimatedStyle` semantics: delay/iteration/direction/fill/paused,
    per-segment easing, multi-record composition + endpoint synthesis,
    premultiplied color mixing, transform/border-width/radius interpolation,
    discrete border-style flips, the CSS visibility rule, box/text shadow
    list interpolation with inset-mismatch discrete fallback, and the
    two-pass `currentColor` evaluation);
  - bit1 enables the stateful CSS transition registry keyed by
    `(node_id, pseudo)` (`createTransitionRegistry` / `sampleTransitionTrack`
    semantics: baseline snapshot, start/retarget/cancel tracks, settle and
    drop, transition-over-animation composition, pruning by visited node id
    set).
- Output is a full sampled 128-word StyleRecord v2 row per AnimNodeRow
  (`air_anim_styles_ptr/count`) plus, when a transform/shadow/text-shadow
  override was applied, a complete non-canonical UST1 v1 stream
  (`air_anim_side_tables_ptr/word_count`) with the appended transform/shadow
  rows and repointed side-ref words (0 words when no side-table override).
- The opt-in, default-off `anim-v2` Cargo feature (M279) closes the M225
  review ABI gaps without adding exports: `SAMPLE_FLAG_CONTEXT` (bit2) takes
  an `ANC1` context table (viewport / rootFontSize / startMs / per-record
  pause elapsed), and `SAMPLE_FLAG_METADATA` (bit3) appends an `ANM1`
  metadata block after the rows (per-node override masks including
  static-equal overrides, transition started/retargeted/settled/track/running
  counters, and active track records for `inspect().tracks`). With the
  feature off both bits stay rejected with status 2 and the default surface
  (15 wasm exports / 12 `air_anim_*` functions) is unchanged; with the
  feature on the export surface is still 15/12.

See [`ABI.md`](ABI.md) for the exact export signatures, row layouts, status
codes and pointer-lifetime rules.

## Shared CSS value parser (no duplicate parser, no export leak)

All CSS value parsing (colors incl. `currentColor`, lengths/calc, transforms,
shadow lists, `background`/`border` shorthand expansion, animation/transition
shorthands) is reused verbatim from
`crates/audit-style-kernel/src/values.rs` through a path module include:

```rust
#[path = "../../audit-style-kernel/src/values.rs"]
pub mod values;

#[path = "../../audit-style-kernel/src/grid.rs"]
pub mod grid;

#[path = "../../audit-style-kernel/src/contract.rs"]
pub mod contract;
```

The `grid` include (M244) sits next to `values`: M236 moved the grid
shorthand expansion (`grid-column` / `grid-row` / `grid-area` /
`grid-template`) out of `values.rs` into `grid.rs`, which `values.rs` calls
as `crate::grid::*`; `grid.rs` itself only uses `crate::values`, so the
shared parser tree compiles unchanged in this crate.

The `contract` include (M295) sits next to `values`/`grid`: M272 added
`crates/audit-style-kernel/src/contract.rs` (frozen StyleRecord v2/v1 word
constants and keyword lookup tables) and `values.rs` now calls
`crate::contract::lookup(crate::contract::V2_ALIGNMENT / V2_VERTICAL_ALIGN,
...)`; `contract.rs` is self-contained (only core `&str` tables + `lookup`),
so the shared parser tree compiles unchanged in this crate and the
standalone export surface stays 12 `air_anim_*` functions.

This is deliberate: a path dependency on `audit-style-kernel` as an rlib
would pull its 15 `#[no_mangle] air_style_*` exports into this crate's
standalone cdylib (verified with a scratch crate: the wasm exported
`air_style_*` alongside the probe export). The path include keeps the
standalone export surface at exactly the 12 `air_anim_*` functions while
sharing one parser implementation. A future shared `audit-css-values` crate
can replace the include without behaviour changes.

The CSS Easing Level 1 engine (`linear` / bezier keywords /
`cubic-bezier()` / `steps()` with all six positions) is ported in
`src/easing.rs` from `src/transition/easing.mjs` (that engine is not part of
`values.rs` and has no Rust port yet).

## Modules

| module | role |
|---|---|
| `lib.rs` | constants, status codes, module wiring, `values` + `grid` + `contract` path includes |
| `values.rs` (`#[path]` include) | shared CSS value parser from audit-style-kernel |
| `grid.rs` (`#[path]` include) | shared CSS grid shorthand expansion from audit-style-kernel (M236, included since M244) |
| `contract.rs` (`#[path]` include) | shared StyleRecord v2/v1 constants + keyword tables/lookup from audit-style-kernel (M272, included since M295) |
| `easing.rs` | CSS Easing Level 1 port (`evaluate_timing_function`) |
| `key1.rs` | KEY1 blob decoder + declaration block parser |
| `tree.rs` | AnimNodeRow decoder/validator (bounds, pseudo, cycles) |
| `anim.rs` | UST1 `animations` row → structured animation/transition records |
| `style_row.rs` | StyleRecord v2 paint/ref decoding + static shadow/transform split |
| `sample.rs` | `sampleAnimatedStyle` port (pure per-time sampling) |
| `transition.rs` | `createTransitionRegistry` / `sampleTransitionTrack` port |
| `output.rs` | apply overrides to a 128-word row + maintain output UST1 tables |
| `extension.rs` (feature `anim-v2`) | `ANC1` context header/parse + `ANM1` metadata block encoder, override masks, track value encoding |
| `session.rs` | `KernelSession` (atomic mutating calls, output buffers, registry) |
| `wasm_abi.rs` | 12 `air_anim_*` C ABI exports (feature `wasm-abi`, default on) |
| `core_embed.rs` | rlib embedding surface (`EXPORT_FUNCTION_NAMES`, `init`, …) |

## Build and test

```bash
# Rust unit tests (includes the reused values parser tests)
cargo test --offline --locked --manifest-path crates/audit-anim-kernel/Cargo.toml

# Rust tests with the opt-in anim-v2 ABI extension (context + metadata)
cargo test --offline --locked --features anim-v2 --manifest-path crates/audit-anim-kernel/Cargo.toml

# Standalone wasm (deterministic release build)
cargo build --release --target wasm32-unknown-unknown --offline --locked \
  --manifest-path crates/audit-anim-kernel/Cargo.toml
cp crates/audit-anim-kernel/target/wasm32-unknown-unknown/release/audit_anim_kernel.wasm \
  crates/audit-anim-kernel/dist/audit_anim_kernel.wasm

# JS ABI / parity / negative / hygiene suites (need the committed dist wasm)
node --test test/air-anim-kernel/
```

Building without the default `wasm-abi` feature (`--no-default-features`)
omits the `#[no_mangle]` exports and keeps only the Rust API / `core_embed`
initializer for future linking into `audit-core` (`CAP_ANIM = 0x400`).
`--features anim-v2` (default off) enables the extended `air_anim_sample`
flags without changing the 12-function export surface; the default build
rejects flag bits 2/3 as unknown.

Committed dist provenance: `dist/audit_anim_kernel.wasm` 15 exports
(12 functions + `memory` / `__data_end` / `__heap_base`), 0 imports,
470,077 B, sha256
`ab73945be05c03c8d318a10cfef3b21d56f8eddb1c5653fdaa49e90eca0dbc28`
(M435 rebuild accepting StyleRecord v2 schema rev 2 rows: words 126/127
extras payload validated against the rev2 known mask `0xFFFFF` + enum ranges
+ textGradient presence bit, rev1/rev2 word 125 rule kept, `output.rs`
recomputes word 125 for `schema_rev >= 1`; built in-place from worktree
wt-435 with two fresh `CARGO_TARGET_DIR`s producing identical bytes; export
surface 15 exports / 12 functions / 0 imports unchanged; M435 also
deterministically rebuilt `crates/audit-core/dist-v2` (2,358,756 B),
`dist-v3` (2,404,605 B), `dist-v4` (2,439,332 B) and `dist-v5` (2,597,230 B)
with the frozen 12-function `air_anim_*` surface; previous M295 rebuild
provenance: 469,859 B, sha256
`7791d3115b210e8a518fc494d97ee67dde31dd35948e6e301ad61b69ccca5f89`
(adding the M272 `contract.rs` path include required by the
M272 `values.rs` `crate::contract::*` alignment/vertical-align keyword
checks; built in-place from worktree wt-295 with two fresh
`CARGO_TARGET_DIR`s producing identical bytes; export surface 15 exports /
12 functions / 0 imports unchanged; unchanged by M307, which enabled
`anim-v2` only in the unified core `abi-v2`/`abi-v3` profiles and rebuilt
`crates/audit-core/dist-v2` (2,349,007 B) and `dist-v3` (2,394,631 B) with
the 12-function surface unchanged; previous M279 rebuild with default
features: 469,859 B, sha256
`d17954014dd009199fed5f0b6b7afa25ddd183114fea90d9bbde812aca64873d` — same
size, the sha differs because builds embed the checkout source path (see
ABI.md); the M279 `anim-v2` feature build is 480,334 B, sha256
`420a501cfa1dbced7f713454c95f926f6c359d6035d5a73c7ee6cebb5499cdde`, same
15 exports / 0 imports, not committed; previous M244 rebuild after adding
the `grid.rs` path include required by the M236 `values.rs` grid shorthand
expansion: 468,851 B, sha256
`214b1e0eab2d90e1e4071ca7d9cbd0f03768fc5d2f32d46b4d595a967b4713d6`;
previous M224 rebuild against the renumbered audit-ust1 gridTracks mask:
439,021 B, sha256
`06ac74b2382396ef203b8dd2a1e96e7469fe5c2c4b1459d973b0ee57eefbce64`;
previous M203 rework r1 provenance: 438,173 B, sha256
`f61d8671343d989ac9e5117ec23fa480231e994a95f1a302f3b5aea12f202bb9`;
see ABI.md for the cross-checkout path caveat).

## Known scope limits (as delivered)

- The default build has no viewport / root-font-size / startMs / pause-elapsed
  context; sampling uses the JS defaults (`viewport {0,0}`, `rootFontSize 16`,
  `startMs 0`, `percentBase = fontSize`) exactly as `sampleAnimatedStyle`
  does when those inputs are omitted. With `--features anim-v2`,
  `SAMPLE_FLAG_CONTEXT` carries all of these (see ABI.md).
- The default build exposes no transition counters or active track list;
  `inspect().tracks` needs the `anim-v2` `SAMPLE_FLAG_METADATA` block, and
  overrides whose sampled value equals the static row are only recoverable
  from its `overrideMask` (row diffing undercounts them).
- Output side tables are emitted only when a transform/shadow/textShadow
  override was applied; the returned stream is a full re-encoding of the
  input document plus appended rows (input streams that cannot be
  re-encoded are rejected at `set_side_tables`).
- `air_anim_sample` consumes two input tables from one staging allocation
  (`air_anim_input_ensure(styleBytes + nodeBytes)`; nodes at
  `base + styleBytes`). With `SAMPLE_FLAG_CONTEXT`, the node table includes
  the 16-word `ANC1` header and trailing pause entries in `nodeBytes`. See
  `ABI.md`.
- The JS production adapter (`src/air-runtime/anim-kernel-adapter.mjs`) and
  JS tests (`test/air-anim-kernel/**`) do not consume the `anim-v2` flags
  yet; wiring them is a follow-up outside this crate.
- Wired into `audit-core` since M211 (core `abi-v2` / `abi-v3` profiles,
  `default-features = false` + `wasm-abi`, frozen 12-function surface). M307
  also enables `anim-v2` inside core `abi-v2` (inherited by `abi-v3`), so
  the committed `dist-v2`/`dist-v3` cores accept flag bits 2/3; the
  standalone `dist/audit_anim_kernel.wasm` remains a default-features build
  and rejects them. Host/runtime sampler wiring of the extension flags is a
  separate follow-up (adapter scope).
