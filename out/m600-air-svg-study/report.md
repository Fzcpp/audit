# M600 air-svg deferred gap study and localized fixes

Scope studied read-only plus fixes inside `audit/src/air-svg/**`,
`audit/test/air-svg/**`, and this report under
`audit/out/m600-air-svg-study/`. Baseline directed suite before fixes:
158 tests / 157 pass / 1 fail, exit 1 (`node --test test/air-svg/*.test.mjs`
in the worktree `audit/` dir). No browser, cargo, or npm install was used;
all probes were pure Node against the worktree. Prior survey:
`audit/out/m584-air-svg-study/report.md`.

## Confirmed gaps, severity, and disposition

| # | Area | Gap (evidence) | Severity | Fixable in scope |
|---|------|----------------|----------|------------------|
| G4 | Serialization: relative authored sizes (`width="100%"`, `2em`, `10vw`) preserved verbatim by `serializeSvgNode` (`serialize.mjs` `applyRootDim`/`deriveDims`). As a standalone `<img src=data:...>` payload they have no intrinsic size | Low: direct `svgToDataUrl` consumers get a sizeless payload when there is no viewBox | No code change (documented below; pinned by test). Raster/registry already bake device px and fall back to viewBox; byte-identity tests forbid rewriting authored output |
| G5 | Background SVG layers owned by `air-runtime/render-plan.mjs` + `air-style`, outside scope. `air-svg` serializes inline `<svg>` subtrees only. No direct callers outside its own tests (`grep air-svg audit/src`, only `src/air-svg/` hits) | Low / boundary fact | No: needs a separate render-plan mission |
| G6 | Registry dirty-batch/`refresh()` invalidation for attributes, viewBox size, resolved-style values, additions, removals | Healthy for attributes and real vnodes; one duck-node blind spot found by probe (N1 below) | Partially: N1 fixed in scope |
| G7 | Raster cache had no size bound of its own (probe: 400 distinct sizes held 400 entries; linear behavior). Registry caps at 256 by default | Low: only reachable by direct cache users with unbounded size churn | Yes — fixed (N2) |
| N1 | Registry `signatureOf` (`registry.mjs`, baseline ~line 268) hashed attributes + resolved-style signature but not duck-node inline styles. Probe with plain-object nodes: mutating `rect.style.fill` or swapping `style.cssText` left `refresh()` reporting `changed=0`, version stuck at 1, while `serializeSvgNode` already emitted the new paint. Real vnodes were unaffected because the resolved-style/`getAttribute('style')` path covers them | Medium: silent stale raster for duck-typed hosts after inline-style-only mutation | Yes — fixed |
| N2 | Same as G7 | Low | Yes — fixed |
| N3 | Public barrel `index.mjs` exported only serializer/data-url/cache/error, while every test and the registry header contract enter through `createSvgResourceRegistry`/`SvgRegistryError`/`rootEffectiveColor`/`resolvedStyleSignature` via direct subpath imports. Baseline `index.mjs` was 3 lines with no registry export | Low: import-surface inconsistency; direct-import callers unaffected | Yes — fixed additively |

## Probe evidence (pure Node, worktree)

- G4: `width="100%"` / `2em` / `10vw` with `viewBox="0 0 24 12"` serialize
  verbatim with derived `height="12"`; `rasterize()` fell back to 24x12 and
  baked device px. Without viewBox, rasterize failed closed with
  `BAD_DIMENSIONS` unless both dims were explicit. Registry `ensure()`
  rejects string dims (`width must be a positive number`); rasterize
  coerces via `Number(...)`. Verdict: fail-closed and consistent; no
  silent wrong-size decode probe-confirmed.
- N1: duck `rect.style.fill` red->blue and `style={cssText:'fill: green'}`
  both left `refresh()` at `changed=0, unchanged=1`, version 1, while
  attribute mutation correctly bumped to version 2. Real-vnode
  `rect.style.fill='blue'` correctly bumped version (cssText path).
- M584 follow-up status: the out-of-scope `air-vnode/style.mjs`
  `parseCssText` truncation noted in the M584 report is now fixed
  upstream (`splitTopLevelSemicolons` is paren-aware). The stale M584
  test expectation (2 full data URLs) now sees 4; updated in scope.

## Fixes landed (all inside scope, signatures unchanged)

- N1 `registry.mjs`: `inlineStyleSignatureOf(node)` folds string styles,
  `cssText`, plain-object entries (incl. `{value, important}` records,
  matching `serialize.mjs` `plainStyleObjectDecls`) into `signatureOf`.
  Read failures degrade to a `;?style` marker instead of throwing.
  Real-vnode signatures are unchanged in effect (cssText already covered
  via resolved style); unchanged-tree refresh stays a no-op.
- N2/G7 `raster-cache.mjs`: optional `maxEntries` (default 512; positive
  integer or `Infinity`, else `TypeError`). Before inserting a new entry,
  settled entries evict least-recently-inserted first; in-flight entries
  are never evicted, so concurrent bursts may exceed the bound until they
  settle; evicted entries re-decode on next request. `cache.maxEntries`
  getter exposes the effective bound. Legacy unbounded behavior remains
  available via `maxEntries: Infinity`.
- N3 `index.mjs`: additively re-exports `createSvgResourceRegistry`,
  `SvgRegistryError`, `rootEffectiveColor`, `resolvedStyleSignature`.
- G4: no code change. Behavior pinned by test (verbatim serializer output;
  raster viewBox fallback; fail-closed without viewBox/dims).
- Test hygiene (inside scope): M584 data-URL expectation 2 -> 4 (upstream
  paren-aware split landed); M584 1200-size perf test now asserts the new
  512 bound instead of unbounded growth. No production semantics changed
  by these edits.

## Verification

- Directed suite after fixes: 162 tests / 162 pass / 0 fail, exit 0
  (`node --test test/air-svg/*.test.mjs`, real exit code captured).
  Baseline was 158 / 157 / 1, exit 1.
- New tests in `test/air-svg/m584-gaps.test.mjs` (4): N1 duck-node style
  mutation detection (plain prop, cssText swap, cssText edit, stable
  no-op refresh, idempotent dispose); N2 bound default/custom/Infinity +
  invalid-value rejects + eviction re-decode; G4 relative-size pinning;
  N3 barrel export identity.
- Mutation teeth (OS-temp copies via reverted hunks, files restored):
  neutralizing `inlineStyleSignatureOf` turned exactly the N1 test red;
  disabling `evictToFit` turned the N2 test and the updated perf test red;
  removing the registry barrel export broke import (exit 1). Restored
  suite: 162/162 exit 0.
- Edge matrix covered: null/undefined options, string dims, duplicate
  variants, mixed node shapes (Map attrs, plain style objects, cssText),
  idempotent `dispose()`/`clear()`, 1200-size anti-quadratic guard still
  linear under the bound.
