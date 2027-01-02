import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import * as currentModule from '../../src/air-webhost/scripts.mjs';
import { transformModuleSource } from '../../src/air-webhost/modules.mjs';

const BASE_SHA = 'f0de0f5b400dc4c7ca6e61c2d49ce8812af4d413';
const SOURCE_REL = 'src/air-webhost/scripts.mjs';
const PAGE_BASE = 'https://deploy.example.com/audit/alpha/game/';
const BUILD_ORIGIN = 'http://audit.local';
const SPY_BIG_THRESHOLD = 100000;

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const currentSourceText = readFileSync(resolve(repoRoot, SOURCE_REL), 'utf8');

function toDataModule(sourceText) {
  return import(`data:text/javascript;base64,${Buffer.from(sourceText, 'utf8').toString('base64')}`);
}

const baselineSourceText = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
}).replace(/from '(\.[^']+)'/g, (_, rel) => `from '${pathToFileURL(resolve(repoRoot, 'src/air-webhost', rel)).href}'`);

const baselineModule = await toDataModule(baselineSourceText);

async function loadMutantModule(mutateSource, label) {
  const mutated = mutateSource(currentSourceText);
  assert.notEqual(mutated, currentSourceText, `mutant ${label} must change scripts.mjs source`);
  const rewritten = mutated.replace(/from '(\.[^']+)'/g, (_, rel) => `from '${pathToFileURL(resolve(repoRoot, 'src/air-webhost', rel)).href}'`);
  return toDataModule(rewritten);
}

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
  for (const key of Object.keys(value)) {
    out[key] = cloneJs(value[key], seen);
  }
  return out;
}

function makeAsciiPad(length, seedText) {
  let out = '';
  while (out.length < length) out += seedText;
  return out.slice(0, length);
}

function makeExtraMeta() {
  const mixedKeys = {
    zeta: 'last',
    10: 'ten',
    beta: 'second-inserted',
    2: 'two',
    '01': 'leading-zero-string-key',
    0: 'zero',
    4294967294: 'max-array-index',
    4294967295: 'above-array-index',
    alpha: 'first-alpha-inserted-late',
    '-1': 'negative-key',
    '1.5': 'fraction-key',
  };
  const sparse = new Array(5);
  sparse[2] = 'only-index-2';
  sparse[4] = undefined;
  const nested = {
    level1: [
      { level2: [{ level3: [{ level4: ['deep', { level5: ['x', { level6: 'bottom' }] }] }] }] },
      null,
      true,
      false,
    ],
    keysWithEscapes: {
      'quote"key': '"',
      'slash\\key': '\\',
      'newline\nkey': '\n',
      'nul\u0000key': '\u0000',
      '中文😀key': '中文😀',
    },
  };
  const ascii100k = makeAsciiPad(102400, 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
  return {
    mixedKeys,
    specialString: 'quote:" backslash:\\ lf:\n cr:\r tab:\t bs:\b ff:\f nul:\u0000 c1:\u0001 c7:\u0007 vt:\u000b us:\u001f del:\u007f ls:\u2028 ps:\u2029 cn:中文测试 emoji:😀🚀🌟 loneHigh:\ud800 loneLow:\udfff pair:\ud83d\ude00',
    keyEscapesObj: nested.keysWithEscapes,
    numbers: [0, -0, 1.25, -1e-7, 1e21, 1e-7, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER],
    omitMe: undefined,
    listWithOmit: [undefined, null, 'ok', () => 'fn-in-array'],
    fnProp: () => 'fn-in-object',
    sparse,
    nested,
    ascii100k,
  };
}

function makeEntry({ source, url, mutate = null, asciiInCodeLength = 0 }) {
  const parsed = transformModuleSource(source, { url, allowDynamicImport: true });
  if (asciiInCodeLength > 0) {
    parsed.code += `\n/*${makeAsciiPad(asciiInCodeLength, '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ')}*/\n`;
  }
  if (mutate) mutate(parsed);
  return {
    url,
    path: new URL(url).pathname,
    rel: relFromUrl(url),
    sourceHash: fnv1a32(source),
    sourceLength: source.length,
    byteLength: Buffer.byteLength(source, 'utf8'),
    allowDynamicImport: true,
    parsedHash: parsedHashOf(url, parsed),
    parsed,
  };
}

function buildRichScenario({ asciiInCodeLength = 60000, extraMetaOnEntry = true } = {}) {
  const depAUrl = `${PAGE_BASE}src/dep-a.js`;
  const depBUrl = `${PAGE_BASE}src/dep-b.js`;
  const rootBuildUrl = `${BUILD_ORIGIN}/alpha/game/src/rich.js`;
  const rootRuntimeUrl = `${PAGE_BASE}src/rich.js`;

  const depASource = 'export const alpha = 41;\nexport const beta = "beta-text";\n';
  const depBSource = 'export const gamma = 8;\n';
  const rootSource = [
    'import { alpha as la } from "./dep-a.js";',
    'import * as ns from "./dep-a.js";',
    'import { gamma as g2 } from "./dep-b.js";',
    'export { alpha as renamedAlpha } from "./dep-a.js";',
    'export const localOne = la + g2;',
    'globalThis.__ranFromSource = (globalThis.__ranFromSource || 0) + 1;',
    '',
  ].join('\n');

  const rootParsed = transformModuleSource(rootSource, { url: rootBuildUrl, allowDynamicImport: true });
  rootParsed.code += `\n;globalThis.__sidecarMarker = ${JSON.stringify('rich-sidecar-hit')};`;
  if (asciiInCodeLength > 0) {
    rootParsed.code += `\n/*${makeAsciiPad(asciiInCodeLength, 'Zx9QwertyuiopAsdfghjklMnbvcxz0123456789')}*/\n`;
  }
  if (extraMetaOnEntry) {
    const meta = makeExtraMeta();
    rootParsed.imports[0].extraMeta = meta;
    rootParsed.dependencies[0].extraMeta = { mirror: meta.nested, asciiLeaf: meta.ascii100k };
    rootParsed.localExports[0].extraMeta = { tags: ['a"b', 'c\\d', 'line\nnext', 'tab\there', '\u0000zero', '中文', '😀'], count: 3 };
    rootParsed.exportSpecs[0].extraMeta = { specNote: { '0': 'zero-key', b: [1, { '2': 'two', '1': 'one', k: 'v' }] } };
  }
  const rootEntry = {
    url: rootBuildUrl,
    path: new URL(rootBuildUrl).pathname,
    rel: 'src/rich.js',
    sourceHash: fnv1a32(rootSource),
    sourceLength: rootSource.length,
    byteLength: Buffer.byteLength(rootSource, 'utf8'),
    allowDynamicImport: true,
    parsedHash: parsedHashOf(rootBuildUrl, rootParsed),
    parsed: rootParsed,
  };

  const depAEntry = makeEntry({ source: depASource, url: `${BUILD_ORIGIN}/alpha/game/src/dep-a.js` });
  depAEntry.parsed.code += '\n;globalThis.__depASidecar = true;';
  depAEntry.parsedHash = parsedHashOf(depAEntry.url, depAEntry.parsed);

  const depBEntry = makeEntry({ source: depBSource, url: `${BUILD_ORIGIN}/alpha/game/src/dep-b.js` });
  depBEntry.parsed.code += '\n;globalThis.__depBSidecar = true;';
  depBEntry.parsedHash = parsedHashOf(depBEntry.url, depBEntry.parsed);

  const entries = [rootEntry, depAEntry, depBEntry];
  const files = {
    [rootRuntimeUrl]: rootSource,
    [depAUrl]: depASource,
    [depBUrl]: depBSource,
  };
  return { entries, files, scriptSrc: './src/rich.js', rootRuntimeUrl };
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
    hasAttribute: (name) => name in attrs,
    dispatchEvent: () => true,
  };
}

async function runRunnerModule(mod, scenario, { payloadEntries, prescriptsPayloadObj } = {}) {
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
  const payloadObj = prescriptsPayloadObj || { version: 1, entries: payloadEntries || scenario.entries };

  const summary = await runScripts({
    evaluator: (code, _win, meta) => {
      evalCalls.push({
        code,
        moduleUrl: meta && meta.moduleUrl,
        kind: meta && meta.kind,
        type: meta && meta.type,
        moduleRole: meta && meta.moduleRole,
        imports: meta && meta.imports ? meta.imports.map((imp) => ({ ...imp })) : [],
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
      sidecarMarker: win.__sidecarMarker === undefined ? null : String(win.__sidecarMarker),
      depASidecar: win.__depASidecar === true,
      depBSidecar: win.__depBSidecar === true,
      ranFromSource: win.__ranFromSource || 0,
    },
  };
}

async function withJsonStringifySpy(fn) {
  const original = JSON.stringify;
  const stats = { calls: 0, bigCalls: 0, bigChars: 0, totalChars: 0 };
  JSON.stringify = function countedJsonStringify(value, ...rest) {
    const out = original.call(JSON, value, ...rest);
    stats.calls += 1;
    if (typeof out === 'string') {
      stats.totalChars += out.length;
      if (out.length >= SPY_BIG_THRESHOLD) {
        stats.bigCalls += 1;
        stats.bigChars += out.length;
      }
    }
    return out;
  };
  try {
    const value = await fn(stats);
    return { value, stats: { ...stats } };
  } finally {
    JSON.stringify = original;
  }
}

function assertSpyStreamingSavings(actualStats, baselineStats) {
  assert.ok(baselineStats.bigCalls >= 1, `baseline must stringify big parsed arrays (got ${baselineStats.bigCalls})`);
  assert.ok(baselineStats.bigChars >= SPY_BIG_THRESHOLD);
  assert.equal(actualStats.bigCalls, 0, `streaming path must allocate zero big JSON strings (got ${actualStats.bigCalls})`);
  assert.equal(actualStats.bigChars, 0, 'streaming path must stringify zero big characters');
  assert.ok(actualStats.calls < baselineStats.calls,
    `streaming path JSON.stringify calls (${actualStats.calls}) must be strictly less than baseline (${baselineStats.calls})`);
  assert.ok(actualStats.totalChars * 2 < baselineStats.totalChars,
    `total stringified chars must drop by >50% (got ${actualStats.totalChars} vs ${baselineStats.totalChars})`);
}

test('scripts.mjs export surface, function arities, and LF formatting match fixed baseline', () => {
  const baselineExports = Object.keys(baselineModule).sort();
  const currentExports = Object.keys(currentModule).sort();
  assert.deepStrictEqual(currentExports, baselineExports);
  for (const name of baselineExports) {
    if (typeof baselineModule[name] === 'function') {
      assert.equal(typeof currentModule[name], 'function', `export ${name} stays a function`);
      assert.equal(currentModule[name].length, baselineModule[name].length, `fn.length unchanged for ${name}`);
    }
  }
  assert.equal(currentSourceText.includes('\r'), false, 'scripts.mjs uses pure LF');
  const thisTestPath = fileURLToPath(import.meta.url);
  assert.ok(statSync(thisTestPath).size > 1000, 'test file is non-trivial (>1000B)');
  assert.equal(readFileSync(thisTestPath, 'utf8').includes('\r'), false, 'test file uses pure LF');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
});

test('sidecar hit parity on nested arrays/objects, mixed integer keys, escapes, unicode and 100KB leaves', async () => {
  const scenario = buildRichScenario();
  const baseOutcome = await runRunnerModule(baselineModule, scenario, { payloadEntries: cloneJs(scenario.entries) });
  assert.equal(baseOutcome.summary.failed, 0, JSON.stringify(baseOutcome.summary.errors));
  assert.equal(baseOutcome.flags.sidecarMarker, 'rich-sidecar-hit', 'baseline must accept the fixture sidecar');
  assert.equal(baseOutcome.flags.ranFromSource, 1);
  assert.equal(baseOutcome.flags.depASidecar, true);
  assert.equal(baseOutcome.flags.depBSidecar, true);

  const curOutcome = await runRunnerModule(currentModule, scenario, { payloadEntries: cloneJs(scenario.entries) });
  assert.deepStrictEqual(curOutcome, baseOutcome, 'hit result, evaluated AST code/fields and summary match baseline');
  const rootEval = curOutcome.evalCalls.find((c) => c.moduleUrl === scenario.rootRuntimeUrl);
  assert.ok(rootEval && rootEval.code.includes('__sidecarMarker'), 'evaluator received sidecar parsed.code');
  assert.deepStrictEqual(curOutcome.evalCalls, baseOutcome.evalCalls);

  // Integer-index keys enumerate in ascending numeric order regardless of insertion order,
  // so re-inserting '10' before '2' without updating parsedHash must still match identically.
  const intOrderScenario = buildRichScenario({ asciiInCodeLength: 102400, extraMetaOnEntry: false });
  const parsed = intOrderScenario.entries[0].parsed;
  parsed.imports[0].extraMeta = { '10': 'ten', '2': 'two', b: 1, a: 2 };
  intOrderScenario.entries[0].parsedHash = parsedHashOf(intOrderScenario.entries[0].url, parsed);
  const reorderedMeta = { b: 1, a: 2, 2: 'two', 10: 'ten' };
  assert.deepStrictEqual(Object.keys(reorderedMeta), Object.keys(parsed.imports[0].extraMeta));
  parsed.imports[0].extraMeta = reorderedMeta;

  const baseInt = await runRunnerModule(baselineModule, intOrderScenario, { payloadEntries: cloneJs(intOrderScenario.entries) });
  const curInt = await runRunnerModule(currentModule, intOrderScenario, { payloadEntries: cloneJs(intOrderScenario.entries) });
  assert.equal(baseInt.flags.sidecarMarker, 'rich-sidecar-hit');
  assert.deepStrictEqual(curInt, baseInt);

  // Plain JSON-parsed sidecar payload (classic network JSON) parity as well.
  const jsonPayload = JSON.parse(JSON.stringify({ version: 1, entries: scenario.entries.map((e) => {
    const clean = { ...e, parsed: { ...e.parsed } };
    return JSON.parse(JSON.stringify(clean));
  }) }));
  const baseJson = await runRunnerModule(baselineModule, scenario, { prescriptsPayloadObj: jsonPayload });
  const curJson = await runRunnerModule(currentModule, scenario, { prescriptsPayloadObj: cloneJs(jsonPayload) });
  assert.equal(baseJson.flags.sidecarMarker, 'rich-sidecar-hit');
  assert.deepStrictEqual(curJson, baseJson);
});

test('tampered deep string, swapped key order and code edits reject identically to baseline (incl. warm cache)', async () => {
  // Mutation 1: warm WeakMap cache first, then change one deep string character without touching code length.
  const scenario1 = buildRichScenario();
  const shared1 = { version: 1, entries: scenario1.entries };
  const warmBase = await runRunnerModule(baselineModule, scenario1, { prescriptsPayloadObj: shared1 });
  const warmCur = await runRunnerModule(currentModule, scenario1, { prescriptsPayloadObj: shared1 });
  assert.equal(warmBase.flags.sidecarMarker, 'rich-sidecar-hit');
  assert.deepStrictEqual(warmCur, warmBase);

  const asciiStr = scenario1.entries[0].parsed.imports[0].extraMeta.ascii100k;
  const replacement = asciiStr.charAt(51234) === 'A' ? 'B' : 'A';
  scenario1.entries[0].parsed.imports[0].extraMeta.ascii100k =
    `${asciiStr.slice(0, 51234)}${replacement}${asciiStr.slice(51235)}`;

  const tamperBase1 = await runRunnerModule(baselineModule, scenario1, { prescriptsPayloadObj: shared1 });
  const tamperCur1 = await runRunnerModule(currentModule, scenario1, { prescriptsPayloadObj: shared1 });
  assert.equal(tamperBase1.flags.sidecarMarker, null, 'baseline rejects deep 1-char metadata mutation');
  assert.deepStrictEqual(tamperCur1, tamperBase1);

  // Mutation 2: warm cache, then swap the relative insertion order of two non-integer keys.
  const scenario2 = buildRichScenario();
  const shared2 = { version: 1, entries: scenario2.entries };
  const warm2Base = await runRunnerModule(baselineModule, scenario2, { prescriptsPayloadObj: shared2 });
  const warm2Cur = await runRunnerModule(currentModule, scenario2, { prescriptsPayloadObj: shared2 });
  assert.equal(warm2Base.flags.sidecarMarker, 'rich-sidecar-hit');
  assert.deepStrictEqual(warm2Cur, warm2Base);

  const origMixed = scenario2.entries[0].parsed.imports[0].extraMeta.mixedKeys;
  const swappedMixed = { beta: origMixed.beta };
  for (const k of Object.keys(origMixed)) {
    if (k !== 'beta') swappedMixed[k] = origMixed[k];
  }
  assert.notEqual(Object.keys(swappedMixed).join(','), Object.keys(origMixed).join(','));
  assert.equal(JSON.stringify(swappedMixed).length, JSON.stringify(origMixed).length);
  scenario2.entries[0].parsed.imports[0].extraMeta.mixedKeys = swappedMixed;

  const tamperBase2 = await runRunnerModule(baselineModule, scenario2, { prescriptsPayloadObj: shared2 });
  const tamperCur2 = await runRunnerModule(currentModule, scenario2, { prescriptsPayloadObj: shared2 });
  assert.equal(tamperBase2.flags.sidecarMarker, null, 'baseline rejects key-order-only tamper');
  assert.deepStrictEqual(tamperCur2, tamperBase2);

  // Mutation 3: cold cache, fresh sidecar payload with a 1-char code edit after parsedHash was computed.
  const scenario3 = buildRichScenario();
  scenario3.entries[0].parsed.code = scenario3.entries[0].parsed.code.replace('__sidecarMarker', '__sidecarMarkeR');
  const base3 = await runRunnerModule(baselineModule, scenario3, { payloadEntries: cloneJs(scenario3.entries) });
  const cur3 = await runRunnerModule(currentModule, scenario3, { payloadEntries: cloneJs(scenario3.entries) });
  assert.equal(base3.flags.sidecarMarker, null);
  assert.deepStrictEqual(cur3, base3);
});

test('streaming hash eliminates full JSON.stringify allocation of large parsed.code (with spy teeth)', async () => {
  const scenario = buildRichScenario({ asciiInCodeLength: 800000, extraMetaOnEntry: true });
  // Keep signature metadata small so signature JSON stays well below SPY_BIG_THRESHOLD.
  scenario.entries[0].parsed.imports[0].extraMeta = { note: 'small-meta' };
  scenario.entries[0].parsed.dependencies[0].extraMeta = { note: 'small-dep-meta' };
  scenario.entries[0].parsedHash = parsedHashOf(scenario.entries[0].url, scenario.entries[0].parsed);
  assert.ok(scenario.entries[0].parsed.code.length > 800000, 'fixture carries >800KB parsed.code');

  const baseRun = await withJsonStringifySpy(async () => runRunnerModule(baselineModule, scenario, {
    payloadEntries: cloneJs(scenario.entries),
  }));
  assert.equal(baseRun.value.flags.sidecarMarker, 'rich-sidecar-hit', 'baseline sidecar hit under spy');
  assert.ok(baseRun.stats.bigCalls >= 1);
  assert.ok(baseRun.stats.bigChars >= 800000);

  const curRun = await withJsonStringifySpy(async () => runRunnerModule(currentModule, scenario, {
    payloadEntries: cloneJs(scenario.entries),
  }));
  assert.deepStrictEqual(curRun.value, baseRun.value, 'spy run result matches baseline exactly');
  assertSpyStreamingSavings(curRun.stats, baseRun.stats);
});

test('mutation negative controls: non-streaming revert fails spy teeth and corrupted FNV fails parity', async () => {
  const scenario = buildRichScenario({ asciiInCodeLength: 800000, extraMetaOnEntry: false });
  scenario.entries[0].parsed.imports[0].extraMeta = undefined;
  scenario.entries[0].parsedHash = parsedHashOf(scenario.entries[0].url, scenario.entries[0].parsed);

  // Mutant A: revert the streaming hash call back to full JSON.stringify + FNV.
  const revertMutant = await loadMutantModule(
    (src) => src.replace(
      'const hash = prescriptsJsonFnv1a32Stream([\n    moduleUrl,\n    code,\n    parsed.imports,\n    parsed.dependencies,\n    parsed.localExports,\n    parsed.exportSpecs,\n    parsed.staticExportNames,\n    parsed.passthrough,\n  ]);',
      'const hash = prescriptsFnv1a32(JSON.stringify([\n    moduleUrl,\n    code,\n    parsed.imports,\n    parsed.dependencies,\n    parsed.localExports,\n    parsed.exportSpecs,\n    parsed.staticExportNames,\n    parsed.passthrough,\n  ]));',
    ),
    'non-streaming-revert',
  );
  const revertRun = await withJsonStringifySpy(async () => runRunnerModule(revertMutant, scenario, {
    payloadEntries: cloneJs(scenario.entries),
  }));
  const baseRun = await withJsonStringifySpy(async () => runRunnerModule(baselineModule, scenario, {
    payloadEntries: cloneJs(scenario.entries),
  }));
  assert.deepStrictEqual(revertRun.value, baseRun.value, 'revert mutant preserves hash value parity');
  assert.throws(() => assertSpyStreamingSavings(revertRun.stats, baseRun.stats), assert.AssertionError,
    'spy teeth must reject the non-streaming revert mutant');

  // Mutant B: corrupt FNV prime in the streaming range accumulator by 1 so hashed values diverge.
  const fnvMutant = await loadMutantModule(
    (src) => src.replace('hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);', 'hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000194);'),
    'fnv-prime-corruption',
  );
  const mutantOutcome = await runRunnerModule(fnvMutant, scenario, { payloadEntries: cloneJs(scenario.entries) });
  const cleanCur = await runRunnerModule(currentModule, scenario, { payloadEntries: cloneJs(scenario.entries) });
  assert.equal(mutantOutcome.flags.sidecarMarker, null, 'FNV mutant fails valid parsedHash and falls back to source');
  assert.equal(cleanCur.flags.sidecarMarker, 'rich-sidecar-hit');
  assert.throws(() => assert.deepStrictEqual(mutantOutcome, cleanCur), assert.AssertionError,
    'baseline parity assertion must catch a broken streaming FNV accumulator');
});
