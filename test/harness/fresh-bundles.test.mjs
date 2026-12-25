import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  FRESH_BUNDLES_VERSION,
  DEFAULT_MARKERS,
  sha256Buffer,
  digestFile,
  parseWasmUrlFromBoot,
  classifyWasmUrl,
  verifyFreshBundles,
} from '../../tools/harness/fresh-bundles.mjs';

const CLI_PATH = fileURLToPath(new URL('../../tools/harness/fresh-bundles.mjs', import.meta.url));

function writeFileEnsured(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-fresh-bundles-'));
  const typoraDir = path.join(root, 'typora');
  const gameSiteDir = path.join(root, 'site', 'typora', 'fake-game');
  const wasmBytes = Buffer.from(options.wasmText || 'FAKE-WASM-BYTES-v1');
  const sourceWasm = path.join(typoraDir, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  const siteWasm = path.join(root, 'site', 'typora', 'layout_kernel.wasm');
  writeFileEnsured(sourceWasm, wasmBytes);
  writeFileEnsured(siteWasm, options.siteWasmBytes || wasmBytes);

  const runtimeText = options.runtimeText ?? '// runtime bundle\nexport function startTypora(){ return "ok"; }\n';
  const compatText = options.compatText ?? '// compat bundle\nexport function createBrowserPlatform(){}\nconst TREE_MUTATION_SUSPEND = 0;\n';
  const bootText = options.bootText ?? 'import { startTypora } from "./typora-runtime.js";\nawait startTypora({ compatBundle: "./typora-compat.js", wasmUrl: "../layout_kernel.wasm" });\n';
  const indexText = options.indexText ?? '<!doctype html><script type="module" src="./typora-boot.js"></script>\n';
  writeFileEnsured(path.join(gameSiteDir, 'typora-runtime.js'), runtimeText);
  writeFileEnsured(path.join(gameSiteDir, 'typora-compat.js'), compatText);
  writeFileEnsured(path.join(gameSiteDir, 'typora-boot.js'), bootText);
  writeFileEnsured(path.join(gameSiteDir, 'index.html'), indexText);

  const expectedSha = sha256Buffer(wasmBytes);
  const baseline = {
    commit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e',
    wasm: { sha256: expectedSha, bytes: wasmBytes.length },
  };
  const baselinePath = path.join(root, 'typora-baseline.json');
  writeFileEnsured(baselinePath, JSON.stringify(baseline, null, 2));

  return {
    root,
    typoraDir,
    gameSiteDir,
    sourceWasm,
    siteWasm,
    expectedSha,
    wasmBytes,
    baseline,
    baselinePath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function failureCodes(result) {
  return result.failures.map((f) => f.code);
}

test('digestFile / verifyFreshBundles 正常夹具：sha256、wasm 源/站点一致、boot 引用与标记全通过', () => {
  const fx = makeFixture();
  try {
    assert.equal(FRESH_BUNDLES_VERSION, 1);
    assert.ok(DEFAULT_MARKERS.length >= 5);
    const runtimeDigest = digestFile(path.join(fx.gameSiteDir, 'typora-runtime.js'));
    assert.equal(runtimeDigest.exists, true);
    assert.match(runtimeDigest.sha256, /^[0-9a-f]{64}$/);
    assert.equal(digestFile(path.join(fx.gameSiteDir, 'missing.js')).exists, false);

    const result = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baselinePath: fx.baselinePath,
    });
    assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
    assert.equal(result.failures.length, 0);
    assert.equal(result.level, 'self-consistent');
    assert.equal(result.markerSelfConsistent, true);
    assert.equal(result.matchedFreshBuild, null);
    assert.equal(result.wasmUrl, '../layout_kernel.wasm');
    assert.equal(result.wasmUrlKind, 'relative');
    assert.equal(result.wasmUrlResolved, fx.siteWasm);
    assert.equal(result.expectedWasmSha256, fx.expectedSha);
    assert.equal(result.sourceWasm.sha256, fx.expectedSha);
    assert.equal(result.siteWasm.sha256, fx.expectedSha);
    assert.equal(result.siteWasm.source, 'wasmUrl');
    assert.equal(result.siteWasm.resolvedPath, fx.siteWasm);
    assert.equal(result.digests['typora-runtime.js'].sha256, runtimeDigest.sha256);
    assert.equal(result.digests['typora-compat.js'].sha256.length, 64);
    assert.equal(result.digests['typora/layout-kernel/dist/layout_kernel.wasm'].sha256, fx.expectedSha);
    assert.equal(result.digests['site/layout_kernel.wasm'].sha256, fx.expectedSha);
    assert.equal(result.markers.length, DEFAULT_MARKERS.length);
    assert.ok(result.markers.every((m) => m.ok));

    // 基线对象直传等价于 baselinePath
    const withBaseline = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
    });
    assert.equal(withBaseline.ok, true);
    // 基线/worktree 只读：内容未被改写
    assert.equal(fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8').includes('startTypora'), true);
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：缺失 runtime/compat/boot/index 与空文件明确失败（含 marker 缺文件）', () => {
  const fx = makeFixture();
  try {
    fs.rmSync(path.join(fx.gameSiteDir, 'typora-compat.js'));
    fs.writeFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), '', 'utf8');
    fs.rmSync(path.join(fx.gameSiteDir, 'index.html'));
    const result = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: fx.baseline });
    assert.equal(result.ok, false);
    const codes = failureCodes(result);
    assert.ok(codes.some((c) => c.startsWith('SITE_FILE_MISSING:typora-compat.js')));
    assert.ok(codes.some((c) => c.startsWith('SITE_FILE_EMPTY:typora-runtime.js')));
    assert.ok(codes.some((c) => c.startsWith('SITE_FILE_MISSING:index.html')));
    assert.ok(codes.some((c) => c.includes('MARKER_FILE_MISSING:typora-compat.js')));
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：标记字符串缺失或 boot 未引用 compatBundle 时必须失败', () => {
  const fx = makeFixture({
    compatText: '// compat bundle\nexport function createBrowserPlatform(){}\n', // 缺 TREE_MUTATION_SUSPEND
    bootText: 'import { startTypora } from "./typora-runtime.js";\nawait startTypora({ compatBase: "../compat/src" });\n', // 缺 compatBundle 与 ./typora-compat.js
  });
  try {
    const result = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baselinePath: fx.baselinePath });
    assert.equal(result.ok, false);
    const codes = failureCodes(result);
    assert.ok(codes.some((c) => c.includes('typora-compat.js') && c.includes('TREE_MUTATION_SUSPEND')));
    assert.ok(codes.some((c) => c.includes('typora-boot.js') && c.includes('./typora-compat.js')));
    assert.ok(codes.some((c) => c.includes('typora-boot.js') && c.includes('compatBundle')));
    assert.ok(codes.includes('WASM_URL_UNPARSEABLE'), 'boot 缺少 wasmUrl 时不得回退到邻目录 wasm');
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：站点 wasm / 源 wasm 与基线 sha256、字节数不一致均判失败', () => {
  const fx = makeFixture();
  try {
    // 篡改站点 wasm 副本（同时改变字节数）
    fs.writeFileSync(fx.siteWasm, Buffer.from('TAMPERED-SITE-WASM-LONGER'));
    const siteTampered = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: fx.baseline });
    assert.equal(siteTampered.ok, false);
    const siteCodes = failureCodes(siteTampered);
    assert.ok(siteCodes.includes('WASM_SITE_SOURCE_MISMATCH'));
    assert.ok(siteCodes.includes('WASM_SITE_HASH_MISMATCH'));
    assert.ok(siteCodes.includes('WASM_SITE_BYTES_MISMATCH'));

    // 篡改源 wasm（基线不匹配）
    const fx2 = makeFixture();
    try {
      fs.writeFileSync(fx2.sourceWasm, Buffer.from('TAMPERED-SOURCE-WASM'));
      const sourceTampered = verifyFreshBundles({ typoraDir: fx2.typoraDir, gameSiteDir: fx2.gameSiteDir, baseline: fx2.baseline });
      assert.equal(sourceTampered.ok, false);
      const codes = failureCodes(sourceTampered);
      assert.ok(codes.includes('WASM_SOURCE_HASH_MISMATCH'));
      assert.ok(codes.includes('WASM_SITE_SOURCE_MISMATCH'));
    } finally {
      fx2.cleanup();
    }

    // 基线缺失 expected wasm sha → fail，不静默跳过
    const noBaseline = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: { wasm: {} } });
    assert.equal(noBaseline.ok, false);
    assert.ok(failureCodes(noBaseline).includes('WASM_BASELINE_UNSPECIFIED'));

    const unreadable = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baselinePath: path.join(fx.root, 'nope.json') });
    assert.equal(unreadable.ok, false);
    assert.ok(failureCodes(unreadable).includes('BASELINE_UNREADABLE'));
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：expectedHashes、自定义 markers（含 notContains）与缺失站点 wasm 定位失败', () => {
  const fx = makeFixture();
  try {
    const runtimeSha = digestFile(path.join(fx.gameSiteDir, 'typora-runtime.js')).sha256;
    const compatSha = digestFile(path.join(fx.gameSiteDir, 'typora-compat.js')).sha256;
    const okHashes = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      expectedHashes: {
        'typora-runtime.js': runtimeSha,
        'typora-compat.js': compatSha,
        'layout_kernel.wasm': fx.expectedSha,
      },
    });
    assert.equal(okHashes.ok, true, JSON.stringify(okHashes.failures));
    assert.ok(okHashes.checks.some((c) => c.id === 'EXPECTED_HASH_MATCH:typora-runtime.js' && c.ok));

    const badHashes = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      expectedHashes: { 'typora-runtime.js': '0'.repeat(64), 'not-there.js': '1'.repeat(64) },
    });
    assert.equal(badHashes.ok, false);
    assert.ok(failureCodes(badHashes).some((c) => c.startsWith('EXPECTED_HASH_MISMATCH:typora-runtime.js')));
    assert.ok(failureCodes(badHashes).some((c) => c.startsWith('EXPECTED_HASH_FILE_MISSING:not-there.js')));

    // 自定义 markers：数组形式 + notContains
    const customOk = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: [
        { file: 'typora-runtime.js', text: 'startTypora', kind: 'contains' },
        { file: 'typora-boot.js', text: '../compat/src', kind: 'notContains' },
      ],
    });
    assert.equal(customOk.ok, true);
    const customBad = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: { 'typora-boot.js': ['../typora-runtime.js'] },
    });
    assert.equal(customBad.ok, false);
    assert.ok(failureCodes(customBad).some((c) => c.includes('MARKER_CONTAINS:typora-boot.js')));

    // markers:null 关闭默认标记检查
    const noMarkers = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: null,
      runtimeText: 'x',
    });
    assert.equal(noMarkers.markers.length, 0);
    assert.ok(noMarkers.warnings.some((w) => w.includes('marker')));

    // 缺站点 wasm 定位
    fs.rmSync(fx.siteWasm);
    const missingWasm = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: fx.baseline });
    assert.equal(missingWasm.ok, false);
    assert.ok(failureCodes(missingWasm).includes('WASM_SITE_MISSING'));
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles P2-2：wasmUrl 解析真实目标（不找邻目录替身）；陈旧 wasm 指向 + 正确 wasm 诱饵必须 ok:false', () => {
  assert.deepEqual(parseWasmUrlFromBoot('start({ wasmUrl: "../layout_kernel.wasm" })'), { found: true, value: '../layout_kernel.wasm' });
  assert.deepEqual(parseWasmUrlFromBoot("start({ wasmUrl = 'a/b.wasm' })"), { found: true, value: 'a/b.wasm' });
  assert.deepEqual(parseWasmUrlFromBoot('start({ compatBundle: "./typora-compat.js" })'), { found: false, value: null });
  assert.equal(classifyWasmUrl('../layout_kernel.wasm'), 'relative');
  assert.equal(classifyWasmUrl('D:/Projects2027/lowpoly-game/site/typora/layout_kernel.wasm'), 'absolute');
  assert.equal(classifyWasmUrl('C:\\Users\\x\\layout_kernel.wasm'), 'absolute');
  assert.equal(classifyWasmUrl('/srv/site/layout_kernel.wasm'), 'absolute');
  assert.equal(classifyWasmUrl('https://cdn.example.com/layout_kernel.wasm'), 'remote');

  // reviewer 反例：boot wasmUrl 指向 ../../actual-stale.wasm（篡改），邻目录/祖父目录放正确 wasm 诱饵
  const fx = makeFixture({
    bootText: 'import { startTypora } from "./typora-runtime.js";\nawait startTypora({ compatBundle: "./typora-compat.js", wasmUrl: "../../actual-stale.wasm" });\n',
  });
  try {
    const actualTarget = path.resolve(fx.gameSiteDir, '../../actual-stale.wasm');
    const staleBytes = Buffer.from('ACTUAL-STALE-WASM-TARGET');
    fs.writeFileSync(actualTarget, staleBytes);
    // 正确 wasm 仍在 sibling (fx.siteWasm) 与 grandparent
    writeFileEnsured(path.join(fx.root, 'layout_kernel.wasm'), fx.wasmBytes);
    const res = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baselinePath: fx.baselinePath });
    assert.equal(res.ok, false);
    assert.equal(res.siteWasm.resolvedPath, actualTarget, '必须校验 wasmUrl 真实解析目标，不能拿 sibling/祖父目录诱饵');
    assert.equal(res.siteWasm.source, 'wasmUrl');
    assert.equal(res.siteWasm.sha256, sha256Buffer(staleBytes));
    assert.notEqual(res.siteWasm.sha256, fx.expectedSha);
    assert.ok(failureCodes(res).includes('WASM_SITE_SOURCE_MISMATCH'));
    assert.ok(failureCodes(res).includes('WASM_SITE_HASH_MISMATCH'));

    // 机器绝对路径 wasmUrl：显式失败 + warning，且新鲜度不通过
    const fxAbs = makeFixture({
      bootText: 'import { startTypora } from "./typora-runtime.js";\nawait startTypora({ compatBundle: "./typora-compat.js", wasmUrl: "D:/Projects2027/lowpoly-game/site/typora/layout_kernel.wasm" });\n',
    });
    try {
      const absRes = verifyFreshBundles({ typoraDir: fxAbs.typoraDir, gameSiteDir: fxAbs.gameSiteDir, baseline: fxAbs.baseline });
      assert.equal(absRes.ok, false);
      assert.equal(absRes.markerSelfConsistent, false);
      assert.ok(failureCodes(absRes).includes('WASM_URL_ABSOLUTE_PATH'));
      assert.equal(absRes.siteWasm.wasmUrlAbsolute, true);
      assert.ok(absRes.warnings.some((w) => w.includes('machine-absolute')));
      assert.equal(absRes.level, 'self-mismatch');
    } finally {
      fxAbs.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles P2-2：referenceDir/--fresh-dir 区分 self-consistent 与 matchedFreshBuild（陈旧站点 vs 现打产物）', () => {
  const fx = makeFixture();
  try {
    const freshDir = path.join(fx.root, 'fresh-build');
    const siteRuntime = fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8');
    const siteCompat = fs.readFileSync(path.join(fx.gameSiteDir, 'typora-compat.js'), 'utf8');
    writeFileEnsured(path.join(freshDir, 'typora-runtime.js'), siteRuntime);
    writeFileEnsured(path.join(freshDir, 'typora-compat.js'), siteCompat);

    // 现打产物与站点一致 → matchedFreshBuild=true
    const matched = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baselinePath: fx.baselinePath,
      referenceDir: freshDir,
    });
    assert.equal(matched.ok, true, JSON.stringify(matched.failures));
    assert.equal(matched.markerSelfConsistent, true);
    assert.equal(matched.matchedFreshBuild, true);
    assert.equal(matched.level, 'fresh-build-matched');
    assert.equal(matched.referenceComparisons.length, 2);
    assert.ok(matched.referenceComparisons.every((c) => c.ok));

    // 现打 compat 与站点不同（站点是旧 bundle）：未传 referenceDir 只标 self-consistent；传了必须 fail
    writeFileEnsured(path.join(freshDir, 'typora-compat.js'), '// fresh compat NEW BUILD\nexport function createBrowserPlatform(){}\nconst TREE_MUTATION_SUSPEND = 0;\n');
    const selfOnly = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baselinePath: fx.baselinePath });
    assert.equal(selfOnly.ok, true, '仅自洽模式：文件/标记/真实 wasmUrl 基线符合基线');
    assert.equal(selfOnly.level, 'self-consistent');
    assert.equal(selfOnly.matchedFreshBuild, null);
    assert.equal(selfOnly.markerSelfConsistent, true);

    const stale = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baselinePath: fx.baselinePath,
      referenceDir: freshDir,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.markerSelfConsistent, true, '陈旧站点自身标记仍可能自洽，但 matchedFreshBuild 必须为 false');
    assert.equal(stale.matchedFreshBuild, false);
    assert.equal(stale.level, 'fresh-build-mismatch');
    assert.ok(failureCodes(stale).some((c) => c.startsWith('FRESH_BUILD_MISMATCH:typora-compat.js')));

    // referenceDir 缺文件 / 不存在目录
    fs.rmSync(path.join(freshDir, 'typora-runtime.js'));
    const missingRef = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baselinePath: fx.baselinePath,
      referenceDir: freshDir,
    });
    assert.equal(missingRef.ok, false);
    assert.equal(missingRef.matchedFreshBuild, false);
    assert.ok(failureCodes(missingRef).some((c) => c.startsWith('REFERENCE_FILE_MISSING:typora-runtime.js')));

    const badDir = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baselinePath: fx.baselinePath,
      referenceDir: path.join(fx.root, 'no-such-fresh-dir'),
    });
    assert.equal(badDir.ok, false);
    assert.equal(badDir.matchedFreshBuild, false);
    assert.ok(failureCodes(badDir).includes('REFERENCE_DIR_NOT_DIR'));

    // CLI --fresh-dir 与 --out 拒绝写进 fresh-dir
    const cliOut = path.join(fx.root, 'out', 'fresh-match.json');
    const matchCli = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--fresh-dir', freshDir,
      '--out', cliOut,
    ], { encoding: 'utf8' });
    assert.equal(matchCli.status, 1, 'freshDir 缺 runtime 文件时 CLI 应失败');
    const matchReport = JSON.parse(fs.readFileSync(cliOut, 'utf8'));
    assert.equal(matchReport.ok, false);
    assert.equal(matchReport.matchedFreshBuild, false);

    // 补回匹配的 fresh runtime（compat 仍不匹配）→ CLI 仍失败但 reason 是 mismatch
    writeFileEnsured(path.join(freshDir, 'typora-runtime.js'), siteRuntime);
    const staleCliOut = path.join(fx.root, 'out', 'fresh-stale.json');
    const staleCli = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--fresh-dir', freshDir,
      '--out', staleCliOut,
    ], { encoding: 'utf8' });
    assert.equal(staleCli.status, 1);
    const staleReport = JSON.parse(fs.readFileSync(staleCliOut, 'utf8'));
    assert.equal(staleReport.matchedFreshBuild, false);
    assert.ok(staleReport.failures.some((f) => f.code.startsWith('FRESH_BUILD_MISMATCH')));

    // 匹配全部 fresh 产物 → CLI exit 0 且 level fresh-build-matched
    writeFileEnsured(path.join(freshDir, 'typora-compat.js'), siteCompat);
    const okCliOut = path.join(fx.root, 'out', 'fresh-ok.json');
    const okCli = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--fresh-dir', freshDir,
      '--out', okCliOut,
    ], { encoding: 'utf8' });
    assert.equal(okCli.status, 0, `stdout=${okCli.stdout} stderr=${okCli.stderr}`);
    const okReport = JSON.parse(fs.readFileSync(okCliOut, 'utf8'));
    assert.equal(okReport.ok, true);
    assert.equal(okReport.matchedFreshBuild, true);
    assert.equal(okReport.level, 'fresh-build-matched');

    const insideFreshOut = path.join(freshDir, 'report.json');
    const insideFresh = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--fresh-dir', freshDir,
      '--out', insideFreshOut,
    ], { encoding: 'utf8' });
    assert.equal(insideFresh.status, 2);
    assert.equal(fs.existsSync(insideFreshOut), false);
  } finally {
    fx.cleanup();
  }
});

test('CLI --typora --game-site --out：只读核验写报告到临时目录；拒绝把 --out 写进被检目录', () => {
  const fx = makeFixture();
  try {
    const outFile = path.join(fx.root, 'out', 'fresh-report.json');
    const beforeRuntime = fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8');
    const res = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--out', outFile,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
    assert.equal(fs.existsSync(outFile), true);
    const report = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.level, 'self-consistent');
    assert.equal(report.markerSelfConsistent, true);
    assert.equal(report.matchedFreshBuild, null);
    assert.equal(report.typoraDir, path.resolve(fx.typoraDir));
    assert.equal(report.gameSiteDir, path.resolve(fx.gameSiteDir));
    assert.equal(report.sourceWasm.sha256, fx.expectedSha);
    assert.equal(fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8'), beforeRuntime);

    // 失败时退出码 1，仍写报告
    fs.writeFileSync(fx.siteWasm, Buffer.from('BROKEN'));
    const outFail = path.join(fx.root, 'out', 'fresh-fail.json');
    const resFail = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--out', outFail,
    ], { encoding: 'utf8' });
    assert.equal(resFail.status, 1);
    const failReport = JSON.parse(fs.readFileSync(outFail, 'utf8'));
    assert.equal(failReport.ok, false);
    assert.ok(failReport.failures.length > 0);

    // 拒绝写进 typora/game-site 目录内部
    const insideOut = path.join(fx.typoraDir, 'report.json');
    const resInside = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--out', insideOut,
    ], { encoding: 'utf8' });
    assert.equal(resInside.status, 2);
    assert.equal(fs.existsSync(insideOut), false);

    // 缺参数退出码 2
    const resMissing = spawnSync(process.execPath, [CLI_PATH, '--typora', fx.typoraDir], { encoding: 'utf8' });
    assert.equal(resMissing.status, 2);
  } finally {
    fx.cleanup();
  }
});

test('对抗：markers 非法项 fail-closed（null/undefined/数字/布尔项不抛错也不静默跳过）', () => {
  const fx = makeFixture();
  try {
    for (const spec of [null, undefined, 42, true]) {
      const result = verifyFreshBundles({
        typoraDir: fx.typoraDir,
        gameSiteDir: fx.gameSiteDir,
        baseline: fx.baseline,
        markers: [spec],
      });
      assert.equal(result.ok, false, `markers=[${String(spec)}] 应失败关闭`);
      assert.ok(failureCodes(result).includes('MARKER_INVALID'), `markers=[${String(spec)}] 应贡献 MARKER_INVALID failures=${failureCodes(result)}`);
    }
    // 对象形式中非法项同样不得静默丢弃（此前 markers:{file:[null]} 返回 ok:true 的假绿）
    const objNull = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: { 'typora-runtime.js': [null] },
    });
    assert.equal(objNull.ok, false, '对象形式 null marker 项必须失败关闭，不得静默跳过');
    assert.ok(failureCodes(objNull).includes('MARKER_INVALID'));
    // markers 错误类型（字符串）不得静默当作未配置
    const wrongType = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: 'nope',
    });
    assert.equal(wrongType.ok, false, 'markers 为字符串（错误类型）必须失败关闭');
    assert.ok(failureCodes(wrongType).includes('MARKER_INVALID'));
    // 合法 markers 不受影响（正控）
    const good = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: [{ file: 'typora-runtime.js', text: 'startTypora', kind: 'contains' }],
    });
    assert.equal(good.ok, true, JSON.stringify(good.failures));
  } finally {
    fx.cleanup();
  }
});
