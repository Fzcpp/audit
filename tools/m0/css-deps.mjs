import fs from 'node:fs';
import path from 'node:path';

const LEGACY_PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);
const NTH_PSEUDO_NAMES = new Set(['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type']);
const DECLARATION_ONLY_AT_RULES = new Set(['font-face', 'page', 'property', 'counter-style', 'font-palette-values', 'viewport']);
const ANIM_KEYWORDS = new Set([
  'none', 'infinite', 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'alternate', 'alternate-reverse', 'normal', 'reverse', 'forwards', 'backwards', 'both',
  'running', 'paused', 'initial', 'inherit', 'unset', 'revert', 'important',
]);

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

export function stripCssComments(css) {
  const s = String(css == null ? '' : css);
  let out = '';
  let i = 0;
  let quote = null;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') {
        out += s.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const close = s.indexOf('*/', i + 2);
      const end = close === -1 ? s.length : close + 2;
      for (let k = i; k < end; k++) out += s[k] === '\n' ? '\n' : ' ';
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi) + 1;
}

function findMatchingBrace(text, openIdx, endLimit) {
  let depth = 0;
  let quote = null;
  let i = openIdx;
  while (i < endLimit) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function countBraceBlocks(text, start, end) {
  let count = 0;
  let quote = null;
  for (let i = start; i < end; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '{') count += 1;
  }
  return count;
}

function splitTopLevelText(text, sep) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === sep && paren === 0 && bracket === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function extractVarNames(value) {
  const set = new Set();
  const re = /var\(\s*(--[A-Za-z0-9_-]+)/g;
  let m;
  while ((m = re.exec(value)) !== null) set.add(m[1]);
  return Array.from(set).sort(codeUnitCompare);
}

function parseAnimationNames(prop, value) {
  const out = new Set();
  const cleaned = value.replace(/!important/gi, '').trim();
  if (!cleaned || cleaned === 'none') return out;

  for (const item of splitTopLevelText(cleaned, ',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (prop === 'animation-name') {
      if (trimmed && trimmed !== 'none') out.add(trimmed);
      continue;
    }
    const tokens = [];
    let cur = '';
    let depth = 0;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '(') depth += 1;
      if (ch === ')') depth = Math.max(0, depth - 1);
      if (/\s/.test(ch) && depth === 0) {
        if (cur) tokens.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur) tokens.push(cur);
    for (const tok of tokens) {
      if (/^var\(/i.test(tok)) continue;
      if (tok.startsWith('cubic-bezier(') || tok.startsWith('steps(') || tok.startsWith('linear(')) continue;
      if (/^-?[\d.]+m?s$/i.test(tok)) continue;
      if (/^-?[\d.]+(\.\d+)?$/.test(tok)) continue;
      const lower = tok.toLowerCase();
      if (ANIM_KEYWORDS.has(lower)) continue;
      if (/^[a-zA-Z_-][\w-]*$/.test(tok)) {
        out.add(tok);
        break;
      }
    }
  }
  return out;
}

export function parseDeclarations(bodyText) {
  const declarations = [];
  for (const chunk of splitTopLevelText(bodyText, ';')) {
    let paren = 0;
    let bracket = 0;
    let quote = null;
    let colon = -1;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (quote) {
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '(') paren += 1;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '[') bracket += 1;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      else if (ch === ':' && paren === 0 && bracket === 0) {
        colon = i;
        break;
      }
    }
    if (colon <= 0) continue;
    const prop = chunk.slice(0, colon).trim().toLowerCase();
    if (!prop || /[\s{}]/.test(prop)) continue;
    const rawValue = chunk.slice(colon + 1).trim();
    const important = /!important\s*$/i.test(rawValue);
    const value = rawValue.replace(/!important\s*$/i, '').trim();
    declarations.push({ prop, value, important });
  }
  return declarations;
}

function parseCompoundPart(text) {
  const comp = {
    raw: text,
    tag: null,
    classes: [],
    ids: [],
    attrs: [],
    pseudos: [],
    pseudoElements: [],
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '*') {
      i += 1;
      continue;
    }
    if (ch === '.') {
      i += 1;
      const start = i;
      while (i < text.length && /[-\w\u0080-\uFFFF]/.test(text[i])) i += 1;
      const cls = text.slice(start, i);
      if (cls) comp.classes.push(cls);
      continue;
    }
    if (ch === '#') {
      i += 1;
      const start = i;
      while (i < text.length && /[-\w\u0080-\uFFFF]/.test(text[i])) i += 1;
      const id = text.slice(start, i);
      if (id) comp.ids.push(id);
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let quote = null;
      while (j < text.length) {
        if (quote) {
          if (text[j] === '\\') {
            j += 2;
            continue;
          }
          if (text[j] === quote) quote = null;
        } else if (text[j] === "'" || text[j] === '"') {
          quote = text[j];
        } else if (text[j] === ']') {
          break;
        }
        j += 1;
      }
      comp.attrs.push(text.slice(i + 1, Math.min(j, text.length)).trim());
      i = Math.min(text.length, j + 1);
      continue;
    }
    if (ch === ':') {
      let colons = 1;
      i += 1;
      if (text[i] === ':') {
        colons = 2;
        i += 1;
      }
      const ns = i;
      while (i < text.length && /[a-zA-Z-]/.test(text[i])) i += 1;
      const pname = text.slice(ns, i).toLowerCase();
      let arg = null;
      if (text[i] === '(') {
        let depth = 1;
        let j = i + 1;
        let quote = null;
        while (j < text.length && depth > 0) {
          const c = text[j];
          if (quote) {
            if (c === '\\') {
              j += 2;
              continue;
            }
            if (c === quote) quote = null;
          } else if (c === "'" || c === '"') {
            quote = c;
          } else if (c === '(') {
            depth += 1;
          } else if (c === ')') {
            depth -= 1;
          }
          j += 1;
        }
        const closeParen = depth === 0 ? j - 1 : j;
        arg = text.slice(i + 1, closeParen).trim();
        i = j;
      }
      if (!pname) continue;
      if (colons === 2 || LEGACY_PSEUDO_ELEMENTS.has(pname)) {
        const canonical = `::${pname}`;
        if (!comp.pseudoElements.includes(canonical)) comp.pseudoElements.push(canonical);
      } else {
        comp.pseudos.push({ name: pname, arg });
      }
      continue;
    }

    const ts = i;
    while (i < text.length && /[-\w|\u0080-\uFFFF]/.test(text[i])) i += 1;
    if (i === ts) {
      i += 1;
      continue;
    }
    const tpart = text.slice(ts, i);
    const localTag = tpart.includes('|') ? tpart.slice(tpart.lastIndexOf('|') + 1) : tpart;
    if (localTag && localTag !== '*') comp.tag = localTag.toLowerCase();
  }
  comp.classes = Array.from(new Set(comp.classes)).sort(codeUnitCompare);
  comp.ids = Array.from(new Set(comp.ids)).sort(codeUnitCompare);
  comp.pseudoElements = Array.from(new Set(comp.pseudoElements)).sort(codeUnitCompare);
  return comp;
}

export function parseSelectorComplex(selectorStr) {
  const sel = String(selectorStr || '').trim();
  const items = [];
  let i = 0;
  while (i < sel.length) {
    if (/\s/.test(sel[i])) {
      while (i < sel.length && /\s/.test(sel[i])) i += 1;
      if (i < sel.length && items.length && items[items.length - 1].kind === 'part') {
        items.push({ kind: 'comb', value: ' ' });
      }
      continue;
    }
    if (sel[i] === '>' || sel[i] === '+' || sel[i] === '~') {
      const op = sel[i];
      if (items.length && items[items.length - 1].kind === 'comb') items[items.length - 1].value = op;
      else items.push({ kind: 'comb', value: op });
      i += 1;
      while (i < sel.length && /\s/.test(sel[i])) i += 1;
      continue;
    }

    const start = i;
    let paren = 0;
    let bracket = 0;
    let quote = null;
    while (i < sel.length) {
      const ch = sel[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '(') paren += 1;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '[') bracket += 1;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);
      if (paren === 0 && bracket === 0 && (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~')) break;
      i += 1;
    }
    const partText = sel.slice(start, i);
    if (partText) items.push({ kind: 'part', text: partText });
  }

  const compounds = [];
  const combinators = [];
  for (const item of items) {
    if (item.kind === 'part') {
      compounds.push(parseCompoundPart(item.text));
    } else {
      combinators.push(item.value);
    }
  }
  while (combinators.length >= compounds.length && combinators.length > 0) combinators.pop();
  while (combinators.length < Math.max(0, compounds.length - 1)) combinators.push(' ');

  const pseudoClasses = [];
  const pseudoElements = new Set();
  const tags = new Set();
  const classes = new Set();
  const ids = new Set();
  let adjacentPlusCount = 0;
  let generalTildeCount = 0;
  let hasCount = 0;

  for (let c = 0; c < compounds.length; c++) {
    const comp = compounds[c];
    if (comp.tag) tags.add(comp.tag);
    for (const cl of comp.classes) classes.add(cl);
    for (const id of comp.ids) ids.add(id);
    for (const p of comp.pseudos) {
      pseudoClasses.push({ name: p.name, arg: p.arg });
      if (p.name === 'has') hasCount += 1;
    }
    for (const pe of comp.pseudoElements) pseudoElements.add(pe);
    if (c < combinators.length) {
      if (combinators[c] === '+') adjacentPlusCount += 1;
      else if (combinators[c] === '~') generalTildeCount += 1;
    }
  }

  return {
    raw: sel,
    compounds,
    combinators,
    tags: Array.from(tags).sort(codeUnitCompare),
    classes: Array.from(classes).sort(codeUnitCompare),
    ids: Array.from(ids).sort(codeUnitCompare),
    pseudoClasses,
    pseudoElements: Array.from(pseudoElements).sort(codeUnitCompare),
    adjacentPlusCount,
    generalTildeCount,
    hasCount,
  };
}

const NTH_FALLBACK = /:nth-(?:last-)?(?:child|of-type)\s*\(/i;

function isNthSelector(parsed) {
  return parsed.pseudoClasses.some((p) => NTH_PSEUDO_NAMES.has(p.name)) || NTH_FALLBACK.test(parsed.raw);
}

function nthExpressionsOf(parsed) {
  return parsed.pseudoClasses
    .filter((p) => NTH_PSEUDO_NAMES.has(p.name))
    .map((p) => `${p.name}(${p.arg == null ? '' : p.arg})`)
    .sort(codeUnitCompare);
}

export function parseCssRules(cssText, sourceLabel = 'inline.css', options = {}) {
  const clean = stripCssComments(cssText);
  const lineStarts = buildLineStarts(clean);
  const lineOffset = options.lineOffset || 0;
  const n = clean.length;
  const rules = [];
  const keyframes = [];
  const atRules = { mediaCount: 0, declarationAtRulesSkipped: 0, otherBlockAtRules: 0 };
  let keyframeFrameBlocksSkipped = 0;

  const parseRange = (start, end, ctx) => {
    let i = start;
    while (i < end) {
      while (i < end && /\s/.test(clean[i])) i += 1;
      if (i >= end) break;

      const segStart = i;
      let paren = 0;
      let bracket = 0;
      let quote = null;
      let stopChar = null;
      while (i < end) {
        const ch = clean[i];
        if (quote) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
          i += 1;
          continue;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          i += 1;
          continue;
        }
        if (ch === '(') paren += 1;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket += 1;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        if (paren === 0 && bracket === 0 && (ch === '{' || ch === ';' || ch === '}')) {
          stopChar = ch;
          break;
        }
        i += 1;
      }

      if (stopChar === '}') {
        i += 1;
        continue;
      }
      if (stopChar === ';' || stopChar === null) {
        const stmt = clean.slice(segStart, i).trim();
        if (stmt.startsWith('@')) atRules.declarationAtRulesSkipped += 1;
        i += 1;
        continue;
      }

      const closeBrace = findMatchingBrace(clean, i, end);
      const bodyEnd = closeBrace === -1 ? end : closeBrace;
      const rawPrelude = clean.slice(segStart, i);
      const prelude = rawPrelude.trim();
      const preludeOffset = segStart + rawPrelude.length - rawPrelude.trimStart().length;
      const line = lineAt(lineStarts, preludeOffset) + lineOffset;

      if (prelude.startsWith('@')) {
        const m = prelude.match(/^@([-a-zA-Z0-9]+)\s*([\s\S]*)$/);
        const atName = m ? m[1].toLowerCase() : '';
        const rest = m ? m[2].trim() : '';
        if (atName === 'keyframes' || atName === '-webkit-keyframes') {
          const name = rest.split(/\s+/)[0] || '(unnamed)';
          keyframes.push({ name, line, file: sourceLabel });
          keyframeFrameBlocksSkipped += countBraceBlocks(clean, i + 1, bodyEnd);
        } else if (atName === 'media') {
          atRules.mediaCount += 1;
          const combinedMedia = ctx.mediaQuery ? `${ctx.mediaQuery} and ${rest}` : rest;
          parseRange(i + 1, bodyEnd, { ...ctx, mediaQuery: combinedMedia });
        } else if (atName === 'supports' || atName === 'layer' || atName === 'container' || atName === 'scope' || atName === 'starting-style') {
          atRules.otherBlockAtRules += 1;
          const nextCtx = { ...ctx };
          if (atName === 'supports') nextCtx.supportsQuery = ctx.supportsQuery ? `${ctx.supportsQuery} and ${rest}` : rest;
          else if (atName === 'layer') nextCtx.layerName = rest;
          else if (atName === 'container') nextCtx.containerQuery = rest;
          parseRange(i + 1, bodyEnd, nextCtx);
        } else if (DECLARATION_ONLY_AT_RULES.has(atName)) {
          atRules.declarationAtRulesSkipped += 1;
        } else {
          atRules.otherBlockAtRules += 1;
          parseRange(i + 1, bodyEnd, ctx);
        }
      } else if (prelude) {
        const selectorList = splitTopLevelText(prelude, ',').map((s) => s.trim()).filter(Boolean);
        if (selectorList.length) {
          const declarations = parseDeclarations(clean.slice(i + 1, bodyEnd));
          const varUsed = new Set();
          const varDefined = new Set();
          const animations = new Set();
          for (const d of declarations) {
            for (const v of extractVarNames(d.value)) varUsed.add(v);
            if (d.prop.startsWith('--')) varDefined.add(d.prop);
            if (d.prop === 'animation' || d.prop === 'animation-name' || d.prop === '-webkit-animation') {
              for (const a of parseAnimationNames(d.prop, d.value)) animations.add(a);
            }
          }
          const parsedSelectors = selectorList.map(parseSelectorComplex);
          const pseudoElements = new Set();
          const nthSelTexts = [];
          for (let s = 0; s < parsedSelectors.length; s++) {
            for (const pe of parsedSelectors[s].pseudoElements) pseudoElements.add(pe);
            if (isNthSelector(parsedSelectors[s])) nthSelTexts.push(selectorList[s]);
          }
          rules.push({
            id: rules.length,
            file: sourceLabel,
            line,
            selectorText: selectorList.join(', '),
            selectors: selectorList,
            mediaQuery: ctx.mediaQuery,
            supportsQuery: ctx.supportsQuery,
            layerName: ctx.layerName,
            declarations,
            cssVarsUsed: Array.from(varUsed).sort(codeUnitCompare),
            cssVarsDefined: Array.from(varDefined).sort(codeUnitCompare),
            animationNames: Array.from(animations).sort(codeUnitCompare),
            parsedSelectors,
            pseudoElements: Array.from(pseudoElements).sort(codeUnitCompare),
            nthChildSelectors: nthSelTexts.sort(codeUnitCompare),
            adjacentPlusCount: parsedSelectors.reduce((s, p) => s + p.adjacentPlusCount, 0),
            generalTildeCount: parsedSelectors.reduce((s, p) => s + p.generalTildeCount, 0),
            hasCount: parsedSelectors.reduce((s, p) => s + p.hasCount, 0),
          });
        }
      }

      i = closeBrace === -1 ? end : closeBrace + 1;
    }
  };

  parseRange(0, n, { mediaQuery: null, supportsQuery: null, layerName: null, containerQuery: null });

  return {
    source: sourceLabel,
    rules,
    keyframes,
    keyframeFrameBlocksSkipped,
    atRules,
  };
}

function compoundMayMatchNode(comp, rec) {
  if (!rec) return false;
  if (comp.tag && rec.tag !== '[dynamic]' && comp.tag !== rec.tag) return false;

  for (const id of comp.ids) {
    if (rec.staticId) {
      if (rec.staticId !== id) return false;
    } else if (!rec.idDynamic) {
      return false;
    }
  }

  for (const cls of comp.classes) {
    if (rec.staticClasses.includes(cls) || rec.dynamicClassCandidates.includes(cls)) continue;
    if (rec.dynamicClassPossible && rec.dynamicClassCandidates.length === 0) continue;
    return false;
  }

  return true;
}

function classTokensOfExternalCompound(comp, rootStateClasses, externalClasses) {
  if (comp.tag === 'body' || comp.tag === 'html') {
    for (const cls of comp.classes) rootStateClasses.add(`${comp.tag}.${cls}`);
    return;
  }
  for (const cls of comp.classes) externalClasses.add(cls);
}

function matchParsedSelectorAgainstSkeleton(parsed, records) {
  const { compounds, combinators } = parsed;
  if (!compounds.length) {
    return { matched: false, externalAncestorClasses: [], rootStateClasses: [], externalSiblingClasses: [] };
  }

  const externalClasses = new Set();
  const rootStateClasses = new Set();
  const externalSiblingClasses = new Set();
  let anyMatch = false;
  const subject = compounds[compounds.length - 1];

  for (const rec of records) {
    if (!compoundMayMatchNode(subject, rec)) continue;
    const localExt = new Set();
    const localRoot = new Set();
    const localSib = new Set();

    let anchor = rec.index;
    let feasible = true;
    for (let k = compounds.length - 2; k >= 0 && feasible; k--) {
      const comp = compounds[k];
      const comb = combinators[k] || ' ';

      if (anchor === -1) {
        classTokensOfExternalCompound(comp, localRoot, localExt);
        continue;
      }

      const curRec = records[anchor];
      if (comb === ' ' || comb === '>') {
        const candidates = [];
        if (comb === '>') {
          if (curRec.parentIndex !== -1) candidates.push(curRec.parentIndex);
        } else {
          let p = curRec.parentIndex;
          while (p !== -1) {
            candidates.push(p);
            p = records[p].parentIndex;
          }
        }
        let foundIdx = -1;
        for (const candIdx of candidates) {
          if (compoundMayMatchNode(comp, records[candIdx])) {
            foundIdx = candIdx;
            break;
          }
        }
        if (foundIdx !== -1) anchor = foundIdx;
        else {
          classTokensOfExternalCompound(comp, localRoot, localExt);
          anchor = -1;
        }
      } else if (comb === '+' || comb === '~') {
        const sibCandidates = comb === '+'
          ? (curRec.prevSiblingIndices.length ? [curRec.prevSiblingIndices[curRec.prevSiblingIndices.length - 1]] : [])
          : curRec.prevSiblingIndices.slice().reverse();
        let foundIdx = -1;
        for (const candIdx of sibCandidates) {
          if (compoundMayMatchNode(comp, records[candIdx])) {
            foundIdx = candIdx;
            break;
          }
        }
        if (foundIdx !== -1) anchor = foundIdx;
        else {
          for (const cls of comp.classes) localSib.add(cls);
          for (const cls of comp.classes) localExt.add(cls);
          anchor = -1;
        }
      } else {
        anchor = -1;
      }
    }

    if (feasible) {
      anyMatch = true;
      for (const c of localExt) externalClasses.add(c);
      for (const c of localRoot) rootStateClasses.add(c);
      for (const c of localSib) externalSiblingClasses.add(c);
    }
  }

  return {
    matched: anyMatch,
    externalAncestorClasses: Array.from(externalClasses).sort(codeUnitCompare),
    rootStateClasses: Array.from(rootStateClasses).sort(codeUnitCompare),
    externalSiblingClasses: Array.from(externalSiblingClasses).sort(codeUnitCompare),
  };
}

function isPureUniversalSelector(parsed) {
  if (!parsed || parsed.compounds.length !== 1) return false;
  const c = parsed.compounds[0];
  return !c.tag && c.classes.length === 0 && c.ids.length === 0 && c.attrs.length === 0 && c.pseudos.length === 0;
}

function buildRecordsViewWithHost(records, hostContext) {
  if (!hostContext) return records;
  const hostIdx = records.length;
  const possible = hostContext.possibleClasses || hostContext.staticClasses || [];
  const copied = records.map((r) => ({
    ...r,
    parentIndex: r.parentIndex === -1 ? hostIdx : r.parentIndex,
  }));
  copied.push({
    index: hostIdx,
    tag: (hostContext.tag || '[dynamic]').toLowerCase(),
    path: '<host>',
    parentIndex: -1,
    prevSiblingIndices: [],
    childElementIndices: [],
    attrs: [],
    staticClasses: possible.slice(),
    dynamicClassCandidates: (hostContext.dynamicClassCandidates || []).slice(),
    dynamicClassPossible: false,
    staticId: hostContext.staticId || null,
    idDynamic: false,
    styleVarsConsumed: [],
    styleVarsDefined: [],
  });
  return copied;
}

function runCssAggregateOnView(recordsView, rules, excludePureUniversal) {
  const matchedRules = [];
  const externalAncestorClasses = new Set();
  const rootStateClasses = new Set();
  const nthChildSelectors = new Set();
  const pseudoElements = new Set();
  const cssVarsUsedSet = new Set();
  const cssVarsConsumedSet = new Set();
  const cssVarsDefinedSet = new Set();
  const animationNames = new Set();
  const pseudoClassNames = new Set();
  const siblingCombinatorSelectors = new Set();

  for (const rec of recordsView) {
    if (rec.path === '<host>') continue;
    for (const v of rec.styleVarsConsumed || []) {
      cssVarsUsedSet.add(v);
      cssVarsConsumedSet.add(v);
    }
    for (const v of rec.styleVarsDefined || []) {
      cssVarsDefinedSet.add(v);
      cssVarsUsedSet.add(v);
    }
  }

  for (const rule of rules) {
    const selDeps = [];
    for (let s = 0; s < rule.parsedSelectors.length; s++) {
      const parsed = rule.parsedSelectors[s];
      if (excludePureUniversal && isPureUniversalSelector(parsed)) continue;
      const m = matchParsedSelectorAgainstSkeleton(parsed, recordsView);
      if (m.matched) selDeps.push({ sel: rule.selectors[s], parsed, m });
    }
    if (!selDeps.length) continue;

    matchedRules.push({
      file: rule.file,
      line: rule.line,
      selector: selDeps.map((d) => d.sel).join(', '),
      mediaQuery: rule.mediaQuery,
    });

    for (const d of selDeps) {
      for (const c of d.m.externalAncestorClasses) externalAncestorClasses.add(c);
      for (const c of d.m.rootStateClasses) rootStateClasses.add(c);
      for (const pe of d.parsed.pseudoElements) pseudoElements.add(pe);
      if (isNthSelector(d.parsed)) nthChildSelectors.add(d.sel);
      for (const pc of d.parsed.pseudoClasses) pseudoClassNames.add(pc.name);
      if (d.parsed.adjacentPlusCount > 0 || d.parsed.generalTildeCount > 0) siblingCombinatorSelectors.add(d.sel);
    }

    for (const v of rule.cssVarsUsed) {
      cssVarsUsedSet.add(v);
      cssVarsConsumedSet.add(v);
    }
    for (const v of rule.cssVarsDefined) {
      cssVarsDefinedSet.add(v);
      cssVarsUsedSet.add(v);
    }
    for (const a of rule.animationNames) animationNames.add(a);
  }

  const extArr = Array.from(externalAncestorClasses).sort(codeUnitCompare);
  const rootArr = Array.from(rootStateClasses).sort(codeUnitCompare);
  const nthArr = Array.from(nthChildSelectors).sort(codeUnitCompare);
  const peArr = Array.from(pseudoElements).sort(codeUnitCompare);
  const varArr = Array.from(cssVarsUsedSet).sort(codeUnitCompare);
  const externalDepCount = extArr.length + rootArr.length + nthArr.length + peArr.length + varArr.length;

  return {
    matchedRuleCount: matchedRules.length,
    matchedRules,
    externalAncestorClasses: extArr,
    rootStateClasses: rootArr,
    nthChildSelectors: nthArr,
    pseudoElements: peArr,
    pseudoElementCount: peArr.length,
    cssVarsUsed: varArr,
    cssVarsConsumed: Array.from(cssVarsConsumedSet).sort(codeUnitCompare),
    cssVarsDefined: Array.from(cssVarsDefinedSet).sort(codeUnitCompare),
    animationNames: Array.from(animationNames).sort(codeUnitCompare),
    pseudoClassNames: Array.from(pseudoClassNames).sort(codeUnitCompare),
    siblingCombinatorSelectors: Array.from(siblingCombinatorSelectors).sort(codeUnitCompare),
    externalDepCount,
    hasPseudoElement: peArr.length > 0,
    hasNthChild: nthArr.length > 0,
    hasExternalAncestor: extArr.length > 0,
    hasRootState: rootArr.length > 0,
  };
}

function mergeAggregates(runs) {
  if (runs.length === 1) return runs[0];
  const uniqSort = (arr) => Array.from(new Set(arr)).sort(codeUnitCompare);
  const ruleMap = new Map();
  for (const r of runs) {
    for (const m of r.matchedRules) ruleMap.set(`${m.file}:${m.line}:${m.selector}:${m.mediaQuery || ''}`, m);
  }
  const matchedRules = Array.from(ruleMap.values()).sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line);
  const extArr = uniqSort(runs.flatMap((r) => r.externalAncestorClasses));
  const rootArr = uniqSort(runs.flatMap((r) => r.rootStateClasses));
  const nthArr = uniqSort(runs.flatMap((r) => r.nthChildSelectors));
  const peArr = uniqSort(runs.flatMap((r) => r.pseudoElements));
  const varArr = uniqSort(runs.flatMap((r) => r.cssVarsUsed));
  return {
    matchedRuleCount: matchedRules.length,
    matchedRules,
    externalAncestorClasses: extArr,
    rootStateClasses: rootArr,
    nthChildSelectors: nthArr,
    pseudoElements: peArr,
    pseudoElementCount: peArr.length,
    cssVarsUsed: varArr,
    cssVarsConsumed: uniqSort(runs.flatMap((r) => r.cssVarsConsumed)),
    cssVarsDefined: uniqSort(runs.flatMap((r) => r.cssVarsDefined)),
    animationNames: uniqSort(runs.flatMap((r) => r.animationNames)),
    pseudoClassNames: uniqSort(runs.flatMap((r) => r.pseudoClassNames)),
    siblingCombinatorSelectors: uniqSort(runs.flatMap((r) => r.siblingCombinatorSelectors)),
    externalDepCount: extArr.length + rootArr.length + nthArr.length + peArr.length + varArr.length,
    hasPseudoElement: peArr.length > 0,
    hasNthChild: nthArr.length > 0,
    hasExternalAncestor: extArr.length > 0,
    hasRootState: rootArr.length > 0,
  };
}

export function computeCssDepsForSkeleton(skeletonAnalysis, rules) {
  const records = skeletonAnalysis.elementRecords || [];
  const hostContexts = Array.isArray(skeletonAnalysis.hostContexts) ? skeletonAnalysis.hostContexts : [];
  const views = hostContexts.length
    ? hostContexts.map((hc) => buildRecordsViewWithHost(records, hc))
    : [records];

  const raw = mergeAggregates(views.map((v) => runCssAggregateOnView(v, rules, false)));
  const nonBaseline = mergeAggregates(views.map((v) => runCssAggregateOnView(v, rules, true)));
  return {
    ...raw,
    nonBaseline,
    hostContextsUsed: hostContexts.length,
  };
}

function resolveInsideGameDir(gameDir, rel) {
  const absDir = path.resolve(String(gameDir));
  const abs = path.resolve(absDir, String(rel));
  const r = path.relative(absDir, abs);
  const inside = r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r));
  return inside ? abs : null;
}

export function loadProductionCss(gameDir, manifest) {
  const sources = [];
  for (const rel of manifest.cssFiles || []) {
    const abs = resolveInsideGameDir(gameDir, rel);
    if (abs && fs.existsSync(abs)) {
      sources.push({ file: rel, css: fs.readFileSync(abs, 'utf8'), lineOffset: 0 });
    }
  }
  for (const st of manifest.inlineStyles || []) {
    sources.push({ file: `${st.file}#style-${st.index}`, css: st.css, lineOffset: st.line - 1 });
  }

  const allRules = [];
  const allKeyframes = [];
  const sourceStats = [];
  let mediaRuleCount = 0;
  let totalSelectors = 0;
  let keyframeFrameBlocksSkipped = 0;
  let mediaAtRuleCount = 0;

  for (const src of sources) {
    const parsed = parseCssRules(src.css, src.file, { lineOffset: src.lineOffset });
    for (const r of parsed.rules) {
      const copy = { ...r, id: allRules.length };
      allRules.push(copy);
      if (copy.mediaQuery) mediaRuleCount += 1;
      totalSelectors += copy.selectors.length;
    }
    for (const kf of parsed.keyframes) allKeyframes.push(kf);
    keyframeFrameBlocksSkipped += parsed.keyframeFrameBlocksSkipped;
    mediaAtRuleCount += parsed.atRules.mediaCount;
    sourceStats.push({
      file: src.file,
      ruleCount: parsed.rules.length,
      keyframesCount: parsed.keyframes.length,
      keyframeFrameBlocksSkipped: parsed.keyframeFrameBlocksSkipped,
    });
  }

  return {
    sources: sourceStats,
    rules: allRules,
    cssStats: {
      cssFileCount: manifest.cssFiles ? manifest.cssFiles.length : 0,
      inlineStyleBlockCount: manifest.inlineStyles ? manifest.inlineStyles.length : 0,
      totalRules: allRules.length,
      totalSelectors,
      mediaRuleCount,
      mediaAtRuleCount,
      keyframesCount: allKeyframes.length,
      keyframesNames: allKeyframes.map((k) => k.name).sort(codeUnitCompare),
      keyframeFrameBlocksSkipped,
    },
  };
}

function summarizeCombinatorsAndHas(rules) {
  let adjacentPlusCount = 0;
  let generalTildeCount = 0;
  let plusRuleCount = 0;
  let tildeRuleCount = 0;
  let hasOccurrences = 0;
  let hasSelectorCount = 0;
  let hasRuleCount = 0;
  const plusExamples = [];
  const tildeExamples = [];
  const hasExamples = [];

  for (const r of rules) {
    let rPlus = 0;
    let rTilde = 0;
    let rHas = 0;
    for (let s = 0; s < r.parsedSelectors.length; s++) {
      const p = r.parsedSelectors[s];
      const selText = r.selectors[s];
      if (p.adjacentPlusCount > 0) {
        rPlus += p.adjacentPlusCount;
        if (plusExamples.length < 8) plusExamples.push(`${r.file}:${r.line} ${selText}`);
      }
      if (p.generalTildeCount > 0) {
        rTilde += p.generalTildeCount;
        if (tildeExamples.length < 8) tildeExamples.push(`${r.file}:${r.line} ${selText}`);
      }
      if (p.hasCount > 0) {
        rHas += p.hasCount;
        hasSelectorCount += 1;
        if (hasExamples.length < 8) hasExamples.push(`${r.file}:${r.line} ${selText}`);
      }
      hasOccurrences += p.hasCount;
    }
    adjacentPlusCount += rPlus;
    generalTildeCount += rTilde;
    if (rPlus > 0) plusRuleCount += 1;
    if (rTilde > 0) tildeRuleCount += 1;
    if (rHas > 0) hasRuleCount += 1;
  }

  return {
    adjacentPlusCount,
    generalTildeCount,
    plusRuleCount,
    tildeRuleCount,
    hasOccurrences,
    hasSelectorCount,
    hasRuleCount,
    plusExamples: plusExamples.sort(codeUnitCompare),
    tildeExamples: tildeExamples.sort(codeUnitCompare),
    hasExamples: hasExamples.sort(codeUnitCompare),
  };
}

export function computeGameCssDependencies({ gameDir, manifest, fragments, skeletonForFragment }) {
  const loaded = loadProductionCss(gameDir, manifest);
  const depsByShape = new Map();
  const byTemplateSourceId = {};

  const cacheKeyFor = (sk) => {
    const hosts = Array.isArray(sk.hostContexts) ? sk.hostContexts : [];
    const hostKey = hosts.map((h) => JSON.stringify([
      h.tag || null,
      Array.isArray(h.staticClasses) ? h.staticClasses : [],
      Array.isArray(h.possibleClasses) ? h.possibleClasses : [],
      Array.isArray(h.dynamicClassCandidates) ? h.dynamicClassCandidates : [],
      h.staticId || null,
    ])).join('|');
    const recordsKey = (Array.isArray(sk.elementRecords) ? sk.elementRecords : []).map((r) => JSON.stringify([
      r.tag || null,
      Array.isArray(r.staticClasses) ? r.staticClasses : [],
      Array.isArray(r.dynamicClassCandidates) ? r.dynamicClassCandidates : [],
      Boolean(r.dynamicClassPossible),
      r.staticId || null,
      Boolean(r.idDynamic),
      Array.isArray(r.styleVarsConsumed) ? r.styleVarsConsumed : [],
      Array.isArray(r.styleVarsDefined) ? r.styleVarsDefined : [],
      typeof r.parentIndex === 'number' ? r.parentIndex : -1,
      Array.isArray(r.prevSiblingIndices) ? r.prevSiblingIndices : [],
    ])).join('|');
    return `${sk.componentShapeKey}::${hostKey}::${recordsKey}`;
  };

  const componentShapeKeys = new Set();
  for (const frag of fragments) {
    const sk = skeletonForFragment(frag);
    componentShapeKeys.add(sk.componentShapeKey);
    const cacheKey = cacheKeyFor(sk);
    if (!depsByShape.has(cacheKey)) {
      depsByShape.set(cacheKey, computeCssDepsForSkeleton(sk, loaded.rules));
    }
    byTemplateSourceId[frag.templateSourceId] = depsByShape.get(cacheKey);
  }

  const depsList = fragments.map((f) => byTemplateSourceId[f.templateSourceId]);
  const nbList = depsList.map((d) => d.nonBaseline);
  const n = fragments.length || 1;
  const sumNb = (fn) => nbList.reduce((acc, d) => acc + fn(d), 0);
  const sumRaw = (fn) => depsList.reduce((acc, d) => acc + fn(d), 0);

  const withPseudoElementCount = sumNb((d) => (d.hasPseudoElement ? 1 : 0));
  const withNthChildCount = sumNb((d) => (d.hasNthChild ? 1 : 0));
  const withExternalAncestorCount = sumNb((d) => (d.hasExternalAncestor ? 1 : 0));
  const withRootStateCount = sumNb((d) => (d.hasRootState ? 1 : 0));
  const withAnyExternalSelectorChainCount = sumNb((d) => (d.hasExternalAncestor || d.hasRootState ? 1 : 0));
  const withMatchedRuleCount = sumNb((d) => (d.matchedRuleCount > 0 ? 1 : 0));

  const combinatorStats = summarizeCombinatorsAndHas(loaded.rules);

  return {
    byTemplateSourceId,
    summary: {
      ...loaded.cssStats,
      ratioBasis: '主口径为非基线规则（排除仅含 * 或 *::before/*::after 的全局重置选择器），并将已知宿主 createElement/className 或 BH.el tag/cls 作为骨架父节点参与匹配；rawConservative 给出不排除 * 重置的原始保守结果',
      avgExternalDepsPerTemplate: round4(sumNb((d) => d.externalDepCount) / n),
      avgMatchedRulesPerTemplate: round4(sumNb((d) => d.matchedRuleCount) / n),
      uniqueComponentShapeCount: componentShapeKeys.size,
      withPseudoElementCount,
      withPseudoElementRatio: round4(withPseudoElementCount / n),
      withNthChildCount,
      withNthChildRatio: round4(withNthChildCount / n),
      withExternalAncestorCount,
      withExternalAncestorRatio: round4(withExternalAncestorCount / n),
      withRootStateClassCount: withRootStateCount,
      withRootStateClassRatio: round4(withRootStateCount / n),
      withAnyExternalAncestorChainCount: withAnyExternalSelectorChainCount,
      withAnyExternalAncestorChainRatio: round4(withAnyExternalSelectorChainCount / n),
      withMatchedCssRuleCount: withMatchedRuleCount,
      withMatchedCssRuleRatio: round4(withMatchedRuleCount / n),
      rawConservative: {
        avgExternalDepsPerTemplate: round4(sumRaw((d) => d.externalDepCount) / n),
        withPseudoElementRatio: round4(sumRaw((d) => (d.hasPseudoElement ? 1 : 0)) / n),
        withNthChildRatio: round4(sumRaw((d) => (d.hasNthChild ? 1 : 0)) / n),
        withExternalAncestorRatio: round4(sumRaw((d) => (d.hasExternalAncestor ? 1 : 0)) / n),
        withRootStateClassRatio: round4(sumRaw((d) => (d.hasRootState ? 1 : 0)) / n),
      },
      siblingSelectors: {
        adjacentPlusCount: combinatorStats.adjacentPlusCount,
        generalTildeCount: combinatorStats.generalTildeCount,
        plusRuleCount: combinatorStats.plusRuleCount,
        tildeRuleCount: combinatorStats.tildeRuleCount,
        plusExamples: combinatorStats.plusExamples,
        tildeExamples: combinatorStats.tildeExamples,
      },
      hasSelector: {
        occurrences: combinatorStats.hasOccurrences,
        selectorCount: combinatorStats.hasSelectorCount,
        ruleCount: combinatorStats.hasRuleCount,
        examples: combinatorStats.hasExamples,
      },
      flatCounts: {
        siblingPlusCount: combinatorStats.adjacentPlusCount,
        siblingTildeCount: combinatorStats.generalTildeCount,
        hasCount: combinatorStats.hasOccurrences,
      },
      externalDepCountFormula: 'externalDepCount = externalAncestorClasses.length + rootStateClasses.length + nthChildSelectors.length + pseudoElements.length + cssVarsUsed.length',
    },
    sources: loaded.sources,
  };
}
