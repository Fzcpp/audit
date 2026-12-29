# audit-arena — CoreArena leaf crate (M170)

Zero-dependency `rlib` holding the canonical `CoreArena` shared linear-memory
byte arena (extracted from `crates/audit-core/src/arena.rs` by M170). It is
depended on by `audit-core` and the four kernel crates
(`audit-font-shaper`, `audit-style-kernel`, `audit-layout-kernel`,
`audit-render-plan-kernel`) so that, once linked into the final wasm module,
one thread-local arena backs every namespace. No wasm exports are added here
and the 112-export core ABI contract is unchanged.

`audit-core/src/arena.rs` is a `pub use audit_arena::*;` re-export, so existing
`audit_core::arena::*` imports keep working.

## Canonical protocol

- Four fixed namespace slots in deterministic order: `Font`, `Style`,
  `Layout`, `Render` (`ArenaSlot::ALL`).
- `SLOT_ALIGN = 64` bytes: every slot offset, capacity and base pointer is
  64-byte aligned; `ARENA_MAX_ALIGN = SLOT_ALIGN` (align `> 64` is rejected
  fail-closed as `InvalidAlignment`).
- Minimum slot capacity is `0` (an empty slot consumes no bytes).
- Total arena cap `ARENA_MAX_BYTES = 64 MiB`, fail-closed: an over-cap request
  returns `ArenaError::OutOfMemory` and leaves layout, capacities and cursors
  unchanged.
- Exact align-up growth repacks all slots in fixed order and bumps
  `relocation_epoch` once per capacity change; every slot's cursor bytes are
  copied to the new location and existing reservations/pointers become stale.

## Thread-local singleton API

The singleton is a per-thread `CoreArena` (in wasm: one arena in the single
shared linear memory). `CoreArena` itself stays a plain value type with no
global state, so tests can construct independent arenas.

- `stage_ensure(slot, min_bytes) -> Result<*mut u8, ArenaError>` — ensure
  capacity for `min_bytes`, reset only that slot's cursor, and return the slot
  base pointer. On success the slot cursor (`used`) equals `min_bytes`, so
  repeated staging of the same slot starts at the slot base (no unbounded
  per-frame growth) and relocation copies the staged bytes of other slots.
  Over-cap requests fail closed with `ArenaError::OutOfMemory` and leave the
  arena unchanged.
- `ptr(slot) -> *mut u8` — 64-byte-aligned slot base pointer (valid until the
  next mutating singleton call; gate reads/writes on `capacity(slot) > 0`).
- `capacity(slot) -> usize` — byte capacity of `slot`.
- `total_bytes() -> usize` — logical arena size (sum of slot capacities,
  `<= ARENA_MAX_BYTES`).
- `slot_layout() -> ArenaLayout` — snapshot of offsets, capacities, used
  bytes, total size and relocation epoch.

## Build and test

```bash
cargo test --offline --locked --manifest-path crates/audit-arena/Cargo.toml
```

## Status

M170 Phase 1 only: leaf crate extraction + singleton API. The four namespace
input exports are not routed through the singleton yet (Phase 2 follow-up),
and no `dist/*.wasm` artifact is rebuilt in this step.
