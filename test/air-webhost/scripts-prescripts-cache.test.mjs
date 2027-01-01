import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BUILD_ORIGIN = 'http://audit.local';
const PAGE_BASE = 'https://deploy.example.com/audit/alpha/game/';

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function parsedHashOf(url, parsed) {
  return fnv1a32(JSON.stringify([
    url,
    parsed.code,
    parsed.imports,
    parsed.dependencies,
    parsed.localExports,
    parsed.exportSpecs,
    parsed.staticExportNames,
    parsed.passthrough,
  ]));
}

function relFromUrl(url) {
  const pathname = new URL(url).pathname;
  const marker = pathname.indexOf('/game/');
  return marker >= 0 ? pathname.slice(marker + '/game/'.length) : pathname.replace(/^\/+/, '');
}

function makeEntry({ source, url, allowDynamicImport = true, mutate = null }) {
  const parsed = transformModuleSource(source, { url, allowDynamicImport });
  if (mutate) mutate(parsed);
  return {
    url,
    path: new URL(url).pathname,
    rel: relFromUrl(url),
    sourceHash: fnv1a32(source),
    sourceLength: source.length,
    byteLength: Buffer.byteLength(source, 'utf8'),
    allowDynamicImport,
    parsedHash: parsedHashOf(url, parsed),
    parsed,
  };
}

function makePad(seed, length) {
  let out = '';
  while (out.length < length) out += seed;
  return out.slice(0, length);
}

function withBigJsonStringifyCounter(fn) {
  const original = JSON.stringify;
  const counter = { calls: 0, bigCalls: 0, bigChars: 0 };
  JSON.stringify = function counted(value, ...rest) {
    const out = original.call(JSON, value, ...rest);
    counter.calls += 1;
    if (typeof out === 'string' && out.length >= 20000) {
      counter.bigCalls += 1;
      counter.bigChars += out.length;
    }
    return out;
  };
  return Promise.resolve()
    .then(() => fn(counter))
    .finally(() => { JSON.stringify = original; });
}

function runHostModules({ entries, files, html, payload = null }) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: PAGE_BASE });
  const context = vm.createContext(host.window);
  const payloadObj = payload || { version: 1, entries };
  const loadedUrls = [];
  return host.runScripts({
    evaluator: (code, _win, meta) => vm.runInContext(code, context, {
      filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined,
    }),
    loadBytes: (url) => {
      loadedUrls.push(url);
      if (!Object.prototype.hasOwnProperty.call(files, url)) {
        return Promise.reject(new Error(`missing fixture ${url}`));
      }
      return files[url];
    },
    prescriptsFetch: async () => ({ ok: true, status: 200, json: async () => payloadObj }),
  }).then((summary) => ({ summary, host, win: host.window, loadedUrls }));
}

// N=60 entries across M=10 target modules. Every target has 6 same-length
// candidate entries sharing its rel URL: only variant 0 matches the runtime
// source, while variants 1..5 share its exact length but a different 50KB
// parsed.code/sourceHash. Each parsed.code carries a distinct ~50KB payload with
// quotes and newlines so JSON.stringify of parsed.code is measurably large.
function buildFixture({ targetCount = 10, variantsPerTarget = 6, padLength = 50000 } = {}) {
  const entries = [];
  const files = {};
  const htmlParts = [];
  for (let i = 0; i < targetCount; i += 1) {
    const rel = `src/mod${i}.js`;
    const base = `export const modId = ${i};\nglobalThis.__modRuns = (globalThis.__modRuns || []);\nglobalThis.__modRuns.push(${i});\n`;
    for (let j = 0; j < variantsPerTarget; j += 1) {
      const pad = makePad(`/* v${i}_${j} "q" \\n */`, padLength);
      const source = `${base}const __pad${i}_${j} = ${JSON.stringify(pad)};\n`;
      const entry = makeEntry({
        source,
        url: `${BUILD_ORIGIN}/alpha/game/${rel}`,
        mutate: j === 0
          ? (p) => { p.code += `\n;globalThis.__sidecarHit = (globalThis.__sidecarHit || []); globalThis.__sidecarHit.push(${i});\n`; }
          : null,
      });
      entries.push(entry);
      if (j === 0) {
        files[`${PAGE_BASE}${rel}`] = source;
        htmlParts.push(`<script type="module" src="./${rel}"></script>`);
      }
    }
  }
  return { entries, files, html: htmlParts.join(''), targetCount };
}

test('memoized prescripts matching avoids O(N*M) big JSON.stringify across M module loads', async () => {
  const { entries, files, html, targetCount } = buildFixture();
  assert.equal(entries.length, 60);
  const first = await withBigJsonStringifyCounter(async (counter) => {
    const out = await runHostModules({ entries, files, html });
    return { out, counter: { ...counter } };
  });
  assert.equal(first.out.summary.failed, 0, JSON.stringify(first.out.summary.errors));
  assert.equal(first.out.summary.executed, targetCount);
  assert.deepEqual(Array.from(first.out.win.__sidecarHit), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // Unoptimized ordering stringified all 6 same-length candidates per module
  // (N*M = 600 big stringifies). With sourceHash checked before the parsed
  // shape/hash gates, only the 1 source-matching candidate per module is
  // stringified (M = 10), well inside the O(N + M) budget.
  const baseline = entries.length * targetCount;
  assert.ok(first.counter.bigCalls <= entries.length + targetCount,
    `big JSON.stringify calls ${first.counter.bigCalls} must be <= O(N + M)=${entries.length + targetCount}`);
  assert.ok(first.counter.bigCalls < baseline / 5,
    `big JSON.stringify calls ${first.counter.bigCalls} must drop far below N*M=${baseline}`);
  first.out.host.dispose();

  // Re-running with the same parsed objects hits the WeakMap hash cache: no
  // big parsed.code JSON.stringify is repeated.
  const second = await withBigJsonStringifyCounter(async (counter) => {
    const out = await runHostModules({ entries, files, html });
    return { out, counter: { ...counter } };
  });
  assert.equal(second.out.summary.failed, 0, JSON.stringify(second.out.summary.errors));
  assert.equal(second.counter.bigCalls, 0, 'memoized parsedHash avoids repeat big JSON.stringify');
  assert.deepEqual(Array.from(second.out.win.__sidecarHit), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  second.out.host.dispose();
});

test('sourceHash mismatch with equal source length performs zero big parsed JSON.stringify and falls back to source transform', async () => {
  const { entries, files, html } = buildFixture({ targetCount: 1, variantsPerTarget: 6 });
  const runtimeUrl = `${PAGE_BASE}src/mod0.js`;
  const original = files[runtimeUrl];
  // Same length, different content: length gate passes for all 6 candidates,
  // but sourceHash rejects every one. The reordered gates stop before the
  // expensive parsedHash JSON.stringify and the raw source runs instead.
  const modified = original.replace('v0_0', 'w0_0');
  assert.equal(modified.length, original.length);
  assert.notEqual(modified, original);
  const out = await withBigJsonStringifyCounter(async (counter) => {
    const run = await runHostModules({ entries, files: { [runtimeUrl]: modified }, html });
    return { run, counter: { ...counter } };
  });
  assert.equal(out.run.summary.failed, 0, JSON.stringify(out.run.summary.errors));
  assert.equal(out.counter.bigCalls, 0, 'no candidate should reach parsedHash JSON.stringify');
  assert.equal(out.run.win.__sidecarHit, undefined, 'mismatched sourceHash must reject sidecar and run source');
  assert.deepEqual(Array.from(out.run.win.__modRuns), [0]);
  out.run.host.dispose();
});

test('tampered URL-matching entry is rejected and healthy candidate order is preserved', async () => {
  const rel = 'src/tamper.js';
  const runtimeUrl = `${PAGE_BASE}${rel}`;
  const source = 'export const v = 1;\nglobalThis.__rawRuns = (globalThis.__rawRuns || 0) + 1;\n';
  const healthy = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/${rel}`,
    mutate: (p) => { p.code += '\n;globalThis.__sidecarMarker = "ok";\n'; },
  });
  const tampered = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/${rel}`,
    mutate: (p) => { p.code += '\n;globalThis.__sidecarMarker = "ok";\n'; },
  });
  // URL, sourceLength and sourceHash all still match; parsed.code is modified
  // after parsedHash was computed so the integrity gate must reject it.
  tampered.parsed.code += '\n;globalThis.__tamperedExecuted = true;\n';
  const files = { [runtimeUrl]: source };
  const html = `<script type="module" src="./${rel}"></script>`;

  const onlyBad = await runHostModules({ entries: [tampered], files, html });
  assert.equal(onlyBad.summary.failed, 0, JSON.stringify(onlyBad.summary.errors));
  assert.equal(onlyBad.win.__tamperedExecuted, undefined, 'tampered sidecar must never execute');
  assert.equal(onlyBad.win.__sidecarMarker, undefined);
  assert.equal(onlyBad.win.__rawRuns, 1, 'tampered entry falls back to source transform');
  onlyBad.host.dispose();

  const both = await runHostModules({ entries: [tampered, healthy], files, html });
  assert.equal(both.summary.failed, 0, JSON.stringify(both.summary.errors));
  assert.equal(both.win.__tamperedExecuted, undefined);
  assert.equal(both.win.__sidecarMarker, 'ok', 'healthy candidate after rejected tampered one is selected');
  both.host.dispose();
});

test('cached parsedHash revalidates in-place parsed.code and metadata mutations', async () => {
  const rel = 'src/mutate.js';
  const runtimeUrl = `${PAGE_BASE}${rel}`;
  const source = 'export const v = 2;\nglobalThis.__rawRuns = (globalThis.__rawRuns || 0) + 1;\n';
  const entry = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/${rel}`,
    mutate: (p) => { p.code += '\n;globalThis.__sidecarMarker = "ok";\n'; },
  });
  const files = { [runtimeUrl]: source };
  const html = `<script type="module" src="./${rel}"></script>`;
  // First run populates the hash cache for this parsed object.
  const warm = await runHostModules({ entries: [entry], files, html });
  assert.equal(warm.summary.failed, 0, JSON.stringify(warm.summary.errors));
  assert.equal(warm.win.__sidecarMarker, 'ok');
  warm.host.dispose();

  // Mutate parsed.code in place after the cached hash was recorded.
  entry.parsed.code += '\n;globalThis.__mutatedExecuted = true;\n';
  const codeMutation = await runHostModules({ entries: [entry], files, html });
  assert.equal(codeMutation.summary.failed, 0, JSON.stringify(codeMutation.summary.errors));
  assert.equal(codeMutation.win.__mutatedExecuted, undefined, 'stale cached hash must not accept mutated parsed.code');
  assert.equal(codeMutation.win.__sidecarMarker, undefined);
  assert.equal(codeMutation.win.__rawRuns, 1);
  codeMutation.host.dispose();

  // Fresh entry; warm cache again, then mutate non-code metadata (dependencies)
  // so the cached signature no longer matches.
  const metaEntry = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/${rel}`,
    mutate: (p) => { p.code += '\n;globalThis.__sidecarMarker = "meta-ok";\n'; },
  });
  const warm2 = await runHostModules({ entries: [metaEntry], files, html });
  assert.equal(warm2.summary.failed, 0, JSON.stringify(warm2.summary.errors));
  assert.equal(warm2.win.__sidecarMarker, 'meta-ok');
  warm2.host.dispose();
  metaEntry.parsed.dependencies.push({ specifier: './ghost.js', url: `${BUILD_ORIGIN}/alpha/game/ghost.js` });
  const metaMutation = await runHostModules({ entries: [metaEntry], files, html });
  assert.equal(metaMutation.summary.failed, 0, JSON.stringify(metaMutation.summary.errors));
  assert.equal(metaMutation.win.__sidecarMarker, undefined, 'mutated metadata must invalidate cached hash and reject parsed');
  assert.equal(metaMutation.win.__rawRuns, 1);
  assert.deepEqual(metaMutation.loadedUrls.filter((u) => u.includes('ghost.js')), [], 'ghost dependency must never load');
  metaMutation.host.dispose();
});

test('cached entry parts handle percent-encoded pathname, query search and rel matching', async () => {
  const rel = 'src/a b.js';
  const encodedRel = 'src/a%20b.js';
  const runtimeUrl = `${PAGE_BASE}${encodedRel}?v=1`;
  const source = 'export const v = 3;\nglobalThis.__rawRuns = (globalThis.__rawRuns || 0) + 1;\n';
  const entry = makeEntry({
    source,
    url: `${BUILD_ORIGIN}/alpha/game/${encodedRel}?v=1`,
    mutate: (p) => { p.code += '\n;globalThis.__partsSidecarHit = true;\n'; },
  });
  entry.rel = rel;
  const files = { [runtimeUrl]: source };
  const html = '<script type="module" src="./src/a%20b.js?v=1"></script>';
  const out = await runHostModules({ entries: [entry], files, html });
  assert.equal(out.summary.failed, 0, JSON.stringify(out.summary.errors));
  assert.equal(out.win.__partsSidecarHit, true);
  assert.deepEqual(out.summary.entries[0].dependencies, []);
  out.host.dispose();
});
