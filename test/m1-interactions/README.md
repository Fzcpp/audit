# M1 公开交互用例套件（纯 Node）

对应 `docs/06` §2.1「M1 靶子组件公开交互用例通过率 100%」与 §8 M1 行。旧口径只有 DOM 桥 P0 replay（134/146），没有 mountIR 交互套件；本目录补齐独立纯 Node 套件，不依赖浏览器、不占锁槽。

## 运行

```bash
cd audit
node --test test/m1-interactions/*.test.mjs --test-concurrency=1
node test/m1-interactions/run-suite.mjs            # 逐例清单 + 通过率
node test/m1-interactions/run-suite.mjs --json out/m1-interactions.json
```

退出码非 0 即失败。`--json` 拒绝写 `reports/`。

## 证据分层【代码实证】

- 槽位/样式/状态/几何：真实 `prototypes/mountir/draw-plan.mjs` 的 `MountDrawPlan` + `src/runtime` 槽位（`updateSlot` 四类：text/progress/visibility/state）。
- 滚动：真实 `src/scroll-controller` 的 `ScrollCoordinator`。协调器把 G0 origin 偏移写到挂载句柄，harness 再经公开 `translateComponent` 重投影到 draw plan（与 `mountir.mjs` 滚动场景同路径）；可观察量是 `getLogicalBoxes` 的逻辑盒。
- 指针：真实 `src/event-geometry/pointer-routing.mjs` 的 `createPointerRouter`，hitTest 取自 draw plan 当前逻辑盒（滚动后命中随之变化）。
- 焦点/键盘：mountIR 本体无焦点模型（已核 `mountir.mjs`/`draw-plan.mjs` 无 focus 状态），故为宿主侧显式控制器（`harness.mjs:createFocusController`），作用于同一批 shell；不冒充 mountIR 内核能力。

## 用例（28 例，六类）

| 类别 | 用例 |
|---|---|
| scroll | `scroll-programmatic`、`scroll-clamp-bounds`、`scroll-coalesce-writes`、`scroll-visibility-window`、`scroll-hit-routing`、`scroll-round-trip` |
| slot-click | `slot-click-selects-card`、`slot-click-blank-miss`、`slot-click-hand-card`、`slot-click-progress-patch`、`slot-text-update` |
| toggle-visibility | `toggle-visibility-on`、`toggle-visibility-off`、`toggle-visibility-idempotent`、`toggle-visibility-invalid` |
| style-state-patch | `style-state-patch`、`style-state-idempotent`、`style-state-invalid`、`style-progress-fill`、`style-text-patch` |
| focus-keyboard | `focus-tab-order`、`focus-wrap-around`、`focus-keyboard-activate`、`focus-unfocusable-refused` |
| pointer-routing | `pointer-topmost-hit`、`pointer-down-move-up`、`pointer-inert-blocked`、`pointer-disabled-blocked` |

每例断言可观察状态（逻辑盒坐标、槽值、上传字节范围、命中 target、焦点 id、click 目标），并返回负控（扰动期望必须被拒/阻断路径不得派发）。注册表见 `cases.mjs`，挂载目标见 `fixtures.mjs`，`runAllCases()` 输出 `passRate`（须恰好 1）与逐例 `negative.ok`（须全 true）。

## 边界

- 这是纯 Node 组件级公开交互门，不等于浏览器正式窗、不放宽任何硬门阈值（盒 ≤0.5px、inkMass ≤0.15、冷挂载 ≤20ms 等原样保留在正式窗协议内）。
- 不写 `reports/`，不改 `package.json`（`node --test` 自动发现本目录测试）。
