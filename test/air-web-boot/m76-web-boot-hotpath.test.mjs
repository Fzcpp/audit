// M76 round-2 web-boot hot-path overlaps: prebake rules + @keyframes sidecar
// fetch concurrently (11b/11b2), and the external stylesheet prefetch issues
// every distinct URL up front while awaiting in document order (7c). All
// fail-closed semantics, error codes and precedence must match the sequential
// implementation exactly. Pure Node with gated fetchers; no browser, no timers
// beyond a bounded poll for issued requests.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot, AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import { bakeCssTextsToPrecompiled } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
} from './helpers.mjs';

const BASE = 'https://games.test/m76/index.html';
const RULES_URL = 'https://games.test/m76/rules.apr1';
const KEYFRAMES_URL = 'https://games.test/m76/keyframes.json';
const CSS_A = 'https://games.test/m76/a.css';
const CSS_B = 'https://games.test/m76/b.css';
const CSS_C = 'https://games.test/m76/c.css';

const HTML = '<html><head><style>.x { color: #ff0000; }</style></head><body><div class="x">x</div></body></html>';

function keyframesSidecarText() {
  return JSON.stringify({
    format: 'audit-web-keyframes/1',
    version: 1,
    keyframes: [{
      name: 'pulse',
      frames: [
        { offset: 0, declarations: { opacity: '0' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitForStarted(started, count, label) {
  for (let i = 0; i < 200; i += 1) {
    if (started.length >= count) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.fail(`${label}: expected ${count} issued request(s), saw ${started.length}: ${started.join(', ')}`);
}

function makeBoot({ fetchText, fetchBytes, options = {} }) {
  const envBundle = createFakeEnv({});
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText,
    fetchBytes,
    options: {
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: stub },
      ...options,
    },
  });
  return { boot, stub };
}

test('M76 prebake: rules.apr1 and keyframes.json fetches overlap; sidecar settling first does not create the assembly', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; width: 42px; }']);
  const started = [];
  const rulesGate = deferred();
  const keyframesGate = deferred();
  const fetchBytes = (url) => {
    started.push(`bytes:${url}`);
    if (url === RULES_URL) return rulesGate.promise.then(() => baked);
    return Promise.reject(new Error(`404 ${url}`));
  };
  const fetchText = (url) => {
    started.push(`text:${url}`);
    if (url === BASE) return Promise.resolve(HTML);
    if (url === KEYFRAMES_URL) return keyframesGate.promise.then(() => keyframesSidecarText());
    return Promise.reject(new Error(`404 ${url}`));
  };
  const { boot, stub } = makeBoot({ fetchText, fetchBytes, options: { prebake: true } });
  try {
    let settled = false;
    const initPromise = boot.init().then(
      () => { settled = true; },
      (err) => { settled = err; throw err; },
    );
    // Both independent fetches are issued before either settles: the round
    // trips overlap instead of serializing rules-then-sidecar.
    await waitForStarted(started, 3, 'prebake overlap');
    assert.ok(started.includes(`bytes:${RULES_URL}`), 'rules fetch issued');
    assert.ok(started.includes(`text:${KEYFRAMES_URL}`), 'keyframes fetch issued before rules settles');
    keyframesGate.resolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(settled, false, 'init still waits on the rules fetch');
    assert.equal(stub.instances.length, 0, 'assembly waits for rules even though the sidecar settled');
    rulesGate.resolve();
    await initPromise;
    assert.equal(stub.instances.length, 1);
    const opts = stub.instances[0].record.options;
    assert.deepEqual(opts.precompiledRules, baked);
    assert.equal(opts.keyframesOf.length, 1);
    assert.deepEqual(opts.cssTexts, [], 'CSS text collection stays skipped in prebake mode');
  } finally {
    boot.dispose();
  }
});

test('M76 prebake: rules failure keeps precedence over sidecar failure (fail-closed, no assembly)', async () => {
  // Missing rules AND missing sidecar: the sequential code threw the rules
  // error first; the overlapped version must surface exactly the same code.
  {
    const fetchTable = createFetchTable({ [BASE]: HTML });
    const { boot, stub } = makeBoot({
      fetchText: fetchTable.fetchText,
      fetchBytes: fetchTable.fetchBytes,
      options: { prebake: true },
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => err.name === 'AirWebBootError' && err.code === CODES.PRECOMPILED_RULES_REQUIRED,
      );
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }
  // Corrupt APR1 rules AND invalid-JSON sidecar: rules validity is reported,
  // the sidecar is never parsed into a keyframes error.
  {
    const fetchTable = createFetchTable({
      [BASE]: HTML,
      [RULES_URL]: new Uint8Array(24),
      [KEYFRAMES_URL]: '{not json',
    });
    const { boot, stub } = makeBoot({
      fetchText: fetchTable.fetchText,
      fetchBytes: fetchTable.fetchBytes,
      options: { prebake: true },
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => err.name === 'AirWebBootError' && err.code === CODES.PRECOMPILED_RULES_INVALID,
      );
      assert.equal(stub.instances.length, 0);
    } finally {
      boot.dispose();
    }
  }
});

test('M76 prebake: explicit keyframesOf provider suppresses the sidecar fetch entirely', async () => {
  const baked = await bakeCssTextsToPrecompiled(['.x { color: #00ff00; }']);
  const provider = () => [];
  const fetchTable = createFetchTable({ [BASE]: HTML, [RULES_URL]: baked });
  const { boot, stub } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: { prebake: true, keyframesOf: provider },
  });
  try {
    await boot.init();
    assert.equal(stub.instances.length, 1);
    assert.strictEqual(stub.instances[0].record.options.keyframesOf, provider);
    assert.equal(
      fetchTable.requests.some((r) => r.url === KEYFRAMES_URL),
      false,
      'no sidecar request when an explicit provider wins',
    );
    assert.equal(boot.getDiagnostics().prebake.keyframesSource, 'provider');
  } finally {
    boot.dispose();
  }
});

test('M76 CSS prefetch: distinct external stylesheets are issued up front, awaited in document order, duplicates fetch once', async () => {
  const html = '<html><head>'
    + '<link rel="stylesheet" href="./a.css"><link rel="stylesheet" href="./b.css">'
    + '<link rel="stylesheet" href="./a.css"><link rel="stylesheet" href="./c.css">'
    + '</head><body><div class="x">x</div></body></html>';
  const started = [];
  const gates = new Map();
  const gateFor = (url) => {
    if (!gates.has(url)) gates.set(url, deferred());
    return gates.get(url);
  };
  const fetchText = (url) => {
    if (url === BASE) return Promise.resolve(html);
    started.push(url);
    return gateFor(url).promise;
  };
  const fetchBytes = (url) => Promise.reject(new Error(`unexpected bytes fetch ${url}`));
  const { boot, stub } = makeBoot({ fetchText, fetchBytes });
  try {
    const initPromise = boot.init();
    // All three distinct URLs are in flight before any of them settles, in
    // document order; the duplicate a.css issues exactly one fetch.
    await waitForStarted(started, 3, 'css prefetch overlap');
    assert.deepEqual(started, [CSS_A, CSS_B, CSS_C]);
    // Settle out of order: collection order must still follow the document.
    gateFor(CSS_C).resolve('.c { color: green; }');
    gateFor(CSS_B).resolve('.b { color: blue; }');
    gateFor(CSS_A).resolve('.a { color: red; }');
    await initPromise;
    assert.equal(stub.instances.length, 1);
    assert.deepEqual(stub.instances[0].record.options.cssTexts, [
      '.a { color: red; }',
      '.b { color: blue; }',
      '.a { color: red; }',
      '.c { color: green; }',
    ], 'cssTexts stay in document order regardless of settle order');
    assert.equal(started.filter((u) => u === CSS_A).length, 1, 'duplicate href fetched once');
  } finally {
    boot.dispose();
  }
});

test('M76 CSS prefetch: a failed stylesheet still fails closed with CSS_LOAD_FAILED at its document position', async () => {
  const html = '<html><head>'
    + '<link rel="stylesheet" href="./a.css"><link rel="stylesheet" href="./b.css">'
    + '<link rel="stylesheet" href="./c.css">'
    + '</head><body><div class="x">x</div></body></html>';
  const fetchTable = createFetchTable({
    [BASE]: html,
    [CSS_A]: '.a { color: red; }',
    [CSS_C]: '.c { color: green; }',
    // CSS_B deliberately missing: prefetch records the failure, step 9 throws.
  });
  const { boot, stub } = makeBoot({
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
  });
  try {
    await assert.rejects(
      boot.init(),
      (err) => err.name === 'AirWebBootError'
        && err.code === CODES.CSS_LOAD_FAILED
        && err.details && err.details.url === CSS_B,
    );
    assert.equal(stub.instances.length, 0, 'assembly never created on stylesheet failure');
  } finally {
    boot.dispose();
  }
});
