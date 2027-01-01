import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SELF = path.resolve(fileURLToPath(import.meta.url));

const RETIRED_TOOLS = [
  'tools/bench-baseline/run-smoke.mjs',
  'tools/m2/bundle-modules.mjs',
];

const RETIRED_BASENAMES = RETIRED_TOOLS.map((rel) => path.posix.basename(rel));

function listMjsFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listMjsFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) acc.push(full);
  }
  return acc;
}

test('TOOLORPH tombstone: tools/bench-baseline/run-smoke.mjs stays physically deleted', () => {
  assert.equal(
    fs.existsSync(path.join(AUDIT_ROOT, 'tools/bench-baseline/run-smoke.mjs')),
    false,
    'run-smoke.mjs 是 M34 已退役链路的零引用孤儿脚本，ADR-033 下必须保持删除',
  );
});

test('TOOLORPH tombstone: tools/m2/bundle-modules.mjs stays physically deleted', () => {
  assert.equal(
    fs.existsSync(path.join(AUDIT_ROOT, 'tools/m2/bundle-modules.mjs')),
    false,
    'bundle-modules.mjs 的唯一消费者 circuit-drill-browser 已不存在，ADR-033 下必须保持删除',
  );
});

test('TOOLORPH tombstone: 退役脚本名在 src/、tools/、test/ 与 CI 配置中零残留引用', () => {
  const scanned = [
    ...listMjsFiles(path.join(AUDIT_ROOT, 'src')),
    ...listMjsFiles(path.join(AUDIT_ROOT, 'tools')),
    ...listMjsFiles(path.join(AUDIT_ROOT, 'test')),
  ].filter((file) => path.resolve(file) !== SELF);

  const pkgPath = path.join(AUDIT_ROOT, 'package.json');
  if (fs.existsSync(pkgPath)) scanned.push(pkgPath);

  const githubDir = path.join(AUDIT_ROOT, '.github');
  if (fs.existsSync(githubDir)) {
    for (const entry of fs.readdirSync(githubDir, { withFileTypes: true })) {
      if (entry.isFile()) scanned.push(path.join(githubDir, entry.name));
      else if (entry.isDirectory()) {
        for (const nested of fs.readdirSync(path.join(githubDir, entry.name), { withFileTypes: true })) {
          if (nested.isFile()) scanned.push(path.join(githubDir, entry.name, nested.name));
        }
      }
    }
  }

  assert.ok(scanned.length >= 100, `扫描文件数异常偏少: ${scanned.length}`);

  for (const file of scanned) {
    const text = fs.readFileSync(file, 'utf8');
    for (const base of RETIRED_BASENAMES) {
      assert.equal(
        text.includes(base),
        false,
        `${path.relative(AUDIT_ROOT, file)} 仍引用已删除脚本 ${base}`,
      );
    }
  }
});

test('TOOLORPH tombstone: 删除未波及同目录仍在役工具', () => {
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools/bench-baseline/runner.mjs')), true);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools/bench-baseline/os-tools.mjs')), true);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools/bench-baseline/paths.mjs')), true);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools/m2/trajectories.mjs')), true);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools/m2/compare.mjs')), true);
});
