# audit-style-kernel (PoC, Slice 1 — prototype, not wired to the runtime)

Standalone Rust prototype for the ADR-030 / M8-survey style kernel slice:

- native **APR1 v1** decode (mirrors `tools/air-compiler/precompiled-rules.mjs`),
- **bucket-indexed selector matching** (rightmost-compound bucket index; full
  APR1 selector AST: type/universal/id/class/attr operators with `i` flag,
  `:not/:is/:where`, `:has` relative chains, `:nth-child/-last-child/-of-type/
  -last-of-type` with `of`, structural pseudos, state pseudos via per-node
  state bits, descendant/child/adjacent/general-sibling combinators, media
  bounds objects + dimension/pointer/hover/reduced-motion media strings),
- **cascade**: UA default rules + `[hidden]`, author rules (specificity/order),
  `!important`, inline declarations, custom properties + `var()` fallback,
  longhand expansion for `margin/padding/inset/border-width/border-radius/
  border/border-<side>/overflow/flex/gap/text-stroke`, CSS-wide keywords,
  inherited property propagation. `display:grid` + grid-related declarations
  are out of slice and report the typed row error `2` when they need grid side
  rows.
- **StyleRecord v2 128-word emission** (identical word layout to
  `src/air-contracts/style-record-v2.mjs` + the paint/font words 86..107 and
  side refs 108..119 from `src/air-style/style-record-v2-emit.mjs`) and
  **typed side tables** (raw row shapes, canonical dedup, 1-based ids):
  implemented in this slice: `gradients` (linear / repeating-linear),
  `shadows` (box/text/combined), `transforms`, `clipShapes` (polygon/inset/
  circle/ellipse), `filters`, `backdropFilters`, `backgroundLayers`
  (gradient / url layers, size/position/repeat/clip/origin/attachment),
  `textExtras`, `tableStyles`, `images`. `gridTracks` and `animations` stay
  empty in this slice.

No runtime wiring: `StyleResolver` / `resolver.mjs` / `selector.mjs` /
`style-record-v2-emit.mjs` are untouched. Nothing here is wired into
`src/air-assembly` or the WX engine bundle.

## Out-of-slice (fail-closed typed row errors, never silent defaults)

Per-node error codes returned by `air_style_errors_ptr` (also `NodeError`):

- `0` OK
- `1` non-representable in the rev-0 128-word schema (e.g. unresolved
  percentage `calc()` flex-basis decomposition, `linear` length with a nonzero
  percentage and px term in a side row whose fixed `SideLength` row has no
  `pxTerm` slot, non-finite values)
- `2` unsupported feature: `rotate`/`skew` transforms, radial/conic gradients,
  `env()`/safe-area lengths, `animation`/`transition` (+ longhands), grid
  templates/lines with non-`none` values, `background-position` 3/4-value
  edge+offset forms, `object-position` 3/4-value forms, extended CSS length
  units / hsl/hwb/lab/color()/color-mix colors, `caption-side` keywords
  outside top/bottom/left/right, pseudo-element selectors (never matched as
  element selectors)

Rows with an error keep the previous zeroed record (no partial/silent data).

## ABI (wasm32-unknown-unknown, 0 imports, ~394 KB)

Exports (`air_style_*` namespace):

- `air_style_abi_version() -> 1`
- `air_style_session_new() -> handle` / `air_style_session_free(handle)`
- `air_style_input_ensure(len) -> ptr` (shared input scratch; write bytes at
  `ptr` then pass `(ptr, len)`; always re-read `memory.buffer`)
- `air_style_register_rules(handle, ptr, len) -> status` (0 OK, 1..9 APR1
  error codes matching JS `decodePrecompiledRules` acceptance; 6/7 map to
  `TypeError`, the rest to `RangeError`; atomic: on error previous rules stay)
- `air_style_set_tree(handle, ptr, len) -> status` (0 OK, `100 + tree_err`)
- `air_style_resolve(handle) -> status` (0 OK; 20 rules missing, 21 tree
  missing)
- `air_style_node_count(handle)`, `air_style_styles_ptr(handle)` (node_count *
  128 u32 words, one row per AST1 node; non-element nodes are zero rows),
  `air_style_errors_ptr(handle)` (node_count u32 row errors),
  `air_style_recomputed_count(handle)`
- `air_style_side_bytes_ptr/len(handle)` (SST1 raw side-table dump),
  `air_style_side_row_count(handle, kind 0..11)`

Pointers are valid until the next mutating call.

### AST1 tree snapshot (input, `src/tree.rs` documented)

Header `AST1`, version 1, node_count, viewport w/h f64, defaultFontSize f64,
flags (bit0 UA defaults), then per node: parent i32 (-1 root), kind u8
(0 element / 1 text / 2 document / 3 comment), flags u32 (bit0 disabled,
bit1 checked, bit2 non-empty text), pseudo_state_bits u32 (hover=1, active=2,
focus=4, focus-visible=8, focus-within=16, disabled=32, checked=64, enabled=128),
tag/id/class strings, attributes, inline declarations. Strings are u32 UTF-16
code-unit length + LE u16 units. Nodes are parent-before-child, node 0 root.

### SST1 side-table dump (`src/side_tables.rs` documented)

`SST1`, version 1, 12 tables in `SIDE_TABLE_KIND` order; each row encodes the
raw JS emitter row fields in binary order (f64 for numbers, u32 for integer
ids/enums, nested lengths/axes/colors/arrays). The Node adapter
(`test/air-style-kernel/wasm.mjs`) decodes SST1 and compares it directly with
`context.tables` produced by `style-record-v2-emit.mjs`.

## Build / test

```bash
cd crates/audit-style-kernel
CARGO_TARGET_DIR=target cargo test --offline --locked            # Rust unit tests
CARGO_TARGET_DIR=target cargo build --release --offline --locked --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/audit_style_kernel.wasm dist/audit_style_kernel.wasm
cd ../..
node --test test/air-style-kernel/parity.test.mjs \
            test/air-style-kernel/hygiene.test.mjs \
            test/air-style-kernel/negative.test.mjs
```

(Note: Node 24's `node --test` takes file/glob arguments; pass
`test/air-style-kernel/*.test.mjs` instead of the bare directory.)

## Verification status

- `cargo test --offline --locked`: 21 passed / 0 failed (APR1 decode, values,
  selector, cascade, emit, side-table interning/serialization).
- `node --test test/air-style-kernel/*.test.mjs`: 8 passed / 0 failed:
  - APR1 decode parity: valid corpus table + truncation/header corruptions +
    every single-byte mutation (accept/reject parity with JS; error kind
    parity on structural corruptions);
  - corpus parity: 128-word StyleRecord v2 rows for every element node +
    decoded v2 views + raw side tables (10 implemented tables, all
    non-empty) deep-equal to JS `StyleResolver` + `style-record-v2-emit.mjs`;
  - mutation teeth: one flipped word in the expected record and one rule
    declaration change are detected;
  - determinism: repeated runs/fresh sessions produce identical bytes;
  - hygiene: wasm 0 imports, expected `air_style_*` export surface, JS ↔
    `contract.rs` word/unit/enum/ref cross-check;
  - fail-closed negatives: unsupported nodes report error 2 with zeroed rows
    while supported siblings still resolve; invalid APR1/tree rejected.
- wasm artifact: `dist/audit_style_kernel.wasm` (394,029 B, sha256
  `e507b2a320b917368fec4407b62a3abd153d66cfa822f36e3e4d15325a381658`),
  0 imports, 18 exports (`memory`, 15 `air_style_*`, `__data_end`,
  `__heap_base`).

Honest limits: this is a Node/wasm parity slice only — no browser Chrome
profiling, no WX L3/L4 run, no incremental dirty/expansion semantics, no
performance claims, and no runtime wiring. The corpus is a synthetic subset,
not real-game CSS; unsupported features are listed above and fail closed.
