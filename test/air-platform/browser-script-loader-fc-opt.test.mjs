import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { loadScriptsSequentially } from '../../src/air-platform/browser-script-loader.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-platform/browser-script-loader.mjs', import.meta.url);

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createStrictDoc(overrides = {}) {
  const record = { created: [], scripts: [], appended: [], removed: [] };
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        if (overrides.onAppend) overrides.onAppend(script, this.children);
        this.children.push(script);
        script.parentNode = this;
        record.appended.push(script);
        return script;
      },
      removeChild(script) {
        const idx = this.children.indexOf(script);
        if (idx >= 0) this.children.splice(idx, 1);
        script.parentNode = null;
        record.removed.push(script);
        return script;
      },
    },
    body: overrides.body || null,
    createElement(tag) {
      record.created.push(tag);
      const listeners = new Map();
      const script = {
        tagName: 'SCRIPT',
        src: '',
        textContent: '',
        type: '',
        addEventListener(type, fn) {
          if (overrides.onAddEventListener) overrides.onAddEventListener(type, fn, script);
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          if (overrides.onRemoveEventListener) overrides.onRemoveEventListener(type, fn, script);
          const arr = listeners.get(type);
          if (!arr) return;
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        },
        dispatch(type, ev) {
          (listeners.get(type) || []).slice().forEach((fn) => fn(ev));
        },
        listenerCount() {
          let n = 0;
          for (const arr of listeners.values()) n += arr.length;
          return n;
        },
      };
      if (overrides.decorateScript) overrides.decorateScript(script);
      record.scripts.push(script);
      return script;
    },
  };
  return { doc, record };
}

async function captureRejection(promise) {
  let caught = null;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  assert.equal(rejected, true, 'expected promise to reject (fallback path must NEVER resolve)');
  return caught;
}

test('source obeys ADR-037: pure LF, zero node: imports, zero swallow catches, unchanged public API vs BASE_SHA', async () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must be pure LF');
  assert.equal(/from\s+['"]node:/.test(source), false, 'zero node: imports in src');
  assert.equal(/catch\s*\{/.test(source), false, 'catch without error binding is forbidden');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(source), false, 'empty catch blocks are forbidden');
  const catchBlocks = source.match(/catch\s*\([^)]*\)\s*\{[\s\S]*?\n  \}/g) || [];
  assert.ok(catchBlocks.length > 0, 'typed wrapping catch blocks must remain');
  for (const block of catchBlocks) {
    assert.ok(block.includes('throw '), `every catch block must throw (fail-closed): ${block}`);
  }

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-platform/browser-script-loader.mjs`], {
    encoding: 'utf8',
  });
  assert.ok(baseSource.length > 1000, `BASE_SHA ${BASE_SHA} must resolve to baseline module`);
  const loadModule = (text, tag) => import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}#${tag}`);
  const [baseMod, curMod] = await Promise.all([loadModule(baseSource, 'base'), loadModule(source, 'current')]);
  assert.deepEqual(Object.keys(curMod).sort(), Object.keys(baseMod).sort());
  assert.equal(curMod.loadScriptsSequentially.length, baseMod.loadScriptsSequentially.length);
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
});

test('mutation negative: throwing env.document and env.realDocument getters never fall back to realDocument', async () => {
  const { doc, record } = createStrictDoc();
  const docBoom = new Error('env.document getter exploded');
  const env = { realDocument: doc };
  Object.defineProperty(env, 'document', {
    enumerable: true,
    get() {
      throw docBoom;
    },
  });
  const err = await captureRejection(loadScriptsSequentially({ env, scripts: [{ inline: 'never();' }] }));
  assert.equal(err, docBoom, 'env.document getter error must propagate verbatim without realDocument fallback');
  assert.equal(record.appended.length, 0, 'realDocument fallback must NEVER be invoked');

  const realBoom = new Error('realDocument getter exploded');
  const env2 = {};
  Object.defineProperty(env2, 'realDocument', {
    enumerable: true,
    get() {
      throw realBoom;
    },
  });
  env2.document = { createElement: 'not-a-function' };
  await assert.rejects(
    loadScriptsSequentially({ env: env2, scripts: [{ inline: 'never();' }] }),
    /env\.document\.createElement/,
  );
});

test('mutation negative: throwing document.head getter or body-only document never falls back to body/documentElement', async () => {
  const { doc, record } = createStrictDoc();
  const headBoom = new Error('document.head getter exploded');
  Object.defineProperty(doc, 'head', {
    enumerable: true,
    get() {
      throw headBoom;
    },
  });
  const err = await captureRejection(loadScriptsSequentially({ env: { document: doc }, scripts: [{ inline: 'x();' }] }));
  assert.equal(err, headBoom);
  assert.equal(record.appended.length, 0);

  let bodyAppends = 0;
  const bodyOnlyDoc = {
    body: {
      appendChild() {
        bodyAppends += 1;
      },
    },
    documentElement: {
      appendChild() {
        bodyAppends += 1;
      },
    },
    createElement() {
      return {};
    },
  };
  await assert.rejects(
    loadScriptsSequentially({ env: { document: bodyOnlyDoc }, scripts: [{ inline: 'x();' }] }),
    /appendChild/,
  );
  assert.equal(bodyAppends, 0, 'document.body / documentElement fallback must NEVER be invoked');
});

test('mutation negative: external script error event rejects with SCRIPT_LOAD_ERROR and cause and never retries inline or alternate URL', async () => {
  const { doc, record } = createStrictDoc();
  const promise = loadScriptsSequentially({
    env: { document: doc },
    scripts: [{ src: 'https://cdn.invalid/main.js', inline: 'fallbackInline();' }, { inline: 'after();' }],
  });
  await flush();
  assert.equal(record.appended.length, 1);
  const script = record.appended[0];
  const errorEvent = new Error('network error event');
  script.dispatch('error', errorEvent);
  const err = await captureRejection(promise);
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.cause, errorEvent);
  assert.equal(err.src, 'https://cdn.invalid/main.js');
  assert.equal(script.textContent, '', 'inline fallback text must NEVER be injected after external failure');
  assert.equal(script.listenerCount(), 0, 'listeners cleaned up deterministically');
  assert.deepEqual(record.removed, [script], 'failed script element removed from container');
  assert.equal(doc.head.children.length, 0, 'partial script element state cleaned up');
  assert.equal(err.stats.aborted, true);
  assert.equal(err.stats.loaded, 0);
  await flush();
  assert.equal(record.created.length, 1, 'subsequent scripts must NEVER be loaded');
});

test('mutation negative: throwing appendChild on external script rejects typed with cause, cleans up listeners, never falls back to inline', async () => {
  const appendBoom = new Error('DOM append exploded');
  const { doc, record } = createStrictDoc({
    onAppend() {
      throw appendBoom;
    },
  });
  const err = await captureRejection(
    loadScriptsSequentially({
      env: { document: doc },
      scripts: [{ src: 'app.js', inline: 'window.__fallbackRan = true;' }],
    }),
  );
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.cause, appendBoom);
  assert.equal(err.index, 0);
  assert.equal(err.src, 'app.js');
  assert.equal(record.scripts[0].textContent, '', 'inline fallback must NEVER run');
  assert.equal(record.scripts[0].listenerCount(), 0, 'listeners removed in finally after append failure');
  assert.equal(record.appended.length, 0);
  assert.equal(err.stats.aborted, true);
});

test('mutation negative: throwing entry getter and throwing src setter surface typed errors with cause and never retry alternate script path', async () => {
  const { doc, record } = createStrictDoc();
  const getterBoom = new Error('src getter boom');
  const badEntry = { inline: 'shouldNotBeUsedAsInlineFallback();' };
  Object.defineProperty(badEntry, 'src', {
    enumerable: true,
    get() {
      throw getterBoom;
    },
  });
  const entryErr = await captureRejection(loadScriptsSequentially({ env: { document: doc }, scripts: [badEntry] }));
  assert.ok(entryErr instanceof TypeError);
  assert.equal(entryErr.code, 'SCRIPT_ENTRY_INVALID');
  assert.equal(entryErr.cause, getterBoom);
  assert.equal(record.appended.length, 0, 'inline fallback must NEVER run when src getter throws');

  const setterBoom = new Error('src setter boom');
  const doc2Bundle = createStrictDoc({
    decorateScript(script) {
      Object.defineProperty(script, 'src', {
        get() {
          return '';
        },
        set() {
          throw setterBoom;
        },
      });
    },
  });
  const srcErr = await captureRejection(
    loadScriptsSequentially({
      env: { document: doc2Bundle.doc },
      scripts: [{ src: 'setter.js', inline: 'mustNotRun();' }],
    }),
  );
  assert.equal(srcErr.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(srcErr.cause, setterBoom);
  assert.equal(srcErr.stats.aborted, true);
  assert.equal(doc2Bundle.record.appended.length, 0, 'script must NEVER be appended when src assignment fails');
});
