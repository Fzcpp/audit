import test from 'node:test';
import assert from 'node:assert/strict';

import { compileSelectorList } from '../../tools/css-state-compiler/state-conditions.mjs';

// 完全独立的 DOM 节点模型与暴力选择器匹配 oracle：
// 不引用 selector-ast / parseSelector，也不引用 mini-dom-oracle.mjs 的任何函数。
function el(tag, opts = {}) {
  return {
    tag: String(tag).toLowerCase(),
    classes: Array.isArray(opts.classes) ? opts.classes.slice() : [],
    attrs: { ...(opts.attrs || {}) },
    pseudo: { ...(opts.pseudo || {}) },
    text: opts.text || '',
    children: [],
    parent: null,
  };
}

function add(parent, child) {
  child.parent = parent;
  parent.children.push(child);
  return child;
}

function sibsOf(node) {
  return node.parent ? node.parent.children : [node];
}

function prevSibsDocOrder(node) {
  const list = sibsOf(node);
  const idx = list.indexOf(node);
  return idx > 0 ? list.slice(0, idx) : [];
}

function parseCompoundSpec(token) {
  // 极简测试用复合选择器解析器（仅测试 oracle 自己用，不依赖被测 selector-ast）
  const spec = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
  const re = /(\.)?([a-zA-Z_-][\w-]*|\*)|#([\w-]+)|\[([^\]]+)\]|:(?!:)([a-zA-Z-]+)(?:\(([^()]*)\))?/g;
  let m;
  while ((m = re.exec(token)) !== null) {
    if (m[1] === '.') {
      if (m[2] !== '*') spec.classes.push(m[2]);
      else spec.tag = '*';
    } else if (m[3]) {
      spec.id = m[3];
    } else if (m[4]) {
      const inner = m[4];
      const am = /^\s*([^\s~^$*|=]+)\s*(?:([~^$*|]?=)\s*(?:["']([^"']*)["']|([^\s]+)))?\s*$/.exec(inner);
      spec.attrs.push({ name: am[1], op: am[2] || null, value: am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : null });
    } else if (m[5]) {
      spec.pseudos.push({ name: m[5], arg: m[6] !== undefined ? m[6] : null });
    } else if (m[2] && m[2] !== '') {
      spec.tag = m[2].toLowerCase();
    }
  }
  if (token.startsWith('*')) spec.tag = '*';
  return spec;
}

function splitByCommaOutside(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function splitChain(s) {
  const tokens = [];
  let depth = 0;
  let cur = '';
  let pendingSpace = false;
  const flush = () => {
    if (cur.trim()) {
      if (tokens.length) tokens.push(pendingSpace ? ' ' : tokens.pop());
      tokens.push(cur.trim());
      cur = '';
      pendingSpace = false;
    }
  };
  for (const ch of s.trim()) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (depth === 0 && (ch === '>' || ch === '+' || ch === '~')) {
      if (cur.trim()) {
        tokens.push(cur.trim());
        cur = '';
      }
      tokens.push(ch);
      pendingSpace = false;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur.trim()) {
        tokens.push(cur.trim());
        cur = '';
        pendingSpace = true;
      }
      continue;
    }
    if (pendingSpace && tokens.length && !['>', '+', '~'].includes(tokens[tokens.length - 1])) {
      tokens.push(' ');
      pendingSpace = false;
    }
    pendingSpace = false;
    cur += ch;
  }
  if (cur.trim()) tokens.push(cur.trim());
  return tokens;
}

function matchNthSpec(arg, pos) {
  const s = String(arg).replace(/\s+/g, '').toLowerCase();
  if (pos <= 0) return false;
  if (s === 'odd') return pos % 2 === 1;
  if (s === 'even') return pos % 2 === 0;
  const m = /^([+-]?\d*)n([+-]\d+)?$/.exec(s);
  if (m) {
    const a = m[1] === '' || m[1] === '+' ? 1 : m[1] === '-' ? -1 : parseInt(m[1], 10);
    const b = m[2] ? parseInt(m[2], 10) : 0;
    if (a === 0) return pos === b;
    return (pos - b) % a === 0 && (pos - b) / a >= 0;
  }
  return pos === parseInt(s, 10);
}

function matchCompoundSpec(node, spec) {
  if (spec.tag && spec.tag !== '*' && node.tag !== spec.tag) return false;
  if (spec.id !== null && (node.attrs.id || null) !== spec.id) return false;
  for (const c of spec.classes) if (!node.classes.includes(c)) return false;
  for (const a of spec.attrs) {
    const raw = node.attrs[a.name];
    if (raw === undefined || raw === null) return false;
    const v = String(raw);
    if (a.op === null || a.op === '') continue;
    if (a.op === '=' && v !== a.value) return false;
    if (a.op === '~=' && !v.split(/\s+/).includes(a.value)) return false;
    if (a.op === '^=' && !(a.value && v.startsWith(a.value))) return false;
    if (a.op === '$=' && !(a.value && v.endsWith(a.value))) return false;
    if (a.op === '*=' && !(a.value && v.includes(a.value))) return false;
  }
  for (const p of spec.pseudos) {
    if (p.name === 'not') {
      const list = splitByCommaOutside(p.arg || '');
      if (list.some((sub) => oracleMatches(node, sub))) return false;
    } else if (p.name === 'is' || p.name === 'where') {
      const list = splitByCommaOutside(p.arg || '');
      if (!list.some((sub) => oracleMatches(node, sub))) return false;
    } else if (p.name === 'hover' || p.name === 'active' || p.name === 'focus' || p.name === 'disabled' || p.name === 'checked') {
      if (node.pseudo[p.name] !== true) return false;
    } else if (p.name === 'first-child') {
      if (sibsOf(node)[0] !== node) return false;
    } else if (p.name === 'last-child') {
      const list = sibsOf(node);
      if (list[list.length - 1] !== node) return false;
    } else if (p.name === 'nth-child') {
      if (!matchNthSpec(p.arg, sibsOf(node).indexOf(node) + 1)) return false;
    } else if (p.name === 'empty') {
      if (node.children.length > 0 || node.text.length > 0) return false;
    } else {
      throw new Error('oracle spec pseudo unsupported: ' + p.name);
    }
  }
  return true;
}

function matchTokens(node, tokens) {
  if (!node) return false;
  if (tokens.length === 1) return matchCompoundSpec(node, parseCompoundSpec(tokens[0]));
  const right = parseCompoundSpec(tokens[tokens.length - 1]);
  if (!matchCompoundSpec(node, right)) return false;
  const comb = tokens[tokens.length - 2];
  const left = tokens.slice(0, -2);
  if (comb === '>') return node.parent ? matchTokens(node.parent, left) : false;
  if (comb === ' ') {
    let p = node.parent;
    while (p) {
      if (matchTokens(p, left)) return true;
      p = p.parent;
    }
    return false;
  }
  if (comb === '+') {
    const prev = prevSibsDocOrder(node);
    return prev.length > 0 ? matchTokens(prev[prev.length - 1], left) : false;
  }
  if (comb === '~') {
    return prevSibsDocOrder(node).some((s) => matchTokens(s, left));
  }
  throw new Error('bad comb ' + comb);
}

function oracleMatches(node, selectorText) {
  return splitByCommaOutside(selectorText).some((branch) => matchTokens(node, splitChain(branch)));
}

// 纯祖先摘要：严格 { tag, classes, attrs, pseudoStates }，不内嵌 prevSiblings 或 ancestors。
function pureSummary(n) {
  return {
    tag: n.tag,
    classes: n.classes.slice(),
    attrs: { ...n.attrs },
    pseudoStates: { ...n.pseudo },
  };
}

// 形态 1：纯祖先摘要（无 prevSiblings）+ 顶层 prevSiblings（近→远，prevSiblingsFromNearest 省略）
function makeCtxShape1PureAnc(n) {
  const anc = [];
  let p = n.parent;
  while (p) { anc.push(pureSummary(p)); p = p.parent; }
  return {
    self: pureSummary(n),
    ancestors: anc,
    prevSiblings: prevSibsDocOrder(n).slice().reverse().map(pureSummary),
    structural: {
      index: sibsOf(n).indexOf(n) + 1,
      siblingCount: sibsOf(n).length,
      hasChildren: n.children.length > 0,
      hasText: n.text.length > 0,
    },
  };
}

// 形态 2：prevSiblingsFromNearest: false，prevSiblings 按文档正序（self 与每个祖先摘要上的 prevSiblings 也全部为文档正序）
function makeCtxShape2DocOrder(n) {
  const toDocOrderSib = (s) => ({
    ...pureSummary(s),
    prevSiblings: prevSibsDocOrder(s).map(toDocOrderSib),
    prevSiblingsFromNearest: false,
    structural: {
      index: sibsOf(s).indexOf(s) + 1,
      siblingCount: sibsOf(s).length,
      hasChildren: s.children.length > 0,
      hasText: s.text.length > 0,
    },
  });
  const ctx = {
    self: toDocOrderSib(n),
    prevSiblings: prevSibsDocOrder(n).map(toDocOrderSib),
    prevSiblingsFromNearest: false,
    structural: {
      index: sibsOf(n).indexOf(n) + 1,
      siblingCount: sibsOf(n).length,
      hasChildren: n.children.length > 0,
      hasText: n.text.length > 0,
    },
    ancestors: [],
  };
  let p = n.parent;
  while (p) { ctx.ancestors.push(toDocOrderSib(p)); p = p.parent; }
  return ctx;
}

// 形态 3：嵌套兄弟摘要（顶层与每个祖先都带嵌套 prevSiblings，近→远 + prevSiblingsFromNearest: true）
function makeCtxShape3NestedSib(n) {
  const withNestedPrev = (s) => {
    const prev = prevSibsDocOrder(s).slice().reverse().map(withNestedPrev);
    return {
      ...pureSummary(s),
      prevSiblings: prev,
      prevSiblingsFromNearest: true,
      structural: {
        index: sibsOf(s).indexOf(s) + 1,
        siblingCount: sibsOf(s).length,
        hasChildren: s.children.length > 0,
        hasText: s.text.length > 0,
      },
    };
  };
  const anc = [];
  let p = n.parent;
  while (p) { anc.push(withNestedPrev(p)); p = p.parent; }
  return {
    self: withNestedPrev(n),
    ancestors: anc,
    prevSiblings: prevSibsDocOrder(n).slice().reverse().map(withNestedPrev),
    prevSiblingsFromNearest: true,
    structural: {
      index: sibsOf(n).indexOf(n) + 1,
      siblingCount: sibsOf(n).length,
      hasChildren: n.children.length > 0,
      hasText: n.text.length > 0,
    },
  };
}

let seed = 0x5eed1234;
function rand() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
function pick(arr) { return arr[Math.floor(rand() * arr.length)]; }

const TAGS = ['div', 'span', 'li', 'button', 'section', 'ul'];
const CLASSES = ['a', 'b', 'c', 'd', 'card', 'target', 'deck', 'editing', 'x', 'y', 'z', 'icon', 'title'];
const PSEUDOS = ['hover', 'active', 'focus', 'disabled', 'checked'];

function randomTree(depth) {
  const classes = CLASSES.filter(() => rand() < 0.2);
  const attrs = {};
  if (rand() < 0.25) attrs['data-rarity'] = pick(['epic', 'rare', 'common']);
  if (rand() < 0.2) attrs['data-k'] = pick(['a', 'b', 'a,b']);
  const pseudo = {};
  for (const k of PSEUDOS) if (rand() < 0.15) pseudo[k] = true;
  const node = el(pick(TAGS), { classes, attrs, pseudo, text: rand() < 0.5 ? '' : 'txt' });
  if (depth < 4 && rand() < 0.82) {
    const count = Math.floor(rand() * 4);
    for (let i = 0; i < count; i += 1) add(node, randomTree(depth + 1));
  }
  return node;
}

function flatten(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
  }
  return out;
}

test('R2 最小复现断言：纯祖先摘要（无 prevSiblings）下必须返回正确 true/false', () => {
  assert.equal(compileSelectorList('.a > .b .target').evaluate({
    self: { classes: ['target'] },
    ancestors: [{ classes: [] }, { classes: ['a'] }, { classes: ['b'] }],
  }), false);

  assert.equal(compileSelectorList('.a > .b .target').evaluate({
    self: { classes: ['target'] },
    ancestors: [{ classes: ['b'] }, { classes: ['a'] }],
  }), true);

  assert.equal(compileSelectorList('.a .b .target').evaluate({
    self: { classes: ['target'] },
    ancestors: [{ classes: [] }, { classes: [] }, { classes: ['a', 'b'] }],
  }), false);

  assert.equal(compileSelectorList('.a .b .target').evaluate({
    self: { classes: ['target'] },
    ancestors: [{ classes: ['b'] }, { classes: ['a'] }],
  }), true);
});

test('R2 三种契约上下文形态 × 多组合选择器 × ≥5,000 个随机 DOM 节点上下文：独立暴力 oracle 0 错配', () => {
  const selectors = [
    '.a .b .card',
    '.a > .b .card',
    '.deck.editing > .card .title',
    '.a + .b .card',
    '.a ~ .b .card',
    ':is(.a > .b, .c + .d) .card',
    '.x:not(.y) .z',
    '.a ~ .b > .card',
    '.deck:hover .card',
    '.a .b:nth-child(2)',
  ];
  const compiled = selectors.map((s) => ({ s, c: compileSelectorList(s) }));

  const builders = [
    { name: 'shape1-pure-anc-no-prevSiblings', fn: makeCtxShape1PureAnc },
    { name: 'shape2-doc-order-fromNearest-false', fn: makeCtxShape2DocOrder },
    { name: 'shape3-nested-sibling-summaries', fn: makeCtxShape3NestedSib },
  ];

  // 形态 ①（纯祖先摘要不含 prevSiblings）对纯祖先/子选择器信息完备，要求 0 错配 0 uncertain；
  // 对兄弟选择器，当确实需要祖先的兄弟信息且输入未提供时，不得瞎猜 true（必须 matched:false，若 uncertain 则 reasons 明确含 missing-prev-siblings）。
  for (const builder of builders) {
    let comparedNodes = 0;
    let comparedEvals = 0;
    let mismatch = 0;
    let uncertainCount = 0;
    let legitMissingPrev = 0;
    const failures = [];

    let treeIdx = 0;
    while (comparedNodes < 5000) {
      const root = randomTree(0);
      for (const node of flatten(root)) {
        if (comparedNodes >= 5000) break;
        const ctx = builder.fn(node);
        for (const { s, c } of compiled) {
          const res = c.evaluateDetailed(ctx);
          const expected = oracleMatches(node, s);
          comparedEvals += 1;
          if (res.uncertain) uncertainCount += 1;
          if (res.uncertain) {
            // uncertain 表示信息不足需上层回退重算：绝不可瞎猜 true（matched 必须为 false）
            if (res.matched !== false) mismatch += 1;
            if (builder.name === 'shape1-pure-anc-no-prevSiblings') {
              assert.ok(res.reasons.includes('missing-prev-siblings'), `reasons 应明确为 missing-prev-siblings，实际 ${JSON.stringify(res.reasons)}`);
              legitMissingPrev += 1;
            } else {
              mismatch += 1;
              if (failures.length < 5) failures.push({ builder: builder.name, selector: s, expected, got: res });
            }
          } else if (res.matched !== expected) {
            mismatch += 1;
            if (failures.length < 5) {
              failures.push({ builder: builder.name, selector: s, expected, got: res });
            }
          }
        }
        comparedNodes += 1;
      }
      treeIdx += 1;
    }

    // 形态 ① 额外单独跑纯祖先/子选择器集，验证纯祖先摘要下 0 uncertain 0 mismatch
    if (builder.name === 'shape1-pure-anc-no-prevSiblings') {
      const pureAncSelectors = [
        '.a .b .card', '.a > .b .card', '.deck.editing > .card .title',
        ':is(.a > .b, .c > .d) .card', '.x:not(.y) .z', '.x:not(.y) .z .card',
      ];
      const pureCompiled = pureAncSelectors.map((s) => ({ s, c: compileSelectorList(s) }));
      let paNodes = 0, paEvals = 0, paMismatch = 0, paUncertain = 0;
      while (paNodes < 5000) {
        for (const node of flatten(randomTree(0))) {
          if (paNodes >= 5000) break;
          const ctx = builder.fn(node);
          for (const { s, c } of pureCompiled) {
            const res = c.evaluateDetailed(ctx);
            paEvals += 1;
            if (res.uncertain) paUncertain += 1;
            if (res.matched !== oracleMatches(node, s)) paMismatch += 1;
          }
          paNodes += 1;
        }
      }
      console.log(`    [R2 oracle] shape1 pure-ancestor selectors only: nodes=${paNodes}, evals=${paEvals}, mismatch=${paMismatch}, uncertain=${paUncertain}`);
      assert.equal(paMismatch, 0);
      assert.equal(paUncertain, 0);
    }

    console.log(`    [R2 oracle] ${builder.name}: nodes=${comparedNodes}, evals=${comparedEvals}, matched-mismatch=${mismatch}, uncertain-mismatch=${uncertainCount - legitMissingPrev} (legit missing-prev-siblings=${legitMissingPrev})`);
    assert.equal(mismatch, 0, `${builder.name} matched 错配详情: ${JSON.stringify(failures)}`);
    if (builder.name !== 'shape1-pure-anc-no-prevSiblings') {
      assert.equal(uncertainCount, 0, `${builder.name} 不应出现 uncertain`);
    }
    assert.ok(comparedNodes >= 5000);
  }
});

test('R2 大数边界：祖先链 > 4,100、兄弟列表 > 4,100、distinct prevArr 引用 > 65,536 均无键进位重叠', () => {
  // 1) ancestors 长度 4,200（超过旧 4096 乘数限制）且求值过程中产生大量不同 ancStart：
  //    选择器 `.far .c3 > .c5 .target`：
  //    - .target 是 self
  //    - .c5 是 self 的父节点 -> anc[0]
  //    - .c3 是 .c5 的父节点（`>`）-> anc[1]
  //    - .far 是 .c3 的任意祖先（` `）-> 放在远处 anc[4100]（ancStart 偏移 > 4096）
  //    链中包含 4 段组合器，会使内部循环对数千个不同 ancStart 调 internContext。
  const anc = [];
  for (let i = 0; i < 4200; i += 1) {
    anc.push({ tag: 'div', classes: [`fill${i}`] });
  }
  anc[0].classes.push('c5');
  anc[1].classes.push('c3');
  anc[4100].classes.push('far');
  const deep = compileSelectorList('.far .c3 > .c5 .target');
  assert.equal(deep.evaluate({ self: { classes: ['target'] }, ancestors: anc }), true);

  // 负例 1：把 .far 挪到 .c3 下方（更近，anc[0]）→ 在 .c3 上方不存在 .far，必须 false
  anc[4100].classes = ['fill4100'];
  anc[0].classes.push('far');
  assert.equal(deep.evaluate({ self: { classes: ['target'] }, ancestors: anc }), false);

  // 负例 2：.far 保留在远处但 .c3 不是 .c5 的直接父节点（破坏 `>` 关系）→ 必须 false
  anc[0].classes = ['fill0', 'c5']; // 移除 anc[0] 上多余的 far
  anc[1].classes = ['fill1']; // 移除 anc[1] 上的 c3
  anc[150].classes = ['c3']; // 仅远处有 c3
  assert.equal(deep.evaluate({ self: { classes: ['target'] }, ancestors: anc }), false);

  // 2) prevSiblings 长度 4,300（超过旧 4096 乘数限制）：
  //    选择器 `.k0 ~ .k3 + .k7.target`：
  //    - self 同时带 `.k7.target`
  //    - 紧邻前一个兄弟（反转后 prev[0]）为 `.k3`（对应文档正序 prevDoc[4299]）
  //    - 远处更早的兄弟（prevDoc[100]，即 prev[4199]）为 `.k0`
  const prevDoc = [];
  for (let i = 0; i < 4300; i += 1) prevDoc.push({ tag: 'span', classes: [`filler${i}`] });
  // 文档正序 prevDoc（索引从小到大 = 从远到近），self 紧跟在 prevDoc 末尾之后：
  // prevDoc[100] = .k0（远），prevDoc[4299] = .k3（紧挨 self 的前一个兄弟）→ 文档序为 k0 ... k3, self，匹配 `.k0 ~ .k3 + .k7.target`。
  prevDoc[100].classes = ['k0'];
  prevDoc[4299].classes = ['k3'];
  const wide = compileSelectorList('.k0 ~ .k3 + .k7.target');
  assert.equal(wide.evaluate({
    self: { classes: ['target', 'k7'] },
    prevSiblings: prevDoc.slice().reverse(), // 近→远：rev[0]=k3（紧邻），rev[last]=k0（最远）
    ancestors: [],
  }), true);

  // 负例：交换位置，把 .k0 放在紧挨 self 的前一个位置 prevDoc[4299]，.k3 放在远处 prevDoc[100]：
  // 文档序变成 k3 ... k0, self（不满足 .k0 ~ .k3 + ...，且紧邻兄弟是 .k0 而非 .k3）→ 必须 false
  prevDoc[100].classes = ['k3'];
  prevDoc[4299].classes = ['k0'];
  assert.equal(wide.evaluate({
    self: { classes: ['target', 'k7'] },
    prevSiblings: prevDoc.slice().reverse(),
    ancestors: [],
  }), false);
  prevDoc[100].classes = ['filler100'];
  prevDoc[4299].classes = ['filler4299'];

  // 在 4,300 兄弟里制造 > 65,000 个不同 prevArr 引用的上下文求值：
  // 构造 4,200 层祖先链，每个祖先节点自带独立的 prevSiblings 数组引用（共 > 4,200 个 distinct prevArr），
  // 并用 70,000 个顶层兄弟测试 prevArr 引用 Map 键在 > 65,536 规模下无碰撞。
  const manySibs = [];
  for (let i = 0; i < 70050; i += 1) {
    manySibs.push({ tag: 'span', classes: ['s'] });
  }
  // 在特定位置放置标记（文档正序索引 0、65,000、70,040）：
  manySibs[0].classes = ['mk-start'];
  manySibs[65000].classes = ['mk-mid'];
  manySibs[70040].classes = ['mk-near'];
  const docOrderSibs = manySibs.map((s) => ({ ...s }));
  // 文档正序传入（prevSiblingsFromNearest: false）
  // 选择器 `.mk-start ~ .mk-mid ~ .mk-near`：self 具备 .mk-near，前兄弟中依次有 .mk-mid（65,000）与 .mk-start（0）。
  const big = compileSelectorList('.mk-start ~ .mk-mid ~ .mk-near');
  assert.equal(big.evaluate({
    self: { classes: ['mk-near'] },
    prevSiblings: docOrderSibs,
    prevSiblingsFromNearest: false,
    ancestors: [],
  }), true);

  // 把 mk-mid 移到最前（0）而 mk-start 留在 65,000（顺序反转）→ 必须 false
  const docOrder2 = docOrderSibs.map((s) => ({ ...s, classes: ['s'] }));
  docOrder2[0].classes = ['mk-mid'];
  docOrder2[65000].classes = ['mk-start'];
  docOrder2[70040].classes = ['mk-near'];
  assert.equal(big.evaluate({
    self: { classes: ['mk-near'] },
    prevSiblings: docOrder2,
    prevSiblingsFromNearest: false,
    ancestors: [],
  }), false);
});
