import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const auditRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(join(auditRoot, rel), 'utf8'));
const readText = (rel) => readFileSync(join(auditRoot, rel), 'utf8');

const EXPECTED_DOC_FILENAMES = [
  '00-VISION-AND-BOUNDARIES.md',
  '01-ARCHITECTURE-OVERVIEW.md',
  '02-IR-SPEC-AND-SLOTS.md',
  '03-RENDERING-AND-BATCHING.md',
  '04-LAYOUT-AND-TEXT-PIPELINE.md',
  '05-DOM-BRIDGE-AND-FALLBACK.md',
  '06-QUALITY-GATES-AND-MILESTONES.md',
  '07-WEIXIN-PLATFORM-CONSTRAINTS.md',
  '08-BASELINE-DIVERGENCES.md',
  '09-CURRENT-STATUS-AND-ROADMAP.md',
  '10-ENGINEERING-HANDBOOK.md',
  '11-EVIDENCE-LEDGER.md',
  '12-WORKFLOW-PR-FLOW.md',
  '13-P6-PERSISTENT-CORE.md',
  '14-P6-SIDETABLE-METRICS-DESIGN.md',
  'DECISIONS.md',
];

const BASE_REQUIRED_DOCS = [
  '00-VISION-AND-BOUNDARIES.md',
  '01-ARCHITECTURE-OVERVIEW.md',
  '02-IR-SPEC-AND-SLOTS.md',
  '03-RENDERING-AND-BATCHING.md',
  '04-LAYOUT-AND-TEXT-PIPELINE.md',
  '05-DOM-BRIDGE-AND-FALLBACK.md',
  '06-QUALITY-GATES-AND-MILESTONES.md',
  '07-WEIXIN-PLATFORM-CONSTRAINTS.md',
  '08-BASELINE-DIVERGENCES.md',
  'DECISIONS.md',
];

const OPTIONAL_PARALLEL_DOCS = [
  '09-CURRENT-STATUS-AND-ROADMAP.md',
  '10-ENGINEERING-HANDBOOK.md',
  '11-EVIDENCE-LEDGER.md',
  '12-WORKFLOW-PR-FLOW.md',
];

const OWN_DOC_FILES = [
  'README.md',
  'AGENTS.md',
  'docs/00-VISION-AND-BOUNDARIES.md',
  'docs/01-ARCHITECTURE-OVERVIEW.md',
  'docs/DECISIONS.md',
];

const EXPECTED_M0A_GAMES = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep'];

test('package.json 配置满足项目宪章与纯 Node 测试约束', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, 'audit');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.license, 'PolyForm-Noncommercial-1.0.0');
  assert.deepEqual(pkg.engines, { node: '>=20' });
  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.scripts['m0:template-scan'], 'node tools/m0/analyze.mjs');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('typora-baseline.json 锁定 commit、仓库地址、默认路径与解析优先级', () => {
  const base = readJson('typora-baseline.json');
  assert.equal(base.commit, 'c8b2f0486828f30492b4a9345bcd1f486a4a868e');
  assert.match(base.commit, /^[0-9a-f]{40}$/);
  assert.equal(base.shortCommit, 'c8b2f04');
  assert.equal(base.shortCommit, base.commit.slice(0, 7));
  assert.equal(base.repoUrl, 'https://github.com/Fzcpp/typora.git');
  assert.equal(base.repo, base.repoUrl);
  assert.equal(base.defaultLocalPath, '../typora-wt-audit');
  assert.equal(base.envVar, 'AUDIT_TYPORA_ROOT');
  assert.equal(base.readonly, true);
  assert.equal(base.license, 'PolyForm-Noncommercial-1.0.0');
  assert.equal(
    base.gitCommonDirCommand,
    'git rev-parse --path-format=absolute --git-common-dir',
  );
  assert.deepEqual(base.resolutionOrder, [
    'cli-arg',
    'env:AUDIT_TYPORA_ROOT',
    'relative-default',
    'git-common-dir-sibling',
  ]);
  assert.equal(base.markerPackageName, 'typora');
  assert.ok(Array.isArray(base.markerFiles) && base.markerFiles.length >= 2);
  assert.ok(base.markerFiles.includes('package.json'));
  assert.ok(base.markerFiles.includes('src/layout/wasm-kernel.js'));
  assert.ok(!base.markerFiles.some((p) => typeof p !== 'string' || p.startsWith('/') || p.includes('..')));

  assert.equal(base.wasm.path, 'layout-kernel/dist/layout_kernel.wasm');
  assert.equal(base.wasm.bytes, 733959);
  assert.match(base.wasm.sha256, /^[0-9a-f]{64}$/);

  assert.equal(base.games.envVar, 'AUDIT_GAMES_ROOT');
  assert.equal(base.games.defaultLocalPath, '../games');
  assert.deepEqual(base.games.m0aGames, EXPECTED_M0A_GAMES);
  assert.deepEqual(base.games.m2FirstOptInGames, ['clash-royale', 'boxhead']);
  assert.equal(base.games.m2BackupOptInGame, 'brick-breaker');
  assert.ok(Array.isArray(base.games.markerFiles) && base.games.markerFiles.length === 4);

  assert.equal(base.conformanceAtBaseline.cases, 208);
  assert.equal(base.conformanceAtBaseline.next, 221);
});

test('.gitignore 忽略本地产物但不忽略 docs 与源码', () => {
  const lines = readText('.gitignore')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  for (const required of ['node_modules/', 'out/', 'verify-output/', '.cache/', '*.log']) {
    assert.ok(lines.includes(required), `.gitignore 缺少 ${required}`);
  }
  const forbiddenPatterns = [
    /^!?docs(\/|$)/i,
    /^!?src(\/|$)/i,
    /^!?compiler(\/|$)/i,
    /^!?runtime(\/|$)/i,
    /^!?bridge(\/|$)/i,
    /^!?tools(\/|$)/i,
    /^!?test(\/|$)/i,
    /^!?benchmarks(\/|$)/i,
    /^\*\.(md|mjs|js|json|cjs|ts|rs)$/i,
  ];
  for (const rule of lines) {
    for (const re of forbiddenPatterns) {
      assert.ok(!re.test(rule), `.gitignore 规则 ${rule} 会误忽略文档或源码`);
    }
  }
});

test('M10 自有文件齐备，文档间交叉链接只使用统一文件名白名单', () => {
  for (const rel of OWN_DOC_FILES) {
    assert.ok(existsSync(join(auditRoot, rel)), `缺少文件 ${rel}`);
  }
  for (const name of BASE_REQUIRED_DOCS) {
    const rel = `docs/${name}`;
    assert.ok(existsSync(join(auditRoot, rel)), `缺少基础文档 ${rel}`);
    assert.ok(statSync(join(auditRoot, rel)).size > 0, `基础文档为空 ${rel}`);
  }
  for (const name of OPTIONAL_PARALLEL_DOCS) {
    const rel = `docs/${name}`;
    if (existsSync(join(auditRoot, rel))) {
      assert.ok(statSync(join(auditRoot, rel)).size > 0, `并行文档存在但为空 ${rel}`);
    }
  }

  const allowedDocRefs = new Set(EXPECTED_DOC_FILENAMES);
  const docNameRe = /\b\d{2}-[A-Z0-9-]+\.md\b|\bDECISIONS\.md\b/g;
  const mdLinkRe = /\[[^\]]*\]\(([^)]+)\)/g;

  for (const rel of OWN_DOC_FILES) {
    const text = readText(rel);
    for (const m of text.matchAll(docNameRe)) {
      assert.ok(allowedDocRefs.has(m[0]), `${rel} 引用了非统一文件名 ${m[0]}`);
    }
    for (const m of text.matchAll(mdLinkRe)) {
      const target = m[1].trim().split('#')[0];
      if (!target || /^https?:\/\//i.test(target)) continue;
      assert.ok(!/^[A-Za-z]:[\\/]/.test(target) && !target.startsWith('/'), `${rel} 含绝对链接 ${target}`);
      const baseName = target.split('/').pop();
      if (docNameRe.test(baseName) || /^\d{2}-/.test(baseName)) {
        assert.ok(allowedDocRefs.has(baseName), `${rel} 链接了非白名单文档 ${target}`);
      }
    }
  }
});

test('关键跨文档统一口径锚点在各文档就位', () => {
  const readme = readText('README.md');
  const vision = readText('docs/00-VISION-AND-BOUNDARIES.md');
  const arch = readText('docs/01-ARCHITECTURE-OVERVIEW.md');
  const decisions = readText('docs/DECISIONS.md');
  const agents = readText('AGENTS.md');

  for (const text of [readme, vision, arch, decisions, agents]) {
    assert.ok(text.includes('c8b2f0486828f30492b4a9345bcd1f486a4a868e') || text.includes('c8b2f04'), '文档须注明锁定基线 c8b2f04');
    assert.ok(text.includes('PolyForm'), '文档须注明 PolyForm Noncommercial 许可证');
  }
  assert.ok(readme.includes('AUDIT_TYPORA_ROOT') && readme.includes('AUDIT_GAMES_ROOT'));
  assert.ok(readme.includes('git rev-parse --path-format=absolute --git-common-dir'), 'README 须写明 Tower worktree 下 git-common-dir 回退定位');
  assert.ok(readme.includes('npm run m0:template-scan'));

  for (const n of Array.from({ length: 22 }, (_, i) => String(i + 1).padStart(3, '0'))) {
    assert.ok(decisions.includes(`ADR-${n}`), `DECISIONS.md 缺少 ADR-${n}`);
  }

  for (const anchor of ['inkMassMax', '0.15', '97.5', '115.7', '49.03']) {
    assert.ok(vision.includes(anchor), `00 缺少统一口径锚点 ${anchor}`);
  }
  assert.ok(vision.includes('preChromeCount=16'), '00 须说明 26.1fps 非干净窗 preChromeCount=16');
  for (const name of EXPECTED_DOC_FILENAMES) {
    assert.ok(readme.includes(`docs/${name}`), `README 文档导航缺少 docs/${name}`);
  }
});

test('AGENTS.md 记录 audit-tencent 使用规范且不包含密码或私钥明文样式', () => {
  const agents = readText('AGENTS.md');
  assert.ok(agents.includes('## 5A. 腾讯云 Linux 执行机'), 'AGENTS.md 缺少 audit-tencent 使用规范小节');
  for (const anchor of [
    'audit-tencent',
    '~/.ssh/audit_tencent_ed25519',
    '~/audit-work/',
    '/opt/audit-runner-tools',
    'registry.npmmirror.com',
  ]) {
    assert.ok(agents.includes(anchor), `AGENTS.md 5A 缺少锚点 ${anchor}`);
  }
  assert.doesNotMatch(agents, /-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  assert.doesNotMatch(agents, /\b(?:password|passwd)\b\s*[:=]\s*\S+/i);
  assert.doesNotMatch(agents, /sshpass/i);
});
