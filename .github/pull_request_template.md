<!--
填写说明（提交 PR 前逐项替换，删除本段占位后保留结构）：
- 本模板所有「必填」项不得留空；CI 的 scope-guard 任务会读取下方「## Scope」段与 PR diff 文件清单比对，超出声明 scope 直接失败。
- 定向测试必须写真实执行命令与真实退出码：重定向日志后查退出码，禁止用管道 tail 等覆盖退出码，禁止写「应该能过」。
- 每条关键论断必须带证据分层标签：【代码实证】【估算/推断】【未证实待验】之一。
-->

## Mission

- Mission 编号（必填）：M___（例：M188）
- 任务标题：

## 基线

- 基线 commit（必填）：`________`（短 SHA 或完整 SHA，写明对应分支/基线名，如 `tower-base-20261224` 或内层仓 `main`）

## Scope

<!-- 在下方逐行声明本 PR 允许改动的文件/目录（仓库根相对路径，支持 ** 通配）。超出声明范围的 diff 将被 scope-guard 拦截。
内层仓 Fzcpp/audit 根相对写法：src/**、tools/pr-gate/**、test/pr-gate/**
外层 tower 仓 audit/ 前缀写法（audit/src/**）等价，scope-check 会归一化两种写法。 -->

- `路径/到/**`

## 变更说明

-

## 定向测试（必填）

- 执行命令：
- 真实退出码：
- 通过/失败数（如 `pass=__ fail=__ skipped=__`，原样抄测试输出）：

验证口径：只跑本模块定向测试时写明 glob 与 `--test-concurrency=1`，并说明日志重定向文件；未跑的门写「未跑，原因：__」，禁止冒充已跑。

## 硬门声明（必填，逐项勾选确认）

- [ ] 本 PR 未修改任何硬门阈值（容差、预算、退出码门、windowValid 协议等）。
- [ ] 本 PR 未手改任何已落盘报告 JSON，未手工修正像素/数字。
- [ ] 本 PR 未伪造 `windowValid`、像素通过或计时窗结论；无效窗数字已明确标注其口径。
- [ ] 本 PR 改动文件全部落在上方 Scope 声明内，且未混入 `out/`、`verify-output/`、`.cache/`、`target/`、`node_modules/`、`.tower/`、`*.log` 等污染类文件。

## 证据分层（必填）

逐条列出关键论断并标注层级，示例格式：

- 【代码实证】<论断>（依据：`path:行号` 或命令输出）
- 【估算/推断】<推算类论断，写明假设>
- 【未证实待验】<尚未在真实 PR/浏览器/真机验证的事项，写明待哪个验证环节关闭>

## 评审与合并队列

- 本 PR 对应 Tower 状态（`coding` / `review-needed` / `changes-requested` / `ready-to-merge` / `ci-failing` / `blocked`）：
- 合并准入自检：scope-guard 通过 □　directed-tests 真实退出码 0 □　基线 commit 已注明 □　无未关闭 blocked 项 □
