import test from 'node:test';
import assert from 'node:assert/strict';

import { loadScriptsSequentially } from '../../src/air-platform/browser-script-loader.mjs';

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createEventDoc() {
  const record = { created: [], appended: [] };
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        this.children.push(script);
        record.appended.push(script);
        return script;
      },
    },
    createElement(tag) {
      record.created.push(tag);
      const listeners = new Map();
      return {
        tagName: 'SCRIPT',
        src: '',
        textContent: '',
        type: '',
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const arr = listeners.get(type);
          if (!arr) return;
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        },
        dispatch(type, ev) {
          (listeners.get(type) || []).slice().forEach((fn) => fn(ev));
        },
        listenerCount(type) {
          if (type !== undefined) return (listeners.get(type) || []).length;
          let n = 0;
          for (const arr of listeners.values()) n += arr.length;
          return n;
        },
      };
    },
  };
  return { doc, record };
}

// Property-style host: no addEventListener, only onload/onerror slots.
function createPropertyDoc() {
  const record = { created: [], appended: [] };
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        this.children.push(script);
        record.appended.push(script);
        return script;
      },
    },
    createElement(tag) {
      record.created.push(tag);
      return { tagName: 'SCRIPT', src: '', textContent: '', type: '' };
    },
  };
  return { doc, record };
}

async function catchErr(promise) {
  let caught = { unset: true };
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.notDeepEqual(caught, { unset: true }, 'expected the promise to reject');
  return caught;
}

test('property-style scripts load via onload and handlers are cleared after settle', async () => {
  const { doc, record } = createPropertyDoc();
  const promise = loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'prop.js' }] });
  await flush();
  const script = record.appended[0];
  assert.equal(typeof script.onload, 'function');
  assert.equal(typeof script.onerror, 'function');
  script.onload({});
  // Late duplicate events must be harmless once settled and cleaned up.
  script.onerror && script.onerror(new Error('late'));
  const stats = await promise;
  assert.equal(stats.loaded, 1);
  assert.equal(script.onload, null);
  assert.equal(script.onerror, null);
});

test('truthy non-function addEventListener rejects with SCRIPT_LOAD_ERROR instead of property handler fallback', async () => {
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        this.children.push(script);
        return script;
      },
    },
    createElement() {
      return { src: '', textContent: '', type: '', addEventListener: 'nope', removeEventListener: 42 };
    },
  };
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'a.js' }] }));
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.ok(err.cause instanceof TypeError);
  assert.equal(err.src, 'a.js');
  assert.equal(err.stats.aborted, true);
  assert.equal(doc.head.children.length, 0, 'script must never be appended when listener setup fails');
  assert.equal(doc.head.children.some((s) => typeof s.onload === 'function'), false);
});

test('removeEventListener throwing during settle rejects fail-closed with cause instead of being swallowed', async () => {
  const listeners = new Map();
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        this.children.push(script);
        return script;
      },
    },
    createElement() {
      return {
        src: '',
        textContent: '',
        type: '',
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener() {
          throw new Error('remove boom');
        },
        dispatch(type, ev) {
          (listeners.get(type) || []).slice().forEach((fn) => fn(ev));
        },
      };
    },
  };
  const promise = loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'a.js' }] });
  await flush();
  doc.head.children[0].dispatch('load', {});
  const err = await catchErr(promise);
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.cause.message, 'remove boom');
  assert.equal(err.stats.aborted, true);
});

test('addEventListener throwing rejects as SCRIPT_LOAD_ERROR with stats instead of hanging', async () => {
  const doc = {
    head: {
      appendChild() {
        throw new Error('appendChild must not be reached');
      },
    },
    createElement() {
      return {
        src: '',
        textContent: '',
        type: '',
        addEventListener() {
          throw new Error('add boom');
        },
        removeEventListener() {},
      };
    },
  };
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'a.js' }] }));
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.src, 'a.js');
  assert.equal(err.index, 0);
  assert.ok(err instanceof Error);
  assert.equal(err.stats.aborted, true);
  assert.deepEqual(err.stats.failed, { index: 0, src: 'a.js', message: err.message });
});

test('createElement throwing rejects as SCRIPT_LOAD_ERROR with cause and stats', async () => {
  const { doc } = createEventDoc();
  doc.createElement = () => {
    throw new Error('createElement boom');
  };
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [{ inline: 'a();' }] }));
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.index, 0);
  assert.equal(err.cause.message, 'createElement boom');
  assert.equal(err.stats.aborted, true);
  assert.equal(err.stats.failed.index, 0);
});

test('external append throwing a non-Error rejects with code, cause and readable message', async () => {
  const doc = {
    head: {
      appendChild() {
        // eslint-disable-next-line no-throw-literal
        throw 'raw-string-fail';
      },
    },
    createElement() {
      return { src: '', textContent: '', type: '' };
    },
  };
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'a.js' }] }));
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.src, 'a.js');
  assert.equal(err.cause, 'raw-string-fail');
  assert.match(err.message, /Script load failed: a\.js/);
});

test('inline append throwing a non-Error message stays readable and keeps cause', async () => {
  const doc = {
    head: {
      appendChild() {
        // eslint-disable-next-line no-throw-literal
        throw 'raw-inline-fail';
      },
    },
    createElement() {
      return { src: '', textContent: '', type: '' };
    },
  };
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [{ inline: 'a();' }] }));
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.index, 0);
  assert.equal(err.cause, 'raw-inline-fail');
  assert.match(err.message, /raw-inline-fail/);
  assert.equal(err.stats.aborted, true);
});

test('readonly script.type setter rejects with SCRIPT_LOAD_ERROR and stats', async () => {
  const doc = {
    head: {
      appendChild(script) {
        return script;
      },
    },
    createElement() {
      const script = { src: '', textContent: '' };
      Object.defineProperty(script, 'type', {
        get() {
          return '';
        },
        set() {
          throw new Error('type readonly');
        },
      });
      return script;
    },
  };
  const err = await catchErr(
    loadScriptsSequentially({ env: { document: doc }, scripts: [{ inline: 'a();', type: 'module' }] }),
  );
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.index, 0);
  assert.equal(err.cause.message, 'type readonly');
  assert.equal(err.stats.aborted, true);
  assert.equal(err.stats.entries.length, 0);
});

test('failed external entry is appended to stats.entries before the rejection propagates', async () => {
  const { doc, record } = createEventDoc();
  const promise = loadScriptsSequentially({
    env: { document: doc },
    scripts: [{ inline: 'ok();' }, { src: 'bad.js' }, { inline: 'never();' }],
  });
  await flush();
  record.appended[1].dispatch('error', { type: 'error' });
  const err = await catchErr(promise);
  assert.equal(err.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(err.stats.entries.length, 2);
  assert.deepEqual(err.stats.entries[1], { index: 1, kind: 'external', src: 'bad.js', status: 'failed' });
  assert.equal(record.appended.length, 2);
});

test('dispatching load then error then load settles exactly once', async () => {
  const { doc, record } = createEventDoc();
  const promise = loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'once.js' }] });
  await flush();
  const script = record.appended[0];
  script.dispatch('load', {});
  script.dispatch('error', {});
  script.dispatch('load', {});
  const stats = await promise;
  assert.equal(stats.loaded, 1);
  assert.equal(stats.aborted, false);
  assert.equal(stats.entries.length, 1);
  assert.equal(script.listenerCount(), 0);
});
