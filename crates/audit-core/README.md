# audit-core — unified persistent core (P6 bootstrap)

Single Rust `cdylib` + `rlib` wasm core that will combine
`audit-layout-kernel`, `audit-style-kernel`, `audit-render-plan-kernel` and
`audit-font-shaper` into one module with one shared linear memory and 0
imports. This bootstrap skeleton creates the crate, pins the namespace/export
contract, and exports the core ABI; no namespace is linked yet.

## Current exports (bootstrap build)

- `air_core_abi_version() -> u32` — returns `1`.
- `air_core_capabilities() -> u32` — linked-namespace bitmask; returns `0`
  in the bootstrap build (no namespace linked yet):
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

The full 109-function union contract (2 core + 34 + 15 + 43 + 15, names
preserved verbatim) is in [`ABI.md`](ABI.md).

## File map

- `Cargo.toml`, `Cargo.lock` — isolated `[workspace]`, `cdylib` + `rlib`, no
  dependencies, `opt-level = "s"`, LTO, `codegen-units = 1`, `panic = "abort"`,
  `strip = true`.
- `src/lib.rs` — core ABI version/capability constants and the two
  `#[no_mangle] extern "C"` core exports.
- `src/layout.rs`, `src/style.rs`, `src/render_plan.rs`, `src/font.rs` —
  namespace skeleton modules pinning the export-name lists (34 / 15 / 43 / 15)
  and capability bits; the namespace implementations are linked in later.
- `tests/abi_contract.rs` — unit tests for core ABI version/capabilities,
  capability bits, export counts (109 unique names, prefixes), and
  `ABI.md` coverage.
- `scripts/build-wasm.mjs` — offline/locked wasm release build, dist install,
  verification, and optional two-build determinism check.
- `scripts/verify-wasm.mjs` — 0-import / export-surface / ABI behavior
  verifier for `dist/audit_core.wasm`.
- `dist/audit_core.wasm` — committed bootstrap wasm artifact.

## Build and test

```bash
cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml
node crates/audit-core/scripts/build-wasm.mjs
node crates/audit-core/scripts/build-wasm.mjs --deterministic
node crates/audit-core/scripts/verify-wasm.mjs crates/audit-core/dist/audit_core.wasm
```

`build-wasm.mjs` builds with
`cargo build --release --offline --locked --target wasm32-unknown-unknown`,
copies `audit_core.wasm` to `dist/`, and verifies the artifact.
`--deterministic` performs two fresh-target-directory rebuilds and requires
byte-identical output; `--verify-only` checks the committed artifact without
building.

## Provenance (bootstrap)

- `dist/audit_core.wasm`: 158 B, sha256
  `cd8bebd7bd3e379b9c8248b9d99f1c75222aea8619782fdb32be3158fa88b441`,
  0 imports, exports `memory`, `__data_end`, `__heap_base`,
  `air_core_abi_version` (-> 1), `air_core_capabilities` (-> 0).
- Size/sha256 are provenance only (no asserted size budget).
- Byte-identical rebuild holds for two fresh `CARGO_TARGET_DIR` offline
  `--locked` builds of the same source path; cross-path builds embed source
  paths and are not byte-pinned (M1406 note in
  `.github/workflows/pr-gate.yml`), so cross-path verification checks exports
  and ABI behavior.
