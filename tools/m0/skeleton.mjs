import { createHash } from 'node:crypto';
import { placeholderIndices, containsHtmlTag } from './template-scanner.mjs';

export const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style']);
const SLOT_TYPES = ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeTagName(rawTag) {
  const t = rawTag.toLowerCase();
  return t.includes('__m0_expr_') ? '[dynamic]' : t;
}

export function tokenizeHtmlFragment(input) {
  const s = String(input == null ? '' : input);
  const n = s.length;
  const sLower = s.toLowerCase();
  const tokens = [];
  let i = 0;

  while (i < n) {
    if (s[i] !== '<') {
      const nextLt = s.indexOf('<', i);
      const end = nextLt === -1 ? n : nextLt;
      if (end > i) tokens.push({ type: 'text', text: s.slice(i, end) });
      i = end;
      continue;
    }

    if (s.startsWith('<!--', i)) {
      const close = s.indexOf('-->', i + 4);
      const end = close === -1 ? n : close + 3;
      tokens.push({ type: 'comment', text: s.slice(i + 4, close === -1 ? n : close), raw: s.slice(i, end) });
      i = end;
      continue;
    }

    if (s.startsWith('<!', i) || s.startsWith('<?', i)) {
      const close = s.indexOf('>', i + 2);
      const end = close === -1 ? n : close + 1;
      tokens.push({ type: 'decl', raw: s.slice(i, end) });
      i = end;
      continue;
    }

    if (s.startsWith('</', i)) {
      let j = i + 2;
      while (j < n && /\s/.test(s[j])) j += 1;
      const ts = j;
      while (j < n && /[^\s>]/.test(s[j])) j += 1;
      const rawTag = s.slice(ts, j);
      const gt = s.indexOf('>', j);
      if (rawTag && /[a-zA-Z_]/.test(rawTag[0]) && gt !== -1) {
        tokens.push({ type: 'close', tag: normalizeTagName(rawTag), raw: s.slice(i, gt + 1) });
        i = gt + 1;
      } else {
        tokens.push({ type: 'text', text: '<' });
        i += 1;
      }
      continue;
    }

    if (i + 1 < n && /[a-zA-Z_]/.test(s[i + 1])) {
      let j = i + 1;
      while (j < n && /[^\s/>]/.test(s[j])) j += 1;
      const rawTag = s.slice(i + 1, j);
      const tag = normalizeTagName(rawTag);
      const attrs = [];
      let selfClosing = false;
      let closed = false;

      while (j < n) {
        while (j < n && /\s/.test(s[j])) j += 1;
        if (j >= n) break;
        if (s[j] === '>') {
          j += 1;
          closed = true;
          break;
        }
        if (s[j] === '/' && s[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          closed = true;
          break;
        }
        if (s[j] === '/') {
          j += 1;
          continue;
        }
        const as = j;
        while (j < n && !/[\s=/>]/.test(s[j])) j += 1;
        if (j === as) {
          j += 1;
          continue;
        }
        const name = s.slice(as, j);
        while (j < n && /\s/.test(s[j])) j += 1;
        let value = '';
        let hasValue = false;
        if (s[j] === '=') {
          hasValue = true;
          j += 1;
          while (j < n && /\s/.test(s[j])) j += 1;
          if (s[j] === '"' || s[j] === "'") {
            const q = s[j];
            j += 1;
            const vs = j;
            while (j < n && s[j] !== q) j += 1;
            value = s.slice(vs, j);
            if (j < n) j += 1;
          } else {
            const vs = j;
            while (j < n && !/[\s>]/.test(s[j])) j += 1;
            value = s.slice(vs, j);
          }
        }
        attrs.push({ name, nameLower: name.toLowerCase(), value, hasValue });
      }

      tokens.push({ type: 'open', tag, rawTag, attrs, selfClosing, raw: s.slice(i, j), closed });
      i = j;

      if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
        const closeNeedle = `</${tag}`;
        const closePos = sLower.indexOf(closeNeedle, i);
        if (closePos === -1) {
          if (i < n) tokens.push({ type: 'text', text: s.slice(i) });
          i = n;
        } else {
          if (closePos > i) tokens.push({ type: 'text', text: s.slice(i, closePos) });
          const gt = s.indexOf('>', closePos + closeNeedle.length);
          const end = gt === -1 ? n : gt + 1;
          tokens.push({ type: 'close', tag, raw: s.slice(closePos, end) });
          i = end;
        }
      }
      continue;
    }

    tokens.push({ type: 'text', text: '<' });
    i += 1;
  }

  return tokens;
}

const IMPLIED_CLOSE = {
  li: new Set(['li']),
  p: new Set(['p', 'div', 'section', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']),
  tr: new Set(['tr']),
  td: new Set(['td', 'th', 'tr']),
  th: new Set(['td', 'th', 'tr']),
  option: new Set(['option']),
};

export function parseSkeletonTree(inputOrTokens) {
  const tokens = Array.isArray(inputOrTokens) ? inputOrTokens : tokenizeHtmlFragment(inputOrTokens);
  const root = { tag: '#root', attrs: [], children: [] };
  const stack = [root];

  for (const tok of tokens) {
    if (tok.type === 'comment' || tok.type === 'decl') continue;
    const top = stack[stack.length - 1];
    if (tok.type === 'text') {
      if (tok.text) top.children.push({ tag: '#text', text: tok.text, attrs: [], children: [] });
      continue;
    }
    if (tok.type === 'open') {
      const implied = IMPLIED_CLOSE[tok.tag];
      while (stack.length > 1 && implied && implied.has(stack[stack.length - 1].tag)) {
        stack.pop();
      }
      const node = { tag: tok.tag, attrs: tok.attrs.map((a) => ({ name: a.name, nameLower: a.nameLower, value: a.value, hasValue: a.hasValue })), children: [] };
      stack[stack.length - 1].children.push(node);
      if (!tok.selfClosing && !VOID_TAGS.has(tok.tag) && tok.tag !== '[dynamic]') {
        stack.push(node);
      }
      continue;
    }
    if (tok.type === 'close') {
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === tok.tag) {
          stack.length = s;
          break;
        }
      }
    }
  }

  return root;
}

export function staticClassesOf(node) {
  const out = new Set();
  for (const a of node.attrs || []) {
    if (a.nameLower === 'class') {
      for (const cls of String(a.value || '').split(/\s+/)) {
        if (cls && !cls.includes('__M0_EXPR_')) out.add(cls);
      }
    }
  }
  return Array.from(out).sort(codeUnitCompare);
}

export function stringLiteralsInExpr(expr) {
  const s = String(expr || '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      let j = i + 1;
      let cooked = '';
      while (j < s.length) {
        if (s[j] === '\\') {
          const next = s[j + 1];
          if (next === 'n') cooked += '\n';
          else if (next === 't') cooked += '\t';
          else if (next === 'r') cooked += '\r';
          else cooked += next ?? '';
          j += 2;
          continue;
        }
        if (s[j] === q) {
          j += 1;
          break;
        }
        cooked += s[j];
        j += 1;
      }
      out.push(cooked);
      i = j;
      continue;
    }
    i += 1;
  }
  return out;
}

export function dynamicClassCandidatesOf(node, exprs) {
  const set = new Set();
  for (const a of node.attrs || []) {
    if (a.nameLower !== 'class') continue;
    for (const idx of placeholderIndices(a.value || '')) {
      const ex = exprs && exprs[idx] ? exprs[idx].expr : '';
      for (const lit of stringLiteralsInExpr(ex)) {
        for (const cls of lit.split(/\s+/)) {
          if (cls && cls.length < 60 && !/[<>]/.test(cls) && !cls.includes('__M0_EXPR_')) set.add(cls);
        }
      }
    }
  }
  return Array.from(set).sort(codeUnitCompare);
}

function inlineStyleVars(node) {
  const consumed = new Set();
  const defined = new Set();
  for (const a of node.attrs || []) {
    if (a.nameLower !== 'style') continue;
    const val = String(a.value || '');
    const varRe = /var\(\s*(--[A-Za-z0-9_-]+)/g;
    let m;
    while ((m = varRe.exec(val)) !== null) consumed.add(m[1]);
    const defRe = /(^|;)\s*(--[A-Za-z0-9_-]+)\s*:/g;
    while ((m = defRe.exec(val)) !== null) defined.add(m[2]);
  }
  return { consumed: Array.from(consumed).sort(codeUnitCompare), defined: Array.from(defined).sort(codeUnitCompare) };
}

function slotTypeForContext(context) {
  switch (context) {
    case 'attr-class': return 'ClassSlot';
    case 'attr-style': return 'StyleSlot';
    case 'fragment': return 'FragmentSlot';
    case 'attr-src':
    case 'attr-other':
      return 'AttrSlot';
    default:
      return 'TextSlot';
  }
}

export function serializeTagShape(node) {
  if (node.tag === '#text') return '';
  const childShapes = (node.children || [])
    .filter((c) => c.tag !== '#text')
    .map(serializeTagShape);
  return `${node.tag}(${childShapes.join(',')})`;
}

export function serializeComponentShape(node) {
  if (node.tag === '#text') return '';
  const classes = staticClassesOf(node);
  const tagPart = classes.length ? `${node.tag}.${classes.join('.')}` : node.tag;
  const childShapes = (node.children || [])
    .filter((c) => c.tag !== '#text')
    .map(serializeComponentShape);
  return `${tagPart}(${childShapes.join(',')})`;
}

export function buildElementRecords(root, exprs) {
  const records = [];

  const visit = (node, parentIndex, path, prevSiblingIndices, childBucket) => {
    const idx = records.length;
    const vars = inlineStyleVars(node);
    const idAttr = (node.attrs || []).find((a) => a.nameLower === 'id');
    const classAttrs = (node.attrs || []).filter((a) => a.nameLower === 'class');
    const staticId = idAttr && idAttr.value && !idAttr.value.includes('__M0_EXPR_') ? idAttr.value : null;
    const idDynamic = Boolean(idAttr && String(idAttr.value || '').includes('__M0_EXPR_'));
    const classDynamic = classAttrs.some((a) => String(a.value || '').includes('__M0_EXPR_'));
    const rec = {
      index: idx,
      tag: node.tag,
      path,
      parentIndex,
      prevSiblingIndices: prevSiblingIndices.slice(),
      childElementIndices: [],
      attrs: (node.attrs || []).map((a) => ({ name: a.name, value: a.value, hasValue: a.hasValue })),
      staticClasses: staticClassesOf(node),
      dynamicClassCandidates: dynamicClassCandidatesOf(node, exprs),
      dynamicClassPossible: classDynamic,
      staticId,
      idDynamic,
      styleVarsConsumed: vars.consumed,
      styleVarsDefined: vars.defined,
    };
    records.push(rec);
    if (childBucket) childBucket.push(idx);

    const childSiblings = [];
    let elemChildNum = 0;
    for (const child of node.children || []) {
      if (child.tag === '#text') continue;
      const childPath = `${path}/${child.tag}[${elemChildNum}]`;
      elemChildNum += 1;
      const childIdx = visit(child, idx, childPath, childSiblings, rec.childElementIndices);
      childSiblings.push(childIdx);
    }
    return idx;
  };

  const rootSiblings = [];
  let rootElemNum = 0;
  for (const child of root.children || []) {
    if (child.tag === '#text') continue;
    const p = `/${child.tag}[${rootElemNum}]`;
    rootElemNum += 1;
    const childIdx = visit(child, -1, p, rootSiblings, null);
    rootSiblings.push(childIdx);
  }
  return records;
}

function extractSlots(root, exprs) {
  const slots = { TextSlot: 0, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0 };
  const slotDetails = [];

  const addSlot = (type, detail) => {
    slots[type] += 1;
    slotDetails.push({ type, ...detail });
  };

  const visit = (node, path) => {
    if (node.tag === '#text') {
      for (const idx of placeholderIndices(node.text || '')) {
        const ex = exprs && exprs[idx] ? exprs[idx] : null;
        const context = ex ? ex.context : 'text';
        const type = context === 'fragment' ? 'FragmentSlot' : 'TextSlot';
        addSlot(type, {
          exprIndex: idx,
          expr: ex ? ex.expr : '',
          context,
          where: 'text',
          path,
        });
      }
      return;
    }

    for (const a of node.attrs || []) {
      for (const idx of placeholderIndices(a.name || '')) {
        const ex = exprs && exprs[idx] ? exprs[idx] : null;
        const context = ex ? ex.context : 'attr-other';
        addSlot('AttrSlot', {
          exprIndex: idx,
          expr: ex ? ex.expr : '',
          context,
          where: 'attr-name',
          attrName: a.name,
          path,
        });
      }
      for (const idx of placeholderIndices(a.value || '')) {
        const ex = exprs && exprs[idx] ? exprs[idx] : null;
        const context = ex ? ex.context : 'attr-other';
        let type;
        if (a.nameLower === 'class') type = 'ClassSlot';
        else if (a.nameLower === 'style') type = 'StyleSlot';
        else type = 'AttrSlot';
        addSlot(type, {
          exprIndex: idx,
          expr: ex ? ex.expr : '',
          context,
          where: 'attr-value',
          attrName: a.nameLower,
          path,
        });
      }
    }

    let elementChildNum = 0;
    for (const child of node.children || []) {
      if (child.tag === '#text') {
        visit(child, path);
      } else {
        visit(child, `${path}/${child.tag}[${elementChildNum}]`);
        elementChildNum += 1;
      }
    }
  };

  for (const child of root.children || []) {
    if (child.tag === '#text') visit(child, '#root');
  }
  let rootChildNum = 0;
  for (const child of root.children || []) {
    if (child.tag !== '#text') {
      visit(child, `/${child.tag}[${rootChildNum}]`);
      rootChildNum += 1;
    }
  }

  return { slots, slotTotal: SLOT_TYPES.reduce((s, k) => s + slots[k], 0), slotDetails };
}

function extractFieldPaths(expr) {
  const out = new Set();
  const re = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?!\s*\()/g;
  let m;
  while ((m = re.exec(expr)) !== null) {
    out.add(m[0]);
    if (out.size >= 6) break;
  }
  return Array.from(out).sort(codeUnitCompare);
}

function classifyExprKind(expr) {
  const s = String(expr || '').trim();
  if (!s) return 'empty';
  if (/^[A-Za-z_$][\w$]*$/.test(s)) return 'identifier';
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(s)) return 'member-access';
  if (/^[A-Za-z_$][\w$]*(?:\s*\[|\s*\.)/.test(s) && !/[?]/.test(s)) {
    if (s.includes('(')) return 'call';
    return s.includes('[') ? 'index-access' : 'member-access';
  }
  if (s.includes('?') && s.includes(':')) return 'ternary';
  if (s.includes('(')) return 'call';
  return 'expression';
}

function findPropLiteralValue(propObj, propName) {
  if (!propObj || propObj.kind !== 'object' || !propObj.props) return undefined;
  const p = propObj.props[propName];
  if (p && p.kind === 'literal') return p.value;
  return undefined;
}

export function buildSlotVariationEvidence(slotDetails, fragment) {
  const loopElements = fragment && fragment._loopArrayElements ? fragment._loopArrayElements : null;
  const loopVarNames = fragment && fragment.loopVarNames ? fragment.loopVarNames : [];
  const loopVarPattern = fragment && fragment.loopVarPattern ? String(fragment.loopVarPattern).trim() : '';
  const destructuredNames = loopVarPattern.startsWith('[')
    ? loopVarPattern.slice(1, loopVarPattern.lastIndexOf(']')).split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const seenKeys = new Set();
  const out = [];
  for (const slot of slotDetails) {
    const expr = String(slot.expr || '').trim();
    if (!expr) continue;
    const dedupKey = `${slot.type}:${expr}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const exprKind = classifyExprKind(expr);
    const fieldPaths = extractFieldPaths(expr);
    const literals = Array.from(new Set(stringLiteralsInExpr(expr))).slice(0, 6);
    const arrayEvidence = [];

    if (loopElements && loopElements.length) {
      if (destructuredNames.length) {
        destructuredNames.forEach((name, posIdx) => {
          if (!name || !new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`).test(expr)) return;
          const vals = [];
          for (const el of loopElements) {
            if (el && el.kind === 'array' && el.items && el.items[posIdx] && el.items[posIdx].kind === 'literal') {
              vals.push(el.items[posIdx].value);
            }
          }
          if (vals.length) {
            const distinct = Array.from(new Set(vals.map((v) => JSON.stringify(v)))).map((v) => JSON.parse(v));
            arrayEvidence.push({
              field: `${name}（解构第 ${posIdx + 1} 项）`,
              totalLoopElements: loopElements.length,
              literalValueCount: vals.length,
              distinctValueCount: distinct.length,
              sampleValues: distinct.slice(0, 6),
            });
          }
        });
      } else {
        for (const vName of loopVarNames) {
          const re = new RegExp(`\\b${vName.replace(/[$]/g, '\\$')}\\.([A-Za-z_$][\\w$]*)`, 'g');
          let m;
          const props = new Set();
          while ((m = re.exec(expr)) !== null) props.add(m[1]);
          for (const prop of Array.from(props).sort(codeUnitCompare)) {
            const vals = [];
            for (const el of loopElements) {
              const v = findPropLiteralValue(el, prop);
              if (v !== undefined) vals.push(v);
            }
            if (vals.length) {
              const distinct = Array.from(new Set(vals.map((v) => JSON.stringify(v)))).map((v) => JSON.parse(v));
              arrayEvidence.push({
                field: `${vName}.${prop}`,
                totalLoopElements: loopElements.length,
                literalValueCount: vals.length,
                distinctValueCount: distinct.length,
                sampleValues: distinct.slice(0, 6),
              });
            }
          }
        }
      }
    }

    out.push({
      slotType: slot.type,
      where: slot.where,
      attrName: slot.attrName || null,
      expr,
      context: slot.context,
      exprKind,
      fieldPaths,
      branchOrInlineLiterals: literals,
      arrayElementVariation: arrayEvidence,
    });
    if (out.length >= 30) break;
  }
  return out;
}

export function analyzeSkeleton(fragmentOrText, options = {}) {
  const rawText = typeof fragmentOrText === 'string'
    ? fragmentOrText
    : (fragmentOrText && fragmentOrText.rawSkeletonText) || '';
  const exprs = Array.isArray(options.exprs)
    ? options.exprs
    : (fragmentOrText && Array.isArray(fragmentOrText.exprs) ? fragmentOrText.exprs : []);

  const tokens = tokenizeHtmlFragment(rawText);
  const tree = parseSkeletonTree(tokens);
  const records = buildElementRecords(tree, exprs);
  const { slots, slotTotal, slotDetails } = extractSlots(tree, exprs);

  const tagShapeSignature = `root(${tree.children.filter((c) => c.tag !== '#text').map(serializeTagShape).join(',')})`;
  const tagShapeKey = tagShapeSignature;
  const componentShapeSignature = `root(${tree.children.filter((c) => c.tag !== '#text').map(serializeComponentShape).join(',')})`;
  const componentShapeKey = `cs_${createHash('sha256').update(componentShapeSignature).digest('hex').slice(0, 16)}`;

  const attrContextCounts = { text: 0, 'attr-src': 0, 'attr-class': 0, 'attr-style': 0, 'attr-other': 0, fragment: 0 };
  for (const e of exprs) {
    if (attrContextCounts[e.context] !== undefined) attrContextCounts[e.context] += 1;
    else attrContextCounts[e.context] = (attrContextCounts[e.context] || 0) + 1;
  }

  const variationEvidence = options.fragment
    ? buildSlotVariationEvidence(slotDetails, options.fragment)
    : (typeof fragmentOrText === 'object' && fragmentOrText ? buildSlotVariationEvidence(slotDetails, fragmentOrText) : []);

  return {
    tokenCount: tokens.length,
    elementCount: records.length,
    hasHtmlTag: containsHtmlTag(rawText),
    tree,
    elementRecords: records,
    hostContexts: typeof fragmentOrText === 'object' && fragmentOrText && Array.isArray(fragmentOrText.hostContexts)
      ? fragmentOrText.hostContexts
      : (Array.isArray(options.hostContexts) ? options.hostContexts : []),
    tagShapeKey,
    tagShapeSignature,
    componentShapeKey,
    componentShapeSignature,
    slots,
    slotTotal,
    slotDetails,
    attrContextCounts,
    variationEvidence,
  };
}
