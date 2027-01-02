import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import * as currentModule from '../../src/air-webhost/scripts.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';

const BASE_SHA = 'fb1f22349bd60f4f31e853324a05ec08a42a3651';
const SOURCE_REL = 'src/air-webhost/scripts.mjs';
const PAGE_BASE = 'https://deploy.example.com/audit/alpha/game/';
const BUILD_ORIGIN = 'http://audit.local';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const currentSourceText = readFileSync(resolve(repoRoot, SOURCE_REL), 'utf8');

function rewriteRelativeImports(sourceText) {
  return sourceText.replace(/from '(\.[^']+)'/g, (_, rel) => `from '${pathToFileURL(resolve(repoRoot, 'src/air-webhost', rel)).href}'`);
}

function toDataModule(sourceText) {
  return import(`data:text/javascript;base64,${Buffer.from(rewriteRelativeImports(sourceText), 'utf8').toString('base64')}`);
}

function appendPrivateExports(sourceText) {
  return `${sourceText}\nexport { prescriptsFnv1a32 as __fnv1a32, prescriptsJsonFnv1a32Stream as __jsonFnv1a32Stream };\n`;
}

function instrumentFnvLoops(sourceText) {
  const expose = appendPrivateExports(sourceText);
  let out = expose.replace(
    'function prescriptsFnv1a32(text) {',
    'function prescriptsFnv1a32(text) { globalThis.__fnvStats = { main: 0, tail: 0 };',
  );
  const fnStart = out.indexOf('function prescriptsFnv1a32(text) {');
  const fnEnd = out.indexOf('\n}\n', fnStart) + 3;
  let fnBody = out.slice(fnStart, fnEnd);
  if (fnBody.includes('for (; i < limit; i += 8) {')) {
    fnBody = fnBody
      .replace('for (; i < limit; i += 8) {', 'for (; i < limit; i += 8) { globalThis.__fnvStats.main += 1;')
      .replace('for (; i < len; i += 1) {', 'for (; i < len; i += 1) { globalThis.__fnvStats.tail += 1;');
  } else {
    fnBody = fnBody.replace(
      'for (let i = 0; i < text.length; i += 1) {',
      'for (let i = 0; i < text.length; i += 1) { globalThis.__fnvStats.main += 1;',
    );
  }
  out = out.slice(0, fnStart) + fnBody + out.slice(fnEnd);

  const rangeStart = out.indexOf('function prescriptsFnvRange(');
  const rangeEnd = out.indexOf('\n}\n', rangeStart) + 3;
  let rangeBody = out.slice(rangeStart, rangeEnd)
    .replace('function prescriptsFnvRange(text, start, end, hash) {', 'function prescriptsFnvRange(text, start, end, hash) { globalThis.__rangeStats = globalThis.__rangeStats || { main: 0, tail: 0 }; globalThis.__rangeStats.active = true;');
  if (rangeBody.includes('for (; i < limit; i += 8) {')) {
    rangeBody = rangeBody
      .replace('for (; i < limit; i += 8) {', 'for (; i < limit; i += 8) { globalThis.__rangeStats.main += 1;')
      .replace('for (; i < end; i += 1) {', 'for (; i < end; i += 1) { globalThis.__rangeStats.tail += 1;');
  } else {
    rangeBody = rangeBody.replace(
      'for (let i = start; i < end; i += 1) {',
      'for (let i = start; i < end; i += 1) { globalThis.__rangeStats.main += 1;',
    );
  }
  return out.slice(0, rangeStart) + rangeBody + out.slice(rangeEnd);
}

const baselineSourceText = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
}).replace(/\r\n/g, '\n');

const baselineModule = await toDataModule(baselineSourceText);
const baselinePrivate = await toDataModule(appendPrivateExports(baselineSourceText));
const currentPrivate = await toDataModule(appendPrivateExports(currentSourceText));
const baselineInstrumented = await toDataModule(instrumentFnvLoops(baselineSourceText));
const currentInstrumented = await toDataModule(instrumentFnvLoops(currentSourceText));

async function loadPrivateMutant(mutateSource, label) {
  const mutated = mutateSource(currentSourceText);
  assert.notEqual(mutated, currentSourceText, `mutant ${label} must change scripts.mjs source`);
  return toDataModule(appendPrivateExports(mutated));
}

function fnv1a32Ref(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function parsedHashOf(url, parsed) {
  return fnv1a32Ref(JSON.stringify([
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

function cloneJs(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) out[i] = cloneJs(value[i], seen);
    }
    return out;
  }
  const out = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneJs(value[key], seen);
  return out;
}

function repeatToLength(seed, length) {
  let out = '';
  while (out.length < length) out += seed;
  return out.slice(0, length);
}

const LONG_ASCII_200K = repeatToLength('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 200000);

function buildCorpus() {
  const mixedShort = [
    '',
    'a',
    'ab',
    'abc',
    'abcd',
    'abcde',
    'abcdef',
    'abcdefg',
    'abcdefgh',
    'abcdefghi',
    '中文测试字符串',
    '😀',
    '😀🚀🌟🎉',
    '\ud800',
    '\udfff',
    '\ud800\udfff',
    '\udfff\ud800',
    '\u0000\u0001\b\t\n\v\f\r\u001f',
    '"\\/\b\f\n\r\t',
    'abc"def\\ghi\njkl\r\nmno',
    '中😀a\\"\n\ud800x\udc00y\ud800\udc00z',
    '\u0080\u007f\u0085\u009f\u00a0\u017f\u212a',
    'a'.repeat(63) + '😀' + 'b'.repeat(63),
    '😀'.repeat(7) + '中文' + '😀'.repeat(8) + '"\\\n',
  ];
  const strings = [];
  for (let len = 0; len <= 24; len += 1) {
    strings.push(LONG_ASCII_200K.slice(0, len));
  }
  for (let len = 56; len <= 73; len += 1) {
    strings.push(LONG_ASCII_200K.slice(0, len));
  }
  strings.push(...mixedShort);
  for (let n = 1; n <= 16; n += 1) {
    strings.push(mixedShort[12].repeat(n));
    strings.push('引号"反斜杠\\换行\n孤立\ud800高低\udc00\udc00对\ud83d\ude00'.repeat(n));
  }
  strings.push(LONG_ASCII_200K);
  strings.push(`${LONG_ASCII_200K}😀\ud800\n\\"`);

  const jsonValues = [
    null, true, false, 0, -0, 1, -1, 1.5, -0.125, 1e21, 1e-7, NaN, Infinity, -Infinity,
    undefined,
    () => 'fn',
    { toJSON() { return { ok: 'json', text: 'a"b\\c\n中文😀' }; } },
    [1, 'two', null, undefined, NaN, () => 3, { nested: ['x', 'y', 7] }],
    { '10': 'ten', 2: 'two', '01': 'lead', b: [true, false, { 'quote"key': 'back\\slash', '中文': '😀' }] },
    ['', 'a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdefg', 'abcdefgh', 'abcdefghi'],
    mixedShort,
    { big: LONG_ASCII_200K, pad: 'x'.repeat(31), tail: '😀\ud800\udc00' },
    '\ud800\ud800\udc00\udfff\udfff',
  ];
  for (let i = 0; i < 24; i += 1) {
    jsonValues.push(strings.slice(i, i + 12));
    jsonValues.push({ [`k${i}"\\中文😀`]: strings[i], arr: [i, strings[i + 3], null, undefined] });
  }

  return { strings, jsonValues };
}

function makeEntry(source, url, parsedOverride = undefined) {
  const parsed = parsedOverride || transformModuleSource(source, { url, allowDynamicImport: true });
  return {
    url,
    path: new URL(url).pathname,
    rel: relFromUrl(url),
    sourceHash: fnv1a32Ref(source),
    sourceLength: source.length,
    byteLength: Buffer.byteLength(source, 'utf8'),
    allowDynamicImport: true,
    parsedHash: parsedHashOf(url, parsed),
    parsed,
  };
}

function makeScriptElement(relSrc) {
  const attrs = { type: 'module', src: relSrc };
  return {
    nodeType: 1,
    tagName: 'SCRIPT',
    _tagLower: 'script',
    textContent: '',
    childNodes: [],
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    hasAttribute: (name) => (name in attrs),
    dispatchEvent: () => true,
  };
}

async function runRunnerModule(mod, scenario, { prescriptsPayloadObj } = {}) {
  const el = makeScriptElement(scenario.scriptSrc);
  const doc = {
    nodeType: 9,
    childNodes: [el],
    documentElement: { nodeType: 1, tagName: 'HTML', childNodes: [el] },
    readyState: 'loading',
    dispatchEvent: () => true,
  };
  const win = {};
  const context = vm.createContext(win);
  const runScripts = mod.createScriptRunner({
    doc,
    window: win,
    getHref: () => PAGE_BASE,
    dispatchWindowEvent: () => true,
    dispatchWindowBubbled: () => true,
    dispatchDocumentEvent: () => true,
    reportError: (err) => ({ code: err && err.code, message: err && err.message }),
  });
  const evalCalls = [];
  const loadedUrls = [];
  let sidecarFetchCalls = 0;
  const payloadObj = prescriptsPayloadObj || { version: 1, entries: cloneJs(scenario.entries) };

  const summary = await runScripts({
    evaluator: (code, _win, meta) => {
      evalCalls.push({
        codeLength: code.length,
        codeHash: fnv1a32Ref(code),
        hasSidecarMarker: code.includes('__unrollSidecarHit'),
        moduleUrl: meta && meta.moduleUrl,
        kind: meta && meta.kind,
        type: meta && meta.type,
        importCount: meta && meta.imports ? meta.imports.length : 0,
        exportNames: meta && meta.exportNames ? Array.from(meta.exportNames) : [],
      });
      return vm.runInContext(code, context, { filename: meta && meta.moduleUrl });
    },
    loadBytes: (url) => {
      loadedUrls.push(url);
      if (!Object.prototype.hasOwnProperty.call(scenario.files, url)) {
        return Promise.reject(new Error(`missing fixture ${url}`));
      }
      return scenario.files[url];
    },
    prescriptsFetch: async () => {
      sidecarFetchCalls += 1;
      return { ok: true, status: 200, json: async () => payloadObj };
    },
  });

  return {
    summary: {
      executed: summary.executed,
      failed: summary.failed,
      skipped: summary.skipped,
      stopped: summary.stopped,
      errors: summary.errors,
      entries: summary.entries,
    },
    evalCalls,
    loadedUrls,
    sidecarFetchCalls,
    readyState: doc.readyState,
    flags: {
      sidecarMarker: win.__unrollSidecarHit === undefined ? null : String(win.__unrollSidecarHit),
      ranFromSource: win.__ranFromSource || 0,
    },
  };
}

function buildSidecarScenario(asciiLen, extraTail = '') {
  const rootSource = [
    'export const value = 21 * 2;',
    'globalThis.__executedValue = value;',
    '',
  ].join('\n');
  const url = `${BUILD_ORIGIN}/alpha/game/src/main.js`;
  const runtimeUrl = `${PAGE_BASE}src/main.js`;
  const parsed = transformModuleSource(rootSource, { url, allowDynamicImport: true });
  parsed.code += `\n;globalThis.__unrollSidecarHit = ${JSON.stringify('unroll-sidecar-hit')};`;
  parsed.code += `\n;/*${repeatToLength('Zx9QwertyuiopAsdfghjklMnbvcxz0123456789', asciiLen)}${extraTail}*/\n`;
  const entry = makeEntry(rootSource, url, parsed);
  return {
    scriptSrc: './src/main.js',
    runtimeUrl,
    entry,
    entries: [entry],
    files: { [runtimeUrl]: rootSource },
  };
}

test('export surface, fn.length, LF hygiene, size and fixed 40-hex BASE_SHA', () => {
  const baselineExports = Object.keys(baselineModule).sort();
  const currentExports = Object.keys(currentModule).sort();
  assert.deepStrictEqual(currentExports, baselineExports);
  for (const name of baselineExports) {
    if (typeof baselineModule[name] === 'function') {
      assert.equal(typeof currentModule[name], 'function', `export ${name} stays a function`);
      assert.equal(currentModule[name].length, baselineModule[name].length, `fn.length unchanged for ${name}`);
    }
  }
  assert.ok(!currentExports.includes('prescriptsFnv1a32'), 'prescriptsFnv1a32 remains private');
  assert.ok(!currentExports.includes('prescriptsFnvRange'), 'prescriptsFnvRange remains private');
  assert.ok(!currentExports.includes('prescriptsJsonFnv1a32Stream'), 'stream hash remains private');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(currentSourceText.includes('\r'), false, 'scripts.mjs uses pure LF');
  assert.equal(/from\s+['"]node:/.test(currentSourceText), false, 'scripts.mjs has zero node: imports');
  const thisTestPath = fileURLToPath(import.meta.url);
  assert.ok(statSync(thisTestPath).size > 1000, 'test file is non-trivial (>1000B)');
  assert.equal(readFileSync(thisTestPath, 'utf8').includes('\r'), false, 'test file uses pure LF');
});

test('private prescriptsFnv1a32 8x-unrolled hash matches BASE_SHA and scalar FNV bit-for-bit', () => {
  const { strings } = buildCorpus();
  assert.ok(strings.length >= 90);
  for (const text of strings) {
    const cur = currentPrivate.__fnv1a32(text);
    const base = baselinePrivate.__fnv1a32(text);
    assert.equal(cur, base, `prescriptsFnv1a32 matches BASE_SHA for length ${text.length}`);
    assert.equal(cur, fnv1a32Ref(text), `prescriptsFnv1a32 matches scalar FNV for length ${text.length}`);
  }
});

test('streaming prescriptsJsonFnv1a32Stream matches BASE_SHA and JSON.stringify FNV bit-for-bit', () => {
  const { jsonValues } = buildCorpus();
  jsonValues.push(buildSidecarScenario(200001).entry.parsed);
  jsonValues.push(buildSidecarScenario(200000, '"\\\n中😀\ud800'.repeat(11)).entry.parsed);

  for (const value of jsonValues) {
    const cur = currentPrivate.__jsonFnv1a32Stream(value);
    const base = baselinePrivate.__jsonFnv1a32Stream(value);
    assert.equal(cur, base, 'stream hash matches BASE_SHA bit-for-bit');
    const jsonText = JSON.stringify(value) === undefined ? 'null' : JSON.stringify(value);
    assert.equal(cur, fnv1a32Ref(jsonText), 'stream hash equals FNV-1a of JSON.stringify bytes');
  }
});

test('200KB ASCII strings and sidecar hit/miss outcomes match baseline (timing printed, never asserted)', async () => {
  const longStrings = [
    LONG_ASCII_200K,
    LONG_ASCII_200K.slice(0, 199999),
    `${LONG_ASCII_200K}x`,
    `${LONG_ASCII_200K.slice(0, 99999)}中${LONG_ASCII_200K.slice(100000)}`,
  ];
  for (const s of longStrings) {
    const t0 = performance.now();
    const cur = currentPrivate.__fnv1a32(s);
    const curMs = performance.now() - t0;
    const t1 = performance.now();
    const base = baselinePrivate.__fnv1a32(s);
    const baseMs = performance.now() - t1;
    assert.equal(cur, base);
    assert.equal(cur, fnv1a32Ref(s));
    console.log(`[sidecar-fnv-unroll-opt] FNV ${s.length} chars: unrolled=${curMs.toFixed(2)}ms baseline=${baseMs.toFixed(2)}ms hash=0x${cur.toString(16)}`);
  }

  for (const extraTail of ['', '"\\\n中😀\ud800'.repeat(13)]) {
    const scenario = buildSidecarScenario(200000 + extraTail.length, extraTail);
    scenario.entries[0].parsedHash = parsedHashOf(scenario.entry.url, scenario.entry.parsed);

    const baseHit = await runRunnerModule(baselineModule, scenario, {
      prescriptsPayloadObj: { version: 1, entries: cloneJs(scenario.entries) },
    });
    const curHit = await runRunnerModule(currentModule, scenario, {
      prescriptsPayloadObj: { version: 1, entries: cloneJs(scenario.entries) },
    });
    assert.equal(baseHit.flags.sidecarMarker, 'unroll-sidecar-hit', 'baseline hits the fixture sidecar');
    assert.deepStrictEqual(curHit, baseHit, 'sidecar hit summary, evals and flags match BASE_SHA');
    assert.deepStrictEqual(curHit.evalCalls, baseHit.evalCalls);
    assert.ok(curHit.evalCalls.some((c) => c.hasSidecarMarker), 'evaluator received sidecar parsed.code');

    const tampered = { version: 1, entries: cloneJs(scenario.entries) };
    tampered.entries[0].parsed.code = tampered.entries[0].parsed.code.replace('/*', '/*TAMPER');
    const baseMiss = await runRunnerModule(baselineModule, scenario, { prescriptsPayloadObj: tampered });
    const curMiss = await runRunnerModule(currentModule, scenario, { prescriptsPayloadObj: cloneJs(tampered) });
    assert.equal(baseMiss.flags.sidecarMarker, null, 'tampered parsedHash falls back to source');
    assert.equal(curMiss.flags.ranFromSource, 0);
    assert.ok(curMiss.evalCalls.some((c) => !c.hasSidecarMarker), 'fallback evaluates original source without sidecar marker');
    assert.deepStrictEqual(curMiss, baseMiss, 'sidecar miss and source fallback match BASE_SHA');
  }
});

test('instrumentation proves ~8x loop-iteration reduction and non-wallclock teeth', () => {
  for (const len of [64, 512, 8192, 65536]) {
    const text = repeatToLength('0123456789abcdefABCDEFGHij', len + 5);
    globalThis.__fnvStats = null;
    baselineInstrumented.__fnv1a32(text);
    const baselineMain = globalThis.__fnvStats.main;

    globalThis.__fnvStats = null;
    currentInstrumented.__fnv1a32(text);
    const unrolledMain = globalThis.__fnvStats.main;
    const unrolledTail = globalThis.__fnvStats.tail;
    assert.equal(baselineMain, text.length);
    assert.equal(unrolledTail, text.length % 8, `tail loop runs exactly ${text.length % 8} times for length ${text.length}`);
    assert.equal(unrolledMain, Math.floor(text.length / 8));
    assert.ok(unrolledMain * 8 <= baselineMain, `main loop iterations drop ~8x (${unrolledMain} vs ${baselineMain})`);

    globalThis.__rangeStats = { main: 0, tail: 0 };
    currentInstrumented.__jsonFnv1a32Stream([LONG_ASCII_200K.slice(0, len)]);
    assert.ok(globalThis.__rangeStats.main >= (len / 8) - 8, `prescriptsFnvRange uses 8x loop (${globalThis.__rangeStats.main} main iterations)`);
    assert.ok(globalThis.__rangeStats.tail <= globalThis.__rangeStats.main * 7 + 7, 'range tail stays bounded');
  }
  delete globalThis.__fnvStats;
  delete globalThis.__rangeStats;
});

test('mutation negative controls: corrupted prime, swapped unroll order, and dropped tail diverge', async () => {
  const scenario = buildSidecarScenario(131072);
  scenario.entries[0].parsedHash = parsedHashOf(scenario.entry.url, scenario.entry.parsed);
  const cleanPayload = { version: 1, entries: cloneJs(scenario.entries) };

  const primeMutantMod = await toDataModule(currentSourceText.replace(
    'hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);',
    'hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000194);',
  ));
  const rangePrimeMutantPriv = await loadPrivateMutant(
    (src) => src.replace(
      'hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);',
      'hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000194);',
    ),
    'range-prime-corruption',
  );
  const fnPrimeMutantPriv = await loadPrivateMutant(
    (src) => src.replace(
      'hash ^= text.charCodeAt(i);\n    hash = Math.imul(hash, 0x01000193);',
      'hash ^= text.charCodeAt(i);\n    hash = Math.imul(hash, 0x01000194);',
    ),
    'fnv1a-prime-corruption',
  );
  const orderMutantPriv = await loadPrivateMutant(
    (src) => src.replace(
      'hash ^= text.charCodeAt(i);\n    hash = Math.imul(hash, 0x01000193);\n    hash ^= text.charCodeAt(i + 1);',
      'hash ^= text.charCodeAt(i + 1);\n    hash = Math.imul(hash, 0x01000193);\n    hash ^= text.charCodeAt(i);',
    ),
    'swapped-unroll-order',
  );
  const tailDropPriv = await loadPrivateMutant(
    (src) => src.replace(
      'for (; i < len; i += 1) {\n    hash ^= text.charCodeAt(i);',
      'for (; false && i < len; i += 1) {\n    hash ^= text.charCodeAt(i);',
    ),
    'dropped-tail',
  );

  const sample = repeatToLength('0123456789abcdefghijklmnopqrstuvwxyz', 4099);
  assert.equal(currentPrivate.__fnv1a32(sample), baselinePrivate.__fnv1a32(sample));
  assert.notEqual(fnPrimeMutantPriv.__fnv1a32(sample), baselinePrivate.__fnv1a32(sample), 'prescriptsFnv1a32 prime mutant changes FNV hash');
  assert.notEqual(rangePrimeMutantPriv.__jsonFnv1a32Stream([sample]), baselinePrivate.__jsonFnv1a32Stream([sample]), 'range prime mutant changes stream hash');
  assert.notEqual(orderMutantPriv.__fnv1a32(sample), baselinePrivate.__fnv1a32(sample), 'swapped unroll pair changes FNV hash');
  assert.notEqual(tailDropPriv.__fnv1a32(sample), baselinePrivate.__fnv1a32(sample), 'dropped tail changes non-multiple-of-8 hash');
  assert.equal(tailDropPriv.__fnv1a32(sample.slice(0, 4096)), baselinePrivate.__fnv1a32(sample.slice(0, 4096)), 'dropped tail only affects remainders');

  for (const [label, mutantMod] of [['prime', primeMutantMod]]) {
    const mutantRun = await runRunnerModule(mutantMod, scenario, { prescriptsPayloadObj: cloneJs(cleanPayload) });
    const cleanRun = await runRunnerModule(currentModule, scenario, { prescriptsPayloadObj: cloneJs(cleanPayload) });
    assert.equal(mutantRun.flags.sidecarMarker, null, `${label} mutant must reject valid parsedHash`);
    assert.equal(cleanRun.flags.sidecarMarker, 'unroll-sidecar-hit');
    assert.throws(() => assert.deepStrictEqual(mutantRun, cleanRun), assert.AssertionError,
      'baseline parity assertion catches FNV prime corruption');
  }
});
