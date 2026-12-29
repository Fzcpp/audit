# audit-core — unified persistent core (P6)

Single Rust `cdylib` + `rlib` wasm core combining `audit-layout-kernel`,
`audit-style-kernel`, `audit-render-plan-kernel` and `audit-font-shaper` into
one module with one shared linear memory and 0 imports. All four kernels are
linked as path dependencies; each namespace module re-exports the kernel's
`core_embed` surface and invokes its `init` / `force_link` hook so all 107
C ABI exports survive LTO and wasm section GC.

## Current exports (linked build)

- `air_core_abi_version() -> u32` — returns `1`.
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

## File map

- `Cargo.toml`, `Cargo.lock` — isolated `[workspace]`, `cdylib` + `rlib`,
  path dependencies on the `audit-arena` leaf crate and the four kernel
  crates (`audit-ust1` is linked transitively by `audit-style-kernel` with
  `default-features = false`), `opt-level = "s"`, LTO,
  `codegen-units = 1`, `panic = "abort"`, `strip = true`.
- `src/lib.rs` — core ABI version/capability constants, the two
  `#[no_mangle] extern "C"` core exports, and `init_linked_namespaces`, which
  calls each namespace's init/force-link hook.
- `src/layout.rs`, `src/style.rs`, `src/render_plan.rs`, `src/font.rs` —
  namespace modules re-exporting the linked kernel's `core_embed`, pinning
  the export-name lists (34 / 15 / 43 / 15) and capability bits, and calling
  the kernel's `init` / `force_link`.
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
  a linked-namespace ABI smoke, and `ABI.md` coverage.
- `scripts/build-wasm.mjs` — offline/locked wasm release build, dist install,
  verification, and optional two-build determinism check.
- `scripts/verify-wasm.mjs` — 0-import / exact-112-export / ABI behavior
  verifier for `dist/audit_core.wasm`.
- `dist/audit_core.wasm` — committed linked wasm artifact.
- `dist/audit_core.wasm.br` + `dist/wasm-core-pack.manifest.json` —
  committed deterministic Brotli twin of the wasm and its core-pack
  manifest (schema `audit-wasm-core-pack/1`; M173, refreshed by M179,
  refreshed by M195, see Provenance).

## Build and test

```bash
cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml
node crates/audit-core/scripts/build-wasm.mjs
node crates/audit-core/scripts/build-wasm.mjs --deterministic
node crates/audit-core/scripts/verify-wasm.mjs crates/audit-core/dist/audit_core.wasm
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --br-auto --probe-abi
node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --br-required --probe-abi
node tools/wasm-pack/pack-wasm-br.mjs --core --in crates/audit-core/dist/audit_core.wasm --out crates/audit-core/dist
```

`build-wasm.mjs` builds with
`cargo build --release --offline --locked --target wasm32-unknown-unknown`,
copies `audit_core.wasm` to `dist/`, and verifies the artifact.
`--deterministic` performs two fresh-target-directory rebuilds and requires
byte-identical output; `--verify-only` checks the committed artifact without
building.

## Provenance

- `dist/audit_core.wasm`: 1585210 B, sha256
  `4a937cbcddf02979a08ec1fcbd49369826b4461d765a7c9da5145448a94bc7a7`,
  0 imports, 1 memory, 112 exports (`memory`, `__data_end`, `__heap_base` +
  109 function exports), `air_core_abi_version` (-> 1),
  `air_core_capabilities` (-> 0x7e). Rebuilt deterministically by M195
  (two fresh-target offline `--locked` builds byte-identical) from the
  merged base carrying M180 `audit-font-shaper` Font-slot arena input
  staging (192752 B standalone, sha256
  `69bf392e8e1dde3a933fab2eac68938f1039e29f2a4777e73fc4fd46f7785cc6`) and
  M182 `audit-style-kernel` non-canonical UST1 v1 side-table payload with
  the `audit-ust1` feature gate (`default-features = false`, so the core
  keeps 0 `ust1_*` exports; 615803 B standalone, sha256
  `bcdc24bacbdecda756e1a162d76074116522672a15ac9ebed69ef8d28a90fd6e`);
  those changed kernel rlibs after the previous M179 build at 1523719 B /
  `c326576b5fbdb1515fc6cd2c2810edc0246aae941b6876d20d72934b6fc2c843`
  (which itself followed the M173 build at 1516513 B /
  `c977ebad77d6d2db39ef3c4ecac667748f349d1744474b08b735951570dfccf0`);
  exports 112 / imports 0 / capabilities 0x7e are unchanged.
  `createStyleKernelBridge` resolves the live UST1 v1 payload through the
  unified core (`test/air-kernel-core/style-unified-core-sst1.test.mjs`).
- `dist/audit_core.wasm.br` (M173, refreshed by M179, refreshed by M195):
  deterministic Brotli twin of the committed `dist/audit_core.wasm`,
  produced by `tools/wasm-pack/pack-wasm-br.mjs --core` (schema
  `audit-wasm-core-pack/1`, brotli quality 11 / lgwin 22 / generic):
  433649 B, sha256
  `5cc15a7c4d3e3b59a21310f11120b51380beb587fd75260b3e86b3397ce38fe4`,
  ratio 0.2736 vs the 1585210 B raw wasm; decompresses byte-identically
  to `dist/audit_core.wasm`. The twin and its deterministic manifest
  `dist/wasm-core-pack.manifest.json` are committed together with the
  wasm. `test/air-core-gate/core-dist-pin.test.mjs` pins the twin
  present + round-trip in both `auto` and `required` gate modes and
  re-validates the manifest via `validateCoreManifest`.
- Size/sha256 are provenance only (no asserted size budget).
- Byte-identical rebuild holds for two fresh `CARGO_TARGET_DIR` offline
  `--locked` builds of the same source path; cross-path builds embed source
  paths and are not byte-pinned (M1406 note in
  `.github/workflows/pr-gate.yml`), so cross-path verification checks exports
  and ABI behavior. The same applies to the `.wasm.br` twin: identical
  input bytes + fixed brotli parameters reproduce it byte-for-byte.
