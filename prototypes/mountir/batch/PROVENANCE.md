# Vendored M21 batch modules (read-only copy)

These four files are byte-identical copies of `audit/prototypes/batch/` from merged commit
`0c06bcc` (merge of `feat/audit-webgl2-instanced-batch-prototype`, child commit `0df0ed6`),
read from the main checkout `D:/Projects2027/lowpoly-game/audit/prototypes/batch/` and copied into
this mission's scope so M35 is self-contained on `tower-base-20261224` (`b3a39fb`) without modifying
`audit/prototypes/batch/` or touching wt-21.

- `instance-layout.mjs` — VecInstance 208 B (13 vec4) offsets, primMode packing, radii/ring geometry, batchKey and run grouping helpers.
- `instance-pool.mjs` — fixed-slot to order-packed instance buffer with 16-byte vec4 block diff and merged dirty byte ranges.
- `param-table.mjs` — RGBA32F parameter row (128 f32 = 32 texels) encoding for linear gradients.
- `shader-source.mjs` — reference GLSL of M21 batch A; M35 uses `../shaders.mjs` which extends it with `primMode = 5` glyph-atlas sampling via `a_aux0`.

Runtime field/slot/G0 store modules are imported directly from this branch's merged
`audit/src/runtime/` (`templates.mjs`, `instances.mjs`, `slots-update.mjs`, `metrics.mjs`, etc.)
and `audit/src/ir/` (`slots.mjs`, `bytes.mjs`, `container.mjs`); they were verified byte-identical to
`0c06bcc:audit/src/runtime/` in this worktree and are not modified or duplicated here.
