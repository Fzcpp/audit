import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  VOID_TAGS,
  RAW_TEXT_TAGS,
  sha256Hex,
  decodeHtmlEntities,
  splitCssDeclarations,
  parseInlineStyle,
  tokenizeHtml,
  parseHtml,
  parseTemplate,
  shapeKeysOfPlan,
  renderPartsToString,
  resolveSlotData,
} from '../../src/reconcile/skeleton.mjs';
import { analyzeSkeleton } from '../../tools/m0/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';

test('sha256Hex matches node:crypto for ASCII, Chinese/emoji and multi-block input', () => {
  const inputs = ['', 'abc', '中文🎉 &amp;', 'x'.repeat(120), '𝄞 clef 🎼', 'a'.repeat(1000)];
  for (const input of inputs) {
    const expected = createHash('sha256').update(input, 'utf8').digest('hex');
    assert.equal(sha256Hex(input), expected, `sha256 mismatch for length ${input.length}`);
  }
});

test('decodeHtmlEntities decodes named/numeric references once and leaves unknown/bare & intact', () => {
  assert.equal(decodeHtmlEntities('a &amp; b &lt;i&gt; &quot;q&quot; &#39;s&#39;'), 'a & b <i> "q" \'s\'');
  assert.equal(decodeHtmlEntities('&#x1F389; &#128512; &nbsp; &copy;'), '🎉 😀 \u00a0 ©');
  assert.equal(decodeHtmlEntities('&amp;amp;'), '&amp;');
  assert.equal(decodeHtmlEntities('&unknown; & bare'), '&unknown; & bare');
});

test('splitCssDeclarations and parseInlineStyle keep data: URLs and quoted semicolons intact', () => {
  const decls = splitCssDeclarations(
    'background:url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\'></svg>"); color: red; --accent: #ff0; content: "a;b:c"',
  );
  assert.deepEqual(decls.map((d) => d.property), ['background', 'color', '--accent', 'content']);
  assert.equal(decls[0].value, 'url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\'></svg>")');
  assert.equal(decls[1].value, 'red');
  assert.equal(decls[2].value, '#ff0');
  assert.equal(decls[3].value, '"a;b:c"');

  const style = parseInlineStyle('background-image: url(data:image/png;base64,AAA;BBB); Color: Blue; ; orphan');
  assert.deepEqual(style, {
    'background-image': 'url(data:image/png;base64,AAA;BBB)',
    color: 'Blue',
  });
});

test('tokenizer handles quotes, > inside quoted values, comments, void tags, br and self-closing', () => {
  assert.ok(VOID_TAGS.has('br') && VOID_TAGS.has('img') && VOID_TAGS.has('input'));
  assert.ok(RAW_TEXT_TAGS.has('script') && RAW_TEXT_TAGS.has('style'));
  const html = '<div class="outer" data-x=\'hello world\' hidden><!-- <b>comment</b> --><img src=x alt="a>b"><br><br/><input value="q" type=\'text\'></div>';
  const tokens = tokenizeHtml(html);
  assert.ok(tokens.some((t) => t.type === 'comment'));
  const root = parseHtml(html);
  const div = root.children[0];
  assert.equal(div.tag, 'div');
  assert.equal(div.attrs.hidden, '');
  assert.equal(div.attrs['data-x'], 'hello world');
  assert.equal(div.classes.join(' '), 'outer');
  assert.deepEqual(div.children.map((n) => n.tag), ['img', 'br', 'br', 'input']);
  assert.equal(div.children[0].attrs.alt, 'a>b');
  assert.equal(div.children[3].attrs.value, 'q');
  const rootNoComments = parseHtml(html, { preserveComments: false });
  assert.deepEqual(rootNoComments, root);
  const divKeep = parseHtml(html, { preserveComments: true }).children[0];
  assert.deepEqual(divKeep.children.map((n) => n.tag), ['#comment', 'img', 'br', 'br', 'input']);
  assert.equal(divKeep.children[0].type, 'comment');
  assert.equal(divKeep.children[0].nodeType, 8);
  assert.equal(divKeep.children[0].text, ' <b>comment</b> ');
  assert.equal(divKeep.children[1].attrs.alt, 'a>b');
  assert.equal(divKeep.children[4].attrs.value, 'q');

  const textOnly = parseHtml('<p>a < b and c<3</p>');
  assert.equal(textOnly.children[0].children[0].text, 'a < b and c<3');
  const upper = parseHtml('<DIV CLASS="A B" DATA-X="1"><BR></DIV>');
  assert.equal(upper.children[0].tag, 'div');
  assert.equal(upper.children[0].attrs['data-x'], '1');
  assert.equal(upper.children[0].classes.join(' '), 'A B');
  assert.equal(upper.children[0].children[0].tag, 'br');

});

test('entities, Chinese/emoji, attribute quotes and void/br nodes parse compatibly', () => {
  const html = '<p title="他说 &quot;你好&quot; &amp; \'x\'">中文 🎉 &amp; &lt;b&gt; &#x1F389;<br><img src="assets/icons/a.png" alt=""></p>';
  const root = parseHtml(html);
  const p = root.children[0];
  assert.equal(p.attrs.title, '他说 "你好" & \'x\'');
  assert.equal(p.children[0].text, '中文 🎉 & <b> 🎉');
  assert.equal(p.children[1].tag, 'br');
  assert.equal(p.children[2].tag, 'img');
  assert.equal(p.children[2].attrs.src, 'assets/icons/a.png');
  assert.equal(p.children[2].attrs.alt, '');
  assert.equal(p.children[2].children.length, 0, 'img is a void element');
  assert.equal(p.children[1].children.length, 0, 'br is a void element');

  const nested = parseHtml('<div>&amp;amp;</div>');
  assert.equal(nested.children[0].children[0].text, '&amp;');
});

test('raw-text script/style content is preserved as text and never executed or compiled', () => {
  const html = '<style>.a > .b { color: red; }</style><script>if (a < b) { window.__pwned = true; }</script><div class="x">ok</div>';
  const root = parseHtml(html);
  assert.equal(root.children.map((n) => n.tag).join(','), 'style,script,div');
  const style = root.children[0];
  const script = root.children[1];
  assert.equal(style.children.length, 1);
  assert.equal(style.children[0].text, '.a > .b { color: red; }');
  assert.equal(script.children.length, 1);
  assert.equal(script.children[0].text, 'if (a < b) { window.__pwned = true; }');
  assert.equal(root.children[2].children[0].text, 'ok');
  assert.equal(globalThis.__pwned, undefined);

  const tpl = parseTemplate('<div><style>.x{color:red}</style><script>alert(1)</script></div>');
  assert.equal(tpl.fastEligible, false);
  assert.equal(tpl.ineligibleReason, 'script-tag');
  const tplStyle = parseTemplate('<div><style>.x{color:red}</style></div>');
  assert.equal(tplStyle.ineligibleReason, 'style-tag');
});

test('parseTemplate flags canvas/svg/table/stylesheet-link and fragment-item ineligibility', () => {
  assert.equal(parseTemplate('<canvas></canvas>').ineligibleReason, 'canvas-tag');
  assert.equal(parseTemplate('<div><svg><path d="M0 0"></path></svg></div>').ineligibleReason, 'svg-subtree');
  assert.equal(parseTemplate('<table><tbody><tr><td>x</td></tr></tbody></table>').ineligibleReason, 'table-markup');
  assert.equal(parseTemplate('<link rel="stylesheet" href="x.css">').ineligibleReason, 'stylesheet-link');
  const fragBad = parseTemplate({
    html: '<div>${items}</div>',
    fragments: { items: { itemTemplate: '<span><script>x()</script></span>', key: 'id' } },
  });
  assert.equal(fragBad.fastEligible, false);
  assert.equal(fragBad.ineligibleReason, 'fragment-item:script-tag');
  assert.equal(parseTemplate('<div><canvas></canvas></div>').fastEligible, false);
});

test('template interpolation splits text/attr/class/style and standalone fragment placeholders', () => {
  const input = {
    key: 'card',
    html: '<button class="card rarity-${rarity} ${state}" title="${label}" style="--rarity:${color}; color: red" data-id="${id}">${text}<!-- c --></button><div class="stats">\n  ${stats}\n</div>',
    fragments: { stats: { itemTemplate: '<div class="stat"><span>${label}</span><b>${value}</b></div>', key: 'label' } },
  };
  const defaultCommentTpl = parseTemplate(input);
  assert.equal(defaultCommentTpl.hasComments, true);
  assert.equal(defaultCommentTpl.fastEligible, false);
  assert.equal(defaultCommentTpl.ineligibleReason, 'comment-nodes');
  const tpl = parseTemplate({ ...input, allowCommentFallbackPlan: true });
  assert.deepEqual(tpl.slotCounts, { text: 1, attr: 2, class: 2, style: 1, fragment: 1 });
  assert.equal(tpl.fastEligible, true);
  const button = tpl.root.children.find((c) => c.type === 'element' && c.tag === 'button');
  assert.ok(button);
  assert.ok(button.classParts.some((p) => p.type === 'slot' && p.expr === 'rarity'));

  const statsWrap = tpl.root.children.find((c) => c.type === 'element' && c.tag === 'div');
  const kinds = statsWrap.children.map((c) => c.type);
  assert.deepEqual(kinds, ['text', 'fragment-slot', 'text'], 'whitespace anchors flank the fragment slot');
  assert.equal(statsWrap.children[0].parts[0].value, '\n  ');
  assert.equal(statsWrap.children[1].expr, 'stats');
  assert.equal(statsWrap.children[2].parts[0].value, '\n');

  // resolveSlotData: exact key, dotted path, array indexing, m0 marker
  const data = { card: { name: '骑士' }, 'x.y': 9, label: 'a' };
  assert.equal(resolveSlotData(data, 'card.name', 0), '骑士');
  assert.equal(resolveSlotData(data, 'x.y', 1), 9);
  assert.equal(resolveSlotData([10, 20], 'anything', 1), 20);
  assert.throws(() => resolveSlotData(data, 'missing.path', 0), /missing slot data/i);
});

test('shape keys match tools/m0 skeleton for equivalent templates and are attr/class order independent', () => {
  const ourHandInner = parseTemplate('<button class="card rarity-${rarity}"><span class="cost">${cost}</span><span class="art"><img src="${icon}" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">${name}</span><span class="key">${index}</span></button>');
  const ourCollectionInner = parseTemplate('<button class="card rarity-${rarity}"><span class="cost">${cost}</span><span class="rarity">${rarityLabel}</span><span class="art"><img src="${icon}" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">${name}</span></button>');
  const m0HandInner = analyzeSkeleton('<button class="card rarity-__M0_EXPR_0__"><span class="cost">__M0_EXPR_1__</span><span class="art"><img src="__M0_EXPR_2__" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">__M0_EXPR_3__</span><span class="key">__M0_EXPR_4__</span></button>');
  const m0CollectionInner = analyzeSkeleton('<button class="card rarity-__M0_EXPR_0__"><span class="cost">__M0_EXPR_1__</span><span class="rarity">__M0_EXPR_2__</span><span class="art"><img src="__M0_EXPR_3__" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">__M0_EXPR_4__</span></button>');

  assert.equal(ourHandInner.componentShapeKey, m0HandInner.componentShapeKey);
  assert.equal(ourCollectionInner.componentShapeKey, m0CollectionInner.componentShapeKey);
  assert.equal(ourHandInner.tagShapeKey, m0HandInner.tagShapeKey);
  assert.equal(ourCollectionInner.tagShapeKey, m0CollectionInner.tagShapeKey);
  assert.notEqual(ourHandInner.componentShapeKey, ourCollectionInner.componentShapeKey, 'hand cost,art,lvl,name,key vs collection cost,rarity,art,lvl,name differ');

  // Tag-only shape conflates the two card variants when child tags match at every position.
  const handSimple = parseTemplate('<button class="card"><span class="cost">1</span><span class="art"></span><span class="lvl">1</span><span class="name">n</span><span class="key">k</span></button>');
  const collectionSimple = parseTemplate('<button class="card"><span class="cost">1</span><span class="rarity">r</span><span class="art"></span><span class="lvl">1</span><span class="name">n</span></button>');
  assert.equal(handSimple.tagShapeKey, collectionSimple.tagShapeKey, 'tag-only shape conflates hand and collection');
  assert.notEqual(handSimple.componentShapeKey, collectionSimple.componentShapeKey, 'static class differences distinguish them');

  // attribute order + class token order do not change the component shape
  const a = parseTemplate('<button class="card rarity-${rarity}" type="button" data-id="${id}"><span class="name">${name}</span></button>');
  const b = parseTemplate('<button data-id="${id}" type="button" class="rarity-${rarity} card"><span class="name">${name}</span></button>');
  assert.equal(a.componentShapeKey, b.componentShapeKey);
  assert.equal(a.tagShapeKey, b.tagShapeKey);

  // dynamic class tokens are excluded from the static class skeleton
  const dyn = parseTemplate('<button class="card rarity-${rarity}"><span class="name">${name}</span></button>');
  assert.equal(dyn.componentShapeKey, a.componentShapeKey);
  assert.equal(dyn.componentShapeSignature, 'root(button.card(span.name()))');

  // hierarchy matters
  const h1 = parseTemplate('<div class="a"><span class="b"></span></div>');
  const h2 = parseTemplate('<div class="b"><span class="a"></span></div>');
  assert.equal(h1.tagShapeKey, h2.tagShapeKey);
  assert.notEqual(h1.componentShapeKey, h2.componentShapeKey);
  assert.match(h1.componentShapeKey, /^cs_[0-9a-f]{16}$/);
});

test('clash-royale cardElement hand vs collection and cardDetail 5/6/7/8 literal stat variants differ', () => {
  const hand = parseTemplate(`<button class="card rarity-\${rarity} hand-card" type="button" data-card-id="\${id}"><span class="cost">\${cost}</span><span class="art"><img src="\${icon}" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">\${name}</span><span class="key">\${index}</span></button>`);
  const collection = parseTemplate(`<button class="card rarity-\${rarity} in-deck" type="button" data-card-id="\${id}"><span class="cost">\${cost}</span><span class="rarity">\${rarityLabel}</span><span class="art"><img src="\${icon}" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">\${name}</span></button>`);
  assert.notEqual(hand.componentShapeKey, collection.componentShapeKey);
  assert.notEqual(hand.tagShapeKey, collection.tagShapeKey, 'art img position differs across the two literal variants');

  const detailMarkup = (statCount) => {
    const rows = Array.from({ length: statCount }, (_, i) => `<div class="detail-stat"><span>项${i}</span><b>${i}</b></div>`).join('');
    return `<div class="detail-hero"><div class="detail-art"><img src="a.png" alt=""></div><div class="detail-meta"><span class="detail-rarity">普通</span><div class="detail-name"><h3>骑士</h3><i>3</i></div><span class="detail-kind">部队</span></div></div><p class="detail-desc">d</p><div class="detail-stats">${rows}</div>`;
  };
  const keys = [5, 6, 7, 8].map((n) => parseHtml(detailMarkup(n)).shapeKey);
  assert.equal(new Set(keys).size, 4, 'literal 5/6/7/8-row detail skeletons are four distinct shapes');

  const fragmentDetail = parseTemplate({
    key: 'card-detail',
    html: `<div class="detail-hero"><div class="detail-art"><img src="\${icon}" alt=""></div><div class="detail-meta"><span class="detail-rarity">\${rarityLabel}</span><div class="detail-name"><h3>\${name}</h3><i>\${cost}</i></div><span class="detail-kind">\${kindLabel}</span></div></div><p class="detail-desc">\${desc}</p><div class="detail-stats">\${stats}</div>`,
    fragments: { stats: { itemTemplate: '<div class="detail-stat"><span>${label}</span><b>${value}</b></div>', key: 'label' } },
  });
  assert.equal(fragmentDetail.componentShapeSignature, 'root(div.detail-hero(div.detail-art(img()),div.detail-meta(span.detail-rarity(),div.detail-name(h3(),i()),span.detail-kind())),p.detail-desc(),div.detail-stats())');
  assert.ok(fragmentDetail.slotCounts.fragment === 1);
});

test('parseHtml exposes concrete shape metadata while parsed templates expose round-trip shape keys', () => {
  const raw = parseHtml('<div class="a"><span class="b">x</span></div>');
  assert.equal(raw.type, 'root');
  assert.equal(raw.id, 'root');
  assert.match(raw.shapeKey, /^cs_[0-9a-f]{16}$/);
  assert.equal(raw.shapeKey, raw.componentShapeKey);
  assert.equal(raw.templateKey, null);
  assert.equal(raw.tagShapeKey, 'root(div(span()))');
  const tpl = parseTemplate('<div class="a"><span class="b">${text}</span></div>');
  assert.equal(tpl.componentShapeKey, raw.shapeKey);
  assert.equal(tpl.tagShapeKey, raw.tagShapeKey);

  const keys = shapeKeysOfPlan(tpl.root);
  assert.equal(keys.componentShapeKey, tpl.componentShapeKey);
  assert.equal(keys.tagShapeKey, tpl.tagShapeKey);

  // concrete rendering helpers produce expected structural fields
  const btn = parseHtml('<button class="card selected" style="color:red; --x: 1" title="t">go</button>').children[0];
  assert.deepEqual(btn.attrs, { title: 't' });
  assert.deepEqual(btn.classes, ['card', 'selected']);
  assert.deepEqual(btn.style, { color: 'red', '--x': '1' });
  const parts = [{ type: 'static', value: 'a' }, { type: 'slot', expr: 'x', slotIndex: 0 }];
  assert.equal(renderPartsToString(parts, () => 'b'), 'ab');
  assert.equal(renderPartsToString(parts, () => null), 'a');
});

test('template interpolation lexer handles regex literals, comments and nested template literals', () => {
  const regexTpl = parseTemplate('<div><span>${name.replace(/\'/g, "&quot;")}</span><b>${tail}</b></div>');
  assert.equal(regexTpl.fastEligible, true);
  assert.deepEqual(regexTpl.slotCounts, { text: 2, attr: 0, class: 0, style: 0, fragment: 0 });
  const top = regexTpl.root.children[0];
  assert.deepEqual(top.children.map((c) => (c.type === 'element' ? c.tag : '#text')), ['span', 'b']);
  assert.equal(top.children[0].children[0].parts[0].expr, 'name.replace(/\'/g, "&quot;")');
  assert.equal(top.children[1].children[0].parts[0].expr, 'tail');

  const commentTpl = parseTemplate('<span>${ /* } */ name}</span>');
  assert.equal(commentTpl.fastEligible, true);
  assert.equal(commentTpl.slots.length, 1);
  assert.ok(commentTpl.slots[0].expr.includes('name'));
  assert.notEqual(commentTpl.slots[0].expr, ' /* ');
  const commentRendered = planReconcile(null, commentTpl, { name: 'X' });
  assert.equal(commentRendered.tree.children[0].children[0].text, 'X');

  const lineCommentTpl = parseTemplate('<span>${ // }\n name}</span>');
  assert.equal(lineCommentTpl.fastEligible, true);
  assert.ok(lineCommentTpl.slots[0].expr.includes('name'));

  const nestedTpl = parseTemplate('<div><span>${`a${b}c`}</span><i>${tail}</i></div>');
  assert.equal(nestedTpl.fastEligible, true);
  assert.equal(nestedTpl.slots.length, 2);
  assert.equal(nestedTpl.root.children[0].children.length, 2);
  assert.equal(nestedTpl.root.children[0].children[1].tag, 'i');

  const classRegexTpl = parseTemplate('<div><span>${name.replace(/}/g, "")}</span><b>${tail}</b></div>');
  assert.equal(classRegexTpl.fastEligible, true);
  assert.equal(classRegexTpl.slots.length, 2);
  assert.equal(classRegexTpl.root.children[0].children.length, 2);

  const divisionTpl = parseTemplate('<div><span>${count / 2 / 3}</span><b>${tail}</b></div>');
  assert.equal(divisionTpl.fastEligible, true);
  assert.equal(divisionTpl.root.children[0].children.length, 2);
  assert.equal(divisionTpl.slots[0].expr, 'count / 2 / 3');
});

test('parseHtml concrete mode treats literal ${...} as text and never runs interpolation scanning', () => {
  const html = '<div><pre>${a.replace(/"/g, "&quot;")}</pre><p class="after">AFTER</p></div>';
  const raw = parseHtml(html);
  const div = raw.children[0];
  assert.equal(div.tag, 'div');
  assert.deepEqual(div.children.map((c) => (c.type === 'element' ? c.tag : '#text')), ['pre', 'p']);
  assert.equal(div.children[0].children[0].text, '${a.replace(/"/g, """)}');
  assert.deepEqual(div.children[1].classes, ['after']);
  assert.equal(div.children[1].children[0].text, 'AFTER');
  assert.ok(raw.shapeKey.includes('cs_'));

  const attr = parseHtml('<div title="pre ${x.replace(/x/g, \'q\')} post">ok</div>');
  assert.equal(attr.children[0].attrs.title, 'pre ${x.replace(/x/g, \'q\')} post');
  assert.equal(attr.children[0].children[0].text, 'ok');
});

test('malformed or suspicious interpolation conservatively marks the template ineligible', () => {
  const cases = [
    '<div><span>${name</span><i>${tail}</i></div>',
    '<div>${name',
    '<div>${   }</div>',
    '<div>${a + \'unterminated}</div>',
    '<div>${ /* unclosed comment } name}</div>',
    '<div>${a + (b}</div>',
    '<div>${a[b}</div>',
  ];
  for (const html of cases) {
    const tpl = parseTemplate(html);
    assert.equal(tpl.fastEligible, false, `expected ineligible for ${html}`);
    assert.equal(tpl.ineligibleReason, 'malformed-interpolation');
    const res = planReconcile(null, tpl, { name: 'x', tail: 'y', a: 1 });
    assert.equal(res.fullReplace, true);
    assert.equal(res.reason, 'ineligible-template:malformed-interpolation');
    assert.equal(res.tree, null);
  }
  const closedComment = parseTemplate('<div>${ /* closed } comment */ name}</div>');
  assert.equal(closedComment.fastEligible, true, 'closed block comment is valid');
});

test('registered fragment expressions used in attributes are rejected instead of stringifying arrays', () => {
  const tpl = parseTemplate({
    html: '<div class="x" title="${items}">body</div>',
    fragments: { items: { itemTemplate: '<i>${name}</i>', key: 'name' } },
  });
  assert.equal(tpl.fastEligible, false);
  assert.equal(tpl.ineligibleReason, 'fragment-in-non-text');
  const res = planReconcile(null, tpl, { items: [{ name: 'a' }, { name: 'b' }] });
  assert.equal(res.fullReplace, true);
  assert.equal(res.reason, 'ineligible-template:fragment-in-non-text');

  const clsTpl = parseTemplate({
    html: '<div class="base ${items}">ok</div>',
    fragments: { items: { itemTemplate: '<i>${name}</i>', key: 'name' } },
  });
  assert.equal(clsTpl.fastEligible, false);
  assert.equal(clsTpl.ineligibleReason, 'fragment-in-non-text');
});
