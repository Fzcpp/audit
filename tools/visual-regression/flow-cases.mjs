/**
 * 逐款已核实点击流程用例（M499，源自 M496 真机 Chrome 点击实测基线）。
 * 本文件零 import、纯 ESM；browserConditionSnapshot / expectInBrowser 为自包含函数，
 * 可直接作为 page.evaluate / page.waitForFunction 的 pageFunction 序列化传入浏览器执行。
 */

export function isEntryShown(entry) {
  return !!(entry
    && entry.exists
    && !entry.hidden
    && entry.ancestorHidden !== true
    && entry.display !== 'none'
    && entry.visibility !== 'hidden'
    && Number(entry.opacity) > 0.01);
}

export function matchesExpectation(stateMap, expect) {
  if (!stateMap || typeof stateMap !== 'object' || !expect || typeof expect !== 'object') {
    return { ok: false, failed: ['stateMap-or-expect-missing'] };
  }
  const failed = [];
  const shown = (sel) => isEntryShown(stateMap[sel]);

  if (expect.visible !== undefined) {
    const list = Array.isArray(expect.visible) ? expect.visible : [];
    if (!Array.isArray(expect.visible)) failed.push('visible:invalid');
    for (const sel of list) {
      if (!shown(sel)) failed.push(sel);
    }
  }
  if (expect.notVisible !== undefined) {
    const list = Array.isArray(expect.notVisible) ? expect.notVisible : [];
    if (!Array.isArray(expect.notVisible)) failed.push('notVisible:invalid');
    for (const sel of list) {
      if (shown(sel)) failed.push(sel);
    }
  }
  if (expect.anyVisible !== undefined) {
    const list = Array.isArray(expect.anyVisible) ? expect.anyVisible : [];
    if (!Array.isArray(expect.anyVisible) || list.length === 0 || !list.some((sel) => shown(sel))) {
      failed.push(`anyVisible(${list.join(',')})`);
    }
  }
  if (expect.bodyClasses !== undefined) {
    const list = Array.isArray(expect.bodyClasses) ? expect.bodyClasses : [];
    const classes = stateMap.__body__ && Array.isArray(stateMap.__body__.classList) ? stateMap.__body__.classList : [];
    if (!Array.isArray(expect.bodyClasses)) failed.push('bodyClasses:invalid');
    for (const cls of list) {
      if (!classes.includes(cls)) failed.push(`body.${cls}`);
    }
  }
  if (expect.htmlClasses !== undefined) {
    const list = Array.isArray(expect.htmlClasses) ? expect.htmlClasses : [];
    const classes = stateMap.__html__ && Array.isArray(stateMap.__html__.classList) ? stateMap.__html__.classList : [];
    if (!Array.isArray(expect.htmlClasses)) failed.push('htmlClasses:invalid');
    for (const cls of list) {
      if (!classes.includes(cls)) failed.push(`html.${cls}`);
    }
  }
  return { ok: failed.length === 0, failed };
}

export function browserConditionSnapshot(condition) {
  const map = {};
  const hasHiddenAncestor = (node) => {
    let cur = node ? node.parentElement : null;
    let guard = 0;
    while (cur && guard < 200) {
      guard += 1;
      if (cur.hidden) return true;
      const cs = window.getComputedStyle(cur);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      if (cur === document.body || cur === document.documentElement) break;
      cur = cur.parentElement;
    }
    return false;
  };
  const addSelector = (sel) => {
    if (typeof sel !== 'string' || !sel) return;
    let el = null;
    try {
      el = document.querySelector(sel);
    } catch {
      el = null;
    }
    if (!el) {
      map[sel] = { exists: false, hidden: false, ancestorHidden: false, display: 'none', visibility: 'hidden', opacity: '0' };
      return;
    }
    const cs = window.getComputedStyle(el);
    map[sel] = {
      exists: true,
      hidden: Boolean(el.hidden),
      ancestorHidden: hasHiddenAncestor(el),
      display: cs ? cs.display : '',
      visibility: cs ? cs.visibility : '',
      opacity: cs ? cs.opacity : '1',
    };
  };
  const cond = condition || {};
  if (Array.isArray(cond.steps)) {
    for (const step of cond.steps) {
      if (!step) continue;
      addSelector(step.selector);
      if (step.waitSelector) addSelector(step.waitSelector);
    }
  }
  const exp = cond.expect || cond;
  for (const key of ['visible', 'notVisible', 'anyVisible']) {
    if (exp && Array.isArray(exp[key])) {
      for (const sel of exp[key]) addSelector(sel);
    }
  }
  map.__body__ = { classList: document.body ? Array.from(document.body.classList) : [] };
  map.__html__ = { classList: document.documentElement ? Array.from(document.documentElement.classList) : [] };
  return map;
}

export const collectStateInPage = browserConditionSnapshot;

export function expectInBrowser(payload) {
  const data = payload || {};
  const condition = data.condition || data;
  const expect = data.expect || condition.expect || {};
  const isShown = (entry) => !!(entry
    && entry.exists
    && !entry.hidden
    && entry.ancestorHidden !== true
    && entry.display !== 'none'
    && entry.visibility !== 'hidden'
    && Number(entry.opacity) > 0.01);
  const hasHiddenAncestor = (node) => {
    let cur = node ? node.parentElement : null;
    let guard = 0;
    while (cur && guard < 200) {
      guard += 1;
      if (cur.hidden) return true;
      const cs = window.getComputedStyle(cur);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      if (cur === document.body || cur === document.documentElement) break;
      cur = cur.parentElement;
    }
    return false;
  };

  const stateMap = {};
  const addSelector = (sel) => {
    if (typeof sel !== 'string' || !sel) return;
    if (Object.prototype.hasOwnProperty.call(stateMap, sel)) return;
    let el = null;
    try {
      el = document.querySelector(sel);
    } catch {
      el = null;
    }
    if (!el) {
      stateMap[sel] = { exists: false, hidden: false, ancestorHidden: false, display: 'none', visibility: 'hidden', opacity: '0' };
      return;
    }
    const cs = window.getComputedStyle(el);
    stateMap[sel] = {
      exists: true,
      hidden: Boolean(el.hidden),
      ancestorHidden: hasHiddenAncestor(el),
      display: cs ? cs.display : '',
      visibility: cs ? cs.visibility : '',
      opacity: cs ? cs.opacity : '1',
    };
  };
  for (const key of ['visible', 'notVisible', 'anyVisible']) {
    if (expect && Array.isArray(expect[key])) {
      for (const sel of expect[key]) addSelector(sel);
    }
  }
  if (expect && (expect.bodyClasses !== undefined || expect.htmlClasses !== undefined)) {
    stateMap.__body__ = { classList: document.body ? Array.from(document.body.classList) : [] };
    stateMap.__html__ = { classList: document.documentElement ? Array.from(document.documentElement.classList) : [] };
  }

  const failed = [];
  const shown = (sel) => isShown(stateMap[sel]);
  if (!expect || typeof expect !== 'object') {
    failed.push('expect-missing');
  } else {
    if (expect.visible !== undefined) {
      if (!Array.isArray(expect.visible)) failed.push('visible:invalid');
      else for (const sel of expect.visible) if (!shown(sel)) failed.push(sel);
    }
    if (expect.notVisible !== undefined) {
      if (!Array.isArray(expect.notVisible)) failed.push('notVisible:invalid');
      else for (const sel of expect.notVisible) if (shown(sel)) failed.push(sel);
    }
    if (expect.anyVisible !== undefined) {
      const list = Array.isArray(expect.anyVisible) ? expect.anyVisible : [];
      if (!Array.isArray(expect.anyVisible) || list.length === 0 || !list.some((sel) => shown(sel))) {
        failed.push(`anyVisible(${list.join(',')})`);
      }
    }
    if (expect.bodyClasses !== undefined) {
      const classes = stateMap.__body__ ? stateMap.__body__.classList : [];
      if (!Array.isArray(expect.bodyClasses)) failed.push('bodyClasses:invalid');
      else for (const cls of expect.bodyClasses) if (!classes.includes(cls)) failed.push(`body.${cls}`);
    }
    if (expect.htmlClasses !== undefined) {
      const classes = stateMap.__html__ ? stateMap.__html__.classList : [];
      if (!Array.isArray(expect.htmlClasses)) failed.push('htmlClasses:invalid');
      else for (const cls of expect.htmlClasses) if (!classes.includes(cls)) failed.push(`html.${cls}`);
    }
  }
  const ok = failed.length === 0;
  if (data.forWait === true) return ok;
  return { ok, failed };
}

const FLOW_CASES_RAW = {
  'metro-dash': {
    label: '主菜单→点击开始奔跑→进入奔跑态',
    steps: [
      { selector: '#start-btn', waitSelector: '#start-btn', enabled: true, text: '开始奔跑' },
    ],
    expect: {
      notVisible: ['#start-overlay'],
      bodyClasses: ['state-running'],
    },
    expectText: '暂停',
  },
  'fruit-ninja': {
    label: '主菜单→点击开始切水果→HUD 显示并进入 is-playing',
    steps: [
      { selector: '#start-btn', waitSelector: '#start-btn', text: '开始游戏' },
    ],
    expect: {
      notVisible: ['#screen-start'],
      visible: ['#hud'],
      bodyClasses: ['is-playing'],
    },
    expectText: '暂停',
  },
  'flippy-knife': {
    label: '主菜单→点击开始→菜单隐藏且 HUD 可见',
    steps: [
      { selector: '#start-btn', waitSelector: '#screen-start', text: '开始游戏' },
    ],
    expect: {
      notVisible: ['#screen-start'],
      visible: ['#hud'],
    },
    expectText: '暂停',
  },
  'crossy-road': {
    label: '首访教程→点击教程开始→进入过马路 playing 态',
    steps: [
      { selector: '#tutorial-start', waitSelector: '#tutorial-start', text: '开始过马路' },
    ],
    expect: {
      notVisible: ['#tutorial', '#menu'],
      bodyClasses: ['state-playing'],
    },
    expectText: '开始过马路',
    _air1Note: '教程开始按钮文案以运行时为准；expectText 与点击文案相同不可区分新旧屏——AIR1 flow 判定额外要求点击后 renderedText 集合变化（见 runAir1GameFlow），文案探针仅作辅助证据',
  },
  'sheep-sheep': {
    label: '主菜单→点击开始→可选教程确认→进入牌局 HUD',
    steps: [
      { selector: '#start-btn', waitSelector: '#start-btn', text: '开始游戏' },
      { selector: '#tutorial-start', waitSelector: '#tutorial-start', optional: true, text: '教程开始' },
    ],
    expect: {
      notVisible: ['#menu', '#tutorial'],
      anyVisible: ['#hud', '#play-ui'],
    },
    expectText: '暂停',
  },
  'boxhead': {
    label: '主菜单→Play→Play 子页开始按钮→进入战斗 HUD',
    steps: [
      { selector: '#scr-title [data-act="play"]', waitSelector: '#scr-title [data-act="play"]', text: '开始游戏' },
      { selector: '#scr-play #start-btn', waitSelector: '#scr-play #start-btn', text: '开始游戏' },
    ],
    expect: {
      notVisible: ['#menu'],
      visible: ['#hud'],
      htmlClasses: ['in-game'],
    },
    expectText: '暂停',
  },
  'brick-breaker': {
    label: '标题页→战役模式→第一关卡片→进入关卡 HUD',
    steps: [
      { selector: '#btn-campaign', waitSelector: '#btn-campaign', text: '战役模式' },
      { selector: '#level-grid .level-card:nth-child(1)', waitSelector: '#level-grid .level-card:nth-child(1)', text: '第一关' },
    ],
    expect: {
      notVisible: ['#screen-title'],
      visible: ['#hud'],
    },
    expectText: '暂停',
  },
  'clash-royale': {
    label: '标题页→对战入口→开始战斗→进入战斗场景',
    steps: [
      { selector: '#screen-title [data-action="play"]', waitSelector: '#screen-title', text: '开始游戏' },
      { selector: '#start-battle', waitSelector: '#start-battle', text: '开始战斗' },
    ],
    expect: {
      visible: ['#screen-battle'],
      notVisible: ['#screen-title'],
    },
    expectText: '开始战斗',
  },
  'random-dice': {
    label: '主菜单→开始对战→普通难度→进入对局 HUD',
    steps: [
      { selector: '.screen.menu .menu-nav button.btn.primary.big', waitSelector: '.screen.menu .menu-nav button.btn.primary.big', text: '开始对战' },
      { selector: '.diff-card.normal button.btn.primary', waitSelector: '.diff-card.normal button.btn.primary', text: '普通' },
    ],
    expect: {
      notVisible: ['.screen.menu', '.screen.difficulty'],
      visible: ['.hud'],
    },
    expectText: '暂停',
  },
};

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export const FLOW_CASES = deepFreeze(FLOW_CASES_RAW);
export const FLOW_GAME_IDS = Object.freeze(Object.keys(FLOW_CASES));
