/**
 * 触摸操作层（微信小游戏 / 触屏浏览器）：桌面端 WASD + 鼠标瞄准在手机上不可用，
 * 这里补一层双摇杆：左摇杆移动（合成 WASD 键事件）、右摇杆瞄准（合成 mousemove，
 * 偏转过阈值即开火，松开停火），外加换枪与暂停按钮。只创建 DOM 与合成事件，
 * 不改 demo 的游戏逻辑。合成事件经 shim window 派发，命中的是游戏自己的监听器。
 *
 * 多点触控：typora 事件层只跟踪一个触点，双摇杆必须同时按住，所以优先走
 * wx 原始触摸流（按 identifier 跟踪）；无 wx 时退回 Pointer Events（真浏览器触屏）。
 */
(function () {
  "use strict";

  var nav = null;
  try { nav = window.navigator || navigator; } catch (e) { nav = null; }
  var touchCapable = false;
  try { touchCapable = !!(nav && nav.maxTouchPoints > 0); } catch (e) { touchCapable = false; }
  if (!touchCapable && !("ontouchstart" in window)) return;
  if (!document || !document.body) return;

  var root = document.createElement("div");
  root.className = "touch-ui";
  root.setAttribute("aria-hidden", "true");

  function makeStick(className, label) {
    var base = document.createElement("div");
    base.className = "touch-stick " + className;
    var knob = document.createElement("div");
    knob.className = "touch-knob";
    var tag = document.createElement("span");
    tag.textContent = label;
    base.appendChild(knob);
    base.appendChild(tag);
    root.appendChild(base);
    return { base: base, knob: knob };
  }
  function makeBtn(className, label) {
    var b = document.createElement("div");
    b.className = "touch-btn " + className;
    b.textContent = label;
    root.appendChild(b);
    return b;
  }

  var moveStick = makeStick("touch-move", "移动");
  var aimStick = makeStick("touch-aim", "瞄准");
  var fireBtn = makeBtn("touch-fire", "开火");
  var prevBtn = makeBtn("touch-prev", "‹枪");
  var nextBtn = makeBtn("touch-next", "枪›");
  var pauseBtn = makeBtn("touch-pause", "❚❚");
  document.body.appendChild(root);

  // ---- 合成事件 helpers（强制写入 code/clientX，shim 事件类可能不透传 init 字段） ----
  function plainEvent(type, props) {
    var ev = {
      type: type, bubbles: true, cancelable: true, defaultPrevented: false,
      preventDefault: function () { this.defaultPrevented = true; },
      stopPropagation: function () {},
      stopImmediatePropagation: function () {}
    };
    for (var k in props) ev[k] = props[k];
    return ev;
  }
  function forceField(ev, key, value) {
    try { Object.defineProperty(ev, key, { value: value, configurable: true }); }
    catch (e) { try { ev[key] = value; } catch (e2) { /* 只读字段已由构造器写入 */ } }
  }
  // 双路派发：微信版游戏监听在 shim window（注入形参），网页版在真 window，
  // 两套存储不一致时只派一路会静默丢失（实测网页版 sameWindow=false）。
  function dispatchBoth(ev) {
    window.dispatchEvent(ev);
    try { if (globalThis !== window) globalThis.dispatchEvent(ev); } catch (e) { /* 全局不可达时 shim 一路已足够 */ }
  }
  function sendKey(type, code) {
    var ev = null;
    try { ev = new KeyboardEvent(type, { code: code, bubbles: true, cancelable: true }); }
    catch (e) { ev = plainEvent(type, {}); }
    forceField(ev, "code", code);
    forceField(ev, "key", code);
    dispatchBoth(ev);
  }
  function sendMouse(type, x, y) {
    var ev = null;
    try { ev = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, button: 0 }); }
    catch (e) { ev = plainEvent(type, {}); }
    forceField(ev, "clientX", x);
    forceField(ev, "clientY", y);
    forceField(ev, "button", 0);
    dispatchBoth(ev);
  }

  // ---- 移动：摇杆向量 → 按住/松开 WASD ----
  var MOVE_CODES = ["KeyW", "KeyA", "KeyS", "KeyD"];
  var held = {};
  function setMove(vec) {
    var want = {
      KeyW: vec.y < -0.3, KeyS: vec.y > 0.3,
      KeyA: vec.x < -0.3, KeyD: vec.x > 0.3
    };
    for (var i = 0; i < MOVE_CODES.length; i++) {
      var c = MOVE_CODES[i];
      if (want[c] && !held[c]) { held[c] = true; sendKey("keydown", c); }
      else if (!want[c] && held[c]) { held[c] = false; sendKey("keyup", c); }
    }
  }
  function clearMoveKeys() { setMove({ x: 0, y: 0 }); }

  // ---- 瞄准 + 开火：合成鼠标位置；玩家位置经 __bh.game.toScreen 投影 ----
  var firing = false;
  var lastAim = { x: 0, y: -1 };
  function aimPoint(dir) {
    var cx = window.innerWidth / 2;
    var cy = window.innerHeight * 0.55;
    try {
      var bh = window.__bh;
      var g = bh && bh.game;
      if (g && g.playerPosition && g.toScreen) {
        var p = g.toScreen(g.playerPosition);
        if (p && isFinite(p.x) && isFinite(p.y)) { cx = p.x; cy = p.y; }
      }
    } catch (e) { /* 回退到屏幕中下部 */ }
    return { x: cx + dir.x * 230, y: cy + dir.y * 230 };
  }
  function setFire(on) {
    var p = aimPoint(lastAim);
    if (on && !firing) { firing = true; sendMouse("mousedown", p.x, p.y); }
    else if (!on && firing) { firing = false; sendMouse("mouseup", p.x, p.y); }
  }
  function setAim(vec) {
    var len = Math.hypot(vec.x, vec.y);
    if (len > 0.15) lastAim = { x: vec.x / len, y: vec.y / len };
    var p = aimPoint(lastAim);
    sendMouse("mousemove", p.x, p.y);
    setFire(len > 0.45);
  }

  function vecFrom(stick, cx, cy) {
    var r = stick.base.getBoundingClientRect();
    var dx = (cx - (r.left + r.width / 2)) / (r.width / 2 || 1);
    var dy = (cy - (r.top + r.height / 2)) / (r.height / 2 || 1);
    var len = Math.hypot(dx, dy);
    if (len > 1) { dx /= len; dy /= len; }
    try { stick.knob.style.transform = "translate(" + (dx * 32) + "px," + (dy * 32) + "px)"; } catch (e) { /* 样式不支持时摇杆头不动 */ }
    return { x: dx, y: dy };
  }
  function resetKnob(stick) {
    try { stick.knob.style.transform = "translate(0px,0px)"; } catch (e) { /* 同上 */ }
  }

  // ---- 输入绑定：优先 wx 原始多点触控；否则 Pointer Events ----
  var wxApi = null;
  try { if (typeof wx !== "undefined" && wx && wx.onTouchStart) wxApi = wx; } catch (e) { wxApi = null; }

  if (wxApi) {
    var zones = [
      { stick: moveStick, active: null, onVec: function (v) { setMove(v); } },
      { stick: aimStick, active: null, onVec: function (v) { setAim(v); } }
    ];
    var fireId = null;
    function pointOf(t) {
      return {
        x: t.clientX != null ? t.clientX : t.x,
        y: t.clientY != null ? t.clientY : t.y,
        id: t.identifier != null ? t.identifier : t.id
      };
    }
    function zoneAt(x, y) {
      for (var i = 0; i < zones.length; i++) {
        var r = zones[i].stick.base.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return zones[i];
      }
      return null;
    }
    function inFire(x, y) {
      var r = fireBtn.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }
    wxApi.onTouchStart(function (ev) {
      var list = ev.changedTouches || ev.touches || [];
      for (var i = 0; i < list.length; i++) {
        var p = pointOf(list[i]);
        if (fireId === null && inFire(p.x, p.y)) { fireId = p.id; setFire(true); continue; }
        var zone = zoneAt(p.x, p.y);
        if (zone && zone.active === null) {
          zone.active = p.id;
          zone.onVec(vecFrom(zone.stick, p.x, p.y));
        }
      }
    });
    wxApi.onTouchMove(function (ev) {
      var list = ev.changedTouches || ev.touches || [];
      for (var i = 0; i < list.length; i++) {
        var p = pointOf(list[i]);
        for (var j = 0; j < zones.length; j++) {
          if (zones[j].active === p.id) zones[j].onVec(vecFrom(zones[j].stick, p.x, p.y));
        }
      }
    });
    function release(ev, cancelled) {
      var list = ev.changedTouches || ev.touches || [];
      for (var i = 0; i < list.length; i++) {
        var p = pointOf(list[i]);
        if (p.id === fireId) { fireId = null; setFire(false); }
        for (var j = 0; j < zones.length; j++) {
          if (zones[j].active === p.id) {
            zones[j].active = null;
            resetKnob(zones[j].stick);
            zones[j].onVec({ x: 0, y: 0 });
          }
        }
      }
      void cancelled;
    }
    if (wxApi.onTouchEnd) wxApi.onTouchEnd(function (ev) { release(ev, false); });
    if (wxApi.onTouchCancel) wxApi.onTouchCancel(function (ev) { release(ev, true); });
  } else {
    function bindStick(stick, onVec) {
      var activeId = null;
      stick.base.addEventListener("pointerdown", function (e) {
        if (activeId !== null) return;
        activeId = e.pointerId;
        try { stick.base.setPointerCapture(e.pointerId); } catch (_e) { /* 无捕获时靠按住目标派发 move */ }
        if (e.preventDefault) e.preventDefault();
        onVec(vecFrom(stick, e.clientX, e.clientY));
      });
      stick.base.addEventListener("pointermove", function (e) {
        if (e.pointerId === activeId) onVec(vecFrom(stick, e.clientX, e.clientY));
      });
      function end(e) {
        if (e.pointerId !== activeId) return;
        activeId = null;
        resetKnob(stick);
        onVec({ x: 0, y: 0 });
      }
      stick.base.addEventListener("pointerup", end);
      stick.base.addEventListener("pointercancel", end);
    }
    bindStick(moveStick, function (v) { setMove(v); });
    bindStick(aimStick, function (v) { setAim(v); });
  }

  // ---- 按钮：开火键（wx 路径下由原始触控接管时 pointer 仍会兜底，双路有防重入） ----
  fireBtn.addEventListener("pointerdown", function (e) {
    if (e.preventDefault) e.preventDefault();
    setFire(true);
  });
  fireBtn.addEventListener("pointerup", function () { setFire(false); });
  fireBtn.addEventListener("pointercancel", function () { setFire(false); });
  fireBtn.addEventListener("pointerleave", function () { setFire(false); });

  function bindTap(el, fn) {
    el.addEventListener("pointerdown", function (e) {
      if (e.preventDefault) e.preventDefault();
      fn();
    });
  }
  bindTap(prevBtn, function () { sendKey("keydown", "Comma"); sendKey("keyup", "Comma"); });
  bindTap(nextBtn, function () { sendKey("keydown", "Period"); sendKey("keyup", "Period"); });
  bindTap(pauseBtn, function () { sendKey("keydown", "Escape"); sendKey("keyup", "Escape"); });

  // 失焦兜底：松开所有键与开火，避免摇杆按住时切后台留下粘滞按键
  window.addEventListener("blur", function () { clearMoveKeys(); setFire(false); });

  // 结算页（#results）打开时隐藏触控层：它的按钮在屏幕底部中央，会被开火键挡住
  var resultsEl = null;
  function syncTouchVisibility() {
    try {
      resultsEl = resultsEl || document.querySelector("#results");
      var resultsOpen = !!(resultsEl && !resultsEl.hidden);
      root.style.display = resultsOpen ? "none" : "";
      if (resultsOpen) { clearMoveKeys(); setFire(false); }
    } catch (e) { /* 查询不可用时保持 CSS 默认显隐 */ }
  }
  syncTouchVisibility();
  setInterval(syncTouchVisibility, 800);
})();
