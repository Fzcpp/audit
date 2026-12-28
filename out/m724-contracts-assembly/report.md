# M724 — Air contracts/assembly remaining follow-ups from M709

Base: `48459b56` (worktree wt-724, branch `feat/air-contracts-and-assembly-remaining-fol`).
Method: read M709 report + contracts/assembly/runtime/style sources; pure Node
probes and directed tests only; no browser/Chrome/cargo run. Verdicts 【代码实证】
unless marked otherwise. Scope honored throughout: only `audit/src/air-contracts/**`,
`audit/test/air-contracts/**`, `audit/src/air-assembly/**`,
`audit/test/air-assembly/**`, `audit/out/m724-contracts-assembly/**` touched.
`air-layout`/`air-runtime`/`air-style`/`air-render` untouched (read-only).

## Mission task mapping

| Task | Result |
|---|---|
| Read latest module report and fix concrete remaining in-scope gaps with focused tests | Done — 3 gaps fixed (G1–G3 below) + table lockstep extended (G4); table DISPLAY contract itself needed no code change |
| Run directed module test suite and write brief report in scope | Done — directed suites 324/324 exit 0; this report |

## Baseline (before edits)

`node --test test/air-contracts/*.test.mjs test/air-assembly/*.test.mjs` →
315/315 pass / exit 0. M709's own work (DISPLAY 9..18, resolver UA defaults,
layout BLOCK degradation, provider-side conic adapter) verified present and
green; G4 below shows its assembly proof only covered table/tr/td.

## G1 — Conic adapter threw on hostile layers and missed shadowed kind carriers 【代码实证】

Pre-fix probe: `isConicGradientLayer`/`adaptBackgroundLayersForPaint` threw on
layers with throwing `type`/`gradient`/kind getters, and returned `false` for
`{ gradient: { type: 'linear', kind: 'conic' } }` and
`{ gradient: { type: 123, kind: 'conic' } }`. The runtime render plan resolves
kind as `kind ?? type ?? gradientType` and coerces any non-radial kind to
linear, so a conic declared on a secondary carrier still painted — the exact
mis-paint M709 set out to prevent, via a shape the M709 tests did not cover.

Fix (`src/air-assembly/background-layers-adapter.mjs`, rewritten): layers are
classified conic/hostile/other with throw-proof reads. Any carrier
(`type`/`kind`/`gradientType`) reading as `'conic'` (trimmed, case-insensitive)
marks the layer conic; unreadable layers are rewritten to the unsupported
marker (`gradient: null` when the gradient itself cannot be read) instead of
throwing into the frame path. Non-conic lists still return by reference;
inputs never mutated. Adapter tests in
`test/air-assembly/m724-conic-paint-boundary.test.mjs` (hostile matrix +
shadowing matrix).

## G2 — Box-extras path bypassed the M709 conic guard entirely 【代码实证】

M709 guarded only the `getBackgroundLayers` providers. The render plan also
consumes `style.backgroundLayers`, fed from BoxExtras
(`normalizeBoxExtras`/`mergeBoxExtrasFields` in air-runtime, read-only here),
which outranks the provider. Pre-fix probe through the real assembly
(monkeypatched `getBoxExtras` carrying a conic layer list): element path
emitted 3 LINEAR_GRAD instances, pseudo path 4 — conic painted as linear,
the M709 bug alive on the extras path. (The shipped resolver never emits
`backgroundLayers` on BoxExtras — verified — so today's HTML path is safe;
the guard hole is for any extras producer carrying the field, which the
contract explicitly declares and `normalizeBoxExtras` always emits.)

Fix: new `adaptBoxExtrasForPaint` in the adapter module (guards
`backgroundLayers` and the `background_layers` alias — including when the
primary field is present but null, per the round-2 fix below — drops the
alias on rewrite, returns clean records by reference, null on unreadable
records, never throws, never mutates); `assembly.mjs` routes both
`boxExtrasOf` and `pseudoBoxExtrasOf` through it. Assembly tests pin
element + pseudo extras conic → 0 gradient instances, and a paintable
linear extras layer still paints (guard does not over-suppress). Mutation
check: removing the extras routing reproduces the pre-fix 3/4 LINEAR
counts.

### Round 2 (rev-m724-r1, p2-1..p2-5) 【代码实证】

Reviewer probes found four p2 defects in the adapter above; all fixed in
`background-layers-adapter.mjs` with three new tests in
`m724-conic-paint-boundary.test.mjs`:

- p2-1: a throwing INDEX getter before the first rewrite truncated the
  layer list (clean entries at 0..i-1 were dropped). The hostile-index
  branch now backfills prior entries exactly like the conic branch, so
  indexes, counts, and order are preserved.
- p2-2: `{ backgroundLayers: null, background_layers: [conic] }` was
  returned by reference (the alias list went unguarded, contrary to this
  module's contract even though the current downstream normalizer happens
  to ignore the alias). A null primary now falls through to the alias,
  matching the runtime's explicit-vs-extras merge.
- p2-3: revoked-proxy inputs threw at the `Array.isArray` entry checks.
  Entry checks now use a `safeIsArray` helper (mirroring side-records);
  revoked lists return unchanged and revoked extras records resolve to
  null (their guarded field reads fail, matching the existing
  unreadable-record policy) — the never-throws claim holds.
- p2-4: a list whose `length` read throws was passed through by
  reference, so a conic layer inside would paint as linear. It now
  collapses to a single `conic-gradient` marker entry.
- p2-5: this G2 section previously overstated the alias coverage; the
  null-primary fall-through (p2-2) and the index-preservation fix (p2-1)
  are now reflected above and in the module header.

## G3 — Side-record contract never value-validated backgroundLayers 【代码实证】

`validateBoxExtrasRecord` declared `backgroundLayers` in `BOX_EXTRAS_FIELDS`
but performed no value check: non-arrays, non-object layers, numeric `type`,
null gradients, empty urls, and conflicting kind carriers all passed
strict validation. Fix (`src/air-contracts/side-records.mjs`): layer-shape
validation inside `validateBoxExtrasInner` — array-or-null, plain-object
layers with string `type`, gradient layers need a plain-object `gradient`
whose readable kind carriers agree (conflicts rejected), url layers need a
non-empty string `url`; conic metadata and the `conic-gradient` marker
remain legal; hostile reads become structured errors; 4096-entry cap
mirrors the grid-track limits. Conic paint-safety stays the adapter's job;
the contract now rejects the ambiguous shapes that enable it. Test appended
in `test/air-contracts/side-records.test.mjs`.

## G4 — Table DISPLAY assembly lockstep covered only table/tr/td (tests only)

Contract + resolver were already complete (probed: caption→18,
colgroup→16, col→17, thead→12, tbody→11, tfoot→13, th/td→15, tr→14,
inline-table→10; `validateAllContracts` green). M709's assembly test pinned
only table/tr/td geometry. New `test/air-assembly/m724-table-display-assembly.test.mjs`
pins all ten UA defaults + two inline-style table displays at assembly
level and full caption/thead/tbody markup stacking in documented block flow
(caption y0 h6, header cell y6, body cell y13, sibling y21).

## Verification (real commands / exit codes)

- Directed: `node --test test/air-contracts/*.test.mjs test/air-assembly/*.test.mjs`
  → **324/324 pass / exit 0** (315 baseline + 9 new: assembly conic-boundary
  6, assembly table 2, contracts side-records 1).
- Focused: `m724-conic-paint-boundary` 6/6, `m724-table-display-assembly`
  2/2, M709 pair (`m709-conic-gradient-paint`, `m709-table-display-assembly`)
  6/6 — all exit 0.
- Out-of-scope consumer check: `test/air-runtime/*.test.mjs` → 331/331 pass
  exit 0 (`render-plan-background-layers` 32/32 both before and after the
  change via stash round-trip; `git diff` confirms zero runtime/layout/
  style/render changes).
- Hygiene: `git diff --check` clean; 0 `node:` imports in touched
  browser-safe sources; LF-only in all touched/new files.
- Full suite not run (directed-module mission; baseline drift documented in
  the M709 report is out of scope).

## Remaining (out of scope, for follow-up missions)

- True conic paint still needs a conic kind in the frozen gradient record
  and shader (air-runtime/air-render), unchanged from M709 §4. Direct
  render-plan consumers bypassing air-assembly still need the adapter or
  native conic support; the side-record contract now rejects conflicting
  kind carriers on the extras path.
- `layoutTable` (M709 step C) and float/clear (step B) unchanged and
  untouched here.
- `normalizeGradient` (single-gradient GRAD_REF path in air-runtime) also
  coerces non-radial kinds to linear; the resolver never interns conic into
  GRAD_REF (guarded in air-style), so no assembly-side fix applies.

## Files changed

- `audit/src/air-assembly/background-layers-adapter.mjs` — hostile-proof
  any-carrier conic classification + `adaptBoxExtrasForPaint`.
- `audit/src/air-assembly/assembly.mjs` — route `boxExtrasOf` /
  `pseudoBoxExtrasOf` through the paint guard.
- `audit/src/air-contracts/side-records.mjs` — `backgroundLayers` layer-shape
  validation in `validateBoxExtrasRecord`.
- `audit/test/air-assembly/m724-conic-paint-boundary.test.mjs` (new),
  `audit/test/air-assembly/m724-table-display-assembly.test.mjs` (new),
  `audit/test/air-contracts/side-records.test.mjs` (+1 test).
- `audit/out/m724-contracts-assembly/report.md` (this report).
