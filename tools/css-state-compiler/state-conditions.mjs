import {
  parseSelector,
  parseAnPlusB,
  matchNthAnB,
  splitSelectorListText,
  SelectorSyntaxError,
  SelectorUnsupportedError,
  categorizeUnsupportedFeature,
} from './selector-ast.mjs';

const YES = 1;
const NO = 0;
const UNKNOWN = -1;

export const PSEUDO_STATE_KEYS = Object.freeze([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within',
  'disabled', 'enabled', 'checked', 'indeterminate', 'required', 'optional',
  'valid', 'invalid', 'read-only', 'read-write', 'link', 'visited', 'target',
]);

const SUPPORTED_PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);

const SIMPLE_FLAG_PSEUDOS = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within',
  'checked', 'indeterminate', 'required', 'optional',
  'valid', 'invalid', 'read-only', 'read-write', 'link', 'visited', 'target',
  'in-range', 'out-of-range', 'default', 'user-invalid', 'fullscreen', 'picture-in-picture',
]);

const SUPPORTED_STRUCTURAL_PSEUDOS = new Set([
  'first-child', 'last-child', 'only-child',
  'nth-child', 'nth-last-child',
  'empty', 'root',
]);

const OF_TYPE_STRUCTURAL_PSEUDOS = new Set([
  'first-of-type', 'last-of-type', 'only-of-type', 'nth-of-type', 'nth-last-of-type',
]);

const UNSUPPORTED_NON_FUNCTIONAL_PSEUDOS = new Set([
  'lang', 'dir', 'any-link', 'local-link', 'scope', 'defined', 'popover-open',
  'state', 'open', 'closed', 'modal', 'playing', 'paused', 'seeking', 'buffering',
  'stalled', 'muted', 'volume-locked', 'autofill', 'placeholder-shown', 'enabled-unsupported',
]);

function kleeneAnd(a, b) {
  if (a === NO || b === NO) return NO;
  if (a === YES && b === YES) return YES;
  return UNKNOWN;
}

function kleeneOr(a, b) {
  if (a === YES || b === YES) return YES;
  if (a === UNKNOWN || b === UNKNOWN) return UNKNOWN;
  return NO;
}



export class NeedsStructuralContextError extends Error {
  constructor(message = 'Selector condition requires `structural` context (index/siblingCount/hasChildren/hasText)', details = {}) {
    super(message);
    this.name = 'NeedsStructuralContextError';
    this.code = 'NEEDS_STRUCTURAL_CONTEXT';
    this.tier = 2;
    this.needsStructural = true;
    Object.assign(this, details);
  }
}

function readAttr(attrs, name) {
  if (!attrs) return undefined;
  if (typeof attrs.get === 'function' && typeof attrs.has === 'function') {
    if (attrs.has(name)) return attrs.get(name);
    const lower = String(name).toLowerCase();
    if (lower !== name && attrs.has(lower)) return attrs.get(lower);
    for (const key of attrs.keys()) {
      if (typeof key === 'string' && key.toLowerCase() === lower) return attrs.get(key);
    }
    return undefined;
  }
  if (typeof attrs === 'object') {
    if (Object.prototype.hasOwnProperty.call(attrs, name)) return attrs[name];
    const lower = String(name).toLowerCase();
    if (lower !== name && Object.prototype.hasOwnProperty.call(attrs, lower)) return attrs[lower];
    for (const key of Object.keys(attrs)) {
      if (key.toLowerCase() === lower) return attrs[key];
    }
    return undefined;
  }
  return undefined;
}

function hasClass(classes, cls) {
  if (!classes) return false;
  if (classes instanceof Set) return classes.has(cls);
  if (typeof classes.has === 'function' && typeof classes.size === 'number') return classes.has(cls);
  if (Array.isArray(classes)) {
    for (let i = 0; i < classes.length; i += 1) {
      if (classes[i] === cls) return true;
    }
    return false;
  }
  if (typeof classes === 'string') {
    return classes.split(/\s+/).includes(cls);
  }
  return false;
}



export function matchAttributeValue(rawValue, op, expected, caseInsensitive = false) {
  if (rawValue === undefined || rawValue === null) return false;
  const actual = String(rawValue);
  if (op === null || op === undefined) return true;
  let a = actual;
  let e = String(expected == null ? '' : expected);
  if (caseInsensitive) {
    a = a.toLowerCase();
    e = e.toLowerCase();
  }
  switch (op) {
    case '=': return a === e;
    case '!=': return a !== e;
    case '~=':
      if (!e || /\s/.test(e)) return false;
      return a.split(/\s+/).includes(e);
    case '!~': {
      if (!e || /\s/.test(e)) return false;
      return !a.split(/\s+/).includes(e);
    }
    case '^=': return e.length > 0 && a.startsWith(e);
    case '$=': return e.length > 0 && a.endsWith(e);
    case '*=': return e.length > 0 && a.includes(e);
    case '|=': return a === e || a.startsWith(`${e}-`);
    default: return false;
  }
}

function evalAttrCheck(check, attrs) {
  if (!attrs) return check.op ? NO : NO;
  const raw = readAttr(attrs, check.name);
  if (check.negatedByNot) {
    // handled by enclosing not, never here
  }
  if (raw === undefined || raw === null) return NO;
  if (check.op === null || check.op === undefined) return YES;
  return matchAttributeValue(raw, check.op, check.value, check.caseInsensitive) ? YES : NO;
}

function evalStructuralPseudo(name, arg, structural, nthCache) {
  if (!structural || typeof structural !== 'object') {
    if (name === 'root' && structural && structural.isRoot === false) return NO;
    return UNKNOWN;
  }
  if (name === 'root') {
    if (typeof structural.isRoot === 'boolean') return structural.isRoot ? YES : NO;
    if (typeof structural.parentCount === 'number') return structural.parentCount === 0 ? YES : NO;
    if (Array.isArray(structural.ancestors)) return structural.ancestors.length === 0 ? YES : NO;
    return UNKNOWN;
  }
  if (name === 'empty') {
    let hc = typeof structural.hasChildren === 'boolean' ? structural.hasChildren : undefined;
    if (hc === undefined && typeof structural.childElementCount === 'number') hc = structural.childElementCount > 0;
    if (hc === undefined && typeof structural.childCount === 'number') hc = structural.childCount > 0;
    const ht = typeof structural.hasText === 'boolean' ? structural.hasText : undefined;
    if (hc === true || ht === true) return NO;
    if (hc === false && ht === false) return YES;
    return UNKNOWN;
  }
  if (name === 'first-child' || name === 'last-child' || name === 'only-child'
    || name === 'nth-child' || name === 'nth-last-child') {
    let index = null;
    if (typeof structural.index === 'number' && Number.isFinite(structural.index)) {
      index = structural.index;
    } else if (typeof structural.prevSiblingCount === 'number') {
      index = structural.prevSiblingCount + 1;
    }
    const count = typeof structural.siblingCount === 'number' && Number.isFinite(structural.siblingCount)
      ? structural.siblingCount
      : null;

    if (name === 'first-child') {
      if (index !== null) return index === 1 ? YES : NO;
      if (typeof structural.prevSiblingCount === 'number') return structural.prevSiblingCount === 0 ? YES : NO;
      return UNKNOWN;
    }
    if (name === 'last-child') {
      if (index !== null && count !== null) return index === count ? YES : NO;
      if (typeof structural.nextSiblingCount === 'number') return structural.nextSiblingCount === 0 ? YES : NO;
      return UNKNOWN;
    }
    if (name === 'only-child') {
      if (count !== null) return count === 1 ? YES : NO;
      if (typeof structural.prevSiblingCount === 'number' && typeof structural.nextSiblingCount === 'number') {
        return structural.prevSiblingCount === 0 && structural.nextSiblingCount === 0 ? YES : NO;
      }
      return UNKNOWN;
    }
    if (index === null) return UNKNOWN;
    if (index <= 0) return NO;
    if (name === 'nth-child') {
      const nth = nthCache || parseAnPlusB(arg);
      return matchNthAnB(nth.a, nth.b, index) ? YES : NO;
    }
    if (count === null) return UNKNOWN;
    const fromEnd = count - index + 1;
    const nth = nthCache || parseAnPlusB(arg);
    return matchNthAnB(nth.a, nth.b, fromEnd) ? YES : NO;
  }
  if (name === 'first-of-type' || name === 'last-of-type' || name === 'only-of-type'
    || name === 'nth-of-type' || name === 'nth-last-of-type') {
    const typeIndex = typeof structural.typeIndex === 'number' && Number.isFinite(structural.typeIndex)
      ? structural.typeIndex
      : (typeof structural.sameTagIndex === 'number' ? structural.sameTagIndex : null);
    const typeCount = typeof structural.typeCount === 'number' && Number.isFinite(structural.typeCount)
      ? structural.typeCount
      : (typeof structural.sameTagCount === 'number' ? structural.sameTagCount : null);
    if (name === 'first-of-type') {
      if (typeIndex !== null) return typeIndex === 1 ? YES : NO;
      return UNKNOWN;
    }
    if (name === 'last-of-type') {
      if (typeIndex !== null && typeCount !== null) return typeIndex === typeCount ? YES : NO;
      return UNKNOWN;
    }
    if (name === 'only-of-type') {
      if (typeCount !== null) return typeCount === 1 ? YES : NO;
      return UNKNOWN;
    }
    if (name === 'nth-of-type') {
      if (typeIndex === null) return UNKNOWN;
      const nth = nthCache || parseAnPlusB(arg);
      return matchNthAnB(nth.a, nth.b, typeIndex) ? YES : NO;
    }
    if (typeIndex === null || typeCount === null) return UNKNOWN;
    const fromEnd = typeCount - typeIndex + 1;
    const nth = nthCache || parseAnPlusB(arg);
    return matchNthAnB(nth.a, nth.b, fromEnd) ? YES : NO;
  }
  return UNKNOWN;
}

function compileAttrCheck(attr) {
  const check = {
    name: attr.name,
    op: attr.op || null,
    value: attr.value,
    label: attr.op ? `[${attr.name}${attr.op}${attr.value}]` : `[${attr.name}]`,
  };
  Object.defineProperty(check, 'caseInsensitive', { value: Boolean(attr.caseInsensitive), enumerable: true, writable: false });
  return Object.freeze(check);
}

function evalPseudoFlag(name, ps) {
  if (!ps || typeof ps !== 'object') {
    return name === 'enabled' ? YES : NO;
  }
  if (name === 'enabled') return ps.disabled === true || ps.disabled === 1 ? NO : YES;
  if (name === 'disabled') return ps.disabled === true || ps.disabled === 1 ? YES : NO;
  return ps[name] === true || ps[name] === 1 ? YES : NO;
}

function compilePseudoTerm(pseudo, ctx) {
  const name = pseudo.name;
  if (name === 'not' || name === 'is' || name === 'where') {
    const innerBranches = pseudo.selectors.map((chain) => createBranchCondition(chain, pseudo.arg, ctx));
    return Object.freeze({
      kind: name,
      name,
      arg: pseudo.arg,
      branches: Object.freeze(innerBranches),
      pseudoKeys: Object.freeze(uniqueStrings(innerBranches.flatMap((b) => b.pseudoKeys || []))),
      requiresStructural: innerBranches.some((b) => b.requiresStructural),
      requiresAncestors: innerBranches.some((b) => b.requiresAncestors),
      requiresPrevSiblings: innerBranches.some((b) => b.requiresPrevSiblings),
      l2Only: innerBranches.some((b) => b.l2Only),
      l2Reasons: Object.freeze(uniqueStrings(innerBranches.flatMap((b) => b.l2Reasons || []))),
    });
  }

  if (name === 'nth-child' || name === 'nth-last-child') {
    const nth = parseAnPlusB(pseudo.arg);
    return Object.freeze({
      kind: 'structural-pseudo',
      name,
      arg: pseudo.arg,
      a: nth.a,
      b: nth.b,
      nth: Object.freeze({ ...nth }),
      pseudoKeys: Object.freeze([]),
      requiresStructural: true,
      requiresAncestors: false,
      requiresPrevSiblings: false,
      l2Only: false,
      l2Reasons: Object.freeze([]),
      evalSelf(ctxObj) {
        return evalStructuralPseudo(name, pseudo.arg, ctxObj ? ctxObj.structural : undefined, nth);
      },
    });
  }

  if (OF_TYPE_STRUCTURAL_PSEUDOS.has(name)) {
    if (name === 'nth-of-type' || name === 'nth-last-of-type') {
      throw new SelectorUnsupportedError(
        `Pseudo-class ':${name}()' is outside supported structural pseudo-class subset`,
        `structural-pseudo:${name}`,
        'structural-pseudo',
      );
    }
    return Object.freeze({
      kind: 'structural-pseudo',
      name,
      arg: null,
      pseudoKeys: Object.freeze([]),
      requiresStructural: true,
      requiresAncestors: false,
      requiresPrevSiblings: false,
      l2Only: true,
      l2Reasons: Object.freeze([`structural-pseudo:${name}`]),
      evalSelf(ctxObj) {
        return evalStructuralPseudo(name, null, ctxObj ? ctxObj.structural : undefined);
      },
    });
  }

  if (SUPPORTED_STRUCTURAL_PSEUDOS.has(name)) {
    return Object.freeze({
      kind: 'structural-pseudo',
      name,
      arg: null,
      pseudoKeys: Object.freeze([]),
      requiresStructural: true,
      requiresAncestors: false,
      requiresPrevSiblings: false,
      l2Only: false,
      l2Reasons: Object.freeze([]),
      evalSelf(ctxObj) {
        return evalStructuralPseudo(name, null, ctxObj ? ctxObj.structural : undefined);
      },
    });
  }

  if (SIMPLE_FLAG_PSEUDOS.has(name) || name === 'enabled' || name === 'disabled') {
    return Object.freeze({
      kind: 'pseudo-state',
      name,
      arg: null,
      key: name,
      pseudoKeys: Object.freeze([name]),
      requiresStructural: false,
      requiresAncestors: false,
      requiresPrevSiblings: false,
      l2Only: false,
      l2Reasons: Object.freeze([]),
      evalSelf(ctxObj) {
        return evalPseudoFlag(name, ctxObj ? ctxObj.self && ctxObj.self.pseudoStates : undefined);
      },
    });
  }

  const reason = UNSUPPORTED_NON_FUNCTIONAL_PSEUDOS.has(name)
    ? `Unsupported pseudo-class ':${name}'`
    : `Unknown or unmapped pseudo-class ':${name}'`;
  throw new SelectorUnsupportedError(reason, `pseudo:${name}`, 'pseudo-class');
}

function uniqueStrings(arr) {
  return Array.from(new Set(arr));
}

const T_TAG = 1;
const T_ID = 2;
const T_CLASS = 3;
const T_ATTR = 4;
const T_PSEUDO = 5;

function readEntityTag(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return raw.tag != null ? String(raw.tag).toLowerCase() : null;
}

function readEntityId(raw, attrs) {
  if (!raw || typeof raw !== 'object') return undefined;
  if (raw.id !== undefined) return raw.id;
  return readAttr(attrs, 'id');
}

function compileCompound(comp, ctx) {
  const terms = [];
  const requiredClasses = [];
  const forbiddenClasses = [];
  const attrChecks = [];
  const pseudoRequirements = {};
  const pseudoKeys = [];
  let requiresStructural = false;
  let requiresAncestors = false;
  let requiresPrevSiblings = false;
  let l2Only = false;
  const l2Reasons = [];

  if (comp.tag && comp.tag !== '*') {
    terms.push({ type: T_TAG, value: String(comp.tag).toLowerCase() });
  }
  if (comp.id !== null && comp.id !== undefined && comp.id !== '') {
    terms.push({ type: T_ID, value: comp.id });
  }
  for (const cls of comp.classes) {
    terms.push({ type: T_CLASS, value: cls });
    requiredClasses.push(cls);
  }
  for (const attr of comp.attributes) {
    const check = compileAttrCheck(attr);
    attrChecks.push(check);
    terms.push({ type: T_ATTR, check });
  }
  for (const pseudo of comp.pseudoClasses) {
    const term = compilePseudoTerm(pseudo, ctx);
    terms.push({ type: T_PSEUDO, term });
    if (term.pseudoKeys) {
      for (const k of term.pseudoKeys) {
        if (!pseudoKeys.includes(k)) pseudoKeys.push(k);
      }
    }
    if (term.kind === 'pseudo-state') {
      const stateKey = term.name === 'enabled' ? 'disabled' : term.key;
      pseudoRequirements[stateKey] = term.name === 'enabled' ? false : true;
    }
    if (term.kind === 'not') {
      for (const branch of term.branches) {
        if (branch.combinators.length === 0 && branch.compounds.length === 1) {
          const inner = branch.compounds[0];
          if (inner.terms.length === 1 && inner.terms[0].type === T_CLASS) {
            forbiddenClasses.push(inner.terms[0].value);
          }
        }
      }
    }
    if (term.requiresStructural) requiresStructural = true;
    if (term.requiresAncestors) requiresAncestors = true;
    if (term.requiresPrevSiblings) requiresPrevSiblings = true;
    if (term.l2Only) l2Only = true;
    for (const r of term.l2Reasons || []) if (!l2Reasons.includes(r)) l2Reasons.push(r);
  }

  const maskRequiredClasses = Object.freeze(uniqueStrings(requiredClasses));
  const maskForbiddenClasses = Object.freeze(uniqueStrings(forbiddenClasses));
  const selfMask = Object.freeze({
    tag: comp.tag && comp.tag !== '*' ? String(comp.tag).toLowerCase() : null,
    id: comp.id || null,
    requiredClasses: maskRequiredClasses,
    forbiddenClasses: maskForbiddenClasses,
    hasAttributeChecks: attrChecks.length > 0,
    hasPseudoStateChecks: pseudoKeys.length > 0,
  });

  return Object.freeze({
    tag: selfMask.tag,
    id: selfMask.id,
    classes: Object.freeze(comp.classes.slice()),
    selfMask,
    requiredClasses: Object.freeze(maskRequiredClasses.slice()),
    forbiddenClasses: Object.freeze(maskForbiddenClasses.slice()),
    attrChecks: Object.freeze(attrChecks),
    pseudoRequirements: Object.freeze({ ...pseudoRequirements }),
    pseudoKeys: Object.freeze(pseudoKeys.slice()),
    terms: Object.freeze(terms.map((t) => Object.freeze({ ...t }))),
    requiresStructural,
    requiresAncestors,
    requiresPrevSiblings,
    l2Only,
    l2Reasons: Object.freeze(l2Reasons.slice()),
  });
}

function fastRejectCompound(compiled, entityRaw) {
  if (!entityRaw || typeof entityRaw !== 'object') return true;
  const classes = entityRaw.classes || null;
  if (compiled.forbiddenClasses.length > 0) {
    for (const cls of compiled.forbiddenClasses) {
      if (hasClass(classes, cls)) return true;
    }
  }
  if (compiled.tag !== null && readEntityTag(entityRaw) !== compiled.tag) return true;
  if (compiled.id !== null) {
    const id = readEntityId(entityRaw, entityRaw.attrs || null);
    if (id == null || String(id) !== compiled.id) return true;
  }
  if (compiled.requiredClasses.length > 0) {
    for (const cls of compiled.requiredClasses) {
      if (!hasClass(classes, cls)) return true;
    }
  }
  if (compiled.attrChecks.length > 0) {
    const attrs = entityRaw.attrs || null;
    for (const check of compiled.attrChecks) {
      if (evalAttrCheck(check, attrs) !== YES) return true;
    }
  }
  return false;
}

function mergeStructural(own, extra, inherited) {
  let out = null;
  if (inherited && typeof inherited === 'object') out = Object.assign({}, inherited);
  if (extra && typeof extra === 'object') out = Object.assign(out || {}, extra);
  if (own && typeof own === 'object') out = Object.assign(out || {}, own);
  return out;
}

// Per-evaluate context interner returning unique canonical context records.
// Uses pure nested Maps keyed on OBJECT REFERENCES and bare INTEGER keys (no numeric multiplication
// packing and no string concatenation in hot path -> zero carry collisions).
// Context includes every input that affects matching:
//   ancArr (reference), ancStart, prevArr (reference), prevStart, prevEnd, prevFromNearest,
//   structural (reference/value), isSubject, isRootKnown, selfEntity (reference).
function internContext(state, ancArr, ancStart, prevArr, prevStart, prevEnd, prevFromNearest, structural, isSubject, selfEntity, isRootKnown, directionKnown) {
  const byAnc = mapGetMap(state.ctxTree, ancArr || state.nullArrKey);
  const byStart = mapGetMap(byAnc, ancStart);
  const byPrev = mapGetMap(byStart, prevArr || state.nullArrKey);
  const byPStart = mapGetMap(byPrev, prevStart);
  const byPEnd = mapGetMap(byPStart, prevEnd);
  const flags = (prevFromNearest ? 1 : 0) | (isSubject ? 2 : 0) | (directionKnown ? 4 : 0);
  const byFlags = mapGetMap(byPEnd, flags);
  const byRoot = mapGetMap(byFlags, isRootKnown === true ? 2 : isRootKnown === false ? 0 : 1);
  const bySelf = mapGetMap(byRoot, selfEntity || state.nullArrKey);
  let rec = bySelf.get(structural || state.nullStructuralKey);
  if (rec === undefined) {
    rec = {
      ancArr: ancArr || null,
      ancStart,
      prevArr: prevArr || null,
      prevStart,
      prevEnd,
      prevFromNearest: Boolean(prevFromNearest),
      structural: structural || undefined,
      isSubject: Boolean(isSubject),
      selfEntity,
      isRootKnown,
      directionKnown: Boolean(directionKnown),
      ancChildRecs: null,
    };
    bySelf.set(structural || state.nullStructuralKey, rec);
  }
  return rec;
}

function mapGetMap(map, key) {
  let next = map.get(key);
  if (next === undefined) {
    next = new Map();
    map.set(key, next);
  }
  return next;
}

function prevSiblingAtPos(prevArr, prevStart, prevEnd, prevFromNearest, i) {
  return prevFromNearest ? prevArr[prevStart + i] : prevArr[prevEnd - 1 - i];
}

function prevArrSafeCount(prevEnd, prevStart) {
  return prevEnd > prevStart ? prevEnd - prevStart : 0;
}

function entityPrevSiblings(entityRaw) {
  return entityRaw && typeof entityRaw === 'object' && Array.isArray(entityRaw.prevSiblings)
    ? entityRaw.prevSiblings
    : null;
}

function entityOwnDirection(entityRaw, fallbackFromNearest, parentDirectionKnown) {
  if (entityRaw && typeof entityRaw.prevSiblingsFromNearest === 'boolean') {
    return { fromNearest: entityRaw.prevSiblingsFromNearest, known: true };
  }
  if (parentDirectionKnown) {
    return { fromNearest: fallbackFromNearest, known: true };
  }
  return { fromNearest: fallbackFromNearest, known: false };
}

// Build the context of an ancestor candidate that sits at index i of ancArr, coming from parent
// context parentRec (ancArr has the same sibling order convention throughout).
function getAncestorContextAt(state, parentRec, i) {
  const anc = parentRec.ancArr;
  if (!parentRec.ancChildRecs) parentRec.ancChildRecs = new Array(anc.length + 1).fill(null);
  if (parentRec.ancChildRecs[i] !== null && parentRec.ancChildRecs[i] !== undefined) {
    return parentRec.ancChildRecs[i];
  }
  const nextEntity = anc[i];
  const ownPrev = entityPrevSiblings(nextEntity);
  const dir = entityOwnDirection(nextEntity, parentRec.prevFromNearest, parentRec.directionKnown);
  const prevArr = ownPrev || null;
  const prevEnd = prevArr ? prevArr.length : 0;
  const structural = nextEntity && nextEntity.structural !== undefined
    ? nextEntity.structural
    : (prevArr ? { prevSiblingCount: prevEnd } : undefined);
  const rootFlag = nextEntity && Array.isArray(nextEntity.ancestors)
    ? nextEntity.ancestors.length === 0
    : (parentRec.isRootKnown !== undefined ? i === anc.length - 1 && parentRec.isRootKnown === false : undefined);

  const rec = internContext(
    state, anc, i + 1,
    prevArr, 0, prevEnd, dir.fromNearest,
    structural, false, nextEntity,
    rootFlag, dir.known || rootFlag !== undefined,
  );
  parentRec.ancChildRecs[i] = rec;
  return rec;
}

function matchCompoundTerms(compiled, entityRaw, ctxRecord, state) {
  if (entityRaw === undefined || entityRaw === null || typeof entityRaw !== 'object') return NO;
  const terms = compiled.terms;
  if (terms.length === 0) return YES;

  const tag = readEntityTag(entityRaw);
  const attrs = entityRaw.attrs || null;
  const classes = entityRaw.classes || null;
  const id = readEntityId(entityRaw, attrs);

  let result = YES;
  for (let i = 0; i < terms.length; i += 1) {
    const t = terms[i];
    let r;
    switch (t.type) {
      case T_TAG:
        r = tag === t.value ? YES : NO;
        break;
      case T_ID:
        r = id != null && String(id) === t.value ? YES : NO;
        break;
      case T_CLASS:
        r = hasClass(classes, t.value) ? YES : NO;
        break;
      case T_ATTR:
        r = evalAttrCheck(t.check, attrs);
        break;
      case T_PSEUDO: {
        const term = t.term;
        if (term.kind === 'not' || term.kind === 'is' || term.kind === 'where') {
          const ownAnc = entityRaw && Array.isArray(entityRaw.ancestors) ? entityRaw.ancestors : null;
          const subAnc = ownAnc || ctxRecord.ancArr;
          const subAncStart = ownAnc ? 0 : ctxRecord.ancStart;

          const hasOwnPrev = Boolean(entityRaw && Array.isArray(entityRaw.prevSiblings));
          const subPrev = hasOwnPrev ? entityRaw.prevSiblings : ctxRecord.prevArr;
          const subPrevStart = hasOwnPrev ? 0 : ctxRecord.prevStart;
          const subPrevEnd = hasOwnPrev ? subPrev.length : ctxRecord.prevEnd;
          let subPrevFromNearest = ctxRecord.prevFromNearest;
          if (hasOwnPrev && entityRaw && typeof entityRaw.prevSiblingsFromNearest === 'boolean') {
            subPrevFromNearest = entityRaw.prevSiblingsFromNearest;
          } else if (hasOwnPrev && ctxRecord.prevArr && subPrev !== ctxRecord.prevArr) {
            subPrevFromNearest = ctxRecord.directionKnown ? ctxRecord.prevFromNearest : subPrevFromNearest;
          }
          const subDirKnown = hasOwnPrev ? true : ctxRecord.directionKnown;

          let subStructural = mergeStructural(entityRaw && entityRaw.structural, undefined, ctxRecord.isSubject ? ctxRecord.structural : undefined);
          if (subPrev) {
            subStructural = mergeStructural({ prevSiblingCount: subPrevEnd - subPrevStart }, undefined, subStructural);
          }
          const subIsRoot = entityRaw && Array.isArray(entityRaw.ancestors)
            ? entityRaw.ancestors.length === 0
            : (ownAnc ? subAnc.length === 0 : (ctxRecord.isRootKnown !== undefined && !ownAnc ? ctxRecord.isRootKnown : undefined));

          const subRec = internContext(
            state, subAnc, subAncStart,
            subPrev, subPrevStart, subPrevEnd, subPrevFromNearest,
            subStructural, true, entityRaw,
            subIsRoot, subDirKnown,
          );
          let anyUnknown = false;
          if (term.name === 'not') {
            let sawUnknown = false;
            for (const subBranch of term.branches) {
              const subResult = matchChainAt(subBranch, subBranch.compounds.length - 1, entityRaw, subRec, state);
              if (subResult === YES) { r = NO; break; }
              if (subResult === UNKNOWN) sawUnknown = true;
            }
            if (r !== NO) r = sawUnknown ? UNKNOWN : YES;
          } else {
            for (const subBranch of term.branches) {
              const subResult = matchChainAt(subBranch, subBranch.compounds.length - 1, entityRaw, subRec, state);
              if (subResult === YES) { r = YES; break; }
              if (subResult === UNKNOWN) anyUnknown = true;
            }
            if (r !== YES) r = anyUnknown ? UNKNOWN : NO;
          }
        } else {
          const raw = entityRaw && typeof entityRaw === 'object' ? entityRaw : {};
          let structural;
          if (ctxRecord.isSubject) {
            structural = mergeStructural(
              raw.structural,
              ctxRecord.isRootKnown !== undefined ? { isRoot: ctxRecord.isRootKnown } : undefined,
              ctxRecord.structural,
            );
          } else if (raw.structural !== undefined) {
            structural = raw.structural;
          } else if (ctxRecord.prevArr) {
            structural = { prevSiblingCount: ctxRecord.prevEnd - ctxRecord.prevStart };
          } else if (ctxRecord.isRootKnown !== undefined) {
            structural = { isRoot: ctxRecord.isRootKnown };
          }
          r = term.evalSelf({ self: { pseudoStates: raw.pseudoStates }, structural }, null);
        }
        break;
      }
      default:
        r = UNKNOWN;
    }
    if (r === NO) return NO;
    if (r === UNKNOWN) result = UNKNOWN;
  }
  return result;
}

function matchChainAt(branch, compIdx, entityRaw, ctxRecord, state) {
  const compound = branch.compounds[compIdx];
  if (fastRejectCompound(compound, entityRaw)) return NO;

  // Per-branch memo table keyed on canonical context record reference -> Map<compIdx, result>.
  let perBranch = state.memos.get(branch);
  if (!perBranch) {
    perBranch = new Map();
    state.memos.set(branch, perBranch);
  }
  let byComp = perBranch.get(ctxRecord);
  if (!byComp) {
    byComp = new Map();
    perBranch.set(ctxRecord, byComp);
  } else if (byComp.has(compIdx)) {
    return byComp.get(compIdx);
  }

  const compRes = matchCompoundTerms(compound, entityRaw, ctxRecord, state);
  if (compRes === NO || compIdx === 0) {
    if (compRes !== UNKNOWN) byComp.set(compIdx, compRes);
    return compRes;
  }

  const comb = branch.combinators[compIdx - 1];
  const trace = state.trace;
  let result;

  if (comb === '>' || comb === ' ') {
    const anc = ctxRecord.ancArr;
    if (!anc) {
      trace.reasons.add('missing-ancestors');
      return UNKNOWN;
    }
    if (comb === '>') {
      if (ctxRecord.ancStart >= anc.length) result = NO;
      else {
        const nextEntity = anc[ctxRecord.ancStart];
        const nextRec = getAncestorContextAt(state, ctxRecord, ctxRecord.ancStart);
        result = kleeneAnd(compRes, matchChainAt(branch, compIdx - 1, nextEntity, nextRec, state));
      }
    } else {
      let bestLeft = NO;
      for (let i = ctxRecord.ancStart; i < anc.length; i += 1) {
        const nextEntity = anc[i];
        const nextRec = getAncestorContextAt(state, ctxRecord, i);
        const r = matchChainAt(branch, compIdx - 1, nextEntity, nextRec, state);
        if (r === YES) { bestLeft = YES; break; }
        if (r === UNKNOWN) bestLeft = UNKNOWN;
      }
      result = kleeneAnd(compRes, bestLeft);
    }
  } else if (comb === '+' || comb === '~') {
    const prev = ctxRecord.prevArr;
    if (!prev) {
      trace.reasons.add('missing-prev-siblings');
      result = UNKNOWN;
    } else {
      const count = prevArrSafeCount(ctxRecord.prevEnd, ctxRecord.prevStart);
      if (count === 0) {
        result = NO;
      } else {
        const limit = comb === '+' ? Math.min(1, count) : count;
        let bestLeft = NO;
        for (let i = 0; i < limit; i += 1) {
          const sib = prevSiblingAtPos(prev, ctxRecord.prevStart, ctxRecord.prevEnd, ctxRecord.prevFromNearest, i);
          const ownPrev = entityPrevSiblings(sib);
          let sibPrevArr = prev;
          let sibPrevStart = ctxRecord.prevStart;
          let sibPrevEnd;
          let sibPrevFromNearest = ctxRecord.prevFromNearest;
          let sibDirKnown = ctxRecord.directionKnown;

          if (ownPrev) {
            sibPrevArr = ownPrev;
            sibPrevStart = 0;
            sibPrevEnd = ownPrev.length;
            const dir = entityOwnDirection(sib, ctxRecord.prevFromNearest, ctxRecord.directionKnown);
            sibPrevFromNearest = dir.fromNearest;
            sibDirKnown = dir.known;
          } else {
            // For sibling i in the current orientation (i=0 is nearest to subject), siblings strictly
            // before sib in document order are those at logical positions j < i in this same prev list.
            // When prevFromNearest=true: those are physical indices [prevStart, prevStart + i).
            // When prevFromNearest=false: physical indices run far->near (document order), so those are
            // physical indices [prevStart, prevStart + (count - 1 - i)) -> start..prevStart+(count-1-i).
            if (ctxRecord.prevFromNearest) {
              // prevArr[prevStart] is nearest to subject; siblings preceding sib in document order are
              // FARTHER from subject, i.e. physical indices [prevStart + i + 1, prevEnd).
              sibPrevStart = ctxRecord.prevStart + i + 1;
              sibPrevEnd = ctxRecord.prevEnd;
            } else {
              // prevArr[prevStart] is farthest (document order); sib is at physical prevEnd - 1 - i,
              // and its preceding siblings occupy [prevStart, prevEnd - 1 - i).
              sibPrevStart = ctxRecord.prevStart;
              sibPrevEnd = ctxRecord.prevEnd - 1 - i;
            }
          }
          const sibStructural = sib && sib.structural
            ? sib.structural
            : { prevSiblingCount: prevArrSafeCount(sibPrevEnd, sibPrevStart) };
          const sibRec = internContext(
            state, ctxRecord.ancArr, ctxRecord.ancStart,
            sibPrevArr, sibPrevStart, sibPrevEnd, sibPrevFromNearest,
            sibStructural, false, sib,
            ctxRecord.isRootKnown, sibDirKnown,
          );
          const r = matchChainAt(branch, compIdx - 1, sib, sibRec, state);
          if (r === YES) { bestLeft = YES; break; }
          if (r === UNKNOWN) bestLeft = UNKNOWN;
        }
        result = kleeneAnd(compRes, bestLeft);
      }
    }
  } else {
    result = NO;
  }

  if (result !== UNKNOWN) byComp.set(compIdx, result);
  return result;
}

function evaluateBranch(branch, stateContext, evalOptions) {
  const ctx = stateContext || {};
  const subject = branch.compounds[branch.compounds.length - 1];
  const selfEntity = ctx.self !== undefined ? ctx.self : ctx;
  if (fastRejectCompound(subject, selfEntity)) {
    return {
      matched: false,
      uncertain: false,
      targetPseudo: branch.targetPseudo,
      pseudoElements: branch.pseudoElements.slice(),
      reasons: [],
    };
  }

  const trace = { reasons: new Set() };
  const ancestors = ctx.ancestors !== undefined
    ? ctx.ancestors
    : (selfEntity && typeof selfEntity === 'object' && Array.isArray(selfEntity.ancestors) ? selfEntity.ancestors : undefined);
  const prevSiblings = ctx.prevSiblings !== undefined
    ? ctx.prevSiblings
    : (selfEntity && typeof selfEntity === 'object' && Array.isArray(selfEntity.prevSiblings) ? selfEntity.prevSiblings : undefined);
  const dir = ctx.prevSiblingsFromNearest !== undefined
    ? { fromNearest: Boolean(ctx.prevSiblingsFromNearest), known: true }
    : (selfEntity && typeof selfEntity.prevSiblingsFromNearest === 'boolean'
      ? { fromNearest: selfEntity.prevSiblingsFromNearest, known: true }
      : { fromNearest: true, known: false });
  const subjectStructural = (ctx.structural && typeof ctx.structural === 'object')
    ? ctx.structural
    : (selfEntity && typeof selfEntity === 'object' && selfEntity.structural && typeof selfEntity.structural === 'object' ? selfEntity.structural : undefined);

  const ancArr = Array.isArray(ancestors) ? ancestors : null;
  const prevArr = Array.isArray(prevSiblings) ? prevSiblings : null;
  const state = {
    trace,
    ctxTree: new Map(),
    ctxList: [],
    memos: new Map(),
    nullArrKey: Object.freeze({ emptyArr: true }),
    nullStructuralKey: Object.freeze({ noStructural: true }),
  };

  const rootRec = internContext(
    state, ancArr, 0,
    prevArr, 0, prevArr ? prevArr.length : 0, dir.fromNearest,
    subjectStructural, true, selfEntity,
    ancArr ? ancArr.length === 0 : undefined,
    dir.known,
  );
  const r = matchChainAt(branch, branch.compounds.length - 1, selfEntity, rootRec, state);

  if (r === UNKNOWN) {
    if (branch.requiresStructural && needsMissingStructuralReason(branch, subjectStructural)) {
      trace.reasons.add('missing-structural');
    }
    if (branch.requiresAncestors && !Array.isArray(ancestors)) {
      trace.reasons.add('missing-ancestors');
    }
    if (branch.requiresPrevSiblings && !Array.isArray(prevSiblings)) {
      trace.reasons.add('missing-prev-siblings');
    }
    if (trace.reasons.size === 0) trace.reasons.add('missing-context');
    if ((evalOptions && evalOptions.throwOnUncertainStructural || ctx.throwOnUncertainStructural)
      && trace.reasons.has('missing-structural')) {
      throw new NeedsStructuralContextError(undefined, { selector: branch.selector, reasons: Array.from(trace.reasons) });
    }
  }

  const matched = r === YES;
  const uncertain = r === UNKNOWN;
  return {
    matched,
    uncertain,
    targetPseudo: branch.targetPseudo,
    pseudoElements: branch.pseudoElements.slice(),
    reasons: uncertain ? Array.from(trace.reasons).sort() : [],
  };
}

function needsMissingStructuralReason(branch, subjectStructural) {
  const checkComp = (comp) => {
    for (const t of comp.terms) {
      if (t.type !== T_PSEUDO || t.term.kind !== 'structural-pseudo') continue;
      const name = t.term.name;
      if (!subjectStructural || typeof subjectStructural !== 'object') return true;
      if (name === 'first-child') {
        if (typeof subjectStructural.index !== 'number' && typeof subjectStructural.prevSiblingCount !== 'number') return true;
      } else if (name === 'last-child') {
        if ((typeof subjectStructural.index !== 'number' || typeof subjectStructural.siblingCount !== 'number')
          && typeof subjectStructural.nextSiblingCount !== 'number') return true;
      } else if (name === 'only-child') {
        if (typeof subjectStructural.siblingCount !== 'number'
          && !(typeof subjectStructural.prevSiblingCount === 'number' && typeof subjectStructural.nextSiblingCount === 'number')) return true;
      } else if (name === 'nth-child') {
        if (typeof subjectStructural.index !== 'number' && typeof subjectStructural.prevSiblingCount !== 'number') return true;
      } else if (name === 'nth-last-child') {
        if (typeof subjectStructural.siblingCount !== 'number') return true;
      } else if (name === 'empty') {
        const hasHc = typeof subjectStructural.hasChildren === 'boolean'
          || typeof subjectStructural.childElementCount === 'number'
          || typeof subjectStructural.childCount === 'number';
        if (!hasHc || typeof subjectStructural.hasText !== 'boolean') return true;
      } else if (name === 'root') {
        if (typeof subjectStructural.isRoot !== 'boolean' && typeof subjectStructural.parentCount !== 'number') {
          // isRoot may come from ancestors.length
          return false;
        }
      } else if (name === 'first-of-type') {
        if (typeof subjectStructural.typeIndex !== 'number' && typeof subjectStructural.sameTagIndex !== 'number') return true;
      } else if (name === 'last-of-type') {
        const hasIdx = typeof subjectStructural.typeIndex === 'number' || typeof subjectStructural.sameTagIndex === 'number';
        const hasCnt = typeof subjectStructural.typeCount === 'number' || typeof subjectStructural.sameTagCount === 'number';
        if (!hasIdx || !hasCnt) return true;
      } else if (name === 'only-of-type') {
        if (typeof subjectStructural.typeCount !== 'number' && typeof subjectStructural.sameTagCount !== 'number') return true;
      }
    }
    return false;
  };
  for (const comp of branch.compounds) {
    if (checkComp(comp)) return true;
  }
  return false;
}

function describeAttrChecks(attrChecks) {
  return attrChecks.map((a) => ({
    name: a.name,
    op: a.op,
    value: a.value,
    caseInsensitive: Boolean(a.caseInsensitive),
  }));
}

// Freeze requirement items built for the public branch surface (ancestorRequirements /
// siblingRequirements). They are rebuilt from scratch per branch, so freezing them never
// touches the shared compound/check objects (describeAttrChecks returns fresh objects).
function freezeRequirement(item) {
  item.requiredClasses = Object.freeze(item.requiredClasses.slice());
  item.forbiddenClasses = Object.freeze(item.forbiddenClasses.slice());
  item.attrChecks = Object.freeze(item.attrChecks.map((check) => Object.freeze({ ...check })));
  item.pseudoRequirements = Object.freeze({ ...item.pseudoRequirements });
  item.pseudoKeys = Object.freeze(item.pseudoKeys.slice());
  item.structuralPseudos = Object.freeze(item.structuralPseudos.map((entry) => Object.freeze({
    ...entry,
    ...(entry.anPlusB ? { anPlusB: Object.freeze({ ...entry.anPlusB }) } : {}),
  })));
  return Object.freeze(item);
}

function hasComplexCompound(comp) {
  if (comp.terms.length > comp.requiredClasses.length) return true;
  for (const t of comp.terms) {
    if (t.type === T_PSEUDO && t.term.kind !== 'pseudo-state') return true;
  }
  return false;
}

function extractStructuralAndRelational(comp) {
  const structuralPseudos = [];
  const relationalPseudos = [];
  for (const t of comp.terms) {
    if (t.type !== T_PSEUDO) continue;
    const term = t.term;
    if (term.kind === 'structural-pseudo') {
      const entry = { name: term.name, arg: term.arg };
      if (term.nth) entry.anPlusB = { a: term.nth.a, b: term.nth.b };
      structuralPseudos.push(entry);
    } else if (term.kind === 'not' || term.kind === 'is' || term.kind === 'where') {
      relationalPseudos.push({
        name: term.name,
        arg: term.arg,
        branches: term.branches.map((b) => serializeBranch(b)),
      });
    }
  }
  return { structuralPseudos, relationalPseudos };
}

function serializeCompound(comp) {
  const { structuralPseudos, relationalPseudos } = extractStructuralAndRelational(comp);
  return {
    tag: comp.tag,
    id: comp.id,
    requiredClasses: comp.requiredClasses.slice(),
    forbiddenClasses: comp.forbiddenClasses.slice(),
    attrChecks: describeAttrChecks(comp.attrChecks),
    pseudoRequirements: { ...comp.pseudoRequirements },
    structuralPseudos,
    relationalPseudos,
    hasComplexTerms: hasComplexCompound(comp),
  };
}

function createBranchCondition(chain, branchText, ctx) {
  const compoundsAst = [];
  const combinators = [];
  for (let i = 0; i < chain.length; i += 1) {
    if (i % 2 === 0) compoundsAst.push(chain[i]);
    else combinators.push(chain[i]);
  }
  const subjectAst = compoundsAst[compoundsAst.length - 1];
  const targetPseudo = subjectAst.pseudoElements.length > 0 ? subjectAst.pseudoElements[0] : null;
  for (const compAst of compoundsAst) {
    for (const pe of compAst.pseudoElements) {
      if (!SUPPORTED_PSEUDO_ELEMENTS.has(pe)) {
        throw new SelectorUnsupportedError(
          `Pseudo-element '::${pe}' is outside built-in ::before/::after/::first-line/::first-letter subset`,
          'pseudo-element',
          'pseudo-element',
        );
      }
    }
  }

  const compounds = compoundsAst.map((c) => compileCompound(c, ctx));
  const subject = compounds[compounds.length - 1];

  const pseudoElements = [];
  for (const c of compoundsAst) {
    for (const pe of c.pseudoElements) {
      if (!pseudoElements.includes(pe)) pseudoElements.push(pe);
    }
  }

  // ancestorRequirements is ordered NEAREST FIRST (`ctx.ancestors[0]` = parent, `ancestorIndex` = index in ctx.ancestors).
  // `combinatorToSubject` = combinators[i] (the combinator immediately to the RIGHT of compound i, toward subject).
  // For chains with sibling combinators, compound i that sits on the sibling side is placed in siblingRequirements
  // so its `ancestorIndex` is never confused with ctx.ancestors index.
  const ancestorRequirements = [];
  const siblingRequirements = [];
  const hasSiblingComb = combinators.some((c) => c === '+' || c === '~');
  for (let i = compounds.length - 2; i >= 0; i -= 1) {
    const rightComb = combinators[i];
    const comp = compounds[i];
    const item = {
      compoundIndex: i,
      combinatorToSubject: rightComb,
      ancestorIndex: null,
      requiredClasses: comp.requiredClasses.slice(),
      forbiddenClasses: comp.forbiddenClasses.slice(),
      tag: comp.tag,
      id: comp.id,
      attrChecks: describeAttrChecks(comp.attrChecks),
      pseudoRequirements: { ...comp.pseudoRequirements },
      pseudoKeys: comp.pseudoKeys.slice(),
      structuralPseudos: extractStructuralAndRelational(comp).structuralPseudos,
      hasComplexTerms: hasComplexCompound(comp),
    };
    // A compound belongs to the pure ancestor chain iff all combinators to its right (including its own right edge)
    // are ancestor combinators ('>' or ' ').
    let pureAncSide = true;
    for (let j = i; j < combinators.length; j += 1) {
      if (combinators[j] !== '>' && combinators[j] !== ' ') { pureAncSide = false; break; }
    }
    if (pureAncSide) {
      item.ancestorIndex = ancestorRequirements.length;
      ancestorRequirements.push(freezeRequirement(item));
    } else {
      siblingRequirements.push(freezeRequirement(item));
    }
  }

  const ancestorPseudoRequirements = {};
  for (const req of ancestorRequirements) {
    for (const [k, v] of Object.entries(req.pseudoRequirements)) {
      ancestorPseudoRequirements[k] = v;
    }
  }

  const branch = {
    kind: 'selector-branch',
    selector: branchText,
    compounds: Object.freeze(compounds),
    combinators: Object.freeze(combinators.slice()),
    targetPseudo,
    pseudoElements: Object.freeze(pseudoElements.slice()),
    selfMask: subject.selfMask,
    requiredClasses: Object.freeze(subject.requiredClasses.slice()),
    forbiddenClasses: Object.freeze(subject.forbiddenClasses.slice()),
    attrChecks: Object.freeze(subject.attrChecks.map((c) => Object.freeze({ ...c }))),
    pseudoRequirements: Object.freeze({ ...subject.pseudoRequirements }),
    ancestorPseudoRequirements: Object.freeze({ ...ancestorPseudoRequirements }),
    ancestorRequirements: Object.freeze(ancestorRequirements),
    siblingRequirements: Object.freeze(siblingRequirements),
    hasComplexTerms: compounds.some((c) => hasComplexCompound(c)),
    pseudoKeys: Object.freeze(uniqueStrings(compounds.flatMap((c) => c.pseudoKeys))),
    requiresStructural: compounds.some((c) => c.requiresStructural),
    requiresAncestors: compounds.length > 1 && combinators.some((c) => c === '>' || c === ' '),
    requiresPrevSiblings: combinators.some((c) => c === '+' || c === '~'),
    usesSiblingCombinator: combinators.some((c) => c === '+' || c === '~'),
    usesChildCombinator: combinators.includes('>'),
    usesDescendantCombinator: combinators.includes(' '),
    l2Only: compounds.some((c) => c.l2Only) || combinators.some((c) => c === '+' || c === '~'),
    l2Reasons: Object.freeze(uniqueStrings([
      ...compounds.flatMap((c) => c.l2Reasons),
      ...(combinators.includes('+') ? ['combinator:+'] : []),
      ...(combinators.includes('~') ? ['combinator:~'] : []),
    ])),
  };

  branch.evaluate = (stateContext, evalOptions) => evaluateBranch(branch, stateContext, evalOptions).matched;
  branch.evaluateDetailed = (stateContext, evalOptions) => evaluateBranch(branch, stateContext, evalOptions);
  branch.matches = branch.evaluate;
  branch.toJSON = () => serializeBranch(branch);
  return Object.freeze(branch);
}

function serializeBranch(branch) {
  return {
    selector: branch.selector,
    targetPseudo: branch.targetPseudo,
    combinators: branch.combinators.slice(),
    compounds: branch.compounds.map((c) => serializeCompound(c)),
    pseudoRequirements: { ...branch.pseudoRequirements },
    ancestorPseudoRequirements: { ...branch.ancestorPseudoRequirements },
    ancestorRequirements: branch.ancestorRequirements.map((a) => ({
      ...a,
      attrChecks: a.attrChecks.map((x) => ({ ...x })),
      pseudoRequirements: { ...a.pseudoRequirements },
    })),
    siblingRequirements: branch.siblingRequirements.map((a) => ({
      ...a,
      attrChecks: a.attrChecks.map((x) => ({ ...x })),
      pseudoRequirements: { ...a.pseudoRequirements },
    })),
    hasComplexTerms: branch.hasComplexTerms,
    requiresStructural: branch.requiresStructural,
    requiresAncestors: branch.requiresAncestors,
    requiresPrevSiblings: branch.requiresPrevSiblings,
    l2Only: branch.l2Only,
    l2Reasons: branch.l2Reasons.slice(),
  };
}

export function evaluateStateCondition(cond, stateContext, options = {}) {
  if (typeof cond === 'string') {
    const compiled = compileSelectorList(cond, options);
    return compiled.evaluateDetailed(stateContext, options);
  }
  if (cond && typeof cond.evaluateDetailed === 'function') {
    return cond.evaluateDetailed(stateContext, options);
  }
  if (cond && typeof cond.evaluate === 'function') {
    const out = cond.evaluate(stateContext, options);
    if (typeof out === 'boolean') return { matched: out, uncertain: false, reasons: [] };
    return out;
  }
  throw new TypeError('evaluateStateCondition: expected a compiled condition from compileSelectorList or a selector string');
}

function toStructuredUnsupported(err, selectorText) {
  if (err && err.unsupported === true) {
    const feature = err.category || categorizeUnsupportedFeature(err.feature);
    const isHas = feature === 'has';
    return Object.freeze({
      selector: selectorText,
      reason: String(err.message || err),
      feature,
      rawFeature: err.feature || feature,
      kind: isHas ? 'has' : 'unsupported',
      l2OrL3: isHas ? 'L3' : 'L2',
    });
  }
  return Object.freeze({
    selector: selectorText,
    reason: String((err && err.message) || err),
    feature: 'syntax',
    kind: 'syntax-error',
    syntax: true,
    l2OrL3: 'L2',
  });
}

function branchContainsPseudoClassOutsideL1(chain) {
  for (let i = 0; i < chain.length; i += 2) {
    for (const p of chain[i].pseudoClasses) {
      if (p.name === 'first-of-type' || p.name === 'last-of-type' || p.name === 'only-of-type') return true;
    }
  }
  return false;
}

export function compileSelectorList(cssSelectorText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const text = String(cssSelectorText == null ? '' : cssSelectorText).replace(/\r\n?/g, '\n');
  const ctx = {
    allowComplexInnerNot: opts.allowComplexInnerNot !== false,
  };
  let branchesText;
  try {
    branchesText = splitSelectorListText(text);
  } catch (err) {
    if (opts.strict) throw err;
    if (opts.collectErrors) {
      const conditions = [];
      const unsupported = [toStructuredUnsupported(err, text)];
      return {
        selectorText: text,
        get conditions() { return conditions.slice(); },
        pseudoElements: [],
        get pseudoElementTargets() { return []; },
        get unsupported() { return unsupported.slice(); },
        evaluate() { return false; },
        evaluateDetailed() {
          return {
            matched: false,
            uncertain: true,
            targetPseudo: null,
            pseudoElements: [],
            reasons: [`unsupported:${unsupported[0].feature}`],
            branchResults: [],
          };
        },
        evaluateState() { return this.evaluateDetailed(); },
        toJSON() {
          return {
            selectorText: text,
            targetPseudo: null,
            pseudoElements: [],
            conditions: [],
            unsupported: unsupported.map((u) => ({ selector: u.selector, reason: u.reason, feature: u.feature })),
          };
        },
      };
    }
    throw err;
  }
  const conditions = [];
  const unsupported = [];
  const pseudoElements = [];
  const pseudoElementTargets = [];
  const seenPseudo = new Set();

  for (const branchText of branchesText) {
    let parsed;
    try {
      parsed = parseSelector(branchText);
    } catch (err) {
      if (opts.strict) throw err;
      if (err && err.unsupported === true) {
        unsupported.push(toStructuredUnsupported(err, branchText));
        continue;
      }
      if (opts.collectErrors) {
        unsupported.push(toStructuredUnsupported(err, branchText));
        continue;
      }
      throw err;
    }

    for (const chain of parsed.selectors) {
      try {
        const built = createBranchCondition(chain, branchText, ctx);
        if (opts.strict && branchContainsPseudoClassOutsideL1(chain)) {
          throw new SelectorUnsupportedError(
            `Selector '${branchText}' uses *-of-type structural pseudo-class which requires extended typeIndex/typeCount context`,
            'structural-pseudo:of-type',
            'structural-pseudo',
          );
        }
        conditions.push(built);
        pseudoElementTargets.push(Object.freeze({ selector: branchText, targetPseudo: built.targetPseudo }));
        for (const pe of built.pseudoElements) {
          if (!seenPseudo.has(pe)) {
            seenPseudo.add(pe);
            pseudoElements.push(pe);
          }
        }
      } catch (err) {
        if (opts.strict) throw err;
        if (err && err.unsupported === true) {
          unsupported.push(toStructuredUnsupported(err, branchText));
          continue;
        }
        throw err;
      }
    }
  }

  const evaluateDetailed = (stateContext, evalOptions) => {
    let uncertain = false;
    let anyMatched = false;
    const reasons = new Set();
    const branchResults = [];
    let matchedPseudo = null;
    for (const cond of conditions) {
      const r = evaluateBranch(cond, stateContext, evalOptions);
      branchResults.push({ selector: cond.selector, matched: r.matched, uncertain: r.uncertain, reasons: r.reasons });
      if (r.matched && !anyMatched) {
        anyMatched = true;
        matchedPseudo = r.targetPseudo;
      }
      if (r.uncertain) {
        uncertain = true;
        for (const reason of r.reasons) reasons.add(reason);
      }
    }
    if (unsupported.length > 0 && !anyMatched) {
      uncertain = true;
      for (const u of unsupported) reasons.add(`unsupported:${u.feature}`);
    }
    if (anyMatched) uncertain = false;

    const defaultTargetPseudo = conditions.length > 0 ? conditions[0].targetPseudo : null;
    return {
      matched: anyMatched,
      uncertain: anyMatched ? false : uncertain,
      targetPseudo: anyMatched ? matchedPseudo : defaultTargetPseudo,
      pseudoElements: pseudoElements.slice(),
      reasons: Array.from(reasons).sort(),
      branchResults,
    };
  };

  return {
    selectorText: text,
    get conditions() { return conditions.slice(); },
    get pseudoElements() { return pseudoElements.slice(); },
    get pseudoElementTargets() { return pseudoElementTargets.slice(); },
    get unsupported() { return unsupported.slice(); },
    evaluate(ctx, evalOptions) {
      // Boolean helper: uncertain conditions yield false. Callers needing L2/L3 fallback
      // should use evaluateDetailed(ctx) or evaluateStateCondition(cond, ctx).
      return evaluateDetailed(ctx, evalOptions).matched;
    },
    evaluateDetailed,
    evaluateState: evaluateDetailed,
    toJSON() {
      return {
        selectorText: text,
        targetPseudo: conditions.length === 1 ? conditions[0].targetPseudo : null,
        pseudoElements: pseudoElements.slice(),
        conditions: conditions.map((c) => serializeBranch(c)),
        unsupported: unsupported.map((u) => ({ selector: u.selector, reason: u.reason, feature: u.feature })),
      };
    },
  };
}
