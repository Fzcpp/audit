/**
 * M843 VQ1QUERYOPT regression suite.
 *
 * Covers the hot-path optimisations in `src/air-vnode/query.mjs`,
 * `query-state.mjs` and `vq1-encode.mjs`:
 *   - per-query sibling index/count cache: :nth-child / :nth-of-type /
 *     sibling combinators on wide sibling lists agree with an independent
 *     reference computation and never leak stale state across queries after
 *     DOM mutations;
 *   - VQ1 encoder: byte-exact output against the independent reference
 *     encoder (`test/air-vnode/vq1-encode.mjs`) over complex trees including
 *     wide sibling lists, templates, form state and direction cases.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { encodeVq1Snapshot } from '../../src/air-vnode/vq1-encode.mjs';
import { encodeVq1Snapshot as encodeReference } from './vq1-encode.mjs';
import {
  matchesElement,
  closestMatch,
  queryAll,
  queryOne,
} from '../../src/air-vnode/query.mjs';

function elems(parent) {
  const out = [];
  for (let i = 0; i < parent.childNodes.length; i++) {
    const c = parent.childNodes[i];
    if (c.nodeType === 1) out.push(c);
  }
  return out;
}

function tagOf(el) { return String(el.tagName || '').toUpperCase(); }

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function buildWide(children, textEvery = 3) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.id = 'host';
  const tags = ['div', 'span', 'li', 'a'];
  for (let i = 0; i < children; i++) {
    if (textEvery > 0 && i % textEvery === 0) host.appendChild(doc.createTextNode('t' + i));
    const el = doc.createElement(tags[i % tags.length]);
    if (i % 2 === 0) el.className = 'k' + (i % 7);
    if (i % 5 === 0) el.classList.add('five');
    el.setAttribute('data-i', String(i));
    if (i % 11 === 0) el.id = 'e' + i;
    host.appendChild(el);
  }
  return { doc, host };
}

// Independent O(N) oracle: compute structure from scratch with plain arrays.
function oracleNthChild(host, a, b) {
  const els = elems(host);
  const out = [];
  for (let i = 0; i < els.length; i++) {
    const idx = i + 1;
    if (matchesAnPlusB(idx, a, b)) out.push(els[i]);
  }
  return out;
}

function matchesAnPlusB(index1Based, a, b) {
  if (a === 0) return index1Based === b;
  const n = (index1Based - b) / a;
  return Number.isInteger(n) && n >= 0;
}

function oracleNthLastChild(host, a, b) {
  const els = elems(host);
  const out = [];
  for (let i = 0; i < els.length; i++) {
    if (matchesAnPlusB(els.length - i, a, b)) out.push(els[i]);
  }
  return out;
}

function oracleNthOfType(host, tag, a, b) {
  const els = elems(host).filter((e) => tagOf(e) === tag);
  return els.filter((_, i) => matchesAnPlusB(i + 1, a, b));
}

function ids(list) { return list.map((e) => e.getAttribute('data-i') ?? e.id ?? ''); }

// Compare identity via assert.ok(message) so a failure never asks util.inspect
// to walk cyclic VElement graphs (parentNode/childNodes/ownerDocument).
function assertSameNodes(actual, expected, label) {
  assert.ok(actual.length === expected.length, `${label}: length ${actual.length} vs ${expected.length}`);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(actual[i] === expected[i], `${label}: element ${i} differs`);
  }
}

test('M843 wide sibling list :nth-child / :nth-last-child / :nth-of-type / first-last', () => {
  const { host } = buildWide(500);
  assertSameNodes(queryAll(host, ':nth-child(2n+1)', false), oracleNthChild(host, 2, 1), ':nth-child(2n+1)');
  assertSameNodes(queryAll(host, ':nth-child(even)', false), oracleNthChild(host, 2, 0), ':nth-child(even)');
  assertSameNodes(queryAll(host, ':nth-child(-n+50)', false), oracleNthChild(host, -1, 50), ':nth-child(-n+50)');
  assertSameNodes(queryAll(host, ':nth-child(1)', false), oracleNthChild(host, 0, 1), ':nth-child(1)');
  assertSameNodes(queryAll(host, ':nth-child(2)', false), oracleNthChild(host, 0, 2), ':nth-child(2)');
  assertSameNodes(queryAll(host, ':nth-last-child(3)', false), oracleNthLastChild(host, 0, 3), ':nth-last-child(3)');
  assertSameNodes(queryAll(host, ':nth-child(3n-2)', false), oracleNthChild(host, 3, -2), ':nth-child(3n-2)');
  for (const tag of ['DIV', 'SPAN', 'LI', 'A']) {
    assertSameNodes(queryAll(host, `${tag.toLowerCase()}:nth-of-type(2n+1)`, false), oracleNthOfType(host, tag, 2, 1), `${tag} nth-of-type odd`);
    assertSameNodes(queryAll(host, `${tag.toLowerCase()}:nth-of-type(2)`, false), oracleNthOfType(host, tag, 0, 2), `${tag} nth-of-type 2`);
  }
  const els = elems(host);
  assertSameNodes(queryAll(host, ':first-child', false), [els[0]], ':first-child');
  assertSameNodes(queryAll(host, ':last-child', false), [els[els.length - 1]], ':last-child');
  assert.deepEqual(queryAll(host, ':first-of-type', false).map(tagOf).sort(), ['A', 'DIV', 'LI', 'SPAN']);
  assert.equal(queryAll(host, ':last-of-type', false).length, 4);
  assert.ok(queryOne(host, ':nth-child(1)', false) === els[0], 'queryOne nth-child(1)');
  assert.ok(queryOne(host, ':nth-last-child(1)', false) === els[els.length - 1], 'queryOne nth-last-child(1)');
});

test('M843 sibling combinators A + B and A ~ B on wide sibling lists', () => {
  const { doc, host } = buildWide(400);
  const els = elems(host);
  const plusRef = [];
  const tildeRef = [];
  let seenLiFive = false;
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    const isLiFive = tagOf(el) === 'LI' && el.classList.contains('five');
    if (tagOf(el) === 'A') {
      if (i > 0 && tagOf(els[i - 1]) === 'LI' && els[i - 1].classList.contains('five')) plusRef.push(el);
      if (seenLiFive) tildeRef.push(el);
    }
    if (isLiFive) seenLiFive = true;
  }
  assertSameNodes(queryAll(host, 'li.five + a', false), plusRef, 'li.five + a');
  assertSameNodes(queryAll(host, 'li.five ~ a', false), tildeRef, 'li.five ~ a');
  for (let i = 0; i < els.length; i += 17) {
    const sel = 'li.five ~ a';
    let found = false;
    for (let j = 0; j < i; j++) if (tagOf(els[j]) === 'LI' && els[j].classList.contains('five')) found = true;
    const expected = tagOf(els[i]) === 'A' && found;
    assert.equal(matchesElement(els[i], sel, host), expected, `matchesElement i=${i}`);
  }
  // closestMatch walks ancestors (not siblings): wrap a target in an ancestor carrying .target-cls.
  const wrap = doc.createElement('div');
  wrap.className = 'ancestor-cls';
  host.insertBefore(wrap, els[5]);
  const innerTarget = els[8];
  wrap.appendChild(innerTarget);
  assert.ok(closestMatch(innerTarget, 'div.ancestor-cls') === wrap, 'closestMatch finds ancestor');
  assert.ok(closestMatch(innerTarget, 'div.ancestor-cls .sib-x') === null, 'closestMatch never walks sideways');
  assert.ok(doc);
});

test('M843 query-local sibling cache does not survive DOM mutations between queries', () => {
  const { doc } = buildWide(300);
  const host = doc.createElement('div');
  host.id = 'mut';
  const probes = [];
  for (let i = 0; i < 30; i++) {
    const el = doc.createElement(i % 3 === 0 ? 'p' : 'span');
    el.setAttribute('data-i', String(i));
    host.appendChild(el);
    probes.push(el);
  }
  const before = ids(queryAll(host, 'span:nth-child(2n+1)', false));
  host.removeChild(probes[5]);
  host.insertBefore(doc.createElement('p'), probes[2]);
  host.insertBefore(probes[20], probes[1]);
  const after = ids(queryAll(host, 'span:nth-child(2n+1)', false));
  assert.notDeepEqual(before, after);
  // Recompute with independent oracle
  const els = elems(host);
  const oracle = els.filter((e, i) => tagOf(e) === 'SPAN' && matchesAnPlusB(i + 1, 2, 1)).map((e) => e.getAttribute('data-i'));
  assert.deepEqual(after, oracle);
  assert.equal(queryAll(host, 'span:last-of-type', false).length, 1);
  assert.equal(queryAll(host, ':nth-child(1)', false)[0], els[0]);
});

test('M843 matchesElement on detached elements keeps legacy no-parent semantics', () => {
  const { doc } = buildWide(20);
  const detached = doc.createElement('span');
  assert.equal(matchesElement(detached, ':first-child'), true);
  assert.equal(matchesElement(detached, ':last-child'), true);
  assert.equal(matchesElement(detached, ':only-child'), true);
  assert.equal(matchesElement(detached, ':nth-child(1)'), true);
  assert.equal(matchesElement(detached, ':nth-child(2)'), false);
  assert.equal(matchesElement(detached, ':first-of-type'), true);
  assert.equal(matchesElement(detached, ':nth-of-type(1)'), true);
  assert.equal(matchesElement(detached, ':nth-last-of-type(1)'), true);
  assert.equal(matchesElement(detached, ':nth-last-child(2)'), false);
  assert.ok(doc);
});

function buildComplexDoc() {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.id = 'app';
  root.className = 'root main café';
  root.setAttribute('data-k', '中文 "😀" \u0000 &<>');
  doc.appendChild(root);
  root.innerHTML = [
    '<section id="s1" class="card"><h2 class="title">标题 😀</h2><p data-x="alpha beta">text</p></section>',
    '<ul id="list">',
    Array.from({ length: 300 }, (_, i) => {
      const cls = i % 3 === 0 ? ' class="item sel"' : i % 3 === 1 ? ' class="item"' : '';
      return `<li${cls} data-i="${i}">item ${i}</li>`;
    }).join(''),
    '</ul>',
  ].join('');
  const form = doc.createElement('form');
  form.setAttribute('id', 'f1');
  const btn = doc.createElement('button');
  btn.setAttribute('type', 'submit');
  btn.className = 'go';
  const btn2 = doc.createElement('button');
  btn2.setAttribute('type', 'submit');
  form.appendChild(btn);
  form.appendChild(btn2);
  const inp = doc.createElement('input');
  inp.setAttribute('type', 'checkbox');
  inp.setAttribute('checked', '');
  form.appendChild(inp);
  root.appendChild(form);
  const fieldset = doc.createElement('fieldset');
  fieldset.setAttribute('disabled', '');
  const legend = doc.createElement('legend');
  const insideLegend = doc.createElement('input');
  insideLegend.setAttribute('type', 'text');
  legend.appendChild(insideLegend);
  const outsideLegend = doc.createElement('input');
  outsideLegend.setAttribute('type', 'text');
  fieldset.appendChild(legend);
  fieldset.appendChild(outsideLegend);
  root.appendChild(fieldset);
  const tpl = doc.createElement('template');
  tpl.id = 'tpl';
  tpl.innerHTML = '<b class="in-tpl">T</b>';
  root.appendChild(tpl);
  const rtl = doc.createElement('div');
  rtl.setAttribute('dir', 'auto');
  rtl.className = 'rtl';
  rtl.textContent = 'שלום עולם';
  root.appendChild(rtl);
  let deep = root;
  for (let d = 0; d < 50; d++) {
    const s = doc.createElement('section');
    s.setAttribute('data-depth', String(d));
    s.className = d % 2 ? 'odd' : 'even';
    deep.appendChild(s);
    deep = s;
  }
  deep.textContent = '方向 דף';
  return { doc, root };
}

test('M843 encodeVq1Snapshot bytes are identical to the independent reference encoder', () => {
  const { doc, root } = buildComplexDoc();
  for (const [label, target, opts] of [
    ['root', root, { includeRoot: true }],
    ['root-no-root', root, { includeRoot: false }],
    ['doc', doc, { includeRoot: true }],
  ]) {
    const a = encodeVq1Snapshot(target, opts);
    const b = encodeReference(target, opts);
    assert.equal(a.supported, true, label);
    assert.equal(b.supported, true, label);
    assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0, `${label} byte-exact`);
    assert.deepEqual(a.walkRoots, b.walkRoots, `${label} walkRoots`);
    assert.equal(a.rootIndex, b.rootIndex, `${label} rootIndex`);
    assertSameNodes(a.nodes, b.nodes, `${label} nodes`);
    for (let i = 0; i < a.nodes.length; i++) {
      assert.equal(a.indexByNode.get(a.nodes[i]), i, `${label} index ${i}`);
      assert.equal(b.indexByNode.get(b.nodes[i]), i, `${label} index ${i}`);
    }
    assert.equal(a.indexByNode.size, b.indexByNode.size, `${label} index size`);
    // Header metadata mirrors the encoded bytes (offsets 20 = docElIndex, 24 = activeIndex).
    const dv = new DataView(a.bytes.buffer, a.bytes.byteOffset, a.bytes.byteLength);
    assert.equal(a.documentElementIndex, dv.getUint32(20, true), `${label} documentElementIndex`);
    assert.equal(a.activeElementIndex, dv.getUint32(24, true), `${label} activeElementIndex`);
  }
});

test('M843 encodeVq1Snapshot wide sibling tree stays byte-exact and deterministic', () => {
  const { doc, host } = buildWide(600);
  assert.ok(doc);
  const a = encodeVq1Snapshot(host, { includeRoot: true });
  const b = encodeReference(host, { includeRoot: true });
  assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0, 'wide tree bytes');
  const a2 = encodeVq1Snapshot(host, { includeRoot: true });
  assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(a2.bytes)), 0, 'idempotent');
  assert.notEqual(a.bytes, a2.bytes, 'fresh buffer per call');
  assert.equal(a.nodes.length, 601);
});

test('M843 encodeVq1Snapshot matches reference across form/pseudo/direction variants', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  const variants = [
    '<input type="number" min="1" max="10" value="20">',
    '<input type="number" min="1" max="10" value="5">',
    '<input type="checkbox" checked>',
    '<input type="radio" checked>',
    '<textarea readonly placeholder="h"></textarea>',
    '<select><optgroup disabled><option selected>A</option></optgroup></select>',
    '<a href="#frag">f</a>',
    '<a href="https://example.com/x">x</a>',
    '<a href="//cdn.example">c</a>',
    '<div contenteditable="true" class="ce"><span>编辑</span></div>',
    '<div contenteditable="false"><span>锁</span></div>',
    '<button type="button">b</button>',
    '<button>b default</button>',
    '<div dir="rtl">مرحبا</div>',
    '<div dir="auto">123</div>',
    '<template><i>tpl</i></template>',
  ];
  root.innerHTML = variants.join('');
  const span = root.querySelector('.ce span');
  span._pseudo.add('hover');
  span._pseudo.add('focus');
  root.querySelector('textarea')._pseudo.add('required');
  const inner = root.querySelector('.ce');
  assert.equal(encodeVq1Snapshot(inner, { includeRoot: true }).supported, true);
  for (const target of [root, doc, inner]) {
    const opts = { includeRoot: true };
    const a = encodeVq1Snapshot(target, opts);
    const b = encodeReference(target, opts);
    assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0, 'variant bytes');
  }
});

test('M843 encodeVq1Snapshot supports detached root, fragment root and foreign shapes', () => {
  const doc = createVirtualDocument();
  const p = doc.createElement('p');
  p.className = 'solo';
  const solo = encodeVq1Snapshot(p, { includeRoot: true });
  const soloRef = encodeReference(p, { includeRoot: true });
  assert.equal(Buffer.compare(Buffer.from(solo.bytes), Buffer.from(soloRef.bytes)), 0, 'detached root');
  const frag = doc.createDocumentFragment();
  const a = doc.createElement('i');
  const b = doc.createElement('b');
  frag.appendChild(a);
  frag.appendChild(doc.createTextNode('x'));
  frag.appendChild(b);
  const fe = encodeVq1Snapshot(frag);
  const fr = encodeReference(frag);
  assert.equal(Buffer.compare(Buffer.from(fe.bytes), Buffer.from(fr.bytes)), 0, 'fragment root');
  assert.deepEqual(fe.walkRoots, [0, 1]);
  assert.equal(sameBytes(fe.bytes, fr.bytes), true);
  assert.deepEqual(encodeVq1Snapshot(null), { supported: false });
  assert.deepEqual(encodeVq1Snapshot({ nodeType: 3 }), { supported: false });
});

test('M843 vq1-encode.mjs is LF-only pure JS without node: imports or char-push arrays', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../src/air-vnode/vq1-encode.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'LF-only');
  assert.equal(source.includes('node:'), false, 'no node: imports');
  assert.equal(source.includes('stringUnits.push'), false, 'no char-by-char array push');
  assert.equal(source.includes('elementChildrenOf(parentNode)'), false, 'no per-node sibling array rebuild');
  const qsrc = readFileSync(new URL('../../src/air-vnode/query.mjs', import.meta.url), 'utf8');
  assert.equal(qsrc.includes('\r'), false, 'query.mjs LF-only');
  assert.equal(qsrc.includes('node:'), false, 'query.mjs no node: imports');
});

test('M843 memoFormSubmits includes detached submit root in pre-order for defaultNatural parity', () => {
  const DEFAULT_NATURAL = 1 << 11;
  const flagBAt = (bytes, rowIndex) => {
    const base = 72 + rowIndex * 80 + 68;
    return (bytes[base] | (bytes[base + 1] << 8) | (bytes[base + 2] << 16) | (bytes[base + 3] << 24)) >>> 0;
  };

  const makeButton = (doc, type) => {
    const b = doc.createElement('button');
    if (type !== undefined) b.setAttribute('type', type);
    return b;
  };
  const makeInputSubmit = (doc) => {
    const i = doc.createElement('input');
    i.setAttribute('type', 'submit');
    return i;
  };

  const cases = [
    {
      name: 'detached button > button (both submit)',
      build() {
        const doc = createVirtualDocument();
        const outer = makeButton(doc);
        const inner = makeButton(doc);
        outer.appendChild(inner);
        return { doc, root: outer, inner };
      },
    },
    {
      name: 'detached input[type=submit] > button',
      build() {
        const doc = createVirtualDocument();
        const outer = makeInputSubmit(doc);
        const inner = makeButton(doc);
        outer.appendChild(inner);
        return { doc, root: outer, inner };
      },
    },
    {
      name: 'detached form > two submit buttons',
      build() {
        const doc = createVirtualDocument();
        const root = doc.createElement('form');
        const inner = makeButton(doc);
        const second = makeButton(doc);
        root.appendChild(inner);
        root.appendChild(second);
        return { doc, root, inner };
      },
    },
    {
      name: 'detached div > submit buttons',
      build() {
        const doc = createVirtualDocument();
        const root = doc.createElement('div');
        const inner = makeButton(doc);
        const second = makeButton(doc, 'submit');
        root.appendChild(inner);
        root.appendChild(second);
        return { doc, root, inner };
      },
    },
    {
      name: 'nested form inside submit root',
      build() {
        const doc = createVirtualDocument();
        const outer = makeButton(doc);
        const innerForm = doc.createElement('form');
        const inner = makeButton(doc);
        const outerSubmit = makeButton(doc);
        innerForm.appendChild(inner);
        outer.appendChild(innerForm);
        outer.appendChild(outerSubmit);
        return { doc, root: outer, inner };
      },
    },
  ];

  for (const c of cases) {
    const { doc, root, inner } = c.build();
    for (const includeRoot of [true, false]) {
      const opts = { includeRoot };
      const got = encodeVq1Snapshot(root, opts);
      const ref = encodeReference(root, opts);
      assert.equal(got.supported, true, `${c.name} supported`);
      assert.ok(
        Buffer.compare(Buffer.from(got.bytes), Buffer.from(ref.bytes)) === 0,
        `${c.name} includeRoot=${includeRoot}: VQ1 bytes must match reference encoder byte-for-byte`,
      );
      assertSameNodes(got.nodes, ref.nodes, `${c.name} nodes`);
      assert.deepEqual(got.walkRoots, ref.walkRoots, `${c.name} walkRoots`);
      assert.ok(got.rootIndex === ref.rootIndex, `${c.name} rootIndex`);
      const innerRow = got.indexByNode.get(inner);
      assert.ok(innerRow !== undefined, `${c.name} inner present in snapshot`);
      assert.equal(
        Boolean(flagBAt(got.bytes, innerRow) & DEFAULT_NATURAL),
        Boolean(flagBAt(ref.bytes, innerRow) & DEFAULT_NATURAL),
        `${c.name} includeRoot=${includeRoot} inner defaultNatural flag`,
      );
    }
    assert.equal(matchesElement(inner, ':default'), refIsDefault(inner), `${c.name} :default matches JS oracle`);
    assert.ok(doc);
  }

  function refIsDefault(el) {
    // Re-derive expected via the reference encoder bytes for the subtree root.
    const r = encodeReference(el, { includeRoot: true });
    const row = r.indexByNode.get(el);
    return Boolean(flagBAt(r.bytes, row) & DEFAULT_NATURAL);
  }

  // Specific expected verdicts for the two P1 minimal cases (JS oracle parity).
  {
    const { root, inner } = cases[0].build();
    assert.equal(matchesElement(inner, ':default'), false, 'inner button inside detached button is not :default');
    assert.equal(matchesElement(root, ':default'), true, 'outer detached submit button itself is :default');
    assert.equal(queryAll(root, ':default', false).length, 0, 'queryAll(root, :default) excludes inner under detached submit root');
  }
  {
    const { root, inner } = cases[1].build();
    assert.equal(matchesElement(inner, ':default'), false, 'inner button inside detached input[submit] is not :default');
    assert.equal(queryAll(root, ':default', false).length, 0);
  }
  {
    const { root, inner } = cases[2].build();
    assert.equal(matchesElement(inner, ':default'), true, 'first submit inside detached form is :default');
    assert.equal(matchesElement(root, ':default'), false, 'non-submit form root itself is not :default');
  }

  // Mounted into document: normal form default-button semantics unchanged.
  {
    const doc = createVirtualDocument();
    const form = doc.createElement('form');
    const b1 = makeButton(doc, 'button');
    const b2 = makeButton(doc);
    const b3 = makeButton(doc);
    form.appendChild(b1);
    form.appendChild(b2);
    form.appendChild(b3);
    doc.body.appendChild(form);
    const got = encodeVq1Snapshot(doc, { includeRoot: true });
    const ref = encodeReference(doc, { includeRoot: true });
    assert.ok(Buffer.compare(Buffer.from(got.bytes), Buffer.from(ref.bytes)) === 0, 'mounted form VQ1 bytes match reference');
    for (const b of [b1, b2, b3]) {
      assert.equal(
        flagBAt(got.bytes, got.indexByNode.get(b)),
        flagBAt(ref.bytes, ref.indexByNode.get(b)),
        'mounted flagsB word matches reference encoder',
      );
    }
    assert.equal(Boolean(flagBAt(got.bytes, got.indexByNode.get(b2)) & DEFAULT_NATURAL), true, 'first submit is default');
    assert.equal(Boolean(flagBAt(got.bytes, got.indexByNode.get(b3)) & DEFAULT_NATURAL), false, 'second submit is not default');
    assert.equal(matchesElement(b2, ':default'), true);
    assert.equal(matchesElement(b3, ':default'), false);
  }
});
