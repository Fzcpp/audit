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

## Handoff segment registry (M230, Stage 5 S5-0)

`audit_arena::handoff` (`src/handoff.rs`) adds a thread-local, fixed 64-entry
registry of read-only typed segment descriptors for session-owned heap
outputs. It is independent of the four arena slots: slots stay namespace
input staging, and the pinned constants (4 slots, `SLOT_ALIGN = 64`, min
capacity 0, `ARENA_MAX_BYTES = 64 MiB`) are unchanged. Heap-backed segment
buffers are not moved by arena relocation.

- `SegmentDesc` is 32 bytes: 8 LE `u32` — `id, kind, slot, owner_handle,
  owner_generation, ptr, len, align`. `ptr` is the linear-memory byte offset
  (`0` when `len == 0`); `align` is a power of two in `1..=64` (`> 64` fails
  closed with `MISALIGNED`).
- Kinds `1..=12`: `STYLE_ROWS`, `STYLE_UST1`, `LAYOUT_ROWS`, `LAYOUT_LINES`,
  `LAYOUT_GLYPHS`, `LAYOUT_TEXT_OUT`, `FONT_ADVANCES`, `LAYOUT_STICKY`,
  `LAYOUT_PSEUDO`, `LAYOUT_CLIP_WORDS`, `LAYOUT_TREE_LINKS`,
  `LAYOUT_CHILDREN`.
- Stable error codes `0..=10`: `OK`, `INVALID_ID`, `KIND_MISMATCH`,
  `LEN_MISMATCH`, `MISALIGNED`, `STALE_GENERATION`, `STALE_EPOCH`,
  `TABLE_FULL_OR_OOM`, `INVALID_OWNER`, `INVALID_ARGUMENT`, `UNSUPPORTED`.
- Public API: `publish(slot, owner_ns, owner_handle, owner_generation, kind,
  ptr, len, align) -> Result<u32, SegmentError>`, `desc(id)`, `resolve(id,
  kind, expected_len, align) -> Result<&[u8], SegmentError>`, `validate(id,
  kind, expected_len, align)`, `ptr(id)`, `release(id)` (single-use),
  `invalidate_owner(slot, handle)`, `invalidate_all(slot)`, `count()`,
  `epoch()`, `reset_thread_for_test()`.
- `publish_batch(&[SegmentSpec]) -> Result<Vec<u32>, SegmentError>` (M241)
  publishes several segments atomically for multi-kind owner replace (style
  two kinds, layout seven kinds). `SegmentSpec` carries the same fields as
  `publish` (`slot, owner_ns, owner_handle, owner_generation, kind, ptr, len,
  align`; `SegmentSpec::new(...)` mirrors the positional order). All specs are
  validated statically first with `publish`'s rules and error order; specs of
  one owner `(slot, owner_ns, owner_handle)` must share one generation (mixed
  generations -> `STALE_GENERATION`) and may not repeat a kind
  (`INVALID_ARGUMENT`); a batch generation older than a live segment of the
  same owner fails with `STALE_GENERATION`. Capacity is checked with every
  prior live segment of the batch's owners counted as reclaimed
  (`TABLE_FULL_OR_OOM` when post-batch live count exceeds 64). On success all
  prior live segments of those owners are retired (`STALE_GENERATION`, unless
  their slot is recycled), new segments commit in spec order with consecutive
  monotonic ids, and the epoch bumps once; any error leaves entries, ids and
  epoch untouched. An empty batch is a no-op returning `Ok(vec![])`.
- Ownership: owner identity is `(slot, owner_ns, owner_handle)`;
  `owner_handle == 0` is accepted only for the font global engine (`Font`
  slot + `OWNER_NS_FONT`). A newer `owner_generation` invalidates the owner's
  prior live segments (`STALE_GENERATION`); publishing an older generation
  fails closed; `invalidate_owner` invalidates the owner's live segments
  (`STALE_GENERATION`), `invalidate_all` invalidates a slot (`STALE_EPOCH`).
- `resolve` returns a slice borrowed from the producer buffer for the call
  only (zero-copy); producers must call `invalidate_owner` before mutating or
  freeing, and consumers copy once into their own persistent state.
  Zero-length segments are never dereferenced.
- Kernel wiring and the `air_arena_*` exports are follow-up missions.

## Build and test

```bash
cargo test --offline --locked --manifest-path crates/audit-arena/Cargo.toml
```

## Status

M170 Phase 1 only: leaf crate extraction + singleton API. The four namespace
input exports are not routed through the singleton yet (Phase 2 follow-up),
and no `dist/*.wasm` artifact is rebuilt in this step.
