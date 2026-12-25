import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  tokenizeHtml,
  parseHtml,
  parseTemplate,
  serializeHtml,
  serializeNodeToHtml,
  nodeToHtml,
  textContentOf,
  commentDataFromRaw,
  shapeKeysOfPlan,
} from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import { classifyFragmentUpdate, extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { createMs1Pipeline } from '../../tools/ms1/pipeline.mjs';
import { generateP0Cases } from '../../tools/dom-p0-verify/cases.mjs';
import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKELETON_PATH = path.resolve(TEST_DIR, '../../src/reconcile/skeleton.mjs');
const RECONCILE_PATH = path.resolve(TEST_DIR, '../../src/reconcile/reconcile.mjs');

function elementTags(node) {
  return (node.children || []).filter((c) => c.type === 'element').map((c) => c.tag);
}

function nodeSummary(node) {
  if (node.type === 'text') return { type: 'text', text: node.text };
  if (node.type === 'comment') return { type: 'comment', text: node.text };
  return { type: node.type, tag: node.tag, children: (node.children || []).map(nodeSummary) };
}

function applyVirtualOps(oldTree, ops) {
  const clone = structuredClone(oldTree);
  const findParentAndIndex = (root, target) => {
    const search = (parent) => {
      const kids = parent.children || [];
      for (let i = 0; i < kids.length; i += 1) {
        if (kids[i].id === target.id) return { arr: kids, index: i };
      }
      for (const k of kids) {
        if (k.children) {
          const found = search(k);
          if (found) return found;
        }
      }
      return null;
    };
    return search(root);
  };
  const locate = (ref) => {
    if (!ref) return null;
    if (ref.type === 'root' || ref.tag === '#root') return { arr: clone.children, index: -1 };
    return findParentAndIndex(clone, ref);
  };
  for (const op of ops) {
    if (op.op === 'reuse') continue;
    if (op.op === 'updateText') {
      const info = locate(op.node);
      info.arr[info.index].text = op.text;
    } else if (op.op === 'updateComment') {
      const info = locate(op.node);
      info.arr[info.index].text = op.text;
    } else if (op.op === 'remove') {
      const info = locate(op.node);
      info.arr.splice(info.index, 1);
    } else if (op.op === 'insertBefore' || op.op === 'moveBefore') {
      const p = locate(op.parent);
      if (op.op === 'moveBefore') {
        const cur = findParentAndIndex(clone, op.node);
        cur.arr.splice(cur.index, 1);
      }
      const arr = p.arr;
      const at = op.before == null ? arr.length : arr.findIndex((n) => n.id === op.before.id);
      arr.splice(at, 0, structuredClone(op.node));
    } else if (op.op === 'replaceNode') {
      const info = locate(op.oldNode);
      info.arr[info.index] = structuredClone(op.node);
    } else {
      assert.fail(`unexpected op ${op.op}`);
    }
  }
  return clone;
}

test('HTML5 stray </p> recovery: in-scope check, empty <p></p> insertion and no false generation for other stray end tags', () => {
  const cases = [
    ['<p>para<div>block</div></p>', '<p>para</p><div>block</div><p></p>', 'parablock', ['p', 'div', 'p']],
    ['<p>a</p></p>', '<p>a</p><p></p>', 'a', ['p', 'p']],
    ['<div>x</div></p>', '<div>x</div><p></p>', 'x', ['div', 'p']],
    ['<p>hello <span>world</span></p>', '<p>hello <span>world</span></p>', 'hello world', ['p']],
    ['<p>one<p>two', '<p>one</p><p>two</p>', 'onetwo', ['p', 'p']],
    ['</p>', '<p></p>', '', ['p']],
    ['<div><p>a</div></p>', '<div><p>a</p></div><p></p>', 'a', ['div', 'p']],
    ['<div><span></p></div>', '<div><span><p></p></span></div>', '', ['div']],
    ['<p><span>text</p>after', '<p><span>text</span></p>after', 'textafter', ['p']],
    ['<ul><li></p>', '<ul><li><p></p></li></ul>', '', ['ul']],
  ];
  for (const [html, expectedHtml, expectedText, expectedTags] of cases) {
    const root = parseHtml(html);
    assert.equal(serializeHtml(root), expectedHtml, `parseHtml(${JSON.stringify(html)}) serialization`);
    assert.equal(textContentOf(root), expectedText, `parseHtml(${JSON.stringify(html)}) textContent`);
    assert.deepEqual(elementTags(root), expectedTags, `parseHtml(${JSON.stringify(html)}) root element tags`);

    const tpl = parseTemplate(html);
    assert.equal(serializeHtml(tpl.root), expectedHtml, `parseTemplate(${JSON.stringify(html)}) serialization`);
  }

  const c1 = parseHtml('<p>para<div>block</div></p>');
  assert.equal(c1.children.length, 3);
  assert.deepEqual(c1.children.map(nodeSummary), [
    { type: 'element', tag: 'p', children: [{ type: 'text', text: 'para' }] },
    { type: 'element', tag: 'div', children: [{ type: 'text', text: 'block' }] },
    { type: 'element', tag: 'p', children: [] },
  ]);

  // Stray non-p close tags never fabricate elements.
  const strayNonPCases = [
    ['</div>', ''],
    ['<p>x</p></div>', '<p>x</p>'],
    ['<div>x</div></span></br></section>', '<div>x</div>'],
    ['</ul><p>a</p></ol>', '<p>a</p>'],
  ];
  for (const [html, expected] of strayNonPCases) {
    const root = parseHtml(html);
    assert.equal(serializeHtml(root), expected, `no fabricated elements for ${JSON.stringify(html)}`);
    assert.equal(serializeHtml(parseTemplate(html).root), expected, `parseTemplate stray close for ${JSON.stringify(html)}`);
  }
  assert.equal(serializeHtml(parseHtml('</div><p>x</p></span>')), '<p>x</p>');
  assert.equal(serializeHtml(parseHtml('</div>')), '');

  // HTML5 button scope: a <p> above an open <button> is out of scope, so </p> appends an empty p
  // inside the button without popping the button or the outer p.
  assert.equal(
    serializeHtml(parseHtml('<p><button></p>')),
    '<p><button><p></p></button></p>',
  );
  assert.equal(
    serializeHtml(parseHtml('<button><p></button></p>')),
    '<button><p></p></button><p></p>',
  );
});

test('HTML comments preserved in parseHtml with preserveComments:true: node shape, boundary texts, textContent and serialization match Chrome', () => {
  const rootComment = parseHtml('<!-- note -->', { preserveComments: true });
  assert.equal(rootComment.children.length, 1);
  const cn = rootComment.children[0];
  assert.equal(cn.type, 'comment');
  assert.equal(cn.nodeType, 8);
  assert.equal(cn.tag, '#comment');
  assert.equal(cn.text, ' note ');
  assert.equal(cn.data, ' note ');
  assert.equal(cn.nodeValue, ' note ');
  assert.equal(serializeHtml(rootComment), '<!-- note -->');
  assert.equal(textContentOf(rootComment), '', 'container textContent excludes comment data');
  assert.equal(textContentOf(cn), ' note ', 'comment node own textContent/data is its data');

  const inDiv = parseHtml('<div>a<!--c-->b</div>', { preserveComments: true });
  const div = inDiv.children[0];
  assert.deepEqual(div.children.map(nodeSummary), [
    { type: 'text', text: 'a' },
    { type: 'comment', text: 'c' },
    { type: 'text', text: 'b' },
  ], 'text nodes on both sides of the comment stay separate and unmerged');
  assert.equal(serializeHtml(inDiv), '<div>a<!--c-->b</div>');
  assert.equal(serializeHtml(div), '<div>a<!--c-->b</div>');
  assert.equal(textContentOf(inDiv), 'ab');
  assert.equal(textContentOf(div), 'ab');

  const inUl = parseHtml('<ul><!--item--><li>x</li></ul>', { preserveComments: true });
  assert.equal(inUl.children[0].children.length, 2);
  assert.equal(inUl.children[0].children[0].type, 'comment');
  assert.equal(inUl.children[0].children[0].text, 'item');
  assert.equal(serializeHtml(inUl), '<ul><!--item--><li>x</li></ul>');
  assert.equal(textContentOf(inUl), 'x');

  // M102 html-029 structure: Chrome innerHTML keeps <!--c--> and textContent is 'Hello &  world ' (two spaces).
  const html029 = parseHtml('Hello &amp; <!--c--> world ', { preserveComments: true });
  assert.equal(textContentOf(html029), 'Hello &  world ');
  assert.equal(serializeHtml(html029), 'Hello &amp; <!--c--> world ');
  const rootKids = html029.children;
  assert.equal(rootKids.length, 3);
  assert.equal(rootKids[0].text, 'Hello & ');
  assert.equal(rootKids[1].text, 'c');
  assert.equal(rootKids[2].text, ' world ');

  // Text nodes separated by adjacent comments are not merged either.
  assert.equal(serializeHtml(parseHtml('<div>a<!--1--><!--2-->b</div>', { preserveComments: true })), '<div>a<!--1--><!--2-->b</div>');
  assert.equal(textContentOf(parseHtml('<div>a<!--1--><!--2-->b</div>', { preserveComments: true })), 'ab');

  // Backwards-compatible default (preserveComments defaults to false).
  const defaultTree = parseHtml('<div>a<!--c-->b</div>');
  const noComments = parseHtml('<div>a<!--c-->b</div>', { preserveComments: false });
  assert.deepEqual(defaultTree, noComments);
  assert.equal(serializeHtml(noComments), '<div>ab</div>');
  assert.deepEqual(elementTags(noComments), ['div']);
  assert.deepEqual(noComments.children[0].children.map(nodeSummary), [
    { type: 'text', text: 'a' },
    { type: 'text', text: 'b' },
  ], 'even when comments are filtered, text on opposite sides of a comment is never merged into one node');
  assert.equal(textContentOf(noComments), 'ab');
});

test('HTML comment tokenizer handles abrupt closings, bang closings, EOF and never parses markup or entities inside comments', () => {
  const tokenEdges = [
    ['<!-->', '<!---->', ''],
    ['<!--->', '<!---->', ''],
    ['<!---->', '<!---->', ''],
    ['<!--abc', '<!--abc-->', 'abc'],
    ['<!--abc--', '<!--abc-->', 'abc'],
    ['<!--abc-', '<!--abc-->', 'abc'],
    ['<!--a--!>b', '<!--a--!>b', 'a'],
    ['<!--a--b-->', '<!--a--b-->', 'a--b'],
    ['<!--a-->b', '<!--a-->b', 'a'],
  ];
  for (const [input, expectedSer, expectedData] of tokenEdges) {
    const toks = tokenizeHtml(input);
    assert.equal(toks[0].type, 'comment');
    assert.equal(toks[0].data, expectedData, `token data for ${JSON.stringify(input)}`);
    assert.equal(commentDataFromRaw(toks[0].raw), expectedData);
    const parsed = parseHtml(input, { preserveComments: true });
    const commentSer = serializeNodeToHtml(parsed.children[0]);
    if (input.endsWith('b') && input.includes('--!>')) {
      assert.equal(commentSer, '<!--a-->');
      assert.equal(serializeHtml(parsed), '<!--a-->b');
    } else if (input === '<!--a-->b') {
      assert.equal(serializeHtml(parsed), '<!--a-->b');
    } else {
      assert.equal(commentSer, expectedSer, `comment serialization for ${JSON.stringify(input)}`);
    }
  }

  const hostileComment = '<div><!--<script>globalThis.__m107Pwn = 1;</script>&lt;b&gt;--></div>';
  globalThis.__m107Pwn = undefined;
  const tpl = parseTemplate(hostileComment);
  assert.equal(tpl.flags.hasScriptTag, false, 'script tag inside comment must not set hasScriptTag flag');
  assert.equal(elementTags(tpl.root).join(','), 'div', 'no script element created inside comment');

  const concrete = parseHtml(hostileComment, { preserveComments: true });
  const divKids = concrete.children[0].children;
  assert.equal(divKids.length, 1);
  assert.equal(divKids[0].type, 'comment');
  assert.equal(divKids[0].text, '<script>globalThis.__m107Pwn = 1;</script>&lt;b&gt;');
  assert.equal(
    serializeHtml(concrete),
    '<div><!--<script>globalThis.__m107Pwn = 1;</script>&lt;b&gt;--></div>',
    'comment body is verbatim (entities not decoded, tags not parsed)',
  );
  assert.equal(textContentOf(concrete), '');
  assert.equal(globalThis.__m107Pwn, undefined, 'script inside comment is never executed');
});

test('parseTemplate comment contracts: backward-compatible skeleton default, host fallback, and preserveComments option', () => {
  // Default template contract: plan tree omits comments (preserving fragment anchor semantics and
  // shape keys), flags hasComments, marks comment templates ineligible for fast reconcile, and
  // planReconcile returns fullReplace so the host innerHTML HTML5 parser handles comments natively.
  const tplDefault = parseTemplate('<div>a<!--c-->b</div>');
  assert.equal(tplDefault.hasComments, true);
  assert.equal(tplDefault.preserveComments, false);
  assert.equal(tplDefault.fastEligible, false);
  assert.equal(tplDefault.ineligibleReason, 'comment-nodes');
  assert.deepEqual(tplDefault.root.children[0].children.map((n) => n.type), ['text', 'text']);
  const fr = planReconcile(null, tplDefault, {});
  assert.equal(fr.fullReplace, true);
  assert.equal(fr.reason, 'ineligible-template:comment-nodes');
  assert.deepEqual(fr.ops, [{ op: 'fullReplace', reason: 'ineligible-template:comment-nodes' }]);
  assert.equal(parseTemplate('<div>${x}<!-- c -->${y}</div>').root.children[0].children.length, 2, 'comment between text slots does not create phantom text nodes');

  // Explicit preserveComments option on parseTemplate (and on input object).
  const tplKeep = parseTemplate('<div>a<!--c-->b<span>${label}</span></div>', { preserveComments: true });
  assert.equal(tplKeep.hasComments, true);
  assert.equal(tplKeep.preserveComments, true);
  assert.equal(tplKeep.ineligibleReason, 'comment-nodes');
  assert.deepEqual(tplKeep.root.children[0].children.map((n) => n.type), ['text', 'comment', 'text', 'element']);
  assert.equal(tplKeep.root.children[0].children[1].text, 'c');
  assert.equal(
    serializeHtml(tplKeep.root, { slotData: { label: 'L1' } }),
    '<div>a<!--c-->b<span>L1</span></div>',
  );

  const tplObjKeep = parseTemplate({ html: '<p><!--k-->x</p>', preserveComments: true });
  assert.deepEqual(tplObjKeep.root.children[0].children[0].text, 'k');

  // Shape keys never depend on comment presence or comment content.
  const bare = parseTemplate('<div><span>${x}</span></div>');
  const commented = parseTemplate('<div><!--c1--><span>${x}</span><!--c2--></div>', { preserveComments: true });
  const commentedDifferent = parseTemplate('<div><!--other--><span>${x}</span></div>', { preserveComments: true });
  assert.equal(commented.componentShapeKey, bare.componentShapeKey);
  assert.equal(commented.tagShapeKey, bare.tagShapeKey);
  assert.equal(commentedDifferent.componentShapeKey, bare.componentShapeKey);
  assert.equal(shapeKeysOfPlan(parseHtml('<div><!--x--><span>a</span></div>').children.length ? parseTemplate('<div><span>a</span></div>').root : null).componentShapeKey, bare.componentShapeKey);
  assert.equal(parseHtml('<div>a<!--1-->b</div>', { preserveComments: true }).shapeKey, parseHtml('<div>a<!--2-->b</div>', { preserveComments: true }).shapeKey);
  assert.equal(parseHtml('<div><span>a</span></div>').shapeKey, bare.componentShapeKey);

  // Pure virtual-tree reconcile with preserveComments + allowIneligible reuses comments and
  // keeps adjacent text nodes distinct across multiple writes.
  const cmtTpl = parseTemplate('<div class="box">a<!--static-->${msg}<!--${note}--></div>', { preserveComments: true });
  // Dynamic `${...}` inside an HTML comment is not an HTML slot (HTML5 comments are raw text).
  assert.equal(cmtTpl.slots.length, 1);

  const dynCmt = parseTemplate('<div>${left}<!--note-->${right}</div>', { preserveComments: true });
  const r0 = planReconcile(null, dynCmt, { left: 'X', right: 'Y' }, { allowIneligible: true });
  assert.equal(r0.fullReplace, false);
  assert.equal(serializeHtml(r0.tree), '<div>X<!--note-->Y</div>');
  assert.equal(textContentOf(r0.tree), 'XY');

  const betweenTpl = parseTemplate('<div>a<!--mid-->${v}b</div>', { preserveComments: true });
  const p0 = planReconcile(null, betweenTpl, { v: '1' }, { allowIneligible: true });
  const p1 = planReconcile(p0.tree, betweenTpl, { v: '2' }, { allowIneligible: true });
  assert.equal(p1.fullReplace, false);
  assert.equal(serializeHtml(p1.tree), '<div>a<!--mid-->2b</div>');
  assert.equal(textContentOf(p1.tree), 'a2b');
  const p2 = planReconcile(p1.tree, betweenTpl, { v: '2' }, { allowIneligible: true });
  assert.deepEqual(p2.ops.map((o) => o.op), ['reuse']);
  const simulated = applyVirtualOps(p1.tree, p1.ops);
  assert.deepEqual(simulated, p1.tree, 'ops applied to old virtual tree reproduce new tree');

  // Changing static comment text emits updateComment and keeps node identity id.
  const tA = parseTemplate('<div><!--one-->x</div>', { preserveComments: true });
  const tB = parseTemplate('<div><!--two-->x</div>', { preserveComments: true });
  const m0 = planReconcile(null, tA, {}, { allowIneligible: true });
  const m1 = planReconcile(m0.tree, tB, {}, { allowIneligible: true });
  assert.equal(m1.fullReplace, false);
  assert.ok(m1.ops.some((o) => o.op === 'updateComment'));
  assert.equal(serializeHtml(applyVirtualOps(m0.tree, m1.ops)), '<div><!--two-->x</div>');
  assert.equal(m1.tree.children[0].children[0].id, m0.tree.children[0].children[0].id);
});

test('HTML5 input stream newline normalization (\\r\\n and \\r -> \\n) is consistent across tokenizeHtml, parseHtml and parseTemplate', () => {
  const src = '<p>a\r\nb\rc</p>';
  const htmlRoot = parseHtml(src);
  assert.equal(htmlRoot.children[0].children[0].text, 'a\nb\nc');
  assert.equal(serializeHtml(htmlRoot), '<p>a\nb\nc</p>');
  assert.equal(textContentOf(htmlRoot), 'a\nb\nc');

  const tpl = parseTemplate(src);
  assert.equal(tpl.root.children[0].children[0].parts[0].value, 'a\nb\nc');
  assert.equal(serializeHtml(tpl.root), '<p>a\nb\nc</p>');

  const toks = tokenizeHtml(src);
  assert.deepEqual(toks.map((t) => (t.type === 'text' ? t.text : t.raw)), ['<p>', 'a\nb\nc', '</p>']);
  const toksRaw = tokenizeHtml(src, { normalizeNewlines: false });
  assert.equal(toksRaw[1].text, 'a\r\nb\rc', 'normalizeNewlines:false opt-out preserves raw CR');

  // Attribute values, comments, raw text and interpolation expressions also see normalized newlines.
  assert.equal(parseHtml('<div title="a\r\nb\rc">t\r\nu</div>').children[0].attrs.title, 'a\nb\nc');
  assert.equal(serializeHtml(parseHtml('<!--a\r\nb\rc-->', { preserveComments: true })), '<!--a\nb\nc-->');
  assert.equal(parseHtml('<script>var x = "a\r\nb";</script>').children[0].children[0].text, 'var x = "a\nb";');

  const interp = parseTemplate('<div>${a\r\n  + b}</div>');
  assert.equal(interp.fastEligible, true);
  assert.equal(interp.slots[0].expr, 'a\n  + b');

  // HTML5 spec: character references are decoded AFTER input stream preprocessing, so &#13; stays CR.
  assert.equal(parseHtml('<p>&#13;</p>').children[0].children[0].text, '\r');
});

test('serialization security and determinism: text nodes never bypass escaping and comment data cannot break out of <!--...-->', () => {
  // Entity-encoded markup stays plain text and serializes back escaped.
  const encoded = '<div>&lt;img src=x onerror=1&gt;</div>';
  const parsedEncoded = parseHtml(encoded);
  assert.equal(parsedEncoded.children[0].children.length, 1);
  assert.equal(parsedEncoded.children[0].children[0].type, 'text');
  assert.equal(parsedEncoded.children[0].children[0].text, '<img src=x onerror=1>');
  assert.equal(elementTags(parsedEncoded.children[0]).length, 0, 'no img element materialized from encoded text');
  assert.equal(serializeHtml(parsedEncoded), encoded);

  // Literal `-->` text is plain text (escaped `>`), never comment markup.
  const dashText = parseHtml('<p>--&gt;&lt;script&gt;window.__xss=1&lt;/script&gt;</p>');
  assert.equal(dashText.children[0].children[0].type, 'text');
  const serDash = serializeHtml(dashText);
  assert.ok(serDash.includes('&lt;script&gt;'), 'script text must be entity-escaped');
  assert.ok(!serDash.includes('<!--'));

  // Hostile constructed comment data containing `-->` or `--!>` is neutralized so it can never
  // terminate the comment early and expose `<script>` to an HTML parser.
  const hostileCommentNode = { type: 'comment', text: '--><script>globalThis.__m107Xss = 1;</script>' };
  const serHostile = serializeNodeToHtml(hostileCommentNode);
  assert.ok(serHostile.startsWith('<!--') && serHostile.endsWith('-->'));
  assert.equal((serHostile.match(/-->/g) || []).length, 1, 'only the trailing delimiter is a raw -->');
  assert.ok(!serHostile.slice(0, -3).includes('--!>'));

  const hostileBang = serializeNodeToHtml({ type: 'comment', text: 'x--!><script>x()</script>' });
  assert.equal((hostileBang.match(/-->/g) || []).length, 1);
  assert.equal(hostileBang.slice(0, -3).includes('--!>'), false);

  // Serialization determinism & round-trip idempotence.
  const sample = '<div class="b a" title="a &quot;b&quot;">x &amp; y<!-- note --><br><p>a</p></p>';
  const first = serializeHtml(parseHtml(sample, { preserveComments: true }));
  const second = serializeHtml(parseHtml(sample, { preserveComments: true }));
  assert.equal(first, second);
  assert.equal(serializeHtml(parseHtml(first, { preserveComments: true })), first);
  assert.equal(nodeToHtml(parseHtml(sample, { preserveComments: true }).children[0]), nodeToHtml(parseHtml(first, { preserveComments: true }).children[0]));

  // Raw-text elements (script/style) are not entity-escaped on serialization; normal text is.
  const raw = parseHtml('<style>.a > .b { content: "&amp;"; }</style><p>a &gt; b &amp; c</p>');
  assert.equal(
    serializeHtml(raw),
    '<style>.a > .b { content: "&amp;"; }</style><p>a &gt; b &amp; c</p>',
  );
});

test('src/reconcile files keep pure LF and browser-safe hygiene', () => {
  for (const file of [SKELETON_PATH, RECONCILE_PATH]) {
    const buf = readFileSync(file);
    assert.equal(buf.includes(13), false, `${path.basename(file)} must contain pure LF line endings`);
    const src = buf.toString('utf8');
    assert.equal(/from\s+['"]node:/.test(src), false);
    assert.equal(src.includes('eval('), false);
    assert.equal(src.includes('new Function'), false);
    assert.equal(src.includes('TextEncoder'), false);
    assert.equal(src.includes('TextDecoder'), false);
  }
});

test('parseHtml default contract (preserveComments omitted or false) matches base element+text schema, ids and unmerged boundary texts', () => {
  const html = '<ul><li>a<!--c-->b</li><!--mid--><li>c</li></ul>';
  const def = parseHtml(html);
  const explicitFalse = parseHtml(html, { preserveComments: false });
  assert.deepEqual(def, explicitFalse);
  assert.equal(def.children.length, 1);
  const ul = def.children[0];
  assert.equal(ul.id, 'n1');
  assert.equal(ul.tag, 'ul');
  assert.deepEqual(ul.children.map((n) => ({ id: n.id, type: n.type, text: n.text })), [
    { id: 'n2', type: 'element', text: undefined },
    { id: 'n5', type: 'element', text: undefined },
  ]);
  assert.deepEqual(ul.children[0].children.map((n) => ({ id: n.id, type: n.type, text: n.text })), [
    { id: 'n3', type: 'text', text: 'a' },
    { id: 'n4', type: 'text', text: 'b' },
  ], 'text nodes across a skipped comment stay two separate nodes (never merged into ab)');
  assert.deepEqual(ul.children[1].children.map((n) => ({ id: n.id, type: n.type, text: n.text })), [
    { id: 'n6', type: 'text', text: 'c' },
  ]);
  assert.equal(textContentOf(def), 'abc');
  assert.equal(parseHtml('<!--only-->').children.length, 0);
});

test('slot-fragment-bridge patch-slots paths and nodeIds stay aligned with DOM sibling walk when HTML has comments', () => {
  const scenarios = [
    {
      h1: '<!--c--><li data-key="k1" class="a"><span>1</span><span>alpha</span></li><li data-key="k2" class="b"><span>2</span><span>beta</span></li>',
      h2: '<!--c--><li data-key="k1" class="a"><span>1</span><span>ALPHA</span></li><li data-key="k2" class="b"><span>2</span><span>BETA</span></li>',
    },
    {
      h1: '<li data-key="k1" class="a"><span>1</span><span>alpha</span></li><!--c--><li data-key="k2" class="b"><span>2</span><span>beta</span></li>',
      h2: '<li data-key="k1" class="a"><span>1</span><span>ALPHA</span></li><!--c--><li data-key="k2" class="b"><span>2</span><span>BETA</span></li>',
    },
  ];

  for (const { h1, h2 } of scenarios) {
    const cls = classifyFragmentUpdate({ oldHtml: h1, newHtml: h2 });
    assert.equal(cls.action, 'patch-slots');
    assert.deepEqual(cls.slotUpdates.map((u) => u.value), ['ALPHA', 'BETA']);

    const concrete = parseHtml(h1);
    const byId = new Map();
    const collectIds = (n) => {
      byId.set(n.id, n);
      for (const c of n.children || []) collectIds(c);
    };
    collectIds(concrete);

    // Build mock DOM that DOES contain Comment nodes (like real innerHTML DOM) to mirror tools/ms1 walkDom.
    const toDom = (vn, parent) => {
      if (vn.type === 'text') return { nodeType: 3, tagName: '#text', _text: vn.text, _children: [], parentElement: parent, attrs: {} };
      if (vn.type === 'comment') return { nodeType: 8, tagName: '#comment', _text: vn.text, _children: [], parentElement: parent, attrs: {} };
      const el = { nodeType: 1, tagName: String(vn.tag).toUpperCase(), _text: '', _children: [], parentElement: parent, attrs: { ...(vn.attrs || {}) } };
      for (const c of vn.children || []) el._children.push(toDom(c, el));
      return el;
    };
    const host = { nodeType: 1, tagName: 'DIV', _children: [], parentElement: null, attrs: {} };
    for (const c of parseHtml(h1, { preserveComments: true }).children) host._children.push(toDom(c, host));

    const domByPath = new Map();
    const walkDom = (dn, path) => {
      const tag = dn.nodeType === 3 || dn.tagName === '#text' ? '#text' : String(dn.tagName || '').toLowerCase();
      const parentChildren = dn.parentElement ? dn.parentElement._children : host._children;
      const siblings = parentChildren.filter((c) => (c.nodeType === 3 || c.tagName === '#text' ? '#text' : String(c.tagName || '').toLowerCase()) === tag);
      const idx = Math.max(0, siblings.indexOf(dn));
      const nextPath = `${path}/${tag}[${idx}]`;
      domByPath.set(nextPath, dn);
      for (const c of dn._children) walkDom(c, nextPath);
    };
    for (const c of host._children) walkDom(c, '');

    const sk = extractFragmentSkeleton(h1);
    const textSlots = sk.slots.filter((s) => s.kind === 'text');
    assert.equal(textSlots.length, 4);
    for (const slot of textSlots) {
      const parsedNode = byId.get(slot.nodeId);
      const domTarget = domByPath.get(slot.path);
      assert.ok(parsedNode, `nodeId ${slot.nodeId} found in default parseHtml tree`);
      assert.ok(domTarget, `path ${slot.path} resolves in DOM containing comments`);
      assert.equal(parsedNode.text, slot.value, 'nodeId resolves to the matching text node');
      assert.equal(domTarget._text, slot.value, 'meta.path resolves to the same text node (no comment index shift)');
    }
    for (const update of cls.slotUpdates) {
      const meta = sk.slots[update.slotIndex];
      const target = domByPath.get(meta.path);
      let p = target.parentElement;
      while (p && p.tagName !== 'LI') p = p.parentElement;
      assert.ok(p, 'text slot target is inside an li');
      const expectedKey = update.value.startsWith('ALPHA') ? 'k1' : 'k2';
      assert.equal(p.attrs['data-key'], expectedKey, `update ${update.value} targets li[data-key=${expectedKey}]`);
    }
  }
});

test('ms1 createMs1Pipeline().commitUnmergedSequence patches correct li nodes across comments (review scenarios A and B)', async () => {
  const pipeline = await createMs1Pipeline({ useRealWasm: false });
  const scenarios = [
    {
      hostId: 'm107-review-scen-a',
      h1: '<!--c--><li data-key="k1" class="a"><span>1</span><span>alpha</span></li><li data-key="k2" class="b"><span>2</span><span>beta</span></li>',
      h2: '<!--c--><li data-key="k1" class="a"><span>1</span><span>ALPHA</span></li><li data-key="k2" class="b"><span>2</span><span>BETA</span></li>',
    },
    {
      hostId: 'm107-review-scen-b',
      h1: '<li data-key="k1" class="a"><span>1</span><span>alpha</span></li><!--c--><li data-key="k2" class="b"><span>2</span><span>beta</span></li>',
      h2: '<li data-key="k1" class="a"><span>1</span><span>ALPHA</span></li><!--c--><li data-key="k2" class="b"><span>2</span><span>BETA</span></li>',
    },
  ];
  const expectedDom = '<li class="a" data-key="k1"><span class="cost">1</span><span class="name">ALPHA</span></li><li class="b" data-key="k2"><span class="cost">2</span><span class="name">BETA</span></li>';
  for (const { hostId, h1, h2 } of scenarios) {
    pipeline.commitUnmergedSequence([h1], hostId);
    const r2 = pipeline.commitUnmergedSequence([h2], hostId);
    assert.equal(r2.perWrite[0].action, 'patch-slots');
    assert.equal(r2.perWrite[0].path, 'slot-patch');
    assert.equal(r2.perWrite[0].textWrites, 2);
    assert.equal(r2.perWrite[0].domOpCount, 2);
    assert.equal(pipeline.getVirtualDomHtml(hostId), expectedDom);
    assert.equal(pipeline.getCommittedHtml(hostId), h2);
  }
});

test('M102 real bridge pure-JS arm passes html-013, html-019, html-020 and html-029 with expected fallback/reconcile routes', async () => {
  const plans = generateP0Cases();
  const runCase = async (id) => {
    const plan = plans.find((p) => p.id === id);
    assert.ok(plan, `M102 case ${id} exists`);
    return executePlanOnBackend(plan, createBridgeBackend('pure-js-bridge-core'));
  };

  const t13 = await runCase('html-013');
  assert.equal(t13.steps.find((s) => s.op === 'getInnerHTML' && String(s.value).startsWith('<p>')).value, '<p>a\nb\nc</p>');
  assert.ok(t13.steps.some((s) => s.op === 'textContentGet' && s.value === 'a\nb\nc'));

  const t19 = await runCase('html-019');
  assert.equal(t19.innerHTMLRoutes[t19.innerHTMLRoutes.length - 1].kind, 'reconcile');
  assert.equal(t19.steps.find((s) => s.op === 'getInnerHTML').value, '<p>para</p><div>block</div><p></p>');
  assert.equal(t19.steps.find((s) => s.op === 'textContentGet').value, 'parablock');

  const t20 = await runCase('html-020');
  assert.equal(t20.innerHTMLRoutes.length, 1);
  assert.equal(t20.innerHTMLRoutes[0].kind, 'bridge-fallback-host-parser', 'html-020 comment template falls back to host HTML5 parser instead of reconcile-dropping comment');
  assert.equal(t20.innerHTMLRoutes[0].fallback, 'parseFragment');
  assert.equal(t20.steps.find((s) => s.op === 'getInnerHTML').value, '<p>a<!-- note -->b</p>');
  assert.equal(t20.steps.find((s) => s.op === 'textContentGet').value, 'ab');

  const t29 = await runCase('html-029');
  assert.equal(t29.innerHTMLRoutes[0].kind, 'bridge-fallback-host-parser');
  assert.equal(t29.innerHTMLRoutes[0].fallback, 'parseFragment');
  assert.equal(t29.steps.find((s) => s.op === 'getInnerHTML').value, 'Hello &amp; <!--c--> world &nbsp;&amp;&lt;');
  assert.equal(t29.steps.find((s) => s.op === 'textContentGet').value, 'Hello &  world \u00a0&<');

  // Bogus and <?...> comments also take host fallback rather than silent reconcile drop.
  const bogusPlan = {
    id: 'm107-bogus-fallback', category: 'innerhtml', title: 'bogus fallback', compareOptions: { compareMo: false }, tags: [],
    steps: [
      { op: 'createElement', tag: 'div', as: 'host', recordCheckpoint: false },
      { op: 'appendChild', targetRef: '$root', childRef: 'host', recordCheckpoint: false },
      { checkpoint: false, op: 'setInnerHTML', targetRef: 'host', html: '<div><?xml version="1.0"?><span>a</span></div>' },
      { checkpoint: false, op: 'setInnerHTML', targetRef: 'host', html: '<p>a<?pi b?>c</p>' },
    ],
  };
  const bogusTrace = await executePlanOnBackend(bogusPlan, createBridgeBackend('pure-js-bridge-core'));
  assert.equal(bogusTrace.innerHTMLRoutes.length, 2);
  assert.ok(bogusTrace.innerHTMLRoutes.every((r) => r.kind === 'bridge-fallback-host-parser'), 'bogus and <?...> comments are marked comment-ineligible and delegated to host parser');
});

test('HTML5 first-LF ignore after <pre>/<listing>/<textarea> matches Chrome for literal, CRLF, CR and LF character references', () => {
  const cases = [
    ['<pre>\r\nabc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>\nabc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>\rabc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>\n\nabc</pre>', '<pre>\nabc</pre>', '\nabc'],
    ['<pre>&#10;abc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>&#10abc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>&#xA;abc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>&#x0a;abc</pre>', '<pre>abc</pre>', 'abc'],
    ['<pre>&#xA0;abc</pre>', '<pre>&nbsp;abc</pre>', '\u00a0abc'],
    ['<pre>&#13;abc</pre>', '<pre>\rabc</pre>', '\rabc'],
    ['<pre>&#10x</pre>', '<pre>x</pre>', 'x'],
    ['<pre><!--c-->\nx</pre>', '<pre><!--c-->\nx</pre>', '\nx'],
    ['<pre><b>a</b>\nb</pre>', '<pre><b>a</b>\nb</pre>', 'a\nb'],
    ['<pre> a\nb</pre>', '<pre> a\nb</pre>', ' a\nb'],
    ['<pre><br>\n</pre>', '<pre><br>\n</pre>', '\n'],
    ['<pre>\n</pre>', '<pre></pre>', ''],
    ['<listing>\nabc</listing>', '<listing>abc</listing>', 'abc'],
    ['<textarea>\r\nabc</textarea>', '<textarea>abc</textarea>', 'abc'],
    ['<textarea>&#10;abc</textarea>', '<textarea>abc</textarea>', 'abc'],
    ['<textarea><!--c-->\nx</textarea>', '<textarea>&lt;!--c--&gt;\nx</textarea>', '<!--c-->\nx'],
    // Variable-length leading zeros in numeric LF character references (Chromium 140 verified).
    ['<pre>&amp;#10;abc</pre>', '<pre>&amp;#10;abc</pre>', '&#10;abc'],
    [`<pre>&#${'0'.repeat(40)}10;abc</pre>`, '<pre>abc</pre>', 'abc'],
    [`<pre>&#${'0'.repeat(100)}10;abc</pre>`, '<pre>abc</pre>', 'abc'],
    [`<pre>&#${'0'.repeat(40)}10</pre>`, '<pre></pre>', ''],
    [`<pre>&#${'0'.repeat(40)}10`, '<pre></pre>', ''],
    [`<pre>&#${'0'.repeat(100)}10</pre>`, '<pre></pre>', ''],
    [`<pre>&#x${'0'.repeat(40)}A</pre>`, '<pre></pre>', ''],
    [`<pre>&#x${'0'.repeat(40)}a</pre>`, '<pre></pre>', ''],
    [`<pre>&#${'0'.repeat(40)}10x</pre>`, '<pre>x</pre>', 'x'],
    ['<pre>&#100;abc</pre>', '<pre>dabc</pre>', 'dabc'],
    // Chromium 140 fragment innerHTML for <select><pre>\nabc</select> keeps <pre> and ignores leading LF.
    ['<select><pre>\nabc</select>', '<select><pre>abc</pre></select>', 'abc'],
  ];
  for (const [html, expectedHtml, expectedText] of cases) {
    const keep = parseHtml(html, { preserveComments: true });
    assert.equal(serializeHtml(keep), expectedHtml, `parseHtml preserveComments serialization for ${JSON.stringify(html)}`);
    assert.equal(textContentOf(keep), expectedText, `textContent for ${JSON.stringify(html)}`);
    assert.equal(textContentOf(parseHtml(html)), expectedText, `default parseHtml textContent for ${JSON.stringify(html)}`);

    const tpl = parseTemplate(html);
    if (!tpl.hasComments) {
      assert.equal(tpl.fastEligible, true, `no-comment pre/textarea template stays fastEligible: ${JSON.stringify(html)}`);
      assert.equal(serializeHtml(tpl.root), expectedHtml, `parseTemplate serialization for ${JSON.stringify(html)}`);
      assert.equal(serializeHtml(planReconcile(null, tpl, {}).tree), expectedHtml, `reconcile tree serialization for ${JSON.stringify(html)}`);
    } else {
      assert.equal(tpl.fastEligible, false, `comment template falls back: ${JSON.stringify(html)}`);
      assert.equal(tpl.ineligibleReason, 'comment-nodes');
    }
  }
  assert.equal(parseHtml('<pre title="a\nb">\nc</pre>').children[0].attrs.title, 'a\nb', 'attribute newline untouched by first-LF text rule');
});

test('HTML5 in-template stray </p> handling tracks insertion mode and matches Chromium 140 <template> innerHTML', () => {
  const cases = [
    ['<template></p></template>', '<template></template>'],
    ['<p><template></p></template>', '<p><template></template></p>'],
    ['<template><span></p></span></template>', '<template><span><p></p></span></template>'],
    ['<template><div></p></div></template>', '<template><div><p></p></div></template>'],
    ['<template><p>x</p></template>', '<template><p>x</p></template>'],
    ['<p>a<template></p></template>b', '<p>a<template></template>b</p>'],
    // Insertion mode switched from in-template to in-body by a start tag stays in-body even after child pops.
    ['<template><div></div></p></template>', '<template><div></div><p></p></template>'],
    ['<template><span>x</span></p></template>', '<template><span>x</span><p></p></template>'],
    ['<template><div><span></span></div></p></template>', '<template><div><span></span></div><p></p></template>'],
    ['<template><div></div><span></span></p></template>', '<template><div></div><span></span><p></p></template>'],
    ['<template><p>x</p></p></template>', '<template><p>x</p><p></p></template>'],
    ['<template><form></form></p></template>', '<template><form></form><p></p></template>'],
    ['<template><input></p></template>', '<template><input><p></p></template>'],
    ['<template><br></p></template>', '<template><br><p></p></template>'],
    ['<template><meta></p></template>', '<template><meta></template>'],
    ['<template><link></p></template>', '<template><link></template>'],
    // Text (including non-whitespace text) and comments do not switch out of in-template insertion mode in Chromium 140.
    ['<template> </p></template>', '<template> </template>'],
    ['<template>\n</p></template>', '<template>\n</template>'],
    ['<template>text</p></template>', '<template>text</template>'],
    ['<template><template></p></template></p></template>', '<template><template></template></template>'],
    ['<template><template></p></template><div></div></p></template>', '<template><template></template><div></div><p></p></template>'],
    ['<template></template></p>', '<template></template><p></p>'],
    ['<template><div></div></template></p>', '<template><div></div></template><p></p>'],
  ];
  for (const [html, expectedHtml] of cases) {
    assert.equal(serializeHtml(parseHtml(html)), expectedHtml, `parseHtml for ${JSON.stringify(html)}`);
    assert.equal(serializeHtml(parseHtml(html, { preserveComments: true })), expectedHtml);
    assert.equal(serializeHtml(parseTemplate(html).root), expectedHtml, `parseTemplate for ${JSON.stringify(html)}`);
  }

  assert.equal(serializeHtml(parseHtml('<template><!--c--></p></template>', { preserveComments: true })), '<template><!--c--></template>');
  assert.equal(serializeHtml(parseHtml('<template><!--c--></p></template>')), '<template></template>');
  assert.equal(parseTemplate('<template><!--c--></p></template>').fastEligible, false);
});

test('HTML5 bogus comments, </> empty close tags and <?...> bogus comments match locked Chromium 140', () => {
  // Locked Chromium 140 verified values: in HTML namespace <?...> always enters bogus comment state
  // starting at the '?' itself (i+1), collecting until '>' (exclusive) or EOF (PI nodeType 7 count = 0).
  const commentCases = [
    ['<!foo>', 'foo', '<!--foo-->'],
    ['<?xml version="1.0"?>', '?xml version="1.0"?', '<!--?xml version="1.0"?-->'],
    ['<?xml-stylesheet href="a"?>', '?xml-stylesheet href="a"?', '<!--?xml-stylesheet href="a"?-->'],
    ['<?pi data?>', '?pi data?', '<!--?pi data?-->'],
    ['<?xml?>', '?xml?', '<!--?xml?-->'],
    ['<??>', '??', '<!--??-->'],
    ['<?>', '?', '<!--?-->'],
    ['<?', '?', '<!--?-->'],
    ['<?abc', '?abc', '<!--?abc-->'],
    ['<?xml', '?xml', '<!--?xml-->'],
    ['<?xml-stylesheet', '?xml-stylesheet', '<!--?xml-stylesheet-->'],
    ['<![CDATA[x]]>', '[CDATA[x]]', '<!--[CDATA[x]]-->'],
    ['</ foo>', ' foo', '<!-- foo-->'],
    ['</3>', '3', '<!--3-->'],
    ['<!>', '', '<!---->'],
    ['<?xml version="1.0"', '?xml version="1.0"', '<!--?xml version="1.0"-->'],
    ['<!foo', 'foo', '<!--foo-->'],
  ];
  for (const [input, data, expectedHtml] of commentCases) {
    const toks = tokenizeHtml(input);
    assert.equal(toks.length, 1, `one token for ${JSON.stringify(input)}`);
    assert.equal(toks[0].type, 'comment', `comment token type for ${JSON.stringify(input)}`);
    assert.equal(toks[0].data, data, `token data for ${JSON.stringify(input)}`);
    assert.equal(commentDataFromRaw(toks[0].raw), data, `commentDataFromRaw for ${JSON.stringify(input)}`);

    const keep = parseHtml(input, { preserveComments: true });
    assert.equal(serializeHtml(keep), expectedHtml, `parseHtml preserveComments serialization for ${JSON.stringify(input)}`);
    assert.equal(textContentOf(keep), '');
    assert.equal(parseHtml(input).children.length, 0, 'default parseHtml keeps element+text contract without bogus text');

    const tpl = parseTemplate(input);
    assert.equal(tpl.hasComments, true, `hasComments true for ${JSON.stringify(input)}`);
    assert.equal(tpl.fastEligible, false, `fastEligible false for ${JSON.stringify(input)}`);
    assert.equal(tpl.ineligibleReason, 'comment-nodes');
    const fr = planReconcile(null, tpl, {});
    assert.equal(fr.fullReplace, true);
    assert.equal(fr.reason, 'ineligible-template:comment-nodes');
  }

  // No input produces a legacy 'pi' token; <?pi b?> inside text is a comment that textContent excludes.
  assert.ok(!tokenizeHtml('a<?pi b?>c').some((t) => t.type === 'pi'));
  assert.equal(serializeHtml(parseHtml('a<?pi b?>c', { preserveComments: true })), 'a<!--?pi b?-->c');
  assert.equal(textContentOf(parseHtml('a<?pi b?>c', { preserveComments: true })), 'ac');
  assert.equal(serializeHtml(parseHtml('a<?pi b?>c')), 'ac');
  assert.equal(parseHtml('<p>a<?pi b?>c</p>', { preserveComments: true }).children[0].children.length, 3);
  assert.equal(textContentOf(parseHtml('<p>a<?pi b?>c</p>')), 'ac');

  // </3> inside a container produces a comment in preserveComments mode and NO bogus text in default mode.
  const nestedBogus = '<div></3><span>x</span></div>';
  assert.equal(serializeHtml(parseHtml(nestedBogus, { preserveComments: true })), '<div><!--3--><span>x</span></div>');
  assert.equal(serializeHtml(parseHtml(nestedBogus)), '<div><span>x</span></div>');
  assert.equal(textContentOf(parseHtml(nestedBogus)), 'x');

  // </> is dropped by HTML5 (emits nothing), so surrounding text merges just like Chrome.
  assert.deepEqual(tokenizeHtml('a</>b'), [{ type: 'text', text: 'ab' }]);
  assert.equal(parseHtml('a</>b').children.length, 1);
  assert.equal(parseHtml('a</>b').children[0].text, 'ab');
  assert.equal(serializeHtml(parseHtml('</>')), '');
  assert.equal(parseTemplate('a</>b').fastEligible, true);

  // DOCTYPE stays a non-comment declaration token (ignored in HTML fragment innerHTML, as in Chrome).
  const doctypeToks = tokenizeHtml('<!DOCTYPE html><p>x</p>');
  assert.equal(doctypeToks[0].type, 'decl');
  assert.equal(parseTemplate('<!doctype html><p>x</p>').fastEligible, true);
  assert.equal(serializeHtml(parseHtml('<!doctype html><p>x</p>', { preserveComments: true })), '<p>x</p>');

  // EOF after '</' emits '</' text; EOF inside an ASCII-alpha end tag discards the incomplete end tag (Chrome verified).
  assert.equal(parseHtml('</').children[0].text, '</');
  assert.equal(textContentOf(parseHtml('a</b')), 'a');
});

test('parseHtml and parseTemplate forward normalizeNewlines option to tokenizeHtml', () => {
  assert.equal(parseHtml('<p>a\r\nb\rc</p>', { normalizeNewlines: false }).children[0].children[0].text, 'a\r\nb\rc');
  assert.equal(parseHtml('<p>a\r\nb\rc</p>').children[0].children[0].text, 'a\nb\nc');
  assert.equal(parseHtml('<p>a\r\nb\rc</p>', { normalizeNewlines: true }).children[0].children[0].text, 'a\nb\nc');

  assert.equal(parseTemplate('<p>a\r\nb</p>', { normalizeNewlines: false }).root.children[0].children[0].parts[0].value, 'a\r\nb');
  assert.equal(parseTemplate('<p>a\r\nb</p>').root.children[0].children[0].parts[0].value, 'a\nb');
});
