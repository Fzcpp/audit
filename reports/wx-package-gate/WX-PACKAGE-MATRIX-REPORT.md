# WX package gate — real artifact matrix (M117，M276 分层标注)

- Generated: 2026-12-25T14:29:26.964Z by `tools/wx-package-gate/run-matrix.mjs` (all numbers script-computed; do not hand-edit).
- Games root scanned (read-only): `D:\Projects2027\lowpoly-game\games`
- Limits: main ≤ 4194304 B (4 MiB), total ≤ 31457280 B (30 MiB), independent sub ≤ 4194304 B, normal-sub audit budget ≤ 4194304 B.
- 证据层级: `L1-static-web-site-trial`（L1 静态字节试算；L3 模拟器 = 未执行，L4 真机 = 未执行，realDeviceVerified=false, simulatorVerified=false）。
- 本矩阵的逐行结论都是 **9 款游戏 Web site 试算**（`kind=web-site-trial`，层级 `L1-static-web-site-trial`）；**真微信合集（minigame-1）静态包门**分开记录在 `reports/wx-evidence-prep/wx-evidence-checklist.json` 的 `realCollectionStaticGate` 字段（层级 `L1-static-bytes`），由 `check-wx-evidence.mjs --real-collection-dir` 实测生成。两者不得互相冒充，也不得冒充 L3/L4 分包通过。

> **口径警告（必读）**：被扫描对象是 9 款游戏的 **Web `site/` 目录**，不是微信开发者工具打出的真 WX 包。任何 Web 产物里都没有 `game.json`/`app.json`，因此检查器把全部文件归入主包——这是**试算口径**（体积估算），**不能冒充真机分包门通过**。真 WX 包必须在微信开发者工具里按 `subpackages[].root` 分包后，用 `--zip`/`--dir` 对真包复测。是否超限（如 `switch-lab`）只是 Web 产物视角的结论。

## Summary

- Games requested: 9; measured: 9; PASS: 9; FAIL: 0.
- Extra tool page `switch-lab`: FAIL at 5385453 B (5.136 MiB) as a single main package — tool page, excluded from the 9-game collection by design; see its row.

## Matrix

| Game | Files | Main (raw) | Main MiB | Gzip est. (info) | Total | Verdict | JS files/bytes | Top file |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| boxhead | 63 | 1682313 | 1.604 | 467507 | 1682313 | **PASS** | 6 / 1264295 | `demo/game-demo.js` (1183376 B) |
| brick-breaker | 4 | 188656 | 0.18 | 43572 | 188656 | **PASS** | 1 / 144804 | `game.js` (144804 B) |
| clash-royale | 63 | 2599932 | 2.479 | 647160 | 2599932 | **PASS** | 1 / 1282735 | `demo/game.js` (1282735 B) |
| crossy-road | 19 | 1305859 | 1.245 | 257503 | 1305859 | **PASS** | 2 / 1132668 | `game.js` (1115622 B) |
| flippy-knife | 13 | 1328617 | 1.267 | 307083 | 1328617 | **PASS** | 1 / 1061501 | `game.js` (1061501 B) |
| fruit-ninja | 4 | 175079 | 0.167 | 42869 | 175079 | **PASS** | 1 / 142638 | `game.js` (142638 B) |
| metro-dash | 12 | 1187739 | 1.133 | 234913 | 1187739 | **PASS** | 1 / 1096311 | `game.js` (1096311 B) |
| random-dice | 25 | 1446098 | 1.379 | 394028 | 1446098 | **PASS** | 1 / 870428 | `dist/game.js` (870428 B) |
| sheep-sheep | 6 | 1160750 | 1.107 | 224305 | 1160750 | **PASS** | 1 / 1117883 | `game.js` (1117883 B) |
| switch-lab *(tool)* | 603 | 5385453 | 5.136 | 3321340 | 5385453 | **FAIL** | 2 / 9835 | `data/report.json` (499276 B) |

Gzip column is a per-file gzip level-9 trial estimate (informational only). Official WX limits judge uncompressed bytes, so a game whose raw bytes FAIL but gzip passes still FAILs (e.g. `switch-lab`).

## Per-game detail

### boxhead — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\boxhead\site`; files: 63; manifest found: no (Web artifact — all files attributed to main).
- Main: 1682313 B (1.604 MiB) vs limit 4194304 B; total: 1682313 B vs 31457280 B; gzip estimate: 467507 B.
- By kind: js=1264295B/6, audio=167186B/26, data=126838B/21, web-markup=70690B/3, model=53304B/6, other=0B/1.
- JS: 6 files, 1264295 B (in main 1264295 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: demo/game-demo.js (1183376 B); ui/game.css (41308 B); ui/core.js (26669 B); assets/sounds/543_Creature.Zombie.Ambience.2.wav.mp3 (23736 B); assets/sounds/563_World.End.wav.mp3 (22620 B).
- Top extensions (raw): .js=1264295B, .mp3=167186B, .json=126838B, .glb=53304B, .css=41308B, .html=29382B; gzip: .js=259770B, .mp3=157852B, .json=20045B, .glb=12326B, .css=9598B, .html=7896B.

### brick-breaker — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\brick-breaker\site`; files: 4; manifest found: no (Web artifact — all files attributed to main).
- Main: 188656 B (0.18 MiB) vs limit 4194304 B; total: 188656 B vs 31457280 B; gzip estimate: 43572 B.
- By kind: js=144804B/1, web-markup=43852B/2, other=0B/1.
- JS: 1 files, 144804 B (in main 144804 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: game.js (144804 B); styles.css (27091 B); index.html (16761 B); .nojekyll (0 B).
- Top extensions (raw): .js=144804B, .css=27091B, .html=16761B, (no-ext)=0B; gzip: .js=32992B, .css=5955B, .html=4605B, (no-ext)=20B.

### clash-royale — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\clash-royale\site`; files: 63; manifest found: no (Web artifact — all files attributed to main).
- Main: 2599932 B (2.479 MiB) vs limit 4194304 B; total: 2599932 B vs 31457280 B; gzip estimate: 647160 B.
- By kind: js=1282735B/1, model=1091024B/29, image=131264B/29, web-markup=94909B/3, other=0B/1.
- JS: 1 files, 1282735 B (in main 1282735 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: demo/game.js (1282735 B); assets/models/generated/unit_balloon.glb (109508 B); assets/models/generated/tower_king.glb (88888 B); assets/models/generated/unit_bomber.glb (69652 B); assets/models/generated/tower_princess.glb (63908 B).
- Top extensions (raw): .js=1282735B, .glb=1091024B, .png=131264B, .css=62977B, .html=31932B, (no-ext)=0B; gzip: .glb=268769B, .js=247488B, .png=107339B, .css=12848B, .html=10696B, (no-ext)=20B.

### crossy-road — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\crossy-road\site`; files: 19; manifest found: no (Web artifact — all files attributed to main).
- Main: 1305859 B (1.245 MiB) vs limit 4194304 B; total: 1305859 B vs 31457280 B; gzip estimate: 257503 B.
- By kind: js=1132668B/2, model=119896B/10, web-markup=52267B/4, image=696B/1, data=332B/1, other=0B/1.
- JS: 2 files, 1132668 B (in main 1132668 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: game.js (1115622 B); styles.css (29871 B); assets/models/generated/char_unicorn.glb (19012 B); sound-test.js (17046 B); assets/models/generated/char_chicken.glb (14872 B).
- Top extensions (raw): .js=1132668B, .glb=119896B, .css=39188B, .html=13079B, .svg=696B, .json=332B; gzip: .js=219426B, .glb=24414B, .css=8617B, .html=4531B, .svg=310B, .json=185B.

### flippy-knife — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\flippy-knife\site`; files: 13; manifest found: no (Web artifact — all files attributed to main).
- Main: 1328617 B (1.267 MiB) vs limit 4194304 B; total: 1328617 B vs 31457280 B; gzip estimate: 307083 B.
- By kind: js=1061501B/1, model=238796B/8, web-markup=28028B/2, data=292B/1, other=0B/1.
- JS: 1 files, 1061501 B (in main 1061501 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: game.js (1061501 B); assets/models/generated/knife_ninja.glb (30296 B); assets/models/generated/knife_gold.glb (30276 B); assets/models/generated/knife_survival.glb (30196 B); assets/models/generated/knife_butcher.glb (30120 B).
- Top extensions (raw): .js=1061501B, .glb=238796B, .css=19507B, .html=8521B, .json=292B, (no-ext)=0B; gzip: .js=202778B, .glb=96065B, .css=5274B, .html=2775B, .json=171B, (no-ext)=20B.

### fruit-ninja — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\fruit-ninja\site`; files: 4; manifest found: no (Web artifact — all files attributed to main).
- Main: 175079 B (0.167 MiB) vs limit 4194304 B; total: 175079 B vs 31457280 B; gzip estimate: 42869 B.
- By kind: js=142638B/1, web-markup=32441B/2, other=0B/1.
- JS: 1 files, 142638 B (in main 142638 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: game.js (142638 B); styles.css (24038 B); index.html (8403 B); .nojekyll (0 B).
- Top extensions (raw): .js=142638B, .css=24038B, .html=8403B, (no-ext)=0B; gzip: .js=34145B, .css=6041B, .html=2663B, (no-ext)=20B.

### metro-dash — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\metro-dash\site`; files: 12; manifest found: no (Web artifact — all files attributed to main).
- Main: 1187739 B (1.133 MiB) vs limit 4194304 B; total: 1187739 B vs 31457280 B; gzip estimate: 234913 B.
- By kind: js=1096311B/1, model=73044B/7, web-markup=18029B/2, image=355B/1, other=0B/1.
- JS: 1 files, 1096311 B (in main 1096311 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: game.js (1096311 B); assets/models/generated/metro_powerups.glb (23016 B); assets/models/generated/metro_runner.glb (16700 B); styles.css (13304 B); assets/models/generated/metro_train.glb (11156 B).
- Top extensions (raw): .js=1096311B, .glb=73044B, .css=13304B, .html=4725B, .svg=355B, (no-ext)=0B; gzip: .js=207390B, .glb=21996B, .css=3486B, .html=1773B, .svg=248B, (no-ext)=20B.

### random-dice — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\random-dice\site`; files: 25; manifest found: no (Web artifact — all files attributed to main).
- Main: 1446098 B (1.379 MiB) vs limit 4194304 B; total: 1446098 B vs 31457280 B; gzip estimate: 394028 B.
- By kind: js=870428B/1, model=535756B/20, web-markup=34895B/2, image=5019B/1, other=0B/1.
- JS: 1 files, 870428 B (in main 870428 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: dist/game.js (870428 B); assets/models/arena.glb (265632 B); styles/game.css (34478 B); assets/models/boss_nimbus.glb (27236 B); assets/models/boss_ix10.glb (23072 B).
- Top extensions (raw): .js=870428B, .glb=535756B, .css=34478B, .svg=5019B, .html=417B, (no-ext)=0B; gzip: .js=237253B, .glb=147832B, .css=7239B, .svg=1388B, .html=296B, (no-ext)=20B.

### sheep-sheep — PASS
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\sheep-sheep\site`; files: 6; manifest found: no (Web artifact — all files attributed to main).
- Main: 1160750 B (1.107 MiB) vs limit 4194304 B; total: 1160750 B vs 31457280 B; gzip estimate: 224305 B.
- By kind: js=1117883B/1, web-markup=26855B/2, model=15980B/1, data=32B/1, other=0B/1.
- JS: 1 files, 1117883 B (in main 1117883 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: game.js (1117883 B); styles.css (18941 B); assets/models/generated/sheep.glb (15980 B); game.html (7914 B); assets/models/generated/manifest.json (32 B).
- Top extensions (raw): .js=1117883B, .css=18941B, .glb=15980B, .html=7914B, .json=32B, (no-ext)=0B; gzip: .js=213662B, .css=4862B, .glb=2877B, .html=2832B, .json=52B, (no-ext)=20B.

### switch-lab — FAIL
- 证据层级: `L1-static-web-site-trial`（非 L3 模拟器 / L4 真机结论）。
- Site (read-only): `D:\Projects2027\lowpoly-game\games\switch-lab\site`; files: 603; manifest found: no (Web artifact — all files attributed to main).
- Main: 5385453 B (5.136 MiB) vs limit 4194304 B; total: 5385453 B vs 31457280 B; gzip estimate: 3321340 B.
- By kind: image=4867695B/598, data=499276B/1, js=9835B/2, web-markup=8647B/2.
- JS: 2 files, 9835 B (in main 9835 B); .air1: 0; source maps: 0 files / 0 B.
- Independent self-containment scan: performed=true, checkedJsFiles=0, violations=0 (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).
- Failures:
  - `MAIN_PACKAGE_OVER_LIMIT`: 主包超出平台上限：实际 5385453 B，上限 4194304 B，超出 1191149 B
- Observation `WEB_ARTIFACT_NO_WX_MANIFEST` (info): Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.
- Top files: data/report.json (499276 B); data/alpha-stack-gradient/reference.png (79397 B); data/opacity-group-clip-first/reference.png (67731 B); data/float-inline-wrap/typora.png (63254 B); data/line-clamp-full-ellipsis/typora.png (61168 B).
- Top extensions (raw): .png=4866948B, .json=499276B, .js=9835B, .css=7505B, .html=1142B, .svg=747B; gzip: .png=3215061B, .json=99138B, .js=3912B, .css=2311B, .html=625B, .svg=293B.

## M3 逐款 Go/No-Go 空矩阵模板（M276，全部 pending/unverified）

> 本节由 `buildM3GoNoGoTemplate()` 生成，只是逐款 × 检查项的待验结构（docs/07 §8.3 必验清单）：每项恒为 `unverified`/`pending`，**不预填任何结论、不升级结论**。须在 L1-static-bytes / L3-simulator / L4-real-device 对应层级实测后由后续任务逐项回填并附证据；任一 check 未验则该款不得标 Go。

| 游戏 | 逐款结论 | 检查项（全部待验） |
| --- | --- | --- |
| boxhead | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| brick-breaker | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| clash-royale | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| crossy-road | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| flippy-knife | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| fruit-ninja | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| metro-dash | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| random-dice | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |
| sheep-sheep | `pending` | pkg-static-bytes: pending、pkg-simulator-load: pending、jsvm-globals: pending、wasm-instantiate: pending、webgl-matrix: pending、gl-state-sync: pending、image-chain: pending、font-text: pending、capsule-avoidance: pending、system-info: pending |

- 模板汇总: gamesRequested=9, go=0, noGo=0, pending=9（整体结论 `pending`）。

## Checker blind spots found & fixed (M117)

- **No-manifest Web artifacts were silent.** Before M117 a directory without `game.json` silently attributed everything to main. Now `WEB_ARTIFACT_NO_WX_MANIFEST` is surfaced (info) whenever a Web entrypoint exists without a manifest, so reviewers cannot mistake the trial estimate for a real subpackage result.
- **Source maps polluted JS accounting.** `*.js.map` etc. now classify as `source-map`: bytes still counted toward the package (conservative) but excluded from JS risk totals, with a `SOURCE_MAPS_COUNTED_IN_PACKAGE_BYTES` observation. No real artifact currently ships maps (0 B everywhere), but the trap is closed.
- **Compressed vs uncompressed divergence was invisible.** Added informational per-file gzip-9 estimate (`breakdown.gzipEstimate`) for dir/ZIP modes (pure `{path,bytes}` lists report `performed:false` instead of guessing). It never affects pass/fail — official WX limits judge uncompressed bytes.
- **`.wasm` ownership verified.** Real artifacts ship no wasm today; a fixture regression test proves a `layout_kernel.wasm` counts toward its owning (main) package and classifies as `wasm`.
- **Images/fonts/models verified not misjudged as JS risk.** Kind classification keeps `image`/`font`/`model` out of JS totals on all 9 real artifacts (see per-kind bytes); the independent-subpackage JS scan remains correctly vacuous without independent subs.
- **Thresholds unchanged.** No limit was relaxed to make any game pass; `switch-lab` FAIL is reported as-is.

## Reproduce

```bash
cd audit
AUDIT_GAMES_ROOT=<path-to-games> node tools/wx-package-gate/run-matrix.mjs
node --test test/wx-package-gate/*.test.mjs
```

Without `AUDIT_GAMES_ROOT`, the matrix falls back to the git-common-dir sibling `games/` (Tower worktree layout) and then `../games`; if none resolves, every game is recorded as `pending-missing-artifact` instead of crashing or fabricating numbers.

