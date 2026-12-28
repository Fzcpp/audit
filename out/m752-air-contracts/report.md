# M752 — contracts follow-ups from style contract

Method: read latest air-contracts reports (M620/M652/M709/M724/M732), sources
and tests; probed real producer outputs in pure Node (resolver
`getBoxExtras`/`getAnimationStyle`, `normalizeBoxExtras`,
`parseAnimationShorthand`/`parseTransitionShorthand`); no browser run.
Baseline before edits: `node --test test/air-contracts/*.test.mjs` →
68/68 pass / exit 0. All verdicts 【代码实证】 unless marked.

## Gaps found and fixed (all in `audit/src/air-contracts/**`)

### G1 — M652 F1: no list/envelope entry point for structured animation/transition

`StyleResolver#getAnimationStyle` returns `{ animations, transitions }` where
each side is `null` (undeclared), a single unwrapped record, or a non-empty
array for comma lists (`resolver.mjs:2934-2952`, probed: two-animation node →
`animations` array of 2, `transitions` array of 2). The contract offered only
the singular validators, which reject arrays outright, and the M652 report
(G5/F1) explicitly deferred a list variant. Probed pre-fix:
`validateAnimationRecord(getAnimationStyle(node))` fails on the envelope
fields; per-item validation was the only (undocumented) path.

Fix (`side-records.mjs`): `validateAnimationRecords` /
`validateTransitionRecords` accept null/undefined, a single plain record, or
a non-empty array (4096-entry cap mirroring grid tracks), validating each
item with `[i]`-indexed errors; empty arrays reject (producer never emits
them). `validateAnimationStyleRecord` validates the
`{ animations, transitions }` envelope (new frozen `ANIMATION_STYLE_FIELDS`)
side by side, unknown envelope fields rejected in strict mode. The singular
validators keep rejecting bare arrays so a whole list is never mistaken for
one record. All hostile-input safe (throwing getters/proxies → structured
errors, never throws).

### G2 — M732 fields missing from the self-check required list

M732 added `backgroundClip`/`textFillColor` to `BOX_EXTRAS_FIELDS` and value
validation, but `validateSideRecordContracts` (`validate.mjs`) still required
only `textStroke/animation/transition/fontStyle/backgroundLayers` — dropping
either M732 declaration stayed green, unlike the M620/M652 precedents.

Fix (`validate.mjs`): required list gains both fields; canonical checks gain
a `backgroundClip:'text'` + `textFillColor:[0,0,0,0]` shape and the three new
validators' canonical shapes, so every injected-validator negative branch
stays covered.

### G3 — `textFillColor` object form was not closed in strict mode

Sibling `textStroke.color` rejects undeclared channels in strict mode
(symmetry with the producer's closed `{r,g,b,a}`); `textFillColor` accepted
`{r,g,b,a,z}` strictly 【代码实证 probe】. Producer emits only the array form,
so this is contract symmetry hardening, not a producer mismatch.

Fix (`side-records.mjs`): strict mode now requires the object form's own
keys to be a subset of `TEXT_STROKE_COLOR_FIELDS`; unreadable key lists fail
closed. Non-strict tolerance unchanged.

## Non-gaps checked (probed, no change)

- Real `getBoxExtras` strict-validates across text-stroke, clip:text
  (own + inherited fill on children), shallow fields, token-form
  `transformOrigin`, and `normalizeBoxExtras` output — all green pre-fix.
- `backgroundClip`/`fontStyle` are exact lowercase resolver-normalized
  keywords (producer lowercases/trims at build time); rejection of
  `TEXT`/`' text '`/`Italic` is the intended M732/M620 grammar.
- Shallow-declared fields (`objectFit`, `filter`, `clipPath`, …) remain
  value-unchecked per the M652 F3 precedent; deep validation belongs with
  their consumers.

## Verification (real commands)

- New focused tests `test/air-contracts/m752-style-contract-followups.test.mjs`
  (5 tests): producer comma-list acceptance + singular rejection, envelope
  vs real `getAnimationStyle` (multi + single), declaration-drop mutation
  teeth for both M732 fields, strict closed-shape fill, barrel reachability.
- Directed: `node --test test/air-contracts/*.test.mjs` → **73/73 pass /
  exit 0** (68 baseline + 5 new).
- Consumer check (out of scope, read-only): `test/air-style` +
  `test/air-runtime` → **711/711 pass / exit 0**.
- Hygiene: `git diff --check` clean; LF-only; 0 `node:` imports in touched
  browser-safe sources (the hygiene gate in `contracts.test.mjs` passes).
- Full suite not run (directed-module mission).

## Remaining (out of scope)

- M732 P2s unchanged: `prefers-reduced-motion` media feature (air-style) and
  true gradient-through-glyphs paint (air-render).
- Shallow BoxExtras fields (`objectFit`/`filter`/`clipPath`/…) still have no
  value-domain contract; add alongside their consumers if a producer shape
  needs pinning.

## Files changed

- `audit/src/air-contracts/side-records.mjs` — list/envelope validators,
  `ANIMATION_STYLE_FIELDS`, strict-closed `textFillColor` object form, header.
- `audit/src/air-contracts/validate.mjs` — required-field list + canonical
  checks for M732 fields and the new validators.
- `audit/test/air-contracts/m752-style-contract-followups.test.mjs` (new).
- `audit/out/m752-air-contracts/report.md` (this report).
