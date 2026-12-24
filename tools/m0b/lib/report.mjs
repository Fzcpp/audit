import { DEFAULT_PROBE_CONFIG, PROBE_VERSION } from './probe-inject.mjs';
import {
  attributeRuntime,
  buildM0aIndex,
  serializeM0aIndex,
  MATCH_TIERS,
} from './shape-attribution.mjs';
import {
  classifyRuntime,
  recomputeTierSummary,
  validateTierConservation,
  TIER_RULES_VERSION,
} from './classify.mjs';

export const REPORT_SCHEMA_VERSION = 'm0b-runtime-report/1';
export const REPORT_VERSION = 'm0b-report/1';

function roundTo(n, digits) {
  if (!Number.isFinite(Number(n))) return 0;
  const p = 10 ** digits;
  return Math.round(Number(n) * p) / p;
}

export function fmtPct(ratio, digits = 2) {
  const r = Number(ratio);
  if (!Number.isFinite(r)) return '0.00%';
  return `${(r * 100).toFixed(digits)}%`;
}

export function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return String(Math.round(v * 1000) / 1000);
}

function asInt(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.trunc(v);
}

export function summarizeRafBuckets(buckets) {
  const list = Array.isArray(buckets) ? buckets.filter((b) => b && typeof b === 'object') : [];
  const fields = ['addedNodes', 'removedNodes', 'addedElements', 'removedElements', 'addedTexts', 'removedTexts', 'attrMutations', 'charDataMutations', 'markupWrites'];
  const sum = {};
  const max = {};
  for (const f of fields) {
    sum[f] = 0;
    max[f] = 0;
  }
  for (const b of list) {
    for (const f of fields) {
      const v = asInt(b[f]);
      sum[f] += v;
      if (v > max[f]) max[f] = v;
    }
  }
  return { bucketCount: list.length, fields: fields.slice(), sum, max };
}

export function summarizeSnapshotLight(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const counters = s.counters && typeof s.counters === 'object' ? s.counters : {};
  const ctr = (group, field) => asInt(counters[group] && counters[group][field]);
  const tc = s.textContent && typeof s.textContent === 'object' ? s.textContent : {};
  const cl = s.classList && typeof s.classList === 'object' ? s.classList : {};
  const st = s.styleSetProperty && typeof s.styleSetProperty === 'object' ? s.styleSetProperty : {};
  const sa = s.setAttribute && typeof s.setAttribute === 'object' ? s.setAttribute : {};
  const ra = s.removeAttribute && typeof s.removeAttribute === 'object' ? s.removeAttribute : {};
  const mu = s.mutations && typeof s.mutations === 'object' ? s.mutations : {};
  const attrNames = mu.attributeNames && typeof mu.attributeNames === 'object' ? mu.attributeNames : {};
  const classMethods = {};
  let clCalls = 0;
  let clChanged = 0;
  for (const m of ['add', 'remove', 'toggle', 'replace']) {
    const calls = asInt(cl[m] && cl[m].calls);
    const changed = asInt(cl[m] && cl[m].changed);
    classMethods[m] = { calls, changed };
    clCalls += calls;
    clChanged += changed;
  }
  const byProp = st.byProp && typeof st.byProp === 'object' ? st.byProp : {};
  let customPropCalls = 0;
  let customPropChanged = 0;
  for (const prop of Object.keys(byProp)) {
    if (prop.startsWith('--')) {
      customPropCalls += asInt(byProp[prop].calls);
      customPropChanged += asInt(byProp[prop].changed);
    }
  }
  const pEntry = byProp['--p'] || { calls: 0, changed: 0 };
  return {
    counters: {
      innerHTML: { calls: ctr('innerHTML', 'calls'), changed: ctr('innerHTML', 'changed'), empty: ctr('innerHTML', 'empty'), truncated: ctr('innerHTML', 'truncated') },
      insertAdjacentHTML: { calls: ctr('insertAdjacentHTML', 'calls'), changed: ctr('insertAdjacentHTML', 'changed') },
      createElementCalls: ctr('createElement', 'calls'),
      createElementNSCalls: ctr('createElementNS', 'calls'),
      appendChild: { calls: ctr('appendChild', 'calls'), changed: ctr('appendChild', 'changed') },
      insertBefore: { calls: ctr('insertBefore', 'calls'), changed: ctr('insertBefore', 'changed') },
      removeChild: { calls: ctr('removeChild', 'calls'), changed: ctr('removeChild', 'changed') },
      replaceChildren: { calls: ctr('replaceChildren', 'calls'), changed: ctr('replaceChildren', 'changed') },
      textContent: { calls: asInt(tc.calls), changed: asInt(tc.changed), unchanged: asInt(tc.unchanged) },
      classList: { calls: clCalls, changed: clChanged, byMethod: classMethods },
      styleSetProperty: {
        calls: asInt(st.calls),
        changed: asInt(st.changed),
        unchanged: asInt(st.unchanged),
        customPropertyCalls: customPropCalls,
        customPropertyChanged: customPropChanged,
        pCalls: asInt(pEntry.calls),
        pChanged: asInt(pEntry.changed),
      },
      setAttribute: { calls: asInt(sa.calls), changed: asInt(sa.changed), unchanged: asInt(sa.unchanged) },
      removeAttribute: { calls: asInt(ra.calls), changed: asInt(ra.changed), unchanged: asInt(ra.unchanged) },
      mutations: {
        records: asInt(mu.records),
        addedNodes: asInt(mu.addedNodes),
        removedNodes: asInt(mu.removedNodes),
        addedElements: asInt(mu.addedElements),
        removedElements: asInt(mu.removedElements),
        addedTexts: asInt(mu.addedTexts),
        removedTexts: asInt(mu.removedTexts),
        attrMutations: asInt(mu.attrMutations),
        charDataMutations: asInt(mu.charDataMutations),
        hiddenAttrMutations: asInt(attrNames.hidden),
        styleAttrMutations: asInt(attrNames.style),
        classAttrMutations: asInt(attrNames.class),
        dataAttrMutations: Object.keys(attrNames).filter((k) => k.startsWith('data-')).reduce((acc, k) => acc + asInt(attrNames[k]), 0),
        rafBuckets: asInt(mu.bucketPushed),
      },
    },
  };
}

export function deltaSnapshotLight(before, after) {
  if (!before || !after) return null;
  const a = summarizeSnapshotLight(after);
  const b = summarizeSnapshotLight(before);
  function diff(x, y) {
    if (typeof x === 'number' && typeof y === 'number') return Math.max(0, y - x);
    if (x && y && typeof x === 'object' && typeof y === 'object') {
      const out = {};
      for (const k of Object.keys(y)) {
        if (k === '_unused') continue;
        if (typeof y[k] === 'number') out[k] = Math.max(0, y[k] - (Number(x[k]) || 0));
        else if (y[k] && typeof y[k] === 'object') out[k] = diff(x[k], y[k]);
      }
      return out;
    }
    return y;
  }
  return { counters: diff(b.counters, a.counters) };
}

function findNonFinite(value, path = '$', out = []) {
  if (out.length >= 50) return out;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) out.push(path);
    return out;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) findNonFinite(value[i], `${path}[${i}]`, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) findNonFinite(value[key], `${path}.${key}`, out);
  }
  return out;
}

function deriveKnownFlowEvidence(gameId, steps, initialSnapshotLight) {
  const byName = new Map((steps || []).map((s) => [s.name, s]));
  const deltaOf = (name) => {
    const step = byName.get(name);
    return step && step.delta ? step.delta.counters : null;
  };
  const stepOf = (name) => byName.get(name) || null;
  const sumDeltas = (names) => {
    const acc = {
      innerHTMLCalls: 0, innerHTMLChanged: 0, createElementCalls: 0, appendChildCalls: 0,
      textContentCalls: 0, textContentChanged: 0, classListCalls: 0, classListChanged: 0,
      hiddenAttrMutations: 0, attrMutations: 0, addedElements: 0,
    };
    let any = false;
    for (const name of names) {
      const d = deltaOf(name);
      if (!d) continue;
      any = true;
      acc.innerHTMLCalls += Number(d.innerHTML && d.innerHTML.calls) || 0;
      acc.innerHTMLChanged += Number(d.innerHTML && d.innerHTML.changed) || 0;
      acc.createElementCalls += Number(d.createElementCalls) || 0;
      acc.appendChildCalls += Number(d.appendChild && d.appendChild.calls) || 0;
      acc.textContentCalls += Number(d.textContent && d.textContent.calls) || 0;
      acc.textContentChanged += Number(d.textContent && d.textContent.changed) || 0;
      acc.classListCalls += Number(d.classList && d.classList.calls) || 0;
      acc.classListChanged += Number(d.classList && d.classList.changed) || 0;
      acc.hiddenAttrMutations += Number(d.mutations && d.mutations.hiddenAttrMutations) || 0;
      acc.attrMutations += Number(d.mutations && d.mutations.attrMutations) || 0;
      acc.addedElements += Number(d.mutations && d.mutations.addedElements) || 0;
    }
    return any ? acc : null;
  };

  if (gameId === 'clash-royale') {
    const openDelta = deltaOf('open-deck');
    const openStep = stepOf('open-deck');
    const battleDelta = deltaOf('battle-steady-sample');
    const battleStep = stepOf('battle-steady-sample');
    const pauseDelta = deltaOf('battle-pause');
    const inferredFrames = battleDelta && battleDelta.styleSetProperty && battleDelta.styleSetProperty.pCalls >= 10
      ? Math.round(battleDelta.styleSetProperty.pCalls / 10)
      : null;
    const perFrame = (getter) => (inferredFrames && inferredFrames > 0 ? roundTo(getter(battleDelta) / inferredFrames, 3) : null);
    return [
      {
        id: 'open-deck-double-render',
        evidenceTag: '【代码实证】源码调用路径 + 【实测】探针计数（同一流程内）',
        sourceRefs: ['games/clash-royale/src/main.ts:242-245', 'games/clash-royale/src/main.ts:218-230'],
        expected: 'openDeck() 先直接调用 renderDeck()，随后 showScreen("deck") 再次调用 renderDeck()；同一次进入卡组会重复写入 deckSlots/cardCollection/presetList/cardDetail/titleDeckPreview 及卡牌子 innerHTML 两轮',
        step: 'open-deck',
        stepOk: openStep ? openStep.ok : false,
        measured: openDelta
          ? {
              innerHTMLCalls: openDelta.innerHTML.calls,
              innerHTMLChanged: openDelta.innerHTML.changed,
              innerHTMLEmpty: openDelta.innerHTML.empty,
              createElementCalls: openDelta.createElementCalls,
              appendChildCalls: openDelta.appendChild.calls,
              textContentCalls: openDelta.textContent.calls,
              textContentChanged: openDelta.textContent.changed,
            }
          : null,
      },
      {
        id: 'battle-hud-per-frame',
        evidenceTag: '【代码实证】源码每帧路径 + 【实测】探针计数（battle-steady-sample 段）',
        sourceRefs: ['games/clash-royale/src/main.ts:583-616', 'games/clash-royale/src/main.ts:497-533', 'games/clash-royale/src/main.ts:972-980'],
        expected: 'updateHud() 每帧写 #timer/#elixir-rate/#phase-label/#elixir-count 文本（4 次 textContent）；#elixir-bar 的 10 个 <i> 各写一次 style.setProperty("--p", ...)（10 次）；updateHand() 在签名未变时对 4 张手牌各做 is-disabled/is-selected 两个 classList.toggle（8 次），updateHud() 另对 battleClock 做 1 次 toggle("urgent")（合计 9 次 classList.toggle）；countdown 文本只在倒计时阶段写，稳态常规/加时阶段不写',
        step: 'battle-steady-sample',
        stepOk: battleStep ? battleStep.ok : false,
        stepDurationMs: battleStep ? battleStep.durationMs : null,
        measured: battleDelta
          ? {
              textContentCalls: battleDelta.textContent.calls,
              textContentChanged: battleDelta.textContent.changed,
              pCalls: battleDelta.styleSetProperty.pCalls,
              pChanged: battleDelta.styleSetProperty.pChanged,
              customPropertyCalls: battleDelta.styleSetProperty.customPropertyCalls,
              classListCalls: battleDelta.classList.calls,
              classListChanged: battleDelta.classList.changed,
              probeFlushBuckets: battleDelta.mutations.rafBuckets,
              inferredGameFramesFromTenPWrites: inferredFrames,
              textContentPerInferredFrame: perFrame((d) => d.textContent.calls),
              pPerInferredFrame: perFrame((d) => d.styleSetProperty.pCalls),
              classListPerInferredFrame: perFrame((d) => d.classList.calls),
              pPerSecond: battleStep && battleStep.durationMs > 0 ? roundTo(battleDelta.styleSetProperty.pCalls / (battleStep.durationMs / 1000), 2) : null,
              textContentPerSecond: battleStep && battleStep.durationMs > 0 ? roundTo(battleDelta.textContent.calls / (battleStep.durationMs / 1000), 2) : null,
            }
          : null,
      },
      {
        id: 'battle-pause-toggle',
        evidenceTag: '【代码实证】源码暂停路径 + 【实测】探针计数',
        sourceRefs: ['games/clash-royale/src/main.ts:475-486', 'games/clash-royale/src/main.ts:847-850'],
        expected: '点击 #pause-btn 置 pauseModal.hidden=false（hidden 属性变化）；#resume-btn 置 hidden=true',
        step: 'battle-pause',
        stepOk: stepOf('battle-pause') ? stepOf('battle-pause').ok : false,
        measured: pauseDelta ? { hiddenAttrMutations: pauseDelta.mutations.hiddenAttrMutations, textContentCalls: pauseDelta.textContent.calls } : null,
      },
    ];
  }

  if (gameId === 'boxhead') {
    const initCtr = initialSnapshotLight && initialSnapshotLight.counters ? initialSnapshotLight.counters : null;
    const gameDelta = deltaOf('in-game-sample');
    const gameStep = stepOf('in-game-sample');
    const modalSum = sumDeltas(['open-help-modal', 'open-settings-modal', 'settings-tab-game', 'open-scores-modal']);
    return [
      {
        id: 'menu-dom-build',
        evidenceTag: '【代码实证】源码菜单构建 + 【实测】探针计数（页面加载完成后、首个交互步骤前的累计）',
        sourceRefs: ['games/boxhead/ui/menu.js:30-33', 'games/boxhead/ui/menu.js:69-110', 'games/boxhead/ui/core.js:14-19'],
        expected: 'menu.js 初始化用 innerHTML 填图标与 Logo；buildChars()/buildMaps() 用 BH.el(button, cls, html) + appendChild/insertBefore 填角色卡与地图卡；BH.seg 传入纯文本 HTML 走 text-only innerHTML；角色立绘与地图缩略图由 window.__bh 立绘/缩略图 offscreen 渲染后写 img.src',
        step: 'pre-flow:initialSnapshotLight',
        stepOk: Boolean(initCtr),
        measured: initCtr
          ? {
              innerHTMLCalls: initCtr.innerHTML.calls,
              innerHTMLChanged: initCtr.innerHTML.changed,
              createElementCalls: initCtr.createElementCalls,
              appendChildCalls: initCtr.appendChild.calls,
              textContentCalls: initCtr.textContent.calls,
              addedElements: initCtr.mutations.addedElements,
            }
          : null,
      },
      {
        id: 'settings-scores-modals',
        evidenceTag: '【代码实证】源码弹层栈 + 【实测】探针计数（open-help/settings/tab/scores 步骤增量之和）',
        sourceRefs: ['games/boxhead/ui/core.js:374-398', 'games/boxhead/ui/core.js:239-242', 'games/boxhead/ui/menu.js:284-315', 'games/boxhead/ui/core.js:196-237'],
        expected: '打开设置/排行榜/帮助弹层切换 #m-settings / #m-scores / #m-help 的 hidden 属性（BH.modal.open/close）；设置弹层 renderSettings() 重建 #set-body（BH.el/appendChild/BH.seg text-only innerHTML）；排行榜 renderScores() 按行 BH.el("tr"/"td") + textContent（当前无记录时仅清空 #score-rows 并显示空态）；帮助弹层为静态 HTML',
        step: 'open-help-modal+open-settings-modal+settings-tab-game+open-scores-modal',
        stepOk: Boolean(modalSum),
        measured: modalSum
          ? {
              innerHTMLCalls: modalSum.innerHTMLCalls,
              createElementCalls: modalSum.createElementCalls,
              appendChildCalls: modalSum.appendChildCalls,
              textContentCalls: modalSum.textContentCalls,
              hiddenAttrMutations: modalSum.hiddenAttrMutations,
              attrMutations: modalSum.attrMutations,
            }
          : null,
      },
      {
        id: 'in-game-hud-and-pointer',
        evidenceTag: '【代码实证】源码 HUD/输入路径 + 【实测】探针计数',
        sourceRefs: ['games/boxhead/ui/hud.js:40-44', 'games/boxhead/ui/hud.js:59-110', 'games/boxhead/ui/hud.js:129-161', 'games/boxhead/ui/hud.js:379-405', 'games/boxhead/ui/hud.js:408-410'],
        expected: 'HUD 每 rAF 读 getHud() 并用 set() 仅值变化时写 textContent（#h-score/#h-kills/#h-time/#h-wave/#h-zombies/#h-p1-hp/#h-p1-ammo 等）；pointermove 每事件写 el.cross.style.transform（命名属性写入，MutationObserver 记为 style 属性变更）；武器槽变化时重建 #h-slots.innerHTML 并写 span.a 文本',
        step: 'in-game-sample',
        stepOk: gameStep ? gameStep.ok : false,
        stepDurationMs: gameStep ? gameStep.durationMs : null,
        measured: gameDelta
          ? {
              textContentCalls: gameDelta.textContent.calls,
              textContentChanged: gameDelta.textContent.changed,
              classListCalls: gameDelta.classList.calls,
              classListChanged: gameDelta.classList.changed,
              styleAttributeMutations: gameDelta.mutations.styleAttrMutations,
              hiddenAttrMutations: gameDelta.mutations.hiddenAttrMutations,
              probeFlushBuckets: gameDelta.mutations.rafBuckets,
              textContentPerSecond: gameStep && gameStep.durationMs > 0 ? roundTo(gameDelta.textContent.calls / (gameStep.durationMs / 1000), 2) : null,
              styleAttrPerSecond: gameStep && gameStep.durationMs > 0 ? roundTo(gameDelta.mutations.styleAttrMutations / (gameStep.durationMs / 1000), 2) : null,
            }
          : null,
      },
    ];
  }

  return [];
}

export function buildRuntimeGameReport(options = {}) {
  const capture = options.capture;
  if (!capture || typeof capture !== 'object') throw new Error('buildRuntimeGameReport requires capture');
  const gameId = capture.gameId;
  if (!gameId) throw new Error('capture.gameId is required');
  const m0aResults = options.m0aResults;
  const index = buildM0aIndex(m0aResults, gameId);
  const finalSnapshot = capture.finalSnapshot;
  if (!finalSnapshot || typeof finalSnapshot !== 'object') throw new Error('capture.finalSnapshot is required');
  const generatedAt = options.generatedAt || '2026-12-24';

  const attribution = attributeRuntime(finalSnapshot, index, {
    runtimeCaptureMeta: {
      source: 'runtimeCapture.markupSamples',
      ringCapacity: finalSnapshot.ring ? finalSnapshot.ring.capacity : null,
      ringPushed: finalSnapshot.ring ? finalSnapshot.ring.pushed : null,
      ringOverwritten: finalSnapshot.ring ? finalSnapshot.ring.overwritten : null,
      textOmitted: finalSnapshot.ring ? finalSnapshot.ring.textOmitted : null,
    },
  });
  const tierEstimate = classifyRuntime({ gameId, snapshot: finalSnapshot, attribution });

  const ring = finalSnapshot.ring && typeof finalSnapshot.ring === 'object' ? finalSnapshot.ring : {};
  const mutations = finalSnapshot.mutations && typeof finalSnapshot.mutations === 'object' ? finalSnapshot.mutations : {};
  const rafBuckets = Array.isArray(mutations.rafBuckets) ? mutations.rafBuckets : (Array.isArray(mutations.buckets) ? mutations.buckets : []);

  const steps = (capture.steps || []).map((s) => ({
    name: String(s.name),
    ok: Boolean(s.ok),
    detail: s.detail === undefined ? null : s.detail,
    startedAt: s.startedAt || null,
    durationMs: s.durationMs === undefined ? null : s.durationMs,
    delta: s.delta || null,
  }));

  const runtimeCapture = {
    meta: finalSnapshot.meta || null,
    install: finalSnapshot.install || null,
    counters: finalSnapshot.counters || {},
    textContent: finalSnapshot.textContent || {},
    classList: finalSnapshot.classList || {},
    styleSetProperty: finalSnapshot.styleSetProperty || {},
    setAttribute: finalSnapshot.setAttribute || {},
    removeAttribute: finalSnapshot.removeAttribute || {},
    mutations: {
      records: asInt(mutations.records),
      addedNodes: asInt(mutations.addedNodes),
      removedNodes: asInt(mutations.removedNodes),
      addedElements: asInt(mutations.addedElements),
      removedElements: asInt(mutations.removedElements),
      addedTexts: asInt(mutations.addedTexts),
      removedTexts: asInt(mutations.removedTexts),
      attrMutations: asInt(mutations.attrMutations),
      charDataMutations: asInt(mutations.charDataMutations),
      attributeNames: mutations.attributeNames && typeof mutations.attributeNames === 'object' ? mutations.attributeNames : {},
      attrNameOverflow: asInt(mutations.attrNameOverflow),
      bucketPushed: asInt(mutations.bucketPushed === undefined ? mutations.bucketPushed : mutations.bucketPushed),
      bucketOverwritten: asInt(mutations.bucketOverwritten),
      rafBuckets,
      rafBucketSummary: summarizeRafBuckets(rafBuckets),
    },
    marks: Array.isArray(finalSnapshot.marks) ? finalSnapshot.marks : [],
    initialSnapshotLight: capture.initialSnapshotLight && typeof capture.initialSnapshotLight === 'object'
      ? capture.initialSnapshotLight
      : null,
    ring: {
      capacity: asInt(ring.capacity),
      pushed: asInt(ring.pushed),
      size: asInt(ring.size),
      overwritten: asInt(ring.overwritten),
      textCharsUsed: asInt(ring.textCharsUsed),
      textOmitted: asInt(ring.textOmitted),
    },
    markupSamples: Array.isArray(ring.records)
      ? ring.records.filter((rec) => rec && (rec.kind === 'innerHTML' || rec.kind === 'insertAdjacentHTML'))
      : [],
  };
  if (runtimeCapture.mutations.bucketPushed === 0 && rafBuckets.length > 0) {
    runtimeCapture.mutations.bucketPushed = rafBuckets.length;
  }

  const knownFlowEvidence = deriveKnownFlowEvidence(gameId, steps, capture.initialSnapshotLight || null);
  const markupSamplesCount = runtimeCapture.markupSamples.length;
  const expectedMarkupCalls = asInt(runtimeCapture.counters.innerHTML && runtimeCapture.counters.innerHTML.calls)
    + asInt(runtimeCapture.counters.insertAdjacentHTML && runtimeCapture.counters.insertAdjacentHTML.calls);

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt,
    game: gameId,
    samplingScope: {
      ...(capture.samplingScope || {}),
      timingClaim: 'none',
      disclaimer: [
        '本文件只记录原版站点构建上的运行时 DOM 写入采样与 M0a 模板覆盖复核，不是计时 benchmark。',
        '未测 frameMs / FPS / GPU 时延，不含 windowValid 计时窗口，也不构成 M1/M2 性能达标结论。',
        '所有 L1/L2/L3 档位归类均为【估算】，不能替代 M1 mountIR 原型实测或 M2 opt-in 行为对拍。',
      ],
    },
    page: {
      relativeUrl: capture.pageUrlRelative || null,
      sitePath: capture.sitePathRelative || null,
      entry: capture.entry || null,
      viewport: capture.env && capture.env.viewport ? capture.env.viewport : null,
      devicePixelRatio: capture.env ? capture.env.devicePixelRatio : null,
    },
    slot: options.slot || null,
    environment: capture.env || null,
    probe: {
      name: 'm0b runtime DOM sampling probe (page.addInitScript)',
      version: PROBE_VERSION,
      config: finalSnapshot.config || { ...DEFAULT_PROBE_CONFIG },
    },
    steps,
    errors: {
      pageErrors: capture.pageErrors || { count: 0, samples: [] },
      consoleErrors: capture.consoleErrors || { count: 0, samples: [] },
    },
    runtimeCapture,
    m0aReference: serializeM0aIndex(index),
    attribution,
    tierEstimate,
    knownFlowEvidence,
  };

  const tierProblems = validateTierConservation(tierEstimate);
  const parsedTierWrites = MATCH_TIERS.filter((t) => t !== 'unmatched')
    .reduce((acc, t) => acc + asInt(attribution.tierCounts[t].writes), 0) + asInt(attribution.tierCounts.unmatched.writes);
  const parsedTierNodes = MATCH_TIERS.reduce((acc, t) => acc + asInt(attribution.tierCounts[t].nodes), 0);
  report.consistency = {
    ringCapturedAllMarkupCalls: Boolean(attribution.ringCoverage.capturedAllMarkupCalls),
    markupSamplesCount,
    expectedMarkupCalls,
    markupSamplesMatchCounterCalls: markupSamplesCount === expectedMarkupCalls,
    attributionParsedWrites: asInt(attribution.totals.parseableWrites),
    attributionTierWritesSum: parsedTierWrites,
    attributionTierWritesConserved: parsedTierWrites === asInt(attribution.totals.parseableWrites),
    attributionParsedNodes: asInt(attribution.totals.parsedElementNodes),
    attributionTierNodesSum: parsedTierNodes,
    attributionTierNodesConserved: parsedTierNodes === asInt(attribution.totals.parsedElementNodes),
    tierCallsConserved: Boolean(tierEstimate.conservation.callsConserved),
    tierChangedConserved: Boolean(tierEstimate.conservation.changedConserved),
    tierProblems,
    probeWrapErrors: (finalSnapshot.install && Array.isArray(finalSnapshot.install.wrapErrors)) ? finalSnapshot.install.wrapErrors : [],
    observerActive: Boolean(finalSnapshot.install && finalSnapshot.install.observerActive),
    pageErrorCount: asInt(capture.pageErrors && capture.pageErrors.count),
    consoleErrorCount: asInt(capture.consoleErrors && capture.consoleErrors.count),
    nonFinitePaths: [],
    dataQualityOk: true,
  };
  const nonFinitePaths = findNonFinite(report);
  report.consistency.nonFinitePaths = nonFinitePaths;
  report.consistency.dataQualityOk = nonFinitePaths.length === 0
    && tierProblems.length === 0
    && report.consistency.attributionTierWritesConserved
    && report.consistency.attributionTierNodesConserved
    && report.consistency.tierCallsConserved
    && report.consistency.tierChangedConserved;

  return report;
}

export function recomputeAttributionFromReport(report, m0aResults) {
  const index = buildM0aIndex(m0aResults, report.game);
  const ring = report.runtimeCapture.ring;
  const snapshot = {
    counters: report.runtimeCapture.counters,
    ring: {
      capacity: ring.capacity,
      pushed: ring.pushed,
      size: ring.size,
      overwritten: ring.overwritten,
      textCharsUsed: ring.textCharsUsed,
      textOmitted: ring.textOmitted,
      records: report.runtimeCapture.markupSamples,
    },
  };
  return attributeRuntime(snapshot, index, {
    runtimeCaptureMeta: {
      source: 'runtimeCapture.markupSamples',
      ringCapacity: ring.capacity,
      ringPushed: ring.pushed,
      ringOverwritten: ring.overwritten,
      textOmitted: ring.textOmitted,
    },
  });
}

export { recomputeTierSummary };

function escCell(text) {
  return String(text == null ? '' : text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function shortText(text, max = 96) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function stepDetailSummary(step) {
  if (!step.detail) return '';
  try {
    return shortText(JSON.stringify(step.detail), 150);
  } catch {
    return shortText(String(step.detail), 150);
  }
}

function renderDeltaSummary(step) {
  const d = step.delta && step.delta.counters ? step.delta.counters : null;
  if (!d) return '—';
  const parts = [];
  if (d.innerHTML.calls) parts.push(`innerHTML=${d.innerHTML.calls}`);
  if (d.insertAdjacentHTML.calls) parts.push(`adjacentHTML=${d.insertAdjacentHTML.calls}`);
  if (d.createElementCalls) parts.push(`createElement=${d.createElementCalls}`);
  if (d.appendChild.calls) parts.push(`appendChild=${d.appendChild.calls}/${d.appendChild.changed}`);
  if (d.removeChild.calls) parts.push(`removeChild=${d.removeChild.calls}`);
  if (d.replaceChildren.calls) parts.push(`replaceChildren=${d.replaceChildren.calls}`);
  if (d.textContent.calls) parts.push(`textContent=${d.textContent.calls}/${d.textContent.changed}`);
  if (d.classList.calls) parts.push(`classList=${d.classList.calls}/${d.classList.changed}`);
  if (d.styleSetProperty.calls) parts.push(`style=${d.styleSetProperty.calls}/${d.styleSetProperty.changed}(--p=${d.styleSetProperty.pCalls}/${d.styleSetProperty.pChanged})`);
  if (d.setAttribute.calls) parts.push(`setAttribute=${d.setAttribute.calls}/${d.setAttribute.changed}`);
  if (d.removeAttribute.calls) parts.push(`removeAttribute=${d.removeAttribute.calls}/${d.removeAttribute.changed}`);
  if (d.mutations.addedElements || d.mutations.removedElements) parts.push(`mutEl+${d.mutations.addedElements}/-${d.mutations.removedElements}`);
  if (d.mutations.attrMutations) parts.push(`mutAttr=${d.mutations.attrMutations}`);
  return parts.length ? parts.join('; ') : '0 writes';
}

function markdownForReport(report, slotMeta) {
  const L = [];
  const rc = report.runtimeCapture;
  const at = report.attribution;
  const te = report.tierEstimate;
  L.push(`## 游戏：\`${report.game}\``);
  L.push('');
  L.push(`- 页面相对 URL：\`${report.page.relativeUrl}\`（站点相对路径 \`${report.page.sitePath}\`，入口 \`${report.page.entry}\`）`);
  L.push(`- 环境：${report.environment.browserName} ${report.environment.browserVersion}（headless=\`${report.environment.headless}\`，executablePath=\`${report.environment.executablePath}\`，Playwright \`${report.environment.playwrightVersion}\`），viewport ${report.page.viewport.width}×${report.page.viewport.height}，DPR ${report.page.devicePixelRatio}`);
  L.push(`- GPU（WEBGL_debug_renderer_info）：${report.environment.gpu && (report.environment.gpu.vendor || report.environment.gpu.renderer) ? `\`${escCell(report.environment.gpu.vendor || '')}\` / \`${escCell(report.environment.gpu.renderer || '')}\`` : '不可读'}`);
  L.push(`- 采样时间：${report.samplingScope.startedAt || '—'} → ${report.samplingScope.finishedAt || '—'}（时长 ${fmtNum(report.samplingScope.durationMs || 0)} ms）；步骤 ${report.steps.filter((s) => s.ok).length}/${report.steps.length} PASS`);
  {
    const errs = report.errors;
    const srv = report.environment.server || {};
    const parts = [`pageerror ${fmtNum(errs.pageErrors.count)}`, `console error ${fmtNum(errs.consoleErrors.count)}`];
    if (errs.pageErrors.count > 0) parts.push(`pageerror samples: ${escCell(errs.pageErrors.samples.slice(0, 2).join(' ; '))}`);
    if (errs.consoleErrors.count > 0) parts.push(`console samples: ${escCell(errs.consoleErrors.samples.slice(0, 2).join(' ; '))}`);
    if (srv.notFound) parts.push(`server 404 ${fmtNum(srv.notFound)}（${escCell(Object.entries(srv.notFoundPaths || {}).map(([k, v]) => `${k}×${v}`).join(', '))}）`);
    if (Array.isArray(report.environment.networkErrors) && report.environment.networkErrors.length > 0) parts.push(`network >=400: ${escCell(report.environment.networkErrors.slice(0, 4).map((e) => `${e.status} ${e.url}`).join(' ; '))}`);
    L.push(`- 错误记录：${parts.join('；')}`);
  }
  L.push(`- 采样范围说明：${report.samplingScope.description || '—'}`);
  L.push('');

  L.push('### 1. 步骤执行与探针增量');
  L.push('');
  L.push('| 步骤 | 结果 | 时长 ms | 探针增量（调用/实际变化） | 细节摘要 |');
  L.push('|---|---|---:|---|---|');
  for (const step of report.steps) {
    L.push(`| \`${escCell(step.name)}\` | ${step.ok ? 'PASS' : 'FAIL'} | ${step.durationMs == null ? '—' : fmtNum(step.durationMs)} | ${escCell(renderDeltaSummary(step))} | ${escCell(stepDetailSummary(step))} |`);
  }
  L.push('');

  L.push('### 2. 运行时写入总览（页内探针计数）');
  L.push('');
  const c = rc.counters;
  const mu = rc.mutations;
  const clTotal = Object.values(rc.classList).reduce((acc, m) => acc + asInt(m && m.calls), 0);
  const clChanged = Object.values(rc.classList).reduce((acc, m) => acc + asInt(m && m.changed), 0);
  L.push('| 写入 API | 调用 total | 实际值变化 changed | 备注 |');
  L.push('|---|---:|---:|---|');
  L.push(`| \`Element.innerHTML\` setter | ${fmtNum(c.innerHTML.calls)} | ${fmtNum(c.innerHTML.changed)} | empty=${fmtNum(c.innerHTML.empty)}，truncated=${fmtNum(c.innerHTML.truncated)}，textOmitted=${fmtNum(c.innerHTML.textOmitted)}，bytes=${fmtNum(c.innerHTML.bytes)} |`);
  L.push(`| \`insertAdjacentHTML\` | ${fmtNum(c.insertAdjacentHTML.calls)} | ${fmtNum(c.insertAdjacentHTML.changed)} | — |`);
  L.push(`| \`createElement\` / \`createElementNS\` | ${fmtNum(c.createElement.calls)} / ${fmtNum(c.createElementNS.calls)} | — | top tags: ${escCell(Object.entries(c.createElement.byTag || {}).sort((a, b) => b[1].calls - a[1].calls).slice(0, 8).map(([k, v]) => `${k}×${v.calls}`).join(', ') || '—')} |`);
  L.push(`| \`appendChild\` | ${fmtNum(c.appendChild.calls)} | ${fmtNum(c.appendChild.changed)} | — |`);
  L.push(`| \`insertBefore\` | ${fmtNum(c.insertBefore.calls)} | ${fmtNum(c.insertBefore.changed)} | — |`);
  L.push(`| \`removeChild\` | ${fmtNum(c.removeChild.calls)} | ${fmtNum(c.removeChild.changed)} | — |`);
  L.push(`| \`replaceChildren\` | ${fmtNum(c.replaceChildren.calls)} | ${fmtNum(c.replaceChildren.changed)} | — |`);
  L.push(`| \`textContent\` setter | ${fmtNum(rc.textContent.calls)} | ${fmtNum(rc.textContent.changed)} | unchanged=${fmtNum(rc.textContent.unchanged)}；top targets: ${escCell(Object.entries(rc.textContent.byTarget || {}).sort((a, b) => b[1].calls - a[1].calls).slice(0, 10).map(([k, v]) => `${k} ${v.calls}/${v.changed}`).join(', ') || '—')} |`);
  L.push(`| \`classList\` add/remove/toggle/replace | ${fmtNum(clTotal)} | ${fmtNum(clChanged)} | top targets: ${escCell(Object.entries((rc.classList.toggle && rc.classList.toggle.byTarget) || {}).sort((a, b) => b[1].calls - a[1].calls).slice(0, 8).map(([k, v]) => `${k} ${v.calls}/${v.changed}`).join(', ') || '—')} |`);
  L.push(`| \`style.setProperty\` | ${fmtNum(rc.styleSetProperty.calls)} | ${fmtNum(rc.styleSetProperty.changed)} | \`--p\`: ${fmtNum((rc.styleSetProperty.byProp['--p'] || {}).calls)}/${fmtNum((rc.styleSetProperty.byProp['--p'] || {}).changed)}；byProp: ${escCell(Object.entries(rc.styleSetProperty.byProp || {}).map(([k, v]) => `${k} ${v.calls}/${v.changed}`).join(', ') || '—')} |`);
  L.push(`| \`setAttribute\` | ${fmtNum(rc.setAttribute.calls)} | ${fmtNum(rc.setAttribute.changed)} | byAttr: ${escCell(Object.entries(rc.setAttribute.byAttr || {}).sort((a, b) => b[1].calls - a[1].calls).slice(0, 10).map(([k, v]) => `${k} ${v.calls}/${v.changed}`).join(', ') || '—')} |`);
  L.push(`| \`removeAttribute\` | ${fmtNum(rc.removeAttribute.calls)} | ${fmtNum(rc.removeAttribute.changed)} | byAttr: ${escCell(Object.entries(rc.removeAttribute.byAttr || {}).map(([k, v]) => `${k} ${v.calls}/${v.changed}`).join(', ') || '—')} |`);
  L.push('');
  L.push(`MutationObserver 累计（rAF 分桶 ${fmtNum(mu.bucketPushed)} 桶，${fmtNum(mu.bucketOverwritten)} 覆写）：childList 新增节点 ${fmtNum(mu.addedNodes)}（元素 ${fmtNum(mu.addedElements)} / 文本 ${fmtNum(mu.addedTexts)}），移除节点 ${fmtNum(mu.removedNodes)}（元素 ${fmtNum(mu.removedElements)} / 文本 ${fmtNum(mu.removedTexts)}），attributes ${fmtNum(mu.attrMutations)}，characterData ${fmtNum(mu.charDataMutations)}；属性名 top：${escCell(Object.entries(mu.attributeNames || {}).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k}=${v}`).join(', ') || '—')}。`);
  L.push('');

  L.push('### 3. innerHTML / insertAdjacentHTML 运行时模板形态归因（对照 M0a）');
  L.push('');
  L.push(`- M0a 参照：\`${report.m0aReference.source}\` / \`${report.game}\`（列出模板 ${report.m0aReference.templatesListed}/${report.m0aReference.topTemplatesTotalAvailable}，component 组 ${report.m0aReference.componentGroups.length}，tag 组 ${report.m0aReference.tagGroups.length}，索引完整=\`${report.m0aReference.indexComplete}\`${report.m0aReference.warnings.length ? `，警告：${escCell(report.m0aReference.warnings.join('；'))}` : ''}）`);
  L.push(`- 探针环形缓冲：capacity=${fmtNum(rc.ring.capacity)}，pushed=${fmtNum(rc.ring.pushed)}，overwritten=${fmtNum(rc.ring.overwritten)}，textOmitted=${fmtNum(rc.ring.textOmitted)}；markup 样本 ${fmtNum(rc.markupSamples.length)} 条 vs 包装器 innerHTML+insertAdjacentHTML 调用 ${fmtNum(at.ringCoverage.totalMarkupCalls)} 条（全部保留=\`${at.ringCoverage.capturedAllMarkupCalls}\`）`);
  L.push(`- 可解析写入 ${fmtNum(at.totals.parseableWrites)}（元素节点权重 ${fmtNum(at.totals.parsedElementNodes)}）；无法解析写入 ${fmtNum(at.totals.unparseableWrites)}（占全部捕获写入 ${fmtPct(at.coverage.unparseable.writeShare)}；分项：${escCell(Object.entries(at.unparseableByReason).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(', ') || '无')}）`);
  L.push('');
  L.push('| 归因层（componentShapeKey / tagShapeKey 形态匹配） | 写入次数 | 写入占比 | 元素节点权重 | 节点权重占比 |');
  L.push('|---|---:|---:|---:|---:|');
  for (const tier of MATCH_TIERS) {
    const row = at.tierCounts[tier];
    L.push(`| \`${tier}\` | ${fmtNum(row.writes)} | ${fmtPct(row.writeShareOfCaptured)} | ${fmtNum(row.nodes)} | ${fmtPct(row.nodeShareOfParsed)} |`);
  }
  L.push('');
  L.push(`- 公式：写入占比分母 = 捕获到的 markup 写入数；节点权重占比分母 = 可解析写入的元素节点总数（\`${escCell(at.coverage.denominators.nodes)}\`）；无法解析写入按**写入数**单列，不计入节点权重分母。`);
  L.push(`- **覆盖率摘要【实测】**：精确 component 形态覆盖（exactComponent）写入 ${fmtNum(at.coverage.exactComponent.writes)}（${fmtPct(at.coverage.exactComponent.writeShare)}）/ 节点权重 ${fmtPct(at.coverage.exactComponent.nodeShare)}；含嵌套片段展开（componentMatched = exact + componentExtension）写入 ${fmtNum(at.coverage.componentMatched.writes)}（${fmtPct(at.coverage.componentMatched.writeShare)}）/ 节点权重 **${fmtPct(at.coverage.componentMatched.nodeShare)}**；含 tag-only 扩展（anyTemplateMatched）写入 ${fmtNum(at.coverage.anyTemplateMatched.writes)}（${fmtPct(at.coverage.anyTemplateMatched.writeShare)}）/ 节点权重 ${fmtPct(at.coverage.anyTemplateMatched.nodeShare)}；未匹配（unmatched）写入 ${fmtNum(at.coverage.unmatched.writes)}（${fmtPct(at.coverage.unmatched.writeShare)}）/ 节点权重 ${fmtPct(at.coverage.unmatched.nodeShare)}；无法解析写入 ${fmtNum(at.coverage.unparseable.writes)}（${fmtPct(at.coverage.unparseable.writeShare)}）。`);
  L.push('');
  L.push('运行时模板形态 Top（按节点权重）：');
  L.push('');
  L.push('| # | componentShapeSignature | 实例 | 元素数 | 节点权重 | 匹配层分布 | 命中模板/形态 | 样例目标 |');
  L.push('|---:|---|---:|---:|---:|---|---|---|');
  at.runtimeShapes.slice(0, 12).forEach((shape, i) => {
    const tiersText = Object.entries(shape.matchTierInstances || {}).map(([k, v]) => `${k}×${v}`).join(', ') || '—';
    const tplText = (shape.matchedTemplateSourceIds || []).map((e) => `${e.key}×${e.count}`).join(', ') || '未命中';
    const targets = (shape.targets || []).map((e) => `${e.key}×${e.count}`).join(', ');
    L.push(`| ${i + 1} | \`${escCell(shortText(shape.componentShapeSignature, 110))}\` | ${fmtNum(shape.instances)} | ${fmtNum(shape.elementCount)} | ${fmtNum(shape.nodes)} | ${escCell(tiersText)} | ${escCell(tplText)} | ${escCell(shortText(targets, 70))} |`);
  });
  if (at.runtimeShapes.length === 0) L.push('| — | （无解析成功的 innerHTML 写入） | 0 | 0 | 0 | — | — | — |');
  L.push('');
  L.push('M0a 模板组运行时命中（componentShapeKey 组，按命中节点权重）：');
  L.push('');
  L.push('| componentShapeKey | 模板源码位置 | M0a 骨架元素数 | M0a 静态估算节点权重（estimated / occurrence / lowerBound） | 运行时实例 | 运行时节点权重 | 命中层级 |');
  L.push('|---|---|---:|---|---:|---:|---|');
  for (const g of at.templateGroups.slice(0, 24)) {
    const via = Object.entries(g.runtimeInstancesByTier || {}).filter(([, v]) => v > 0).map(([k, v]) => `${k}×${v}`).join(', ') || '0';
    L.push(`| \`${escCell(g.componentShapeKey)}\` | ${escCell(g.templateSourceIds.join(', '))} | ${fmtNum(g.skeletonElementCount)} | ${fmtNum(g.staticWeights.estimatedNodes)} / ${fmtNum(g.staticWeights.occurrenceNodes)} / ${fmtNum(g.staticWeights.lowerBoundNodes)} | ${fmtNum(g.runtimeInstances)} | ${fmtNum(g.runtimeNodes)} | ${escCell(via)} |`);
  }
  L.push('');

  L.push('### 4. 运行时 L1 / L2 / L3 估算分类【估算】');
  L.push('');
  L.push(`规则版本 \`${TIER_RULES_VERSION}\`；按捕获到的每次 API 调用统计；\`changed\` 为探针实测值变化，合并同值短路；各层共享同一分母（全部包裹写入调用 ${fmtNum(te.totals.wrappedCalls)} 次 / 实际变化 ${fmtNum(te.totals.wrappedChanged)} 次）。`);
  L.push('');
  L.push('| 档位（估算） | 调用次数 | 调用占比 | 实际变化次数 | 变化占比 | 主要理由（调用数） |');
  L.push('|---|---:|---:|---:|---:|---|');
  for (const tier of ['L1', 'L2', 'L3']) {
    const t = te.tiers[tier];
    const reasons = Object.entries(t.byReason).sort((a, b) => b[1].calls - a[1].calls).map(([k, v]) => `${k} ${v.calls}/${v.changed}`).join(', ') || '—';
    L.push(`| ${tier}（${tier === 'L1' ? '可直写' : tier === 'L2' ? '需局部' : '需回退'}） | ${fmtNum(t.calls)} | ${fmtPct(t.shareOfCalls)} | ${fmtNum(t.changed)} | ${fmtPct(t.shareOfChanged)} | ${escCell(reasons)} |`);
  }
  L.push('');
  L.push(`守恒核对：wrappedCalls=${fmtNum(te.conservation.wrappedCalls)} = L1+L2+L3+unclassified=${fmtNum(te.conservation.classifiedCalls)}（\`${te.conservation.callsConserved}\`）；changed ${fmtNum(te.conservation.wrappedChanged)} vs ${fmtNum(te.conservation.classifiedChanged)}（\`${te.conservation.changedConserved}\`）。`);
  const obs = te.observerAddendum;
  L.push('');
  L.push(`MutationObserver 补充：\`hidden\` 属性变更 ${fmtNum(obs.hiddenAttributeMutations)}、\`class\` ${fmtNum(obs.classAttributeMutations)}、\`style\` ${fmtNum(obs.styleAttributeMutations)}、\`data-*\` ${fmtNum(obs.dataAttributeMutations)}；这些由属性反射/命名属性赋值产生，未混入上面的逐调用档位合计（见覆盖边界）。`);
  L.push('');

  if (report.knownFlowEvidence.length > 0) {
    L.push('### 5. 主流程证据对照（源码事实 + 运行时探针实测）');
    L.push('');
    for (const ev of report.knownFlowEvidence) {
      L.push(`- **${escCell(ev.id)}**（${ev.evidenceTag}；步骤 \`${ev.step}\` ${ev.stepOk ? 'PASS' : 'FAIL'}）`);
      L.push(`  - 源码依据：${ev.sourceRefs.map((r) => `\`${r}\``).join('、')}；${ev.expected}`);
      L.push(`  - 实测：\`${escCell(ev.measured ? JSON.stringify(ev.measured) : 'null')}\``);
    }
    L.push('');
  }

  L.push('### 6. 一致性与覆盖边界');
  L.push('');
  const cons = report.consistency;
  L.push(`- 自检：ringCapturedAllMarkupCalls=\`${cons.ringCapturedAllMarkupCalls}\`，markupSamples ${fmtNum(cons.markupSamplesCount)} vs 包装器计数 ${fmtNum(cons.expectedMarkupCalls)}（\`${cons.markupSamplesMatchCounterCalls}\`）；attribution 解析写入守恒=\`${cons.attributionTierWritesConserved}\`，节点守恒=\`${cons.attributionTierNodesConserved}\`；tier 守恒=\`${cons.tierCallsConserved}\`/\`${cons.tierChangedConserved}\`；tierProblems=${cons.tierProblems.length === 0 ? '[]' : escCell(cons.tierProblems.join('; '))}；probe wrapErrors=${cons.probeWrapErrors.length === 0 ? '[]' : escCell(cons.probeWrapErrors.join('; '))}；nonFinitePaths=${cons.nonFinitePaths.length === 0 ? '[]' : escCell(cons.nonFinitePaths.join(', '))}；dataQualityOk=\`${cons.dataQualityOk}\`。`);
  L.push('- 覆盖边界：');
  for (const note of report.samplingScope.caveats || []) L.push(`  - ${note}`);
  L.push('');
  return L;
}

export function buildRuntimeMarkdown(reports, meta = {}) {
  const L = [];
  L.push('# M0b 运行时 DOM 采样与 M0a 模板覆盖复核报告');
  L.push('');
  L.push(`- 生成日期：\`${meta.generatedAt || '2026-12-24'}\``);
  L.push(`- 采样对象（原版站点构建，无 typora 注入）：${reports.map((r) => `\`${r.game}\``).join('、')}`);
  L.push(`- 探针：\`${PROBE_VERSION}\`（\`page.addInitScript(installRuntimeProbe)\`，在页面脚本前注入；见 \`audit/tools/m0b/lib/probe-inject.mjs\`）`);
  L.push(`- 数据源：${reports.map((r) => `\`audit/reports/m0b/runtime-${r.game}.json\``).join('、')}；本报告所有数字均由这些 JSON 生成，可由 JSON + M0a \`audit/reports/m0a/m0a-results.json\` 复算`);
  L.push('- 采样性质：**功能运行时 DOM 写入采样与 M0a 模板覆盖复核**；不是计时 benchmark，**未测 frameMs / FPS / GPU / wallToSettled**，不含 `windowValid` 计时窗口，不构成 M1/M2 性能结论；L1/L2/L3 归类均标 **【估算】**。');
  L.push('- 纪律：仅在主仓 `.team/slots/` 创建自有 slot 锁（结束时 rename 为 `released-...`），启动前检查 `.team/chrome.lock` 不存在与活跃 slot <2；同一时段只启动一个 headless Chrome 实例；浏览器库只从只读 `typora-wt-audit/node_modules` 解析（未 `npm install`）；采样期间不运行任何计时/性能门。');
  if (meta.slot) {
    const foreignAfter = (meta.slot.activeSlotsAfterRelease || []).filter((n) => n && n !== meta.slot.lockFile);
    const foreignNote = foreignAfter.length > 0
      ? `；释放后仍存在其他活跃 slot：${foreignAfter.join(', ')}（全局 chrome.exe 计数可能包含其他 slot 的浏览器；本任务 browser.close() 已在计数前完成）`
      : '';
    L.push(`- 本次槽位记录：lockFile=\`${meta.slot.lockFile || '—'}\`，获取前活跃 slot=${meta.slot.activeSlotsBefore ? meta.slot.activeSlotsBefore.join(', ') || '0' : '—'}，创建后活跃 slot=${meta.slot.activeSlotsAfterCreate ? meta.slot.activeSlotsAfterCreate.join(', ') || '0' : '—'}，等待 ${fmtNum(meta.slot.waitedMs || 0)} ms；释放后 \`${meta.slot.releasedToBasename || '—'}\`，lockExistsAfterRelease=\`${meta.slot.lockExistsAfterRelease}\`；全局 chrome.exe 进程数 前/后 = ${meta.slot.chromeProcsBefore ?? '—'}/${meta.slot.chromeProcsAfter ?? '—'}${foreignNote}。`);
  }
  L.push('');
  L.push('> 标签约定：【代码实证】= 已打开游戏/源文件逐行核对；【实测】= 本次原版 Chrome 运行探针实测计数；【估算】= 由实测计数与 M0a 模板匹配推导的工程分类，非 IR 运行结果。');
  L.push('');
  for (const report of reports) {
    L.push(...markdownForReport(report, meta.slot));
    L.push('---');
    L.push('');
  }
  L.push('## 跨游戏结论与限制（诚实标注）');
  L.push('');
  for (const report of reports) {
    const at = report.attribution;
    L.push(`- \`${report.game}\`：捕获 markup 写入 ${fmtNum(at.totals.capturedMarkupWrites)} 条，可解析 ${fmtNum(at.totals.parseableWrites)} 条 / 节点权重 ${fmtNum(at.totals.parsedElementNodes)}；精确 component 模板节点权重覆盖率 ${fmtPct(at.coverage.exactComponent.nodeShare)}，含嵌套片段展开 ${fmtPct(at.coverage.componentMatched.nodeShare)}，未匹配节点权重 ${fmtPct(at.coverage.unmatched.nodeShare)}，无法解析写入占比 ${fmtPct(at.coverage.unparseable.writeShare)}；L1/L2/L3 估算调用占比 ${fmtPct(report.tierEstimate.tiers.L1.shareOfCalls)} / ${fmtPct(report.tierEstimate.tiers.L2.shareOfCalls)} / ${fmtPct(report.tierEstimate.tiers.L3.shareOfCalls)}（【估算】）。`);
  }
  L.push('- M0a 静态结论（4 款静态覆盖率机械 100%、组数≤50 饱和）**不等于**运行时全覆盖；本报告按运行时实际 innerHTML 串做形态归因，未匹配/无法解析部分已单列，不夸大。');
  L.push('- 局限：单次运行、单一 viewport 390×844 DPR=1、headless Chrome；采样时长短（战斗/HUD 约 10s 稳态）；未覆盖全部游戏路径（例如未跑完整 3 分钟对战/结算/重赛、boxhead 未跑完整死亡结算与多地图）；探针仅记录 ring 中的 innerHTML/insertAdjacentHTML 写入文本，`el.style.<prop> =` 命名属性赋值与 `el.hidden =` 属性反射只通过 MutationObserver 属性计数体现；`canvas.measureText`/`kernel_step`/GL 计数不在本任务探针内。');
  L.push('- 后续：M1 需要在显式 `mountIR` 原型上实测 `kernel_step=0`/`measureText=0`/单槽 ≤0.05ms 与盒/像素门，本报告的 L1/L2/L3 估算不可当作 M1 证据；M2 需同游戏源码 P0 行为对拍与满足全部 `windowValid` 条件的干净窗 A/B。');
  L.push('');
  return L.join('\n');
}
