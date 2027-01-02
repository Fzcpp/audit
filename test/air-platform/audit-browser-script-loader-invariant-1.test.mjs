import test from 'node:test';
import assert from 'node:assert/strict';

import { loadScriptsSequentially } from '../../src/air-platform/browser-script-loader.mjs';

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Event-target style fake document (addEventListener/removeEventListener/dispatch).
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

function assertEntryInvalid(err, index) {
  assert.ok(err instanceof TypeError, `expected TypeError, got ${err}`);
  assert.equal(err.index, index);
  assert.equal(err.code, 'SCRIPT_ENTRY_INVALID');
  assert.ok(err.stats, 'entry errors must carry stats');
  assert.equal(err.stats.aborted, true);
}

test('input read exactly once: scripts getter returning a different array is ignored', async () => {
  const { doc, record } = createEventDoc();
  let reads = 0;
  const input = { env: { document: doc } };
  Object.defineProperty(input, 'scripts', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? [{ inline: 'window.first = 1;' }] : [{ inline: 'window.second = 1;' }];
    },
  });
  const stats = await loadScriptsSequentially(input);
  assert.equal(stats.total, 1);
  assert.equal(record.appended[0].textContent, 'window.first = 1;');
  assert.equal(reads, 1);
});

test('throwing input.scripts getter rejects with TypeError code and cause', async () => {
  const { doc } = createEventDoc();
  const input = { env: { document: doc } };
  Object.defineProperty(input, 'scripts', {
    enumerable: true,
    get() {
      throw new Error('scripts boom');
    },
  });
  const err = await catchErr(loadScriptsSequentially(input));
  assert.ok(err instanceof TypeError);
  assert.equal(err.code, 'SCRIPT_ENTRY_INVALID');
  assert.match(err.message, /readable scripts array/);
  assert.equal(err.cause.message, 'scripts boom');
});

test('throwing scripts.length (Proxy array) rejects with TypeError code and cause', async () => {
  const { doc } = createEventDoc();
  const evil = new Proxy([], {
    get(target, prop) {
      if (prop === 'length') throw new Error('length boom');
      return target[prop];
    },
  });
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: evil }));
  assert.ok(err instanceof TypeError);
  assert.equal(err.code, 'SCRIPT_ENTRY_INVALID');
  assert.match(err.message, /readable scripts array/);
  assert.equal(err.cause.message, 'length boom');
});

test('scripts array is snapshotted: clearing it mid-flight does not lose entries', async () => {
  const { doc } = createEventDoc();
  const scripts = [{ inline: 'one();' }, { inline: 'two();' }];
  const original = doc.head.appendChild.bind(doc.head);
  doc.head.appendChild = (script) => {
    const result = original(script);
    scripts.length = 0;
    return result;
  };
  const stats = await loadScriptsSequentially({ env: { document: doc }, scripts });
  assert.equal(stats.total, 2);
  assert.equal(stats.loaded, 2);
  assert.equal(stats.entries.length, 2);
  assert.equal(doc.head.children.length, 2);
  assert.equal(doc.head.children[1].textContent, 'two();');
});

test('array entry rejects with SCRIPT_ENTRY_INVALID and stats, not a bare TypeError', async () => {
  const { doc } = createEventDoc();
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [['surprise']] }));
  assertEntryInvalid(err, 0);
  assert.match(err.message, /must be an object/);
  assert.equal(err.stats.failed.index, 0);
});

test('throwing src getter rejects with SCRIPT_ENTRY_INVALID and preserves prior progress', async () => {
  const { doc, record } = createEventDoc();
  const bad = {};
  Object.defineProperty(bad, 'src', {
    enumerable: true,
    get() {
      throw new Error('src boom');
    },
  });
  const err = await catchErr(
    loadScriptsSequentially({ env: { document: doc }, scripts: [{ inline: 'ok();' }, bad] }),
  );
  assertEntryInvalid(err, 1);
  assert.equal(err.cause.message, 'src boom');
  assert.equal(err.stats.loaded, 1);
  assert.equal(err.stats.inline, 1);
  assert.equal(err.stats.entries.length, 1);
  assert.deepEqual(err.stats.entries[0], { index: 0, kind: 'inline', type: null });
  assert.equal(record.appended.length, 1);
});

test('throwing type getter on an inline entry also carries cause and stats', async () => {
  const { doc } = createEventDoc();
  const bad = { inline: 'x();' };
  Object.defineProperty(bad, 'type', {
    enumerable: true,
    get() {
      throw new Error('type boom');
    },
  });
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [bad] }));
  assertEntryInvalid(err, 0);
  assert.equal(err.cause.message, 'type boom');
  assert.equal(err.stats.loaded, 0);
});

test('frozen input, frozen scripts array and frozen entries keep working', async () => {
  const { doc } = createEventDoc();
  const stats = await loadScriptsSequentially(
    Object.freeze({
      env: Object.freeze({ document: doc }),
      scripts: Object.freeze([Object.freeze({ inline: 'z();' })]),
    }),
  );
  assert.equal(stats.loaded, 1);
  assert.equal(doc.head.children[0].textContent, 'z();');
});

test('loader never mutates the caller input, scripts array or entries', async () => {
  const { doc } = createEventDoc();
  const entry = { inline: 'a();', type: 'module' };
  const scripts = [entry];
  const input = { env: { document: doc }, scripts };
  const stats = await loadScriptsSequentially(input);
  assert.equal(stats.loaded, 1);
  assert.deepEqual(entry, { inline: 'a();', type: 'module' });
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0], entry);
  assert.deepEqual(Object.keys(input).sort(), ['env', 'scripts']);
});

test('prototype-less entries and inherited src still work (plain property reads)', async () => {
  const { doc, record } = createEventDoc();
  const bare = Object.create(null);
  bare.inline = 'bare();';
  const inherited = Object.create({ src: 'inherited.js' });
  const promise = loadScriptsSequentially({ env: { document: doc }, scripts: [bare, inherited] });
  await flush();
  assert.equal(record.appended[0].textContent, 'bare();');
  assert.equal(record.appended[1].src, 'inherited.js');
  record.appended[1].dispatch('load', {});
  const stats = await promise;
  assert.equal(stats.loaded, 2);
  assert.equal(stats.inline, 1);
  assert.equal(stats.external, 1);
});

test('entry with both src and inline loads as external and ignores inline text', async () => {
  const { doc, record } = createEventDoc();
  const promise = loadScriptsSequentially({
    env: { document: doc },
    scripts: [{ src: 'both.js', inline: 'ignored();' }],
  });
  await flush();
  assert.equal(record.appended.length, 1);
  assert.equal(record.appended[0].src, 'both.js');
  assert.equal(record.appended[0].textContent, '');
  record.appended[0].dispatch('load', {});
  const stats = await promise;
  assert.equal(stats.external, 1);
  assert.equal(stats.inline, 0);
  assert.equal(stats.entries[0].kind, 'external');
});

test('boxed String src is rejected as missing src/inline with entry code', async () => {
  const { doc } = createEventDoc();
  // eslint-disable-next-line no-new-wrappers
  const err = await catchErr(loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: new String('a.js') }] }));
  assertEntryInvalid(err, 0);
  assert.match(err.message, /requires src or inline/);
});

test('successful entries are frozen; mutating one throws and cannot rewrite history', async () => {
  const { doc, record } = createEventDoc();
  const promise = loadScriptsSequentially({ env: { document: doc }, scripts: [{ src: 'a.js' }, { src: 'b.js' }] });
  await flush();
  record.appended[0].dispatch('load', {});
  await flush();
  record.appended[1].dispatch('load', {});
  const stats = await promise;
  assert.equal(stats.entries.length, 2);
  for (const entry of stats.entries) {
    assert.equal(Object.isFrozen(entry), true);
  }
  assert.throws(() => {
    stats.entries[0].src = 'tampered.js';
  }, TypeError);
  assert.equal(stats.entries[0].src, 'a.js');
});

test('frozen script element rejects typed inline setup with SCRIPT_LOAD_ERROR and cause', async () => {
  const doc = {
    head: {
      children: [],
      appendChild(script) {
        this.children.push(script);
        return script;
      },
    },
    createElement() {
      return Object.freeze({ src: '', textContent: '', type: '' });
    },
  };
  let caught = null;
  try {
    await loadScriptsSequentially({ env: { document: doc }, scripts: [{ inline: 'a();', type: 'module' }] });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught.code, 'SCRIPT_LOAD_ERROR');
  assert.equal(caught.index, 0);
  assert.ok(caught.cause instanceof TypeError);
  assert.equal(caught.stats.aborted, true);
  assert.equal(caught.stats.loaded, 0);
});

test('env.realDocument fallback is removed: unusable env.document rejects without touching realDocument', async () => {
  const { doc } = createEventDoc();
  await assert.rejects(
    loadScriptsSequentially({
      env: { document: { createElement: 'nope' }, realDocument: doc },
      scripts: [{ inline: 'fallback();' }],
    }),
    /env\.document\.createElement/,
  );
  assert.equal(doc.head.children.length, 0);
});
