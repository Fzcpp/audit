import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function opacityOf(rec) {
  assert.ok(rec, 'style record exists');
  return new Float32Array(rec.buffer, rec.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS)[STYLE_V2_WORD.OPACITY_VALUE];
}

function near(record, expected, msg) {
  const actual = opacityOf(record);
  assert.ok(Math.abs(actual - expected) <= 1e-4, `${msg}: expected ~${expected}, got ${actual}`);
}

function assertMatchesFresh(cachedR, node, opts, rules, label) {
  const fresh = new StyleResolver().setRules(rules);
  const want = fresh.resolveNode(node, opts);
  const got = cachedR.resolveNode(node, opts);
  assert.ok(got && want, `${label}: records exist`);
  const ga = new Float32Array(got.buffer, got.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
  const gb = new Float32Array(want.buffer, want.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i++) {
    const a = ga[i];
    const b = gb[i];
    const ok = (Number.isNaN(a) && Number.isNaN(b))
      || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-5);
    assert.ok(ok, `${label}: word ${i} cached ${a} != fresh ${b}`);
  }
  assert.deepEqual(Array.from(got), Array.from(want), `${label}: u32 words match fresh`);
}

// Round-2 P2-1: depPseudoKey / pseudoKey encoding must be injective. A state
// source whose tokens contain spaces (or the part separator \x01) must not
// collide with a genuinely different state assignment, otherwise the cache
// returns a stale StyleRecord after a real state transition behind a stable
// pseudoStates function identity.
test('M1046 r2 P2-1 space-in-token transition invalidates (cached == fresh)', () => {
  const rules = [
    { selector: '.t', declarations: { opacity: '1' } },
    { selector: '.p:hover .t', declarations: { opacity: '0.5' } },
    { selector: '.q:active .t', declarations: { opacity: '0.3' } },
  ];
  const t = el('span', { className: 't' });
  const q = el('div', { className: 'q', children: [t] });
  const p = el('div', { className: 'p', children: [q] });
  const state = new Map();
  const opts = { viewport: VP, pseudoStates: (n) => state.get(n) };
  const r = new StyleResolver().setRules(rules);

  r.resolveTree(p, opts);
  r.resolveTree(p, opts);
  near(r.resolveNode(t, opts), 1, 'initial opacity 1');

  // ONE state token carrying a space: this node is NOT matching :active,
  // so .t stays at opacity 1 — but the fingerprint must still record this
  // exact assignment (not alias the two-token assignment below).
  state.set(q, ['active xx']);
  near(r.resolveNode(t, opts), 1, 'one-token [active xx] keeps opacity 1');
  assertMatchesFresh(r, t, opts, rules, 'one-token-state');

  // TWO tokens: now :active really applies -> opacity 0.3. The previously
  // space-joined key 'active xx' collided with this assignment, returning
  // the stale record (opacity 1).
  state.set(q, ['active', 'xx']);
  near(r.resolveNode(t, opts), 0.3, 'two-token [active,xx] matches :active');
  assertMatchesFresh(r, t, opts, rules, 'two-token-state');

  // And back: returning to the one-token state must recompute again.
  state.set(q, ['active xx']);
  near(r.resolveNode(t, opts), 1, 'back to one-token state');
  assertMatchesFresh(r, t, opts, rules, 'back-to-one-token');
});

test('M1046 r2 P2-1 \\x01-in-token cross-relative collision invalidates', () => {
  const rules = [
    { selector: '.t', declarations: { opacity: '1' } },
    { selector: '.p:hover .t', declarations: { opacity: '0.9' } },
    { selector: '.g:focus .t', declarations: { opacity: '0.7' } },
    { selector: '.q:active .t', declarations: { opacity: '0.3' } },
  ];
  const t = el('span', { className: 't' });
  const q = el('div', { className: 'q', children: [t] });
  const p = el('div', { className: 'p', children: [q] });
  const g = el('div', { className: 'g', children: [p] });
  const state = new Map();
  const opts = { viewport: VP, pseudoStates: (n) => state.get(n) };
  const r = new StyleResolver().setRules(rules);

  r.resolveTree(g, opts);
  r.resolveTree(g, opts);
  near(r.resolveNode(t, opts), 1, 'initial opacity 1');

  // State A: separator-bearing tokens on q and g, plain token on p. The
  // joined fingerprint is identical to state B below — only a token- or
  // part-length-prefixed encoding separates them.
  state.set(q, ['activezz']);
  state.set(p, ['hover']);
  state.set(g, ['focus']);
  near(r.resolveNode(t, opts), 0.7, 'state A: g:focus wins over p:hover (0.7)');
  assertMatchesFresh(r, t, opts, rules, 'x01-state-A');

  // State B (reviewer's exact reproduction): the same '\x01'-joined key as
  // state A — q=['active'], p=['zz'], g=['hover\x01focus'] — but a genuinely
  // different assignment: q really is :active (0.3 applies), p no longer
  // hovers, g's focus is glued into one weird token. The stale record must
  // NOT be returned.
  state.set(q, ['active']);
  state.set(p, ['zz']);
  state.set(g, ['hoverfocus']);
  near(r.resolveNode(t, opts), 0.3, 'state B: q:active applies (0.3)');
  assertMatchesFresh(r, t, opts, rules, 'x01-state-B');
});

test('M1046 r2 P2-1 own-node states with spaces stay injective (:active rule itself)', () => {
  const rules = [
    { selector: '.btn', declarations: { opacity: '1' } },
    { selector: '.btn:active', declarations: { opacity: '0.4' } },
    { selector: '.btn:hover', declarations: { opacity: '0.6' } },
  ];
  const btn = el('button', { className: 'btn' });
  const root = el('div', { children: [btn] });
  const state = new Map();
  const opts = { viewport: VP, pseudoStates: (n) => state.get(n) };
  const r = new StyleResolver().setRules(rules);

  r.resolveTree(root, opts);
  r.resolveTree(root, opts);
  near(r.resolveNode(btn, opts), 1, 'initial opacity 1');

  // One weird token — neither :active nor :hover token exactly.
  state.set(btn, ['active xx']);
  near(r.resolveNode(btn, opts), 1, 'one-token: no dynamic pseudo applies');
  assertMatchesFresh(r, btn, opts, rules, 'own-one-token');

  state.set(btn, ['active', 'xx']);
  near(r.resolveNode(btn, opts), 0.4, ':active now applies');
  assertMatchesFresh(r, btn, opts, rules, 'own-two-token');

  state.set(btn, ['hover xx']);
  near(r.resolveNode(btn, opts), 1, 'hover-in-token: no dynamic pseudo applies');
  assertMatchesFresh(r, btn, opts, rules, 'own-hover-token');

  state.set(btn, ['hover', 'xx']);
  near(r.resolveNode(btn, opts), 0.6, ':hover now applies');
  assertMatchesFresh(r, btn, opts, rules, 'own-hover-two-token');
});

test('M1046 r2 P2-1 globally-enumerable sources with space tokens stay injective', () => {
  const rules = [
    { selector: '.btn', declarations: { opacity: '1' } },
    { selector: '.btn:active', declarations: { opacity: '0.4' } },
  ];
  const btn = el('button', { className: 'btn' });
  const root = el('div', { children: [btn] });
  const globalSet = new Set(['active xx']);
  const opts = { viewport: VP, pseudoStates: globalSet };
  const r = new StyleResolver().setRules(rules);

  r.resolveTree(root, opts);
  near(r.resolveNode(btn, opts), 1, 'global one-token: no :active');

  globalSet.delete('active xx');
  globalSet.add('active');
  globalSet.add('xx');
  near(r.resolveNode(btn, opts), 0.4, 'global two-token: :active applies');
  assertMatchesFresh(r, btn, opts, rules, 'global-set-two-token');
});
