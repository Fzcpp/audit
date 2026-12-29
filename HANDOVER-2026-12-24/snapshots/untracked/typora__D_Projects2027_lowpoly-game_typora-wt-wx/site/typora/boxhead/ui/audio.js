/* ==========================================================================
   盒子头 3D · 音效层

   采样直接取自原作 SWF 中的 26 个音效（放在 assets/sounds/，文件未改动）。
   播放规则照抄 decompiled/as_resolved/__Packages/CSound.as：
     - RegisterSound(type, linkID, volLevel)：每个样本一个固定音量系数
     - PlaySound_Positional 会把同名样本上一次播放掐掉再重放
     - SetVolume = 请求音量 × 样本系数
     - Pause / unPause 保存播放位置，续播时从该位置恢复
   僵尸环境声照抄 CWorld.ProcessAmbience：按可见僵尸数分档决定通道数、
   触发间隔和音量，四个环境声循环轮换。原作把 pan/volume 的位置计算
   最后传成了 Point(0,0)，所以这里也不做声像偏移。
   ========================================================================== */
(function () {
  'use strict';

  var BH = (window.BH = window.BH || {});
  var BASE = 'assets/sounds/';

  // 原作 CSound.RegisterSound 的 mVolumeLevel（0.3 ~ 1.0）。
  var SAMPLES = {
    hit_floor: { file: '539_Creature.HitFloor.wav.mp3', vol: 1 },
    scream1: { file: '540_Creature.Player.Scream.1.wav.mp3', vol: 0.7 },
    scream2: { file: '541_Creature.Player.Scream.2.wav.mp3', vol: 0.7 },
    ambience1: { file: '542_Creature.Zombie.Ambience.1.wav.mp3', vol: 0.4 },
    ambience2: { file: '543_Creature.Zombie.Ambience.2.wav.mp3', vol: 0.4 },
    ambience3: { file: '544_Creature.Zombie.Ambience.3.wav.mp3', vol: 0.4 },
    ambience4: { file: '545_Creature.Zombie.Ambience.4.wav.mp3', vol: 0.4 },
    zombie_attack: { file: '546_Creature.Zombie.Attack.wav.mp3', vol: 1 },
    zombie_hit: { file: '547_Creature.Zombie.Hit.wav.mp3', vol: 0.3 },
    explosion: { file: '548_Effect.Explosion.wav.mp3', vol: 1 },
    barrel_place: { file: '549_Object.Barrel.Place.wav.mp3', vol: 1 },
    mine_detonate: { file: '550_Object.Mine.Detonate.wav.mp3', vol: 1 },
    pickup: { file: '551_Object.Pickup.wav.mp3', vol: 1 },
    grenade_bounce: { file: '552_Shot.Grenade.Bounce.wav.mp3', vol: 0.4 },
    wall1: { file: '553_Shot.HitWall.1.wav.mp3', vol: 1 },
    wall2: { file: '554_Shot.HitWall.2.wav.mp3', vol: 1 },
    wall3: { file: '555_Shot.HitWall.3.wav.mp3', vol: 1 },
    rocket_fire: { file: '556_Shot.Rocket.Fire.wav.mp3', vol: 1 },
    mine_place: { file: '557_Weapon.Mine.Place.wav.mp3', vol: 1 },
    pistol: { file: '558_Weapon.Pistol.Fire.wav.mp3', vol: 1 },
    railgun: { file: '559_Weapon.Railgun.Fire.wav.mp3', vol: 1 },
    rocket_launch: { file: '560_Weapon.Rocket.Fire.wav.mp3', vol: 1 },
    shotgun: { file: '561_Weapon.ShotGun.Fire.wav.mp3', vol: 1 },
    uzi: { file: '562_Weapon.UZI.Fire.wav.mp3', vol: 1 },
    world_end: { file: '563_World.End.wav.mp3', vol: 1 },
    click: { file: '564_CLICK.wav.mp3', vol: 1 },
  };

  var ctx = null, master = null, sfxBus = null, musicBus = null;
  var buffers = {}, pending = {}, active = {}, held = [];
  var loaded = 0, paused = false, ambienceOn = false, ticker = 0, sampleIndex = 0;
  var failed = 0;

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  // ------------------------------------------------------------------ engine
  function applyVolumes() {
    if (!ctx) return;
    var s = (BH.settings && BH.settings.get && BH.settings.get()) || {};
    var masterVol = clamp(Number(s.volMaster == null ? 80 : s.volMaster) / 100, 0, 1);
    var sfxVol = clamp(Number(s.volSfx == null ? 80 : s.volSfx) / 100, 0, 1);
    var musicVol = clamp(Number(s.volMusic == null ? 60 : s.volMusic) / 100, 0, 1);
    master.gain.value = masterVol;
    sfxBus.gain.value = sfxVol;
    // 原作没有注册任何 music 类型的样本；这条总线留给菜单/氛围使用。
    musicBus.gain.value = musicVol;
  }

  function preload() {
    Object.keys(SAMPLES).forEach(function (id) {
      if (buffers[id] || pending[id]) return;
      pending[id] = true;
      fetch(BASE + SAMPLES[id].file, { cache: 'force-cache' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
        .then(function (data) { return ctx.decodeAudioData(data); })
        .then(function (decoded) { buffers[id] = decoded; loaded++; })
        .catch(function (err) { failed++; console.warn('[音效] 加载失败: ' + SAMPLES[id].file, err); })
        .then(function () { pending[id] = false; });
    });
  }

  function ensureContext() {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume().catch(function () {});
      return;
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { ctx = new AC(); } catch (e) { return; }
    master = ctx.createGain();
    sfxBus = ctx.createGain();
    musicBus = ctx.createGain();
    sfxBus.connect(master);
    musicBus.connect(master);
    master.connect(ctx.destination);
    applyVolumes();
    preload();
  }

  function unlock() {
    ensureContext();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(function () {});
  }

  function stop(id) {
    var rec = active[id];
    if (!rec) return;
    try { rec.src.stop(); } catch (e) { /* 已经结束 */ }
    delete active[id];
  }

  /**
   * 播放一个样本。opts: { volume, rate, loop, offset, bus }
   * volume 是额外系数（0~1），还会乘以原作注册时的 mVolumeLevel。
   */
  function play(id, opts) {
    opts = opts || {};
    var sample = SAMPLES[id], buffer = buffers[id];
    if (!ctx || ctx.state !== 'running' || !sample || !buffer) return null;
    // 原作：同名样本正在播放时先 StopSound 再重播（PlaySound_Positional）。
    stop(id);
    var src = ctx.createBufferSource();
    src.buffer = buffer;
    if (opts.rate) src.playbackRate.value = opts.rate;
    if (opts.loop) src.loop = true;
    var gain = ctx.createGain();
    gain.gain.value = clamp(sample.vol * (opts.volume == null ? 1 : opts.volume), 0, 1);
    src.connect(gain);
    gain.connect(opts.bus === 'music' ? musicBus : sfxBus);
    var when = ctx.currentTime + (opts.delay || 0);
    var rec = {
      id: id, src: src, gain: gain, opts: opts,
      startedAt: when, offset: opts.offset || 0,
    };
    src.start(when, rec.offset);
    active[id] = rec;
    src.onended = function () { if (active[id] === rec) delete active[id]; };
    return rec;
  }

  function stopAll() {
    Object.keys(active).forEach(stop);
    held.length = 0;
    ambienceOn = false;
    ticker = 0;
    sampleIndex = 0;
  }

  function pause() {
    if (paused || !ctx) return;
    paused = true;
    held = [];
    Object.keys(active).forEach(function (id) {
      var rec = active[id];
      var offset = Math.max(0, ctx.currentTime - rec.startedAt + rec.offset);
      if (!rec.opts.loop && offset >= rec.src.buffer.duration) return;
      try { rec.src.stop(); } catch (e) { /* ignore */ }
      held.push({ id: id, offset: rec.opts.loop ? rec.offset : offset, opts: rec.opts });
      delete active[id];
    });
  }

  function resume() {
    if (!paused) return;
    paused = false;
    var rest = held;
    held = [];
    rest.forEach(function (r) {
      var opts = {};
      for (var k in r.opts) opts[k] = r.opts[k];
      opts.offset = r.offset;
      play(r.id, opts);
    });
  }

  // ---------------------------------------------------------------- ambience
  // CWorld.ProcessAmbience 的分档：可见僵尸数 → 通道 / 触发间隔 / 音量。
  function ambienceConfig(count) {
    if (count <= 0) return null;
    if (count === 1) return { channels: 1, freq: 150, vol: 0.30 };
    if (count <= 2) return { channels: 1, freq: 150, vol: 0.40 };
    if (count <= 4) return { channels: 2, freq: 150, vol: 0.60 };
    if (count <= 8) return { channels: 3, freq: 60, vol: 0.80 };
    return { channels: 3, freq: 1, vol: 1.0 };
  }

  function ambienceTick(count) {
    if (!ctx || ctx.state !== 'running' || paused || !ambienceOn) return;
    var cfg = ambienceConfig(count);
    if (!cfg) { ticker = 0; return; }
    ticker++;
    if (ticker % cfg.freq !== 0) return;
    var voices = 0;
    for (var i = 1; i <= 4; i++) if (active['ambience' + i]) voices++;
    if (voices >= cfg.channels) return;
    var id = 'ambience' + (sampleIndex + 1);
    sampleIndex = (sampleIndex + 1) % 4;
    play(id, { volume: cfg.vol });
  }

  // 40ms ≈ 25Hz，和原作 LOGIC_FPS 一致。这里轮询 __game 而不是塞进
  // Game.update，音频层就不依赖游戏逻辑的改动。
  setInterval(function () {
    if (!ctx || ctx.state !== 'running') return;
    var g = window.__game;
    if (!g || typeof g.getHud !== 'function') {
      if (ambienceOn) { ambienceOn = false; ticker = 0; }
      return;
    }
    if (g.isPaused) {
      pause();
      return;
    }
    resume();
    ambienceOn = true;
    var hud = g.getHud();
    ambienceTick(hud ? hud.zombies || 0 : 0);
  }, 40);

  // ------------------------------------------------------------------- UI 音
  // 原作按钮主要用 Click2（CLICK.wav）。全局捕获可以覆盖菜单、弹层、HUD
  // 的所有按钮，不必在每个 UI 文件里重复接线；画布点击只解锁音频不发声。
  function uiVisible() {
    if (!document.documentElement.classList.contains('in-game')) return true;
    var overlays = ['#pause', '#results'];
    for (var i = 0; i < overlays.length; i++) {
      var el = document.querySelector(overlays[i]);
      if (el && !el.hidden) return true;
    }
    var modals = document.querySelectorAll('.modal');
    for (var j = 0; j < modals.length; j++) if (!modals[j].hidden) return true;
    return false;
  }

  document.addEventListener('pointerdown', function (e) {
    unlock();
    var t = e.target;
    if (t && t.closest && t.closest('button:not([disabled])')) play('click');
  }, true);

  document.addEventListener('keydown', function (e) {
    unlock();
    if (!uiVisible()) return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Tab'].indexOf(e.key) >= 0) {
      play('click');
    }
  }, true);

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) pause(); else resume();
  });

  window.addEventListener('bh:settings', applyVolumes);
  window.addEventListener('bh:stop', stopAll);
  ensureContext();

  BH.audio = {
    play: play,
    stop: stop,
    stopAll: stopAll,
    pause: pause,
    resume: resume,
    unlock: unlock,
    debug: function () {
      return {
        state: ctx ? ctx.state : 'none', loaded: loaded, failed: failed,
        active: Object.keys(active), held: held.length, ambience: ambienceOn,
        gain: ctx ? {
          master: master.gain.value, sfx: sfxBus.gain.value, music: musicBus.gain.value,
        } : null,
      };
    },
  };
})();
