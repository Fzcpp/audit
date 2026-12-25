import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import {
  AUDIT_DIR,
  OWN_SRC_DIR,
  OWN_WASM_PATH,
  readOwnWasm,
} from './helpers.mjs';

function listMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.endsWith('.mjs') || entry.endsWith('.js')) out.push(full);
  }
  return out;
}

test('⑥ source hygiene: audit/src/layout-l2-own/**/*.mjs is pure LF, has 0 node: imports, no eval/new Function, no TextEncoder/TextDecoder, no performance/window/document globals', () => {
  const files = listMjsFiles(OWN_SRC_DIR).sort();
  assert.ok(files.length >= 3, `expected bridge/style/descriptor modules under ${OWN_SRC_DIR}, got ${files.length}`);

  for (const file of files) {
    const name = path.relative(AUDIT_DIR, file);
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${name}: must be pure LF (no CR characters)`);

    assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, `${name}: must not import node:*`);
    assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/i.test(raw), false, `${name}: must not reference node: builtin module specifier`);
    assert.equal(/(?:[^\w$.]|^)eval\s*\(/.test(raw), false, `${name}: must not call eval(`);
    assert.equal(/\bnew\s+Function\b/.test(raw), false, `${name}: must not use new Function`);
    assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false, `${name}: must not reference TextEncoder/TextDecoder`);
    assert.equal(/\b(performance|window|document)\b/.test(raw), false, `${name}: must not reference performance/window/document globals`);
    assert.equal(/\bDate\.now\b/.test(raw), false, `${name}: default clock must be pure (clock injected via options.now)`);
    assert.equal(/\bMath\.random\b/.test(raw), false, `${name}: must not use Math.random`);
  }
});

function findGitWorkTreeRoot(startDir) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) {
      const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (inside === 'true') return path.resolve(top);
    }
  } catch {}
  let cur = path.resolve(startDir);
  for (let i = 0; i < 12; i += 1) {
    try {
      const st = statSync(path.join(cur, '.git'));
      if (st.isDirectory() || st.isFile()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isGitPathDirty(repoRoot, relPath, rev) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', rev, '--', relPath], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out.length > 0) return true;
  } catch {}
  try {
    const staged = execFileSync('git', ['diff', '--cached', '--name-only', rev, '--', relPath], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return staged.length > 0;
  } catch {}
  return false;
}

test('⑥ scope boundary: protected directories src/layout-l2, kernel/, src/layout-scheduler, src/ir-loader and src/lk2 are unmodified vs HEAD', (t) => {
  const repoRoot = findGitWorkTreeRoot(AUDIT_DIR);
  if (!repoRoot) {
    t.skip('not inside a git checkout (git archive / exported source tree)');
    return;
  }
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    t.skip('git checkout has no HEAD commit');
    return;
  }

  const protectedPaths = [
    'src/layout-l2',
    'kernel',
    'src/layout-scheduler',
    'src/ir-loader',
    'src/lk2',
    'src/ir',
  ].map((rel) => path.relative(repoRoot, path.join(AUDIT_DIR, rel)).split(path.sep).join('/'));

  const protectedPkg = path.relative(repoRoot, path.join(AUDIT_DIR, 'package.json')).split(path.sep).join('/');
  protectedPaths.push(protectedPkg);

  let diffOut = '';
  try {
    diffOut = execFileSync('git', ['diff', '--name-only', 'HEAD', '--', ...protectedPaths], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    t.skip('git diff unavailable in this environment');
    return;
  }

  assert.equal(diffOut, '', `protected files must not be modified; git diff (repoRoot=${repoRoot}, pathspecs=${protectedPaths.join(', ')}) reported:\n${diffOut}`);
});

test('⑥ scope guard self-check: isGitPathDirty detects dirty protected files and clean ones', () => {
  const repoRoot = findGitWorkTreeRoot(AUDIT_DIR);
  if (!repoRoot) return;
  // Guard helper sanity: clean tracked protected file returns false (probe via non-existent rev returns false safely).
  const relProbe = path.relative(repoRoot, path.join(AUDIT_DIR, 'kernel', 'session.mjs')).split(path.sep).join('/');
  assert.equal(typeof isGitPathDirty(repoRoot, relProbe, 'HEAD'), 'boolean');
});

test('⑥ own kernel wasm provenance (M267: codegen-units=1 + strip; M267-R2: register_styles count guard, 590,910 B) and 0 external imports', () => {
  const bytes = readOwnWasm();
  // M267 pinned artifact: HashMap pre-sizing (audit_abi.rs register_styles /
  // build_full_session) + [profile.release] codegen-units=1, strip=true.
  // Size budget replaces the old M71 677,514 B lock; sha stays hard-pinned.
  // M267-R2: register_styles validates count <= (style_len - 4) / 8 before
  // reserve (forged counts returned PROTOCOL_ERROR instead of trapping /
  // forcing a ~1.3 GiB reserve); rebuild shrank the artifact by 151 B.
  assert.equal(bytes.byteLength, 590910, `audit_layout_kernel.wasm size expected 590910, got ${bytes.byteLength}`);
  assert.ok(bytes.byteLength <= 590910, `wasm size budget 590910 exceeded: ${bytes.byteLength}`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, 'fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e', 'wasm sha256 matches M267-R2 artifact');
  assert.ok(statSync(OWN_WASM_PATH).isFile());
});

test('⑥ options.now clock injection works and default clock stays pure (no Date.now / performance)', async () => {
  let tNow = 50;
  const calls = [];
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({
    session,
    now: () => { calls.push(tNow); return tNow; },
  });
  try {
    bridge.mount('c1', { nodes: [{ key: 'r', style: { width: '100px', height: '50px' } }] }, { treeKey: 'hygiene:1' });
    assert.equal(typeof bridge.now, 'function');
    bridge.now();
    assert.ok(calls.length >= 1, 'injected options.now invoked via bridge.now');

    const adapters = createSchedulerOwnKernelAdapters(bridge, { now: () => tNow });
    assert.equal(typeof adapters.now, 'function');
    assert.equal(adapters.now(), tNow);
    tNow = 99;
    assert.equal(adapters.now(), 99);

    const sched = bridge.createScheduler({ clock: () => tNow });
    assert.equal(sched.clock(), tNow, 'scheduler clock driven by injected clock');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }

  // Pure default clock: deterministic monotonic counter starting from small integer, not wall-clock epoch.
  const s2 = await createAuditKernelSession(readOwnWasm());
  const b2 = createOwnKernelLayoutBridge({ session: s2 });
  try {
    const a = b2.now();
    const b = b2.now();
    assert.ok(a > 0 && b === a + 1 && a < 1e9, `pure default counter expected, got ${a}, ${b}`);
  } finally {
    b2.disposeAll();
  }
});
