import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const rootDir = process.argv[2];
if (!rootDir) throw new Error('usage: remote-runner.mjs <rootDir>');

const require = createRequire('/opt/audit-runner-tools/node_modules/');
const { chromium } = require('playwright');

const mimeOf = (file) => {
  if (file.endsWith('.mjs') || file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
};

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '/fixture.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
      return;
    }
    const abs = path.resolve(rootDir, '.' + rel);
    if (!abs.startsWith(path.resolve(rootDir) + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': mimeOf(abs), 'cache-control': 'no-store' });
    res.end(fs.readFileSync(abs));
  } catch (err) {
    res.writeHead(500);
    res.end(String(err && err.message ? err.message : err));
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/`;
const payload = JSON.parse(fs.readFileSync(path.join(rootDir, 'payload.json'), 'utf8'));

let browser = null;
let context = null;
try {
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  await page.goto(`${baseUrl}fixture.html`, { waitUntil: 'load' });
  const result = await page.evaluate(async ({ p, moduleUrl }) => {
    const mod = await import(moduleUrl);
    return await mod.runFontBakeInPage(p);
  }, { p: payload, moduleUrl: `${baseUrl}audit/tools/font-baker/browser-bake-page.mjs` });

  await context.close();
  context = null;
  await browser.close();
  browser = null;
  await new Promise((resolve) => server.close(() => resolve()));

  if (pageErrors.length) throw new Error(`pageerror during bake: ${pageErrors.join('; ')}`);
  const rawOut = { ...result, pageErrors, baseUrlUsed: baseUrl };
  process.stdout.write(`M56_RESULT_JSON_BEGIN\n${JSON.stringify(rawOut)}\nM56_RESULT_JSON_END\n`);
} finally {
  if (context) { try { await context.close(); } catch { /* best effort */ } }
  if (browser) { try { await browser.close(); } catch { /* best effort */ } }
  await new Promise((resolve) => server.close(() => resolve()));
}
