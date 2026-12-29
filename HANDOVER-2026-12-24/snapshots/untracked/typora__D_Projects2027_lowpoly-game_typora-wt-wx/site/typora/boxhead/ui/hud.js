/* ==========================================================================
   对局界面：HUD、暂停、结算。
   数据来自 Game.getHud()（每帧快照）和 Game.on()（事件），不反向依赖 DOM 结构。
   ========================================================================== */
(function () {
  'use strict';

  var BH = window.BH;
  var $ = BH.$;
  var root = document.documentElement;

  var game = null;
  var config = null;
  var unsub = null;
  var token = 0; // 每次 attach/detach 自增，过期的定时器据此作废
  var last = {};
  var slots = [];
  var hitFlip = false;
  var qualityTier = 0;
  var qualityNames = ['满画质', '高', '中', '低'];
  var resultsTimer = 0;
  var hintsTimer = 0;
  var fpsFrames = 0;
  var fpsTime = 0;

  var el = {
    score: $('#h-score'), kills: $('#h-kills'), time: $('#h-time'),
    combo: $('#h-combo'), multWrap: $('#h-mult-wrap'), mult: $('#h-mult'), multBar: $('#h-mult-bar'), next: $('#h-next'),
    dm: $('#h-dm'), f1: $('#h-f1'), f2: $('#h-f2'), goalBox: $('#h-goal-box'), goal: $('#h-goal'),
    toasts: $('#h-toasts'), wave: $('#h-wave'), zombies: $('#h-zombies'),
    hud: $('#hud'), slots: $('#h-slots'), banner: $('#h-banner'), hints: $('#h-hints'), ally: $('#h-ally'), fps: $('#h-fps'),
    vignette: $('#vignette'), vignetteLow: $('#vignette-low'), pops: $('#pops'), cross: $('#crosshair'),
    pause: $('#pause'), pauseKicker: $('#pause-kicker'), results: $('#results'),
    p: {
      p1: { box: $('#h-p1'), face: $('#h-p1-face'), name: $('#h-p1-name'), hp: $('#h-p1-hp'), bar: $('#h-p1-bar'), weapon: $('#h-p1-weapon'), ammo: $('#h-p1-ammo') },
      p2: { box: $('#h-p2'), face: $('#h-p2-face'), name: $('#h-p2-name'), hp: $('#h-p2-hp'), bar: $('#h-p2-bar'), weapon: $('#h-p2-weapon'), ammo: $('#h-p2-ammo') },
    },
  };

  function set(key, value, apply) {
    if (last[key] === value) return;
    last[key] = value;
    apply(value);
  }

  /** 重新触发一个 CSS 动画类。 */
  function restart(node, cls) {
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
  }

  function describe(c) {
    var lv = BH.levelOf(c.level);
    return BH.pad2(lv[0]) + ' · ' + lv[1] + ' · ' + BH.MODES[c.mode] + ' · ' + BH.DIFFS[c.difficulty];
  }

  // ------------------------------------------------------------------ HUD
  function renderPlayer(key, p) {
    var e = el.p[key];
    if (!p) {
      set(key + 'hidden', true, function () { e.box.hidden = true; });
      return;
    }
    set(key + 'hidden', false, function () { e.box.hidden = false; });
    set(key + 'char', p.charId, function (v) {
      if (window.__bh && typeof window.__bh.portrait === 'function') {
        window.__bh.portrait(v).then(function (url) { e.face.src = url; }).catch(function () {});
      }
      e.name.textContent = BH.charOf(v).name;
    });
    var ratio = p.maxHealth > 0 ? p.health / p.maxHealth : 0;
    var width = Math.round(ratio * 200) / 2;
    set(key + 'bar', width, function (v) { e.bar.style.width = v + '%'; });
    var state = !p.alive ? 'dead' : ratio > 0.55 ? 'ok' : ratio > 0.3 ? 'mid' : 'low';
    set(key + 'state', state, function (v) {
      e.box.classList.toggle('mid', v === 'mid');
      e.box.classList.toggle('low', v === 'low');
      e.box.classList.toggle('dead', v === 'dead');
    });
    // 死斗里阵亡后显示重生倒计时。
    var hpText = p.alive ? String(p.health) : (p.respawn > 0 ? '重生 ' + p.respawn.toFixed(1) : '阵亡');
    set(key + 'hp', hpText, function (v) { e.hp.textContent = v; });
    set(key + 'weapon', p.weaponId, function () { e.weapon.textContent = p.weaponName; });
    var charging = p.chargeRatio > 0;
    var ammo = charging ? '蓄力 ' + Math.round(p.chargeRatio * 100) + '%'
      : p.ammoMax === Infinity ? '∞' : p.ammo + ' / ' + p.ammoMax;
    set(key + 'ammo', ammo, function (v) { e.ammo.textContent = v; });
    set(key + 'charging', charging, function (v) { e.ammo.classList.toggle('charging', v); });
    set(key + 'empty', !charging && p.ammoMax !== Infinity && p.ammo <= 0, function (v) { e.ammo.classList.toggle('empty', v); });
  }

  function renderSlots(p) {
    if (!p) return;
    if (slots.length !== p.weapons.length) {
      el.slots.innerHTML = '';
      slots = p.weapons.map(function (w) {
        var box = BH.el('div', 'slot', '<span class="k">' + (w.key == null ? '' : w.key) + '</span><span class="n">' + w.short + '</span><span class="a"></span>');
        el.slots.appendChild(box);
        return { box: box, a: box.lastChild, state: null, ammo: null };
      });
    }
    for (var i = 0; i < p.weapons.length; i++) {
      var w = p.weapons[i], s = slots[i];
      var state = 'slot' + (w.active ? ' active' : '') + (w.owned ? '' : ' locked') +
        (w.owned && w.ammoMax !== Infinity && w.ammo <= 0 ? ' empty' : '');
      if (s.state !== state) { s.state = state; s.box.className = state; }
      var ammo = !w.owned ? '' : w.ammoMax === Infinity ? '∞' : String(w.ammo);
      if (s.ammo !== ammo) { s.ammo = ammo; s.a.textContent = ammo; }
    }
  }

  function renderAlly(s) {
    var p2 = s.players[1];
    var pos = s.mode === 'coop' && p2 && p2.alive && game ? game.getPlayerScreen(1) : null;
    var show = !!pos && !pos.onScreen;
    set('ally', show, function (v) { el.ally.hidden = !v; });
    if (!show) return;
    // 夹到游戏画幅边缘（HUD 已贴到 4:3 画布），箭头指向队友所在方向。
    var host = el.hud.getBoundingClientRect();
    var cx = host.width / 2, cy = host.height / 2;
    var dx = pos.x - host.left - cx, dy = pos.y - host.top - cy;
    var mx = cx * 0.9, my = cy * 0.84;
    var k = Math.min(mx / Math.max(1e-3, Math.abs(dx)), my / Math.max(1e-3, Math.abs(dy)));
    el.ally.style.transform = 'translate3d(' + (cx + dx * k).toFixed(0) + 'px,' + (cy + dy * k).toFixed(0) + 'px,0)';
    el.ally.style.setProperty('--a', (Math.atan2(dx, -dy) * 180 / Math.PI).toFixed(0) + 'deg');
  }

  function render(s) {
    var p1 = s.players[0], p2 = s.players[1];
    var dm = s.mode === 'dm';

    set('score', s.score, function (v) { el.score.textContent = BH.fmt(v); });
    set('kills', s.kills, function (v) { el.kills.textContent = v; });
    set('time', Math.floor(s.elapsed), function (v) { el.time.textContent = BH.fmtTime(v); });
    set('wave', s.wave, function (v) { el.wave.textContent = v; });
    set('zombies', s.zombies, function (v) { el.zombies.textContent = v; });
    set('dm', dm, function (v) {
      el.combo.hidden = v;
      el.dm.hidden = !v;
      el.goalBox.hidden = !v;
    });

    if (dm) {
      set('f1', p1 ? p1.frags : 0, function (v) { el.f1.textContent = v; });
      set('f2', p2 ? p2.frags : 0, function (v) { el.f2.textContent = v; });
      set('goal', s.fragTarget, function (v) { el.goal.textContent = v; });
    } else {
      set('mult', s.multiplier, function (v) {
        el.mult.textContent = v;
        el.combo.classList.toggle('idle', v <= 1);
        el.combo.classList.toggle('t2', v >= 10 && v < 25);
        el.combo.classList.toggle('t3', v >= 25);
        restart(el.multWrap, 'pop');
      });
      var ratio = Math.round(s.multiplierRatio * 250);
      set('ratio', ratio, function (v) { el.multBar.style.transform = 'scaleX(' + v / 250 + ')'; });
      var nu = s.nextUnlock;
      set('next', nu ? nu.at + '|' + nu.name : '', function () {
        el.next.innerHTML = nu
          ? '下一解锁 <b>x' + nu.at + '</b> · ' + nu.name.replace(/（.*?）/g, '').replace(/^新武器[：:]/, '').replace('强化：', ' · ')
          : '已全部解锁';
      });
    }

    renderPlayer('p1', p1);
    renderPlayer('p2', p2);
    renderSlots(p1);
    renderAlly(s);

    set('hurt', Math.round(s.hurt * 50), function (v) { el.vignette.style.opacity = String(v / 50); });
    set('low', !!p1 && p1.alive && p1.health / p1.maxHealth < 0.3, function (v) { el.vignetteLow.classList.toggle('on', v); });
  }

  function pushToast(kind, text) {
    var box = el.toasts;
    while (box.children.length >= 4) box.removeChild(box.firstChild);
    var t = BH.el('div', 'toast ' + kind);
    t.textContent = text;
    box.appendChild(t);
    setTimeout(function () { t.classList.add('out'); }, 1500);
    setTimeout(function () { t.remove(); }, 1800);
  }

  function banner(cls, label, main, key) {
    el.banner.className = 'banner ' + cls;
    el.banner.innerHTML =
      (label ? '<div class="b-lbl">' + label + '</div>' : '') +
      '<div class="b-main">' + main + (key != null ? '<kbd>' + key + '</kbd>' : '') + '</div>';
    void el.banner.offsetWidth;
    el.banner.classList.add('show');
  }

  function pop(points, x, y) {
    if (!BH.settings.get().scorePops || el.pops.childElementCount > 40) return;
    var p = BH.el('div', 'score-pop');
    p.textContent = '+' + BH.fmt(points);
    p.style.left = x + 'px';
    p.style.top = y + 'px';
    el.pops.appendChild(p);
    setTimeout(function () { p.remove(); }, 880);
  }

  function hitMarker(kill) {
    // 两套同内容的关键帧轮流使用，免去强制重排。
    hitFlip = !hitFlip;
    el.cross.className = (kill ? 'kill-' : 'hit-') + (hitFlip ? 'a' : 'b');
  }

  function onEvent(e) {
    switch (e.type) {
      case 'toast':
        if (e.kind === 'unlock') {
          var m = /^(.*?)（(\d+) 键）$/.exec(e.text);
          banner('unlock', '新武器解锁', (m ? m[1] : e.text).replace(/^新武器[：:]/, ''), m ? m[2] : null);
        } else {
          pushToast(e.kind, e.text);
        }
        break;
      case 'weapon': {
        var p = el.p[e.player === 0 ? 'p1' : 'p2'];
        if (p) restart(p.weapon, 'flash');
        break;
      }
      case 'score': pop(e.points, e.x, e.y); el.hints.classList.add('hide'); break;
      case 'hit': hitMarker(e.kill); break;
      case 'wave': banner('', '尸潮升级', '等级 ' + e.level); break;
      case 'pause': setPause(e.paused); break;
      case 'sound': if (BH.audio) BH.audio.play(e.id, e); break;
      case 'gameover': {
        var my = token;
        clearTimeout(resultsTimer);
        // 留一点时间看完倒地动画。
        resultsTimer = setTimeout(function () { if (token === my) showResults(); }, 900);
        break;
      }
    }
  }

  // ------------------------------------------------------------------ pause
  function setPause(on) {
    el.pause.hidden = !on;
    BH.syncMenuOpen();
    if (on) {
      el.pauseKicker.textContent = describe(config);
      el.pause.querySelector('[data-act="resume"]').focus({ preventScroll: true });
    } else if (document.activeElement && document.activeElement.blur) {
      document.activeElement.blur();
    }
  }

  el.pause.addEventListener('click', function (e) {
    var b = e.target.closest('[data-act]');
    if (!b || !game) return;
    switch (b.getAttribute('data-act')) {
      case 'resume': game.setPaused(false); break;
      case 'restart': BH.startGame(config); break;
      case 'settings': BH.openSettings(); break;
      case 'help': BH.modal.open('help'); break;
      case 'quit':
        BH.confirm('返回主菜单', '当前这一局的进度不会保留。', '返回主菜单', BH.quitToMenu);
        break;
    }
  });

  BH.back.resume = function () { if (game && game.isPaused) game.setPaused(false); };
  BH.back.menu = function () { BH.quitToMenu(); };

  // ------------------------------------------------------------------ results
  function statCell(label, value) {
    var d = BH.el('div');
    d.appendChild(BH.el('span', '', label));
    var b = BH.el('b');
    b.textContent = value;
    d.appendChild(b);
    return d;
  }

  function countUp(node, to, my) {
    var start = performance.now();
    (function step(now) {
      if (token !== my) return;
      var t = Math.min(1, (now - start) / 900);
      node.textContent = BH.fmt(to * (1 - Math.pow(1 - t, 3)));
      if (t < 1) requestAnimationFrame(step);
    })(start);
  }

  function showResults() {
    if (!game) return;
    var my = token;
    var r = game.getResult();
    var dm = r.mode === 'dm';
    var lv = BH.levelOf(r.mapNumber);
    $('#res-kicker').textContent = BH.pad2(lv[0]) + ' · ' + lv[1] + ' · ' + BH.MODES[r.mode] + ' · ' + BH.DIFFS[r.difficulty];
    el.results.classList.toggle('win', dm);
    $('#res-title').textContent = dm ? '玩家 ' + (r.winner + 1) + ' 获胜' : (r.mode === 'coop' ? '全员阵亡' : '你已死亡');

    var rec = null;
    if (!dm) {
      rec = BH.scores.add({
        score: r.score, kills: r.kills, time: r.elapsed, mult: r.bestMultiplier, wave: r.wave,
        map: r.mapNumber, mode: r.mode, diff: r.difficulty, chars: r.chars, date: Date.now(),
      });
    }
    $('#res-score-lbl').textContent = dm ? '比分' : '得分';
    var scoreNode = $('#res-score');
    if (dm) scoreNode.textContent = (r.frags[0] || 0) + ' : ' + (r.frags[1] || 0);
    else countUp(scoreNode, r.score, my);
    $('#res-record').hidden = !(rec && rec.record);
    $('#res-scores').hidden = dm;

    var stats = $('#res-stats');
    stats.innerHTML = '';
    if (dm) {
      stats.appendChild(statCell('对局用时', BH.fmtTime(r.elapsed)));
      stats.appendChild(statCell('目标击杀', String(game.getHud().fragTarget)));
      stats.appendChild(statCell('获胜方', '玩家 ' + (r.winner + 1)));
    } else {
      stats.appendChild(statCell('击杀', String(r.kills)));
      stats.appendChild(statCell('存活时间', BH.fmtTime(r.elapsed)));
      stats.appendChild(statCell('最高倍率', 'x' + r.bestMultiplier));
      stats.appendChild(statCell('到达等级', String(r.wave)));
      stats.appendChild(statCell('本图排名', rec && rec.rank ? '第 ' + rec.rank : '—'));
    }

    el.results.hidden = false;
    BH.syncMenuOpen();
    $('#res-retry').focus({ preventScroll: true });
  }

  function nextMap() {
    BH.startGame(Object.assign({}, config, { level: (config.level % 18) + 1 }));
  }
  $('#res-retry').addEventListener('click', function () { if (config) BH.startGame(config); });
  $('#res-next').addEventListener('click', function () { if (config) nextMap(); });
  $('#res-scores').addEventListener('click', function () { BH.openScores(); });
  $('#res-menu').addEventListener('click', BH.quitToMenu);

  BH.hotkeys.r = function () { if (!game || el.results.hidden) return false; BH.startGame(config); return true; };
  BH.hotkeys.n = function () { if (!game || el.results.hidden) return false; nextMap(); return true; };
  BH.hotkeys.p = function () { if (!game || el.pause.hidden) return false; game.setPaused(false); return true; };

  // ------------------------------------------------------------------ lifecycle
  function hintsHtml(mode) {
    if (mode === 'single') {
      return '<span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> / 方向键 移动</span>' +
        '<span>鼠标 瞄准</span>' +
        '<span><kbd>左键</kbd> / <kbd>/</kbd> 射击</span>' +
        '<span><kbd>滚轮</kbd> / <kbd>,</kbd><kbd>.</kbd> 切枪</span>' +
        '<span><kbd>1</kbd>-<kbd>0</kbd> 选枪</span>' +
        '<span>手雷：按住蓄力，松手投掷</span>' +
        '<span><kbd>P</kbd> 暂停</span>';
    }
    return '<span><b class="t1">P1</b> 方向键 移动 · 鼠标 瞄准 · 左键 射击 · <kbd>,</kbd><kbd>.</kbd> 切枪</span>' +
      '<span><b class="t2">P2</b> <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> 移动 · <kbd>空格</kbd> 射击 · <kbd>Q</kbd><kbd>E</kbd> 切枪</span>' +
      '<span>手雷：按住蓄力，松手投掷</span>' +
      '<span><kbd>P</kbd> 暂停</span>';
  }

  function detach() {
    token++;
    if (unsub) { unsub(); unsub = null; }
    game = null;
    config = null;
    clearTimeout(resultsTimer);
    clearTimeout(hintsTimer);
    el.pause.hidden = true;
    el.results.hidden = true;
    el.toasts.innerHTML = '';
    el.pops.innerHTML = '';
    el.banner.className = 'banner';
    el.vignette.style.opacity = '0';
    el.vignetteLow.classList.remove('on');
    el.ally.hidden = true;
    BH.syncMenuOpen();
  }

  function attach(g, cfg) {
    detach();
    game = g;
    config = cfg;
    var my = ++token;
    last = {};
    slots = [];
    el.slots.innerHTML = '';
    unsub = game.on(onEvent);

    var lv = BH.levelOf(cfg.level);
    var sub = cfg.mode === 'dm' ? '先到 ' + [5, 10, 20, 50][cfg.games - 1] + ' 分' : BH.DIFFS[cfg.difficulty];
    setTimeout(function () {
      if (token === my) banner('', BH.MODES[cfg.mode] + ' · ' + sub, BH.pad2(lv[0]) + ' · ' + lv[1]);
    }, 300);

    el.hints.innerHTML = hintsHtml(cfg.mode);
    el.hints.classList.toggle('hide', !BH.settings.get().hints);
    hintsTimer = setTimeout(function () { el.hints.classList.add('hide'); }, 12000);

    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    BH.syncMenuOpen();
  }

  window.addEventListener('bh:quality', function (e) { qualityTier = e.detail.tier || 0; });
  window.addEventListener('bh:ready', function (e) { attach(e.detail.game, e.detail.config); });
  window.addEventListener('bh:stop', detach);

  // ------------------------------------------------------------------ always-on
  window.addEventListener('pointermove', function (e) {
    el.cross.style.transform = 'translate3d(' + e.clientX + 'px,' + e.clientY + 'px,0)';
  }, { passive: true });

  function autoPause() {
    if (!game || game.isOver || game.isPaused || !BH.settings.get().autoPause) return;
    if (BH.modal.top()) return;
    game.setPaused(true);
  }
  window.addEventListener('blur', autoPause);
  document.addEventListener('visibilitychange', function () { if (document.hidden) autoPause(); });

  function tick(now) {
    requestAnimationFrame(tick);
    if (!game) { fpsFrames = 0; fpsTime = now; return; }
    render(game.getHud());
    fpsFrames++;
    if (now - fpsTime >= 500) {
      var show = BH.settings.get().showFps;
      el.fps.hidden = !show;
      if (show) el.fps.textContent = Math.round(fpsFrames * 1000 / (now - fpsTime)) + ' FPS · ' + qualityNames[qualityTier];
      fpsFrames = 0;
      fpsTime = now;
    }
  }
  requestAnimationFrame(tick);
})();
