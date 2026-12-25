import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BridgeError,
  buildCommentBody,
  buildDryRunPlan,
  buildPushArgs,
  checkAuth,
  commentMarker,
  computeDesiredLabels,
  planLabelSync,
  pushBranch,
  redactSecrets,
  resolveConfig,
  runBridge,
} from '../../tools/pr-gate/pr-bridge.mjs';

const FAKE_TOKEN = 'fake-token-for-tests-0123456789-not-real';
const auditRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const bridgeScript = join(auditRoot, 'tools', 'pr-gate', 'pr-bridge.mjs');

const baseConfig = (overrides = {}) => ({
  apply: true,
  owner: 'Fzcpp',
  repo: 'audit',
  base: 'main',
  head: 'feat/m198-bridge',
  title: 'feat(pr-gate): tower github pr bridge',
  body: 'bridge body',
  state: 'review-needed',
  review: 'none',
  comment: null,
  mission: 'M198',
  draft: false,
  push: false,
  apiUrl: 'https://api.github.com',
  ...overrides,
});

const jsonRes = (status, data) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: '',
  json: async () => data,
  text: async () => JSON.stringify(data),
});

// 有状态 mock GitHub API：记录全部调用，并让 PR/评论/标签状态随写入推进，
// 以便验证「重复调用幂等」而非只看单次调用形态。【代码实证】本文件全程无真实网络。
const makeStatefulFetch = (initial = {}) => {
  const calls = [];
  const state = {
    prs: initial.prs ?? [],
    labels: initial.labels ?? [],
    comments: (initial.comments ?? []).map((body) => ({ body })),
    nextNumber: initial.nextNumber ?? 42,
    createStatus: initial.createStatus ?? 201,
    createError: initial.createError ?? null,
    failFirstCreateWithExisting: initial.failFirstCreateWithExisting ?? null,
    user: initial.user ?? { login: 'octo' },
  };
  let failConsumed = false;
  const fetchImpl = async (urlStr, opts = {}) => {
    const url = new URL(urlStr);
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, url: urlStr, path: url.pathname, searchParams: url.searchParams, headers: opts.headers || {}, body });
    const p = url.pathname;
    if (method === 'GET' && /\/pulls$/.test(p)) return jsonRes(200, state.prs);
    if (method === 'POST' && /\/pulls$/.test(p)) {
      if (state.failFirstCreateWithExisting && !failConsumed) {
        failConsumed = true;
        state.prs = [{ number: state.failFirstCreateWithExisting }];
        return jsonRes(422, { message: 'Validation Failed: A pull request already exists' });
      }
      if (state.createStatus !== 201) return jsonRes(state.createStatus, state.createError || { message: 'Validation Failed' });
      state.prs = [{ number: state.nextNumber }];
      return jsonRes(201, { number: state.nextNumber });
    }
    if (method === 'PATCH' && /\/pulls\/\d+$/.test(p)) return jsonRes(200, { number: state.prs[0]?.number });
    if (method === 'GET' && /\/comments$/.test(p)) return jsonRes(200, state.comments);
    if (method === 'POST' && /\/comments$/.test(p)) { state.comments.push({ body: body.body }); return jsonRes(201, { id: 1 }); }
    if (method === 'GET' && /\/labels$/.test(p)) return jsonRes(200, state.labels.map((name) => ({ name })));
    if (method === 'POST' && /\/labels$/.test(p)) {
      state.labels = [...new Set([...state.labels, ...body.labels])];
      return jsonRes(200, state.labels.map((name) => ({ name })));
    }
    if (method === 'DELETE' && /\/labels\//.test(p)) {
      const name = decodeURIComponent(p.split('/labels/')[1]);
      state.labels = state.labels.filter((x) => x !== name);
      return jsonRes(200, state.labels.map((n) => ({ name: n })));
    }
    if (p.endsWith('/user')) return jsonRes(200, state.user);
    return jsonRes(404, { message: `Not Found ${p}` });
  };
  return { fetchImpl, calls, state };
};

const writeCalls = (calls) => calls.filter((c) => c.method !== 'GET');

// ---- 配置解析（resolveConfig / parseBridgeArgs 层） ----

test('resolveConfig：默认 dry-run（不加 --apply 不真实调用），base 默认 main（GitLab Flow 唯一长期主干，M208），owner/repo 默认 Fzcpp/audit', () => {
  const config = resolveConfig(['--head', 'feat/x'], {});
  assert.equal(config.apply, false);
  assert.equal(config.base, 'main');
  assert.equal(config.owner, 'Fzcpp');
  assert.equal(config.repo, 'audit');
  assert.equal(config.state, 'coding');
  assert.equal(config.review, 'none');
  assert.equal(config.apiUrl, 'https://api.github.com');
});

test('resolveConfig：--apply 与 --flag=value 形式均可解析', () => {
  const config = resolveConfig(['--apply', '--head=feat/y', '--state=blocked'], {});
  assert.equal(config.apply, true);
  assert.equal(config.head, 'feat/y');
  assert.equal(config.state, 'blocked');
});

// M208 回归：GitLab Flow 已删 dev、main 为唯一长期主干。显式 --base release/vX.Y（backport 发布分支）
// 与 --base dev（普通分支名）都须原样透传，不得再对 dev 做默认/特殊处理；该用例在默认仍为 dev 时必红。
test('resolveConfig：显式 --base release/vX.Y 仍可用，--base dev 不特殊处理（M208）', async () => {
  // 缺省 base 必须落在 main（修复前为 dev，此断言使先红成立）
  assert.equal(resolveConfig(['--head', 'feat/x'], {}).base, 'main');
  // 显式 release 分支：两种 flag 写法与环境变量回退层均原样生效
  assert.equal(resolveConfig(['--head', 'feat/x', '--base', 'release/v1.2'], {}).base, 'release/v1.2');
  assert.equal(resolveConfig(['--head', 'feat/x', '--base=release/v1.2'], {}).base, 'release/v1.2');
  assert.equal(
    resolveConfig(['--head', 'feat/x'], { PR_BRIDGE_BASE: 'release/v1.2' }).base,
    'release/v1.2',
  );
  // --base dev：只当普通显式目标分支透传——既不被改写成 main，也不触发任何默认分支特殊逻辑
  assert.equal(resolveConfig(['--head', 'feat/x', '--base', 'dev'], {}).base, 'dev');
  assert.equal(resolveConfig(['--head', 'feat/x'], { PR_BRIDGE_BASE: 'dev' }).base, 'dev');
  assert.equal(resolveConfig(['--head', 'feat/x', '--base', 'dev'], { PR_BRIDGE_BASE: 'release/v1.2' }).base, 'dev');
  // dry-run 计划同样只透传显式 base，不做 dev→main 改写
  const plan = buildDryRunPlan(baseConfig({ apply: false, base: 'dev' }));
  assert.equal(plan.find((s) => s.action === 'create-or-update-pr').body.base, 'dev');
  assert.equal(new URLSearchParams(plan.find((s) => s.action === 'lookup-pr').path.split('?')[1]).get('base'), 'dev');
  // 显式 --base release/vX.Y 同样原样进计划（不被强制回落到默认 main）
  const releasePlan = buildDryRunPlan(baseConfig({ apply: false, base: 'release/v1.2' }));
  assert.equal(releasePlan.find((s) => s.action === 'create-or-update-pr').body.base, 'release/v1.2');
  // apply 路径（全程 mock fetch，无真实网络）：创建请求体与 lookup 查询的 base 均原样透传 dev
  const { fetchImpl, calls } = makeStatefulFetch({ labels: [] });
  const result = await runBridge(baseConfig({ base: 'dev' }), { token: FAKE_TOKEN, fetchImpl });
  assert.equal(result.created, true);
  const createCall = calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls'));
  assert.equal(createCall.body.base, 'dev');
  const lookupCall = calls.find((c) => c.method === 'GET' && c.path.endsWith('/pulls'));
  assert.equal(lookupCall.searchParams.get('base'), 'dev');
});

// M274 回归：默认 base 必须落在 main（GitLab Flow 已删 dev；M208 已定锚，本条防回潮），
// 且显式 --base dev 仍只按普通目标分支透传、不回落 main。
test('resolveConfig：默认 base=main 钉住（M274），显式 --base dev 仍可覆盖', async () => {
  assert.equal(resolveConfig(['--head', 'feat/x'], {}).base, 'main');
  assert.equal(resolveConfig(['--head', 'feat/x', '--base', 'dev'], {}).base, 'dev');
  assert.equal(resolveConfig(['--head', 'feat/x'], { PR_BRIDGE_BASE: 'dev' }).base, 'dev');
  // 不带 --base 的 dry-run 计划同样面向 main；显式 dev 计划原样透传
  const defaultPlan = buildDryRunPlan(resolveConfig(['--head', 'feat/x'], {}));
  assert.equal(defaultPlan.find((s) => s.action === 'create-or-update-pr').body.base, 'main');
  const devPlan = buildDryRunPlan(baseConfig({ apply: false, base: 'dev' }));
  assert.equal(devPlan.find((s) => s.action === 'create-or-update-pr').body.base, 'dev');
});

test('resolveConfig：环境变量回退与优先级 flag > PR_BRIDGE_* > GITHUB_REPOSITORY > 默认值', () => {
  const fromRepoEnv = resolveConfig(['--head', 'feat/x'], { GITHUB_REPOSITORY: 'SomeOwner/some-repo' });
  assert.equal(fromRepoEnv.owner, 'SomeOwner');
  assert.equal(fromRepoEnv.repo, 'some-repo');
  const fromBridgeEnv = resolveConfig(['--head', 'feat/x'], { PR_BRIDGE_OWNER: 'EnvOwner', PR_BRIDGE_BASE: 'release/v1.0' });
  assert.equal(fromBridgeEnv.owner, 'EnvOwner');
  assert.equal(fromBridgeEnv.base, 'release/v1.0');
  const flagWins = resolveConfig(['--head', 'feat/x', '--owner', 'FlagOwner'], { PR_BRIDGE_OWNER: 'EnvOwner', GITHUB_REPOSITORY: 'A/b' });
  assert.equal(flagWins.owner, 'FlagOwner');
  const malformedRepoEnv = resolveConfig(['--head', 'feat/x'], { GITHUB_REPOSITORY: 'noslash' });
  assert.equal(malformedRepoEnv.owner, 'Fzcpp');
  assert.equal(malformedRepoEnv.repo, 'audit');
});

test('resolveConfig：config 对象绝不携带 token（环境变量里的 token 不进入配置/计划/日志对象）', () => {
  const config = resolveConfig(['--head', 'feat/x'], { GITHUB_TOKEN: FAKE_TOKEN, GH_TOKEN: FAKE_TOKEN });
  assert.equal('token' in config, false);
  assert.equal(JSON.stringify(config).includes(FAKE_TOKEN), false);
});

test('resolveConfig：未知 flag、位置参数、缺值 flag 均诚实拒绝（fail-closed，不猜）', () => {
  assert.throws(() => resolveConfig(['--head', 'feat/x', '--bogus', 'v'], {}), (e) => e instanceof BridgeError && e.code === 'unknown-flag');
  assert.throws(() => resolveConfig(['--head', 'feat/x', 'positional'], {}), (e) => e instanceof BridgeError && e.code === 'unexpected-positional');
  assert.throws(() => resolveConfig(['--head'], {}), (e) => e instanceof BridgeError && e.code === 'missing-flag-value');
  assert.throws(() => resolveConfig(['--head', '--apply'], {}), (e) => e instanceof BridgeError && e.code === 'missing-flag-value');
});

test('resolveConfig：--help 短路返回 help，不因缺 head 报错', () => {
  assert.equal(resolveConfig(['--help'], {}).help, true);
  assert.equal(resolveConfig(['-h'], {}).help, true);
});

test('resolveConfig：--check-auth 单独使用不要求 head（只验登录名）；非法 head 仍拒绝', () => {
  const config = resolveConfig(['--check-auth'], {});
  assert.equal(config.checkAuth, true);
  assert.equal(config.head, null);
  assert.throws(
    () => resolveConfig(['--check-auth', '--head', '-bad'], {}),
    (e) => e.code === 'invalid-head',
  );
});

test('resolveConfig：--apply 与 --check-auth 冲突拒绝', () => {
  assert.throws(
    () => resolveConfig(['--apply', '--check-auth', '--head', 'feat/x'], {}),
    (e) => e instanceof BridgeError && e.code === 'conflicting-mode',
  );
});

// M198 r1 P2-1 回归：真实调用只认命令行 --apply，PR_BRIDGE_APPLY 环境变量不得绕过显式 flag（fail-closed 到 dry-run）。
test('resolveConfig：PR_BRIDGE_APPLY 环境变量不能绕过 --apply（只认命令行 flag）', async () => {
  for (const value of ['1', 'true', 'yes', 'TRUE']) {
    assert.equal(
      resolveConfig(['--head', 'feat/x'], { PR_BRIDGE_APPLY: value }).apply,
      false,
      `PR_BRIDGE_APPLY=${value} 不应启用 apply`,
    );
  }
  // flag 本身仍是唯一开关：显式 --apply 仍生效，环境变量置 0 不干扰
  assert.equal(resolveConfig(['--apply', '--head', 'feat/x'], { PR_BRIDGE_APPLY: '0' }).apply, true);
  // 经 resolveConfig 的配置进 runBridge 时仍为 dry-run：零 mock fetch（无真实网络）
  const config = resolveConfig(['--head', 'feat/x'], { PR_BRIDGE_APPLY: '1' });
  let fetchCalls = 0;
  const result = await runBridge(config, {
    token: FAKE_TOKEN,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('dry-run must not fetch'); },
  });
  assert.equal(result.dryRun, true);
  assert.equal(fetchCalls, 0);
});

// M198 r1 P2-2 回归：--check-auth 与 --dry-run 同传必须诚实拒绝，不能带着 dry-run 发真实 GET /user。
test('resolveConfig：--check-auth 与 --dry-run 同传拒绝（conflicting-mode），--dry-run=false 不算冲突', () => {
  assert.throws(
    () => resolveConfig(['--check-auth', '--dry-run', '--head', 'feat/x'], {}),
    (e) => e instanceof BridgeError && e.code === 'conflicting-mode',
  );
  assert.throws(
    () => resolveConfig(['--dry-run', '--check-auth'], {}),
    (e) => e instanceof BridgeError && e.code === 'conflicting-mode',
  );
  const onlyCheckAuth = resolveConfig(['--check-auth', '--dry-run=false'], {});
  assert.equal(onlyCheckAuth.checkAuth, true);
  assert.equal(onlyCheckAuth.dryRun, false);
  const onlyDryRun = resolveConfig(['--dry-run', '--head', 'feat/x'], {});
  assert.equal(onlyDryRun.dryRun, true);
  assert.equal(onlyDryRun.apply, false);
});

test('模式矛盾（apply+dryRun / apply+checkAuth / checkAuth+dryRun）在 validate/runBridge 层任何 fetch 前拒绝', () => {
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls += 1; throw new Error('conflicting modes must not fetch'); };
  // 校验同步抛错（runBridge 先同步校验再进异步）；吞掉修复前可能返回的浮动 promise 避免未处理拒绝污染红跑输出
  const expectConflict = (cfg) => assert.throws(
    () => {
      const p = runBridge(cfg, { token: FAKE_TOKEN, fetchImpl });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    },
    (e) => e instanceof BridgeError && e.code === 'conflicting-mode',
  );
  expectConflict(baseConfig({ apply: true, dryRun: true }));
  expectConflict(baseConfig({ apply: true, checkAuth: true }));
  expectConflict(baseConfig({ apply: false, checkAuth: true, dryRun: true }));
  assert.equal(fetchCalls, 0);
});

// ---- 配置校验（validateBridgeConfig 层，经 resolveConfig 与 runBridge 双路） ----

test('校验：非法 state / review 与 ready-to-merge 缺 review-clean 均拒绝（不放宽合并准入）', () => {
  assert.throws(() => resolveConfig(['--head', 'feat/x', '--state', 'bogus'], {}), (e) => e.code === 'invalid-state');
  assert.throws(() => resolveConfig(['--head', 'feat/x', '--review', 'maybe'], {}), (e) => e.code === 'invalid-review');
  assert.throws(
    () => resolveConfig(['--head', 'feat/x', '--state', 'ready-to-merge'], {}),
    (e) => e.code === 'review-required-for-ready',
  );
  assert.throws(
    () => runBridge(baseConfig({ state: 'ready-to-merge', review: 'none' }), { token: FAKE_TOKEN, fetchImpl: async () => { throw new Error('must not fetch'); } }),
    (e) => e.code === 'review-required-for-ready',
  );
});

test('校验：head 缺失 / 与 base 相同 / 含非法字符均拒绝', () => {
  assert.throws(() => resolveConfig([], {}), (e) => e.code === 'missing-head');
  assert.throws(() => resolveConfig(['--head', 'main'], {}), (e) => e.code === 'invalid-head'); // head === 默认 base main
  assert.equal(resolveConfig(['--head', 'dev'], {}).head, 'dev'); // dev 已非默认 base，作普通 head 合法（见 M208 回归）
  assert.throws(() => resolveConfig(['--head', 'feat/../escape'], {}), (e) => e.code === 'invalid-head');
  assert.throws(() => resolveConfig(['--head', '-dash-start'], {}), (e) => e.code === 'invalid-head');
  assert.throws(() => resolveConfig(['--head', 'feat/with space'], {}), (e) => e.code === 'invalid-head');
  assert.throws(() => resolveConfig(['--head', 'feat:colon'], {}), (e) => e.code === 'invalid-head');
  assert.equal(resolveConfig(['--head', 'feat/ok-1.2_x'], {}).head, 'feat/ok-1.2_x');
});

test('校验：owner/repo 非法字符与带凭据的 api-url 均拒绝（token 不进 URL）', () => {
  assert.throws(() => resolveConfig(['--head', 'feat/x', '--owner', 'bad owner'], {}), (e) => e.code === 'invalid-owner');
  assert.throws(() => resolveConfig(['--head', 'feat/x', '--repo', 'bad/repo'], {}), (e) => e.code === 'invalid-repo');
  assert.throws(
    () => resolveConfig(['--head', 'feat/x', '--api-url', 'https://user:pass@api.github.com'], {}),
    (e) => e.code === 'invalid-api-url',
  );
});

// ---- 纯函数：标签映射 / 差集同步 / 评论 marker / 脱敏 ----

test('computeDesiredLabels：六种状态映射与 review 叠加（clean 加 review-clean，changes-requested 替换）', () => {
  assert.deepEqual(computeDesiredLabels('coding', 'none'), ['coding']);
  assert.deepEqual(computeDesiredLabels('review-needed', 'none'), ['review-needed']);
  assert.deepEqual(computeDesiredLabels('changes-requested', 'none'), ['changes-requested']);
  assert.deepEqual(computeDesiredLabels('ready-to-merge', 'clean'), ['ready-to-merge', 'review-clean']);
  assert.deepEqual(computeDesiredLabels('ci-failing', 'none'), ['ci-failing']);
  assert.deepEqual(computeDesiredLabels('blocked', 'none'), ['blocked']);
  assert.deepEqual(computeDesiredLabels('review-needed', 'clean'), ['review-clean', 'review-needed']);
  assert.deepEqual(computeDesiredLabels('coding', 'changes-requested'), ['changes-requested', 'coding']);
  assert.throws(() => computeDesiredLabels('nope', 'none'), (e) => e.code === 'invalid-state');
});

test('planLabelSync：只增删管理标签集，非管理标签（如 enhancement）永不删除；已一致时为空（幂等）', () => {
  const plan = planLabelSync(['coding', 'enhancement', 'review-clean'], ['changes-requested']);
  assert.deepEqual(plan.add, ['changes-requested']);
  assert.deepEqual(plan.remove, ['coding', 'review-clean']);
  const synced = planLabelSync(['changes-requested', 'enhancement'], ['changes-requested']);
  assert.deepEqual(synced, { add: [], remove: [] });
  // 幂等性：把 remove 从当前集合删掉、add 加进去后再算一次必为全空
  const after = ['coding', 'enhancement', 'review-clean'].filter((x) => !plan.remove.includes(x)).concat(plan.add);
  assert.deepEqual(planLabelSync(after, ['changes-requested']), { add: [], remove: [] });
});

test('commentMarker 与 buildCommentBody：marker 锁定格式，显式评论只追加一次，review 自动生成，none 且无评论为 null', () => {
  assert.equal(
    commentMarker(baseConfig({ review: 'clean' })),
    '<!-- tower-pr-bridge mission=M198 head=feat/m198-bridge review=clean -->',
  );
  const explicit = buildCommentBody(baseConfig({ comment: '评审记录见 Tower', review: 'clean' }));
  assert.ok(explicit.startsWith('评审记录见 Tower'));
  assert.ok(explicit.includes(commentMarker(baseConfig({ review: 'clean' }))));
  const again = buildCommentBody(baseConfig({ comment: explicit, review: 'clean' }));
  assert.equal(again, explicit); // 已含 marker 不重复追加
  const autoClean = buildCommentBody(baseConfig({ review: 'clean' }));
  assert.ok(autoClean.includes('review-clean'));
  const autoChanges = buildCommentBody(baseConfig({ review: 'changes-requested' }));
  assert.ok(autoChanges.includes('changes-requested'));
  assert.equal(buildCommentBody(baseConfig({ review: 'none', comment: null })), null);
});

test('redactSecrets：多 secret 字面替换（不按正则解释），空 secret 不误伤', () => {
  assert.equal(redactSecrets('a TOK1 b TOK2', ['TOK1', 'TOK2']), 'a *** b ***');
  assert.equal(redactSecrets('a+b.c and a+b.c', ['a+b.c']), '*** and ***');
  assert.equal(redactSecrets('hello', ['']), 'hello');
  assert.equal(redactSecrets('hello', []), 'hello');
});

// ---- dry-run ----

test('dry-run：零 fetch 调用，只返回将执行的 API 调用计划（lookup→create/comment→labels），且计划不含 token', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls += 1; throw new Error('dry-run must not fetch'); };
  const result = await runBridge(
    baseConfig({ apply: false, review: 'clean', state: 'ready-to-merge' }),
    { token: FAKE_TOKEN, fetchImpl },
  );
  assert.equal(fetchCalls, 0);
  assert.equal(result.dryRun, true);
  const actions = result.plan.map((s) => s.action);
  assert.deepEqual(actions, ['lookup-pr', 'create-or-update-pr', 'list-comments', 'add-comment', 'list-labels', 'sync-labels']);
  const createStep = result.plan.find((s) => s.action === 'create-or-update-pr');
  assert.equal(createStep.body.head, 'feat/m198-bridge');
  assert.equal(createStep.body.base, 'main');
  assert.equal(createStep.body.title, 'feat(pr-gate): tower github pr bridge');
  const lookup = result.plan.find((s) => s.action === 'lookup-pr');
  const lookupParams = new URLSearchParams(lookup.path.split('?')[1]);
  assert.equal(lookupParams.get('base'), 'main');
  assert.equal(lookupParams.get('head'), 'Fzcpp:feat/m198-bridge');
  assert.deepEqual(result.desiredLabels, ['ready-to-merge', 'review-clean']);
  assert.equal(JSON.stringify(result.plan).includes(FAKE_TOKEN), false);
  assert.equal(JSON.stringify(result).includes(FAKE_TOKEN), false);
});

test('dry-run：无 token 也可执行（dry-run 不需要凭据），计划为纯数据', async () => {
  const result = await runBridge(baseConfig({ apply: false }), { token: '', fetchImpl: async () => { throw new Error('no fetch'); } });
  assert.equal(result.dryRun, true);
  assert.ok(Array.isArray(result.plan) && result.plan.length >= 3);
});

test('buildDryRunPlan：无 review 无评论时不生成评论步骤；--push 生成 git-push 步骤且不含 token', () => {
  const plain = buildDryRunPlan(baseConfig());
  assert.equal(plain.some((s) => s.action === 'add-comment'), false);
  const withPush = buildDryRunPlan(baseConfig({ push: true, review: 'clean' }));
  assert.equal(withPush[0].action, 'git-push');
  assert.equal(withPush[0].path, 'git push origin HEAD:refs/heads/feat/m198-bridge');
  assert.equal(JSON.stringify(withPush).includes('Authorization'), false);
});

// ---- apply：token 门 ----

test('apply：token 缺失在任何 fetch 前拒绝（token-missing），错误只提环境变量名不回显值', async () => {
  let fetchCalls = 0;
  await assert.rejects(
    runBridge(baseConfig(), { token: '', fetchImpl: async () => { fetchCalls += 1; } }),
    (e) => e instanceof BridgeError && e.code === 'token-missing' && e.nextStep.includes('GITHUB_TOKEN'),
  );
  assert.equal(fetchCalls, 0);
});

// ---- apply：创建 PR + 评论镜像 + 标签切换 ----

test('apply 创建 PR：lookup 为空时 POST 创建，随后评论镜像与标签差集同步，Authorization 头正确且结果不含 token', async () => {
  const { fetchImpl, calls, state } = makeStatefulFetch({ labels: ['coding'] });
  const result = await runBridge(
    baseConfig({ comment: 'Tower 评审通过，记录见 mission M198' }),
    { token: FAKE_TOKEN, fetchImpl },
  );
  assert.equal(result.dryRun, false);
  assert.equal(result.created, true);
  assert.equal(result.prNumber, 42);
  assert.equal(result.commentPosted, true);
  assert.deepEqual(result.labels.added, ['review-needed']);
  assert.deepEqual(result.labels.removed, ['coding']);
  assert.deepEqual(state.labels, ['review-needed']);
  const writes = writeCalls(calls);
  assert.deepEqual(
    writes.map((c) => `${c.method} ${c.path}`),
    [
      'POST /repos/Fzcpp/audit/pulls',
      'POST /repos/Fzcpp/audit/issues/42/comments',
      'POST /repos/Fzcpp/audit/issues/42/labels',
      'DELETE /repos/Fzcpp/audit/issues/42/labels/coding',
    ],
  );
  const createCall = calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls'));
  assert.deepEqual(
    { title: createCall.body.title, head: createCall.body.head, base: createCall.body.base },
    { title: 'feat(pr-gate): tower github pr bridge', head: 'feat/m198-bridge', base: 'main' },
  );
  assert.ok(calls.every((c) => c.headers.Authorization === `Bearer ${FAKE_TOKEN}`));
  assert.ok(calls.every((c) => c.headers.Accept === 'application/vnd.github+json'));
  assert.equal(JSON.stringify(result).includes(FAKE_TOKEN), false);
});

// ---- apply：更新已有 PR ----

test('apply 更新已有 PR：lookup 命中时 PATCH 更新（不重复 POST 创建），标签已一致时零标签写', async () => {
  const { fetchImpl, calls } = makeStatefulFetch({ prs: [{ number: 7 }], labels: ['coding'] });
  const result = await runBridge(
    baseConfig({ state: 'coding', title: 'new title', body: null }),
    { token: FAKE_TOKEN, fetchImpl },
  );
  assert.equal(result.prNumber, 7);
  assert.equal(result.created, false);
  assert.equal(calls.some((c) => c.method === 'POST' && c.path.endsWith('/pulls')), false);
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.ok(patch);
  assert.deepEqual(patch.body, { title: 'new title' });
  assert.equal(calls.some((c) => c.path.includes('/labels') && c.method !== 'GET'), false);
  assert.deepEqual(result.labels.added, []);
  assert.deepEqual(result.labels.removed, []);
});

// ---- apply：标签切换（管理集外标签保留） ----

test('apply 标签切换：changes-requested 结论只替换管理标签，enhancement 等外部标签保留不删', async () => {
  const { fetchImpl, calls, state } = makeStatefulFetch({
    prs: [{ number: 5 }],
    labels: ['coding', 'enhancement', 'review-clean'],
  });
  const result = await runBridge(
    baseConfig({ title: null, body: null, state: 'changes-requested', review: 'changes-requested' }),
    { token: FAKE_TOKEN, fetchImpl },
  );
  assert.deepEqual(result.labels.desired, ['changes-requested']);
  assert.deepEqual(result.labels.added, ['changes-requested']);
  assert.deepEqual([...result.labels.removed].sort(), ['coding', 'review-clean']);
  assert.ok(state.labels.includes('enhancement'));
  assert.equal(state.labels.includes('review-clean'), false);
  assert.equal(result.commentPosted, true); // review 结论自动生成评论
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/labels/review-clean')));
  assert.equal(calls.some((c) => c.method === 'DELETE' && c.path.includes('enhancement')), false);
});

// ---- apply：幂等重试（create 422 已存在回查收敛） ----

test('apply 幂等重试：create 返回 422（PR 已存在）时回查命中已有 PR 并收敛更新，不报错不重复创建', async () => {
  const { fetchImpl, calls } = makeStatefulFetch({ failFirstCreateWithExisting: 9, labels: [] });
  const result = await runBridge(baseConfig({ state: 'coding', review: 'none' }), { token: FAKE_TOKEN, fetchImpl });
  assert.equal(result.prNumber, 9);
  assert.equal(result.created, false);
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path.endsWith('/pulls')).length, 1);
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path.endsWith('/pulls/9')));
});

// ---- apply：重复调用幂等（第二遍零写） ----

test('apply 重复调用幂等：同一状态再跑一遍时零写调用（已存在 PR 不重建、已发评论不重发、标签已一致）', async () => {
  const { fetchImpl, calls } = makeStatefulFetch({ labels: ['coding'] });
  const config = baseConfig({ comment: '评审结论：通过（见 Tower mission M198）' });
  const first = await runBridge(config, { token: FAKE_TOKEN, fetchImpl });
  assert.equal(first.created, true);
  assert.equal(first.commentPosted, true);
  const mark = calls.length;
  const second = await runBridge({ ...config, title: null, body: null }, { token: FAKE_TOKEN, fetchImpl });
  const secondWrites = writeCalls(calls.slice(mark));
  assert.deepEqual(secondWrites.map((c) => `${c.method} ${c.path}`), []);
  assert.equal(second.prNumber, first.prNumber);
  assert.equal(second.created, false);
  assert.equal(second.commentPosted, false);
  assert.deepEqual(second.labels.added, []);
  assert.deepEqual(second.labels.removed, []);
});

// ---- apply：评论去重 ----

test('apply 评论去重：已存在同 marker 评论时跳过 POST 评论', async () => {
  const config = baseConfig({ review: 'clean', state: 'review-needed' });
  const existingBody = buildCommentBody(config);
  const { fetchImpl, calls } = makeStatefulFetch({ prs: [{ number: 3 }], labels: ['review-needed', 'review-clean'], comments: [existingBody] });
  const result = await runBridge({ ...config, title: null, body: null }, { token: FAKE_TOKEN, fetchImpl });
  assert.equal(result.commentPosted, false);
  assert.equal(calls.some((c) => c.method === 'POST' && c.path.endsWith('/comments')), false);
});

// ---- apply：拒绝路径 ----

test('apply：lookup 命中多个 open PR 时拒绝（ambiguous-pr）不擅自选一个', async () => {
  const { fetchImpl } = makeStatefulFetch({ prs: [{ number: 1 }, { number: 2 }] });
  await assert.rejects(
    runBridge(baseConfig(), { token: FAKE_TOKEN, fetchImpl }),
    (e) => e instanceof BridgeError && e.code === 'ambiguous-pr',
  );
});

test('apply：需要创建但未提供 title 时拒绝（title-required），且不发出 create 请求', async () => {
  const { fetchImpl, calls } = makeStatefulFetch({ prs: [] });
  await assert.rejects(
    runBridge(baseConfig({ title: null }), { token: FAKE_TOKEN, fetchImpl }),
    (e) => e instanceof BridgeError && e.code === 'title-required',
  );
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('apply：HTTP 错误诚实报错（http-error 带状态码），错误信息脱敏且不继续后续步骤', async () => {
  const { fetchImpl, calls } = makeStatefulFetch({
    prs: [],
    createStatus: 403,
    createError: { message: `Forbidden: bad credentials ${FAKE_TOKEN}` },
  });
  await assert.rejects(
    runBridge(baseConfig(), { token: FAKE_TOKEN, fetchImpl }),
    (e) => e instanceof BridgeError
      && e.code === 'http-error'
      && e.status === 403
      && !e.message.includes(FAKE_TOKEN)
      && typeof e.nextStep === 'string' && e.nextStep.length > 0,
  );
  assert.equal(calls.some((c) => c.path.includes('/labels')), false);
});

test('apply：网络层错误包装为 network-error 且脱敏（fetch 抛错信息里的 token 不外泄）', async () => {
  const fetchImpl = async () => { throw new Error(`socket hang up (token=${FAKE_TOKEN})`); };
  await assert.rejects(
    runBridge(baseConfig(), { token: FAKE_TOKEN, fetchImpl }),
    (e) => e instanceof BridgeError && e.code === 'network-error' && !e.message.includes(FAKE_TOKEN),
  );
});

// ---- checkAuth ----

test('checkAuth：只返回 login（响应里的其他字段与 token 不外泄），缺 token 时零调用拒绝', async () => {
  const { fetchImpl, calls } = makeStatefulFetch({ user: { login: 'octo', secret: FAKE_TOKEN } });
  const result = await checkAuth({ token: FAKE_TOKEN, apiUrl: 'https://api.github.com', fetchImpl });
  assert.deepEqual(result, { login: 'octo' });
  assert.equal(JSON.stringify(result).includes(FAKE_TOKEN), false);
  assert.equal(calls[0].headers.Authorization, `Bearer ${FAKE_TOKEN}`);
  let called = 0;
  await assert.rejects(
    checkAuth({ token: '', apiUrl: 'https://api.github.com', fetchImpl: async () => { called += 1; } }),
    (e) => e.code === 'token-missing',
  );
  assert.equal(called, 0);
});

// ---- pushBranch（短命分支推送，token 只走临时环境变量） ----

test('pushBranch：argv 只含 refspec 不含 token，凭据经临时 extraheader 环境变量注入，GIT_TERMINAL_PROMPT=0', async () => {
  const seen = [];
  const execImpl = async (file, args, opts) => { seen.push({ file, args, opts }); return { stdout: '', stderr: '' }; };
  await pushBranch({ head: 'feat/x-1', token: FAKE_TOKEN, execImpl });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].file, 'git');
  assert.deepEqual(seen[0].args, ['push', 'origin', 'HEAD:refs/heads/feat/x-1']);
  assert.equal(seen[0].args.join(' ').includes(FAKE_TOKEN), false);
  assert.equal(seen[0].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(seen[0].opts.env.GCM_INTERACTIVE, 'never');
  assert.ok(String(seen[0].opts.env.GIT_CONFIG_VALUE_0).startsWith('AUTHORIZATION: basic '));
  assert.equal(String(seen[0].opts.env.GIT_CONFIG_VALUE_0).includes(FAKE_TOKEN), false);
});

test('pushBranch：推送失败包装为 push-failed 且脱敏 stderr（明文与 base64 凭据都不外泄）', async () => {
  const basic = Buffer.from(`x-access-token:${FAKE_TOKEN}`, 'utf8').toString('base64');
  const execImpl = async () => {
    const err = new Error('exit 128');
    err.stderr = `fatal: Authentication failed ${FAKE_TOKEN} ${basic}`;
    throw err;
  };
  await assert.rejects(
    pushBranch({ head: 'feat/x-1', token: FAKE_TOKEN, execImpl }),
    (e) => e instanceof BridgeError && e.code === 'push-failed'
      && !e.message.includes(FAKE_TOKEN) && !e.message.includes(basic)
      && e.nextStep.includes('git push'),
  );
});

test('buildPushArgs：refspec 固定为 HEAD:refs/heads/<head>（推当前 HEAD 到短命分支）', () => {
  assert.deepEqual(buildPushArgs('fix/audit-1'), ['push', 'origin', 'HEAD:refs/heads/fix/audit-1']);
});

// ---- CLI 子进程（退出码与脱敏的端到端证据） ----

test('runBridge 不修改调用方配置对象（校验归一化只作用于内部副本，重复调用同一对象安全）', async () => {
  const config = baseConfig({ apiUrl: 'https://api.github.com/' });
  const snapshot = JSON.stringify(config);
  const { fetchImpl } = makeStatefulFetch({ labels: ['coding'] });
  await runBridge(config, { token: FAKE_TOKEN, fetchImpl });
  assert.equal(JSON.stringify(config), snapshot);
});

test('CLI dry-run：默认不加 --apply 时退出码 0、打印计划、环境里的假 token 不出现在 stdout', () => {
  const env = { ...process.env, GITHUB_TOKEN: FAKE_TOKEN, GH_TOKEN: FAKE_TOKEN };
  const res = spawnSync(
    process.execPath,
    [bridgeScript, '--head', 'feat/cli-smoke', '--state', 'review-needed', '--review', 'clean', '--title', 'cli smoke'],
    { env, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('mode=dry-run'));
  assert.ok(res.stdout.includes('/repos/Fzcpp/audit/pulls'));
  assert.equal(res.stdout.includes(FAKE_TOKEN), false);
  assert.equal(res.stderr.includes(FAKE_TOKEN), false);
});

test('CLI apply 无 token：退出码 1 且报 token-missing（不发真实网络请求——拒绝发生在请求前）', () => {
  const env = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  const res = spawnSync(process.execPath, [bridgeScript, '--apply', '--head', 'feat/cli-smoke'], { env, encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.ok(res.stderr.includes('token-missing'));
  assert.ok(res.stderr.includes('GITHUB_TOKEN'));
});
