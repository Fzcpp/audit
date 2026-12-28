# M620: air-contracts fontStyle / textStroke contract consistency

Base: wt-620 on tower-base-20261224. Method: read contracts, resolver,
normalizeBoxExtras; ran directed tests; probed real resolver outputs in
pure Node (no browser, no cargo). Evidence labels per audit/AGENTS.md.

## Baseline directed test (reproduced)

`node --test test/air-contracts/contracts.test.mjs test/air-contracts/side-records.test.mjs`
=> 58 pass / 1 fail / 59 tests. The single failure is
`test/air-contracts/side-records.test.mjs:528` ('real resolver getBoxExtras
and normalizeBoxExtras outputs validate in strict mode'): validating the
real `resolver.getBoxExtras` output in strict mode fails with
`boxExtras.fontStyle is not a declared field` 【代码实证】.

## Gap 1: fontStyle in BoxExtras, missing from contracts — P1, fixable in scope

- Producer: `src/air-style/resolver.mjs:1729-1745` always emits
  `fontStyle` on every non-null BoxExtras. Value is the
  `parseFontStyle` result (`src/air-style/values.mjs:1752`):
  `'normal' | 'italic' | 'oblique'`; `oblique <angle>` normalizes to
  `'oblique'`. Default `'normal'`; inherited via the effective map
  (`font-style` is in BOX_EXTRAS_PROPS, `resolver.mjs:1384`).
  Header JSDoc already documents it (`resolver.mjs:117`).
- Contract: `BOX_EXTRAS_FIELDS` (`src/air-contracts/side-records.mjs:69`)
  lists 9 fields without `fontStyle`; `validateBoxExtrasInner`
  (`side-records.mjs:1188`) never type-checks it. Strict mode therefore
  rejects every real resolver output that carries extras (the field is
  always present when BoxExtras is non-null); non-strict mode silently
  accepts any value, including garbage.
- Severity: P1 — this is the pre-existing 58/59 directed-test failure;
  the field is on the hot resolver path and consumed downstream
  (`src/air-runtime/render-plan.mjs:1362`, canvas font string assembly).
- Fixable in scope: yes, additive. Add `fontStyle` to
  `BOX_EXTRAS_FIELDS`, add a `FONT_STYLE_KEYWORDS` vocabulary constant
  and enum check in `validateBoxExtrasInner` (accept exactly the three
  normalized lowercase keywords; also accept null/undefined as absent,
  matching sibling fields). No frozen 80-word record change.

## Gap 2: textStroke shape — consistent, no contract fix needed

- Producer: `buildTextStroke` (`resolver.mjs:1649-1676`) emits
  `{ width: number(px, >=0), color: { r, g, b, a } }`, emitted only when
  a stroke declaration or inherited stroke is effective; width 0 with an
  explicit color still emits (probed). Color falls back to the element
  color (currentColor) and then the inherited stroke.
- Contract: `TEXT_STROKE_FIELDS = ['width','color']` and
  `validateTextStrokeRecord` (`side-records.mjs:258`) match exactly:
  finite non-negative width, four 0..1 channels; partial color accepted
  non-strict because the producer always emits all four channels.
- Probe: five real variants (shorthand `-webkit-text-stroke`, width-only
  longhand, color-only longhand with alpha, inherited stroke on a child)
  all pass `validateTextStrokeRecord(..., { strict: true })`.
  【代码实证】
- normalizeBoxExtras (`src/air-runtime/render-plan.mjs:1161-1178`) drops
  `textStroke` entirely (and also drops `fontStyle` and
  `transformOrigin`). The contract sets `TEXT_STROKE_ABSENT = null` and
  accepts absent fields, so normalized output validates; the missing
  consumer is an air-runtime gap, out of M620 scope. Recorded as
  follow-up, not fixed here.

## Gap 3 (noticed while probing): BoxExtras.transformOrigin shape mismatch — P2

- Producer emits token form `{ x: string, y: string, z: string|null }`
  (`resolver.mjs:120` header, `parseTransformOrigin` `resolver.mjs:1042`;
  probed output `{x:'0%',y:'0%',z:null}`), and only when a
  `transform-origin` declaration is effective.
- Contract validates the resolved pixel pair `{ x, y }` of
  air-input `resolveTransformOrigin` (`side-records.mjs:459`), and its
  header explicitly frames the slot as a reserved additive name with no
  current producer (`side-records.mjs:26-31`). Strict validation of the
  real resolver output fails on both `z` and the string axes (probed).
- Severity: P2 — same class as Gap 1 but the contract author already
  documented the intent; reconciling means accepting the token form in
  BoxExtras while keeping the pixel-pair validator for the resolved
  record. Fixable in scope additively: accept both shapes in
  `validateBoxExtrasInner` only; keep `validateTransformOriginRecord`
  pixel-only for backward compatibility.

## Non-gaps checked

- `fontStyle` on StyleRecord slots: none (no FONT_STYLE slot in the
  frozen 80-word layout; `vec-layout.mjs:1144` is a separate LK2 field
  map, out of scope). No change.
- `normalizeBoxExtras` dropping `fontStyle`: air-runtime scope; the
  contract only needs to describe the resolver output shape. Follow-up.
- `TEXT_STROKE_DEFAULT` strict-validates; TEXT_STROKE_ABSENT is null and
  BoxExtras acceptance of `textStroke: null` already holds.

## Fix plan (all inside audit/src/air-contracts/** + tests)

1. side-records.mjs: add `'fontStyle'` to BOX_EXTRAS_FIELDS; export
   frozen `FONT_STYLE_KEYWORDS`; enum-check in validateBoxExtrasInner.
2. side-records.mjs: accept token-form transformOrigin in BoxExtras
   (string x/y, optional z string|null) alongside the pixel pair.
3. validate.mjs: require `fontStyle` in BOX_EXTRAS_FIELDS via
   validateSideRecordContracts; add canonical fontStyle check.
4. Tests: fontStyle matrix (good/bad/strict), real-resolver strict
   validation for italic/oblique/inherited cases, transformOrigin token
   form, mutation teeth (removing the field declaration turns tests red).

## Follow-ups (out of scope, for tower to schedule)

- air-runtime normalizeBoxExtras: preserve fontStyle/textStroke if a
  consumer needs them (currently dropped; runtime.mjs reads fontStyle
  from style records instead).
- Decide whether BoxExtras.transformOrigin should carry the resolved
  pixel pair instead of tokens at the producer (air-style scope).
