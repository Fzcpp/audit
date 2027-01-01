// M786: boxhead AIR never presents a frame (M781 HIGH).
//
// Bisect of the ae19..HEAD window pinned the regression on M742-r2
// (c6df79dc): specFor() fingerprints the node's effective ancestor
// var() scope into the variant key whenever the scope is non-empty,
// but defaultSpecFor() — which scan/refresh registration uses — never
// does. Every bare ensure()/get() therefore minted a second variant
// per <svg> under an inline custom-property ancestor (boxhead's 14
// icons became 28 entries), orphaning the scan-registered default in
// `pending` forever: boot's ensureSvgResources re-resolved through
// ensure(node), found only the scoped twin, and the orphan's key sat
// in svgEnsurePromises holding the media gate (renderedFrames=0,
// instanceCount=0, pending=46, decodeInFlight never settling).
//
// These tests pin: (1) bare + size/dpr-only ensure() hits the default
// variant (no 14 -> 28 split), (2) explicit color/customProps variants
// keep the M742-r2 scoped identity, (3) ensureEntry settles the exact
// tracked entry, (4) refresh() after a mid-flight ancestor var change
// keeps exactly one entry per node and it settles ready.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const ICON = '<svg viewBox="0 0 24 24" style="color: var(--paper)">'
  + '<path d="M8 5v14" stroke="currentColor" stroke-width="3"/></svg>';

function makeVarDoc({ count = 14, paper = '#111111' } = {}) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.setAttribute('style', `--paper: ${paper}`);
  host.innerHTML = ICON.repeat(count);
  doc.body.appendChild(host);
  return { doc, host };
}

function immediateDecoder() {
  const calls = [];
  const decodeImage = async (src, request) => {
    calls.push(src);
    return { image: src, width: request.width, height: request.height };
  };
  return { decodeImage, calls };
}

test('m786: bare ensure() hits the scan default variant under an inline var ancestor (no 14 -> 28 split)', async () => {
  const { doc, host } = makeVarDoc();
  const { decodeImage } = immediateDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  assert.equal(registry.entries.size, 14, 'scan registers one default entry per svg');

  const svgs = [...host.childNodes];
  // Boot's exact call shape: ensure(node) with no variant options.
  const resources = await Promise.all(svgs.map((svg) => registry.ensure(svg)));
  assert.equal(resources.length, 14);
  assert.equal(registry.entries.size, 14, 'bare ensure mints no scoped twin (pre-fix: 28)');
  for (const entry of registry.entries.values()) {
    assert.equal(entry.status, 'ready', `entry ${entry.key} settled ready`);
    assert.equal(entry.scopeKey, '', 'default variant carries no scope fingerprint');
  }
  assert.equal(registry.resourceMap.size, 14);
  // get() without options resolves the same default entry.
  assert.equal(registry.get(svgs[0]).status, 'ready');
  registry.dispose();
});

test('m786: size/dpr-only ensure() keeps the default identity; color/customProps keep scoped identity', async () => {
  const { doc, host } = makeVarDoc({ count: 1 });
  const { decodeImage, calls } = immediateDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  const svg = host.firstChild;
  const defaultKey = [...registry.entries.keys()][0];

  // dpr-only variant: distinct bitmap size, still scope-free identity.
  await registry.ensure(svg, { dpr: 2 });
  assert.equal(registry.entries.size, 2, 'dpr variant added');
  assert.equal(registry.get(svg, { dpr: 2 }).key.endsWith('@2|%23111111|v1'), true);
  assert.equal(registry.get(svg).key, defaultKey, 'bare get still resolves the default');
  assert.equal(registry.get(svg, {}).key, defaultKey, 'empty-options get resolves the default');

  // Explicit color variant: M742-r2 scoped identity is preserved.
  const colored = await registry.ensure(svg, { color: '#ff0000' });
  assert.equal(registry.entries.size, 3);
  assert.match(colored.resourceId, /%23ff0000/);
  const coloredEntry = registry.get(svg, { color: '#ff0000' });
  assert.ok(coloredEntry, 'explicit color get finds its variant');
  assert.equal(coloredEntry.scopeKey, '--paper=%23111111');

  // Explicit var() color + customProps: resolved color + fingerprint.
  const viaVar = await registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#222222' },
  });
  assert.match(viaVar.resourceId, /%23222222/);
  assert.equal(registry.entries.size, 4);
  // The default scan entry was never ensured, so exactly the three
  // ensured variants decoded (the raster cache may share markup).
  assert.ok(calls.length >= 3);
  registry.dispose();
});

test('m786: ensureEntry settles the exact tracked entry including a scoped twin', async () => {
  const { doc, host } = makeVarDoc({ count: 1 });
  const gates = [];
  const decodeImage = (src, request) => {
    const gate = deferred();
    gates.push(gate);
    return gate.promise.then(() => ({ image: src, width: request.width, height: request.height }));
  };
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  const svg = host.firstChild;

  // Mint the scoped twin via an explicit variant, then settle each entry
  // by its own key the way boot's ensureSvgResources does.
  const scopedPromise = registry.ensure(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#111111' },
  });
  assert.equal(registry.entries.size, 2, 'default + scoped twin');
  const defaultEntry = registry.get(svg);
  const scopedEntry = registry.get(svg, {
    color: 'var(--paper)',
    customProps: { '--paper': '#111111' },
  });
  assert.ok(defaultEntry && scopedEntry && defaultEntry !== scopedEntry);

  const defaultPromise = registry.ensureEntry(defaultEntry.key);
  gates.forEach((gate) => gate.resolve());
  const [defaultResource, scopedResource] = await Promise.all([defaultPromise, scopedPromise]);
  assert.equal(defaultResource.resourceId, defaultEntry.key);
  assert.equal(scopedResource.resourceId, scopedEntry.key);
  assert.equal(defaultEntry.status, 'ready');
  assert.equal(scopedEntry.status, 'ready');
  assert.equal(registry.resourceMap.size, 2);

  // Unknown / removed keys fail closed with STALE; entry objects work too.
  await assert.rejects(
    registry.ensureEntry('svg:n999:24x24@1||v1'),
    (err) => err.code === 'STALE',
  );
  const again = await registry.ensureEntry(scopedEntry);
  assert.equal(again, scopedResource, 'settled entry resolves its cached resource');
  registry.dispose();
});

test('m786: mid-flight ancestor var change + refresh keeps one entry per node and settles (boot stall shape)', async () => {
  const { doc, host } = makeVarDoc();
  const gates = [];
  const decodeImage = (src, request) => {
    const gate = deferred();
    gates.push(gate);
    return gate.promise.then(() => ({ image: src, width: request.width, height: request.height }));
  };
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  assert.equal(registry.entries.size, 14);

  // Boot ensures every pending entry, then the game mutates the ancestor
  // inline var and boot refreshes — the exact M781 interleaving.
  const tracked = new Map();
  const bootEnsure = () => {
    for (const [key, entry] of registry.entries) {
      if (entry.status !== 'pending' || tracked.has(key)) continue;
      tracked.set(key, registry.ensureEntry(key).then(
        () => tracked.delete(key),
        () => tracked.delete(key),
      ));
    }
  };
  bootEnsure();
  assert.equal(tracked.size, 14, 'one tracked ensure per node (pre-fix: 28)');

  host.setAttribute('style', '--paper: #222222');
  registry.refresh(doc);
  assert.equal(registry.entries.size, 14, 'refresh re-keys in place, no orphan accumulation');
  bootEnsure();
  // M830: refresh now detects the ancestor var() scope change (the
  // registry signature fingerprints the boot scope above each svg), so
  // the mid-flight entries are invalidated and re-registered at v2:
  // exactly one LIVE pending entry per node, while the invalidated
  // tracked promises linger until their decodes settle (STALE).
  const livePending = [...registry.entries.values()].filter((e) => e.status === 'pending');
  assert.equal(livePending.length, 14, 'exactly one live pending entry per node after refresh');
  assert.equal(tracked.size, 28, 'invalidated (STALE-bound) + live tracked ensures coexist transiently');

  gates.forEach((gate) => gate.resolve());
  await Promise.all([...tracked.values()]);
  assert.equal(tracked.size, 0, 'every tracked ensure settled');
  for (const entry of registry.entries.values()) {
    assert.equal(entry.status, 'ready', `entry ${entry.key} ready after settle`);
  }
  assert.equal(registry.resourceMap.size, 14);
  registry.dispose();
});

test('m786: boot-pattern ensure(node) loop settles every entry (no permanent pending orphans)', async () => {
  const { doc, host } = makeVarDoc();
  const { decodeImage } = immediateDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  const svgs = [...host.childNodes];
  for (let round = 0; round < 3; round += 1) {
    // Repeated boot ticks re-ensure pending entries; each round must
    // converge instead of minting twins until the cap.
    for (const svg of svgs) await registry.ensure(svg);
    assert.equal(registry.entries.size, 14, `round ${round}: entry count stable`);
  }
  assert.ok([...registry.entries.values()].every((entry) => entry.status === 'ready'));
  registry.dispose();
});
