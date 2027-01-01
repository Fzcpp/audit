import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VOID_TAGS, RAWTEXT_TAGS, RCDATA_TAGS, VOID_ELEMENTS, RAWTEXT_ELEMENTS } from '../../src/air-vnode/nodes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', '..', 'src', 'air-vnode');
const contractDir = join(here, '..', '..', 'src', 'air-contracts');

function srcFiles() {
  return readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
}
function readAll() {
  return srcFiles().map((f) => ({ name: f, text: readFileSync(join(srcDir, f), 'utf8').replace(/\r\n?/g, '\n') }));
}

test('runtime sources have no node: imports, no DOM globals, no dynamic codegen', () => {
  const files = readAll();
  assert.ok(files.length >= 7, `expected >=7 source files, got ${files.length}`);
  // 先剥离注释与字符串字面量，避免 './document.mjs'、注释里的「document._layoutProvider」
  // 这类正当文本被误判为裸全局引用。
  const stripNoise = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
  const forbiddenPatterns = [
    /from\s+['"]node:/,
    /import\s*\(\s*['"]node:/,
    /\beval\s*\(/,
    /new\s+Function\s*\(/,
    /(?<![\w$.])window\s*[.[]/,
    /(?<![\w$.])document\s*[.[]/,
    /\bHTMLElement\b/,
    /getComputedStyle/,
    // M924：文档面 elementFromPoint/elementsFromPoint 是本层自有 API 定义
    // （VirtualDocument 方法），不是宿主全局引用。仍禁止裸全局形态的
    // `document.elementFromPoint` 调用（无 this 前缀自由标识符）。
    /(?<![\w$.])document\s*\.\s*elementFromPoint/,
    /MutationObserver/,
    /customElements/,
    /(?<![\w$.])requestAnimationFrame\s*\(/,
    /(?<![\w$.])performance\s*[.[]/,
    /(?<![\w$.])navigator\s*[.[]/,
    /(?<![\w$.])AbortController\b/,
    /(?<![\w$.])AbortSignal\b/,
  ];
  for (const { name, text } of files) {
    // import 语句里指向 air-contracts 的相对路径是允许的；node: 导入一律禁止。
    const code = stripNoise(text);
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(code), false, `${name} must not match ${pat}`);
    }
    // 硬编码盘符字面量（形如 X:/ 或 X:\\）禁止。
    assert.equal(/[A-Za-z]:[/\\]/.test(text), false, `${name} must not contain a drive-letter literal`);
    // 相对路径只能指向 air-contracts 或同目录模块；M233 起 document.mjs 导入
    // air-input/hit-core-adapter.mjs（统一核心 air_hit_* 适配器），视口尺寸读取
    // 使用 ./helpers.mjs 的 readViewportSize。M274 起 air-vnode 的 hit-test.mjs
    // 测试 oracle re-export 已退役（唯一实现是 src/air-input/hit-test.mjs，
    // 仅测试使用），生产模块不得导入任何 hit-test oracle 模块。
    for (const m of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const p = m[1];
      const isHitCoreAdapterImport = name === 'document.mjs' && p === '../air-input/hit-core-adapter.mjs';
      const isQuerySelectorParserImport = name === 'query-core-adapter.mjs' && p === '../air-style/selector.mjs';
      const isHitTestOracleImport = p.includes('air-input/hit-test') || p === './hit-test.mjs';
      assert.equal(isHitTestOracleImport, false, `${name} must not import the test-only hit-test oracle (${p})`);
      assert.ok(p.startsWith('./') || p.startsWith('../air-contracts/') || isHitCoreAdapterImport || isQuerySelectorParserImport, `${name} has disallowed relative import ${p}`);
    }
  }
});

test('M274 retired hit-test oracle re-export is absent and no source imports it', () => {
  assert.equal(srcFiles().includes('hit-test.mjs'), false, 'src/air-vnode/hit-test.mjs must stay deleted');
  for (const { name, text } of readAll()) {
    assert.equal(/from\s+['"][^'"]*hit-test/.test(text), false, `${name} must not import the hit-test oracle`);
  }
});

test('no source file boots a browser or exits the process on import', () => {
  for (const { name, text } of readAll()) {
    assert.equal(/process\.exit/.test(text), false, `${name} must not call process exit`);
    assert.equal(/playwright/.test(text), false, `${name} must not reference playwright`);
  }
});

test('concrete air-vnode modules export the documented surface', async () => {
  const concrete = [
    '../../src/air-vnode/nodes.mjs',
    '../../src/air-vnode/document.mjs',
    '../../src/air-vnode/events.mjs',
    '../../src/air-vnode/query.mjs',
    '../../src/air-vnode/query-core-adapter.mjs',
    '../../src/air-vnode/vq1-encode.mjs',
    '../../src/air-vnode/html-parser.mjs',
    '../../src/air-vnode/html-builder.mjs',
    '../../src/air-vnode/serialize.mjs',
    '../../src/air-vnode/style.mjs',
    '../../src/air-vnode/waapi.mjs',
    '../../src/air-vnode/helpers.mjs',
    '../../src/air-contracts/vnode-contract.mjs',
    '../../src/air-contracts/abi.mjs',
  ];
  const loaded = new Map();
  const surface = new Map();
  for (const rel of concrete) {
    const m = await import(rel);
    loaded.set(rel, m);
    for (const key of Object.keys(m)) {
      if (!surface.has(key)) surface.set(key, []);
      surface.get(key).push(rel);
    }
  }
  for (const key of [
    'VNode', 'VElement', 'VText', 'VComment', 'VFragment',
    'VirtualDocument', 'createVirtualDocument', 'createDocument',
    'VEvent', 'Event',
    'parseHtmlFragment', 'buildDocumentFromHtml', 'decodeEntities',
    'serializeNode', 'DIRTY', 'mergeDirtyMask', 'NODE_FLAGS',
    'VOID_TAGS', 'RAWTEXT_TAGS', 'RCDATA_TAGS', 'VOID_ELEMENTS', 'RAWTEXT_ELEMENTS',
    'SelectorSyntaxError',
  ]) {
    assert.ok(surface.has(key), `missing export ${key}`);
  }
  for (const [key, owners] of surface) {
    if (owners.length < 2) continue;
    const first = loaded.get(owners[0])[key];
    for (const owner of owners.slice(1)) {
      assert.equal(loaded.get(owner)[key], first, `duplicate export ${key} must resolve to the same binding (${owners.join(', ')})`);
    }
  }
  const docMod = loaded.get('../../src/air-vnode/document.mjs');
  assert.equal(typeof docMod.createVirtualDocument, 'function');
  const d = docMod.createVirtualDocument();
  assert.equal(d.documentElement.tagName, 'HTML');
  assert.equal(d.head.tagName, 'HEAD');
  assert.equal(d.body.tagName, 'BODY');
  assert.equal(d.nodeType, 9);
});

test('concrete module static named imports resolve without star-export conflicts', () => {
  assert.ok(VOID_TAGS instanceof Set);
  assert.ok(VOID_TAGS.has('br'));
  assert.ok(VOID_TAGS.has('img'));
  assert.equal(VOID_TAGS.has('div'), false);
  assert.equal(VOID_ELEMENTS, VOID_TAGS);
  assert.ok(RAWTEXT_TAGS.has('script'));
  assert.ok(RAWTEXT_TAGS.has('style'));
  assert.ok(RAWTEXT_TAGS.has('textarea'));
  assert.ok(RAWTEXT_TAGS.has('title'));
  assert.equal(RAWTEXT_ELEMENTS, RAWTEXT_TAGS);
  assert.ok(RCDATA_TAGS.has('textarea'));
  assert.ok(RCDATA_TAGS.has('title'));
  assert.equal(RCDATA_TAGS.has('script'), false);
});

test('DIRTY masks come from air-contracts (no redefinition drift)', () => {
  const contract = readFileSync(join(contractDir, 'vnode-contract.mjs'), 'utf8');
  assert.ok(contract.includes('PSEUDO_CLASS: 128'));
  assert.ok(contract.includes('CHILD_LIST: 16'));
});
