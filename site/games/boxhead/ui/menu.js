/* ==========================================================================
   菜单层：标题页、大厅，以及排行榜弹层。
   ========================================================================== */
(function () {
  'use strict';

  var BH = window.BH;
  var $ = BH.$, $$ = BH.$$;
  var root = document.documentElement;
  var cfg = BH.lobby.load();

  var MODE_INFO = {
    single: {
      title: '单人模式',
      desc: '独自面对尸潮，尽可能活得更久、拿到更高的分数。',
      tips: ['连杀倍率每次击杀 +1，停手就会逐级衰减', '倍率到达阈值时解锁新武器与强化', '清空一波后等级提升，僵尸更多更快'],
    },
    coop: {
      title: '合作模式',
      desc: '两人共用一把键盘并肩作战，共享弹药与补给。',
      tips: ['P1 用方向键和鼠标，P2 用 WASD 和空格', '只要还有一人存活就能继续', '补给会优先给最缺弹药或生命的人'],
    },
    dm: {
      title: '死斗模式',
      desc: '双人对战，先达到目标击杀数的一方获胜。',
      tips: ['所有武器开局即可使用，没有连杀倍率', '被击杀后会在出生点重生', '场地里的油桶和补给会定时刷新'],
    },
  };

  // ------------------------------------------------------------------ static bits
  $$('[data-icon]').forEach(function (e) { e.innerHTML = BH.icon(e.getAttribute('data-icon')); });
  $('#logo').innerHTML = BH.logo();
  $('#logo-load').innerHTML = BH.logo();
  // 菜单脚本执行时，后面那个 module 脚本标签还没进 DOM，所以等解析结束再读。
  window.addEventListener('DOMContentLoaded', function () {
    var script = $('script[src*="game-demo.js"]');
    var build = script && /game-demo\.js\?v=(\d+)/.exec(script.getAttribute('src'));
    $('#build-tag').textContent = build ? 'BUILD ' + build[1] : '';

    // module 脚本此时已执行，__bh.thumb 可用。从关卡 GLB 离屏渲染缩略图，
    // 不再下载预烘焙 PNG；失败时去掉空 img，交给 CSS 占位。
    $$('#map-grid .map-card').forEach(function (b) {
      var img = b.querySelector('img');
      if (!img) return;
      var n = Number(b.getAttribute('data-level'));
      if (window.__bh && typeof window.__bh.thumb === 'function') {
        window.__bh.thumb(n).then(function (url) { img.src = url; })
          .catch(function () { img.remove(); });
      } else {
        img.remove();
      }
    });

    // 角色立绘同样改为离屏渲染，填充卡片与静态 fallback。
    $$('[data-portrait]').forEach(function (img) {
      setPortrait(img, img.getAttribute('data-portrait'));
    });
    setPortrait($('#fallback-p1'), BH.charOf(cfg.p1).id);
    setPortrait($('#fallback-p2'), BH.charOf(cfg.p2).id);
  });

  // 立绘由 three.js 从角色 GLB 离屏渲染；module 未就绪时留空，稍后补填。
  function setPortrait(img, id) {
    if (!img || !window.__bh || typeof window.__bh.portrait !== 'function') return;
    window.__bh.portrait(id).then(function (url) { img.src = url; }).catch(function () {});
  }

  // ------------------------------------------------------------------ lobby
  function buildChars(rowId, key) {
    var row = $(rowId);
    BH.CHARS.forEach(function (c) {
      var b = BH.el('button', 'char-card cut',
        '<span class="tag">' + (key === 'p1' ? 'P1' : 'P2') + '</span>' +
        '<img alt="" data-portrait="' + c.id + '">' +
        '<span class="nm">' + c.name + '</span>');
      b.type = 'button';
      b.setAttribute('data-char', c.id);
      b.addEventListener('click', function () {
        // 双人模式下两个玩家不能是同一个角色：点到对方的角色就直接互换。
        var other = key === 'p1' ? 'p2' : 'p1';
        if (cfg.mode !== 'single' && cfg[other] === c.id) cfg[other] = cfg[key];
        cfg[key] = c.id;
        BH.lobby.save(cfg);
        refresh();
      });
      row.appendChild(b);
    });
  }

  function buildMaps() {
    var grid = $('#map-grid');
    BH.LEVELS.forEach(function (l) {
      var b = BH.el('button', 'map-card cut',
        '<span class="no">' + BH.pad2(l[0]) + '</span>' +
        '<span class="nm">' + l[1] + '</span>');
      var img = BH.el('img');
      img.alt = '';
      b.insertBefore(img, b.querySelector('.nm'));
      b.type = 'button';
      b.setAttribute('data-level', String(l[0]));
      b.addEventListener('click', function () {
        cfg.level = l[0];
        BH.lobby.save(cfg);
        refresh();
      });
      grid.appendChild(b);
    });
  }

  function mark(sel, attr, value) {
    $$(sel).forEach(function (b) {
      var on = b.getAttribute(attr) === String(value);
      b.classList.toggle('sel', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /** 切换模式 / 读取旧配置后，保证双人模式下两人角色不重复。 */
  function ensureDistinct() {
    if (cfg.mode === 'single' || cfg.p1 !== cfg.p2) return false;
    for (var i = 0; i < BH.CHARS.length; i++) {
      if (BH.CHARS[i].id !== cfg.p1) {
        cfg.p2 = BH.CHARS[i].id;
        return true;
      }
    }
    return false;
  }

  function refresh() {
    if (ensureDistinct()) BH.lobby.save(cfg);
    var single = cfg.mode === 'single';
    var dm = cfg.mode === 'dm';
    var c1 = BH.charOf(cfg.p1), c2 = BH.charOf(cfg.p2);
    var lv = BH.levelOf(cfg.level);

    mark('#p1-row .char-card', 'data-char', cfg.p1);
    mark('#p2-row .char-card', 'data-char', cfg.p2);
    mark('#map-grid .map-card', 'data-level', cfg.level);
    $('#p1-name').textContent = c1.name;
    $('#p2-name').textContent = c2.name;

    // 单人模式不出现任何 P2 控件。
    $('#p2-panel').hidden = single;
    $('#plate-p2').hidden = single;
    $('#fallback-p2').hidden = single;
    $('#row-friendly').hidden = cfg.mode !== 'coop';
    $('#row-devils').hidden = dm;
    $('#diff-box').hidden = dm;
    $('#goal-box').hidden = !dm;
    if (single) $('#adv-panel').hidden = true;
    $('#adv-toggle').setAttribute('aria-expanded', $('#adv-panel').hidden ? 'false' : 'true');

    var info = MODE_INFO[cfg.mode];
    $('#mode-title').textContent = info.title;
    $('#mode-desc').textContent = info.desc;
    var tips = $('#mode-tips');
    tips.innerHTML = '';
    info.tips.forEach(function (t) { tips.appendChild(BH.el('li', '', t)); });

    $('#plate-p1-name').textContent = c1.name;
    $('#plate-p1-desc').textContent = c1.desc;
    $('#plate-p2-name').textContent = c2.name;
    $('#plate-p2-desc').textContent = c2.desc;
    setPortrait($('#fallback-p1'), c1.id);
    setPortrait($('#fallback-p2'), c2.id);

    $('#map-name').textContent = BH.pad2(lv[0]) + ' · ' + lv[1] + ' ' + lv[2];
    var best = BH.scores.best(cfg.level, cfg.mode);
    $('#map-best').innerHTML = dm
      ? '死斗不计入排行榜'
      : (best ? '本图最佳 <b>' + BH.fmt(best.score) + '</b>' : '本图还没有记录');
    var start = BH.DIFF_STARTS[cfg.diff];
    $('#diff-info').innerHTML = '起始等级 <b>' + start[0] + '</b> · 起始倍率 <b>x' + start[1] + '</b>';

    $('#quick-sub').textContent = BH.pad2(lv[0]) + ' ' + lv[1] + ' · ' +
      (dm ? '死斗 · 先到 ' + [5, 10, 20, 50][cfg.games - 1] + ' 分' : BH.MODES[cfg.mode] + ' · ' + BH.DIFFS[cfg.diff]);
    BH.setCast(cfg.p1, single ? null : cfg.p2);
  }

  buildChars('#p1-row', 'p1');
  buildChars('#p2-row', 'p2');
  buildMaps();
  $('#mode-seg').appendChild(BH.seg([['single', '单人'], ['coop', '合作'], ['dm', '死斗']], cfg.mode, function (v) {
    cfg.mode = v;
    BH.lobby.save(cfg);
    refresh();
  }, 'seg-lg'));
  $('#diff-seg').appendChild(BH.seg([[0, '入门'], [1, '中级'], [2, '专家'], [3, '噩梦']], cfg.diff, function (v) {
    cfg.diff = v;
    BH.lobby.save(cfg);
    refresh();
  }));
  $('#goal-seg').appendChild(BH.seg([[1, '5 分'], [2, '10 分'], [3, '20 分'], [4, '50 分']], cfg.games, function (v) {
    cfg.games = v;
    BH.lobby.save(cfg);
    refresh();
  }));
  $('#opt-speed').appendChild(BH.seg([[0.5, '慢速'], [1, '正常'], [2, '快速']], cfg.speed, function (v) {
    cfg.speed = v;
    BH.lobby.save(cfg);
  }));
  $('#opt-friendly').appendChild(BH.seg([[0, '关'], [1, '开']], cfg.friendly, function (v) {
    cfg.friendly = v;
    BH.lobby.save(cfg);
  }));
  $('#opt-collisions').appendChild(BH.seg([[1, '开'], [0, '关']], cfg.collisions, function (v) {
    cfg.collisions = v;
    BH.lobby.save(cfg);
  }));
  $('#opt-devils').appendChild(BH.seg([[1, '开'], [0, '关']], cfg.devils, function (v) {
    cfg.devils = v;
    BH.lobby.save(cfg);
  }));

  $('#adv-toggle').addEventListener('click', function () {
    var panel = $('#adv-panel');
    panel.hidden = !panel.hidden;
    this.setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
  });

  function launch() {
    $('#adv-panel').hidden = true;
    $('#adv-toggle').setAttribute('aria-expanded', 'false');
    BH.startGame(BH.lobby.toLaunch(cfg));
  }
  $('#start-btn').addEventListener('click', launch);
  BH.enterDefault['scr-play'] = launch;

  BH.back.title = function () {
    var panel = $('#adv-panel');
    if (!panel.hidden) {
      panel.hidden = true;
      $('#adv-toggle').setAttribute('aria-expanded', 'false');
      $('#adv-toggle').focus({ preventScroll: true });
      return;
    }
    BH.screen.show('title');
  };
  $('#play-back').addEventListener('click', function () { BH.back.title(); });

  // ------------------------------------------------------------------ title
  // 嵌入 lowpoly-game 总站时，把“退出游戏”交还给父页面；独立打开时保持原行为。
  var embedded = false;
  try { embedded = window.parent && window.parent !== window; } catch (e) { embedded = false; }
  function postToHost(type) {
    if (!embedded) return false;
    try { window.parent.postMessage({ type: type, game: 'boxhead' }, '*'); } catch (e) { return false; }
    return true;
  }
  function quit() {
    if (postToHost('lowpoly:exit')) return;
    window.close();
    // 浏览器标签页不允许脚本自行关闭；Electron 之类的壳里上面那行已经够了。
    setTimeout(function () { BH.toast('浏览器不允许页面自行关闭，请直接关闭游戏窗口。'); }, 250);
  }

  $('#main-menu').addEventListener('click', function (e) {
    var b = e.target.closest('[data-act]');
    if (!b) return;
    switch (b.getAttribute('data-act')) {
      case 'play': BH.screen.show('play'); break;
      case 'quick': launch(); break;
      case 'settings': BH.openSettings(); break;
      case 'scores': BH.openScores(); break;
      case 'help': BH.modal.open('help'); break;
      case 'quit': quit(); break;
    }
  });

  // ------------------------------------------------------------------ settings tabs
  $('#set-tabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-tab]');
    if (b) BH.renderSettings(b.getAttribute('data-tab'));
  });

  // ------------------------------------------------------------------ leaderboard
  var scoreMode = 'all';
  function fmtDate(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return d.getFullYear() + '-' + BH.pad2(d.getMonth() + 1) + '-' + BH.pad2(d.getDate());
  }
  function renderScores() {
    var list = BH.scores.list(scoreMode === 'all' ? null : scoreMode);
    var rows = $('#score-rows');
    rows.innerHTML = '';
    $('#score-table').hidden = !list.length;
    $('#score-empty').hidden = !!list.length;
    $$('#score-tabs button').forEach(function (b) { b.classList.toggle('sel', b.getAttribute('data-mode') === scoreMode); });
    list.forEach(function (e, i) {
      var lv = BH.levelOf(e.map);
      var tr = BH.el('tr', i === 0 ? 'top' : '');
      var cells = [
        [String(i + 1), 'rk'],
        [BH.fmt(e.score), 'num'],
        [BH.pad2(lv[0]) + ' ' + lv[1], ''],
        [BH.MODES[e.mode] || '', ''],
        [BH.DIFFS[e.diff] || '', ''],
        [String(e.kills || 0), 'num'],
        [BH.fmtTime(e.time || 0), 'num'],
        [fmtDate(e.date), ''],
      ];
      cells.forEach(function (c) {
        var td = BH.el('td', c[1]);
        td.textContent = c[0];
        tr.appendChild(td);
      });
      rows.appendChild(tr);
    });
  }
  BH.openScores = function () {
    renderScores();
    BH.modal.open('scores');
  };
  $('#score-tabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-mode]');
    if (!b) return;
    scoreMode = b.getAttribute('data-mode');
    renderScores();
  });
  $('#score-clear').addEventListener('click', function () {
    BH.confirm('清空记录', '所有本地排行榜记录都会被删除，无法恢复。', '清空', function () {
      BH.scores.clear();
      renderScores();
      BH.toast('排行榜已清空');
    });
  });

  // ------------------------------------------------------------------ boot
  if (embedded) {
    var quitBtn = $('#main-menu [data-act="quit"]');
    if (quitBtn) quitBtn.innerHTML = '<span data-icon="back"></span>返回游戏厅';
    postToHost('lowpoly:ready');
  }
  refresh();
  if (!root.classList.contains('in-game')) BH.screen.show('title');
})();
