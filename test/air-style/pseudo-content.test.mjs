import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el, removeChild, textNode } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});
const parseCssContent = (text) => VALUE_CORE_ADAPTER.parseCssContent(text);

const VP = { width: 1000, height: 800 };

test('parseCssContent parses none and normal keywords with empty text', () => {
  assert.deepEqual(parseCssContent('none'), { kind: 'none', raw: 'none', text: '', unsupported: [] });
  assert.deepEqual(parseCssContent('  NoRmAl  '), { kind: 'normal', raw: 'NoRmAl', text: '', unsupported: [] });
});

test('parseCssContent decodes single and adjacent CSS string literals', () => {
  assert.deepEqual(parseCssContent('"LOCKED"'), { kind: 'string', raw: '"LOCKED"', text: 'LOCKED', unsupported: [] });
  assert.deepEqual(parseCssContent("'a' \"b\""), { kind: 'string', raw: "'a' \"b\"", text: 'ab', unsupported: [] });
  assert.equal(parseCssContent('""').kind, 'string');
  assert.equal(parseCssContent('""').text, '');
  assert.equal(parseCssContent('"a""b"').text, 'ab');
  assert.equal(parseCssContent('"  spaced  "').text, '  spaced  ');
  assert.equal(parseCssContent('  "trim-raw"  ').raw, '"trim-raw"');
});

test('parseCssContent decodes CSS hex escapes and consumes one trailing whitespace', () => {
  assert.equal(parseCssContent('"\\2022"').text, '\u2022');
  assert.equal(parseCssContent('"\\2022 LOCKED"').text, '\u2022LOCKED');
  assert.equal(parseCssContent('"\\2022  LOCKED"').text, '\u2022 LOCKED');
  assert.equal(parseCssContent('"\\41 B"').text, 'AB');
  assert.equal(parseCssContent('"\\41  B"').text, 'A B');
  assert.equal(parseCssContent('"\\000041"').text, 'A');
  assert.equal(parseCssContent('"\\0"').text, '\ufffd');
  assert.equal(parseCssContent('"\\110000"').text, '\ufffd');
  assert.equal(parseCssContent('"\\D800"').text, '\ufffd');
  assert.equal(parseCssContent('"\\a b"').text, '\nb');
  assert.equal(parseCssContent('"\\2022\\2022"').text, '\u2022\u2022');
});

test('parseCssContent decodes escaped quotes, backslashes and line continuations', () => {
  assert.equal(parseCssContent('"a\\"b"').text, 'a"b');
  assert.equal(parseCssContent("'it\\'s'").text, "it's");
  assert.equal(parseCssContent('"a\\\\b"').text, 'a\\b');
  assert.equal(parseCssContent('"\\n"').text, 'n');
  assert.equal(parseCssContent('"line1\\\nline2"').text, 'line1line2');
  assert.equal(parseCssContent('"line1\\\r\nline2"').text, 'line1line2');
  assert.equal(parseCssContent('"\\41\\42"').text, 'AB');
});

test('parseCssContent distinguishes attr/counter/counters/url and quote keywords as unsupported', () => {
  assert.deepEqual(parseCssContent('attr(data-label)'), {
    kind: 'unsupported', raw: 'attr(data-label)', text: '', unsupported: ['attr'],
  });
  assert.equal(parseCssContent('counter(item)').kind, 'unsupported');
  assert.deepEqual(parseCssContent('counter(item)').unsupported, ['counter']);
  assert.deepEqual(parseCssContent('counters(item, ".")').unsupported, ['counters']);
  assert.deepEqual(parseCssContent('url(icon.png)').unsupported, ['url']);
  assert.deepEqual(parseCssContent('ATTR(data-x)').unsupported, ['attr']);
  assert.deepEqual(parseCssContent('open-quote').unsupported, ['open-quote']);
  assert.deepEqual(parseCssContent('no-close-quote').unsupported, ['no-close-quote']);
  const mixed = parseCssContent('"x" attr(data-y) attr(data-z) counter(item)');
  assert.equal(mixed.kind, 'unsupported');
  assert.equal(mixed.text, '');
  assert.deepEqual(mixed.unsupported, ['attr', 'counter']);
  assert.equal(mixed.raw, '"x" attr(data-y) attr(data-z) counter(item)');
  const quoted = parseCssContent('"attr(data-x) counter(item)"');
  assert.equal(quoted.kind, 'string');
  assert.equal(quoted.text, 'attr(data-x) counter(item)');
});

test('parseCssContent rejects malformed content values', () => {
  const bads = [
    '', '   ', 'banana', '12px', '"unterminated', "'unterminated", '"a\nb"', 'attr(data-x', 'foo(data)',
    '"a" / "b"', 'none extra', '"""', 'attr("unterminated)',
  ];
  for (const bad of bads) {
    assert.equal(parseCssContent(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  // Non-string input fails closed with a typed kernel adapter error.
  for (const hostile of [null, undefined, 42, {}]) {
    assert.throws(
      () => parseCssContent(hostile),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
      `typed INPUT_INVALID for non-string ${String(hostile)}`,
    );
  }
  assert.equal(parseCssContent('counters(item, ")")').kind, 'unsupported');
});

test('getPseudoContent returns null for invalid inputs', () => {
  const r = createKernelTestHarness([
    { selector: '.x::before', declarations: { content: '"LOCKED"' } },
    { selector: '.x::after', declarations: { content: 'none' } },
  ]);
  try {
    const x = el('div', { className: 'x' });
    assert.equal(r.getPseudoContent(null, '::before'), null);
    assert.equal(r.getPseudoContent(textNode('t'), '::before'), null);
    assert.equal(r.getPseudoContent(x, '!!'), null);
    assert.equal(r.getPseudoContent(x, 42), null);
    assert.equal(r.getPseudoContent(x, '::placeholder'), null);
    assert.ok(r.resolvePseudo(x, '::before', { viewport: VP }));
    assert.equal(r.getPseudoContent(x, '::before').text, 'LOCKED');
    assert.equal(r.getPseudoContent(x, '!!'), null);
    assert.equal(r.getPseudoContent(x, '::after-bogus'), null);
    assert.equal(r.getPseudoContent(x, '::placeholder'), null);
    assert.equal(r.getPseudoContent(x, '::before', { viewport: VP }).text, 'LOCKED');
  } finally {
    r.dispose();
  }
});

test('getPseudoContent exposes parsed content for ::before and ::after with options resolve', () => {
  const r = createKernelTestHarness([
    { selector: '.card::before', declarations: { content: '"\\2022"' } },
    { selector: '.card::after', declarations: { content: ' "LOCKED" ' } },
  ]);
  try {
    const card = el('div', { className: 'card' });
    const viaOptions = r.getPseudoContent(card, '::before', { viewport: VP });
    assert.deepEqual(viaOptions, { kind: 'string', raw: '"\\2022"', text: '\u2022', unsupported: [] });
    assert.equal(r.getPseudoContent(card, '::before'), viaOptions);
    assert.equal(r.getPseudoContent(card, ':before'), viaOptions);
    assert.equal(r.getPseudoContent(card, 'before'), viaOptions);
    assert.equal(r.getPseudoContent(card, '::AFTER', { viewport: VP }).text, 'LOCKED');
    assert.equal(r.getPseudoContent(card, ':after').kind, 'string');
    assert.equal(r.getPseudoContent(card, ':after').text, 'LOCKED');
  } finally {
    r.dispose();
  }
});

test('getPseudoContent covers none, normal, empty strings, adjacent literals and whitespace', () => {
  const r = createKernelTestHarness([
    { selector: '.a::before', declarations: { content: 'none' } },
    { selector: '.b::before', declarations: { content: 'normal' } },
    { selector: '.c::before', declarations: { content: '""' } },
    { selector: '.d::before', declarations: { content: '"AB" "CD"' } },
    { selector: '.e::before', declarations: { content: '"  spaced  "' } },
    { selector: '.f::before', declarations: { content: '"none"' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const d = el('div', { className: 'd' });
    const e = el('div', { className: 'e' });
    const f = el('div', { className: 'f' });
    r.resolveTree(doc([a, b, c, d, e, f]), { viewport: VP });
    for (const n of [a, b, c, d, e, f]) r.resolvePseudo(n, '::before', { viewport: VP });
    assert.deepEqual(r.getPseudoContent(a, '::before'), { kind: 'none', raw: 'none', text: '', unsupported: [] });
    assert.deepEqual(r.getPseudoContent(b, '::before'), { kind: 'normal', raw: 'normal', text: '', unsupported: [] });
    assert.deepEqual(r.getPseudoContent(c, '::before'), { kind: 'string', raw: '""', text: '', unsupported: [] });
    assert.equal(r.getPseudoContent(d, '::before').text, 'ABCD');
    assert.equal(r.getPseudoContent(e, '::before').text, '  spaced  ');
    assert.equal(r.getPseudoContent(f, '::before').kind, 'string');
    assert.equal(r.getPseudoContent(f, '::before').text, 'none');
  } finally {
    r.dispose();
  }
});

test('getPseudoContent follows pseudo cascade specificity, order and !important', () => {
  const r = createKernelTestHarness([
    { selector: '.x::before', declarations: { content: '"class"' } },
    { selector: 'div.x::before', declarations: { content: '"type-class"' } },
    { selector: '#hero.x::before', declarations: { content: '"id"' } },
    { selector: '#hero.x::before', declarations: { content: '"id-later"' } },
  ]);
  try {
    const x = el('div', { className: 'x', id: 'hero' });
    const plain = el('span', { className: 'x' });
    r.resolveTree(doc([x, plain]), { viewport: VP });
    r.resolvePseudo(x, '::before', { viewport: VP });
    r.resolvePseudo(plain, '::before', { viewport: VP });
    assert.equal(r.getPseudoContent(x, '::before').text, 'id-later');
    assert.equal(r.getPseudoContent(plain, '::before').text, 'class');
  } finally {
    r.dispose();
  }

  const r2 = createKernelTestHarness([
    { selector: '#hero::before', declarations: { content: '"specific"' } },
    { selector: '.x::before', declarations: { content: '"important" !important' } },
    { selector: '.x::before', declarations: { content: '"late"' } },
  ]);
  try {
    const y = el('div', { className: 'x', id: 'hero' });
    r2.resolveTree(y, { viewport: VP });
    assert.equal(r2.getPseudoContent(y, '::before', { viewport: VP }).text, 'important');
  } finally {
    r2.dispose();
  }
});

test('getPseudoContent ignores invalid content declarations and lets lower-priority ones win', () => {
  const r = createKernelTestHarness([
    { selector: '.x::before', declarations: { content: '"good"' } },
    { selector: '.x::before', declarations: { content: 'banana' } },
    { selector: '.y::before', declarations: { content: '"good"' } },
    { selector: '.y::before', declarations: { content: 'attr(' } },
    { selector: '.z::before', declarations: { content: '"good"' } },
    { selector: '.z::before', declarations: { content: 'attr(data-x)' } },
    { selector: '.w::before', declarations: { content: '"good"' } },
    { selector: '.w::before', declarations: { content: 'normal' } },
    { selector: '.k::before', declarations: { content: 'none' } },
    { selector: '.k::before', declarations: { content: '"after-none"' } },
  ]);
  try {
    const x = el('div', { className: 'x' });
    const y = el('div', { className: 'y' });
    const z = el('div', { className: 'z' });
    const w = el('div', { className: 'w' });
    const k = el('div', { className: 'k' });
    r.resolveTree(doc([x, y, z, w, k]), { viewport: VP });
    for (const n of [x, y, z, w, k]) r.resolvePseudo(n, '::before', { viewport: VP });
    assert.equal(r.getPseudoContent(x, '::before').text, 'good');
    assert.equal(r.getPseudoContent(y, '::before').text, 'good');
    assert.equal(r.getPseudoContent(z, '::before').kind, 'unsupported');
    assert.equal(r.getPseudoContent(z, '::before').text, '');
    assert.equal(r.getPseudoContent(w, '::before').kind, 'normal');
    assert.equal(r.getPseudoContent(w, '::before').text, '');
    assert.equal(r.getPseudoContent(k, '::before').text, 'after-none');
  } finally {
    r.dispose();
  }
});

test('getPseudoContent resolves var() custom properties, fallbacks and cycles', () => {
  const r = createKernelTestHarness([
    { selector: '.h', declarations: { '--label': '"LOCKED"', '--icon': '"\\2022"' } },
    { selector: '.h::before', declarations: { content: 'var(--icon) " " var(--label)' } },
    { selector: '.fb::before', declarations: { content: 'var(--missing, "FALLBACK")' } },
    { selector: '.miss::before', declarations: { content: 'var(--missing)' } },
    { selector: '.low::before', declarations: { content: '"LOW"' } },
    { selector: '.low::before', declarations: { content: 'var(--missing)' } },
    { selector: '.own', declarations: { '--label': 'ORIGIN' } },
    { selector: '.own::before', declarations: { '--label': '"PSEUDO"', content: 'var(--label)' } },
    { selector: '.cyc', declarations: { '--a': 'var(--b)', '--b': 'var(--a)' } },
    { selector: '.cyc::before', declarations: { content: 'var(--a)' } },
  ]);
  try {
    const h = el('div', { className: 'h' });
    const fb = el('div', { className: 'fb' });
    const miss = el('div', { className: 'miss' });
    const low = el('div', { className: 'low' });
    const own = el('div', { className: 'own' });
    const cyc = el('div', { className: 'cyc' });
    r.resolveTree(doc([h, fb, miss, low, own, cyc]), { viewport: VP });
    for (const n of [h, fb, miss, low, own, cyc]) r.resolvePseudo(n, '::before', { viewport: VP });
    assert.equal(r.getPseudoContent(h, '::before').text, '\u2022 LOCKED');
    assert.equal(r.getPseudoContent(fb, '::before').text, 'FALLBACK');
    assert.equal(r.getPseudoContent(miss, '::before'), null);
    assert.equal(r.getPseudoContent(low, '::before').text, 'LOW');
    assert.equal(r.getPseudoContent(own, '::before').text, 'PSEUDO');
    assert.equal(r.getPseudoContent(cyc, '::before'), null);
  } finally {
    r.dispose();
  }
});

test('getPseudoContent supports inherit, initial and unset on pseudo content', () => {
  const r = createKernelTestHarness([
    { selector: '.p', declarations: { content: '"PARENT"' } },
    { selector: '.p::before', declarations: { content: 'inherit' } },
    { selector: '.empty::before', declarations: { content: 'inherit' } },
    { selector: '.init::before', declarations: { content: '"x"' } },
    { selector: '.init::before', declarations: { content: 'initial' } },
    { selector: '.unset::before', declarations: { content: '"x"' } },
    { selector: '.unset::before', declarations: { content: 'unset' } },
    { selector: '.inh2', declarations: { content: 'none' } },
    { selector: '.inh2::before', declarations: { content: 'inherit' } },
  ]);
  try {
    const p = el('div', { className: 'p' });
    const empty = el('div', { className: 'empty' });
    const init = el('div', { className: 'init' });
    const unset = el('div', { className: 'unset' });
    const inh2 = el('div', { className: 'inh2' });
    r.resolveTree(doc([p, empty, init, unset, inh2]), { viewport: VP });
    for (const n of [p, empty, init, unset, inh2]) r.resolvePseudo(n, '::before', { viewport: VP });
    assert.equal(r.getPseudoContent(p, '::before').text, 'PARENT');
    assert.equal(r.getPseudoContent(empty, '::before'), null);
    assert.equal(r.getPseudoContent(init, '::before'), null);
    assert.equal(r.getPseudoContent(unset, '::before'), null);
    assert.equal(r.getPseudoContent(inh2, '::before').kind, 'none');
    assert.equal(r.getPseudoContent(inh2, '::before').text, '');
  } finally {
    r.dispose();
  }
});

test('pseudo content: inherit follows resolveDirty updates of the origin content', () => {
  const r = createKernelTestHarness([
    { selector: '.p', declarations: { content: '"FIRST"' } },
    { selector: '.p::before', declarations: { content: 'inherit' } },
  ]);
  try {
    const p = el('div', { className: 'p' });
    r.resolveTree(p, { viewport: VP });
    assert.equal(r.getPseudoContent(p, '::before', { viewport: VP }).text, 'FIRST');
    const first = r.getPseudoContent(p, '::before');
    assert.equal(first.text, 'FIRST');
    p.style = { content: '"SECOND"' };
    r.resolveDirty([{ node: p, mask: DIRTY.STYLE }], { viewport: VP });
    const second = r.getPseudoContent(p, '::before', { viewport: VP });
    assert.equal(second.text, 'SECOND');
    assert.notEqual(second, first);
    assert.equal(r.getPseudoContent(p, '::before').text, 'SECOND');
  } finally {
    r.dispose();
  }
});

test('getPseudoContent reflects resolveDirty custom-property changes', () => {
  const r = createKernelTestHarness([{ selector: '.x::before', declarations: { content: 'var(--label, "OLD")' } }]);
  try {
    const x = el('div', { className: 'x' });
    r.resolveTree(x, { viewport: VP });
    r.resolvePseudo(x, '::before', { viewport: VP });
    const first = r.getPseudoContent(x, '::before');
    assert.equal(first.text, 'OLD');
    x.style = { '--label': '"NEW"' };
    r.resolveDirty([{ node: x, mask: DIRTY.STYLE }], { viewport: VP });
    const second = r.getPseudoContent(x, '::before', { viewport: VP });
    assert.equal(second.text, 'NEW');
    assert.notEqual(second, first);
  } finally {
    r.dispose();
  }
});

test('getPseudoContent respects viewport-dependent pseudo rules and cache contexts', () => {
  const r = createKernelTestHarness([
    { selector: '.x::before', declarations: { content: '"SMALL"' }, media: '(max-width: 600px)' },
    { selector: '.x::before', declarations: { content: '"LARGE"' }, media: '(min-width: 601px)' },
  ]);
  try {
    const x = el('div', { className: 'x' });
    const small = { width: 500, height: 400 };
    const large = { width: 1000, height: 800 };
    assert.equal(r.getPseudoContent(x, '::before', { viewport: small }).text, 'SMALL');
    assert.equal(r.getPseudoContent(x, '::before').text, 'SMALL');
    assert.equal(r.getPseudoContent(x, '::before', { viewport: large }).text, 'LARGE');
    assert.equal(r.getPseudoContent(x, '::before').text, 'LARGE');
    assert.equal(r.getPseudoContent(x, '::before', { viewport: small }).text, 'SMALL');
  } finally {
    r.dispose();
  }
});

test('resolvePseudo StyleRecord v2 stays 128 words and content declarations leave it byte-identical', () => {
  const r = createKernelTestHarness([
    { selector: '.a::before', declarations: { color: 'red', width: '12px' } },
    { selector: '.b::before', declarations: { color: 'red', width: '12px', content: '"TEXT"' } },
    { selector: '.c::before', declarations: { color: 'red', width: '12px', content: 'none' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    r.resolveTree(doc([a, b, c]), { viewport: VP });
    const ra = r.resolvePseudo(a, '::before', { viewport: VP });
    const rb = r.resolvePseudo(b, '::before', { viewport: VP });
    const rc = r.resolvePseudo(c, '::before', { viewport: VP });
    for (const rec of [ra, rb, rc]) {
      assert.equal(rec.byteLength, STYLE_RECORD_V2_STRIDE_WORDS * 4);
      assert.equal(rec.length, STYLE_RECORD_V2_STRIDE_WORDS);
      assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);
    }
    assert.equal(Buffer.compare(Buffer.from(ra.buffer, ra.byteOffset, ra.byteLength), Buffer.from(rb.buffer, rb.byteOffset, rb.byteLength)), 0);
    assert.equal(Buffer.compare(Buffer.from(ra.buffer, ra.byteOffset, ra.byteLength), Buffer.from(rc.buffer, rc.byteOffset, rc.byteLength)), 0);
    assert.equal(r.getPseudoContent(a, '::before'), null);
    assert.equal(r.getPseudoContent(b, '::before').text, 'TEXT');
    assert.equal(r.getPseudoContent(c, '::before').kind, 'none');
  } finally {
    r.dispose();
  }
});

test('getPseudoRules exposes the registered pseudo-element names', () => {
  const r = createKernelTestHarness([
    { selector: '.x::before', declarations: { content: '"RAW"', color: 'blue !important' } },
    { selector: '.x::after', declarations: { content: 'attr(data-x)' } },
  ]);
  try {
    const before = r.getPseudoRules('::before');
    assert.equal(before.length, 1);
    assert.equal(before[0].pseudoElement, '::before');
    const all = r.getPseudoRules();
    assert.equal(all.length, 2);
    assert.equal(all[0].pseudoElement, '::before');
    assert.equal(all[1].pseudoElement, '::after');
    assert.deepEqual(r.getPseudoRules('::marker'), []);
  } finally {
    r.dispose();
  }
});

test('getPseudoContent exposes attr/counter/url content as unsupported with no text', () => {
  const r = createKernelTestHarness([]);
  try {
    const raws = ['attr(data-label)', 'counter(item)', 'counters(item, ".")', 'url(badge.png)', 'open-quote', '"PREFIX " attr(data-x)'];
    r.setRules(raws.map((content, i) => ({
      selector: `.u${i}::before`,
      declarations: { content },
    })));
    const nodes = raws.map((_, i) => el('div', { className: `u${i}` }));
    r.resolveTree(doc(nodes), { viewport: VP });
    raws.forEach((raw, i) => {
      const info = r.getPseudoContent(nodes[i], '::before', { viewport: VP });
      assert.ok(info, `content ${raw}`);
      assert.equal(info.kind, 'unsupported');
      assert.equal(info.text, '');
      assert.equal(info.raw, raw);
      assert.ok(info.unsupported.length >= 1);
    });
  } finally {
    r.dispose();
  }
});

test('getPseudoContent supports legacy :before and :after pseudo-element rule spellings', () => {
  const r = createKernelTestHarness([
    { selector: '.legacy:before', declarations: { content: '"LEGACY"' } },
    { selector: '.legacy:after', declarations: { content: '"TAIL"' } },
  ]);
  try {
    const node = el('div', { className: 'legacy' });
    r.resolveTree(node, { viewport: VP });
    assert.equal(r.getPseudoContent(node, ':before', { viewport: VP }).text, 'LEGACY');
    assert.equal(r.getPseudoContent(node, ':after', { viewport: VP }).text, 'TAIL');
    assert.equal(r.getPseudoContent(node, '::before').text, 'LEGACY');
    assert.equal(r.getPseudoContent(node, 'after').text, 'TAIL');
  } finally {
    r.dispose();
  }
});

test('getPseudoContent returns null for non-matching selectors', () => {
  const r = createKernelTestHarness([{ selector: '.x::before', declarations: { content: '"X"' } }]);
  try {
    const x = el('div', { className: 'x' });
    const other = el('div', { className: 'y' });
    const parent = el('div', { children: [x] });
    r.resolveTree(parent, { viewport: VP });
    assert.equal(r.getPseudoContent(x, '::before', { viewport: VP }).text, 'X');
    assert.equal(r.getPseudoContent(other, '::before', { viewport: VP }), null);
    assert.equal(r.resolvePseudo(other, '::before', { viewport: VP }), null);
  } finally {
    r.dispose();
  }
});

test('getPseudoContent treats revert and revert-layer as no content like unset', () => {
  for (const kw of ['revert', 'revert-layer', 'REVERT']) {
    const r = createKernelTestHarness([
      { selector: '.x::before', declarations: { content: '"BASE"' } },
      { selector: '#y.x::before', declarations: { content: kw } },
    ]);
    try {
      const x = el('div', { className: 'x', id: 'y' });
      r.resolveTree(x, { viewport: VP });
      r.resolvePseudo(x, '::before', { viewport: VP });
      assert.equal(r.getPseudoContent(x, '::before'), null, `content: ${kw} must revert to no content`);
    } finally {
      r.dispose();
    }
  }
  const r2 = createKernelTestHarness([
    { selector: '.x::before', declarations: { content: '"BASE"' } },
    { selector: '.x::before', declarations: { content: 'unset' } },
  ]);
  try {
    const y = el('div', { className: 'x' });
    r2.resolveTree(y, { viewport: VP });
    r2.resolvePseudo(y, '::before', { viewport: VP });
    assert.equal(r2.getPseudoContent(y, '::before'), null);
  } finally {
    r2.dispose();
  }
});

test('getPseudoContent returns the cached content record until recomputation', () => {
  const r = createKernelTestHarness([{ selector: '.x::before', declarations: { content: '"STABLE"' } }]);
  try {
    const x = el('div', { className: 'x' });
    r.resolveTree(x, { viewport: VP });
    r.resolvePseudo(x, '::before', { viewport: VP });
    const a = r.getPseudoContent(x, '::before');
    const b = r.getPseudoContent(x, '::before');
    assert.equal(a, b);
    assert.equal(a.text, 'STABLE');
    r.resolvePseudo(x, '::before', { viewport: VP });
    assert.equal(r.getPseudoContent(x, '::before'), a);
  } finally {
    r.dispose();
  }
});
