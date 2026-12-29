import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseHtml, parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile as realPlanReconcile } from '../../src/reconcile/reconcile.mjs';
import {
  classifyFragmentUpdate,
  createSlotFragmentBridge,
  extractFragmentSkeleton,
  extractSkeleton,
  skeletonKeyOf,
} from '../../src/reconcile-ir/slot-fragment-bridge.mjs';

function spyPlanner(impl = realPlanReconcile) {
  const calls = [];
  const fn = (...args) => {
    calls.push(args);
    return impl(...args);
  };
  fn.calls = calls;
  return fn;
}

const CARD_HTML = '<div class="card rarity-${rarity}" data-card-id="${id}" title="${title}"><span class="cost">${cost}</span><span class="name">${name}</span></div>';

test('same HTML returns noop with zero updates and zero planReconcile calls', () => {
  const planner = spyPlanner();
  const html = '<div class="card"><span>同值</span></div>';
  const res = classifyFragmentUpdate({
    templateId: 'card', fragmentSlotName: 'body', oldHtml: html, newHtml: html,
    knownTemplates: [CARD_HTML], planReconcile: planner,
  });
  assert.equal(res.action, 'noop');
  assert.equal(res.reason, 'same-html');
  assert.equal(planner.calls.length, 0);
});

test('same skeleton with different text routes to patch-slots and never calls planReconcile', () => {
  const planner = spyPlanner(() => { throw new Error('planReconcile must not be called on patch-slots'); });
  const knownTemplates = [{ templateId: 'card', html: CARD_HTML }];

  const res = classifyFragmentUpdate({
    templateId: 'card',
    fragmentSlotName: 'body',
    oldHtml: '<div class="card rarity-common" data-card-id="c1" title="旧"><span class="cost">3</span><span class="name">骑士</span></div>',
    newHtml: '<div class="card rarity-common" data-card-id="c1" title="旧"><span class="cost">5</span><span class="name">骑士王</span></div>',
    knownTemplates,
    planReconcile: planner,
  });

  assert.equal(res.action, 'patch-slots');
  assert.equal(res.templateId, 'card');
  assert.equal(typeof res.skeletonKey, 'string');
  assert.ok(res.skeletonKey.length > 0);
  assert.equal(res.requiresReconcile, false);
  assert.equal(Array.isArray(res.slotUpdates), true);
  assert.equal(res.slotUpdates.length, 2, 'only the two changed text slots are emitted');
  assert.deepEqual(res.slotUpdates.map((u) => u.value), ['5', '骑士王']);
  assert.ok(res.slotUpdates.every((u) => Object.prototype.hasOwnProperty.call(u, 'slotIndexOrName')));
  assert.equal(planner.calls.length, 0, 'patch-slots must not call planReconcile');

  // Also works via bridge factory injection and plain knownTemplates strings.
  const bridge = createSlotFragmentBridge({ planReconcile: planner });
  const res2 = bridge.classifyFragmentUpdate({
    templateId: 'card', fragmentSlotName: 'body',
    oldHtml: '<div class="card rarity-common" data-card-id="c1" title="旧"><span class="cost">3</span><span class="name">骑士</span></div>',
    newHtml: '<div class="card rarity-common" data-card-id="c1" title="新"><span class="cost">3</span><span class="name">骑士</span></div>',
    knownTemplates: [CARD_HTML],
  });
  assert.equal(res2.action, 'patch-slots');
  assert.equal(res2.slotUpdates.length, 1);
  assert.equal(res2.slotUpdates[0].value, '新');
  assert.equal(planner.calls.length, 0);
});

test('pre-registered explicit skeletonKey and dynamic class slot values match patch-slots', () => {
  const planner = spyPlanner();
  const oldHtml = '<div class="card rarity-common" data-card-id="c1" title="t"><span class="cost">3</span><span class="name">攻击</span></div>';
  const newHtml = '<div class="card rarity-epic" data-card-id="c1" title="t"><span class="cost">3</span><span class="name">攻击</span></div>';
  const registeredShapeKey = parseHtml(oldHtml).shapeKey;

  const res = classifyFragmentUpdate({
    templateId: 'card', fragmentSlotName: 'body', oldHtml, newHtml,
    knownTemplates: [{ templateId: 'card', skeletonKey: registeredShapeKey, html: CARD_HTML }],
    planReconcile: planner,
  });
  assert.equal(res.action, 'patch-slots');
  assert.equal(res.skeletonKey, registeredShapeKey);
  assert.equal(res.slotUpdates.length, 1);
  assert.equal(res.slotUpdates[0].kind, 'class');
  assert.equal(res.slotUpdates[0].value, 'card rarity-epic');
  assert.equal(planner.calls.length, 0);

  // Map form keyed by templateId works as well.
  const resMap = classifyFragmentUpdate({
    templateId: 'card', fragmentSlotName: 'body',
    oldHtml: '<div class="a" title="one"><i>x</i></div>',
    newHtml: '<div class="a" title="two"><i>x</i></div>',
    knownTemplates: new Map([['card', '<div class="a" title="${t}"><i>${txt}</i></div>']]),
    planReconcile: planner,
  });
  assert.equal(resMap.action, 'patch-slots');
  assert.equal(resMap.slotUpdates.length, 1);
  assert.equal(resMap.slotUpdates[0].value, 'two');
  assert.equal(planner.calls.length, 0);
});

test('skeleton parser never turns style CSS, data URI, quoted > or entities into bogus element nodes', () => {
  // 1) <style> rawtext containing literal "<b>"
  const s1 = extractFragmentSkeleton('<style>.a::before{content:"<b>"}</style><div><span>x</span></div>');
  const s1Base = extractFragmentSkeleton('<style>.a::before{content:"plain"}</style><div><span>y</span></div>');
  assert.deepEqual(s1.tags, ['style', 'div', 'span'], 'no bogus <b> element from CSS content');
  assert.equal(s1.skeletonKey, s1Base.skeletonKey, 'CSS text value does not change skeleton signature');
  assert.equal(s1.root.children[0].children[0].text, '.a::before{content:"<b>"}');

  // 2) style attribute containing data: URI semicolons and inline <svg> markup inside quotes
  const svgUrl = "background:url(data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'><path d='M0 0'/></svg>)";
  const s2 = extractSkeleton(`<div style="${svgUrl}" data-info='5 > 3'>ok</div>`);
  const s2Base = extractSkeleton('<div style="background:red" data-info="1">hello</div>');
  assert.deepEqual(s2.tags, ['div'], 'no svg/path element parsed from quoted style url');
  assert.equal(s2.skeletonKey, s2Base.skeletonKey, 'attribute values do not split skeleton');
  const styleSlot = s2.slots.find((sl) => sl.kind === 'style');
  assert.ok(styleSlot.value.includes('data:image/svg+xml;utf8,'), 'data URI semicolon not split into fake declarations');
  assert.ok(styleSlot.value.includes('<svg'), 'style slot retains full url value');

  // 3) single-quoted attribute containing > and < characters
  const s3 = extractFragmentSkeleton("<div title='a > b < b'>text</div>");
  assert.deepEqual(s3.tags, ['div']);
  assert.equal(s3.root.children[0].attrs.title, 'a > b < b');
  assert.equal(s3.skeletonKey, extractFragmentSkeleton('<div title="plain">other</div>').skeletonKey);

  // 4) HTML entities &lt;div&gt; and numeric entities must decode to text, not element nodes
  const s4 = extractFragmentSkeleton('<p>&lt;div&gt; &amp; &#60;span&#62;</p>');
  assert.deepEqual(s4.tags, ['p'], 'escaped markup stays a text node');
  assert.equal(s4.slots.length, 1);
  assert.equal(s4.slots[0].value, '<div> & <span>');
  assert.equal(s4.skeletonKey, extractFragmentSkeleton('<p>normal text</p>').skeletonKey);

  // Void & self-closing tags keep topology intact
  const v1 = extractFragmentSkeleton('<div><img src="a.png"><br/><input type="text"/></div>');
  const v2 = extractFragmentSkeleton('<div><img src="b.png"><br><input type="text"></div>');
  assert.deepEqual(v1.tags, ['div', 'img', 'br', 'input']);
  assert.equal(v1.skeletonKey, v2.skeletonKey);
  assert.equal(skeletonKeyOf('<div><br></div>'), extractSkeleton('<div><br></div>').skeletonKey);
});

test('style tag rawtext presence with unchanged CSS allows patch-slots while CSS edits fall back to L3', () => {
  const planner = spyPlanner();
  const baseStyle = '<style>.a::before{content:"<b>"}</style>';
  const res = classifyFragmentUpdate({
    templateId: 'styled', fragmentSlotName: 'body',
    oldHtml: `${baseStyle}<p>第一版</p>`,
    newHtml: `${baseStyle}<p>第二版</p>`,
    knownTemplates: [],
    planReconcile: planner,
  });
  assert.equal(res.action, 'patch-slots');
  assert.equal(res.slotUpdates.length, 1);
  assert.equal(res.slotUpdates[0].value, '第二版');
  assert.equal(planner.calls.length, 0);

  const cssEdit = classifyFragmentUpdate({
    templateId: 'styled', fragmentSlotName: 'body',
    oldHtml: baseStyle,
    newHtml: '<style>.a::before{content:"<i>"}</style>',
    knownTemplates: [],
    planReconcile: planner,
  });
  assert.equal(cssEdit.action, 'fallback-l3');
  assert.equal(planner.calls.length, 0);
});

test('child count and reorder changes route to keyed-reconcile using real planReconcile', () => {
  const planner = spyPlanner();
  const itemTemplate = '<li class="row" data-key="${id}"><span>${label}</span></li>';

  // Fragment is a list of <li> children directly inside FragmentSlot.
  const res = classifyFragmentUpdate({
    templateId: 'list-panel',
    fragmentSlotName: 'rows',
    oldHtml: '<li class="row" data-key="a"><span>甲</span></li><li class="row" data-key="b"><span>乙</span></li>',
    newHtml: '<li class="row" data-key="b"><span>乙2</span></li><li class="row" data-key="c"><span>丙</span></li><li class="row" data-key="a"><span>甲</span></li>',
    knownTemplates: [
      { templateId: 'list-row', html: itemTemplate, key: 'id' },
    ],
    planReconcile: planner,
  });

  assert.equal(res.action, 'keyed-reconcile');
  assert.equal(res.templateId, 'list-panel');
  assert.ok(res.skeletonKey);
  assert.ok(res.childrenPlan, 'childrenPlan is present');
  assert.equal(planner.calls.length >= 1, true, 'real planReconcile was invoked');
  assert.equal(res.childrenPlan.fullReplace, false);
  assert.ok(Array.isArray(res.childrenPlan.ops) && res.childrenPlan.ops.length > 0);
  assert.ok(Array.isArray(res.ops) && res.ops.length > 0);
  assert.ok(Array.isArray(res.plan.ops));
  const opKinds = new Set(res.ops.map((o) => o.op));
  assert.equal(opKinds.has('remove') || opKinds.has('insertBefore') || opKinds.has('moveBefore'), true);

  // Wrapped container <ul>...</ul> with fragments spec on a container template also works.
  const planner2 = spyPlanner();
  const resWrapped = classifyFragmentUpdate({
    templateId: 'hand-panel',
    fragmentSlotName: 'handList',
    oldHtml: '<ul class="hand"><li class="row" data-key="a"><span>A</span></li></ul>',
    newHtml: '<ul class="hand"><li class="row" data-key="a"><span>A</span></li><li class="row" data-key="d"><span>D</span></li></ul>',
    knownTemplates: {
      hand: {
        templateId: 'hand-panel',
        html: '<ul class="hand">${cards}</ul>',
        fragments: { cards: { itemTemplate: '<li class="row" data-key="${id}"><span>${label}</span></li>', key: 'id' } },
      },
    },
    planReconcile: planner2,
  });
  assert.equal(resWrapped.action, 'keyed-reconcile');
  assert.equal(resWrapped.fullReplace, false);
  assert.ok(resWrapped.ops.some((op) => op.op === 'insertBefore'), 'one inserted row emits insertBefore');
  assert.equal(planner2.calls.length >= 1, true);
});

test('dangerous on* handlers, <script> and javascript: URLs route to fallback-l3 without reconcile', () => {
  const dangerousCases = [
    ['script', '<div><script>alert(1)</script><span>safe</span></div>'],
    ['upper-script', '<DIV><SCRIPT>evil()</SCRIPT></DIV>'],
    ['onload', '<div onload="evil()">hi</div>'],
    ['onload-img', '<img src="x.png" onload=evil()>'],
    ['onclick', '<button type="button" onclick=\'evil()\'>点我</button>'],
    ['onerror-entity', '<img src="x" onerror="&#101;vil()">'],
    ['js-href', '<a href="javascript:alert(1)">link</a>'],
    ['js-href-spaces-case', '<a href="  JaVaScRiPt:alert(1)">link</a>'],
    ['js-href-tab-entity', '<a href="java&#x09;script:alert(1)">link</a>'],
    ['js-style-url', '<div style="background:url(javascript:evil())">x</div>'],
  ];

  for (const [label, newHtml] of dangerousCases) {
    const planner = spyPlanner();
    const res = classifyFragmentUpdate({
      templateId: 'unsafe-box', fragmentSlotName: 'frag',
      oldHtml: '<div>old</div>', newHtml,
      knownTemplates: ['<div><script>${x}</script></div>'],
      planReconcile: planner,
    });
    assert.equal(res.action, 'fallback-l3', `${label} must fall back to L3`);
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    assert.equal(planner.calls.length, 0, `${label} must not run reconcile`);
  }

  // Safe URLs and data:image resources are not falsely rejected as javascript: URLs.
  const safe = classifyFragmentUpdate({
    templateId: 'safe-box', fragmentSlotName: 'frag',
    oldHtml: '<div><a href="https://example.com/path?a=1&b=2">旧</a></div>',
    newHtml: '<div><a href="https://example.com/path?a=1&b=2">新</a></div>',
    knownTemplates: ['<div><a href="${url}">${txt}</a></div>'],
    planReconcile: spyPlanner(),
  });
  assert.equal(safe.action, 'patch-slots');
  assert.equal(safe.slotUpdates[0].value, '新');
});

test('string item templates without data-key and empty initial fragment also keyed-reconcile', () => {
  const planner = spyPlanner();
  const r1 = classifyFragmentUpdate({
    templateId: 'list-x', fragmentSlotName: 'items',
    oldHtml: '<ul><li><span>a</span></li></ul>',
    newHtml: '<ul><li><span>b</span></li><li><span>a2</span></li></ul>',
    knownTemplates: ['<li><span>${label}</span></li>'],
    planReconcile: planner,
  });
  assert.equal(r1.action, 'keyed-reconcile');
  assert.equal(r1.fullReplace, false);
  assert.ok(r1.ops.some((o) => o.op === 'insertBefore'));

  const planner2 = spyPlanner();
  const r2 = classifyFragmentUpdate({
    templateId: 'list-y', fragmentSlotName: 'items',
    oldHtml: '',
    newHtml: '<li data-key="1">one</li><li data-key="2">two</li>',
    knownTemplates: [{ itemTemplate: '<li data-key="${id}">${label}</li>', key: 'id' }],
    planReconcile: planner2,
  });
  assert.equal(r2.action, 'keyed-reconcile');
  assert.equal(r2.fullReplace, false);
  assert.equal(r2.ops.filter((o) => o.op === 'insertBefore').length, 2);
  assert.ok(planner2.calls.length >= 1);
});

test('attribute src value change on img emits attr slot update without planReconcile', () => {
  const planner = spyPlanner();
  const r = classifyFragmentUpdate({
    templateId: 'icon', fragmentSlotName: 'iconFrag',
    oldHtml: '<div class="icon"><img src="a.png" alt="icon"></div>',
    newHtml: '<div class="icon"><img src="b.png" alt="icon"></div>',
    knownTemplates: ['<div class="icon"><img src="${src}" alt="icon"></div>'],
    planReconcile: planner,
  });
  assert.equal(r.action, 'patch-slots');
  assert.equal(r.slotUpdates.length, 1);
  assert.equal(r.slotUpdates[0].kind, 'attr');
  assert.equal(r.slotUpdates[0].value, 'b.png');
  assert.equal(planner.calls.length, 0);
});

test('P1-1 heterogeneous items never coerced into the first item template (reviewer repro + variants)', () => {
  const planner = spyPlanner();

  // Reviewer repro 1: mixed registered templates tpl-a (.a) and tpl-b (.b)
  const r1 = classifyFragmentUpdate({
    templateId: 'mixed',
    fragmentSlotName: 'frag',
    oldHtml: '<div class="a">A1</div>',
    newHtml: '<div class="a">A1</div><div class="b">B1</div>',
    knownTemplates: [
      { templateId: 'tpl-a', html: '<div class="a">${text}</div>' },
      { templateId: 'tpl-b', html: '<div class="b">${text}</div>' },
    ],
    planReconcile: planner,
  });
  assert.notEqual(r1.action, 'keyed-reconcile', 'must not coerce .b into tpl-a');
  assert.equal(r1.action, 'fallback-l3');

  // Reviewer repro 2: item inner tag <span> replaced by <b>, plus EXTRA node, plus extra href attr
  const liTpl = '<li class="row"><span>${label}</span></li>';
  const mismatchNewHtmls = [
    '<ul><li class="row"><b>B</b></li><li class="row"><span>C</span></li></ul>',
    '<ul><li class="row"><span>A</span><span>EXTRA</span></li><li class="row"><span>C</span></li></ul>',
    '<ul><li class="row" data-extra="1"><span>B</span></li><li class="row"><span>C</span></li></ul>',
  ];
  for (const newHtml of mismatchNewHtmls) {
    const r = classifyFragmentUpdate({
      templateId: 'list-inner-mismatch',
      fragmentSlotName: 'rows',
      oldHtml: '<ul><li class="row"><span>A</span></li></ul>',
      newHtml,
      knownTemplates: [liTpl],
      planReconcile: planner,
    });
    assert.equal(r.action, 'fallback-l3', `mismatched inner structure must fall back: ${newHtml}`);
  }

  // Extra href attribute case (anchor items)
  const rHref = classifyFragmentUpdate({
    templateId: 'anchor-list',
    fragmentSlotName: 'links',
    oldHtml: '<div><a class="lnk" href="/1">one</a></div>',
    newHtml: '<div><a class="lnk" href="/1" title="t">one</a><a class="lnk" href="/2">two</a></div>',
    knownTemplates: ['<a class="lnk" href="${url}">${label}</a>'],
    planReconcile: planner,
  });
  assert.equal(rHref.action, 'fallback-l3', 'mismatched attribute set must not silently drop attributes');

  // Homogeneous list append/reorder still keyed-reconciles via real planReconcile.
  const rOk = classifyFragmentUpdate({
    templateId: 'list-ok', fragmentSlotName: 'rows',
    oldHtml: '<div><li class="row" data-key="a"><span>A</span></li></div>',
    newHtml: '<div><li class="row" data-key="a"><span>A2</span></li><li class="row" data-key="b"><span>B</span></li></div>',
    knownTemplates: ['<li class="row" data-key="${id}"><span>${label}</span></li>'],
    planReconcile: planner,
  });
  assert.equal(rOk.action, 'keyed-reconcile');
  assert.equal(rOk.fullReplace, false);
  assert.ok(rOk.tree && rOk.ops.length > 0);
});

test('P1-3 static class removal/replacement produces real class update or L3, never empty patch-slots', () => {
  const known = ['<ul class="list active"><li>${t}</li></ul>'];

  for (const targetClass of ['list', 'list other']) {
    const r = classifyFragmentUpdate({
      templateId: 'list-host',
      fragmentSlotName: 'body',
      oldHtml: '<ul class="list active"><li>a</li></ul>',
      newHtml: `<ul class="${targetClass}"><li>a</li></ul>`,
      knownTemplates: known,
    });
    if (r.action === 'patch-slots') {
      assert.ok(r.slotUpdates.length > 0, 'class change must never produce empty slotUpdates');
      const clsUpdates = r.slotUpdates.filter((u) => u.kind === 'class' || u.attrName === 'class');
      assert.equal(clsUpdates.length, 1, 'must contain exactly one class update');
      assert.equal(classTokens(clsUpdates[0].value), classTokens(targetClass), 'patched class value equals target class');
    } else {
      assert.equal(r.action, 'fallback-l3');
    }
  }

  // Dynamic class template: class change must go through class slot patch-slots (0 planReconcile).
  const planner = spyPlanner();
  const dyn = classifyFragmentUpdate({
    templateId: 'card',
    fragmentSlotName: 'body',
    oldHtml: '<div class="card rarity-common"><span>hi</span></div>',
    newHtml: '<div class="card rarity-rare"><span>hi</span></div>',
    knownTemplates: ['<div class="card rarity-${rarity}"><span>${t}</span></div>'],
    planReconcile: planner,
  });
  assert.equal(dyn.action, 'patch-slots');
  assert.equal(dyn.slotUpdates.length, 1);
  assert.equal(dyn.slotUpdates[0].kind, 'class');
  assert.equal(dyn.slotUpdates[0].attrName, 'class');
  assert.equal(dyn.slotUpdates[0].value, 'card rarity-rare');
  assert.equal(planner.calls.length, 0);
});

function classTokens(s) {
  return String(s).split(/\s+/).filter(Boolean).sort().join(' ');
}

test('P1-4 HTML5 entity-encoded javascript:/vbscript: bypass payloads all route to fallback-l3', () => {
  const payloads = [
    'javascript&colon;alert(1)',
    'vbscript&colon;msgbox(1)',
    'javascript&colonalert(1)',
    '&#106avascript:alert(1)',
    'java&#9script:alert(1)',
    '&#x6a;avascript:alert(1)',
    '&#x6a',
    'java&#x09script:alert(1)',
    'javascript&#58;alert(1)',
    'javascript&#58alert(1)',
    '&#106;avascript&#58;alert(1)',
    'JaVa&#x09;\nScRiPt&colon;alert(1)',
    'java\tscript:alert(1)',
    'java&#x0A;script:alert(1)',
    'vbscript&#58;msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'java&Tab;script:alert(1)',
    'java&NewLine;script:alert(1)',
    'java&Tabscript:alert(1)',
  ];

  for (const payload of payloads) {
    if (payload === '&#x6a') {
      // Bare &#x6a without following scheme is not a URL scheme by itself; test it as part of scheme.
      continue;
    }
    const res = classifyFragmentUpdate({
      templateId: 'link', fragmentSlotName: 'frag',
      oldHtml: '<a href="https://example.com">old</a>',
      newHtml: `<a href="${payload}">new</a>`,
      knownTemplates: ['<a href="${u}">${t}</a>'],
    });
    assert.equal(res.action, 'fallback-l3', `payload must be blocked: ${JSON.stringify(payload)}`);
  }

  const multiEntity = classifyFragmentUpdate({
    templateId: 'link', fragmentSlotName: 'frag',
    oldHtml: '<a href="https://example.com">old</a>',
    newHtml: '<a href="&#106&#x61;vascript&colonalert(1)">new</a>',
    knownTemplates: ['<a href="${u}">${t}</a>'],
  });
  assert.equal(multiEntity.action, 'fallback-l3');

  // Legitimate URLs must still patch normally without false positives.
  for (const safeUrl of ['https://example.com/path?a=1&b=2', '/path/to/page', '#anchor', './relative/page.html']) {
    const res = classifyFragmentUpdate({
      templateId: 'link', fragmentSlotName: 'frag',
      oldHtml: '<a href="https://old.example">old</a>',
      newHtml: `<a href="${safeUrl}">new</a>`,
      knownTemplates: ['<a href="${u}">${t}</a>'],
    });
    assert.equal(res.action, 'patch-slots', `safe URL must not be falsely rejected: ${safeUrl}`);
  }
});

test('unknown complex or unmatched skeletons fall back to L3 with explicit reason', () => {
  const planner = spyPlanner();
  const res = classifyFragmentUpdate({
    templateId: 'unknown', fragmentSlotName: 'frag',
    oldHtml: '<div class="a"><span>1</span></div>',
    newHtml: '<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>B</td></tr></tbody></table>',
    knownTemplates: [],
    planReconcile: planner,
  });
  assert.equal(res.action, 'fallback-l3');
  assert.ok(res.reason.length > 0);
  assert.equal(planner.calls.length, 0);
});

test('slot-fragment-bridge source is browser-safe pure JS without forbidden imports or globals', () => {
  const fileUrl = new URL('../../src/reconcile-ir/slot-fragment-bridge.mjs', import.meta.url);
  const raw = readFileSync(fileURLToPath(fileUrl), 'utf8');
  assert.equal(raw.includes('\r'), false, 'source uses LF only');
  const source = raw.replace(/\r\n?/g, '\n');
  assert.equal(/(?:from|import)\s*['"]node:/.test(source), false);
  assert.equal(/\brequire\s*\(/.test(source), false);
  assert.equal(source.includes('eval('), false);
  assert.equal(source.includes('new Function'), false);
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.equal(/\bwindow\s*\./.test(source), false);
  assert.equal(/\bdocument\s*\./.test(source), false);
  assert.equal(source.includes('dom-' + 'bridge'), false);
  assert.equal(typeof realPlanReconcile, 'function');
  assert.equal(typeof parseTemplate, 'function');
});
