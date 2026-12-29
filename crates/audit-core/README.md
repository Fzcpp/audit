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
= 2, `air_core_capabilities` = `0xffe`).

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

## File map

- `Cargo.toml`, `Cargo.lock` — isolated `[workspace]`, `cdylib` + `rlib`,
  path dependencies on the `audit-arena` leaf crate and the four v1 kernel
  crates (`audit-ust1` is linked transitively by `audit-layout-kernel` (M229
  UST1 side-table consumer), `audit-style-kernel`, `audit-render-plan-kernel`
  and `audit-anim-kernel` with `default-features = false`), `opt-level = "s"`, LTO,
  `codegen-units = 1`, `panic = "abort"`, `strip = true`. Feature `abi-v2`
  (default off) additionally enables `audit-layout-kernel/abi-v2`,
  `audit-render-plan-kernel/abi-v2`, `audit-hit-kernel/wasm-abi`,
  `audit-svg-kernel/wasm-abi`, `audit-svg-kernel/core-embed` and
  `audit-anim-kernel/wasm-abi`; the hit/svg/anim crates are linked with
  `default-features = false`.
- `src/lib.rs` — core ABI version/capability constants (v1 `1` / `0x7e` by
  default; v2 `2` / `0xffe` under feature `abi-v2`), the two
  `#[no_mangle] extern "C"` core exports, and `init_linked_namespaces`, which
  calls each namespace's init/force-link hook.
- `src/layout.rs`, `src/style.rs`, `src/render_plan.rs`, `src/font.rs` —
  namespace modules re-exporting the linked kernel's `core_embed`, pinning
  the export-name lists (34 / 15 / 43 / 15 under v1; layout 40 and
  render-plan 52 under `abi-v2`) and capability bits, and calling the
  kernel's `init` / `force_link`.
- `src/hit.rs`, `src/svg.rs`, `src/anim.rs` — feature `abi-v2` namespace
  modules for the 11 `air_hit_*`, 9 `air_svg_*` and 12 `air_anim_*` exports
  (re-export each kernel's `core_embed`, pin the export-name lists and
  capability bits `CAP_HIT_TEST` / `CAP_SVG` / `CAP_ANIM`, and call `init`).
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
  (`#[cfg(feature = "abi-v2")]`) v2 live-linkage tests pin the 40 / 52 / 11
  / 9 / 12 export tables, 156-function union, `0xffe` capabilities and
  hit/svg/anim init + session lifecycles.
- `scripts/build-wasm.mjs` — offline/locked wasm release build, dist install,
  verification, and optional two-build determinism check (`--abi 1|2`,
  `--out-dir`, `--verify-only`).
- `scripts/verify-wasm.mjs` — 0-import / exact-112-export (v1) or
  exact-159-export (v2) / ABI behavior verifier for `dist/audit_core.wasm`
  or `dist-v2/audit_core.wasm`.
- `dist/audit_core.wasm` — committed linked v1 wasm artifact.
- `dist/audit_core.wasm.br` + `dist/wasm-core-pack.manifest.json` —
  committed deterministic Brotli twin of the v1 wasm and its core-pack
  manifest (schema `audit-wasm-core-pack/1`; M173, refreshed by M179,
  refreshed by M195, refreshed by M227, refreshed by M224, refreshed by
  M234, refreshed by M239, refreshed by M244, see Provenance).
- `dist-v2/audit_core.wasm` + `dist-v2/audit_core.wasm.br` +
  `dist-v2/wasm-core-pack.manifest.json` — committed deterministic core ABI
  v2 artifact (M211, refreshed by M227, refreshed by M224, refreshed by M234,
  refreshed by M239, refreshed by M244; 159 exports / ABI 2 / `0xffe`) and
  its Brotli twin and manifest.

## Build and test

```bash
cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-core/Cargo.toml
node crates/audit-core/scripts/build-wasm.mjs
node crates/audit-core/scripts/build-wasm.mjs --deterministic
node crates/audit-core/scripts/verify-wasm.mjs crates/audit-core/dist/audit_core.wasm
node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic
node crates/audit-core/scripts/verify-wasm.mjs --abi 2 crates/audit-core/dist-v2/audit_core.wasm
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --br-auto --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --br-required --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist-v2/audit_core.wasm --abi 2 --br-required --probe-abi
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist/audit_core.wasm --out crates/audit-core/dist
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v2/audit_core.wasm --out crates/audit-core/dist-v2
```

`build-wasm.mjs` builds with
`cargo build --release --offline --locked --target wasm32-unknown-unknown`,
copies `audit_core.wasm` to `dist/` (or `dist-v2/` with `--abi 2`, appending
`--features abi-v2`), and verifies the artifact for the selected ABI profile.
`--deterministic` performs two fresh-target-directory rebuilds and requires
byte-identical output; `--verify-only` checks the committed artifact without
building.

## Provenance

- `dist/audit_core.wasm`: 1707811 B, sha256
  `a75d7d164dbb392e7322199283f515a79270f7d0b715c6bf45f8720cab8bc46f`,
  0 imports, 1 memory, 112 exports (`memory`, `__data_end`, `__heap_base` +
  109 function exports), `air_core_abi_version` (-> 1),
  `air_core_capabilities` (-> 0x7e). Rebuilt deterministically by M244
  (two fresh-target offline `--locked` builds byte-identical) against the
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
  refreshed by M244):
  deterministic Brotli twin of the committed `dist/audit_core.wasm`,
  produced by `tools/wasm-pack/pack-wasm-br.mjs --core` (schema
  `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic):
  462449 B, sha256
  `36c3c4bb9170572dabd262a9019509a13352df02368aa03850a0b543bdf2a423`,
  ratio 0.2708 vs the 1707811 B raw wasm (previous M239 twin: 449732 B /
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
  refreshed by M234, refreshed by M239, refreshed by M244):
  2278696 B, sha256
  `1ad647b431f93dadf61cd3eea990d0cafa0b9679eb33dabe92982a4f3afe0efc`,
  0 imports, 1 memory, 159 exports (`memory`, `__data_end`, `__heap_base` +
  156 function exports), `air_core_abi_version` (-> 2),
  `air_core_capabilities` (-> 0xffe). Rebuilt deterministically by M244 via
  `node crates/audit-core/scripts/build-wasm.mjs --abi 2 --deterministic`
  (two fresh-target offline `--locked` builds byte-identical, both sha256
  `1ad647b431f93dadf61cd3eea990d0cafa0b9679eb33dabe92982a4f3afe0efc`)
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
  together by M227, M224, M234, M239 and M244; the `abi-v2` feature stays
  default off, so the default build keeps 112 exports / ABI 1 / `0x7e` and
  the v2 build keeps 159 exports / ABI 2 / `0xffe`.
  `test/air-core-gate/core-v2-dist-pin.test.mjs` and
  `test/air-kernel-core/core-abi-v2-artifact.test.mjs` pin the v2 artifact,
  twin/manifest, CLI gates, live loader/bootstrap profiles and v1
  export-surface separation.
- `dist-v2/audit_core.wasm.br` (M211, refreshed by M227, refreshed by
  M224, refreshed by M234, refreshed by M239, refreshed by M244):
  deterministic Brotli twin of the
  committed `dist-v2/audit_core.wasm`, produced by
  `tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist-v2/audit_core.wasm --out crates/audit-core/dist-v2`
  (schema `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic):
  573037 B, sha256
  `10e6a6895a301d021cd1bfd9e9e54adcc71ef9e793d2ecaca3418f202c79eace`,
  ratio 0.2515 vs the 2278696 B raw wasm (previous M239 twin: 558910 B /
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
