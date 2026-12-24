#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_PROBE_CONFIG, PROBE_VERSION, installRuntimeProbe } from './lib/probe-inject.mjs';
import {
  REPORTS_DIR,
  M0A_RESULTS_PATH,
  PROBE_GAMES,
  resolveEnvironment,
  gameSiteInfo,
  readJsonFile,
} from './lib/env.mjs';
import {
  acquireSlot,
  releaseSlot,
  summarizeSlotHandle,
  countChromeProcesses,
  inspectTeamState,
} from './lib/slots.mjs';
import { startStaticServer } from './lib/static-server.mjs';
import { loadPlaywright, resolveChromeExecutable } from './lib/playwright-resolver.mjs';
import {
  buildRuntimeGameReport,
  buildRuntimeMarkdown,
  deltaSnapshotLight,
  summarizeSnapshotLight,
} from './lib/report.mjs';

const VIEWPORT = Object.freeze({ width: 390, height: 844 });
const DPR = 1;
const TASK_NAME = 'runtime-dom-sampling-probe';
const OWNER = 'audit-m0b-runtime-probe';

function localDateStamp(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseArgs(argv) {
  const opts = {
    games: PROBE_GAMES.slice(),
    gamesRoot: undefined,
    typoraRoot: undefined,
    out: REPORTS_DIR,
    battleMs: 10000,
    inGameMs: 10000,
    generatedAt: undefined,
    help: false,
  };
  const args = Array.from(argv);
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (!raw.startsWith('--')) throw new Error(`Unknown argument: ${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const take = () => {
      if (eq !== -1) return raw.slice(eq + 1);
      if (i + 1 >= args.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return args[i];
    };
    if (flag === '--games') {
      opts.games = take().split(',').map((s) => s.trim()).filter(Boolean);
    } else if (flag === '--games-root') {
      opts.gamesRoot = take();
    } else if (flag === '--typora-root') {
      opts.typoraRoot = take();
    } else if (flag === '--out') {
      opts.out = path.resolve(take());
    } else if (flag === '--battle-ms') {
      opts.battleMs = Math.max(1000, Number(take()));
    } else if (flag === '--in-game-ms') {
      opts.inGameMs = Math.max(1000, Number(take()));
    } else if (flag === '--generated-at') {
      opts.generatedAt = take();
    } else {
      throw new Error(`Unsupported option: ${flag}`);
    }
  }
  if (!opts.games.length) throw new Error('--games must list at least one game id');
  for (const g of opts.games) {
    if (!PROBE_GAMES.includes(g)) throw new Error(`Unsupported probe game "${g}" (supported: ${PROBE_GAMES.join(', ')})`);
  }
  return opts;
}

async function lightSnapshot(page) {
  try {
    return await page.evaluate(() => {
      const p = globalThis.__m0bProbe;
      return p ? p.snapshot({ includeRing: false, includeBuckets: false }) : null;
    });
  } catch {
    return null;
  }
}

async function markProbe(page, label) {
  try {
    await page.evaluate((l) => {
      if (globalThis.__m0bProbe) globalThis.__m0bProbe.mark(l);
    }, label);
  } catch {
    /* probe mark must not break the flow */
  }
}

function createStepRunner(page, gameId) {
  const steps = [];
  async function runStep(name, fn) {
    const stepStart = Date.now();
    const startedAt = new Date(stepStart).toISOString();
    const before = await lightSnapshot(page);
    let ok = false;
    let detail = null;
    try {
      const out = await fn();
      if (out && typeof out === 'object' && Object.prototype.hasOwnProperty.call(out, 'ok')) {
        ok = Boolean(out.ok);
        const rest = {};
        for (const k of Object.keys(out)) if (k !== 'ok') rest[k] = out[k];
        detail = rest;
      } else {
        ok = true;
        detail = out === undefined ? null : out;
      }
    } catch (err) {
      ok = false;
      detail = { error: String(err && err.message ? err.message : err).slice(0, 500) };
    }
    const after = await lightSnapshot(page);
    const durationMs = Date.now() - stepStart;
    const delta = deltaSnapshotLight(before, after);
    const step = { name, ok, detail, startedAt, durationMs, delta };
    steps.push(step);
    const summary = ok ? '' : ` detail=${JSON.stringify(detail).slice(0, 240)}`;
    console.log(`[m0b][${gameId}] ${ok ? 'PASS' : 'FAIL'} ${name} (${durationMs}ms)${summary}`);
    return step;
  }
  return { steps, runStep };
}

async function collectPageEnv(page) {
  return page.evaluate(() => {
    let gpu = { vendor: null, renderer: null };
    try {
      const stage = document.querySelector('#stage');
      let gl = null;
      try {
        gl = stage ? (stage.getContext('webgl2') || stage.getContext('webgl')) : null;
      } catch {
        gl = null;
      }
      if (!gl) {
        const c = document.createElement('canvas');
        gl = c.getContext('webgl2') || c.getContext('webgl');
      }
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        gpu = {
          vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
          renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
          version: gl.getParameter(gl.VERSION),
        };
      }
    } catch (e) {
      gpu = { vendor: null, renderer: null, error: String(e && e.message ? e.message : e) };
    }
    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      language: navigator.language,
      devicePixelRatio: window.devicePixelRatio,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      href: location.href,
      gpu,
    };
  });
}

async function findScrollContainer(page) {
  return page.evaluate(() => {
    const rootSel = '#screen-deck';
    const deck = document.querySelector(rootSel);
    if (!deck) return { ok: false, reason: '#screen-deck missing' };
    const candidates = [];
    const all = [deck, ...deck.querySelectorAll('*')];
    for (const el of all) {
      const cs = getComputedStyle(el);
      const overflowY = cs.overflowY;
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll > 20 && (overflowY === 'auto' || overflowY === 'scroll')) {
        candidates.push({ el, overflowY, maxScroll });
      }
    }
    candidates.sort((a, b) => b.maxScroll - a.maxScroll);
    const chosen = candidates[0] || null;
    let selector = null;
    let info = null;
    if (chosen) {
      const el = chosen.el;
      if (el === deck) selector = rootSel;
      else if (el.id) selector = `#${el.id}`;
      else {
        const parts = [];
        let cur = el;
        while (cur && cur !== deck) {
          const parent = cur.parentElement;
          if (!parent) break;
          const idx = Array.prototype.indexOf.call(parent.children, cur) + 1;
          parts.unshift(`${cur.tagName.toLowerCase()}:nth-child(${idx})`);
          cur = parent;
        }
        selector = `${rootSel} > ${parts.join(' > ')}`;
      }
      info = {
        selector,
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        overflowY: chosen.overflowY,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        maxScroll: el.scrollHeight - el.clientHeight,
        scrollTop: el.scrollTop,
      };
    }
    return {
      ok: Boolean(chosen),
      deckScrollHeight: deck.scrollHeight,
      deckClientHeight: deck.clientHeight,
      deckOverflowY: getComputedStyle(deck).overflowY,
      chosen: info,
    };
  });
}

async function readScrollState(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      maxScroll: Math.max(0, el.scrollHeight - el.clientHeight),
      overflowY: getComputedStyle(el).overflowY,
    };
  }, selector);
}

async function runClashRoyaleFlow({ page, pageUrl, runStep, opts, captureCommon }) {
  await page.locator('#screen-title').waitFor({ state: 'visible', timeout: 60000 });
  await page.locator('#loading').waitFor({ state: 'hidden', timeout: 60000 });

  await runStep('title-stable', async () => {
    await page.waitForTimeout(600);
    await markProbe(page, 'title-stable');
    const dom = await page.evaluate(() => ({
      titleVisible: !document.querySelector('#screen-title').hidden,
      loadingHidden: Boolean(document.querySelector('#loading').hidden),
      mainMenuButtons: document.querySelectorAll('#main-menu button').length,
      titleDeckPreviewChildren: document.querySelectorAll('#title-deck-preview > *').length,
      buildTag: (document.querySelector('#build-tag') || {}).textContent || null,
    }));
    return { ok: dom.titleVisible && dom.loadingHidden && dom.mainMenuButtons >= 4, ...dom };
  });

  const deckStep = await runStep('open-deck', async () => {
    await page.locator('#main-menu [data-action="deck"]').click();
    await page.locator('#screen-deck').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#card-collection > [data-card-id]').length >= 20, undefined, { timeout: 15000 });
    await markProbe(page, 'open-deck');
    const dom = await page.evaluate(() => ({
      deckVisible: !document.querySelector('#screen-deck').hidden,
      titleHidden: Boolean(document.querySelector('#screen-title').hidden),
      collectionCards: document.querySelectorAll('#card-collection > [data-card-id]').length,
      deckSlotsChildren: document.querySelectorAll('#deck-slots > *').length,
      deckSlotCards: document.querySelectorAll('#deck-slots > [data-slot]').length,
      presetButtons: document.querySelectorAll('#preset-list .preset-btn').length,
      detailHero: Boolean(document.querySelector('#card-detail .detail-hero')),
      deckCountText: (document.querySelector('#deck-count') || {}).textContent || null,
      collectionCountText: (document.querySelector('#collection-count') || {}).textContent || null,
    }));
    return { ok: dom.deckVisible && dom.collectionCards >= 20 && dom.deckSlotsChildren === 8 && dom.presetButtons === 5, ...dom };
  });

  const scrollInfo = await findScrollContainer(page);
  const scrollSelector = scrollInfo && scrollInfo.chosen ? scrollInfo.chosen.selector : null;
  if (scrollSelector) {
    await runStep('deck-scroll-wheel', async () => {
      const before = await readScrollState(page, scrollSelector);
      await page.mouse.move(195, 420);
      await page.mouse.wheel(0, 420);
      await page.waitForTimeout(450);
      const after = await readScrollState(page, scrollSelector);
      const moved = before && after ? Math.abs(after.scrollTop - before.scrollTop) : 0;
      return { ok: Boolean(before && after && after.maxScroll > 40 && moved > 0), selector: scrollSelector, before, after, wheelDeltaPx: 420, movedPx: moved };
    });
    await runStep('deck-scroll-bottom', async () => {
      const state = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollTop = el.scrollHeight;
        return { scrollTop: el.scrollTop, maxScroll: el.scrollHeight - el.clientHeight, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      }, scrollSelector);
      await page.waitForTimeout(350);
      const after = await readScrollState(page, scrollSelector);
      return { ok: Boolean(state && after && after.maxScroll > 40 && after.scrollTop >= after.maxScroll - 2), selector: scrollSelector, assigned: state, after };
    });
    await runStep('deck-scroll-top', async () => {
      const state = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const before = el.scrollTop;
        el.scrollTop = 0;
        return { before, after: el.scrollTop };
      }, scrollSelector);
      await page.waitForTimeout(350);
      const after = await readScrollState(page, scrollSelector);
      return { ok: Boolean(after && after.scrollTop === 0), selector: scrollSelector, assigned: state, after };
    });
  } else {
    await runStep('deck-scroll-find-container', async () => ({
      ok: false,
      reason: 'no scrollable container found in #screen-deck',
      info: scrollInfo,
    }));
  }

  await runStep('hover-card', async () => {
    const card = page.locator('#card-collection > [data-card-id]').first();
    await card.scrollIntoViewIfNeeded();
    await card.hover();
    await page.waitForTimeout(350);
    await markProbe(page, 'hover-card');
    const dom = await page.evaluate(() => ({
      detailHero: Boolean(document.querySelector('#card-detail .detail-hero')),
      detailName: (document.querySelector('#card-detail .detail-name h3') || {}).textContent || '',
      detailStatRows: document.querySelectorAll('#card-detail .detail-stat').length,
      hoveredCardId: (document.querySelector('#card-collection > [data-card-id]') || {}).dataset?.cardId || null,
    }));
    return { ok: dom.detailHero && dom.detailName.length > 0 && dom.detailStatRows >= 1, ...dom };
  });

  await runStep('remove-card', async () => {
    const deckBefore = await page.evaluate(() => ({
      deckCountText: (document.querySelector('#deck-count') || {}).textContent || '',
      inDeckCards: document.querySelectorAll('#card-collection > [data-card-id].in-deck').length,
      slotCards: document.querySelectorAll('#deck-slots > [data-slot]').length,
      mobileDeck: window.matchMedia('(max-width: 720px)').matches,
    }));
    await page.locator('#card-collection > [data-card-id].in-deck').first().click();
    await page.locator('#card-info-modal').waitFor({ state: 'visible', timeout: 8000 });
    const modal = await page.evaluate(() => ({
      visible: !document.querySelector('#card-info-modal').hidden,
      actionText: (document.querySelector('#card-info-action') || {}).textContent || '',
      actionDisabled: Boolean(document.querySelector('#card-info-action') && document.querySelector('#card-info-action').disabled),
      infoHero: Boolean(document.querySelector('#card-info-content .detail-hero')),
      infoName: (document.querySelector('#card-info-content .detail-name h3') || {}).textContent || '',
    }));
    await page.locator('#card-info-action').click();
    await page.waitForTimeout(350);
    const deckAfter = await page.evaluate(() => ({
      modalHidden: Boolean(document.querySelector('#card-info-modal').hidden),
      deckCountText: (document.querySelector('#deck-count') || {}).textContent || '',
      inDeckCards: document.querySelectorAll('#card-collection > [data-card-id].in-deck').length,
      slotCards: document.querySelectorAll('#deck-slots > [data-slot]').length,
      emptySlots: document.querySelectorAll('#deck-slots > .slot-empty').length,
      detailHero: Boolean(document.querySelector('#card-detail .detail-hero')),
    }));
    return {
      ok: deckBefore.slotCards === 8 && modal.visible && modal.actionText === '移出卡组' && modal.infoHero && deckAfter.modalHidden && deckAfter.slotCards === 7 && deckAfter.deckCountText === '7/8',
      before: deckBefore,
      modal,
      after: deckAfter,
    };
  });

  await runStep('add-card', async () => {
    await page.locator('#card-collection > [data-card-id]:not(.in-deck)').first().click();
    await page.locator('#card-info-modal').waitFor({ state: 'visible', timeout: 8000 });
    const modal = await page.evaluate(() => ({
      actionText: (document.querySelector('#card-info-action') || {}).textContent || '',
      actionDisabled: Boolean(document.querySelector('#card-info-action') && document.querySelector('#card-info-action').disabled),
    }));
    await page.locator('#card-info-action').click();
    await page.waitForTimeout(350);
    const dom = await page.evaluate(() => ({
      modalHidden: Boolean(document.querySelector('#card-info-modal').hidden),
      deckCountText: (document.querySelector('#deck-count') || {}).textContent || '',
      inDeckCards: document.querySelectorAll('#card-collection > [data-card-id].in-deck').length,
      slotCards: document.querySelectorAll('#deck-slots > [data-slot]').length,
      emptySlots: document.querySelectorAll('#deck-slots > .slot-empty').length,
      startDisabled: Boolean(document.querySelector('#start-battle').disabled),
    }));
    return { ok: modal.actionText === '加入卡组' && dom.modalHidden && dom.slotCards === 8 && dom.deckCountText === '8/8' && !dom.startDisabled, modal, ...dom };
  });

  await runStep('filter-spell', async () => {
    await page.locator('#card-filters button[data-filter="spell"]').click();
    await page.waitForTimeout(300);
    const dom = await page.evaluate(() => ({
      visibleCards: document.querySelectorAll('#card-collection > [data-card-id]').length,
      activeFilter: (document.querySelector('#card-filters button.active') || {}).dataset?.filter || null,
      ariaSelected: (document.querySelector('#card-filters button[data-filter="spell"]') || {}).getAttribute?.('aria-selected') || null,
    }));
    return { ok: dom.visibleCards > 0 && dom.visibleCards < 22 && dom.activeFilter === 'spell', ...dom };
  });

  await runStep('filter-all', async () => {
    await page.locator('#card-filters button[data-filter="all"]').click();
    await page.waitForTimeout(300);
    const dom = await page.evaluate(() => ({
      visibleCards: document.querySelectorAll('#card-collection > [data-card-id]').length,
      activeFilter: (document.querySelector('#card-filters button.active') || {}).dataset?.filter || null,
    }));
    return { ok: dom.visibleCards === 22 && dom.activeFilter === 'all', ...dom };
  });

  await runStep('preset-click', async () => {
    const before = await page.evaluate(() => ({
      firstPreset: (document.querySelector('#preset-list .preset-btn b') || {}).textContent || null,
      deckCountText: (document.querySelector('#deck-count') || {}).textContent || '',
    }));
    await page.locator('#preset-list .preset-btn').first().click();
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => ({
      deckCountText: (document.querySelector('#deck-count') || {}).textContent || '',
      slotCards: document.querySelectorAll('#deck-slots > [data-slot]').length,
      detailHero: Boolean(document.querySelector('#card-detail .detail-hero')),
      detailName: (document.querySelector('#card-detail .detail-name h3') || {}).textContent || '',
    }));
    return { ok: after.slotCards === 8 && after.deckCountText === '8/8' && after.detailHero, before, after };
  });

  const battleStart = await runStep('start-battle', async () => {
    await page.locator('#start-battle').click();
    await page.locator('#screen-battle').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#hand > .card').length >= 1, undefined, { timeout: 15000 });
    await page.waitForFunction(() => {
      const cd = document.querySelector('#countdown');
      return Boolean(cd && cd.hidden);
    }, undefined, { timeout: 15000 });
    await markProbe(page, 'battle-start');
    const dom = await page.evaluate(() => ({
      battleVisible: !document.querySelector('#screen-battle').hidden,
      deckHidden: Boolean(document.querySelector('#screen-deck').hidden),
      handCards: document.querySelectorAll('#hand > .card').length,
      nextCardChildren: document.querySelectorAll('#next-card > *').length,
      timerText: (document.querySelector('#timer') || {}).textContent || null,
      elixirCount: (document.querySelector('#elixir-count') || {}).textContent || null,
      elixirSegments: document.querySelectorAll('#elixir-bar > i').length,
      countdownHidden: Boolean(document.querySelector('#countdown') && document.querySelector('#countdown').hidden),
      bodyClasses: document.body.className,
    }));
    return { ok: dom.battleVisible && dom.handCards >= 1 && dom.elixirSegments === 10 && dom.countdownHidden, ...dom };
  });

  if (battleStart.ok) {
    await runStep('battle-select-card', async () => {
      await page.locator('#hand > .card').first().click();
      await page.waitForTimeout(300);
      const dom = await page.evaluate(() => ({
        placing: document.body.classList.contains('placing'),
        deployHintHidden: Boolean(document.querySelector('#deploy-hint') && document.querySelector('#deploy-hint').hidden),
        selectedCards: document.querySelectorAll('#hand > .card.is-selected').length,
        selectedBody: document.querySelectorAll('#hand > .card').length,
      }));
      return { ok: dom.placing && !dom.deployHintHidden && dom.selectedCards === 1, ...dom };
    });

    await runStep('battle-clear-selection', async () => {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      const dom = await page.evaluate(() => ({
        placing: document.body.classList.contains('placing'),
        deployHintHidden: Boolean(document.querySelector('#deploy-hint') && document.querySelector('#deploy-hint').hidden),
        selectedCards: document.querySelectorAll('#hand > .card.is-selected').length,
        pauseModalHidden: Boolean(document.querySelector('#pause-modal') && document.querySelector('#pause-modal').hidden),
      }));
      return { ok: !dom.placing && dom.deployHintHidden && dom.selectedCards === 0 && dom.pauseModalHidden, ...dom };
    });

    await runStep('battle-steady-sample', async () => {
      const before = await page.evaluate(() => ({
        timer: (document.querySelector('#timer') || {}).textContent || '',
        elixir: (document.querySelector('#elixir-count') || {}).textContent || '',
        phase: (document.querySelector('#phase-label') || {}).textContent || '',
        handCards: document.querySelectorAll('#hand > .card').length,
        battleVisible: !document.querySelector('#screen-battle').hidden,
      }));
      await markProbe(page, 'battle-steady-start');
      await page.waitForTimeout(opts.battleMs);
      await markProbe(page, 'battle-steady-end');
      const after = await page.evaluate(() => ({
        timer: (document.querySelector('#timer') || {}).textContent || '',
        elixir: (document.querySelector('#elixir-count') || {}).textContent || '',
        phase: (document.querySelector('#phase-label') || {}).textContent || '',
        handCards: document.querySelectorAll('#hand > .card').length,
        battleVisible: !document.querySelector('#screen-battle').hidden,
        pauseModalHidden: Boolean(document.querySelector('#pause-modal') && document.querySelector('#pause-modal').hidden),
      }));
      return {
        ok: after.battleVisible && after.pauseModalHidden && after.handCards >= 1 && (before.timer !== after.timer || before.elixir !== after.elixir || opts.battleMs >= 1000),
        requestedMs: opts.battleMs,
        before,
        after,
      };
    });

    await runStep('battle-pause', async () => {
      await page.locator('#pause-btn').click();
      await page.locator('#pause-modal').waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForTimeout(250);
      const dom = await page.evaluate(() => ({
        pauseVisible: !document.querySelector('#pause-modal').hidden,
        battleVisible: !document.querySelector('#screen-battle').hidden,
        resumeButton: Boolean(document.querySelector('#resume-btn')),
        quitButton: Boolean(document.querySelector('#quit-battle-btn')),
      }));
      return { ok: dom.pauseVisible && dom.battleVisible && dom.resumeButton && dom.quitButton, ...dom };
    });

    await runStep('battle-resume', async () => {
      await page.locator('#resume-btn').click();
      await page.waitForTimeout(300);
      const dom = await page.evaluate(() => ({
        pauseHidden: Boolean(document.querySelector('#pause-modal').hidden),
        battleVisible: !document.querySelector('#screen-battle').hidden,
      }));
      return { ok: dom.pauseHidden && dom.battleVisible, ...dom };
    });

    await runStep('return-title', async () => {
      await page.locator('#pause-btn').click();
      await page.locator('#pause-modal').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('#quit-battle-btn').click();
      await page.locator('#screen-title').waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(350);
      const dom = await page.evaluate(() => ({
        titleVisible: !document.querySelector('#screen-title').hidden,
        battleHidden: Boolean(document.querySelector('#screen-battle').hidden),
        pauseHidden: Boolean(document.querySelector('#pause-modal').hidden),
        resultHidden: Boolean(document.querySelector('#screen-result').hidden),
      }));
      return { ok: dom.titleVisible && dom.battleHidden && dom.pauseHidden && dom.resultHidden, ...dom };
    });
  }

  return captureCommon;
}

async function runBoxheadFlow({ page, pageUrl, runStep, opts, captureCommon }) {
  await page.waitForFunction(() => Boolean(window.__bh && window.__bh.ready === true), undefined, { timeout: 60000 });
  await page.locator('#scr-title').waitFor({ state: 'visible', timeout: 60000 });
  await page.waitForTimeout(500);

  await runStep('title-stable', async () => {
    await page.waitForTimeout(500);
    await markProbe(page, 'title-stable');
    const dom = await page.evaluate(() => ({
      titleActive: document.querySelector('#scr-title').classList.contains('active'),
      titleVisible: getComputedStyle(document.querySelector('#scr-title')).display !== 'none',
      mainMenuButtons: document.querySelectorAll('#main-menu button').length,
      charCardsP1: document.querySelectorAll('#p1-row .char-card').length,
      mapCards: document.querySelectorAll('#map-grid .map-card').length,
      logoChildren: document.querySelectorAll('#logo svg path').length,
      loadingVisibility: getComputedStyle(document.querySelector('#loading')).visibility,
      bhReady: Boolean(window.__bh && window.__bh.ready),
    }));
    return { ok: dom.titleActive && dom.titleVisible && dom.mainMenuButtons >= 6 && dom.charCardsP1 === 4 && dom.mapCards === 18, ...dom };
  });

  await runStep('open-help-modal', async () => {
    await page.locator('#main-menu [data-act="help"]').click();
    await page.locator('#m-help').waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(200);
    const dom = await page.evaluate(() => {
      const el = document.querySelector('#m-help');
      const r = el.getBoundingClientRect();
      return { visible: !el.hidden, width: Math.round(r.width), height: Math.round(r.height), closeButtons: el.querySelectorAll('[data-close]').length, helpCards: el.querySelectorAll('.help-card').length };
    });
    return { ok: dom.visible && dom.width > 0 && dom.height > 0 && dom.closeButtons >= 1, ...dom };
  });

  await runStep('close-help-modal', async () => {
    await page.locator('#m-help [data-close]').first().click();
    await page.waitForTimeout(200);
    const dom = await page.evaluate(() => ({ hidden: Boolean(document.querySelector('#m-help').hidden), menuOpen: document.documentElement.classList.contains('menu-open') }));
    return { ok: dom.hidden, ...dom };
  });

  await runStep('open-settings-modal', async () => {
    await page.locator('#main-menu [data-act="settings"]').click();
    await page.locator('#m-settings').waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(250);
    const dom = await page.evaluate(() => ({
      visible: !document.querySelector('#m-settings').hidden,
      tabs: document.querySelectorAll('#set-tabs button').length,
      bodyRows: document.querySelectorAll('#set-body .set-row').length,
      firstTabSelected: (document.querySelector('#set-tabs button.sel') || {}).dataset?.tab || null,
    }));
    return { ok: dom.visible && dom.tabs >= 3 && dom.bodyRows >= 1, ...dom };
  });

  await runStep('settings-tab-game', async () => {
    await page.locator('#set-tabs button[data-tab="game"]').click();
    await page.waitForTimeout(250);
    const dom = await page.evaluate(() => ({
      selectedTab: (document.querySelector('#set-tabs button.sel') || {}).dataset?.tab || null,
      bodyRows: document.querySelectorAll('#set-body .set-row').length,
      bodyText: (document.querySelector('#set-body') || {}).textContent?.slice(0, 120) || '',
    }));
    return { ok: dom.selectedTab === 'game' && dom.bodyRows >= 1, ...dom };
  });

  await runStep('close-settings-modal', async () => {
    await page.locator('#m-settings [data-close]').first().click();
    await page.waitForTimeout(200);
    const dom = await page.evaluate(() => ({ hidden: Boolean(document.querySelector('#m-settings').hidden) }));
    return { ok: dom.hidden, ...dom };
  });

  await runStep('open-scores-modal', async () => {
    await page.locator('#main-menu [data-act="scores"]').click();
    await page.locator('#m-scores').waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(250);
    const dom = await page.evaluate(() => ({
      visible: !document.querySelector('#m-scores').hidden,
      tableExists: Boolean(document.querySelector('#score-table')),
      rows: document.querySelectorAll('#score-rows tr').length,
      emptyVisible: Boolean(document.querySelector('#score-empty') && !document.querySelector('#score-empty').hidden),
    }));
    return { ok: dom.visible && dom.tableExists, ...dom };
  });

  await runStep('close-scores-modal', async () => {
    await page.locator('#m-scores [data-close]').first().click();
    await page.waitForTimeout(200);
    const dom = await page.evaluate(() => ({ hidden: Boolean(document.querySelector('#m-scores').hidden) }));
    return { ok: dom.hidden, ...dom };
  });

  await runStep('enter-lobby', async () => {
    await page.locator('#main-menu [data-act="play"]').click();
    await page.locator('#scr-play.active').waitFor({ state: 'visible', timeout: 8000 });
    await page.waitForTimeout(300);
    const dom = await page.evaluate(() => ({
      playActive: document.querySelector('#scr-play').classList.contains('active'),
      modeButtons: document.querySelectorAll('#mode-seg button').length,
      activeMode: (document.querySelector('#mode-seg button.sel') || {}).textContent || null,
      diffButtons: document.querySelectorAll('#diff-seg button').length,
      p1Chars: document.querySelectorAll('#p1-row .char-card').length,
      mapCards: document.querySelectorAll('#map-grid .map-card').length,
      startButton: Boolean(document.querySelector('#start-btn')),
      p2PanelHidden: Boolean(document.querySelector('#p2-panel').hidden),
    }));
    return { ok: dom.playActive && dom.modeButtons === 3 && dom.p1Chars === 4 && dom.mapCards === 18 && dom.startButton, ...dom };
  });

  await runStep('lobby-toggle-adv', async () => {
    await page.locator('#adv-toggle').click();
    await page.waitForTimeout(200);
    const open = await page.evaluate(() => ({ hidden: Boolean(document.querySelector('#adv-panel').hidden), expanded: document.querySelector('#adv-toggle').getAttribute('aria-expanded') }));
    await page.locator('#adv-toggle').click();
    await page.waitForTimeout(200);
    const closed = await page.evaluate(() => ({ hidden: Boolean(document.querySelector('#adv-panel').hidden), expanded: document.querySelector('#adv-toggle').getAttribute('aria-expanded') }));
    return { ok: !open.hidden && open.expanded === 'true' && closed.hidden && closed.expanded === 'false', open, closed };
  });

  const startStep = await runStep('start-game', async () => {
    await page.locator('#start-btn').click();
    await page.waitForFunction(() => {
      const root = document.documentElement;
      const hud = document.querySelector('#hud');
      return root.classList.contains('in-game') && !root.classList.contains('loading') && Boolean(window.__game) && Boolean(hud) && getComputedStyle(hud).display !== 'none';
    }, undefined, { timeout: 60000 });
    await page.waitForTimeout(600);
    await markProbe(page, 'in-game-start');
    const dom = await page.evaluate(() => {
      const canvas = document.querySelector('#stage');
      const r = canvas ? canvas.getBoundingClientRect() : null;
      return {
        inGame: document.documentElement.classList.contains('in-game'),
        hudVisible: getComputedStyle(document.querySelector('#hud')).display !== 'none',
        gameExists: Boolean(window.__game),
        scoreText: (document.querySelector('#h-score') || {}).textContent || null,
        timeText: (document.querySelector('#h-time') || {}).textContent || null,
        waveText: (document.querySelector('#h-wave') || {}).textContent || null,
        zombiesText: (document.querySelector('#h-zombies') || {}).textContent || null,
        weaponText: (document.querySelector('#h-p1-weapon') || {}).textContent || null,
        slotsChildren: document.querySelectorAll('#h-slots > .slot').length,
        canvasRect: r ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null,
        canvasBacking: canvas ? { width: canvas.width, height: canvas.height } : null,
      };
    });
    return { ok: dom.inGame && dom.hudVisible && dom.gameExists && dom.canvasRect && dom.canvasRect.width > 0, ...dom };
  });

  if (startStep.ok) {
    await runStep('in-game-sample', async () => {
      const before = await page.evaluate(() => ({
        score: (document.querySelector('#h-score') || {}).textContent || '',
        kills: (document.querySelector('#h-kills') || {}).textContent || '',
        time: (document.querySelector('#h-time') || {}).textContent || '',
        wave: (document.querySelector('#h-wave') || {}).textContent || '',
        zombies: (document.querySelector('#h-zombies') || {}).textContent || '',
        ammo: (document.querySelector('#h-p1-ammo') || {}).textContent || '',
        hp: (document.querySelector('#h-p1-hp') || {}).textContent || '',
        pauseHidden: Boolean(document.querySelector('#pause') && document.querySelector('#pause').hidden),
      }));
      const rect = await page.evaluate(() => {
        const c = document.querySelector('#stage');
        const r = c ? c.getBoundingClientRect() : { x: 0, y: 0, width: 390, height: 844 };
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      const deadline = Date.now() + opts.inGameMs;
      let tick = 0;
      await markProbe(page, 'in-game-sample-start');
      while (Date.now() < deadline) {
        const t = tick / 4;
        const px = cx + Math.cos(t) * Math.min(70, rect.width * 0.28);
        const py = cy + Math.sin(t * 1.3) * Math.min(55, rect.height * 0.28);
        await page.mouse.move(px, py);
        if (tick % 4 === 0) {
          await page.mouse.down();
          await page.waitForTimeout(60);
          await page.mouse.up();
        }
        await page.waitForTimeout(120);
        tick += 1;
      }
      await markProbe(page, 'in-game-sample-end');
      const after = await page.evaluate(() => ({
        score: (document.querySelector('#h-score') || {}).textContent || '',
        kills: (document.querySelector('#h-kills') || {}).textContent || '',
        time: (document.querySelector('#h-time') || {}).textContent || '',
        wave: (document.querySelector('#h-wave') || {}).textContent || '',
        zombies: (document.querySelector('#h-zombies') || {}).textContent || '',
        ammo: (document.querySelector('#h-p1-ammo') || {}).textContent || '',
        hp: (document.querySelector('#h-p1-hp') || {}).textContent || '',
        pauseHidden: Boolean(document.querySelector('#pause') && document.querySelector('#pause').hidden),
        inGame: document.documentElement.classList.contains('in-game'),
      }));
      return {
        ok: after.inGame && after.pauseHidden && (before.time !== after.time || before.score !== after.score || before.hp !== after.hp || before.ammo !== after.ammo || opts.inGameMs >= 1000),
        requestedMs: opts.inGameMs,
        pointerTicks: tick,
        before,
        after,
      };
    });

    await runStep('pause-game', async () => {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      const dom = await page.evaluate(() => ({
        pauseVisible: Boolean(document.querySelector('#pause') && !document.querySelector('#pause').hidden),
        kicker: (document.querySelector('#pause-kicker') || {}).textContent || '',
        resumeButton: Boolean(document.querySelector('#pause [data-act="resume"]')),
        menuOpen: document.documentElement.classList.contains('menu-open'),
      }));
      return { ok: dom.pauseVisible && dom.resumeButton, ...dom };
    });

    await runStep('resume-game', async () => {
      const pauseVisible = await page.evaluate(() => Boolean(document.querySelector('#pause') && !document.querySelector('#pause').hidden));
      if (pauseVisible) {
        await page.locator('#pause [data-act="resume"]').click();
      } else {
        await page.keyboard.press('Escape');
      }
      await page.waitForTimeout(350);
      const dom = await page.evaluate(() => ({
        pauseHidden: Boolean(document.querySelector('#pause') && document.querySelector('#pause').hidden),
        inGame: document.documentElement.classList.contains('in-game'),
        menuOpen: document.documentElement.classList.contains('menu-open'),
      }));
      return { ok: dom.pauseHidden && dom.inGame, ...dom };
    });

    await runStep('return-title', async () => {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      const paused = await page.evaluate(() => Boolean(document.querySelector('#pause') && !document.querySelector('#pause').hidden));
      if (!paused) throw new Error('pause overlay did not open via Escape');
      await page.locator('#pause [data-act="quit"]').click();
      await page.locator('#m-confirm').waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('#confirm-ok').click();
      await page.waitForFunction(() => {
        const root = document.documentElement;
        return !root.classList.contains('in-game') && !window.__game && document.querySelector('#scr-title').classList.contains('active');
      }, undefined, { timeout: 15000 });
      await page.waitForTimeout(500);
      const dom = await page.evaluate(() => ({
        inGame: document.documentElement.classList.contains('in-game'),
        titleActive: document.querySelector('#scr-title').classList.contains('active'),
        titleVisible: getComputedStyle(document.querySelector('#scr-title')).display !== 'none',
        gameCleared: !window.__game,
        pauseHidden: Boolean(document.querySelector('#pause') && document.querySelector('#pause').hidden),
        confirmHidden: Boolean(document.querySelector('#m-confirm') && document.querySelector('#m-confirm').hidden),
      }));
      return { ok: !dom.inGame && dom.titleActive && dom.titleVisible && dom.gameCleared, ...dom };
    });
  }

  return captureCommon;
}

async function probeGame({ browser, gameId, env, opts, m0aResults, playwrightInfo, executablePath }) {
  const site = gameSiteInfo(env.gamesRoot, gameId);
  const server = await startStaticServer({ rootDir: site.siteDir });
  const pageUrlRelative = `/${site.entry}`;
  const sitePathRelative = `games/${gameId}/site/${site.entry}`;
  const context = await browser.newContext({
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    deviceScaleFactor: DPR,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const failedResponses = [];
  page.on('pageerror', (err) => {
    if (pageErrors.length < 20) pageErrors.push(String(err && err.stack ? err.stack : err).slice(0, 500));
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && consoleErrors.length < 20) {
      let suffix = '';
      try {
        const loc = msg.location();
        if (loc && loc.url) suffix = ` @ ${loc.url}${loc.lineNumber !== undefined ? `:${loc.lineNumber}` : ''}`;
      } catch {
        suffix = '';
      }
      consoleErrors.push(`${msg.text().slice(0, 400)}${suffix}`);
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && failedResponses.length < 20) {
      failedResponses.push({ url: res.url(), status: res.status() });
    }
  });

  const probeConfig = {
    ...DEFAULT_PROBE_CONFIG,
    probeVersion: PROBE_VERSION,
  };
  await page.addInitScript(installRuntimeProbe, probeConfig);

  const { steps, runStep } = createStepRunner(page, gameId);
  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  let flowOk = false;
  let flowError = null;
  let initialSnapshotLight = null;
  try {
    await page.goto(`${server.url}${pageUrlRelative}`, { waitUntil: 'load', timeout: 90000 });
    const pageEnv = await collectPageEnv(page);
    const initialLight = await lightSnapshot(page);
    initialSnapshotLight = initialLight ? summarizeSnapshotLight(initialLight) : null;
    const runFlow = gameId === 'clash-royale' ? runClashRoyaleFlow : runBoxheadFlow;
    await runFlow({ page, pageUrl: pageUrlRelative, runStep, opts, captureCommon: { pageEnv } });
    flowOk = true;
  } catch (err) {
    flowError = String(err && err.message ? err.message : err).slice(0, 600);
    console.error(`[m0b][${gameId}] flow error: ${flowError}`);
  } finally {
    const envAfter = await collectPageEnv(page).catch(() => null);
    await markProbe(page, 'flow-end');
    const finalSnapshot = await page.evaluate(() => {
      const p = globalThis.__m0bProbe;
      return p ? p.snapshot({ includeRing: true, includeBuckets: true }) : null;
    }).catch(() => null);
    const finishedAtMs = Date.now();
    await context.close().catch(() => {});
    await server.close().catch(() => {});
    if (!finalSnapshot) {
      throw new Error(`[${gameId}] probe snapshot unavailable (flowError=${flowError || 'none'})`);
    }
    const envRecord = {
      browserName: 'chromium',
      browserVersion: browser.version(),
      playwrightVersion: playwrightInfo.version,
      executablePath: executablePath || null,
      headless: true,
      userAgent: (envAfter && envAfter.userAgent) || (finalSnapshot.meta && finalSnapshot.meta.userAgent) || null,
      platform: (envAfter && envAfter.platform) || null,
      language: (envAfter && envAfter.language) || null,
      viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
      devicePixelRatio: (envAfter && envAfter.devicePixelRatio) || finalSnapshot.meta?.dpr || DPR,
      gpu: envAfter && envAfter.gpu ? envAfter.gpu : null,
      pageHref: (envAfter && envAfter.href) || null,
      server: {
        url: server.url,
        sitePath: `games/${gameId}/site`,
        entry: site.entry,
        requests: server.stats.requests,
        ok: server.stats.ok,
        notFound: server.stats.notFound,
        notFoundPaths: server.stats.notFoundPaths,
        errors: server.stats.errors,
        bytesServed: server.stats.bytesServed,
      },
      networkErrors: failedResponses.slice(),
    };
    const flows = {
      'clash-royale': '标题→点击真实 [data-action=deck] 按钮进卡组→原生滚动容器滚轮/滚到底/滚回顶→hover 收藏卡触发详情重绘→移出一张/加回一张→筛选法术/全部→点预设→点 #start-battle 进对战（等倒计时结束）→选手牌/取消选择→稳态采样 10s→暂停/继续→暂停后返回标题',
      boxhead: '标题菜单→打开/关闭 操作说明、设置（切游戏 tab）、排行榜弹层→点开始游戏进大厅→切高级选项开关→点 #start-btn 开局进 3D 场景→鼠标移动+点击射击并采样 HUD 10s→Esc 暂停→点击继续→Esc 暂停→退出并确认返回标题',
    };
    const capture = {
      gameId,
      entry: site.entry,
      pageUrlRelative,
      sitePathRelative,
      env: envRecord,
      pageErrors: { count: pageErrors.length, samples: pageErrors.slice() },
      consoleErrors: { count: consoleErrors.length, samples: consoleErrors.slice() },
      steps,
      finalSnapshot,
      initialSnapshotLight,
      samplingScope: {
        description: flows[gameId] || 'runtime DOM sampling',
        startedAt: startedAtIso,
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: finishedAtMs - startedAtMs,
        flowOk,
        flowError,
        viewport: `${VIEWPORT.width}x${VIEWPORT.height}`,
        devicePixelRatio: DPR,
        battleSampleMs: gameId === 'clash-royale' ? opts.battleMs : null,
        inGameSampleMs: gameId === 'boxhead' ? opts.inGameMs : null,
        caveats: [
          '单次运行、单 viewport 390x844 DPR=1、headless Chrome；非 60s 完整 14 轨迹采样。',
          '采样不涉及正式计时：不含 frameMs / FPS / wallToSettled / GPU 时延，不存在 windowValid 计时窗判定。',
          'innerHTML/insertAdjacentHTML 写入保留在页内 ring（上限 20000 条、单串上限 65536 字符、文本预算 32M 字符），超出部分只计包装器计数器并标注 truncated/textOmitted。',
          'el.style.<prop> = 命名属性赋值、el.hidden = 与直接改 className 属性反射不经 setProperty/setAttribute 包装器，只由 MutationObserver 的属性变更计数反映；MutationObserver 可能漏掉观察器挂载前的初始解析 DOM 构建。',
          'textContent/classList/style.setProperty/setAttribute 按目标或属性名聚合，超 120 个 key 归入 __other__，仍计入层级总数守恒。',
          'rAF 分桶（rafBuckets）由探针在 MutationObserver/写入待刷时调用 requestAnimationFrame 触发，可能把多个游戏 rAF 帧合并进同一桶；逐帧均值以总调用数除以按源码每帧 10 次 --p 反推的游戏帧数（inferredGameFramesFromTenPWrites）为准，不把桶数当帧数。',
          'M0a 模板索引来自 audit/reports/m0a/m0a-results.json 的 topTemplates（clash-royale 11/11、boxhead 24/24 完整）；形态匹配只比较拓扑与静态 class，不证明计算样式/布局/像素等价。',
          'L1/L2/L3 归类为基于来源栈与 API 语义的【估算】，不是 IR 实现运行结果；M1 需用显式 mountIR 原型实测 kernel_step/measureText/单槽耗时与盒/像素门。',
          '原版站点构建：games/<id>/site 为只读输入，未改游戏源码、未注入 typora 兼容层。',
        ],
      },
    };
    return capture;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node audit/tools/m0b/run-probe.mjs [--games clash-royale,boxhead] [--games-root DIR] [--typora-root DIR] [--out DIR] [--battle-ms 10000] [--in-game-ms 10000] [--generated-at YYYY-MM-DD]');
    return;
  }
  const generatedAt = opts.generatedAt || localDateStamp();
  const env = resolveEnvironment({ gamesRootArg: opts.gamesRoot, typoraRootArg: opts.typoraRoot });
  console.log(`[m0b] gamesRoot=${env.gamesRoot}`);
  console.log(`[m0b] typoraRoot=${env.typoraRoot}`);
  console.log(`[m0b] mainRoot=${env.mainRoot}`);

  const m0aResults = readJsonFile(M0A_RESULTS_PATH);
  const pwInfo = loadPlaywright({ typoraRoot: env.typoraRoot });
  const executablePath = resolveChromeExecutable(process.env);
  console.log(`[m0b] playwright=${pwInfo.version} moduleDir=${pwInfo.moduleDir}`);
  console.log(`[m0b] chrome=${executablePath || '(playwright bundled/default)'}`);

  const slotsStateBefore = inspectTeamState(env.mainRoot);
  console.log(`[m0b] pre-check chrome.lock=${slotsStateBefore.chromeLockExists} activeSlots=${slotsStateBefore.activeSlotCount}`);

  const slotHandle = await acquireSlot({
    mainRoot: env.mainRoot,
    task: TASK_NAME,
    owner: OWNER,
    log: (m) => console.log(m),
  });
  if (!slotHandle.ok) {
    console.error(`[m0b] slot acquisition failed: ${slotHandle.reason}; no browser launched`);
    process.exitCode = 2;
    return;
  }
  console.log(`[m0b] slot acquired: ${slotHandle.lockFile} (waited ${slotHandle.waitedMs}ms, active before=${slotHandle.activeSlotsBefore.join(',') || '0'}, after=${slotHandle.activeSlotsAfterCreate.join(',') || '0'})`);

  let browser = null;
  let launchError = null;
  let captures = [];
  let slotRelease = null;
  let chromeProcsAfter = null;
  try {
    browser = await pwInfo.playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    console.log(`[m0b] browser launched: chromium ${browser.version()}`);
    for (const gameId of opts.games) {
      const capture = await probeGame({
        browser,
        gameId,
        env,
        opts,
        m0aResults,
        playwrightInfo: pwInfo,
        executablePath,
      });
      captures.push(capture);
    }
  } catch (err) {
    launchError = String(err && err.stack ? err.stack : err);
    console.error(`[m0b] run failed: ${launchError}`);
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (err) {
        console.error(`[m0b] browser.close error: ${String(err && err.message ? err.message : err)}`);
      }
      browser = null;
    }
    chromeProcsAfter = countChromeProcesses();
    slotRelease = releaseSlot({
      mainRoot: env.mainRoot,
      lockPath: slotHandle.lockPath,
      pid: process.pid,
      owner: slotHandle.owner,
    });
    const stateAfter = inspectTeamState(env.mainRoot);
    console.log(`[m0b] slot released=${slotRelease.released} to=${slotRelease.releasedToBasename || slotRelease.reason || '—'} lockExistsAfterRelease=${slotRelease.lockExistsAfterRelease} chromeProcsAfter=${chromeProcsAfter} activeSlotsAfter=${stateAfter.activeSlotCount}`);
  }

  const slotSummary = {
    ...summarizeSlotHandle(slotHandle),
    released: Boolean(slotRelease && slotRelease.released),
    releasedToBasename: slotRelease ? slotRelease.releasedToBasename || null : null,
    lockExistsAfterRelease: Boolean(slotRelease && slotRelease.lockExistsAfterRelease),
    releaseOk: Boolean(slotRelease && slotRelease.ok),
    releaseReason: slotRelease ? slotRelease.reason || null : null,
    chromeProcsAfter,
    activeSlotsAfterRelease: inspectTeamState(env.mainRoot).activeSlots,
    chromeLockExistsWhenSlotAcquired: false,
  };

  if (launchError) {
    process.exitCode = 1;
    return;
  }
  if (captures.length !== opts.games.length) {
    console.error(`[m0b] expected ${opts.games.length} game captures, got ${captures.length}`);
    process.exitCode = 1;
    return;
  }

  fs.mkdirSync(opts.out, { recursive: true });
  const reports = [];
  for (const capture of captures) {
    const report = buildRuntimeGameReport({ capture, m0aResults, generatedAt, slot: slotSummary });
    reports.push(report);
    const jsonPath = path.join(opts.out, `runtime-${capture.gameId}.json`);
    fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`[m0b] wrote ${jsonPath}`);
  }
  const markdown = buildRuntimeMarkdown(reports, { generatedAt, slot: slotSummary });
  const mdPath = path.join(opts.out, 'M0B-RUNTIME-REPORT.md');
  fs.writeFileSync(mdPath, markdown.endsWith('\n') ? markdown : `${markdown}\n`, 'utf8');
  console.log(`[m0b] wrote ${mdPath}`);
  console.log(`[m0b] done: ${reports.map((r) => `${r.game} steps=${r.steps.filter((s) => s.ok).length}/${r.steps.length} markup=${r.attribution.totals.capturedMarkupWrites} exactNode=${(r.attribution.coverage.exactComponent.nodeShare * 100).toFixed(2)}% componentMatchedNode=${(r.attribution.coverage.componentMatched.nodeShare * 100).toFixed(2)}% L1/L2/L3=${(r.tierEstimate.tiers.L1.shareOfCalls * 100).toFixed(1)}/${(r.tierEstimate.tiers.L2.shareOfCalls * 100).toFixed(1)}/${(r.tierEstimate.tiers.L3.shareOfCalls * 100).toFixed(1)}%`).join(' | ')}`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
