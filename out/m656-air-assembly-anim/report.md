# M656 — air-assembly → air-style → render-plan animation integration

Scope audited (read-only): `src/air-assembly/{css-text,assembly}.mjs`,
`src/air-style/{resolver,values}.mjs`. Runtime sampling (`src/air-runtime/*`)
read only to map the hand-off; it is outside this mission's scope.
All line numbers are this worktree tip (`c3efd2cc` base + mission work).

## Chain map (what exists today)

1. **CSS capture** — `air-assembly/css-text.mjs:388` captures top-level,
   `@media`-nested and `@supports`-nested `@keyframes` (incl. vendor-prefixed
   at-rule names) via `air-style/values.mjs:3026` `parseKeyframes`; malformed
   blocks are counted in `skippedRules`/`parseErrors` (`css-text.mjs:394`).
   `compileCssTextsToRules` returns `{ rules, keyframes, stats }`
   (`css-text.mjs:509`, `keyframesCount` at `:515`).
2. **Resolver registry** — `air-assembly/assembly.mjs:470` feeds
   `compiled.keyframes` to `StyleResolver.setKeyframes`
   (`air-style/resolver.mjs:2537`, later same-name block wins, names
   lowercased at `:2490`, `getKeyframes` at `:2560`).
3. **Animation cascade** — winning `animation` shorthand/longhands compose
   into `getBoxExtras().animation` (verbatim string) and the structured
   `getAnimationStyle()` record (`resolver.mjs:2393`, `:2809`). Vendor/camel
   rule property names are normalized by `normalizePropertyName`
   (`resolver.mjs:630`: camel→kebab, vendor prefix stripped), so
   `-webkit-animation:` in a *rule* already works end-to-end 【代码实证】.
4. **Runtime hand-off (out of scope, mapped only)** — air-runtime resolves
   `deps.keyframesOf ?? deps.getKeyframes ?? styleResolver.getKeyframes`
   (`runtime.mjs:367`) and forwards `keyframesOf` + frame timestamp as
   `animationTimeMs`/`animationStartMs` to `buildRenderPlan`
   (`runtime.mjs:1470`), which samples via `sampleAnimatedStyle`
   (`render-plan.mjs:1458`). No clock or no provider ⇒ static plan,
   byte-identical (covered by `test/air-runtime/animation-sampling.test.mjs`).
5. **Assembly frame entry** — `handle.renderFrame(timestamp)` forwards the
   timestamp to the runtime (`assembly.mjs:1019`), so the clock reaches
   sampling when the caller supplies one 【代码实证】.

## Probe evidence (pure Node, this worktree)

- Basic wire works: CSS `@keyframes fade` + `animation: fade 1s linear`
  through `compileCssTextsToRules → StyleResolver → sampleAnimatedStyle`
  yields `opacity 0.5` at t=500ms; full assembly with mock GL yields
  instance alpha 0.5 at `renderFrame(1000)` for a 2s linear fade 【代码实证】.
- Case-insensitive names, `@media`-gated keyframes, duplicate later-wins,
  and vendor-prefixed `@-webkit-keyframes` blocks all resolve 【代码实证】.
- Directed baseline green before any change: capture + cascade + timing +
  rounding + supports suites, 47/47 exit 0 【代码实证】.

## Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | Keyframe *declaration keys* skip the normalization rule declarations get: `values.mjs:3114` only lowercases, so camelCase (`backgroundColor`) stays `backgroundcolor` and `-webkit-transform` stays prefixed; the sampler looks up kebab unprefixed keys (`background-color`, `transform`) and silently drops those properties. Probe: camel/vendor-propped frames sample only `opacity`, kebab frames sample `bgColor` too. | `values.mjs:3106`, `resolver.mjs:2483` | Medium — silent partial animation for programmatic/camel or vendorpropped frames; CSS-text input is usually already kebab | Yes — normalize keys in `parseKeyframeDeclarations` and in `normalizeKeyframeBlock` with the same rules as `normalizePropertyName` (`resolver.mjs:630`) |
| G2 | Assembly drops runtime animation options: `options.animationStartMs`, `options.keyframesOf`, `options.getKeyframes` are never forwarded into runtime `deps` (`assembly.mjs:741`), although the runtime consumes all three (`runtime.mjs:367`, `:1474`). Probe: `animationStartMs: 1000` at t=1500 still samples elapsed 1500ms (alpha 0.75) instead of 500ms (0.25). Workaround today: pass the resolver's `getKeyframes` implicitly (works, default origin 0). | `assembly.mjs:741` | Low — defaults work; hosts needing a pinned origin or an external provider silently get origin 0 / CSS-text frames | Yes — forward the three options when present; document precedence (explicit provider beats resolver registry, mirroring runtime) |
| G3 | No in-scope end-to-end test: capture is tested in `test/air-assembly/m612-keyframes-capture.test.mjs`, cascade in `test/air-style/animation-cascade.test.mjs`, sampling in `test/air-runtime/animation-sampling.test.mjs` — nothing in scope wires CSS text → resolver → sampled paint, so G1/G2-class seam breaks stay invisible. | `test/air-assembly/`, `test/air-style/` | Medium (test gap) | Yes — new `test/air-assembly/animation-integration.test.mjs` (§Fix) |
| G4 | Media-gated `@keyframes` are registered unconditionally (capture ignores the enclosing `@media`, `css-text.mjs:359` recurses without recording the query on keyframe entries). Probe: keyframes inside `@media (min-width: 9999px)` still animate at viewport 800. | `css-text.mjs:388` | Low — matches the documented `@supports` "captured as if held" stance (`css-text.mjs:10`); fixing needs a media field on keyframe records + resolver gating (shape change) | No — documented behaviour; follow-up scope if pursued |

## Out-of-scope observation (filed, not fixed here)

- **Repeat frames never re-sample**: after the first rendered frame, later
  `renderFrame(t)` calls return `reason: 'clean'` and keep the first sampled
  values, so a CSS-only animation freezes unless styles are dirtied between
  frames (probe: t=1000 → alpha 0.5, t=1500/500/2000 all still 0.5; same via
  air-runtime directly with an explicit `keyframesOf`). The clean-frame
  short-circuit lives in `src/air-runtime/runtime.mjs` (outside this
  mission's scope) — filed as a tower finding for an air-runtime scope.

## Non-gaps verified 【代码实证】

- Verbatim shorthand path: `getBoxExtras().animation` round-trips through
  `parseAnimationShorthand` in the sampler, incl. keyword-name collisions
  (covered by existing air-style/air-runtime suites, still green).
- Unknown animation name / missing keyframes / no clock all fall through to
  the static style (sampler returns null; assembly keeps full alpha).
- Duplicate `@keyframes` (incl. vendor block later/earlier) — later block wins.

## Fix applied (this mission)

- G1: kebab+vendor key normalization in `parseKeyframeDeclarations`
  (`values.mjs`) and `normalizeKeyframeBlock` (`resolver.mjs`); JSDoc updated.
- G2: forward `animationStartMs` / `keyframesOf` / `getKeyframes` from
  assembly options into runtime deps (`assembly.mjs`); header documented.
- G3: `test/air-assembly/animation-integration.test.mjs` — CSS→resolver→
  sampler units plus full-assembly mock-GL frames (midpoint alpha, pinned
  origin, provider override, unknown-name fall-through). Each new test goes
  red if its fix is reverted (mutation teeth checked before submit).
- G4: no code change (see table); follow-up would need a keyframe-record
  media field — new scope spanning sampler gating.

Evidence labels: all probe claims 【代码实证】 (executed this session, pure
Node, no browser). No performance or milestone claim is made.
