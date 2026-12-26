/**
 * Dynamic Playwright and Chrome resolution (no top-level third-party import).
 * Read-only reuse of already-installed playwright (never runs npm install).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

export function defaultChromeCandidates(env = process.env) {
  const pf = 'Program Files';
  const pf86 = 'Program Files (x86)';
  const candidates = [];
  if (env && env.CHROME) candidates.push(env.CHROME);
  if (process.platform === 'win32') {
    candidates.push(path.join('C:/', pf, 'Google/Chrome/Application/chrome.exe'));
    candidates.push(path.join('C:/', pf86, 'Google/Chrome/Application/chrome.exe'));
    if (env.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'));
    }
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return candidates;
}

export function resolveChromeExecutable(options = {}) {
  if (options.chromePath && typeof options.chromePath === 'string') {
    return path.resolve(options.chromePath);
  }
  const env = options.env || process.env;
  const fsImpl = options.fs || fs;
  for (const candidate of defaultChromeCandidates(env)) {
    try {
      if (candidate && fsImpl.existsSync(candidate) && fsImpl.statSync(candidate).isFile()) {
        return path.resolve(candidate);
      }
    } catch { /* continue */ }
  }
  if (options.chromePath) return path.resolve(options.chromePath);
  return path.resolve(defaultChromeCandidates(env)[0]);
}

function findMainCheckoutRoot(cwd) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      windowsHide: true,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

function tryRequirePlaywrightFrom(baseFile) {
  try {
    if (!fs.existsSync(baseFile)) return null;
    const req = createRequire(baseFile);
    for (const name of ['playwright', 'playwright-core']) {
      try {
        const mod = req(name);
        if (mod && mod.chromium) return { playwright: mod, packageName: name, resolvedFrom: baseFile };
      } catch { /* try next */ }
    }
  } catch { /* try next */ }
  return null;
}

export function loadPlaywright(options = {}) {
  if (options.playwright && typeof options.playwright.chromium === 'object') {
    return options.playwright;
  }
  if (options.chromium && typeof options.chromium.launch === 'function') {
    return { chromium: options.chromium };
  }
  if (typeof options.playwrightFrom === 'string' && options.playwrightFrom.trim()) {
    const spec = options.playwrightFrom.trim();
    const asPath = path.resolve(spec);
    const bases = [];
    if (fs.existsSync(asPath)) {
      if (fs.statSync(asPath).isDirectory()) {
        bases.push(path.join(asPath, 'package.json'));
        bases.push(path.join(asPath, 'node_modules', 'package.json'));
      } else {
        bases.push(asPath);
      }
      for (const nm of ['playwright', 'playwright-core']) {
        try {
          const req = createRequire(path.join(asPath, 'package.json'));
          const mod = req(nm);
          if (mod && mod.chromium) return mod;
        } catch { /* try next */ }
      }
    } else {
      try {
        const req = createRequire(path.join(process.cwd(), 'package.json'));
        const resolved = req.resolve(spec);
        const mod = req(resolved);
        if (mod && mod.chromium) return mod;
      } catch { /* fall through to default search */ }
    }
    for (const base of bases) {
      const hit = tryRequirePlaywrightFrom(base);
      if (hit) return hit.playwright;
    }
    const fileUrl = spec.startsWith('file:') ? spec : pathToFileURL(asPath).href;
    throw new Error(`Unable to resolve Playwright from playwrightFrom=${spec} (${fileUrl})`);
  }
  if (process.env.PLAYWRIGHT_FROM) {
    const fromEnv = loadPlaywright({ playwrightFrom: process.env.PLAYWRIGHT_FROM });
    if (fromEnv) return fromEnv;
  }

  const cwd = options.cwd || process.cwd();
  const bases = [];
  const mainRoot = findMainCheckoutRoot(cwd);
  if (mainRoot) {
    bases.push(path.join(mainRoot, 'typora-wt-audit', 'package.json'));
    bases.push(path.join(mainRoot, 'package.json'));
    for (const sibling of fs.existsSync(mainRoot) ? fs.readdirSync(mainRoot) : []) {
      if (sibling.startsWith('typora')) {
        bases.push(path.join(mainRoot, sibling, 'package.json'));
      }
    }
  }
  bases.push(path.join(cwd, 'package.json'));
  try {
    const here = fileURLToPath(import.meta.url);
    bases.push(path.join(path.dirname(here), 'package.json'));
  } catch { /* ignore */ }

  const seen = new Set();
  for (const base of bases) {
    if (!base || seen.has(base)) continue;
    seen.add(base);
    const hit = tryRequirePlaywrightFrom(base);
    if (hit) return hit.playwright;
  }
  throw new Error('Playwright not found (pass --playwright-from <dir-or-package-json> or set PLAYWRIGHT_FROM; read-only reuse expected)');
}
