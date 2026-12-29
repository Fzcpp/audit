/* ==========================================================================
   盒子头 3D · 界面公共层
   设置、排行榜、弹层栈、键盘导航、图标与 Logo。menu.js / hud.js 都建在它之上。
   ========================================================================== */
(function () {
  'use strict';

  var BH = (window.BH = window.BH || {});
  var root = document.documentElement;

  // ------------------------------------------------------------------ utils
  BH.$ = function (sel, ctx) { return (ctx || document).querySelector(sel); };
  BH.$$ = function (sel, ctx) { return Array.prototype.slice.call((ctx || document).querySelectorAll(sel)); };
  BH.el = function (tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  };
  BH.fmt = function (n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
  BH.fmtTime = function (sec) {
    sec = Math.max(0, Math.floor(sec));
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  };
  BH.store = {
    get: function (key, fallback) {
      try {
        var raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) { return fallback; }
    },
    /** 不做 JSON 解析，读取旧版大厅留下的裸字符串。 */
    raw: function (key) {
      try { return localStorage.getItem(key); } catch (e) { return null; }
    },
    set: function (key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 隐私模式下可能不可用 */ }
    },
    remove: function (key) {
      try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    },
  };

  // ------------------------------------------------------------------ shared data
  BH.CHARS = [
    { id: 'swat', name: '特警', desc: '城市封锁线上最后一名巡警。' },
    { id: 'gijoe', name: '军人', desc: '从战场归来，见过更糟的情况。' },
    { id: 'bond', name: '邦德', desc: '西装笔挺，枪法讲究。' },
    { id: 'bambo', name: '班博', desc: '丛林老兵，话少枪准。' },
  ];
  BH.CHAR_IDS = BH.CHARS.map(function (c) { return c.id; });
  BH.LEVELS = [
    [1, '方块房', 'BOXY'], [2, '迷宫', 'MAZEY'], [3, '角斗场', 'GLADIATOR'], [4, '长条房', 'STRIP'],
    [5, '窄室', 'TIGHT'], [6, '柱厅', 'COLUMNS'], [7, '城堡', 'CASTLE'], [8, '大方块房', 'BIG BOXY'],
    [9, '矩形房', 'RECTY'], [10, '拼贴房', 'PATCHY'], [11, '森林方块', 'FOREST BOX'], [12, '窄室 2', 'TIGHT 2'],
    [13, '巨型房', 'MASSIVE'], [14, '细线房', 'THIN LINE'], [15, '四城堡', '4 CASTLES'], [16, '长条阵', 'THE STRIPS'],
    [17, '巨室', 'BIG ONE'], [18, '系列房', 'SERIES'],
  ];
  BH.MODES = { single: '单人', coop: '合作', dm: '死斗' };
  BH.DIFFS = ['入门', '中级', '专家', '噩梦'];
  // 与 Game.ts 的 SetDifficulty 表一致：[起始等级, 起始连杀倍率]。
  BH.DIFF_STARTS = [[1, 1], [10, 10], [20, 30], [35, 50]];
  BH.levelOf = function (n) { return BH.LEVELS[Math.min(18, Math.max(1, n)) - 1]; };
  BH.charOf = function (id) {
    for (var i = 0; i < BH.CHARS.length; i++) if (BH.CHARS[i].id === id) return BH.CHARS[i];
    return BH.CHARS[0];
  };
  BH.pad2 = function (n) { return (n < 10 ? '0' : '') + n; };

  // ------------------------------------------------------------------ icons / logo
  var ICONS = {
    play: '<path d="M8 5v14l11-7z"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    trophy: '<path d="M7 4h10v5a5 5 0 0 1-10 0zM7 6H4v1a3 3 0 0 0 3 3M17 6h3v1a3 3 0 0 1-3 3M12 14v4M8 21h8M9 18h6"/>',
    keys: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
    exit: '<path d="M10 4H5v16h5M14 8l4 4-4 4M9 12h9"/>',
    restart: '<path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v5h5"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="1"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  };
  BH.icon = function (name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + '</svg>';
  };

  // 7×7 像素字形，2 格笔画。逐行合并成一条 path，行间重叠 0.04 避免接缝。
  var GLYPHS = {
    B: ['1111110', '1100011', '1100011', '1111110', '1100011', '1100011', '1111110'],
    O: ['0111110', '1100011', '1100011', '1100011', '1100011', '1100011', '0111110'],
    X: ['1100011', '1100011', '0110110', '0011100', '0110110', '1100011', '1100011'],
    H: ['1100011', '1100011', '1100011', '1111111', '1100011', '1100011', '1100011'],
    E: ['1111111', '1100000', '1100000', '1111110', '1100000', '1100000', '1111111'],
    A: ['0111110', '1100011', '1100011', '1111111', '1100011', '1100011', '1100011'],
    D: ['1111110', '1100011', '1100011', '1100011', '1100011', '1100011', '1111110'],
  };
  function glyphPath(word, y0) {
    var d = '';
    for (var i = 0; i < word.length; i++) {
      var rows = GLYPHS[word[i]], x = i * 8.5;
      for (var r = 0; r < rows.length; r++) {
        var c = 0;
        while (c < 7) {
          if (rows[r][c] !== '1') { c++; continue; }
          var start = c;
          while (c < 7 && rows[r][c] === '1') c++;
          d += 'M' + (x + start) + ' ' + (y0 + r) + 'h' + (c - start) + 'v1.04h-' + (c - start) + 'z';
        }
      }
    }
    return d;
  }
  /**
   * BOXHEAD 像素字标：骨白正面 + 血红挤出厚度。
   * 每层都是独立的 <path>（不用 <use>/<defs>）：被隐藏的子树里的 <use> 引用在
   * Chromium 里不绘制，而加载页恰好是从 visibility:hidden 切回来的。
   */
  BH.logo = function () {
    var d = glyphPath('BOX', 0) + glyphPath('HEAD', 9);
    var out = '';
    for (var i = 7; i >= 1; i--) {
      out += '<path d="' + d + '" transform="translate(' + (i * 0.23) + ' ' + (i * 0.23) + ')" fill="' + (i > 4 ? '#7a1511' : '#c22b22') + '"/>';
    }
    return '<svg viewBox="-0.5 -0.5 34.2 18.7" role="img" aria-label="BOXHEAD">' + out + '<path d="' + d + '" fill="#f4f0e6"/></svg>';
  };

  // ------------------------------------------------------------------ settings
  var SETTINGS_KEY = 'bh_settings_v1';
  var DEFAULTS = {
    renderScale: 1, bloom: true, showFps: false, uiScale: 1,
    autoQuality: true, targetFps: 90,
    blood: true, scorePops: true, autoPause: true, hints: true,
    volMaster: 80, volSfx: 80, volMusic: 60,
  };
  var settings = Object.assign({}, DEFAULTS, BH.store.get(SETTINGS_KEY, {}));
  var onoff = [[false, '关'], [true, '开']];
  var SETTINGS = [
    { tab: 'video', id: 'fullscreen', label: '显示模式', desc: '全屏下体验最佳，也可以随时按 F11 切换', type: 'fullscreen' },
    { tab: 'video', id: 'renderScale', label: '渲染分辨率', desc: '降低后更省性能，画面会略微变糊', type: 'seg', options: [[0.5, '50%'], [0.75, '75%'], [1, '100%']] },
    { tab: 'video', id: 'uiScale', label: '界面缩放', desc: '调整菜单与 HUD 的整体大小', type: 'range', min: 0.8, max: 1.3, step: 0.05, fmt: function (v) { return Math.round(v * 100) + '%'; } },
    { tab: 'video', id: 'bloom', label: '发光特效', desc: '枪口火焰、曳光与爆炸的辉光', type: 'seg', options: onoff },
    { tab: 'video', id: 'autoQuality', label: '自动性能调节', desc: '按目标帧率自动升降画质，优先保证流畅', type: 'seg', options: onoff },
    { tab: 'video', id: 'targetFps', label: '目标帧率', desc: '自动调节会尽量达到这个帧率', type: 'seg', options: [[60, '60'], [90, '90'], [120, '120'], [144, '144']] },
    { tab: 'video', id: 'showFps', label: '显示帧率', desc: '在画面右上角显示当前帧率与画质档位', type: 'seg', options: onoff },
    { tab: 'game', id: 'blood', label: '地面血迹', desc: '关闭后不再渲染血迹，重新开始后生效', type: 'seg', options: onoff },
    { tab: 'game', id: 'scorePops', label: '得分飘字', desc: '击杀时在画面上飘出本次得分', type: 'seg', options: onoff },
    { tab: 'game', id: 'autoPause', label: '自动暂停', desc: '切到别的窗口或标签页时自动暂停', type: 'seg', options: onoff },
    { tab: 'game', id: 'hints', label: '开局操作提示', desc: '每局开始时在底部显示按键说明', type: 'seg', options: onoff },
    { tab: 'audio', id: 'volMaster', label: '主音量', type: 'range', min: 0, max: 100, step: 5, fmt: function (v) { return v + '%'; } },
    { tab: 'audio', id: 'volSfx', label: '音效', type: 'range', min: 0, max: 100, step: 5, fmt: function (v) { return v + '%'; } },
    { tab: 'audio', id: 'volMusic', label: '音乐', type: 'range', min: 0, max: 100, step: 5, fmt: function (v) { return v + '%'; } },
  ];

  function applySettings() {
    root.style.setProperty('--ui-scale', settings.uiScale);
    root.classList.toggle('show-fps', !!settings.showFps);
  }
  BH.settings = {
    get: function () { return settings; },
    set: function (id, value) {
      if (settings[id] === value) return;
      settings[id] = value;
      BH.store.set(SETTINGS_KEY, settings);
      applySettings();
      window.dispatchEvent(new CustomEvent('bh:settings', { detail: settings }));
    },
  };
  applySettings();

  BH.fullscreen = {
    is: function () { return !!document.fullscreenElement; },
    toggle: function () {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (root.requestFullscreen) root.requestFullscreen().catch(function () { BH.toast('浏览器拒绝了全屏请求'); });
    },
  };

  /** 分段选择控件。options: [[value, label], ...] */
  BH.seg = function (options, value, onChange, cls) {
    var box = BH.el('div', 'seg' + (cls ? ' ' + cls : ''));
    options.forEach(function (opt) {
      var b = BH.el('button', opt[0] === value ? 'sel' : '', opt[1]);
      b.type = 'button';
      b.addEventListener('click', function () {
        if (b.classList.contains('sel')) return;
        BH.$$('button', box).forEach(function (x) { x.classList.remove('sel'); });
        b.classList.add('sel');
        onChange(opt[0]);
      });
      box.appendChild(b);
    });
    return box;
  };

  var fsSeg = null;
  function renderSettings(tab) {
    var body = document.getElementById('set-body');
    if (!body) return;
    body.setAttribute('data-tab', tab);
    BH.$$('#set-tabs button').forEach(function (b) { b.classList.toggle('sel', b.getAttribute('data-tab') === tab); });
    body.innerHTML = '';
    if (tab === 'audio') {
      body.appendChild(BH.el('div', 'tab-note', '音效取自原作 SWF。浏览器要求先点击或按键才会开始播放；音量调整即时生效。'));
    }
    SETTINGS.filter(function (s) { return s.tab === tab; }).forEach(function (s) {
      var row = BH.el('div', 'set-row');
      row.appendChild(BH.el('div', 't', s.label));
      var c = BH.el('div', 'c');
      row.appendChild(c);
      if (s.desc) row.appendChild(BH.el('div', 'd', s.desc));
      if (s.type === 'seg') {
        c.appendChild(BH.seg(s.options, settings[s.id], function (v) { BH.settings.set(s.id, v); }));
      } else if (s.type === 'range') {
        var input = BH.el('input');
        input.type = 'range';
        input.min = s.min; input.max = s.max; input.step = s.step;
        input.value = settings[s.id];
        input.setAttribute('aria-label', s.label);
        var val = BH.el('span', 'val', s.fmt(Number(settings[s.id])));
        input.addEventListener('input', function () {
          var v = Number(input.value);
          val.textContent = s.fmt(v);
          BH.settings.set(s.id, v);
        });
        c.appendChild(input);
        c.appendChild(val);
      } else if (s.type === 'fullscreen') {
        var fs = BH.seg([[false, '窗口'], [true, '全屏']], BH.fullscreen.is(), function () { BH.fullscreen.toggle(); });
        fsSeg = { refresh: function () {
          var on = BH.fullscreen.is();
          BH.$$('button', fs).forEach(function (b, i) { b.classList.toggle('sel', (i === 1) === on); });
        } };
        c.appendChild(fs);
      }
      body.appendChild(row);
    });
  }
  document.addEventListener('fullscreenchange', function () { if (fsSeg) fsSeg.refresh(); });
  BH.openSettings = function () {
    renderSettings('video');
    BH.modal.open('settings');
  };
  BH.renderSettings = renderSettings;

  // ------------------------------------------------------------------ lobby config
  var LOBBY_KEY = 'bh_lobby_v1';
  var LOBBY_DEFAULTS = { mode: 'single', p1: 'swat', p2: 'gijoe', level: 3, diff: 0, speed: 1, friendly: 0, collisions: 1, devils: 1, games: 2 };
  BH.lobby = {
    defaults: function () { return Object.assign({}, LOBBY_DEFAULTS); },
    /** 大厅配置 → gameDemo.ts 的 LaunchConfig（难度字段名不同）。 */
    toLaunch: function (cfg) {
      return {
        mode: cfg.mode, level: cfg.level, p1: cfg.p1, p2: cfg.p2,
        difficulty: cfg.diff, speed: cfg.speed, friendly: cfg.friendly,
        collisions: cfg.collisions, devils: cfg.devils, games: cfg.games,
      };
    },
    load: function () {
      var saved = BH.store.get(LOBBY_KEY, null);
      if (!saved) {
        // 旧版大厅用分散的字符串键保存，逐个迁移。
        var old = function (k, d) { var v = BH.store.raw(k); return v == null ? d : v; };
        saved = {
          mode: old('bh_mode', LOBBY_DEFAULTS.mode), p1: old('bh_p1', LOBBY_DEFAULTS.p1), p2: old('bh_p2', LOBBY_DEFAULTS.p2),
          level: Number(old('bh_level', LOBBY_DEFAULTS.level)), diff: Number(old('bh_difficulty', LOBBY_DEFAULTS.diff)),
          speed: Number(old('bh_speed', 1)), friendly: Number(old('bh_friendly', 0)),
          collisions: Number(old('bh_collisions', 1)), devils: Number(old('bh_devils', 1)), games: Number(old('bh_games', 2)),
        };
      }
      var cfg = Object.assign({}, LOBBY_DEFAULTS, saved);
      if (!BH.MODES[cfg.mode]) cfg.mode = 'single';
      if (BH.CHAR_IDS.indexOf(cfg.p1) < 0) cfg.p1 = 'swat';
      if (BH.CHAR_IDS.indexOf(cfg.p2) < 0) cfg.p2 = 'gijoe';
      cfg.level = Math.min(18, Math.max(1, Math.round(cfg.level) || 1));
      cfg.diff = Math.min(3, Math.max(0, Math.round(cfg.diff) || 0));
      if ([0.5, 1, 2].indexOf(cfg.speed) < 0) cfg.speed = 1;
      cfg.friendly = cfg.friendly ? 1 : 0;
      cfg.collisions = cfg.collisions ? 1 : 0;
      cfg.devils = cfg.devils ? 1 : 0;
      cfg.games = Math.min(4, Math.max(1, Math.round(cfg.games) || 2));
      return cfg;
    },
    save: function (cfg) { BH.store.set(LOBBY_KEY, cfg); },
  };

  // ------------------------------------------------------------------ leaderboard
  var SCORES_KEY = 'bh_scores_v2';
  var LEGACY_KEY = 'bh_highscores';
  var MAX_SCORES = 100;
  function readScores() {
    var list = BH.store.get(SCORES_KEY, null);
    if (list) return list;
    // 旧格式只有 { score, level(中文名), mode(中文) }，补齐后迁到新键。
    var legacy = BH.store.get(LEGACY_KEY, []);
    list = legacy.map(function (e) {
      var lv = BH.LEVELS.filter(function (l) { return l[1] === e.level; })[0];
      var mode = Object.keys(BH.MODES).filter(function (k) { return BH.MODES[k] === e.mode; })[0] || 'single';
      return { score: e.score, kills: 0, time: 0, mult: 0, wave: 0, map: lv ? lv[0] : 1, mode: mode, diff: 0, chars: [], date: 0 };
    });
    BH.store.set(SCORES_KEY, list);
    return list;
  }
  function byScore(a, b) { return b.score - a.score || a.time - b.time; }
  BH.scores = {
    /** mode 为空则返回全部；只保留每个模式的前 50 条。 */
    list: function (mode) {
      return readScores().filter(function (e) { return !mode || e.mode === mode; }).sort(byScore).slice(0, 50);
    },
    /** 记录一局（死斗不计分，不记录）。返回 { rank, record }。 */
    add: function (entry) {
      var list = readScores();
      var prevBest = 0;
      list.forEach(function (e) { if (e.map === entry.map && e.mode === entry.mode && e.score > prevBest) prevBest = e.score; });
      list.push(entry);
      list.sort(byScore);
      if (list.length > MAX_SCORES) list.length = MAX_SCORES;
      BH.store.set(SCORES_KEY, list);
      var rank = 0;
      list.forEach(function (e, i) { if (e === entry) rank = i + 1; });
      return { rank: rank, record: entry.score > prevBest };
    },
    best: function (map, mode) {
      var best = null;
      readScores().forEach(function (e) {
        if (e.map === map && e.mode === mode && (!best || e.score > best.score)) best = e;
      });
      return best;
    },
    clear: function () { BH.store.remove(SCORES_KEY); BH.store.remove(LEGACY_KEY); },
  };

  // ------------------------------------------------------------------ 3D stage state
  BH.stage = { p1: 'swat', p2: null, view: 'title' };
  BH.setCast = function (p1, p2) {
    if (BH.stage.p1 === p1 && BH.stage.p2 === p2) return;
    BH.stage.p1 = p1;
    BH.stage.p2 = p2;
    window.dispatchEvent(new CustomEvent('bh:cast', { detail: { p1: p1, p2: p2 } }));
  };
  BH.setView = function (view) {
    BH.stage.view = view;
    window.dispatchEvent(new CustomEvent('bh:view', { detail: { view: view } }));
  };

  // ------------------------------------------------------------------ toasts
  BH.toast = function (text) {
    var box = document.getElementById('toasts');
    if (!box) return;
    var t = BH.el('div', 'ui-toast');
    t.textContent = text;
    box.appendChild(t);
    setTimeout(function () { t.classList.add('out'); }, 2600);
    setTimeout(function () { t.remove(); }, 2900);
  };

  // ------------------------------------------------------------------ modals
  var modalStack = [];
  function focusables(scope) {
    return BH.$$('button, input, select, textarea, [tabindex]', scope).filter(function (el) {
      return !el.disabled && el.tabIndex !== -1 && el.getClientRects().length > 0;
    });
  }
  BH.focusables = focusables;

  function syncMenuOpen() {
    var inGame = root.classList.contains('in-game');
    var pause = document.getElementById('pause');
    var results = document.getElementById('results');
    var overlay = (pause && !pause.hidden) || (results && !results.hidden);
    root.classList.toggle('menu-open', !inGame || overlay || modalStack.length > 0);
  }
  BH.syncMenuOpen = syncMenuOpen;

  BH.modal = {
    open: function (name) {
      var el = document.getElementById('m-' + name);
      if (!el || (modalStack.length && modalStack[modalStack.length - 1].name === name)) return;
      var opener = document.activeElement;
      el.hidden = false;
      modalStack.push({ name: name, el: el, opener: opener });
      syncMenuOpen();
      var first = el.querySelector('[data-autofocus]') || focusables(el)[0];
      if (first) first.focus({ preventScroll: true });
    },
    close: function () {
      var top = modalStack.pop();
      if (!top) return;
      top.el.hidden = true;
      if (top.opener && document.contains(top.opener) && top.opener.getClientRects().length) {
        top.opener.focus({ preventScroll: true });
      }
      syncMenuOpen();
    },
    top: function () { return modalStack.length ? modalStack[modalStack.length - 1] : null; },
    isOpen: function (name) {
      return modalStack.some(function (m) { return m.name === name; });
    },
  };
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-close]') : null;
    if (t) BH.modal.close();
  });

  BH.confirm = function (title, text, okLabel, onOk) {
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-text').textContent = text;
    var ok = document.getElementById('confirm-ok');
    ok.textContent = okLabel;
    ok.onclick = function () { BH.modal.close(); onOk(); };
    BH.modal.open('confirm');
    ok.focus({ preventScroll: true });
  };

  // ------------------------------------------------------------------ screens
  BH.back = {};
  BH.hotkeys = {};
  // 没有默认焦点的屏幕（大厅）仍允许直接按 Enter 执行主操作。
  BH.enterDefault = {};
  BH.screen = {
    show: function (name) {
      BH.$$('.screen').forEach(function (s) { s.classList.toggle('active', s.id === 'scr-' + name); });
      BH.setView(name === 'play' ? 'lobby' : 'title');
      var scr = document.getElementById('scr-' + name);
      // 只有显式标了 data-autofocus 的屏幕才给默认焦点；大厅不抢焦点，
      // 否则「开始游戏」一进入就亮着，黄色主按钮会显得发白。
      var first = scr && scr.querySelector('[data-autofocus]');
      if (first) first.focus({ preventScroll: true });
      else if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      syncMenuOpen();
    },
  };

  // ------------------------------------------------------------------ keyboard navigation
  // 菜单打开时由这里接管全部按键（游戏不会收到），方向键按屏幕位置在控件间移动。
  function navScope() {
    var top = BH.modal.top();
    if (top) return top.el;
    var pause = document.getElementById('pause');
    if (pause && !pause.hidden) return pause;
    var results = document.getElementById('results');
    if (results && !results.hidden) return results;
    if (root.classList.contains('in-game')) return null;
    return document.querySelector('.screen.active');
  }
  BH.navScope = navScope;

  var DIRS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  function move(dir) {
    var scope = navScope();
    if (!scope) return;
    var list = focusables(scope);
    if (!list.length) return;
    var cur = document.activeElement;
    if (!cur || !scope.contains(cur)) { list[0].focus(); return; }
    var a = cur.getBoundingClientRect();
    var ax = (a.left + a.right) / 2, ay = (a.top + a.bottom) / 2;
    var horiz = dir === 'left' || dir === 'right';
    var sign = dir === 'right' || dir === 'down' ? 1 : -1;
    var best = null, bestCost = Infinity;
    list.forEach(function (el) {
      if (el === cur) return;
      var r = el.getBoundingClientRect();
      var dx = (r.left + r.right) / 2 - ax, dy = (r.top + r.bottom) / 2 - ay;
      var primary = (horiz ? dx : dy) * sign;
      if (primary < 2) return;
      var secondary = Math.abs(horiz ? dy : dx);
      var overlap = horiz ? (r.bottom > a.top + 1 && r.top < a.bottom - 1) : (r.right > a.left + 1 && r.left < a.right - 1);
      var cost = primary + (overlap ? secondary * 0.3 : 600 + secondary * 2);
      if (cost < bestCost) { bestCost = cost; best = el; }
    });
    if (best) best.focus();
  }

  window.addEventListener('keydown', function (e) {
    var scope = navScope();
    if (!scope) return;
    e.stopImmediatePropagation();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var active = document.activeElement;
    var dir = DIRS[e.key];
    if (dir) {
      // 滑块自己要用左右键。
      if (active && active.type === 'range' && (dir === 'left' || dir === 'right')) return;
      e.preventDefault();
      move(dir);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (BH.modal.top()) BH.modal.close();
      else {
        var back = BH.back[scope.getAttribute('data-back')];
        if (back) back();
      }
      return;
    }
    if (e.key === 'Tab') {
      var list = focusables(scope);
      if (!list.length) return;
      var i = list.indexOf(active);
      if (i < 0) { e.preventDefault(); list[0].focus(); }
      else if (e.shiftKey && i === 0) { e.preventDefault(); list[list.length - 1].focus(); }
      else if (!e.shiftKey && i === list.length - 1) { e.preventDefault(); list[0].focus(); }
      return;
    }
    if (e.key === 'Enter') {
      var inScope = active && scope.contains(active) && active !== document.body;
      if (!inScope) {
        var enter = BH.enterDefault[scope.id];
        if (enter) { e.preventDefault(); enter(); return; }
      }
    }
    var hot = BH.modal.top() ? null : BH.hotkeys[e.key.toLowerCase()];
    if (hot && hot()) e.preventDefault();
  }, true);

  window.addEventListener('keyup', function (e) {
    if (navScope()) e.stopImmediatePropagation();
  }, true);

  // 悬浮态完全交给 CSS :hover：移开鼠标就消失。焦点态只由键盘 / 点击产生，
  // 不再让 pointermove 抢焦点，否则高亮会粘在上一个悬停的按钮上。
  // ------------------------------------------------------------------ game lifecycle
  var TIPS = [
    '连杀倍率越高，解锁越快', '别停下：倍率会随时间衰减', '油桶和手雷能一次清掉一片',
    '每快速连杀 5 次掉落补给', '恶魔会远程攻击，优先处理', '轨道枪能穿透一整排僵尸',
    '假墙可以堵住路口', '充能包打光后再开火，会引爆放下的充能包',
  ];
  window.addEventListener('bh:loading', function () {
    var tip = document.getElementById('load-tip');
    if (tip) tip.textContent = TIPS[Math.floor(Math.random() * TIPS.length)];
  });
  BH.startGame = function (launch) {
    if (!window.__bh || !window.__bh.ready) {
      BH.toast('游戏引擎尚未加载完成，请检查网络后刷新页面。');
      return;
    }
    window.__bh.start(launch);
  };
  BH.quitToMenu = function () {
    if (window.__bh) window.__bh.stop();
  };
  window.addEventListener('bh:ready', function () {
    root.classList.add('in-game');
    syncMenuOpen();
  });
  window.addEventListener('bh:stop', function () {
    root.classList.remove('in-game');
    BH.screen.show('title');
  });
  window.addEventListener('bh:error', function (e) {
    root.classList.remove('in-game');
    var msg = e.detail && e.detail.message ? e.detail.message : '未知错误';
    BH.toast('加载失败：' + msg);
    syncMenuOpen();
  });
})();
