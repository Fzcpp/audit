// Tower -> GitHub PR 自动化桥（阶段二）：短命分支推送、开/更新到 main 的 PR、
// 评审结论镜像为 PR 评论、状态标签映射。默认 dry-run 只打印将执行的 GitHub API
// 调用计划，显式 --apply 才真实调用；凭据只从环境变量 GITHUB_TOKEN/GH_TOKEN 读取，
// 绝不出现在命令行、计划、日志或结果对象里（错误信息一律经 redactSecrets 脱敏）。
//
// 纯函数（resolveConfig/validateBridgeConfig/computeDesiredLabels/planLabelSync/
// buildCommentBody/buildDryRunPlan/redactSecrets/buildPushArgs）不做任何 I/O 与网络，
// 可被单测直接 import；runBridge/pushBranch/checkAuth 通过注入的 fetchImpl/execImpl
// 执行，单测全程用 mock，严禁真实网络。CLI 入口只负责取数、打印与退出码。
//
// 退出码：0 成功（含 dry-run 计划已生成）；1 诚实拒绝（配置非法、token 缺失、
// HTTP/网络错误、推送失败），stderr 含错误码与下一步人工操作，不假绿。

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const STATES = [
  'coding',
  'review-needed',
  'changes-requested',
  'ready-to-merge',
  'ci-failing',
  'blocked',
];

export const REVIEWS = ['none', 'clean', 'changes-requested'];

// 桥接脚本管理的标签全集（状态标签 + 评审结论标签）；同步时只增删此集合内标签，
// 外部标签（如 enhancement）永不删除。
export const MANAGED_LABELS = [...new Set([...STATES, 'review-clean'])].sort();

const DEFAULT_OWNER = 'Fzcpp';
const DEFAULT_REPO = 'audit';
const DEFAULT_BASE = 'main';
const DEFAULT_API_URL = 'https://api.github.com';
const API_VERSION = '2022-11-28';

export class BridgeError extends Error {
  constructor(code, message, { status, nextStep } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    if (typeof status === 'number') this.status = status;
    this.nextStep = nextStep || '';
  }
}

// 多 secret 字面替换（不按正则解释 secret 内容）；空/非字符串 secret 直接跳过。
export const redactSecrets = (text, secrets = []) => {
  let out = String(text ?? '');
  const list = Array.isArray(secrets) ? secrets : [secrets];
  for (const secret of list) {
    if (typeof secret !== 'string' || !secret) continue;
    out = out.split(secret).join('***');
  }
  return out;
};

// token 只从环境变量读：优先 GITHUB_TOKEN，其次 GH_TOKEN（与根仓约定一致）。
export const resolveToken = (env = process.env) =>
  String(env?.GITHUB_TOKEN || env?.GH_TOKEN || '').trim();

const isValidBranchName = (name) => {
  if (typeof name !== 'string' || !name || name.length > 255) return false;
  if (name === 'HEAD' || name === '@') return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  if (/[\u0000-\u001f\u007f ~^:?*[\\]/.test(name)) return false;
  if (name.endsWith('.lock')) return false;
  return name.split('/').every((seg) => seg && !seg.startsWith('.') && !seg.endsWith('.lock'));
};

const normalizeBranch = (name) => {
  const value = String(name ?? '').trim();
  return value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value;
};

const isValidOwner = (owner) =>
  typeof owner === 'string'
  && owner.length >= 1 && owner.length <= 39
  && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner);

const normalizeRepo = (repo) => {
  const value = String(repo ?? '').trim();
  return value.endsWith('.git') ? value.slice(0, -'.git'.length) : value;
};

const isValidRepo = (repo) =>
  typeof repo === 'string'
  && repo.length >= 1 && repo.length <= 100
  && repo !== '.' && repo !== '..'
  && /^[A-Za-z0-9._-]+$/.test(repo);

const normalizeApiUrl = (raw) => {
  const value = String(raw ?? '').trim().replace(/\/+$/, '');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new BridgeError('invalid-api-url', `api-url 不可解析：${value || '(空)'}`, {
      nextStep: '使用默认 https://api.github.com，或经 --api-url / PR_BRIDGE_API_URL 显式给出企业版 API 根地址（不要在 URL 里拼任何凭据）',
    });
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new BridgeError('invalid-api-url', 'api-url 非法：必须是无凭据、无查询串的 http(s) 地址（token 禁止进入 URL）', {
      nextStep: '去掉 URL 中的凭据后重试；token 只放环境变量 GITHUB_TOKEN/GH_TOKEN',
    });
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
};

// 配置校验（同步抛 BridgeError，供 resolveConfig 与 runBridge 共用）。
// runBridge 先同步校验再进入异步执行：非法配置在任何 fetch 之前拒绝。
export const validateBridgeConfig = (config) => {
  if (!config || typeof config !== 'object') {
    throw new BridgeError('invalid-config', '配置缺失或不是对象', { nextStep: '经 resolveConfig 解析命令行/环境变量后再执行桥接' });
  }
  config.head = config.head == null ? null : normalizeBranch(config.head) || null;
  config.base = config.base == null ? DEFAULT_BASE : normalizeBranch(config.base);
  config.owner = config.owner == null ? DEFAULT_OWNER : config.owner;
  config.repo = config.repo == null ? DEFAULT_REPO : normalizeRepo(config.repo);
  if (!isValidOwner(config.owner)) {
    throw new BridgeError('invalid-owner', `owner 非法：${JSON.stringify(config.owner ?? null)}`, {
      nextStep: '用 --owner 或 PR_BRIDGE_OWNER 给出 GitHub 组织/用户名（字母数字与连字符），不要带空格或斜杠',
    });
  }
  if (!isValidRepo(config.repo)) {
    throw new BridgeError('invalid-repo', `repo 非法：${JSON.stringify(config.repo ?? null)}`, {
      nextStep: '用 --repo 或 PR_BRIDGE_REPO 给出单个仓库名（不要带 owner 前缀斜杠）',
    });
  }
  config.apiUrl = normalizeApiUrl(config.apiUrl ?? DEFAULT_API_URL);
  if (!config.state) config.state = 'coding';
  if (!config.review) config.review = 'none';
  if (!STATES.includes(config.state)) {
    throw new BridgeError('invalid-state', `state 非法：${JSON.stringify(config.state)}（允许：${STATES.join('/')}）`, {
      nextStep: '用 --state 给出六种状态标签之一，映射见 README「Tower 状态到 PR 标签」表',
    });
  }
  if (!REVIEWS.includes(config.review)) {
    throw new BridgeError('invalid-review', `review 非法：${JSON.stringify(config.review)}（允许：${REVIEWS.join('/')}）`, {
      nextStep: '用 --review clean|changes-requested|none 显式给出评审结论，不要用自由文本冒充结论',
    });
  }
  // --check-auth 只验证登录名，不开 PR/不打标签：不要求 head（但给了就仍须合法）。
  if (config.checkAuth !== true && !config.head) {
    throw new BridgeError('missing-head', '缺少 head（短命分支名）', {
      nextStep: '用 --head feat/<短命分支> 显式给出，或设置 PR_BRIDGE_HEAD；桥接脚本不会猜测当前分支',
    });
  }
  if (config.head && (!isValidBranchName(config.head) || config.head === config.base)) {
    throw new BridgeError('invalid-head', `head 非法或与 base 相同：${JSON.stringify(config.head)}（base=${JSON.stringify(config.base)}）`, {
      nextStep: '使用合法短命分支名（如 feat/m198-xxx），且必须与 base 不同；不要包含空格、..、:、~、^、?、*、[、反斜杠或以 - 开头',
    });
  }
  if (!isValidBranchName(config.base)) {
    throw new BridgeError('invalid-base', `base 非法：${JSON.stringify(config.base)}`, {
      nextStep: '用 --base 给出合法目标分支名（如 main 或 release/v1.0），不要带多余前缀',
    });
  }
  if (config.mission != null && String(config.mission).trim() !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(config.mission).trim())) {
    throw new BridgeError('invalid-mission', `mission 非法：${JSON.stringify(config.mission)}`, {
      nextStep: 'mission 只写编号（如 M198），不要包含空格或标记定界符',
    });
  }
  if (config.mission != null) config.mission = String(config.mission).trim() || null;
  // 模式唯一性（校验层兜底，resolveConfig 的 flag 层同口径）：三模式两两互斥，矛盾组合在任何请求前拒绝。
  // --check-auth 与 --dry-run 同传尤其危险：CLI 层若只看 checkAuth 就会带着 dry-run 发真实请求，故在此硬拒绝。
  if (config.apply === true && config.checkAuth === true) {
    throw new BridgeError('conflicting-mode', '--apply 与 --check-auth 不能同时使用', {
      nextStep: '二选一：--check-auth 只验证登录名；真正开 PR/评论/打标签请去掉 --check-auth 只写 --apply',
    });
  }
  if (config.apply === true && config.dryRun === true) {
    throw new BridgeError('conflicting-mode', '--apply 与 --dry-run 不能同时使用', {
      nextStep: '默认即 dry-run；真实执行只写 --apply，不要同时写 --dry-run',
    });
  }
  if (config.checkAuth === true && config.dryRun === true) {
    throw new BridgeError('conflicting-mode', '--check-auth 与 --dry-run 不能同时使用', {
      nextStep: '二选一：去掉 --dry-run 用 --check-auth 真实验证登录名；或去掉 --check-auth 看开 PR/评论/标签的 dry-run 计划（脚本不会带着 dry-run 发真实请求）',
    });
  }
  if (config.state === 'ready-to-merge' && config.review !== 'clean') {
    throw new BridgeError('review-required-for-ready', 'ready-to-merge 必须同时带 review=clean（评审结论标签门），拒绝放宽合并准入', {
      nextStep: '独立评审 clean 后用 --state ready-to-merge --review clean 重跑；有阻断意见时改用 changes-requested',
    });
  }
  return config;
};

// 环境变量回退层：PR_BRIDGE_* > GITHUB_REPOSITORY(owner/repo) > 安全默认值。
const envDefaults = (env) => {
  const source = env ?? {};
  let ghOwner = null;
  let ghRepo = null;
  const ghRepoFull = String(source.GITHUB_REPOSITORY ?? '').trim();
  if (/^[^/\s]+\/[^/\s]+$/.test(ghRepoFull)) {
    [ghOwner, ghRepo] = ghRepoFull.split('/');
  }
  const pick = (...values) => values.find((v) => v != null && String(v).trim() !== '') ?? null;
  const parseBool = (value) => /^(1|true|yes)$/i.test(String(value ?? '').trim());
  return {
    owner: pick(source.PR_BRIDGE_OWNER, ghOwner) || DEFAULT_OWNER,
    repo: pick(source.PR_BRIDGE_REPO, ghRepo) || DEFAULT_REPO,
    base: pick(source.PR_BRIDGE_BASE) || DEFAULT_BASE,
    head: pick(source.PR_BRIDGE_HEAD),
    title: pick(source.PR_BRIDGE_TITLE),
    body: pick(source.PR_BRIDGE_BODY),
    state: pick(source.PR_BRIDGE_STATE) || 'coding',
    review: pick(source.PR_BRIDGE_REVIEW) || 'none',
    comment: pick(source.PR_BRIDGE_COMMENT),
    mission: pick(source.PR_BRIDGE_MISSION),
    apiUrl: pick(source.PR_BRIDGE_API_URL) || DEFAULT_API_URL,
    draft: parseBool(source.PR_BRIDGE_DRAFT),
    push: parseBool(source.PR_BRIDGE_PUSH),
    // PR_BRIDGE_APPLY 不再作为启用真实调用的来源：apply 只认命令行 --apply（任务书「显式 --apply 才真实调用」，M198 r1 P2-1）。
    // 环境变量 set 了 PR_BRIDGE_APPLY 也只会保持 dry-run，杜绝 CI/父进程环境误带变量绕过显式确认。
  };
};

const VALUE_FLAGS = new Map([
  ['--owner', 'owner'],
  ['--repo', 'repo'],
  ['--base', 'base'],
  ['--head', 'head'],
  ['--title', 'title'],
  ['--body', 'body'],
  ['--body-file', 'bodyFile'],
  ['--state', 'state'],
  ['--review', 'review'],
  ['--comment', 'comment'],
  ['--comment-file', 'commentFile'],
  ['--mission', 'mission'],
  ['--api-url', 'apiUrl'],
]);

const BOOL_FLAGS = new Map([
  ['--apply', 'apply'],
  ['--dry-run', 'dryRun'],
  ['--check-auth', 'checkAuth'],
  ['--draft', 'draft'],
  ['--push', 'push'],
  ['--push-branch', 'push'],
]);

const parseBoolFlagValue = (flag, raw) => {
  if (/^(1|true|yes)$/i.test(raw)) return true;
  if (/^(0|false|no)$/i.test(raw)) return false;
  throw new BridgeError('invalid-flag-value', `布尔 flag ${flag} 的值非法：${JSON.stringify(raw)}`, {
    nextStep: `只写 ${flag}（表示 true），或用 ${flag}=false 显式关闭`,
  });
};

// CLI/环境配置解析（纯函数，不读文件不发请求；--body-file/--comment-file 由 CLI 入口读入）。
// 优先级：命令行 flag > PR_BRIDGE_* 环境变量 > GITHUB_REPOSITORY > 安全默认值。
// 例外：apply（真实调用开关）只认命令行 --apply，PR_BRIDGE_APPLY 环境变量不启用（M198 r1 P2-1，fail-closed 到 dry-run）。
export const resolveConfig = (argv = [], env = process.env) => {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const defaults = envDefaults(env);
  const config = {
    apply: false,
    dryRun: false,
    checkAuth: false,
    owner: defaults.owner,
    repo: defaults.repo,
    base: defaults.base,
    head: defaults.head,
    title: defaults.title,
    body: defaults.body,
    bodyFile: null,
    state: defaults.state,
    review: defaults.review,
    comment: defaults.comment,
    commentFile: null,
    mission: defaults.mission,
    draft: defaults.draft,
    push: defaults.push,
    apiUrl: defaults.apiUrl,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : null;

    if (flag === '--help' || flag === '-h') {
      config.help = true;
      return config;
    }
    if (flag === '--token' || flag === '--password') {
      throw new BridgeError('token-flag-forbidden', '禁止把凭据写进命令行参数（会进进程列表与日志）', {
        nextStep: '把 token 放环境变量 GITHUB_TOKEN（或 GH_TOKEN）后重跑；脚本只从环境变量读取',
      });
    }
    if (BOOL_FLAGS.has(flag)) {
      const key = BOOL_FLAGS.get(flag);
      config[key] = inlineValue == null ? true : parseBoolFlagValue(flag, inlineValue);
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      const key = VALUE_FLAGS.get(flag);
      if (inlineValue != null) {
        config[key] = inlineValue;
        continue;
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new BridgeError('missing-flag-value', `flag ${flag} 缺少值`, {
          nextStep: `用 ${flag} <值> 或 ${flag}=<值> 显式给出，不要让下一个 flag 被当成值`,
        });
      }
      config[key] = next;
      i += 1;
      continue;
    }
    if (flag.startsWith('-')) {
      throw new BridgeError('unknown-flag', `未知 flag：${flag}`, {
        nextStep: '运行 node tools/pr-gate/pr-bridge.mjs --help 查看允许的 flag；不要拼写猜测式参数',
      });
    }
    throw new BridgeError('unexpected-positional', `意外的参数：${JSON.stringify(token)}`, {
      nextStep: '所有输入都必须用具名 flag（如 --head feat/xxx），脚本不接受位置参数以免猜错含义',
    });
  }

  if (config.apply && config.checkAuth) {
    throw new BridgeError('conflicting-mode', '--apply 与 --check-auth 不能同时使用', {
      nextStep: '二选一：--check-auth 只验证登录名；真正开 PR/评论/打标签请去掉 --check-auth 只写 --apply',
    });
  }
  if (config.apply && config.dryRun) {
    throw new BridgeError('conflicting-mode', '--apply 与 --dry-run 不能同时使用', {
      nextStep: '默认即 dry-run；真实执行只写 --apply，不要同时写 --dry-run',
    });
  }
  if (config.checkAuth && config.dryRun) {
    // P2-2：check-auth 是真实只读请求，dry-run 在该路径没有计划语义；同传直接拒绝，绝不带着 dry-run 发请求。
    // 注：--dry-run=false 写出 false 则不算冲突（见 flag 值解析），可正常单用 --check-auth。
    throw new BridgeError('conflicting-mode', '--check-auth 与 --dry-run 不能同时使用', {
      nextStep: '二选一：去掉 --dry-run 用 --check-auth 真实验证登录名；或去掉 --check-auth 看开 PR/评论/标签的 dry-run 计划（脚本不会带着 dry-run 发真实请求）',
    });
  }
  if (config.dryRun) config.apply = false;
  return validateBridgeConfig(config);
};

// 状态标签映射：状态标签打底，评审结论叠加（clean -> review-clean；
// changes-requested 且状态未选时补 changes-requested）。返回排序后数组。
export const computeDesiredLabels = (state, review = 'none') => {
  if (!STATES.includes(state)) {
    throw new BridgeError('invalid-state', `state 非法：${JSON.stringify(state)}（允许：${STATES.join('/')}）`);
  }
  if (!REVIEWS.includes(review)) {
    throw new BridgeError('invalid-review', `review 非法：${JSON.stringify(review)}（允许：${REVIEWS.join('/')}）`);
  }
  const desired = new Set([state]);
  if (review === 'clean') desired.add('review-clean');
  if (review === 'changes-requested') desired.add('changes-requested');
  return [...desired].sort();
};

// 标签差集同步计划：只增删 MANAGED_LABELS 内标签；集合外标签（如 enhancement）不删。
export const planLabelSync = (currentLabels = [], desiredLabels = []) => {
  const current = [...new Set((currentLabels ?? []).map((x) => String(x)).filter(Boolean))];
  const desired = (desiredLabels ?? []).map((x) => String(x));
  const add = desired.filter((name) => !current.includes(name));
  const remove = current
    .filter((name) => MANAGED_LABELS.includes(name) && !desired.includes(name))
    .sort();
  return { add, remove };
};

// 评论幂等标记：同一 mission/head/review 的镜像评论只发一次（重复执行靠它去重）。
export const commentMarker = (config = {}) => {
  const mission = config.mission ? String(config.mission).trim() : '';
  const parts = ['tower-pr-bridge'];
  if (mission) parts.push(`mission=${mission}`);
  parts.push(`head=${normalizeBranch(config.head ?? '')}`, `review=${config.review || 'none'}`);
  return `<!-- ${parts.join(' ')} -->`;
};

// 镜像评论正文：显式 --comment 优先（末尾追加 marker，已含 marker 不重复追加）；
// 无显式评论但有评审结论时自动生成；review=none 且无显式评论时返回 null（不发评论）。
export const buildCommentBody = (config = {}) => {
  const marker = commentMarker(config);
  const explicit = typeof config.comment === 'string' ? config.comment : null;
  if (explicit && explicit.trim() !== '') {
    if (explicit.includes(marker)) return explicit;
    return `${explicit.replace(/\s+$/, '')}\n\n${marker}`;
  }
  if (config.review === 'clean') {
    return [
      'Tower 评审结论：review-clean',
      '',
      `- mission: ${config.mission || '(未标注)'}`,
      `- head: ${normalizeBranch(config.head ?? '')} -> base: ${config.base || DEFAULT_BASE}`,
      '- 本评论由 tools/pr-gate/pr-bridge.mjs 自动镜像（评审结论同步），结论以 Tower 独立评审为准',
      '',
      marker,
    ].join('\n');
  }
  if (config.review === 'changes-requested') {
    return [
      'Tower 评审结论：changes-requested（有阻断意见，请作者修改后重新送审）',
      '',
      `- mission: ${config.mission || '(未标注)'}`,
      `- head: ${normalizeBranch(config.head ?? '')} -> base: ${config.base || DEFAULT_BASE}`,
      '- 阻断细节见 Tower 评审记录；本评论由 tools/pr-gate/pr-bridge.mjs 自动镜像',
      '',
      marker,
    ].join('\n');
  }
  return null;
};

const repoBasePath = (config) => `/repos/${config.owner}/${config.repo}`;

// dry-run 计划：纯数据（method/path/body），不含任何凭据；{pr} 是执行时才确定的占位。
export const buildDryRunPlan = (config = {}) => {
  const normalized = validateBridgeConfig({ ...config });
  const repoPath = repoBasePath(normalized);
  const steps = [];
  if (normalized.push) {
    steps.push({
      action: 'git-push',
      method: 'GIT',
      path: `git push origin HEAD:refs/heads/${normalized.head}`,
      body: { head: normalized.head },
    });
  }
  const lookupQuery = new URLSearchParams({
    state: 'open',
    base: normalized.base,
    head: `${normalized.owner}:${normalized.head}`,
    per_page: '100',
  });
  steps.push({ action: 'lookup-pr', method: 'GET', path: `${repoPath}/pulls?${lookupQuery}` });
  const createBody = { title: normalized.title ?? '(执行时必填：--title)', head: normalized.head, base: normalized.base };
  if (normalized.body != null) createBody.body = normalized.body;
  if (normalized.draft === true) createBody.draft = true;
  steps.push({ action: 'create-or-update-pr', method: 'POST/PATCH', path: `${repoPath}/pulls`, body: createBody });
  if (buildCommentBody(normalized)) {
    steps.push({ action: 'list-comments', method: 'GET', path: `${repoPath}/issues/{pr}/comments?per_page=100` });
    steps.push({
      action: 'add-comment',
      method: 'POST',
      path: `${repoPath}/issues/{pr}/comments`,
      body: { body: buildCommentBody(normalized) },
    });
  }
  steps.push({ action: 'list-labels', method: 'GET', path: `${repoPath}/issues/{pr}/labels?per_page=100` });
  steps.push({
    action: 'sync-labels',
    method: 'POST/DELETE',
    path: `${repoPath}/issues/{pr}/labels`,
    body: { labels: computeDesiredLabels(normalized.state, normalized.review) },
  });
  return steps;
};

// 短命分支推送参数：把当前 HEAD 推到远端短命分支（token 绝不进 argv/URL）。
export const buildPushArgs = (head, remote = 'origin') => {
  const branch = normalizeBranch(head);
  return ['push', remote, `HEAD:refs/heads/${branch}`];
};

const defaultExecImpl = (file, args, opts) => new Promise((resolvePromise, rejectPromise) => {
  execFile(file, args, opts, (error, stdout, stderr) => {
    if (error) {
      error.stdout = stdout;
      error.stderr = stderr;
      rejectPromise(error);
      return;
    }
    resolvePromise({ stdout, stderr });
  });
});

// 推送短命分支：凭据只经临时 extraheader 环境变量注入子进程（不改 git 配置、不拼 URL）。
export const pushBranch = async ({ head, token = '', execImpl, cwd, remote = 'origin' } = {}) => {
  const branch = normalizeBranch(head);
  if (!isValidBranchName(branch)) {
    throw new BridgeError('invalid-head', `head 非法：${JSON.stringify(head ?? null)}`, {
      nextStep: '使用合法短命分支名（如 feat/m198-xxx）后重试推送',
    });
  }
  const secret = String(token ?? '');
  if (!secret.trim()) {
    throw new BridgeError('token-missing', '缺少凭据：未从环境变量 GITHUB_TOKEN/GH_TOKEN 取到 token', {
      nextStep: '设置 GITHUB_TOKEN（或 GH_TOKEN）后重试；token 只放环境变量，不要写进命令行或 remote URL',
    });
  }
  const basic = Buffer.from(`x-access-token:${secret}`, 'utf8').toString('base64');
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
  const run = execImpl || defaultExecImpl;
  const args = buildPushArgs(branch, remote);
  try {
    await run('git', args, { cwd, env });
  } catch (error) {
    const raw = String(error?.stderr || error?.stdout || error?.message || 'git push failed');
    const detail = redactSecrets(raw, [secret, basic]).slice(0, 500);
    throw new BridgeError('push-failed', `git push 推送短命分支失败（head=${branch}）：${detail}`, {
      nextStep: `请人工检查后重试：git push origin HEAD:refs/heads/${branch}（凭据只经环境变量，不要把 token 拼进 remote URL）`,
    });
  }
  return { head: branch, remote };
};

const nextStepForHttpStatus = (status, method, path) => {
  if (status === 401 || status === 403) {
    return `检查环境变量 GITHUB_TOKEN/GH_TOKEN 是否有效且有 Contents/Pull requests 读写权限：先跑 node tools/pr-gate/pr-bridge.mjs --check-auth 并人工核对失败步骤 ${method} ${path}`;
  }
  if (status === 404) {
    return `确认 owner/repo 拼写与 token 可见范围（404 多为仓库不存在或无权限，不要反复重试）：人工打开仓库核对后重跑 ${method} ${path}`;
  }
  if (status === 422) {
    return `请求体被 GitHub 校验拒绝：人工核对 title/head/base 与分支是否已推送到远端，再重跑 ${method} ${path}`;
  }
  return `稍后重试 ${method} ${path}；若持续失败，人工到 GitHub PR 页面按计划手动完成创建/评论/标签步骤`;
};

const requestJson = async ({ apiUrl, token, fetchImpl, method, path, body, secrets = [] }) => {
  const url = `${String(apiUrl).replace(/\/+$/, '')}${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': 'tower-pr-bridge',
  };
  const opts = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetchImpl(url, opts);
  } catch (error) {
    const detail = redactSecrets(String(error?.message || error || 'fetch failed'), secrets).slice(0, 500);
    throw new BridgeError('network-error', `网络请求失败 ${method} ${path}：${detail}`, {
      nextStep: `检查网络与 api-url 后重试 ${method} ${path}；脚本未假设任何写入已成功，重复执行会按存在 PR/评论/标签幂等收敛`,
    });
  }
  if (!response || typeof response.status !== 'number') {
    throw new BridgeError('network-error', `网络请求返回空响应 ${method} ${path}`, {
      nextStep: `稍后重试 ${method} ${path}；重复执行幂等，不会重复创建 PR 或评论`,
    });
  }
  let data = null;
  try {
    data = typeof response.json === 'function' ? await response.json() : null;
  } catch {
    data = null;
  }
  if (data == null && typeof response.text === 'function') {
    try {
      const text = await response.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
  }
  const ok = typeof response.ok === 'boolean' ? response.ok : response.status >= 200 && response.status < 300;
  if (!ok) {
    const serverMessage = typeof data?.message === 'string' ? data.message : '';
    const detail = redactSecrets(serverMessage || response.statusText || '', secrets).slice(0, 500);
    throw new BridgeError(
      'http-error',
      `GitHub API ${method} ${path} 失败 HTTP ${response.status}${detail ? `：${detail}` : ''}`,
      { status: response.status, nextStep: nextStepForHttpStatus(response.status, method, path) },
    );
  }
  return data;
};

// 身份验证：只调 GET /user 且只返回 login（其余字段与 token 不外泄）。
export const checkAuth = async ({ token = '', apiUrl = DEFAULT_API_URL, fetchImpl } = {}) => {
  const secret = String(token ?? '').trim();
  if (!secret) {
    throw new BridgeError('token-missing', '缺少凭据：未从环境变量 GITHUB_TOKEN/GH_TOKEN 取到 token', {
      nextStep: '设置 GITHUB_TOKEN（或 GH_TOKEN）后重跑 --check-auth；token 只放环境变量，不要写进命令行/文件',
    });
  }
  const normalizedApiUrl = normalizeApiUrl(apiUrl);
  const data = await requestJson({
    apiUrl: normalizedApiUrl,
    token: secret,
    fetchImpl: fetchImpl || globalThis.fetch,
    method: 'GET',
    path: '/user',
    secrets: [secret],
  });
  if (!data || typeof data.login !== 'string' || !data.login) {
    throw new BridgeError('invalid-response', 'GET /user 响应缺少 login 字段，无法确认身份', {
      nextStep: '人工检查 token 与 api-url 后重试 --check-auth；不要把响应全文粘进日志寻找问题',
    });
  }
  return { login: data.login };
};

const lookupOpenPrs = async ({ config, token, fetchImpl, secrets }) => {
  const params = new URLSearchParams({
    state: 'open',
    base: config.base,
    head: `${config.owner}:${config.head}`,
    per_page: '100',
  });
  const data = await requestJson({
    apiUrl: config.apiUrl,
    token,
    fetchImpl,
    method: 'GET',
    path: `${repoBasePath(config)}/pulls?${params}`,
    secrets,
  });
  if (!Array.isArray(data)) {
    throw new BridgeError('invalid-response', 'GitHub API 查询 PR 列表返回非数组响应', {
      nextStep: '人工到 GitHub 确认该 head 是否已有 open PR，再重跑桥接（重复执行幂等）',
    });
  }
  return data;
};

const patchPr = async ({ config, token, fetchImpl, secrets, prNumber }) => {
  const patchBody = {};
  if (config.title != null && String(config.title).trim() !== '') patchBody.title = config.title;
  if (config.body != null) patchBody.body = config.body;
  if (config.draft === true) patchBody.draft = true;
  if (Object.keys(patchBody).length === 0) return false;
  await requestJson({
    apiUrl: config.apiUrl,
    token,
    fetchImpl,
    method: 'PATCH',
    path: `${repoBasePath(config)}/pulls/${prNumber}`,
    body: patchBody,
    secrets,
  });
  return true;
};

// 桥接主流程：校验同步抛错（非法配置在任何请求前拒绝）；dry-run 直接返回计划；
// --apply 时依次推送短命分支（可选）、lookup/create-or-update PR、镜像评论、同步标签。
// 返回值绝不包含 token。
export const runBridge = (config, deps = {}) => {
  const normalized = validateBridgeConfig({ ...config });
  const token = deps.token == null ? resolveToken(deps.env ?? process.env) : String(deps.token);
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const desiredLabels = computeDesiredLabels(normalized.state, normalized.review);

  if (!normalized.apply) {
    return Promise.resolve({
      dryRun: true,
      plan: buildDryRunPlan(normalized),
      desiredLabels,
      prNumber: null,
      created: false,
      commentPosted: false,
      labels: { desired: desiredLabels, added: [], removed: [] },
    });
  }

  return (async () => {
    const secret = token.trim();
    if (!secret) {
      throw new BridgeError('token-missing', '缺少凭据：未从环境变量 GITHUB_TOKEN/GH_TOKEN 取到 token', {
        nextStep: '设置 GITHUB_TOKEN（或 GH_TOKEN）后用 --apply 重跑；或去掉 --apply 先看 dry-run 计划。token 只放环境变量，禁止写进命令行/文件/日志',
      });
    }
    const secrets = [secret];
    const api = (method, path, body) => requestJson({
      apiUrl: normalized.apiUrl, token: secret, fetchImpl, method, path, body, secrets,
    });

    if (normalized.push) {
      await pushBranch({ head: normalized.head, token: secret, execImpl: deps.execImpl, cwd: deps.cwd });
    }

    const repoPath = repoBasePath(normalized);
    let existing = await lookupOpenPrs({ config: normalized, token: secret, fetchImpl, secrets });
    if (existing.length > 1) {
      throw new BridgeError('ambiguous-pr', `lookup 命中 ${existing.length} 个 open PR（head=${normalized.head} base=${normalized.base}），无法确定目标`, {
        nextStep: '人工关闭重复 PR 或改用不同 head 短命分支后重跑；脚本不会擅自挑一个更新',
      });
    }

    let prNumber = null;
    let created = false;
    if (existing.length === 1) {
      prNumber = existing[0]?.number;
      if (!Number.isInteger(prNumber)) {
        throw new BridgeError('invalid-response', 'GitHub API 返回的已有 PR 缺少 number 字段', {
          nextStep: '人工到 GitHub 确认已有 PR 编号后，可先手动更新，再重跑桥接同步评论/标签',
        });
      }
      await patchPr({ config: normalized, token: secret, fetchImpl, secrets, prNumber });
    } else {
      if (normalized.title == null || String(normalized.title).trim() === '') {
        throw new BridgeError('title-required', '需要创建 PR 但未提供 title，无法创建', {
          nextStep: '补 --title "<PR 标题>"（建议带 mission 编号）后重跑；已有 PR 更新路径不需要 title',
        });
      }
      const createBody = { title: normalized.title, head: normalized.head, base: normalized.base };
      if (normalized.body != null) createBody.body = normalized.body;
      if (normalized.draft === true) createBody.draft = true;
      try {
        const createdPr = await api('POST', `${repoPath}/pulls`, createBody);
        prNumber = createdPr?.number;
        created = true;
      } catch (error) {
        // 幂等重试：并发/上轮已创建时 GitHub 返回 422 already exists -> 回查收敛更新，不报错。
        if (error instanceof BridgeError && error.code === 'http-error' && error.status === 422 && /already exists/i.test(error.message)) {
          existing = await lookupOpenPrs({ config: normalized, token: secret, fetchImpl, secrets });
          if (existing.length > 1) {
            throw new BridgeError('ambiguous-pr', `create 冲突后回查命中 ${existing.length} 个 open PR，无法确定目标`, {
              nextStep: '人工关闭重复 PR 后重跑；脚本不会擅自挑一个更新',
            });
          }
          if (existing.length !== 1 || !Number.isInteger(existing[0]?.number)) throw error;
          prNumber = existing[0].number;
          await patchPr({ config: normalized, token: secret, fetchImpl, secrets, prNumber });
        } else {
          throw error;
        }
      }
      if (!Number.isInteger(prNumber)) {
        throw new BridgeError('invalid-response', 'GitHub API 创建 PR 的响应缺少 number 字段', {
          nextStep: '人工到 GitHub 确认 PR 是否已创建；若已创建可直接重跑桥接（会 lookup 命中并收敛），不要重复手动建 PR',
        });
      }
    }

    let commentPosted = false;
    const commentBody = buildCommentBody(normalized);
    if (commentBody) {
      const commentsPath = `${repoPath}/issues/${prNumber}/comments`;
      const comments = await api('GET', `${commentsPath}?per_page=100`);
      const marker = commentMarker(normalized);
      const alreadyPosted = Array.isArray(comments)
        && comments.some((item) => typeof item?.body === 'string' && item.body.includes(marker));
      if (!alreadyPosted) {
        await api('POST', commentsPath, { body: commentBody });
        commentPosted = true;
      }
    }

    const labelsPath = `${repoPath}/issues/${prNumber}/labels`;
    const currentData = await api('GET', `${labelsPath}?per_page=100`);
    const currentLabels = (Array.isArray(currentData) ? currentData : [])
      .map((item) => (typeof item === 'string' ? item : item?.name))
      .filter((name) => typeof name === 'string' && name);
    const sync = planLabelSync(currentLabels, desiredLabels);
    if (sync.add.length) await api('POST', labelsPath, { labels: sync.add });
    for (const name of sync.remove) {
      await api('DELETE', `${labelsPath}/${encodeURIComponent(name)}`);
    }

    return {
      dryRun: false,
      prNumber,
      created,
      commentPosted,
      labels: { desired: desiredLabels, added: sync.add, removed: sync.remove },
    };
  })();
};

const USAGE = [
  'pr-bridge 用法（默认 dry-run，显式 --apply 才真实调用 GitHub API）：',
  '  node tools/pr-gate/pr-bridge.mjs --head feat/<短命分支> [--state <状态>] [--review <结论>] [--title <标题>] [--comment <评论>] [--mission M198] [--push] [--draft]',
  '  node tools/pr-gate/pr-bridge.mjs --apply --head feat/<短命分支> --title "..." --state review-needed --review clean',
  '  node tools/pr-gate/pr-bridge.mjs --check-auth          # 只调 GET /user 并输出 login',
  '配置优先级：命令行 flag > PR_BRIDGE_* 环境变量 > GITHUB_REPOSITORY > 默认 owner=Fzcpp repo=audit base=main。',
  '凭据只从环境变量 GITHUB_TOKEN/GH_TOKEN 读取，禁止写进命令行、文件或日志。',
].join('\n');

const optionFileText = (path) => readFileSync(path, 'utf8');

const main = async () => {
  let config;
  try {
    config = resolveConfig(process.argv.slice(2), process.env);
  } catch (error) {
    const secret = resolveToken(process.env);
    const message = redactSecrets(error?.message || String(error), secret ? [secret] : []);
    console.error(`[pr-gate] ERROR ${error?.code || 'invalid-config'}: ${message}`);
    if (error?.nextStep) console.error(`[pr-gate] next-step: ${redactSecrets(error.nextStep, secret ? [secret] : [])}`);
    process.exitCode = 1;
    return;
  }

  if (config.help) {
    console.log(USAGE);
    return;
  }

  try {
    if (config.bodyFile) config.body = optionFileText(config.bodyFile);
    if (config.commentFile) config.comment = optionFileText(config.commentFile);
  } catch (error) {
    console.error(`[pr-gate] ERROR input-file-unreadable: ${redactSecrets(String(error?.message || error), resolveToken(process.env) ? [resolveToken(process.env)] : [])}`);
    console.error('[pr-gate] next-step: 确认 --body-file/--comment-file 路径存在且可读后重跑（脚本不会猜测正文内容）');
    process.exitCode = 1;
    return;
  }

  const token = resolveToken(process.env);
  const secrets = token ? [token] : [];

  try {
    if (config.checkAuth) {
      const { login } = await checkAuth({ token, apiUrl: config.apiUrl, fetchImpl: globalThis.fetch });
      console.log(`[pr-gate] auth ok login=${login}`);
      return;
    }
    const result = await runBridge(config, { token, fetchImpl: globalThis.fetch });
    console.log(`[pr-gate] pr-bridge mode=${result.dryRun ? 'dry-run' : 'apply'} owner=${config.owner} repo=${config.repo} base=${config.base} head=${config.head} state=${config.state} review=${config.review}`);
    if (result.dryRun) {
      result.plan.forEach((step, index) => {
        console.log(`[pr-gate] plan#${index + 1} ${step.action} ${step.method} ${step.path}`);
        if (step.body !== undefined) console.log(`[pr-gate]   body=${redactSecrets(JSON.stringify(step.body), secrets)}`);
      });
      console.log(`[pr-gate] desiredLabels=${result.desiredLabels.join(',')}`);
      console.log('[pr-gate] dry-run：未执行任何真实调用；确认计划无误后加 --apply 执行');
      return;
    }
    console.log(`[pr-gate] pr=#${result.prNumber} created=${result.created} commentPosted=${result.commentPosted} labelsAdded=${result.labels.added.join(',') || '(none)'} labelsRemoved=${result.labels.removed.join(',') || '(none)'}`);
  } catch (error) {
    const message = redactSecrets(error?.message || String(error), secrets);
    console.error(`[pr-gate] ERROR ${error?.code || 'bridge-failed'}: ${message}`);
    if (error?.nextStep) console.error(`[pr-gate] next-step: ${redactSecrets(error.nextStep, secrets)}`);
    process.exitCode = 1;
  }
};

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
