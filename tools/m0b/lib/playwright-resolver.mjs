import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const DEFAULT_CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

export function resolveChromeExecutable(env = process.env, candidates = []) {
  const list = [];
  if (env && env.CHROME) list.push(env.CHROME);
  list.push(...candidates, DEFAULT_CHROME_PATH);
  const seen = new Set();
  for (const candidate of list) {
    if (!candidate || typeof candidate !== 'string') continue;
    const abs = path.resolve(candidate);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  return null;
}

export function loadPlaywright(options = {}) {
  const typoraRoot = options.typoraRoot;
  if (!typoraRoot) throw new Error('loadPlaywright requires typoraRoot');
  const pkgPath = path.join(typoraRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`typora-wt-audit package marker missing: ${pkgPath}`);
  }
  const require = createRequire(pkgPath);
  let playwrightEntry;
  try {
    playwrightEntry = require.resolve('playwright');
  } catch (err) {
    throw new Error(
      `playwright is not resolvable from ${typoraRoot} (read-only reuse; no npm install attempted): ${String(err && err.message ? err.message : err)}`,
    );
  }
  let playwrightPkgPath;
  let version = null;
  try {
    playwrightPkgPath = require.resolve('playwright/package.json');
    version = JSON.parse(fs.readFileSync(playwrightPkgPath, 'utf8')).version || null;
  } catch {
    playwrightPkgPath = null;
  }
  const playwright = require(playwrightEntry);
  if (!playwright || !playwright.chromium) {
    throw new Error('resolved playwright module does not expose chromium');
  }
  return {
    playwright,
    entry: playwrightEntry,
    moduleDir: path.dirname(playwrightEntry),
    packageJsonPath: playwrightPkgPath,
    version,
  };
}
