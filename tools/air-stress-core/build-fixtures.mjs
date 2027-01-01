/**
 * Deterministic generator for the 10 self-contained DOM stress fixtures.
 * Reads the hand-authored per-fixture body template from
 * fixtures/bodies/<fid>.body.html (with `__STRESS_PRELUDE__` placeholder),
 * inlines the shared prelude, and writes:
 *   fixtures/<fid>/index.html   (reference arm page, pure HTML+CSS+JS)
 *   fixtures/<fid>/lowpoly.json (build-game-adapter metadata: entry=index.html)
 * run-stress.mjs builds a staging games-root (`<outDir>/games-root/<fid>/site/`)
 * at build time because production build-game-adapter.mjs reads
 * `<gameDir>/site/<entry>`.
 * All output is LF. Run: node tools/air-stress-core/build-fixtures.mjs [--check]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_IDS, renderCommonPrelude } from './fixtures/shared-head.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_ROOT = path.join(TOOL_DIR, 'fixtures');
const BODIES_DIR = path.join(FIXTURES_ROOT, 'bodies');

export function renderFixtureHtml(fid) {
  const bodyPath = path.join(BODIES_DIR, `${fid}.body.html`);
  const raw = fs.readFileSync(bodyPath, 'utf8').replace(/\r\n?/g, '\n');
  if (!raw.includes('__STRESS_PRELUDE__')) {
    throw new Error(`fixture body ${fid} is missing __STRESS_PRELUDE__ placeholder`);
  }
  return raw.replace('__STRESS_PRELUDE__', () => renderCommonPrelude(fid));
}

export function buildAllFixtures(options = {}) {
  const root = options.fixturesRoot || FIXTURES_ROOT;
  const check = options.check === true;
  const results = [];
  for (const fid of FIXTURE_IDS) {
    const html = renderFixtureHtml(fid);
    const dir = path.join(root, fid);
    const indexPath = path.join(dir, 'index.html');
    const lowpolyPath = path.join(dir, 'lowpoly.json');
    const lowpoly = `${JSON.stringify({ id: fid, entry: 'index.html' }, null, 2)}\n`;
    if (check) {
      const existing = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : null;
      const lowExisting = fs.existsSync(lowpolyPath) ? fs.readFileSync(lowpolyPath, 'utf8') : null;
      const ok = existing === html && lowExisting === lowpoly;
      results.push({ fid, ok, bytes: Buffer.byteLength(html, 'utf8') });
      continue;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(indexPath, html, 'utf8');
    fs.writeFileSync(lowpolyPath, lowpoly, 'utf8');
    results.push({ fid, ok: true, bytes: Buffer.byteLength(html, 'utf8') });
  }
  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const check = process.argv.includes('--check');
  const results = buildAllFixtures({ check });
  for (const r of results) {
    process.stdout.write(`${r.ok ? 'OK' : 'STALE'} ${r.fid} ${r.bytes}B\n`);
  }
  if (results.some((r) => !r.ok)) process.exit(1);
  process.exit(0);
}
