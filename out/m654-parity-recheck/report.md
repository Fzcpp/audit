# M654 — Real-Chrome parity recheck after animation/stroke/gradient waves

Re-run of the M596/M611 parity survey on `tower-base-20261224` HEAD `c3efd2cc`
(after M625 textStroke, M574 gradients, M612–M641 animations, M639–M640, and
the M653 visual-diff load-timer fix `3e340f44`). Chrome `159.0.8154.113`,
Node `v24.15.0`, viewport 1000×900 @ DPR 1, `--system-fonts`. Every report
carries `windowValid=false, perfClaim=false`; no performance conclusions are
drawn. Before and after every Chrome launch the guards confirmed
`D:/Projects2027/lowpoly-game/.team/air-perf-active` and
`.team/chrome.lock` did not exist; the runner's own slot guard released
cleanly. Commands mirror M611; diffs use the same offline pair mode M596/M611
used (in-process capture would write outside scope). This run touches no
`src/` or `test/` files — the deliverable is the survey itself.

## Commands (run from the wt-654 worktree)

```bash
node audit/tools/air-sample-runner/run-sample.mjs --game <brick-breaker|boxhead> \
  --system-fonts --games-root D:/Projects2027/lowpoly-game/games \
  --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe" \
  --out audit/out/m654-parity-recheck/<id>/report.json \
  --screenshot audit/out/m654-parity-recheck/<id>/screenshot.png        # exit 0 both
node audit/tools/air-visual-diff/compare.mjs --game <id> --no-air \
  --games-root D:/Projects2027/lowpoly-game/games --chrome <chrome> \
  --out-dir audit/out/m654-parity-recheck/<id>/visual-original          # exit 0 both
node audit/tools/air-visual-diff/compare.mjs --game <id> [--tolerance 4|12|24] \
  --original .../visual-original/original.png \
  --air .../<id>/screenshot.png --out-dir .../<id>/visual-diff[-tol<N>] # exit 0 all (offline)
```

## Headline vs M611 baseline

| Game (AIR sample) | M611 | M654 |
| --- | --- | --- |
| brick-breaker `pass` / exit | `true` / 0 | `true` / 0, `failedChecks=[]` |
| brick screenshot | 230,713 B, `via=cdp`, attempts=1 | **282,873 B**, `via=cdp`, attempts=1 |
| brick frames | 11, `canvas2d`, presented/uploaded 11 | 11, `canvas2d`, presented/uploaded 11, `renderCalls=14` |
| boxhead `pass` / exit | `true` / 0 | `true` / 0, `failedChecks=[]` |
| boxhead screenshot | 131,208 B, `via=cdp`, attempts=1 | 130,953 B, `via=cdp`, attempts=1 |
| boxhead frames | 11, `webgl2-3d`, `renderedFrames=11`, `renderCalls=33` | 11, `webgl2-3d`, `renderedFrames=11`, `renderCalls=40`, `sharedGlFrames=11`, `sharedGlPresentedFrames=11` (now surfaced) |

Both games: `zeroDom` pass (1 visible `air-canvas`, 0 visible non-canvas),
`state=ready`, boot/runtime/console/page errors 0, exit 0. Boxhead's M611
reporting gap is closed: the runner now surfaces `sharedGlFrames` /
`sharedGlPresentedFrames` (both 11), so the misleading `presentedFrames=0`
canvas2d pair is no longer the only evidence. Originals captured OK both
games (`--no-air` self-diff `identical=true`): brick 492,995 B, boxhead
334,109 B.

## Visual diff vs original (offline, tolerance 0 unless noted)

| Game | tol | diffRatio (diff px / 900,000) | meanAbsDiff | maxChannelDiff | inkMass |
| --- | --- | --- | --- | --- | --- |
| brick-breaker | 0 | 0.79296 (713,664) | 6.945 | 252 | 0.0451 |
| brick-breaker | 4 | 0.12651 (113,855) | 6.945 | 252 | 0.0451 |
| brick-breaker | 12 | 0.10611 (95,497) | 6.945 | 252 | 0.0451 |
| brick-breaker | 24 | 0.08745 (78,701) | 6.945 | 252 | 0.0451 |
| boxhead | 0 | 0.88632 (797,686) | 21.179 | 245 | 0.1444 |
| boxhead | 4 | 0.80075 (720,673) | 21.179 | 245 | 0.1444 |
| boxhead | 12 | 0.67684 (609,154) | 21.179 | 245 | 0.1444 |
| boxhead | 24 | 0.45653 (410,881) | 21.179 | 245 | 0.1444 |

M611 comparison: brick tol0 0.99353→**0.79296**, tol4 0.79151→**0.12651**,
inkMass 0.0637→0.0451, meanAbs 8.151→6.945; tol24 essentially flat
(0.08697→0.08745). Boxhead tol0 1.00000→**0.88632**, tol24 0.75730→**0.45653**,
inkMass 0.2393→0.1444, meanAbs 35.347→21.179 — a large improvement, still
dominated by the missing menu overlay (below). Top tiles: brick tol0
`[256,128] ink 0.3945`, `[768,384] ink 0.0764`, `[512,128] ink 0.1693`;
tol24 `[256,128]` ratio 0.732. Boxhead tol24 `[256,640] ink 0.3150`,
`[384,768] ink 0.2547`, `[0,768] ink 0.3412` (all ratio 1.0).

## Screenshot inspection (files in evidence index)

- **Brick AIR:** the M611 G1 hero-title loss is **fixed in form** — `打砖`
  glyphs are now present (M625 textStroke wave landed), but they render as
  **solid light-grey fill inside a grey box** instead of the original's hollow
  outlined glyphs on transparent background; the `/ 块` part matches closely.
  The grey backdrop box spans both glyph groups and explains the top tol24
  tiles `[128,128] ink 0.3283` / `[256,128] ink 0.3945`. The G2 global dark
  wash is largely gone (tol4 collapse 0.79→0.13; bounding box at tol≥4 shrinks
  to x124–925/y151–739), and the G3 orb/brick rows track the original closely
  now. Remaining brick delta is concentrated in the hero title block.
- **Boxhead AIR:** same M611 finding persists — non-empty real 3D frame
  (player right, zombies mid-left, floorboards) with **no menu overlay**
  (`BOX HEAD`, 开始游戏… absent), while the original shows the full menu
  over a dimmed scene. The AIR scene is also brighter/flatter (menu dim
  layer missing). The improved diff numbers reflect the brighter scene
  matching the original's lit character area better, not an overlay fix.

## Ranked residual gaps

1. **Boxhead menu overlay absent in AIR screenshot** (persists from M611,
   now with healthier scene). Evidence: AIR frame vs original menu; tol24
   still 0.4565, ink 0.1444. Next: timed captures to separate fade timing
   from a DOM-overlay paint miss.
2. **Brick hero title fill-vs-outline** (M596 G1 transformed by M625).
   Evidence: AIR `打砖` solid grey-on-grey-box vs original hollow outline;
   tol24 `[256,128]` ratio 0.732 ink 0.3945. Next: text-stroke-only paint
   for this heading (no fill, no backdrop box).
3. **Brick residual wash/core** — small: tol4→24 only 0.127→0.087 with
   inkMass fixed 0.0451; most remaining diff sits in the hero block above.

## Directed tests (real exit code)

`node --test test/air-sample-runner/run-sample.test.mjs test/air-visual-diff/*.test.mjs`
from `audit/`: **140 pass, 0 fail, exit 0** (the directory-glob form fails on
this Node with `test\air-sample-runner:1:1` — file list used instead).

## Evidence index (all under `audit/out/m654-parity-recheck/`)

- `brick-breaker/report.json`, `brick-breaker/screenshot.png` (282,873 B)
- `brick-breaker/visual-original/{original.png 492,995 B, report.json}`
- `brick-breaker/visual-diff/report.json` (+ tol4/tol12/tol24 variants)
- `boxhead/report.json`, `boxhead/screenshot.png` (130,953 B)
- `boxhead/visual-original/{original.png 334,109 B, report.json}`
- `boxhead/visual-diff/report.json` (+ tol4/tol12/tol24 variants)
- `report.md` (this file)

No `src/` or `test/` files were modified. The `audit/out/` tree is gitignored
(`audit/.gitignore:3`), so JSON/PNG evidence stays local; this report is the
committed deliverable under scope. Lock state: absent before/after every
launch, confirmed again at end of run.
