import test from 'node:test';
import assert from 'node:assert/strict';

import { loadScriptsSequentially } from '../../src/air-platform/browser-script-loader.mjs';
import { createListenerTarget } from './helpers.mjs';

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createScriptEnv(options = {}) {
  const record = { created: [], appended: [] };
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        if (options.onAppend) options.onAppend(script, record);
        this.children.push(script);
        record.appended.push(script);
        return script;
      },
    },
    createElement(tag) {
      record.created.push(tag);
      const lt = createListenerTarget(record.listenerLog || null, 'script');
      return {
        tagName: 'SCRIPT',
        src: '',
        textContent: '',
        type: '',
        addEventListener: lt.addEventListener,
        removeEventListener: lt.removeEventListener,
        dispatch: lt.dispatch,
        listenerCount: lt.listenerCount,
        listenerTypes: lt.listenerTypes,
      };
    },
  };
  return { env: { document: doc }, record };
}

test('external scripts load strictly sequentially: next is created only after previous load', async () => {
  const { env, record } = createScriptEnv();
  const seenAtAppend = [];
  const promise = loadScriptsSequentially({
    env,
    scripts: [{ src: 'a.js' }, { src: 'b.js' }],
  });
  await flush();
  assert.equal(record.created.length, 1);
  assert.equal(record.created[0], 'script');
  assert.equal(record.appended[0].src, 'a.js');
  void seenAtAppend;

  record.appended[0].dispatch('load', {});
  await flush();
  assert.equal(record.created.length, 2);
  assert.equal(record.appended[1].src, 'b.js');

  record.appended[1].dispatch('load', {});
  const stats = await promise;
  assert.deepEqual(stats, {
    total: 2,
    loaded: 2,
    inline: 0,
    external: 2,
    failed: null,
    aborted: false,
    entries: [
      { index: 0, kind: 'external', src: 'a.js', status: 'loaded' },
      { index: 1, kind: 'external', src: 'b.js', status: 'loaded' },
    ],
  });
});

test('inline scripts set textContent, are appended in order, and resolve without load events', async () => {
  const { env, record } = createScriptEnv();
  const promise = loadScriptsSequentially({
    env,
    scripts: [{ inline: 'window.x = 1;' }, { inline: 'window.y = 2;', type: 'module' }],
  });
  const stats = await promise;
  assert.equal(record.created.length, 2);
  assert.equal(record.appended.length, 2);
  assert.equal(record.appended[0].textContent, 'window.x = 1;');
  assert.equal(record.appended[0].src, '');
  assert.equal(record.appended[1].textContent, 'window.y = 2;');
  assert.equal(record.appended[1].type, 'module');
  assert.equal(stats.loaded, 2);
  assert.equal(stats.inline, 2);
  assert.equal(stats.external, 0);
  assert.equal(stats.aborted, false);
});

test('mixed inline and external scripts preserve order and type', async () => {
  const { env, record } = createScriptEnv();
  const promise = loadScriptsSequentially({
    env,
    scripts: [
      { inline: 'first();' },
      { src: 'lib.js', type: 'module' },
      { inline: 'third();' },
    ],
  });
  await flush();
  assert.equal(record.appended.length, 2);
  assert.equal(record.appended[0].textContent, 'first();');
  assert.equal(record.appended[1].src, 'lib.js');
  assert.equal(record.appended[1].type, 'module');

  record.appended[1].dispatch('load', {});
  const stats = await promise;
  assert.equal(record.appended.length, 3);
  assert.equal(record.appended[2].textContent, 'third();');
  assert.equal(stats.loaded, 3);
  assert.equal(stats.inline, 2);
  assert.equal(stats.external, 1);
  assert.deepEqual(stats.entries.map((e) => e.kind), ['inline', 'external', 'inline']);
});

test('script error rejects and aborts remaining scripts', async () => {
  const { env, record } = createScriptEnv();
  const promise = loadScriptsSequentially({
    env,
    scripts: [{ src: 'ok.js' }, { src: 'broken.js' }, { src: 'never.js' }],
  });
  await flush();
  record.appended[0].dispatch('load', {});
  await flush();
  assert.equal(record.created.length, 2);
  record.appended[1].dispatch('error', { type: 'error' });
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
    assert.equal(err.src, 'broken.js');
    assert.equal(err.index, 1);
    assert.match(err.message, /Script load failed: broken\.js/);
    assert.equal(err.stats.aborted, true);
    assert.equal(err.stats.loaded, 1);
    assert.equal(err.stats.failed.index, 1);
    assert.equal(err.stats.failed.src, 'broken.js');
    return true;
  });
  await flush();
  assert.equal(record.created.length, 2);
});

test('inline appendChild throwing rejects, marks stats and stops later scripts', async () => {
  let appendedCount = 0;
  const { env, record } = createScriptEnv({
    onAppend() {
      appendedCount += 1;
      if (appendedCount === 1) throw new Error('append exploded');
    },
  });
  await assert.rejects(
    loadScriptsSequentially({ env, scripts: [{ inline: 'a()' }, { inline: 'b()' }] }),
    (err) => {
      assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
      assert.equal(err.index, 0);
      assert.equal(err.stats.aborted, true);
      assert.equal(err.stats.loaded, 0);
      return true;
    },
  );
  assert.equal(record.created.length, 1);
  assert.equal(record.appended.length, 0);
});

test('appendChild throwing rejects the load and stops the sequence', async () => {
  let appendedCount = 0;
  const { env, record } = createScriptEnv({
    onAppend() {
      appendedCount += 1;
      if (appendedCount === 2) throw new Error('dom append failed');
    },
  });
  const promise = loadScriptsSequentially({
    env,
    scripts: [{ inline: 'ok()' }, { src: 'boom.js' }, { inline: 'never()' }],
  });
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
    assert.equal(err.src, 'boom.js');
    assert.equal(err.index, 1);
    assert.equal(err.stats.aborted, true);
    return true;
  });
  assert.equal(record.created.length, 2);
  assert.equal(record.appended.length, 1);
});

test('missing src/inline rejects with TypeError and does not continue', async () => {
  const { env, record } = createScriptEnv();
  await assert.rejects(
    loadScriptsSequentially({ env, scripts: [{ inline: 'a()' }, { type: 'module' }] }),
    TypeError,
  );
  assert.equal(record.created.length, 1);
  await assert.rejects(loadScriptsSequentially({ env, scripts: [null] }), TypeError);
  await assert.rejects(loadScriptsSequentially({ env, scripts: [{ src: '' }] }), TypeError);
});

test('invalid input and missing env fail loudly', async () => {
  await assert.rejects(loadScriptsSequentially(), TypeError);
  await assert.rejects(loadScriptsSequentially({ scripts: 'nope' }), TypeError);
  await assert.rejects(loadScriptsSequentially({ scripts: [], env: {} }), /env\.document\.createElement/);
  await assert.rejects(loadScriptsSequentially({ scripts: [], env: { document: { createElement() {} } } }), /appendChild/);
});

test('empty script list resolves with zero stats', async () => {
  const { env } = createScriptEnv();
  const stats = await loadScriptsSequentially({ env, scripts: [] });
  assert.deepEqual(stats, {
    total: 0,
    loaded: 0,
    inline: 0,
    external: 0,
    failed: null,
    aborted: false,
    entries: [],
  });
});

test('duplicate load/error events after settle are ignored', async () => {
  const { env, record } = createScriptEnv();
  const promise = loadScriptsSequentially({ env, scripts: [{ src: 'once.js' }] });
  await flush();
  const script = record.appended[0];
  script.dispatch('load', {});
  script.dispatch('error', {});
  script.dispatch('load', {});
  const stats = await promise;
  assert.equal(stats.loaded, 1);
  assert.equal(stats.aborted, false);
  assert.equal(script.listenerCount(), 0);
});
