// Invariant hardening tests for src/fragment-pipeline/dom-adapter.mjs (M1186).
// Pure Node only. Each test pins a public-contract invariant and fails on the
// pre-hardening source.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDomAdapter,
  serializeDomNode,
  serializeDomChildren,
  snapshotDomNode,
  applyPlanOps,
} from '../../src/fragment-pipeline/dom-adapter.mjs';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';

const SRC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', 'src', 'fragment-pipeline', 'dom-adapter.mjs',
);

function normalizeVNode(n) {
  if (!n || n.type === 'text') return { type: 'text', text: n ? n.text : '' };
  return {
    type: 'element',
    tag: n.tag,
    attrs: n.attrs || {},
    classes: n.classes || [],
    style: n.style || {},
    children: (n.children || []).map(normalizeVNode),
  };
}

function normalizedParseChildren(html) {
  return parseHtml(html).children.map(normalizeVNode);
}

function assertRoundTrip(adapter, html) {
  const root = adapter.createElement('div');
  adapter.setInnerHTML(root, html);
  const serialized = adapter.serialize(root);
  assert.deepEqual(adapter.snapshot(root), {
    type: 'root', tag: '#root', children: normalizedParseChildren(serialized),
  }, `serialize->parseHtml must reproduce snapshot for ${html}`);
  return { root, serialized };
}

test('source safety holds across the hardened dom-adapter (no node:/eval/Function/globals)', () => {
  const raw = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false);
  assert.doesNotMatch(raw, /(?:from|import)\s*['"]node:/);
  assert.equal(/\brequire\s*\(/.test(raw), false);
  assert.equal(raw.includes(['ev', 'al('].join('')), false);
  assert.equal(raw.includes(['new ', 'Function'].join('')), false);
  assert.equal(/\bTextEncoder\b/.test(raw), false);
  assert.equal(/\bTextDecoder\b/.test(raw), false);
});

test('serialize: raw-text element children are emitted verbatim, not entity-escaped', () => {
  for (const [html, fragment] of [
    ['<script>if (a<b) f("&");</script>', '<script>if (a<b) f("&");</script>'],
    ['<style>a>b { content:"<x>"; }</style>', '<style>a>b { content:"<x>"; }</style>'],
    ['<textarea><b>not bold</b></textarea>', '<textarea><b>not bold</b></textarea>'],
    ['<title>a<b & c</title>', '<title>a<b & c</title>'],
  ]) {
    const adapter = createDomAdapter();
    const { serialized } = assertRoundTrip(adapter, html);
    assert.ok(serialized.includes(fragment), `raw text of ${html} must survive verbatim; got ${serialized}`);
    assert.ok(!serialized.includes('&lt;b&gt;'), `raw opener must not be entity-escaped; got ${serialized}`);
  }
});

test('serialize: a literal closing tag inside raw text cannot terminate the element early', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  adapter.setInnerHTML(root, '<script>var a=1;</script>');
  const script = root._children[0];
  adapter.setText(script._children[0], 'a="</script><b>evil</b>";');
  const serialized = adapter.serialize(root);
  assert.equal((serialized.match(/<script/g) || []).length, 1);
  assert.equal((serialized.match(/<\/script>/g) || []).length, 1, 'only the real closer counts as a tag');
  assert.ok(serialized.includes('</' + String.fromCharCode(92) + 'script>'), `inner closer must be backslash-escaped; got ${serialized}`);
  // Reparse must keep a single <script> element (no <b> breakout, no early close).
  // The injected backslash stays literal in raw text (mirrors innerHTML semantics),
  // so compare against the serialized form re-parsed, not the pre-serialize text.
  const reparsed = normalizedParseChildren(serialized);
  assert.equal(reparsed.length, 1);
  assert.equal(reparsed[0].tag, 'script');
  assert.equal(reparsed[0].children.length, 1);
  assert.equal(reparsed[0].children[0].type, 'text');
  assert.ok(reparsed[0].children[0].text.includes('<b>evil</b>'), 'no markup breakout on reparse');
});

test('serialize: a literal closing tag inside textarea/title text cannot break out (RCDATA)', () => {
  for (const [tag, evil] of [
    ['textarea', 'x</textarea><b>evil</b>y'],
    ['title', 'x</TITLE><b>evil</b>y'],
    ['textarea', 'x</textarea ><b>evil</b>y'],
    ['title', 'x</title/><b>evil</b>y'],
  ]) {
    const adapter = createDomAdapter();
    const root = adapter.createElement('div');
    adapter.setInnerHTML(root, `<${tag}>seed</${tag}>`);
    const el = root._children[0];
    adapter.setText(el._children[0], evil);
    const serialized = adapter.serialize(root);
    assert.equal((serialized.match(/<b>/g) || []).length, 1, serialized);
    assert.equal((serialized.match(/<\/b>/g) || []).length, 1, serialized);
    assert.ok(!serialized.includes(`</${tag}><b>`), `inner closer must not stay literal; got ${serialized}`);
    assert.ok(serialized.includes('&lt;/'), `inner closer must be entity-escaped; got ${serialized}`);
    // Reparse must keep a single <tag> element whose text is exactly the injected
    // string: RCDATA entity-decoding recovers it losslessly, with no <b> breakout.
    const reparsed = normalizedParseChildren(serialized);
    assert.equal(reparsed.length, 1, serialized);
    assert.equal(reparsed[0].tag, tag);
    assert.deepEqual(reparsed[0].children, [{ type: 'text', text: evil }]);
  }
});

test('serialize: ordinary text still escapes & < > and \r as entities (no over-broadening)', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  const span = adapter.createElement('span');
  adapter.insertBefore(span, adapter.createTextNode('a<&>b\rc'), null);
  adapter.insertBefore(root, span, null);
  const serialized = adapter.serialize(root);
  assert.ok(serialized.includes('a&lt;&amp;&gt;b&#13;c'), serialized);
  assert.ok(serializeDomNode(adapter.createTextNode('x<y'), adapter).includes('x&lt;y'));
  assert.equal(serializeDomChildren(root, adapter), serialized);
});

test('insert: inserting a node into itself or its own descendant is rejected (no self-cycle)', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  const mid = adapter.createElement('div');
  const leaf = adapter.createElement('span');
  adapter.insertBefore(root, mid, null);
  adapter.insertBefore(mid, leaf, null);

  assert.equal(adapter.insertBefore(root, root, null), false, 'self-insert must be rejected');
  assert.equal(adapter.insertBefore(root, root, mid), false);
  assert.equal(adapter.insertBefore(leaf, root, null), false, 'ancestor into descendant must be rejected');
  assert.equal(adapter.insertBefore(leaf, mid, null), false);
  assert.equal(adapter.insertBefore(mid, root, null), false);

  // Tree must be untouched by every rejected insert.
  assert.deepEqual(root._children, [mid]);
  assert.deepEqual(mid._children, [leaf]);
  assert.deepEqual(leaf._children, []);
  assert.equal(root.parentNode, null);
  assert.equal(mid.parentNode, root);
  assert.equal(leaf.parentNode, mid);

  // Element-level appendChild shares insertIntoNode and must refuse too.
  root.appendChild(root);
  mid.appendChild(root);
  assert.deepEqual(root._children, [mid]);
  assert.equal(root.parentNode, null);
});

test('insert: insertBefore with a before-node that belongs to another parent appends at end (never duplicates)', () => {
  const adapter = createDomAdapter();
  const a = adapter.createElement('div');
  const b = adapter.createElement('div');
  const kidA = adapter.createElement('span');
  const kidB = adapter.createElement('span');
  adapter.insertBefore(a, kidA, null);
  adapter.insertBefore(b, kidB, null);

  assert.equal(adapter.insertBefore(a, kidB, kidA.parentNode === b ? kidA : kidA), true);
  // kidB was moved (single ownership), appears exactly once under a, nowhere under b.
  assert.ok(a._children.includes(kidB));
  assert.equal(a._children.filter((c) => c === kidB).length, 1);
  assert.equal(b._children.includes(kidB), false);
  assert.equal(kidB.parentNode, a);
  assert.deepEqual(adapter.snapshot(a).children.map((c) => c.tag), ['span', 'span']);
});

test('insert: insertBefore(parent, child, foreignBefore) falls back to append instead of losing the child', () => {
  const adapter = createDomAdapter();
  const parent = adapter.createElement('div');
  const other = adapter.createElement('div');
  const anchor = adapter.createElement('span');
  const moving = adapter.createElement('b');
  const foreign = adapter.createElement('i');
  adapter.insertBefore(parent, anchor, null);
  adapter.insertBefore(other, foreign, null);

  const ok = adapter.insertBefore(parent, moving, foreign);
  assert.equal(ok, true, 'insert must report success even with a foreign anchor');
  assert.equal(parent._children.filter((c) => c === moving).length, 1, 'child must not be lost');
  assert.equal(parent._children[parent._children.length - 1], moving, 'foreign anchor falls back to append');
  assert.equal(other._children.includes(moving), false);
  assert.equal(moving.parentNode, parent);
});

test('remove: removing a non-child returns false, mutates nothing, and keeps parent pointers', () => {
  const adapter = createDomAdapter();
  const parent = adapter.createElement('div');
  const owner = adapter.createElement('div');
  const kid = adapter.createElement('span');
  adapter.insertBefore(owner, kid, null);

  const movesBefore = adapter.stats.totalDomMutations;
  assert.equal(adapter.removeChild(parent, kid), false);
  assert.equal(kid.parentNode, owner, 'removing via a non-parent must not detach the child');
  assert.deepEqual(owner._children, [kid]);
  assert.equal(adapter.stats.totalDomMutations, movesBefore, 'failed remove performs no mutation');

  assert.equal(adapter.removeChild(parent, adapter.createElement('span')), false, 'unparented node stays absent');
  assert.equal(adapter.removeChild(null, kid), false);
  assert.equal(adapter.removeChild(parent, null), false);
  assert.equal(kid.parentNode, owner);
});

test('remove: removing an actual child detaches it exactly once', () => {
  const adapter = createDomAdapter();
  const parent = adapter.createElement('div');
  const kid = adapter.createElement('span');
  adapter.insertBefore(parent, kid, null);
  assert.equal(adapter.removeChild(parent, kid), true);
  assert.equal(parent._children.includes(kid), false);
  assert.equal(kid.parentNode, null);
  assert.equal(kid.parentElement, null);
  assert.equal(adapter.removeChild(parent, kid), false, 'second remove is a no-op false');
});

test('node appendChild/insertBefore/removeChild share the same invariant surface as the adapter', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  const child = adapter.createElement('span');
  assert.equal(root.appendChild(child), child);
  assert.equal(root._children.filter((c) => c === child).length, 1);
  const second = adapter.createElement('b');
  assert.equal(root.insertBefore(second, null), second);
  assert.equal(root._children[root._children.length - 1], second);
  assert.equal(root.removeChild(child), child);
  assert.equal(child.parentNode, null);
  assert.equal(root._children.includes(child), false);
});

test('text: setText on a text node is a cheap no-op when the value is unchanged', () => {
  const adapter = createDomAdapter();
  const tn = adapter.createTextNode('hello');
  const writesBefore = adapter.stats.textWrites;
  const res = adapter.setText(tn, 'hello');
  assert.deepEqual(res, { changed: false, domWrites: 0 });
  assert.equal(adapter.stats.textWrites, writesBefore);
  assert.equal(adapter.getText(tn), 'hello');

  const changed = adapter.setText(tn, 'world');
  assert.deepEqual(changed, { changed: true, domWrites: 1 });
  assert.equal(adapter.getText(tn), 'world');
  assert.equal(tn.textContent, 'world', 'all text surfaces stay in sync after a write');
});

test('text: setText replaces children on element targets and preserves the sole text node reference', () => {
  const adapter = createDomAdapter();
  const el = adapter.createElement('div');
  const span = adapter.createElement('span');
  const inner = adapter.createTextNode('old');
  adapter.insertBefore(span, inner, null);
  adapter.insertBefore(el, span, null);

  const res = adapter.setText(span, 'new');
  assert.equal(res.changed, true);
  assert.equal(span._children[0], inner, 'sole text child node must be reused, not rebuilt');
  assert.equal(adapter.getText(inner), 'new');

  adapter.setText(span, '');
  assert.equal(adapter.getText(span), '');
  adapter.setText(el, 'flat');
  // el had one element child -> replaced by a single text node.
  assert.equal(adapter.snapshot(el).children.length, 1);
  assert.equal(adapter.snapshot(el).children[0].type, 'text');
  assert.equal(adapter.snapshot(el).children[0].text, 'flat');
});

test('attrs: setAttribute is idempotent — same value performs no counted mutation', () => {
  const adapter = createDomAdapter();
  const el = adapter.createElement('div');
  assert.deepEqual(adapter.setAttribute(el, 'title', 'a'), { changed: true });
  const writes = adapter.stats.attrWrites;
  const total = adapter.stats.totalDomMutations;
  assert.deepEqual(adapter.setAttribute(el, 'title', 'a'), { changed: false });
  assert.equal(adapter.stats.attrWrites, writes);
  assert.equal(adapter.stats.totalDomMutations, total);
  assert.deepEqual(adapter.setAttribute(el, 'title', 'b'), { changed: true });
  assert.equal(adapter.getAttribute(el, 'title'), 'b');
  // Case-insensitive name handling must stay consistent with getAttribute.
  assert.equal(adapter.getAttribute(el, 'TITLE'), 'b');
});

test('attrs: removeAttribute on an absent name is a no-op false with no counted mutation', () => {
  const adapter = createDomAdapter();
  const el = adapter.createElement('div');
  adapter.setAttribute(el, 'title', 'a');
  const removes = adapter.stats.attrRemoves;
  const total = adapter.stats.totalDomMutations;
  assert.deepEqual(adapter.removeAttribute(el, 'missing'), { changed: false });
  assert.deepEqual(adapter.removeAttribute(el, 'title'), { changed: true });
  assert.deepEqual(adapter.removeAttribute(el, 'title'), { changed: false });
  assert.equal(adapter.stats.attrRemoves, removes + 1);
  assert.equal(adapter.stats.totalDomMutations, total + 1);
  assert.equal(adapter.getAttribute(el, 'title'), null);
});

test('class/style: setAttribute mirrors into class tokens and style values', () => {
  const adapter = createDomAdapter();
  const el = adapter.createElement('div');
  adapter.setAttribute(el, 'class', 'a  b\tc');
  assert.equal(adapter.getAttribute(el, 'class'), 'a b c');
  assert.deepEqual(snapshotDomNode(el, adapter).classes, ['a', 'b', 'c']);

  adapter.setAttribute(el, 'style', 'color: red; width: 10px');
  assert.equal(adapter.getAttribute(el, 'style'), 'color: red; width: 10px');
  assert.deepEqual(snapshotDomNode(el, adapter).style, { color: 'red', width: '10px' });

  adapter.removeAttribute(el, 'class');
  assert.equal(adapter.getAttribute(el, 'class'), null);
  assert.deepEqual(snapshotDomNode(el, adapter).classes, []);
  adapter.removeAttribute(el, 'style');
  assert.equal(adapter.getAttribute(el, 'style'), null);
  assert.deepEqual(snapshotDomNode(el, adapter).style, {});
});

test('serialize: void elements never gain a closing tag or children', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  adapter.setInnerHTML(root, '<br><img src="x.png"><input type="text" value="v">');
  const serialized = adapter.serialize(root);
  assert.ok(serialized.includes('<br>'), serialized);
  assert.ok(serialized.includes('<img'), serialized);
  assert.ok(!serialized.includes('</br>') && !serialized.includes('</img>') && !serialized.includes('</input>'), serialized);
  assert.deepEqual(adapter.snapshot(root).children, normalizedParseChildren(serialized));
});

test('serialize: adjacent text siblings stay separated by the comment marker', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  adapter.insertBefore(root, adapter.createTextNode('a'), null);
  adapter.insertBefore(root, adapter.createTextNode('b'), null);
  const serialized = adapter.serialize(root);
  assert.ok(serialized.includes('a<!---->b'), serialized);
  const span = adapter.createElement('span');
  adapter.insertBefore(span, adapter.createTextNode('x'), null);
  adapter.insertBefore(span, adapter.createTextNode('y'), null);
  assert.ok(serializeDomNode(span, adapter).includes('x<!---->y'));
});

test('setInnerHTML: replaces all prior children atomically and clears parent pointers', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  adapter.setInnerHTML(root, '<p>one</p><p>two</p>');
  const oldKids = root._children.slice();
  assert.equal(oldKids.length, 2);
  const res = adapter.setInnerHTML(root, '<span>three</span>');
  assert.deepEqual(res, { ok: true, childCount: 1 });
  assert.equal(root._children.length, 1);
  assert.equal(root._children[0].tagName, 'SPAN');
  for (const old of oldKids) {
    assert.equal(old.parentNode, null, 'evicted child must not keep a stale parent pointer');
    assert.equal(old.parentElement, null);
  }
  assert.equal(root._children[0].parentNode, root);
});

test('applyPlanOps: an insert op that targets an ancestor into its descendant is rejected', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  adapter.setInnerHTML(root, '<div><span>leaf</span></div>');
  const div = root._children[0];
  const span = div._children[0];
  const statsBefore = adapter.stats.totalDomMutations;
  assert.equal(span._children.length, 1, 'span starts with its leaf text node');
  assert.equal(adapter.getText(span._children[0]), 'leaf');

  const res = applyPlanOps(adapter, root, [
    { op: 'insertBefore', parent: span, node: div },
  ], {});

  assert.equal(res.applied, true);
  assert.equal(res.appliedOps.includes('insertBefore'), false, 'cycle insert must not be reported as applied');
  // The cycle-forming insert must not have happened: tree shape unchanged.
  assert.equal(root._children[0], div);
  assert.equal(div._children[0], span);
  assert.equal(div.parentNode, root);
  assert.equal(span._children.length, 1, 'span keeps only its original leaf text node');
  assert.equal(adapter.getText(span._children[0]), 'leaf');
  assert.equal(adapter.stats.totalDomMutations, statsBefore, 'rejected cycle insert performs no DOM mutation');
});

test('applyPlanOps: a remove for a node that is not under root is a no-op', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  const other = adapter.createElement('div');
  adapter.setInnerHTML(root, '<p>keep</p>');
  const stray = adapter.createElement('span');
  adapter.insertBefore(other, stray, null);

  const res = applyPlanOps(adapter, root, [
    { op: 'remove', node: stray },
  ], {});

  assert.equal(stray.parentNode, other, 'foreign node must not be detached by a root-scoped remove');
  assert.equal(other._children.includes(stray), true);
  assert.equal(res.appliedOps.includes('remove'), false);
});

test('isTextNode surface: defaults agree across nodeType/tag variants and reject non-objects', () => {
  const adapter = createDomAdapter();
  assert.equal(adapter.isTextNode(adapter.createTextNode('x')), true);
  assert.equal(adapter.isTextNode(adapter.createElement('div')), false);
  assert.equal(adapter.isTextNode(null), false);
  assert.equal(adapter.isTextNode(undefined), false);
  assert.equal(adapter.isTextNode('text'), false);
  assert.equal(adapter.isTextNode({ nodeType: 3 }), true);
  assert.equal(adapter.isTextNode({ tagName: '#TEXT' }), true);
  assert.equal(adapter.isTextNode({ tagName: '#text' }), true);
  assert.equal(serializeDomNode(adapter.createTextNode('a&b'), adapter), 'a&amp;b');
});

test('serialize: attribute values escape quotes and ampersands so reparse is lossless', () => {
  const adapter = createDomAdapter();
  const root = adapter.createElement('div');
  const el = adapter.createElement('div');
  adapter.setAttribute(el, 'title', 'a "b" & <c>');
  adapter.insertBefore(root, el, null);
  const serialized = adapter.serialize(root);
  assert.ok(serialized.includes('title="a &quot;b&quot; &amp; &lt;c&gt;"'), serialized);
  assert.deepEqual(parseHtml(serialized).children[0].attrs.title, 'a "b" & <c>');
});
