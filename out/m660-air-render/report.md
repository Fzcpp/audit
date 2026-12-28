# M660 — air-render text decoration + stroke paint: research + localized fix

Scope: `audit/src/air-render/**`, `audit/test/air-render/**`, `audit/out/m660-air-render/**`.
Labels: [C] code read, [T] Node run this mission. Base `c3efd2cc`, Node v24.15.0.
Prior: M613 (stroke draw path), M629 (stroke quality), M643 (stroke/shadow guard),
M625 (runtime wiring), M580/M598 (render studies).

## 1. text-decoration lines: absent end to end [C]

| # | Gap | Location | Sev | Fixable in M660 scope |
|---|-----|----------|-----|------------------------|
| D1 | No computed decoration anywhere. `grep -ri decor src/` = 0 hits; resolver side-table props list `text-stroke*` (`resolver.mjs:1435`) but no `text-decoration`; `BoxExtras` has no decoration field (`side-records.mjs:85`). The `text-decoration` declarations compile and carry through the generic cascade (opacity-filter test) but nothing downstream reads them. | `air-style/resolver.mjs`, `air-contracts/side-records.mjs` | P2 (feature missing) | **No** — needs resolver + contracts + runtime + font metrics; multi-module |
| D2 | No renderer support: zero hits in `air-render` (grep). No instance flag (bits 0–6 taken, `KNOWN_MASK 0x7f` `shaders.mjs:82`; bit 7 = only free bit), no shader branch, no glyph-emission rule (underline offset/thickness, line-through, overline, wavy styles, color inheritance). | `shaders.mjs:71-82`, `batch.mjs` | P2 | **No** — air-render slice alone (bit 7 + a BOX-kind line pass or GLYPH-slot encoding) is storable but has no producer; shipping dead encoding surface without metrics is not low-risk |
| D3 | Tooling probe [T]: `normalizeDeclaration('text-decoration', v)` (`tools/air-compiler/selector-compile.mjs`) passes values through verbatim (`underline line-through red 2px`), shorthand-classified; no parser/validator exists to reuse. | `tools/air-compiler` | P3 | No (out of scope dir) |

Follow-up scope (each independently reviewable):
- **F-D1 contracts+style**: `textDecoration` side record (lines[], style, color, thickness, offset) mirroring `textStroke` (`side-records.mjs:279`), resolver build + inheritance (`resolver.mjs:1677` pattern), `BOX_EXTRAS_FIELDS` entry.
- **F-D2 runtime+font**: thread through `normalizeBoxExtras`/merge (the M625 stroke pattern, `render-plan.mjs:1623,1681`); emit line quads from font metrics (underlinePosition/thickness are OS/2 sCapHeight-adjacent metrics — no such fields in glyph records today, `glyph-atlas.mjs`), or synthesize from fontSize with documented approximation.
- **F-D3 air-render**: allocate bit 7 (`GLYPH_DECORATION` or a line kind), decide encoding (extra slot reuse conflicts with stroke/shadow — see S2 fix below), add fragment branch + mock-GL tests, browser pixel gate vs Chrome (cannot run in this mission's Node-only budget).

## 2. text-stroke paint quality: mostly landed, one pack-time hole [C][T]

Landed before M660 (verified by read + 135/135 baseline tests): resolver
(`resolver.mjs:1677,1755`), contract validation (`side-records.mjs:279`),
font normalize + quad expansion (`glyph-atlas.mjs:127,171,940`), runtime
wiring (M625: `render-plan.mjs:94-100,1270,1623,5178`; `runtime.mjs:1048`),
render flag/slots (`shaders.mjs:49-56,79`; `batch.mjs:878-928`), M629
alpha<=0 rejection, flat-width fallback, 1024px clamp, hostile-getter
degradation; M643 R2 shadow-wins guard for *descriptive* specs.

| # | Gap | Location | Sev | Fixable in scope |
|---|-----|----------|-----|-------------------|
| S1 | **Caller-supplied `GLYPH_STROKE` bit bypasses every guard.** `flags`/`aParams` enter via `sanitizeInstanceFlags` (`batch.mjs:602`, mask keeps bit 6), but the stroke block only ever *sets* the bit. Probe [T]: raw bit alone → flags=64, zero slots → shader stroke branch inflates coverage from `strokeW=0` with a garbage border color; raw bit + rejected spec (bad color / alpha 0) → bit survives; raw bit + shadow bit → flags=65 with shadow slots (M643 R2 hole for the raw path); raw bit on TEXTURE_QUAD/BOX → bit survives (shader kind-gates it, but packed contract diverges). | `batch.mjs:608,878-950` | P2 | **Yes — fixed (below)** |
| S2 | Shadow+stroke true composition impossible in one instance (shared `aExtra`/`aBorderColor`; shadow branches precede stroke `shaders.mjs:297,314,402`). M643 chose shadow-wins + documented F1. Unchanged. | `shaders.mjs`, `batch.mjs:913` | P3 | No — needs 2 instances or new slot layout (contracts change) |
| S3 | SDF-approximate outline (coverage inflation `shaders.mjs:411`), not device-independent Chrome parity; padding-2 atlas ring limits wide strokes (M613 F2/F3). Pixel-parity claims need a browser gate. | `shaders.mjs:402-421`, `glyph-atlas.mjs:66` | P3 | No — rasterizer/air-font + browser gate; out of scope dirs |
| S4 | Font-layer width unclamped (air-font accepts 1e9; render clamps at pack, M629 F-a). | `glyph-atlas.mjs:171` | P3 | No (air-font dir); render-side clamp already bounds the buffer |

## 3. Draw ordering [C]

Order-preserving by construction, no gap found:
- Batcher walks input once (`batch.mjs:1024`), merges only *contiguous*
  same program/texture/grad/scissor runs (`:1096-1108`); never reorders.
  `RenderBatcher.batch` pushes in input order (`:1440`); typed-array
  input is copied verbatim (`:1417`).
- Renderer splits caller batches into contiguous same-page runs in order
  (`renderer.mjs:1346+`, backdrop-skip `1248-1255`), each run one instanced
  draw; a stroked glyph neither splits nor moves (M613 test: 1 draw call).
- Stroke composites *inside* the glyph fragment (under fill,
  `shaders.mjs:415`), so intra-glyph paint order is fixed regardless of
  batching; inter-glyph order = input order.
- One documented quirk kept (M629 B2): `splitBatches` counts textured page
  transitions only. No code change (stat definition locked by M598 tests).

## 4. M660 fix (localized, additive) [T]

`src/air-render/batch.mjs` only (+22 lines, zero signature changes):
pack-time reconciliation after the descriptive stroke block (`:930`,
before the single `fields.aParams` writeback `:957`). If the bit is set,
keep it only for a complete shadow-free GLYPH packing
(`aExtra[0] > 0 && aBorderColor[3] > 0`, no shadow bits); otherwise clear
only the bit — slots, kind, color, UVs byte-identical. Legitimate
pre-packed encodings (named `aExtra`/`borderColor`, `fields` inner form,
`aParams` round-trip) survive; descriptive-spec path unchanged; specs
without the raw bit take the exact legacy path.
Boundary (documented in header): pre-packed *array* inputs
(`writeRenderInstance` array branch, `batch` Float32Array input) bypass
`createInstanceFields` by contract and are copied verbatim — reconciliation
is a spec-packing guard, not a buffer sanitizer.

Tests `test/air-render/m660-stroke-flag-reconcile.test.mjs` (10): bare-bit /
rejected-spec / shadow-pairing / non-GLYPH clearing with slot-preservation
assertions; pre-packed survival (3 forms); legacy parity; shader contract
(kind gate + branch order); mock-GL upload + single-draw order; source
hygiene; 1000-instance linear guard. Mutation check: disabling the guard
fails 6/10 (teeth confirmed), restored after.

Verification [T]: baseline 135/135 pre-fix → **145/145 pass, exit 0**
post-fix (`node --test test/air-render/*.test.mjs` explicit list; Node 24
treats a bare directory arg as a single failing test — use the glob/file
list). No Chrome/cargo/install run (mission constraint); shader pinned by
source-contract tests only — pixel parity remains [unverified, needs
browser gate] per S3.
