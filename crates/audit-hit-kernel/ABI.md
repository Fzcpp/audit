# audit-hit-kernel — ABI contract (M201, core ABI v2 Phase 5 standalone slice)

Pure-Rust, dependency-free implementation of the `air_hit_*` hit-test
namespace designed in M199 §4, with the hit-test traversal ported from the
unique M194 canonical JS oracle (`src/air-input/hit-test.mjs`; the legacy
`src/air-vnode/hit-test.mjs` re-export module was retired and removed).

Status: standalone crate linked as an rlib into `crates/audit-core`; the
unified runtime loads only `crates/audit-core/dist/audit_core.wasm` (ABI 5,
321 functions + 1 memory = 322 exports, caps 0x7ffffffe) carrying the eleven
`air_hit_*` exports with `CAP_HIT_TEST = 0x100`. The crate's own
`crates/audit-hit-kernel/dist` artifact and the historical ABI 1-4 core
profiles (`crates/audit-core/dist-v1`..`dist-v5`) are retired and deleted.
The core v1 module stayed at 112 exports: linking with `default-features =
false` compiles the crate without the `wasm-abi` feature so zero `air_hit_*`
exports leak into a v1 embedding; the core ABI v2 cutover enables `wasm-abi`
and calls `core_embed::init()`.

License: PolyForm Noncommercial 1.0.0 (same as `lowpoly-game`).

## Provenance and artifact

- Standalone cdylib build (local dev target only; the crate `dist/` directory
  is retired and not committed in the repo): **0 imports**, **14 exports**
  (11 `air_hit_*` functions + `memory`, `__data_end`, `__heap_base`). The
  historical M277 artifact was 62,450 B, sha256
  `1de9a1ce32860f90774ef90dcc4b2045e82d38107e0ac3f28876a0d017e1b38b`
  (unresolved-origin fallback + no epsilon zeroing); size/sha are provenance
  only. Rebuild locally into the Cargo target directory (byte-identical on a
  second clean `CARGO_TARGET_DIR`):

  ```
  cargo build --release --offline --locked --target wasm32-unknown-unknown \
    --manifest-path crates/audit-hit-kernel/Cargo.toml
  ```

- `--no-default-features` wasm build exports only `memory`, `__data_end`,
  `__heap_base` (0 functions; 86 B) — verified, proving the v1-embedding
  zero-leak contract.
- The `size`/`sha` values above are provenance only; no test pins them
  byte-exact (the wasm shape test pins 0 imports and the exact 14 export
  names).

## Feature gating

`Cargo.toml`: `default = ["wasm-abi"]`, `wasm-abi = []`. `src/wasm_abi.rs`
(the eleven `#[no_mangle]` exports) is `#[cfg(feature = "wasm-abi")]`;
`core_embed::init()` returns `STATUS_OK` without touching anything when the
feature is off.

## Export surface (namespace ABI 1, prefix `air_hit_`)

| Export | Signature | Semantics |
|---|---|---|
| `air_hit_abi_version` | `() -> u32` | Always `1` (M199 §4 namespace ABI). |
| `air_hit_session_new` | `() -> u32` | Allocate/reuse an opaque nonzero session handle; `0` on exhaustion. Handles are `index + 1`; freed slots are reused. |
| `air_hit_session_free` | `(handle: u32) -> u32` | Free a session (drops scene and result buffers). `0` on success, `STATUS_INVALID_HANDLE` for `0` / unknown / already-freed. |
| `air_hit_input_ensure` | `(bytes: u32) -> *mut u8` | Per-namespace thread-local staging buffer (no `CoreArena` slot change), 4-byte aligned, at least `bytes` long (`ceil(bytes/4)` u32 words). `null` above the 64 MiB cap (`HIT1_MAX_STAGE_BYTES`) or on allocation failure. `bytes == 0` returns a non-null pointer without allocating. |
| `air_hit_set_scene` | `(handle: u32, ptr: *const u32, word_count: u32) -> u32` | Atomically copy/decode/validate a HIT1 blob (`word_count` u32 words at `ptr`) and replace the scene. On any failure the previous scene and result buffers remain untouched and `last_status` stores the typed code. On success result buffers are cleared and `last_status = 0`. |
| `air_hit_test` | `(handle: u32, x: f32, y: f32, flags: u32) -> u32` | Run the hit test. `flags` bit 0 = `collectAll` (full topmost-first hit list); bit 0 clear = single topmost hit. Bits 1..31 must be 0. Any call clears previous result buffers first. Returns the typed status (also stored in `last_status`). Check order: flags → non-finite point → no scene. |
| `air_hit_hit_count` | `(handle: u32) -> u32` | Number of hit node rows from the last successful `air_hit_test` (0 for invalid handle / no hit). |
| `air_hit_hits_ptr` | `(handle: u32) -> *const u32` | Pointer to hit node-row indices (topmost-first, length `hit_count`); `null` when the count is 0 or the handle is invalid. Valid until the next mutating call on that session or free. |
| `air_hit_path_count` | `(handle: u32) -> u32` | Number of node rows in the topmost hit's element ancestor path. |
| `air_hit_path_ptr` | `(handle: u32) -> *const u32` | Pointer to path node-row indices (`root..target`, element rows only); `null` when the count is 0 or handle invalid. |
| `air_hit_last_status` | `(handle: u32) -> u32` | Typed status of the last mutating call (`STATUS_OK` after `session_new`); `STATUS_INVALID_HANDLE` for an unknown/freed handle. |

`air_hit_set_scene` argument rules: null pointer / `word_count == 0` /
`word_count > HIT1_MAX_WORDS` (16,777,216 words = 64 MiB) / misaligned
pointer / pointer range outside wasm linear memory → `STATUS_INVALID_ARGUMENT`
(2). A non-null pointer with `1..15` words reaches the decoder and returns
`STATUS_HIT1_BAD_LAYOUT` (13).

## Status codes

| Code | Name | Meaning |
|---:|---|---|
| 0 | `STATUS_OK` | success |
| 1 | `STATUS_INVALID_HANDLE` | handle 0 / unknown / freed |
| 2 | `STATUS_INVALID_ARGUMENT` | bad test flags, bad pointer, out-of-range word count |
| 3 | `STATUS_NO_SCENE` | `air_hit_test` before a successful `set_scene` |
| 4 | `STATUS_NON_FINITE_POINT` | test `x`/`y` is NaN or infinite |
| 10 | `STATUS_HIT1_BAD_MAGIC` | word 0 != `0x31544948` ("HIT1") |
| 11 | `STATUS_HIT1_BAD_VERSION` | word 1 != 1 |
| 12 | `STATUS_HIT1_BAD_FLAGS` | unknown header flag bits, or bit 0 != (`transformCount > 0`) |
| 13 | `STATUS_HIT1_BAD_LAYOUT` | truncated header, `totalWords != word_count`, nonzero header reserved words, section offset/stride/bounds/overlap violations |
| 14 | `STATUS_HIT1_OUT_OF_RANGE` | `nodeCount > 1,000,000`; `box_count > 64`; parent/child/style/box/transform/box-coverage references out of range; child CSR sum mismatch |
| 15 | `STATUS_HIT1_BAD_ROW` | reserved words, unknown enum/flags, kind/flag mismatch, tree/CSR inconsistency, invalid style/transform row fields, negative box dimensions |
| 16 | `STATUS_HIT1_NON_FINITE_GEOMETRY` | NaN/Inf box, clip, clip edge overflow, radius, transform matrix, pct, origin value or baked shift |

## HIT1 blob

All words are u32 little-endian; sections are 4-byte aligned by
construction of word offsets.

### Header (16 words)

| Word | Field |
|---:|---|
| 0 | magic `0x31544948` ("HIT1") |
| 1 | version `1` |
| 2 | flags: bit 0 `has transform rows` (must equal `transformCount > 0`); bits 1..31 must be 0 |
| 3 | `totalWords` (must equal the `word_count` argument / word array length) |
| 4 | `nodeCount` |
| 5 | `nodeOffsetWords` |
| 6 | `childCount` |
| 7 | `childOffsetWords` |
| 8 | `styleCount` |
| 9 | `styleOffsetWords` |
| 10 | `boxCount` |
| 11 | `boxOffsetWords` |
| 12 | `transformCount` |
| 13 | `transformOffsetWords` |
| 14 | `reserved0` = 0 |
| 15 | `reserved1` = 0 |

Section rules: a non-empty section must start at word >= 16, stay in bounds
(`offset + count * stride <= totalWords`), and not overlap any other
non-empty section. An empty section (`count == 0`) must carry offset `0` or
any offset in `[16, totalWords]` (ignored). Strides: node 16, child 1, style
128, box 16, transform 20. `nodeCount == 0` with all counts 0 is a valid
empty scene (header only).

### `HitNodeRow` (stride 16 u32 = 64 B)

`[parent i32, child_start u32, child_count u32, node_id i32, style_row u32,
box_start u32, box_count u32, kind u32, flags u32, transform_row u32,
reserved 10..15 = 0]`

- `parent`: `-1` root; otherwise a valid node row index (`>= nodeCount`, self,
  or `< -1` rejected). Children CSR must list exactly the non-root nodes
  once, with matching `parent` fields and no cycles (forest rooted at the
  `parent == -1` rows).
- `kind`: `0` element, `1` text, `2` document, `3` comment. Text and comment
  nodes must have `child_count == 0`; comment and document nodes must have
  `box_count == 0`, `style_row == 0xffffffff` and `transform_row ==
  0xffffffff`. `kind == 1` must agree exactly with flag bit 7.
- `flags`: bit 0 `[hidden]` attribute; bit 1 force `display: none` (host
  override); bit 2 force `position: fixed`; bit 3 force `position: absolute`
  (bits 2+3 together reject); bit 4 `isolation: isolate` stacking-context
  marker; bit 5 style transform / `TRANSFORM_REF` present (even if identity)
  stacking-context marker; bit 6 form-control hidden input
  (`input[type=hidden]`); bit 7 text node; bits 8..31 reserved 0.
- `style_row`: `0xffffffff` none, otherwise `< styleCount`.
- `box_start`/`box_count`: contiguous rows in the box table, `box_count`
  0..64 (fail closed above 64); `box_start + box_count <= boxCount`.
  Box rows are owned in table order: row `box_start + k` must carry
  `node_row == node` and `box_index == k`; every box row must be covered
  exactly once (no orphan rows).
- `transform_row`: `0xffffffff` none, otherwise `< transformCount`.
  Multiple nodes may share a transform row. Document/comment rows carry no
  transform.

### `HitBoxRow` (stride 16 u32 = 64 B)

`[node_row u32, box_index u32, flags u32 (bit0 has_clip_rect), reserved u32
= 0, x f32, y f32, w f32, h f32, clip_x f32, clip_y f32, clip_w f32,
clip_h f32, reserved0..3 u32 = 0]`

- Coordinates are viewport CSS px like layout output (f32 widened to f64 for
  the traversal arithmetic). `x/y/w/h` and clip components must be finite;
  `w/h` (and clip `w/h`) must be non-negative; right/bottom edges must be
  finite. Negative dimensions → `BAD_ROW`; non-finite / edge overflow →
  `NON_FINITE_GEOMETRY`.
- With `has_clip_rect` clear, clip words 8..11 must be 0.
- Multiple boxes per node preserve JS multi-rect semantics (any box hits).
  The node's clip rectangle is the first box (in row order) carrying a clip,
  matching JS `boxesFromRaw` (box 0 wins, otherwise the first later clipped
  box is adopted as the node's clip).

### Style rows (stride 128 u32 = StyleRecord v2 rev0/rev1)

Every style row (used or not) is strict-decoded fail-closed like the render
kernel, extended for rev1:

- word 0 schema rev `0` or `1`. Rev0 requires words 120..127 zero. Rev1
  requires words 126..127 zero, word 120 `displayOverride` <= 21, word 121
  `textOverflow` <= 2, word 122 vertical-align unit <= 6 (unit 0 requires
  word 123 == 0; nonzero unit requires a finite f32 value in word 123),
  word 125 `transformPctFlags` <= `0x0f`; word 124 `fontChainId` is not
  registry-bound in this slice.
- Hit-relevant words read by the kernel:
  - word 1 `display` (codes 0 unset, 1 none, 2 block, 3 inline, 4
    inline-block, 5 flex, 6 inline-flex, 7 grid, 8 inline-grid, 9 table,
    10 list-item, 11 contents, 12 inline-table, 13 table-cell, 14 flow-root);
    rev1 word 120 `displayOverride` supersedes it (0 unset, 1 none, 12
    contents, 5..8 flex/grid family, 2..21 valid keywords).
  - word 2 `position` (0 unset, 1 static, 2 relative, 3 absolute, 4 fixed,
    5 sticky).
  - words 4/5/6 `overflow`/`overflow-x`/`overflow-y` codes (0 unset, 1
    visible, 2 hidden, 3 scroll, 4 auto, 5 clip); x/y unset falls back to the
    shorthand word (which unset falls back to visible). Codes 2..5 clip,
    codes 0/1 do not.
  - words 81/82 `z-index` kind (0 unset, 1 integer = word 82 as i32, 2 auto)
    / value; word 83/84 `opacity` kind (0 unset = 1.0, 1 = finite f32
    clamped to [0, 1]) / value.
  - word 87 `visibility` (0 visible, 1 hidden, 2 collapse); word 88
    `pointer-events` (0 auto, 1 none). Rows hold computed values, so CSS
    inheritance is already baked; no raw-object tri-state is needed.
  - words 101..104 `border-radius` TL/TR/BR/BL numeric px radii (finite f32;
    negative clamped to 0; zero = plain rectangle contract). Unlike the
    legacy JS StyleRecord path that ignored numeric radius slots, HIT1
    applies rounded-rect containment from these four words. The four words
    carry square px corners only: elliptical (`rx != ry`) and percentage
    radii are not representable in StyleRecord v2 rev0/rev1 and are the
    adapter's responsibility (resolve or drop; the hit oracle's plain-object
    semantics accept the same f32-rounded numeric px channel).
  - word 110 `transform-ref`: values other than `0` / `0xffffffff` are a
    stacking-context marker only (the transform geometry comes from
    `HitNodeRow.transform_row`).
- Unread words (colors, margins, etc.) are ignored, except reserved-word and
  enum validation above. Range/kind violations → `BAD_ROW`; NaN radius →
  `NON_FINITE_GEOMETRY`.

### Transform rows (stride 20 u32 = render-compatible layout)

`[matrix a,b,c,d,tx,ty f32, pctW wx,wy f32, pctH hx,hy f32, flags, originX
unit, originX value f32, originY unit, originY value f32, baked_x f32,
baked_y f32, 0, 0, 0]` — identical layout to
`crates/audit-render-plan-kernel/ABI.md` (render transform rows).

- All matrix and percent words must be finite (stricter than render's
  lenient `NaN pct -> 0`: HIT1 fails closed with
  `NON_FINITE_GEOMETRY`).
- `flags`: bit 0 `ORIGIN_PRESENT`, bit 1 `BAKED_SHIFT`; bits 2..31 and
  reserved words 17..19 must be 0.
- Origin axes (when `ORIGIN_PRESENT`): units 0 unset (= 50%),
  1 px, 2 percent, 3 center, 4 axis start (`left`/`top`), 5 axis end
  (`right`/`bottom`), 6 unresolved length/other-axis keyword (-> 50%
  center, matching the hit oracle's `parseCssTransformOrigin` fallback to
  the box center); values must be finite. Without the flag, origin words
  11..14 must be 0. Origin tokens other than px/percent/keywords (`em`,
  `rem`, `vw`, `vh`, `calc`, `linear()`, wrong-axis) are not representable
  in the single `(unit, value)` pair: adapters resolve them to px first or
  leave the unresolved unit (center, same as the oracle's string parser).
- `BAKED_SHIFT` requires a pure-translation base matrix (`a==1,b==0,c==0,d==1`)
  and finite `baked_x/y`; without the flag, baked words 15..16 must be 0.
- Hit-test interpretation:
  - `ORIGIN_PRESENT` set: the row is a per-node transform (JS style / box /
    node / extras transform branch, `composesChildren = false`). The base
    matrix resolves percent translate against the primary box
    (`tx += (pctW[0]*W + pctH[0]*H)/100`, same for `ty`, with `-0`
    canonicalized to `+0` and no epsilon zeroing — matching the JS oracle's
    record path `applyCssTransformPercent` / `matrixFromSix`), is rejected
    as a no-op when exactly identity `[1,0,0,1,0,0]`, and is composed with
    the resolved origin anchor
    `D = T(box.x + origin.x, box.y + origin.y) * M * T(-(...))` matching
    `composeCssTransformMatrix`. Only this node's boxes and clipRect use D.
    Sub-1e-12 matrix or percent-folded values are preserved (not zeroed);
    the JS oracle keeps them too, and exact half-open edge tests can flip
    when they are zeroed.
  - `ORIGIN_PRESENT` clear: the row is a scene-graph `localMatrix` chain step
    (`composesChildren = true`): the raw matrix (percent resolved against the
    primary box, identity rejected as a no-op) applies without origin
    composition to the node's own box and composes down descendants as
    `world = parentLocal * ownLocal` (`localMatrixForChildren`).
  - `BAKED_SHIFT` set: the layout pass already baked the pure-translation
    transform into the node boxes; the effective box origin is
    `box.x - baked_x`, `box.y - baked_y` (same width/height) for the point
    test, the origin anchor and the overflow ancestor AABB (render M947
    paint-rect contract). ClipRect coordinates are taken as supplied.
  - Singular matrices (`|det| <= 1e-12`) make the node's own hit test fail
    (unhittable, falls through) while children still evaluate their own
    local coordinates; a failed chain multiply produces the JS
    `{ matrix: null, inverse: null }` unhittable step.

## Ported hit-test semantics (M194 canonical oracle)

Single traversal serves both modes:
- `collectAll = false`: `hits` holds at most the topmost target row.
- `collectAll = true`: `hits` lists all hits topmost-first (sorted by
  stacking key descending, tie order descending), deduplicated by element row
  (text hits merge into their parent element; a parent hit and its text
  children dedupe).
- `path` is the topmost hit's element ancestor chain outermost..target in
  both modes (text/comment/document rows excluded, walk stops at the first
  non-element parent; empty when no hit).

Rules implemented in the same shape as `src/air-input/hit-test.mjs`:

- `display: none` (base or rev1 override) prunes the whole subtree.
- `display: contents` skips the wrapper (no order increment, no own box) and
  traverses children with the unchanged ctx; the wrapper is still an element
  ancestor in `path`.
- Node flag bit 1 forces `display: none` (host override, also used to prune
  template / never-rendered tags that HIT1 has no tag string for).
- `[hidden]` attribute flag (bit 0) and hidden-input flag (bit 6) prune only
  when display is not explicitly specified (no style row, or style display
  code 0, and no display-none override).
- Visibility / pointer-events come from the computed style row when present
  (no ctx fallback); a node without a style row inherits the parent ctx
  effective values. Text nodes follow the same rule (own style row explicit,
  otherwise inherit), plus `display: none` prune.
- Own hit requires boxes, effective visibility != hidden (hidden/collapse),
  effective pointer-events != none, inherited overflow clip containing the
  point, and any box containing the point (exact inverse-transform local
  half-open test `x <= px < x+w`, `y <= py < y+h`; rounded corners evaluated
  in local space; singular inverse = miss).
- `clipRect` (node clip box): transformed to an AABB through the node's
  active transform, intersected with the inherited clip, and the point must
  be inside (outside prunes node + subtree).
- Overflow clipping: per-axis `overflow-x`/`overflow-y` clips descendants
  with the owner's transformed box AABB; `position: absolute` descendants use
  the containing-block clip (`cbOverflowClip`, nearest positioned ancestor
  clip or unbounded when none); `position: fixed` escapes overflow when no
  transformed ancestor exists; positioned nodes reset the containing-block
  clip to their inherited overflow clip.
- Stacking keys: flat lexicographic `[layer, zIndex, preorder]` appended to
  the enclosing context's base key. Contexts form on effective z-index != 0,
  opacity < 1, isolation flag, or transform marker (flag bit 5 / style word
  110). Layer 0 = negative z contexts (ascending), layer 2 = positive z
  contexts (ascending), layer 1 = normal flow (preorder). Non-context key is
  `[1, 0, preorder]`; descendants of a context key under it.
- z-index applicability: position code 1 (`static`) ignores z-index unless
  the node's own display is flex/inline-flex/grid/inline-grid or the parent
  context's display is flex/grid family (CSS flex/grid item exception).
  Position code 0 (unset) is treated as the legacy "no position field" and
  applies z-index; codes 2..5 are positioned and apply z-index.
- Rounded rect: style row radii `[TL,TR,BR,BL]` numeric px (square radii);
  CSS Backgrounds 3 §5.1 global overlap factor scales all radii uniformly by
  `f = min(1, w/(TLx+TRx), w/(BLx+BRx), h/(TLy+BLy), h/(TRy+BRy))`; corner
  ellipse containment uses the half-open rect boundary and TL,TR,BR,BL
  corner order (degenerate zero corners are sharp).
- Text nodes: box hit resolves to the enclosing element ctx
  (`parent_element`; text directly under a document/root has none and never
  hits). Text frame transform is the parent element's per-node transform
  (composesChildren = false) or the localMatrix chain; a text node with its
  own style row distinct from the parent's applies its own transform row
  (`localComposeOf`). Text inherits `overflowClip` and its own clipRect
  intersects the inherited clip.
- Limits: ancestor depth > 256 skipped (`MAX_CHAIN_DEPTH`); visited budget
  1,000,000 (`MAX_VISITED`). Roots (all `parent == -1` rows) are visited in
  row order; document nodes traverse children with the unchanged ctx; comment
  nodes are ignored.

## Tests

- Rust (`cargo test --offline --locked`): 22 tests.
  - `tests/abi_and_codec.rs` (9): export surface/core_embed constants, session
    lifecycle + argument validation + staging + multi-session isolation +
    handle reuse, HIT1 header/node/tree/box/style/transform negative status
    matrix (incl. origin unit 6 accepted / unit 7 rejected), atomic failed
    `set_scene`, 3,000-iteration mutation fuzz + every-prefix truncation.
  - `tests/semantics.rs` (13): overlapping siblings/path, z-index/contexts
    (opacity/isolation/transform/word110), display none/contents/hidden
    attr/hidden input, pointer-events/visibility inheritance, clipRect +
    multi-rect clip adoption, overflow containing-block/fixed escape/axis
    clipping, transforms (translate/scale/origin/rotate/percent/singular/
    identity/localMatrix chain/baked shift), unresolved origin unit 6 ->
    center and sub-1e-12 transform values preserved (M277), rounded
    radii/overlap/transform/multi-rect, text targets/dedup/styles/transform
    frames, shared vs distinct text style rows (own transform skipped only
    when the row matches the parent's), collectAll order, rev1 display
    override, depth limit/roots/comments.
- Node (`test/air-hit-kernel/`):
  - `hit-kernel-abi.test.mjs` (6): wasm shape (0 imports / 14 exact exports /
    abi 1), staging alignment/cap/readback, session/arg/pointer lifecycle,
    typed status matrix + atomic failed `set_scene` through wasm, transform-
    row/style-row validation matrix (origin units, baked shift, radius NaN,
    rev1 enums/reserved + positive controls), 400-iteration wasm mutation
    fuzz.
  - `parity.test.mjs` (12): wasm kernel vs `hitTestDocument` +
    `collectHitElementsAtPoint` on named corpora (overlap, stacking,
    display/rev1, pointer/visibility, clip/overflow escape, transforms,
    rounded, overrides/roots, StyleRecord word110 marker with an 80-word
    record oracle + side tables), M277 gap scenes (`GAP_SCENES`: unresolved
    origin fallback, tiny transform values, transform-ref context, layout
    localMatrix precedence, f32 wire opacity, mixed-negative radius
    longhands, transformed root / contents root / zero-size clips / multi-box
    clip adoption / text root), a 260-node deep-chain depth-limit and
    multi-root ordering scene, and a deterministic random corpus of 150
    scenes × 16 probes (single target, path, collectAll list, topmost path).
  - `pack.mjs` builds both HIT1 blobs and the mirrored fake JS DOM from one
    declarative spec; `kernel.mjs` loads the unified core wasm
    (`crates/audit-core/dist/audit_core.wasm`; the standalone crate dist is
    retired). The
    mirror rounds wire values to f32 (boxes, clip, matrix/pct, baked shift,
    origin tokens, opacity, radius), rounds probe points to f32 (the wasm
    point ABI), models StyleRecord word-110 `TRANSFORM_REF` as an identity
    transform object (context without geometry), and mirrors the oracle's
    layout `localMatrix` > style `transform` precedence.
  - `production-adapter-parity.test.mjs` (12): production `hit1-pack` /
    `hit-core-adapter` / bridge parity against the unified core
    (`crates/audit-core/dist/audit_core.wasm`, ABI 5; the standalone kernel
    fixes here reach it on the next core rebuild).

## Out of scope / host responsibilities

- The unified core `crates/audit-core/dist/audit_core.wasm` (ABI 5, 321
  functions + 1 memory = 322 exports, caps 0x7ffffffe) links this crate and is
  rebuilt in core missions; this crate's own standalone `dist/` artifact is
  retired (not committed), and a local dev build is produced in the Cargo
  target directory.
- No tag strings in HIT1: the host adapter maps `template` and
  never-rendered tags (`script`, `style`, `head`, `meta`, `link`, `title`,
  `base`) to absent nodes or node flag bit 1 (`display: none` override).
- `[hidden]` / `input[type=hidden]` / `isolation` / style-transform context
  facts are host flags (node bits 0/4/5/6, word 110) because the 128-word
  StyleRecord v2 has no slot for them until StyleRecord rev2.
- Focus traversal (`src/air-input/focus.mjs`) stays host-side for v2.
- The render-layout bridge adapter that builds HIT1 blobs from live
  scene/layout/style outputs is not part of this slice; the parity harness in
  `test/air-hit-kernel/pack.mjs` documents the adapter contract.
- `BAKED_SHIFT` clipRect coordinates are taken as supplied (post-bake boxes
  are shifted for point tests/origin/overflow AABB only).
- CSS features modeled by neither the JS hit oracle nor HIT1: `clip-path` /
  clipShapes side table (style word 111), 3D transforms / perspective (the
  20-word row carries a 2D affine matrix only), SVG-only `pointer-events`
  keywords (style word 88 is auto/none), percentage or elliptical
  border-radius (style words 101..104 are square px), and per-element
  `scrollTop` displacement (layout providers emit viewport-space boxes).
  Adapters must resolve or reject these before packing; malformed encodings
  (non-finite / out-of-range values, unknown enum or unit codes) fail closed
  with the typed status codes above.
