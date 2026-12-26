# M335 official golden capture — original clash-royale game page

- schemaVersion: audit-m1-official-golden-corpus/1
- goldenKind: official-golden (goldenProvenance: official-chrome)
- corpusHash: 891540adecfccd85da2d681dbb1b73505ec3400cfbed5bd144e53165a3f14947
- capturedAt: 2026-12-26T04:52:14.852Z
- seed: 1592594996; viewport: 390x844; dprs: 1, 2
- source: original built game games/clash-royale (site); repoHead=e75e363eb4ff01a8574707dbf6c0f57016a02f76; game.html=a35a765b806b…; demo/game.js=1463a0881572…; ui/game.css=bce952bdf74c…; glb=29; icons=29
- environment: os=win32/x64; chrome=159.0.8154.113 (headless=true); gpu=ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)
- environmentFormalCheck (formal-env-manifest.mjs): ok=true
- window: headless deterministic reference capture; windowValid=false; exclusiveWindow=false; chromeLockHeld=false; slot=slot-audit-m335-official-golden-10608.lock; slotRelease={"released":true,"renamedTo":"released-slot-audit-m335-official-golden-10608.lock-1798260734850.lock","lockExistsAfterRelease":false}; chrome.lock exists after run=false
- chromeCountBefore/AfterClose: 0/0; pageErrors=0; consoleErrors=0; badResponses=0
- deterministic compositor flags: --run-all-compositor-stages-before-draw --disable-new-content-rendering-timeout --disable-threaded-animation --disable-threaded-scrolling --disable-checker-imaging; freeze CSS injected at init before first paint
- self-verification (verifyOfficialGoldenCorpus): ok=true
- capture duration observation only (NOT a timing gate): total 9439 ms

## Scenes (original game screens, NOT the mountIR synthetic preset)

### scene: battle — /game.html?battle=1&nopause=1 (root #screen-battle)
- primeFrames=2; postFreezeFrames=3; expectedReadback keys=31
- preset mapping: no single original screen equals the mountIR synthetic hybrid preset (22 deck card tiles + battleHud shell with 5 hand cards); closest original screen for the HUD half is the ORIGINAL BATTLE screen HUD over the real 3D arena, closest for the 22-card list is the ORIGINAL DECK screen (scene "deck")
  - presetTimer: hud.timer = "1:45" ↔ original #timer "1:45" (timeLeft 105s, phase normal, rate ×1)
  - presetElixir: hud.elixirValue = "8" ↔ original #elixir-count "8"; preset hud.elixirProgress 0.75 (continuous) vs original #elixir-bar 10 discrete segments with --p = clamp(elixir - i) → 8 full / 2 empty (≈0.80)
  - presetCrowns: preset leftCrowns "2" / rightCrowns "1" ↔ original crowns[0]=player=2 (right, blue) / crowns[1]=enemy=1 (left, red): counts match, left/right sides are mirrored (original enemy left / player right)
  - presetHand: preset 5 handCard slots (synthetic static cost/level) ↔ original 4 hand cards + 1 next card (5 cards total) drawn from a seeded shuffle of the 8-card DEFAULT_DECK (deterministic ids recorded in metadata.frozenState.hud)
- differences (honest boundaries):
  - NOT the mountIR preset scene: original battle screen paints a Three.js WebGL2 3D arena (#stage, antialias + bloom post-processing + shadow map) + DOM HUD; mountIR paints vector instances + glyph atlas canvas
  - no 22-card deck list on the original battle screen; the 22-card collection lives on the separate original deck screen (captured as scene "deck")
  - text is original DOM text using CSS font stacks (--font-ui Microsoft YaHei UI..., --font-display/--font-num Bahnschrift...), not Consolas bold atlas glyph quads; textRects/boxes are original DOM geometry, not mountIR expected-boxes ids (card-N:..., hud:...)
  - preset elixirProgress is a single continuous 0..1 fill (0.75); original elixir is 10 discrete DOM segments (at 8: eight full, two empty)
  - crown pills mirrored: original left=enemy(red, 1 filled)/right=player(blue, 2 filled); preset left blue-ish pill=2/right red-ish pill=1
  - original frozen state has no selected hand card (selected=-1, no deploy overlay/ghost); preset marks hand-0 selected
  - original high-quality renderer caps canvas pixelRatio at min(dpr, 1.75) (DPR2 backing 682x1477: 390*1.75=682.5 floored by the canvas width setter, 844*1.75=1477), not 2.0; preset/mountIR uses renderScale=2
- DPR1: 390x844 png sha256=cf2d696a937f57f340c9cb2b9305f271419da4c43e9acbbb764ad4020efa1632 bytes=undefined; boxes=92; textBoxes=22; textRects=23; clippedTextBoxes=0
- DPR2: 780x1688 png sha256=69b662c8bd95ea7a3f1f15e08548bb11b75e2e09177719715d523d858a7fa3fe bytes=undefined; boxes=92; textBoxes=22; textRects=23; clippedTextBoxes=0

### scene: deck — /game.html?deck&nopause=1 (root #screen-deck)
- primeFrames=6; postFreezeFrames=0; expectedReadback keys=16
- preset mapping: closest original screen for the 22-card deck list half of the mountIR preset (22 card tiles with progress/level/selected semantic slots) is the ORIGINAL DECK screen (#screen-deck: 8 deck slots + 22-card collection as DOM buttons) over the frozen 3D menu arena
  - presetDeck: preset 22 card tiles in 3-column scissor grid [12,92,366,520] ↔ original 8 deck slots + 22 collection cards (30 DOM cards; icons/rarity/name/cost, static level "1", no progress bar, no selected ring, no scissor scroll)
  - presetValues: preset level/progress/selected slots (e.g. card-2 level "14", progress 0.92) have no DOM counterpart on the original deck screen; the original screen is left at its real default state (default 均衡推进 deck, avg cost 3.1, collection count 22)
- differences (honest boundaries):
  - original deck screen is a DOM layout (responsive grid + detail panel + presets + difficulty + battle bar) inside an internally scrollable #screen-deck panel; 390x844 clips content below the fold (recorded in clippedTextBoxes, not visible textRects)
  - original deck cards are DOM buttons with PNG icons; mountIR preset cards are canvas vector rects/gradients/rings in a scissor-scrolled 3-column list
  - original has no per-card progress/level/selected slots on the deck screen (level text is static "1", rarity text present, no progress bar, no selected ring)
  - 3D backdrop is the real Three.js menu camera scene (seeded idle demo units, river/foam/torch/motes animation) frozen at deterministic virtual frame 6, not a flat vector backdrop
  - text is original DOM text (--font-ui/--font-display/--font-num CSS stacks), not Consolas bold atlas glyph quads
- DPR1: 390x844 png sha256=08cc904dabdbe44721baa5c5d015032c536fa38696f8abd3d5e76ca77a4fa436 bytes=undefined; boxes=262; textBoxes=61; textRects=61; clippedTextBoxes=87
- DPR2: 780x1688 png sha256=e6f99281ae4149b93bee54210846a75437c166aff96ea0f862c3f06837697f09 bytes=undefined; boxes=262; textBoxes=61; textRects=61; clippedTextBoxes=87

## Files (sha256 in hashes.json; corpusHash over sorted "<sha256>  <path>\n")

- battle/dpr1/golden.png: cf2d696a937f57f340c9cb2b9305f271419da4c43e9acbbb764ad4020efa1632 (304537 B)
- battle/dpr1/metadata.json: 97cb003aaeecc9aae07189308831ab75f2b80487aa7c718ccdb75f150a1dc21f (69014 B)
- battle/dpr2/golden.png: 69b662c8bd95ea7a3f1f15e08548bb11b75e2e09177719715d523d858a7fa3fe (982422 B)
- battle/dpr2/metadata.json: fdd662b0c7aff2e96174ddd2705587687b6d0d730412715113607bfa69bc2433 (69022 B)
- corpus.json: 90a4e8f635fcadaeb42d0224e037f747945392cd66533fb794460bd04f8dde0d (13815 B)
- deck/dpr1/golden.png: 08cc904dabdbe44721baa5c5d015032c536fa38696f8abd3d5e76ca77a4fa436 (235652 B)
- deck/dpr1/metadata.json: c003902127e72d2b27e30a791d78712f3989aa6a9259e6d17caf99fac176564e (251277 B)
- deck/dpr2/golden.png: e6f99281ae4149b93bee54210846a75437c166aff96ea0f862c3f06837697f09 (686044 B)
- deck/dpr2/metadata.json: fb0a548a116fdeb6c730e20ce7568317e08a155d273f563f704684e4e9561210 (251285 B)
- environment.json: d8719ae05012afcbfb17f6bc78a7517ae2771968005e9fba91916d56caad236f (2909 B)

## Reproducibility

- Re-run: `node tools/m1/official-golden-capture.mjs --out-dir out/m335-official-golden-rerun` in a fresh 1-slot window; compare `hashes.json` corpusHash and per-file sha256 with this corpus.
- Verify without Chrome: `node tools/m1/official-golden-capture.mjs --verify out/m335-official-golden`
- Golden is only official when formal-env check passes (win32 + Chrome major 159 + AMD D3D11 + font fingerprint) and verify reports ok=true.

## Honest boundaries / next step

- This is a deterministic non-exclusive reference capture (1 .team/slots slot, chrome.lock never held); windowValid=false — not a formal timing window.
- Original game screens cannot replicate the mountIR synthetic preset scene 1:1 (see mapping/differences above); a future vsChrome formal run must render the original-compatible target scene and consume this corpus golden screenshot + textRects/boxes via buildGoldenEvidenceForAdapter / buildOfficialGoldenVsChromeArm (and assembleVisualEvidence golden override in visual-evidence-capture.mjs). Current dom-mirror vsChrome numbers remain reference-only.
- Binary corpus stays gitignored under audit/out/ per repo convention (no large binaries committed); this tool + pure-Node tests are the committed deliverable.
