// In-page observable-state snapshot for M2 dual-run traces.
// Serialized into the worker bundle and evaluated in the page after each
// declared step. Captures only JSON-serializable, behaviour-relevant
// state: a bounded element tree under a game root, screen visibility,
// and named probe fields. Never captures pixels, timings or stack.

export const SNAPSHOT_VERSION = 'm2-snapshot/1';

export function snapshotInPage(spec) {
  const cfg = spec && typeof spec === 'object' ? spec : {};
  const rootSelector = typeof cfg.rootSelector === 'string' && cfg.rootSelector ? cfg.rootSelector : 'body';
  const maxDepth = Number.isFinite(cfg.maxDepth) ? Math.max(1, Math.min(12, cfg.maxDepth)) : 7;
  const maxChildren = Number.isFinite(cfg.maxChildren) ? Math.max(1, Math.min(64, cfg.maxChildren)) : 24;
  const maxTextLen = Number.isFinite(cfg.maxTextLen) ? Math.max(16, Math.min(4000, cfg.maxTextLen)) : 400;
  const screenSelectors = Array.isArray(cfg.screenSelectors) ? cfg.screenSelectors : [];
  const probeNames = Array.isArray(cfg.probeNames) ? cfg.probeNames : [];
  const genericSelectors = Array.isArray(cfg.genericSelectors) ? cfg.genericSelectors : [];

  function clipText(s) {
    const t = String(s == null ? '' : s);
    return t.length > maxTextLen ? t.slice(0, maxTextLen) : t;
  }

  function attrsOf(el) {
    const out = {};
    for (const name of el.getAttributeNames()) {
      if (name === 'data-uid') continue;
      out[name] = el.getAttribute(name);
    }
    return out;
  }

  function datasetOf(el) {
    const out = {};
    try {
      const ds = el.dataset;
      if (ds) for (const k of Object.keys(ds)) out[k] = String(ds[k]);
    } catch { /* ignore */ }
    return out;
  }

  function rectOf(el) {
    try {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100, width: Math.round(r.width * 100) / 100, height: Math.round(r.height * 100) / 100 };
    } catch {
      return null;
    }
  }

  function nodeOf(node, depth) {
    if (!node) return null;
    if (node.nodeType === 3) {
      const text = String(node.nodeValue || '');
      if (text.trim() === '' && depth > 0) return { node: 'text', text: '' };
      return { node: 'text', text: clipText(text) };
    }
    if (node.nodeType === 8) return { node: 'comment', text: clipText(node.nodeValue || '') };
    if (node.nodeType !== 1) return { node: 'other', tag: String(node.nodeName || '') };
    const el = node;
    const entry = {
      node: 'element',
      tag: String(el.tagName || '').toLowerCase(),
      id: el.id ? String(el.id) : '',
      attrs: attrsOf(el),
    };
    const ds = datasetOf(el);
    if (Object.keys(ds).length) entry.dataset = ds;
    if (el.classList && el.classList.length) entry.classTokens = Array.from(el.classList, String);
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      entry.value = String(el.value == null ? '' : el.value);
      if (el.type === 'checkbox' || el.type === 'radio') entry.checked = !!el.checked;
    }
    if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      entry.disabled = !!el.disabled;
    }
    if ('hidden' in el) entry.hidden = !!el.hidden;
    if (!el.id && el.classList && el.classList.length === 0) {
      // leaf text shortcut keeps big repeated structures bounded
    }
    entry.rect = rectOf(el);
    if (depth < maxDepth) {
      const kids = Array.from(el.childNodes || []);
      const truncated = kids.length > maxChildren;
      entry.children = kids.slice(0, maxChildren).map((c) => nodeOf(c, depth + 1)).filter(Boolean);
      if (truncated) entry.childCountTruncated = kids.length;
      entry.childCount = kids.length;
    } else {
      entry.childCount = el.childNodes ? el.childNodes.length : 0;
    }
    return entry;
  }

  const rootEl = document.querySelector(rootSelector) || document.body;
  const screens = {};
  for (const sel of screenSelectors) {
    const el = document.querySelector(sel);
    screens[sel] = el
      ? { hidden: !!el.hidden, childCount: el.childNodes ? el.childNodes.length : 0 }
      : { hidden: true, childCount: 0, missing: true };
  }

  const probes = {};
  for (const name of probeNames) {
    probes[name] = readProbe(name);
  }

  function readProbe(name) {
    const q = (sel) => document.querySelector(sel);
    const text = (sel) => {
      const el = q(sel);
      return el ? clipText(el.textContent || '') : null;
    };
    const count = (sel) => {
      try { return document.querySelectorAll(sel).length; } catch { return -1; }
    };
    try {
      switch (name) {
        case 'screens': return screens;
        case 'deckState': return {
          deckVisible: !!(q('#screen-deck') && !q('#screen-deck').hidden),
          titleHidden: !!(q('#screen-title') && q('#screen-title').hidden),
          collectionCards: count('#card-collection > [data-card-id]'),
          deckSlotsChildren: count('#deck-slots > *'),
          slotCards: count('#deck-slots > [data-slot]'),
          presetButtons: count('#preset-list .preset-btn'),
          detailHero: !!q('#card-detail .detail-hero'),
          deckCountText: text('#deck-count'),
          collectionCountText: text('#collection-count'),
          startDisabled: q('#start-battle') ? !!q('#start-battle').disabled : null,
          activeFilter: q('#card-filters button.active') ? (q('#card-filters button.active').dataset?.filter || null) : null,
        };
        case 'battleState': return {
          battleVisible: !!(q('#screen-battle') && !q('#screen-battle').hidden),
          handCards: count('#hand > .card'),
          selectedCards: count('#hand > .card.is-selected'),
          placing: document.body.classList.contains('placing'),
          timerText: text('#timer'),
          elixirCountText: text('#elixir-count'),
          elixirSegments: count('#elixir-bar > i'),
          countdownHidden: q('#countdown') ? !!q('#countdown').hidden : null,
          pauseModalHidden: !!(q('#pause-modal') && q('#pause-modal').hidden),
        };
        case 'hudState': return {
          inGame: document.documentElement.classList.contains('in-game'),
          loading: document.documentElement.classList.contains('loading'),
          hudVisible: (() => { const h = q('#hud'); return h ? getComputedStyle(h).display !== 'none' : false; })(),
          scoreText: text('#h-score'),
          timeText: text('#h-time'),
          waveText: text('#h-wave'),
          zombiesText: text('#h-zombies'),
          weaponText: text('#h-p1-weapon'),
          ammoText: text('#h-p1-ammo'),
          hpText: text('#h-p1-hp'),
          slots: count('#h-slots > .slot'),
          pauseHidden: !!(q('#pause') && q('#pause').hidden),
        };
        case 'modalState': return {
          clashHelp: !!(q('#screen-help') && !q('#screen-help').hidden),
          clashInfoModal: !!(q('#card-info-modal') && !q('#card-info-modal').hidden),
          boxHelp: !!(q('#m-help') && !q('#m-help').hidden),
          boxSettings: !!(q('#m-settings') && !q('#m-settings').hidden),
          boxScores: !!(q('#m-scores') && !q('#m-scores').hidden),
          boxConfirm: (() => { const e = q('#m-confirm'); return e ? getComputedStyle(e).display !== 'none' && !e.hidden : false; })(),
        };
        case 'lobbyState': return {
          playActive: !!(q('#scr-play') && q('#scr-play').classList.contains('active')),
          modeButtons: count('#mode-seg button'),
          diffButtons: count('#diff-seg button'),
          p1Chars: count('#p1-row .char-card'),
          mapCards: count('#map-grid .map-card'),
          advHidden: q('#adv-panel') ? !!q('#adv-panel').hidden : null,
          advExpanded: q('#adv-toggle') ? q('#adv-toggle').getAttribute('aria-expanded') : null,
          startButton: !!q('#start-btn'),
        };
        case 'pauseState': return {
          pauseVisible: !!(q('#pause') && !q('#pause').hidden),
          clashPauseVisible: !!(q('#pause-modal') && !q('#pause-modal').hidden),
          menuOpen: document.documentElement.classList.contains('menu-open'),
        };
        case 'genericState': {
          const visibility = {};
          for (const sel of genericSelectors) {
            const el = q(sel);
            visibility[sel] = el
              ? { present: true, hidden: !!el.hidden, childCount: el.childNodes ? el.childNodes.length : 0 }
              : { present: false, hidden: true, childCount: 0 };
          }
          return {
            // Visibility/count surface only: timer/score/coin texts are
            // wall-clock values and deliberately excluded here (the
            // normalizer's live-field caliber covers named probes).
            visibility,
            uiChildren: count('#ui > *'),
            bodyClass: String(document.body ? document.body.className || '' : ''),
          };
        }
        case 'titleState': return {
          clashTitle: !!(q('#screen-title') && !q('#screen-title').hidden),
          boxTitleActive: !!(q('#scr-title') && q('#scr-title').classList.contains('active')),
          mainMenuButtons: count('#main-menu button'),
        };
        default: return { unknownProbe: String(name) };
      }
    } catch (e) {
      return { error: String(e && e.message ? e.message : e) };
    }
  }

  return {
    version: 'm2-snapshot/1',
    root: rootEl ? nodeOf(rootEl, 0) : null,
    screens,
    probes,
    url: typeof location !== 'undefined' ? location.href : '',
  };
}
