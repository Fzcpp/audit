import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PROBE_CONFIG,
  PROBE_VERSION,
  installRuntimeProbe,
} from '../../tools/m0b/lib/probe-inject.mjs';
import { resolveChromeExecutable, DEFAULT_CHROME_PATH } from '../../tools/m0b/lib/playwright-resolver.mjs';

const auditRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const toolsDir = path.join(auditRoot, 'tools', 'm0b');

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

test('tools/m0b 源码不含 eval( / new Function 字面量且探针函数可独立序列化', () => {
  const files = walkFiles(toolsDir).filter((f) => f.endsWith('.mjs') || f.endsWith('.js'));
  assert.ok(files.length >= 8, `expected m0b tool files, got ${files.length}`);
  assert.equal(files.some((f) => f.endsWith('installRuntimeProbe.js')), false);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/\beval\s*\(/.test(text), false, `${path.relative(auditRoot, file)} contains eval(`);
    assert.equal(/\bnew\s+Function\b/.test(text), false, `${path.relative(auditRoot, file)} contains new Function`);
  }
  const fnSource = installRuntimeProbe.toString();
  assert.match(fnSource, /^function installRuntimeProbe\(config\)/);
  assert.ok(fnSource.length > 4000);
  assert.equal(/\bimport\s/.test(fnSource), false, 'injected function must not reference ESM imports');
  assert.equal(/\brequire\s*\(/.test(fnSource), false, 'injected function must not call require');
  for (const token of ['__m0bProbe', 'innerHTML', 'insertAdjacentHTML', 'textContent', 'classList', 'setProperty', 'setAttribute', 'removeAttribute', 'createElement', 'appendChild', 'replaceChildren', 'MutationObserver', 'requestAnimationFrame']) {
    assert.ok(fnSource.includes(token), `injected probe missing token ${token}`);
  }
  assert.equal(DEFAULT_PROBE_CONFIG.probeVersion, PROBE_VERSION);
  assert.ok(DEFAULT_PROBE_CONFIG.ringCapacity >= 20000);
  assert.ok(DEFAULT_PROBE_CONFIG.maxTextLen >= 4096);
});

test('run-probe 遵守槽位锁与 page.addInitScript 注入顺序标记', () => {
  const runner = fs.readFileSync(path.join(toolsDir, 'run-probe.mjs'), 'utf8');
  assert.ok(runner.includes('acquireSlot'));
  assert.ok(runner.includes('releaseSlot'));
  assert.ok(runner.includes('page.addInitScript(installRuntimeProbe'));
  assert.ok(runner.includes('chromium.launch'));
  assert.ok(runner.includes('browser.close()'));
  assert.ok(runner.indexOf('acquireSlot') < runner.indexOf('page.addInitScript(installRuntimeProbe'));
  const inject = fs.readFileSync(path.join(toolsDir, 'lib', 'probe-inject.mjs'), 'utf8');
  assert.ok(inject.includes('MutationObserver'));
  assert.ok(inject.includes('attributeOldValue'));
  assert.ok(inject.includes('rafBucketCapacity'));
  assert.ok(inject.includes('textOmitted'));
});

test('resolveChromeExecutable 优先 env.CHROME 与环境变量路径存在性', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm0b-chrome-'));
  try {
    const fake = path.join(tmp, 'chrome.exe');
    fs.writeFileSync(fake, 'fake');
    const picked = resolveChromeExecutable({ CHROME: fake }, []);
    assert.equal(picked, path.resolve(fake));
    const fallback = resolveChromeExecutable({ CHROME: path.join(tmp, 'missing.exe') }, [fake]);
    assert.equal(fallback, path.resolve(fake));
    assert.equal(typeof DEFAULT_CHROME_PATH, 'string');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
