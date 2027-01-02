import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createMediaTracker } from '../../src/air-webhost/media.mjs';

const BASE_SHA='ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';
const SRC_URL = new URL('../../src/air-webhost/media.mjs', import.meta.url);

function assertTypedMediaError(code, causeMessage) {
  return (err) => {
    assert.equal(err?.name, 'MediaTrackerError');
    assert.equal(err?.code, code);
    assert.ok(err.cause instanceof Error, 'typed error carries original cause');
    if (causeMessage !== undefined) assert.equal(err.cause.message, causeMessage);
    return true;
  };
}

async function loadMutatedMediaSource(mutate) {
  const source = readFileSync(fileURLToPath(SRC_URL), 'utf8');
  const mutated = mutate(source);
  assert.notEqual(mutated, source, 'mutation must change the media.mjs source');
  const rebased = mutated.replace(
    /from '(\.\.\/[^']+)'/g,
    (_match, spec) => `from '${new URL(spec, SRC_URL).href}'`,
  );
  const url = `data:text/javascript;base64,${Buffer.from(rebased, 'utf8').toString('base64')}`;
  return import(url);
}

test('media-fc: BASE_SHA pin is well-formed and L0 grammar/null/coercion contract still returns spec results without throwing', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  let viewport = { width: 800, height: 600, dpr: 1 };
  const tracker = createMediaTracker({ getViewport: () => viewport });
  const cases = [
    ['', '', true],
    [null, '', true],
    [undefined, '', true],
    ['screen', 'screen', true],
    ['print', 'print', false],
    ['tv', 'tv', false],
    ['banana', 'banana', false],
    ['(', '(', false],
    ['(max-width: foo)', '(max-width: foo)', false],
    ['(unknown-feature: 1)', '(unknown-feature: 1)', false],
    ['(min-width: 700px)', '(min-width: 700px)', true],
    [42, '42', false],
  ];
  for (const [query, expectedMedia, expectedMatches] of cases) {
    let mql;
    assert.doesNotThrow(() => { mql = tracker.matchMedia(query); });
    assert.equal(mql.media, expectedMedia);
    assert.equal(mql.matches, expectedMatches, `query ${String(query)}`);
  }
  viewport = { width: 650, height: 600, dpr: 1 };
  assert.doesNotThrow(() => tracker.update());
  assert.equal(tracker.matchMedia('(min-width: 700px)').matches, false);
  tracker.clear();
});

test('media-fc: getViewport failure fails closed with typed cause and never invokes fallback or mutates state', () => {
  let shouldThrow = false;
  let handlerFallbackCalls = 0;
  const tracker = createMediaTracker({
    getViewport: () => {
      if (shouldThrow) throw new Error('kernel viewport unavailable');
      return { width: 1000, height: 800, dpr: 1 };
    },
    onHandlerError: () => { handlerFallbackCalls += 1; },
  });

  shouldThrow = true;
  assert.throws(
    () => tracker.matchMedia('(max-width: 800px)'),
    assertTypedMediaError('MEDIA_VIEWPORT_FAILED', 'kernel viewport unavailable'),
  );
  assert.equal(tracker.trackedCount, 0, 'no dummy MQL registered after viewport failure');

  shouldThrow = false;
  const mql = tracker.matchMedia('(max-width: 800px)');
  assert.equal(mql.matches, false);
  const seen = [];
  mql.addEventListener('change', (event) => seen.push(event.matches));

  shouldThrow = true;
  assert.throws(
    () => tracker.update(),
    assertTypedMediaError('MEDIA_VIEWPORT_FAILED', 'kernel viewport unavailable'),
  );
  assert.equal(mql.matches, false, 'viewport failure never flips matches to a fallback value');
  assert.deepEqual(seen, [], 'no fabricated change event emitted on viewport failure');
  assert.equal(handlerFallbackCalls, 0);
  tracker.clear();
});

test('media-fc: listener, onchange and createChangeEvent failures fail closed with cause instead of fallback routing', () => {
  let viewport = { width: 1000, height: 800, dpr: 1 };
  let handlerFallbackCalls = 0;
  const tracker = createMediaTracker({
    getViewport: () => viewport,
    onHandlerError: () => { handlerFallbackCalls += 1; },
  });
  const mql = tracker.matchMedia('(max-width: 980px)');
  mql.addEventListener('change', () => { throw new Error('listener internal crash'); });
  mql.onchange = () => { throw new Error('onchange internal crash'); };

  assert.throws(
    () => mql.dispatchEvent({ type: 'change', defaultPrevented: false }),
    assertTypedMediaError('MEDIA_DISPATCH_FAILED', 'listener internal crash'),
  );
  tracker.clear();

  const tracker2 = createMediaTracker({
    getViewport: () => viewport,
    onHandlerError: () => { handlerFallbackCalls += 1; },
  });
  const mql2 = tracker2.matchMedia('(max-width: 980px)');
  mql2.onchange = () => { throw new Error('onchange internal crash'); };
  viewport = { width: 900, height: 800, dpr: 1 };
  assert.throws(
    () => tracker2.update(),
    assertTypedMediaError('MEDIA_ONCHANGE_FAILED', 'onchange internal crash'),
  );
  assert.throws(
    () => mql2.dispatchEvent({ type: 'change', defaultPrevented: false }),
    assertTypedMediaError('MEDIA_ONCHANGE_FAILED', 'onchange internal crash'),
  );
  assert.equal(handlerFallbackCalls, 0, 'onHandlerError swallow fallback is never invoked');
  tracker2.clear();

  viewport = { width: 1000, height: 800, dpr: 1 };
  const tracker3 = createMediaTracker({
    getViewport: () => viewport,
    createChangeEvent: () => { throw new Error('event factory crash'); },
  });
  tracker3.matchMedia('(max-width: 980px)');
  viewport = { width: 900, height: 800, dpr: 1 };
  assert.throws(
    () => tracker3.update(),
    assertTypedMediaError('MEDIA_CHANGE_EVENT_FAILED', 'event factory crash'),
  );
  tracker3.clear();
});

test('media-fc: real source mutation negative — injected dispatch crash still fails closed with typed cause and no fallback', async () => {
  const mod = await loadMutatedMediaSource((source) => {
    const needle = '      dispatchTo(mql, event);';
    assert.ok(source.includes(needle), 'mutation target present in source');
    return source.replace(
      needle,
      "      if (mql.__injectCrash) { mql.__injectedRan = true; throw new Error('mutated-dispatch-crash'); }\n" + needle,
    );
  });
  let fallbackCalls = 0;
  const tracker = mod.createMediaTracker({
    getViewport: () => ({ width: 1000, height: 800, dpr: 1 }),
    onHandlerError: () => { fallbackCalls += 1; },
  });
  const mql = tracker.matchMedia('(max-width: 980px)');
  mql.__injectCrash = true;
  mql.onchange = () => { fallbackCalls += 1; };

  assert.throws(
    () => mql.dispatchEvent({ type: 'change', defaultPrevented: false }),
    assertTypedMediaError('MEDIA_DISPATCH_FAILED', 'mutated-dispatch-crash'),
  );
  assert.equal(mql.__injectedRan, true, 'mutated branch genuinely executed');
  assert.equal(fallbackCalls, 0, 'neither onchange nor onHandlerError runs as a fallback after mutation failure');
  tracker.clear();
});
