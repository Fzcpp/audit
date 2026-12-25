# CSS computed-style AOT 基线审计（M127）

> 审计口径：静态审计口径 != 浏览器运行时等价证明；M1 仍须完整 mountIR 像素/盒门（盒容差 ≤0.5px、像素四件套）后方可宣称可烘焙。
> 数字由 `tools/aot-baseline/audit.mjs` 实时计算（确定性排序，禁止手改）。输入：M0a `topTemplates` + compiled-ir manifest + AIR1 描述符（只读）。

- schema: `aot-baseline-1`；gamesRoot: `D:\Projects2027\lowpoly-game\games`
- 总模板: 45；CLONE_READY 17；NEEDS_DYNAMIC_SLOTS 21；DYNAMIC_ONLY 7
- 骨架节点: 119（CLONE_READY 节点 56，占比 0.470588）
- 槽合计: TextSlot 47 / AttrSlot 9 / ClassSlot 2 / StyleSlot 1 / FragmentSlot 9

## 逐游戏汇总

| 游戏 | 模板数 | CLONE_READY | NEEDS_DYNAMIC_SLOTS | DYNAMIC_ONLY | 标记 |
| --- | ---: | ---: | ---: | ---: | --- |
| boxhead | 24 | 12 | 9 | 3 | present |
| brick-breaker | 8 | 4 | 4 | 0 | present |
| clash-royale | 11 | 1 | 6 | 4 | present |
| sheep-sheep | 2 | 0 | 2 | 0 | present |

## 逐模板明细

| 游戏 | templateSourceId | 节点 | 槽 (T/A/C/S/F) | 分类 | intrinsicWidthIsolation | L1 | 外部依赖 |
| --- | --- | ---: | --- | --- | --- | --- | ---: |
| boxhead | ui/core.js:122:14 | 1 | 0/4/0/0/0 | NEEDS_DYNAMIC_SLOTS | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:124:12 | 2 | 0/1/0/0/1 | DYNAMIC_ONLY | no-text-slots | rejected | 30 |
| boxhead | ui/core.js:73:11 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:74:11 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:75:11 | 2 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:76:13 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:77:11 | 2 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:78:11 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:79:14 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:80:11 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:81:11 | 2 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 24 |
| boxhead | ui/core.js:84:12 | 1 | 0/0/0/0/1 | DYNAMIC_ONLY | no-text-slots | rejected | 30 |
| boxhead | ui/hud.js:161:13 | 1 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 33 |
| boxhead | ui/hud.js:188:16 | 1 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 24 |
| boxhead | ui/hud.js:188:7 | 1 | 1/0/0/0/2 | DYNAMIC_ONLY | not-isolated | rejected | 25 |
| boxhead | ui/hud.js:189:54 | 1 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 26 |
| boxhead | ui/hud.js:347:14 | 19 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 33 |
| boxhead | ui/hud.js:355:12 | 16 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 42 |
| boxhead | ui/hud.js:98:40 | 3 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 32 |
| boxhead | ui/menu.js:172:17 | 1 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 33 |
| boxhead | ui/menu.js:174:33 | 2 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 33 |
| boxhead | ui/menu.js:333:38 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 29 |
| boxhead | ui/menu.js:73:9 | 3 | 2/1/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 41 |
| boxhead | ui/menu.js:94:9 | 2 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 39 |
| brick-breaker | src/main.ts:333:26 | 2 | 3/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 41 |
| brick-breaker | src/main.ts:340:26 | 2 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 41 |
| brick-breaker | src/main.ts:457:23 | 2 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 36 |
| brick-breaker | src/main.ts:464:21 | 2 | 3/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 36 |
| brick-breaker | src/main.ts:531:24 | 3 | 4/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 28 |
| brick-breaker | src/main.ts:690:9 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 21 |
| brick-breaker | src/main.ts:692:11 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 21 |
| brick-breaker | src/main.ts:693:11 | 1 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 21 |
| clash-royale | src/main.ts:212:22 | 2 | 1/1/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 64 |
| clash-royale | src/main.ts:303:21 | 2 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 64 |
| clash-royale | src/main.ts:363:10 | 11 | 6/1/0/1/1 | DYNAMIC_ONLY | not-isolated | rejected | 66 |
| clash-royale | src/main.ts:374:39 | 3 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 65 |
| clash-royale | src/main.ts:441:19 | 5 | 2/1/0/0/2 | DYNAMIC_ONLY | not-isolated | rejected | 69 |
| clash-royale | src/main.ts:443:24 | 1 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 65 |
| clash-royale | src/main.ts:447:19 | 1 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 65 |
| clash-royale | src/main.ts:618:19 | 3 | 0/0/0/0/0 | CLONE_READY | no-text-slots | rejected | 40 |
| clash-royale | src/main.ts:624:39 | 1 | 0/0/1/0/1 | DYNAMIC_ONLY | no-text-slots | rejected | 51 |
| clash-royale | src/main.ts:641:49 | 1 | 0/0/1/0/1 | DYNAMIC_ONLY | no-text-slots | rejected | 51 |
| clash-royale | src/main.ts:650:21 | 3 | 2/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 65 |
| sheep-sheep | src/main.ts:117:22 | 4 | 4/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 15 |
| sheep-sheep | src/main.ts:354:35 | 1 | 1/0/0/0/0 | NEEDS_DYNAMIC_SLOTS | not-isolated | rejected | 13 |

## 分类规则

- DYNAMIC_ONLY: ClassSlot>0 或 StyleSlot>0 或 FragmentSlot>0（结构动态，纯克隆静态块无法表达）
- NEEDS_DYNAMIC_SLOTS: 仅 TextSlot/AttrSlot 动态（数据槽可表达，但非纯静态克隆）
- CLONE_READY: 五类槽均为 0（纯静态节点 + 外部 CSS 依赖计数，仅静态归纳口径）
- intrinsicWidthIsolation 来源: AIR1 descriptor slotFlags&0x01 via src/ir-loader load-template.mjs openTemplateDescriptors；无 AIR1 时记 not-compiled，不自创判定
- L1 准入来源: src/template-matcher/selector.mjs createTemplateSelector checkL1Admission（entry.intrinsicWidthIsolation===true）只读探针结果

结论边界: 静态审计口径 != 浏览器运行时等价证明；M1 仍须完整 mountIR 像素/盒门（盒容差 ≤0.5px、像素四件套）后方可宣称可烘焙。

