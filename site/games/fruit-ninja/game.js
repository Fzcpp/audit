// src/util.ts
var TAU = Math.PI * 2;
var clamp = (value, min, max) => value < min ? min : value > max ? max : value;
var lerp = (a, b, t) => a + (b - a) * t;
var rand = (min, max) => min + Math.random() * (max - min);
var chance = (probability) => Math.random() < probability;
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function createCanvas(width, height) {
  const canvas2 = document.createElement("canvas");
  canvas2.width = Math.max(1, Math.round(width));
  canvas2.height = Math.max(1, Math.round(height));
  const ctx = canvas2.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");
  return [canvas2, ctx];
}
function polygonPath(ctx, points) {
  ctx.beginPath();
  for (let i = 0; i < points.length; i += 1) {
    const [x, y] = points[i];
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}
function fillPolygon(ctx, points, fill) {
  polygonPath(ctx, points);
  ctx.fillStyle = fill;
  ctx.fill();
}
var rgbCache = /* @__PURE__ */ new Map();
function hexToRgb(hex) {
  const cached = rgbCache.get(hex);
  if (cached) return cached;
  const normalized = hex.replace("#", "");
  const full = normalized.length === 3 ? normalized.split("").map((char) => char + char).join("") : normalized;
  const value = Number.parseInt(full, 16);
  const rgb = {
    r: value >> 16 & 255,
    g: value >> 8 & 255,
    b: value & 255
  };
  rgbCache.set(hex, rgb);
  return rgb;
}
var toHex = (value) => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, "0");
function mixColor(a, b, t) {
  const from = hexToRgb(a);
  const to = hexToRgb(b);
  const amount = clamp(t, 0, 1);
  return `#${toHex(lerp(from.r, to.r, amount))}${toHex(lerp(from.g, to.g, amount))}${toHex(lerp(from.b, to.b, amount))}`;
}
function shadeColor(hex, amount) {
  return amount >= 0 ? mixColor(hex, "#ffffff", amount) : mixColor(hex, "#000000", -amount);
}
function withAlpha(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`;
}
function segmentCircleHit(x1, y1, x2, y2, cx, cy, radius) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq < 1e-4) {
    const ox2 = cx - x1;
    const oy2 = cy - y1;
    return ox2 * ox2 + oy2 * oy2 <= radius * radius;
  }
  let t = ((cx - x1) * dx + (cy - y1) * dy) / lengthSq;
  t = clamp(t, 0, 1);
  const px = x1 + dx * t;
  const py = y1 + dy * t;
  const ox = cx - px;
  const oy = cy - py;
  return ox * ox + oy * oy <= radius * radius;
}
function formatScore(value) {
  return Math.max(0, Math.round(value)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
function readStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}
function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
  }
}
function easeOutCubic(t) {
  return 1 - (1 - t) ** 3;
}

// src/audio.ts
var AudioEngine = class {
  constructor(muted2) {
    this.ctx = null;
    this.master = null;
    this.sfxBus = null;
    this.musicBus = null;
    this.noiseBuffer = null;
    this.ambientStarted = false;
    this.kotoTimer = 2.4;
    this.sliceTimes = [];
    this.muted = muted2;
  }
  get isMuted() {
    return this.muted;
  }
  setMuted(muted2) {
    this.muted = muted2;
    if (!this.ctx || !this.master) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(muted2 ? 0 : 0.8, now, 0.03);
  }
  async ensure() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") {
        try {
          await this.ctx.resume();
        } catch {
        }
      }
      return;
    }
    const Ctor = window.AudioContext ?? window.webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    this.ctx = ctx;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 24;
    compressor.ratio.value = 8;
    compressor.attack.value = 4e-3;
    compressor.release.value = 0.22;
    compressor.connect(ctx.destination);
    const master = ctx.createGain();
    master.gain.value = this.muted ? 0 : 0.8;
    master.connect(compressor);
    this.master = master;
    const sfx = ctx.createGain();
    sfx.gain.value = 0.9;
    sfx.connect(master);
    this.sfxBus = sfx;
    const music = ctx.createGain();
    music.gain.value = 0.32;
    music.connect(master);
    this.musicBus = music;
    this.noiseBuffer = this.makeNoise(ctx);
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
      }
    }
    this.startAmbient();
  }
  update(dt) {
    if (!this.ctx || !this.musicBus || this.muted) return;
    this.kotoTimer -= dt;
    if (this.kotoTimer <= 0) {
      this.playKoto();
      this.kotoTimer = rand(4.2, 8.5);
    }
  }
  playUi() {
    this.tone(420, 560, 0.06, "triangle", 0.05);
  }
  playWhoosh(strength) {
    if (!this.ctx || !this.sfxBus || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const source = ctx.createBufferSource();
    source.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = 1.5;
    filter.frequency.setValueAtTime(500 + strength * 400, now);
    filter.frequency.exponentialRampToValueAtTime(1900 + strength * 900, now + 0.09);
    filter.frequency.exponentialRampToValueAtTime(420, now + 0.24);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(1e-4, now);
    gain.gain.exponentialRampToValueAtTime(0.035 + strength * 0.03, now + 0.03);
    gain.gain.exponentialRampToValueAtTime(1e-4, now + 0.25);
    source.connect(filter).connect(gain).connect(this.sfxBus);
    source.start(now);
    source.stop(now + 0.28);
  }
  playSlice(intensity = 0.5, pitch = 1) {
    if (!this.ctx) return;
    const realNow = performance.now();
    this.sliceTimes = this.sliceTimes.filter((time) => realNow - time < 140);
    if (this.sliceTimes.length >= 5) return;
    this.sliceTimes.push(realNow);
    const now = this.ctx.currentTime;
    const base = (rand(180, 250) + intensity * 60) * pitch;
    this.tone(base, base * 0.42, 0.14, "triangle", 0.13, now);
    this.noiseBurst(0.11, 0.12, "highpass", 780, 2500, 0.8, now);
    this.tone(1450 * pitch + rand(0, 500), 620 * pitch, 0.08, "sine", 0.055, now + 5e-3);
  }
  playCritical() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(1320, 1760, 0.12, "sine", 0.08, now);
    this.tone(1980, 2640, 0.16, "triangle", 0.05, now + 0.04);
  }
  playCombo(count) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const scale = [392, 440, 523.25, 587.33, 659.25, 783.99, 880];
    const notes = clamp(count + 1, 2, 6);
    for (let i = 0; i < notes; i += 1) {
      const freq = scale[i % scale.length] * (i >= scale.length ? 2 : 1);
      this.tone(freq, freq, 0.22, "triangle", 0.065, now + i * 0.055);
      this.tone(freq * 2, freq * 2, 0.12, "sine", 0.022, now + i * 0.055);
    }
    this.taiko(0.045, now + 0.02);
  }
  playBomb() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(105, 28, 0.9, "sine", 0.42, now);
    this.tone(72, 22, 1.1, "triangle", 0.22, now + 0.02);
    this.noiseBurst(0.8, 0.38, "lowpass", 1400, 120, 0.7, now);
    this.noiseBurst(0.28, 0.18, "highpass", 2400, 900, 0.9, now + 0.01);
  }
  playMiss() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(150, 58, 0.22, "sine", 0.14, now);
    this.noiseBurst(0.09, 0.07, "lowpass", 700, 300, 0.9, now);
  }
  playSpecial(kind) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (kind === "freeze") {
      this.tone(1760, 660, 0.9, "sine", 0.075, now);
      this.tone(2640, 880, 0.7, "sine", 0.035, now + 0.03);
      this.noiseBurst(0.75, 0.1, "highpass", 2600, 800, 0.7, now);
      [0, 4, 7, 12].forEach((semi, index) => {
        const freq = 523.25 * 2 ** (semi / 12);
        this.tone(freq, freq, 0.5, "triangle", 0.028, now + index * 0.07);
      });
    } else if (kind === "double") {
      [1046.5, 1318.5, 1568].forEach((freq, index) => {
        this.tone(freq, freq, 0.35, "triangle", 0.07, now + index * 0.08);
      });
      this.tone(523.25, 783.99, 0.5, "sine", 0.05, now);
    } else {
      this.tone(130, 620, 0.55, "sawtooth", 0.06, now);
      for (let i = 0; i < 5; i += 1) {
        this.taiko(0.06, now + i * 0.09);
      }
      this.noiseBurst(0.5, 0.1, "bandpass", 300, 2600, 1.2, now);
    }
  }
  playCountdown(final) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.taiko(final ? 0.16 : 0.1, now);
    if (final) {
      this.tone(523.25, 523.25, 0.3, "triangle", 0.08, now + 0.02);
      this.tone(783.99, 783.99, 0.35, "triangle", 0.06, now + 0.1);
    }
  }
  playGameOver() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [392, 349.23, 293.66, 261.63].forEach((freq, index) => {
      this.tone(freq, freq * 0.98, 0.45, "triangle", 0.08, now + index * 0.16);
    });
    this.taiko(0.09, now);
  }
  startAmbient() {
    if (!this.ctx || !this.musicBus || this.ambientStarted) return;
    this.ambientStarted = true;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const drone = ctx.createGain();
    drone.gain.value = 0.026;
    drone.connect(this.musicBus);
    for (const [freq, detune] of [[55, -4], [82.5, 5]]) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      osc.detune.value = detune;
      const gain = ctx.createGain();
      gain.gain.value = 0.55;
      osc.connect(gain).connect(drone);
      osc.start(now);
    }
    if (this.noiseBuffer) {
      const wind = ctx.createBufferSource();
      wind.buffer = this.noiseBuffer;
      wind.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 420;
      filter.Q.value = 0.4;
      const gain = ctx.createGain();
      gain.gain.value = 0.011;
      wind.connect(filter).connect(gain).connect(this.musicBus);
      wind.start(now);
    }
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.05;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.012;
    lfo.connect(lfoGain).connect(drone.gain);
    lfo.start(now);
  }
  makeNoise(ctx) {
    const length = ctx.sampleRate * 2;
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }
  tone(startFreq, endFreq, duration, type, gainValue, when, bus = "sfx") {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const target = bus === "music" ? this.musicBus : this.sfxBus;
    if (!target) return;
    const start = when ?? ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(1, startFreq), start);
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), start + duration);
    gain.gain.setValueAtTime(1e-4, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(2e-4, gainValue), start + 8e-3);
    gain.gain.exponentialRampToValueAtTime(1e-4, start + duration);
    osc.connect(gain).connect(target);
    osc.start(start);
    osc.stop(start + duration + 0.03);
  }
  noiseBurst(duration, gainValue, filterType, startFreq, endFreq, q, when) {
    if (!this.ctx || !this.sfxBus || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const start = when ?? ctx.currentTime;
    const source = ctx.createBufferSource();
    source.buffer = this.noiseBuffer;
    source.playbackRate.value = rand(0.85, 1.15);
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(20, startFreq), start);
    filter.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), start + duration);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(1e-4, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(2e-4, gainValue), start + 8e-3);
    gain.gain.exponentialRampToValueAtTime(1e-4, start + duration);
    source.connect(filter).connect(gain).connect(this.sfxBus);
    source.start(start);
    source.stop(start + duration + 0.03);
  }
  taiko(gainValue, when) {
    if (!this.ctx) return;
    const start = when ?? this.ctx.currentTime;
    this.tone(92, 48, 0.34, "sine", gainValue, start);
    this.noiseBurst(0.12, gainValue * 0.5, "lowpass", 420, 180, 0.8, start);
  }
  playKoto() {
    if (!this.ctx || !this.musicBus) return;
    const now = this.ctx.currentTime;
    const scale = [293.66, 349.23, 392, 440, 523.25, 587.33];
    const note = scale[Math.floor(Math.random() * scale.length)];
    this.tone(note, note * 0.995, 1.8, "triangle", 0.028, now, "music");
    this.tone(note * 2, note * 2, 1.1, "sine", 0.01, now + 0.015, "music");
  }
};

// src/blade.ts
var TRAIL_MS = 250;
var Blade = class {
  constructor() {
    this.points = [];
    this.active = false;
    this.pointerId = -1;
    this.lastTime = 0;
  }
  get isActive() {
    return this.active;
  }
  get activePointer() {
    return this.pointerId;
  }
  start(x, y, pointerId, now) {
    this.active = true;
    this.pointerId = pointerId;
    this.lastTime = now;
    this.points = [{ x, y, t: now }];
  }
  move(x, y, now) {
    if (!this.active) return null;
    const last = this.points[this.points.length - 1];
    if (!last) {
      this.points.push({ x, y, t: now });
      return null;
    }
    const dx = x - last.x;
    const dy = y - last.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 1.4) return null;
    const dt = Math.max(1, now - this.lastTime);
    const speed = distance / (dt / 1e3);
    this.lastTime = now;
    this.points.push({ x, y, t: now });
    if (this.points.length > 48) this.points.shift();
    return {
      x1: last.x,
      y1: last.y,
      x2: x,
      y2: y,
      speed,
      angle: Math.atan2(dy, dx)
    };
  }
  end(now) {
    if (!this.active) return;
    this.active = false;
    const last = this.points[this.points.length - 1];
    if (last) last.t = Math.min(last.t, now - TRAIL_MS * 0.35);
    this.pointerId = -1;
  }
  reset() {
    this.points = [];
    this.active = false;
    this.pointerId = -1;
    this.lastTime = 0;
  }
  update(now) {
    this.points = this.points.filter((point) => now - point.t <= TRAIL_MS);
  }
  draw(ctx, now, accent) {
    const points = this.points.filter((point) => now - point.t <= TRAIL_MS);
    if (points.length === 0) return;
    if (points.length === 1) {
      const point = points[0];
      const age = (now - point.t) / TRAIL_MS;
      const alpha = 1 - age;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = accent;
      ctx.shadowColor = accent;
      ctx.shadowBlur = 18;
      ctx.beginPath();
      ctx.arc(point.x, point.y, 4.5, 0, TAU);
      ctx.fill();
      ctx.restore();
      return;
    }
    const ribbon = this.makeRibbon(points, 1);
    const core = this.makeRibbon(points, 0.32);
    const first = points[0];
    const last = points[points.length - 1];
    const gradient = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
    gradient.addColorStop(0, withAlpha(accent, 0));
    gradient.addColorStop(0.55, withAlpha(accent, 0.48));
    gradient.addColorStop(1, withAlpha(accent, 0.92));
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.fillStyle = gradient;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 20;
    ctx.fill(ribbon);
    ctx.restore();
    ctx.save();
    ctx.fillStyle = gradient;
    ctx.globalAlpha = 0.52;
    ctx.fill(ribbon);
    ctx.restore();
    const coreGradient = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
    coreGradient.addColorStop(0, "rgba(255,255,255,0)");
    coreGradient.addColorStop(0.5, "rgba(255,255,255,0.38)");
    coreGradient.addColorStop(1, "rgba(255,255,255,0.95)");
    ctx.save();
    ctx.fillStyle = coreGradient;
    ctx.fill(core);
    ctx.restore();
    const headAlpha = this.active ? 1 : Math.max(0, 1 - (now - last.t) / TRAIL_MS);
    if (headAlpha > 0) {
      ctx.save();
      ctx.globalAlpha = headAlpha;
      ctx.globalCompositeOperation = "lighter";
      const glow = ctx.createRadialGradient(last.x, last.y, 0, last.x, last.y, 16);
      glow.addColorStop(0, "rgba(255,255,255,0.9)");
      glow.addColorStop(0.3, withAlpha(accent, 0.55));
      glow.addColorStop(1, withAlpha(accent, 0));
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(last.x, last.y, 16, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }
  makeRibbon(points, thicknessScale) {
    const left = [];
    const right = [];
    const count = points.length;
    for (let i = 0; i < count; i += 1) {
      const point = points[i];
      const prev = points[Math.max(0, i - 1)];
      const next = points[Math.min(count - 1, i + 1)];
      let dx = next.x - prev.x;
      let dy = next.y - prev.y;
      const length = Math.hypot(dx, dy) || 1;
      dx /= length;
      dy /= length;
      const nx = -dy;
      const ny = dx;
      const t = i / (count - 1);
      const width = (1.4 + 7.6 * t ** 0.72) * thicknessScale;
      left.push([point.x + nx * width * 0.5, point.y + ny * width * 0.5]);
      right.push([point.x - nx * width * 0.5, point.y - ny * width * 0.5]);
    }
    const path = new Path2D();
    path.moveTo(left[0][0], left[0][1]);
    for (let i = 1; i < left.length; i += 1) path.lineTo(left[i][0], left[i][1]);
    for (let i = right.length - 1; i >= 0; i -= 1) path.lineTo(right[i][0], right[i][1]);
    path.closePath();
    return path;
  }
};

// src/background.ts
var DojoBackground = class {
  constructor() {
    this.width = 0;
    this.height = 0;
    this.scale = 1;
    this.canvas = null;
    this.motes = [];
    this.leaves = [];
    this.time = 0;
    this.reducedMotion = false;
    this.lanterns = [];
  }
  setReducedMotion(value) {
    this.reducedMotion = value;
  }
  resize(width, height, dpr) {
    const pixelScale = Math.sqrt(45e5 / (width * height));
    const scale = Math.max(0.7, Math.min(dpr, 1.6, pixelScale));
    if (this.width === width && this.height === height && this.scale === scale) return;
    this.width = width;
    this.height = height;
    this.scale = scale;
    this.build();
    this.seedMotes();
    this.seedLeaves();
  }
  update(dt) {
    if (this.reducedMotion) return;
    this.time += dt;
    const { width, height } = this;
    for (const mote of this.motes) {
      mote.y -= mote.speed * dt;
      mote.phase += dt * 0.7;
      mote.x += Math.sin(mote.phase) * mote.drift * dt;
      if (mote.y < -8) {
        mote.y = height + 8;
        mote.x = rand(0, width);
      }
    }
    for (const leaf of this.leaves) {
      leaf.x += leaf.vx * dt;
      leaf.y += leaf.vy * dt;
      leaf.rot += leaf.vr * dt;
      leaf.vx += Math.sin(this.time * 0.8 + leaf.y * 0.01) * 5 * dt;
      if (leaf.y > height + 40 || leaf.x < -60 || leaf.x > width + 60) {
        const fromLeft = Math.random() > 0.5;
        leaf.x = fromLeft ? -20 : width + 20;
        leaf.y = rand(-40, height * 0.4);
        leaf.vx = (fromLeft ? 1 : -1) * rand(10, 24);
        leaf.vy = rand(18, 38);
        leaf.rot = rand(0, TAU);
        leaf.vr = rand(-1.2, 1.2);
        leaf.size = rand(5, 11);
        leaf.alpha = rand(0.1, 0.26);
      }
    }
  }
  draw(ctx) {
    if (!this.canvas) {
      ctx.fillStyle = "#060810";
      ctx.fillRect(0, 0, this.width, this.height);
      return;
    }
    ctx.drawImage(this.canvas, 0, 0, this.width, this.height);
  }
  drawDynamic(ctx) {
    const { width, height } = this;
    for (const [x, y, radius] of this.lanterns) {
      const pulse = 0.06 + Math.sin(this.time * 1.4 + x * 0.01) * 0.018;
      const glow = ctx.createRadialGradient(x, y, radius * 0.15, x, y, radius * 3.1);
      glow.addColorStop(0, `rgba(255,178,94,${pulse})`);
      glow.addColorStop(0.55, `rgba(255,132,60,${pulse * 0.42})`);
      glow.addColorStop(1, "rgba(255,120,50,0)");
      ctx.fillStyle = glow;
      ctx.fillRect(x - radius * 3.2, y - radius * 3.2, radius * 6.4, radius * 6.4);
    }
    for (const leaf of this.leaves) {
      ctx.save();
      ctx.translate(leaf.x, leaf.y);
      ctx.rotate(leaf.rot);
      ctx.fillStyle = `rgba(150,190,110,${leaf.alpha})`;
      ctx.beginPath();
      ctx.moveTo(-leaf.size, 0);
      ctx.quadraticCurveTo(0, -leaf.size * 0.45, leaf.size, 0);
      ctx.quadraticCurveTo(0, leaf.size * 0.32, -leaf.size, 0);
      ctx.fill();
      ctx.restore();
    }
    for (const mote of this.motes) {
      const alpha = mote.alpha * (0.62 + 0.38 * Math.sin(mote.phase));
      ctx.fillStyle = `rgba(255,220,160,${alpha})`;
      ctx.beginPath();
      ctx.arc(mote.x, mote.y, mote.size, 0, TAU);
      ctx.fill();
    }
    const mist = ctx.createLinearGradient(0, height * 0.62, 0, height);
    mist.addColorStop(0, "rgba(120,150,180,0)");
    mist.addColorStop(0.68, "rgba(120,150,180,0.025)");
    mist.addColorStop(1, "rgba(120,150,180,0.055)");
    ctx.fillStyle = mist;
    ctx.fillRect(0, height * 0.62, width, height * 0.38);
  }
  build() {
    const { width: w, height: h, scale } = this;
    const [canvas2, ctx] = createCanvas(w * scale, h * scale);
    ctx.scale(scale, scale);
    this.canvas = canvas2;
    this.lanterns = [];
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#05070d");
    sky.addColorStop(0.48, "#0c1220");
    sky.addColorStop(0.7, "#0a0d14");
    sky.addColorStop(1, "#06070a");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    this.drawShoji(ctx, w, h);
    this.drawBeams(ctx, w, h);
    this.drawScroll(ctx, w, h);
    this.drawLanterns(ctx, w, h);
    this.drawFloor(ctx, w, h);
    this.drawBamboo(ctx, w, h);
    this.drawAtmosphere(ctx, w, h);
  }
  drawShoji(ctx, w, h) {
    const top = h * 0.06;
    const bottom = h * 0.68;
    const left = w * 0.055;
    const right = w * 0.945;
    const columns = 4;
    const rows = 3;
    const cellW = (right - left) / columns;
    const cellH = (bottom - top) / rows;
    ctx.fillStyle = "#0b111b";
    ctx.fillRect(left, top, right - left, bottom - top);
    const moonX = left + cellW * 3.48;
    const moonY = top + cellH * 0.95;
    const moonR = Math.min(w, h) * 0.105;
    const moonGlow = ctx.createRadialGradient(moonX, moonY, moonR * 0.2, moonX, moonY, moonR * 3.2);
    moonGlow.addColorStop(0, "rgba(255,229,170,0.3)");
    moonGlow.addColorStop(0.35, "rgba(255,214,140,0.1)");
    moonGlow.addColorStop(1, "rgba(255,200,120,0)");
    ctx.fillStyle = moonGlow;
    ctx.fillRect(moonX - moonR * 3.2, moonY - moonR * 3.2, moonR * 6.4, moonR * 6.4);
    ctx.fillStyle = "rgba(246,228,186,0.88)";
    ctx.beginPath();
    ctx.arc(moonX, moonY, moonR, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,232,178,0.2)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(moonX, moonY, moonR * 1.05, 0, TAU);
    ctx.stroke();
    ctx.fillStyle = "rgba(196,172,128,0.3)";
    ctx.beginPath();
    ctx.arc(moonX - moonR * 0.28, moonY - moonR * 0.18, moonR * 0.22, 0, TAU);
    ctx.arc(moonX + moonR * 0.34, moonY + moonR * 0.24, moonR * 0.16, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "rgba(184,158,116,0.22)";
    fillPolygon(ctx, [
      [moonX - moonR * 0.62, moonY + moonR * 0.04],
      [moonX - moonR * 0.3, moonY - moonR * 0.36],
      [moonX - moonR * 0.08, moonY + moonR * 0.08],
      [moonX - moonR * 0.42, moonY + moonR * 0.38]
    ], "rgba(184,158,116,0.22)");
    fillPolygon(ctx, [
      [moonX + moonR * 0.16, moonY + moonR * 0.44],
      [moonX + moonR * 0.46, moonY + moonR * 0.08],
      [moonX + moonR * 0.62, moonY + moonR * 0.46]
    ], "rgba(200,174,132,0.16)");
    for (let col = 0; col < columns; col += 1) {
      for (let row = 0; row < rows; row += 1) {
        const x = left + col * cellW;
        const y = top + row * cellH;
        const paper = ctx.createLinearGradient(x, y, x + cellW, y + cellH);
        const warm = col === 3 && row === 0 ? 0.16 : 0.05;
        paper.addColorStop(0, `rgba(82,100,124,${0.26 + warm})`);
        paper.addColorStop(0.45, `rgba(40,52,70,${0.42 + warm})`);
        paper.addColorStop(1, "rgba(12,18,28,0.78)");
        ctx.fillStyle = paper;
        ctx.fillRect(x + 6, y + 6, cellW - 12, cellH - 12);
        ctx.strokeStyle = "rgba(6,9,15,0.66)";
        ctx.lineWidth = 1.3;
        for (let i = 1; i < 4; i += 1) {
          ctx.beginPath();
          ctx.moveTo(x + cellW * i / 4, y + 7);
          ctx.lineTo(x + cellW * i / 4, y + cellH - 7);
          ctx.stroke();
        }
        for (let i = 1; i < 3; i += 1) {
          ctx.beginPath();
          ctx.moveTo(x + 7, y + cellH * i / 3);
          ctx.lineTo(x + cellW - 7, y + cellH * i / 3);
          ctx.stroke();
        }
        ctx.strokeStyle = "rgba(150,160,170,0.06)";
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 7, y + 7, cellW - 14, cellH - 14);
      }
    }
    ctx.strokeStyle = "#1c130d";
    ctx.lineWidth = 9;
    for (let col = 0; col <= columns; col += 1) {
      const x = left + col * cellW;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }
    for (let row = 0; row <= rows; row += 1) {
      const y = top + row * cellH;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
    }
    ctx.strokeStyle = "rgba(120,86,58,0.22)";
    ctx.lineWidth = 2;
    ctx.strokeRect(left + 3, top + 3, right - left - 6, bottom - top - 6);
  }
  drawBeams(ctx, w, h) {
    const topBeam = ctx.createLinearGradient(0, 0, 0, h * 0.065);
    topBeam.addColorStop(0, "#07090d");
    topBeam.addColorStop(0.5, "#281a11");
    topBeam.addColorStop(1, "#120c08");
    ctx.fillStyle = topBeam;
    ctx.fillRect(0, 0, w, h * 0.065);
    ctx.fillStyle = "rgba(255,180,100,0.08)";
    ctx.fillRect(0, h * 0.052, w, 2);
    for (const side of [0, 1]) {
      const x = side === 0 ? 0 : w - w * 0.052;
      const pillar = ctx.createLinearGradient(x, 0, x + w * 0.052, 0);
      pillar.addColorStop(0, "#07090d");
      pillar.addColorStop(0.42, "#22160e");
      pillar.addColorStop(1, "#0c0906");
      ctx.fillStyle = pillar;
      ctx.fillRect(x, 0, w * 0.052, h * 0.72);
      ctx.fillStyle = "rgba(255,190,120,0.06)";
      ctx.fillRect(side === 0 ? x + w * 0.044 : x + w * 4e-3, 0, 2, h * 0.72);
      ctx.fillStyle = "rgba(0,0,0,0.35)";
      for (let i = 0; i < 5; i += 1) {
        const gx = x + w * (8e-3 + i * 8e-3);
        ctx.fillRect(gx, h * 0.07, 1, h * 0.64);
      }
    }
    ctx.fillStyle = "rgba(2,3,5,0.58)";
    ctx.fillRect(0, h * 0.68, w, h * 0.035);
    ctx.fillStyle = "rgba(255,180,100,0.05)";
    ctx.fillRect(0, h * 0.68, w, 1.5);
  }
  drawScroll(ctx, w, h) {
    const x = w * 0.135;
    const y = h * 0.13;
    const sw = w * 0.095;
    const sh = h * 0.31;
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(x + 4, y + 5, sw, sh);
    const paper = ctx.createLinearGradient(x, y, x + sw, y + sh);
    paper.addColorStop(0, "#d8c9a6");
    paper.addColorStop(0.52, "#c3b18b");
    paper.addColorStop(1, "#a99570");
    ctx.fillStyle = paper;
    ctx.fillRect(x, y, sw, sh);
    ctx.fillStyle = "rgba(90,60,36,0.16)";
    for (let i = 0; i < 4; i += 1) {
      ctx.fillRect(x + 5 + i * 2, y, 1, sh);
    }
    ctx.strokeStyle = "#3a2414";
    ctx.lineWidth = 5;
    ctx.strokeRect(x, y, sw, sh);
    ctx.fillStyle = "#2a1a0f";
    ctx.fillRect(x - sw * 0.08, y - 5, sw * 1.16, 8);
    ctx.fillRect(x - sw * 0.08, y + sh - 3, sw * 1.16, 8);
    ctx.save();
    ctx.translate(x + sw * 0.5, y + sh * 0.46);
    ctx.strokeStyle = "rgba(38,26,18,0.72)";
    ctx.lineWidth = Math.max(4, sw * 0.07);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(0, 0, sw * 0.26, -2.4, 2.1);
    ctx.stroke();
    ctx.strokeStyle = "rgba(38,26,18,0.3)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, sw * 0.33, -2.2, 1.3);
    ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.translate(x + sw * 0.76, y + sh * 0.78);
    ctx.rotate(-0.06);
    ctx.fillStyle = "rgba(168,42,38,0.85)";
    ctx.fillRect(-sw * 0.11, -sw * 0.11, sw * 0.22, sw * 0.22);
    ctx.fillStyle = "rgba(235,210,180,0.9)";
    ctx.font = `700 ${Math.round(sw * 0.16)}px "Microsoft YaHei", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("\u65AC", 0, 1);
    ctx.restore();
  }
  drawLanterns(ctx, w, h) {
    const positions = [
      [w * 0.235, h * 0.27, Math.min(w, h) * 0.055],
      [w * 0.79, h * 0.205, Math.min(w, h) * 0.047]
    ];
    for (const [x, y, r] of positions) {
      this.lanterns.push([x, y, r]);
      const ropeTop = h * 0.065;
      ctx.strokeStyle = "#1a120c";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(x, ropeTop);
      ctx.lineTo(x, y - r * 0.9);
      ctx.stroke();
      const glow = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 3.4);
      glow.addColorStop(0, "rgba(255,184,104,0.16)");
      glow.addColorStop(0.5, "rgba(255,142,70,0.06)");
      glow.addColorStop(1, "rgba(255,120,50,0)");
      ctx.fillStyle = glow;
      ctx.fillRect(x - r * 3.4, y - r * 3.4, r * 6.8, r * 6.8);
      ctx.fillStyle = "#20140c";
      ctx.fillRect(x - r * 0.46, y - r * 1.02, r * 0.92, r * 0.16);
      ctx.fillRect(x - r * 0.4, y + r * 0.9, r * 0.8, r * 0.14);
      const body = ctx.createLinearGradient(x - r, y, x + r, y);
      body.addColorStop(0, "#a85225");
      body.addColorStop(0.38, "#ed9c55");
      body.addColorStop(0.62, "#ffbe78");
      body.addColorStop(1, "#8e3d1d");
      ctx.fillStyle = body;
      ctx.beginPath();
      ctx.ellipse(x, y, r * 0.78, r, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = "rgba(92,42,18,0.45)";
      ctx.lineWidth = 1.6;
      for (let i = -3; i <= 3; i += 1) {
        const ry = i / 3.4 * r;
        const rx = Math.sqrt(Math.max(0.02, 1 - (ry / r) ** 2)) * r * 0.78;
        ctx.beginPath();
        ctx.ellipse(x, y + ry, rx, r * 0.05, 0, 0, Math.PI);
        ctx.stroke();
      }
      ctx.fillStyle = "rgba(255,245,210,0.7)";
      ctx.beginPath();
      ctx.ellipse(x - r * 0.22, y - r * 0.25, r * 0.11, r * 0.24, -0.4, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = "#3a1c0d";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(x, y + r * 1.02);
      ctx.lineTo(x, y + r * 1.3);
      ctx.stroke();
      ctx.fillStyle = "#9b2c24";
      ctx.beginPath();
      ctx.moveTo(x - r * 0.13, y + r * 1.28);
      ctx.lineTo(x + r * 0.13, y + r * 1.28);
      ctx.lineTo(x, y + r * 1.52);
      ctx.closePath();
      ctx.fill();
    }
  }
  drawFloor(ctx, w, h) {
    const horizon = h * 0.66;
    const vanishX = w * 0.5;
    const floor = ctx.createLinearGradient(0, horizon, 0, h);
    floor.addColorStop(0, "#17100a");
    floor.addColorStop(0.5, "#23170d");
    floor.addColorStop(1, "#0d0805");
    ctx.fillStyle = floor;
    ctx.fillRect(0, horizon, w, h - horizon);
    const planks = 14;
    for (let i = 0; i <= planks; i += 1) {
      const t = i / planks;
      const bottomX = -w * 0.26 + t * w * 1.52;
      const topX = vanishX + (bottomX - vanishX) * 0.19;
      const nextT = (i + 1) / planks;
      const nextBottomX = -w * 0.26 + nextT * w * 1.52;
      const nextTopX = vanishX + (nextBottomX - vanishX) * 0.19;
      if (i === planks) continue;
      ctx.fillStyle = i % 2 === 0 ? "rgba(55,35,20,0.38)" : "rgba(18,11,6,0.3)";
      fillPolygon(ctx, [
        [topX, horizon],
        [nextTopX, horizon],
        [nextBottomX, h],
        [bottomX, h]
      ], i % 2 === 0 ? "rgba(55,35,20,0.27)" : "rgba(9,6,3,0.24)");
      ctx.strokeStyle = "rgba(255,180,110,0.035)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(topX, horizon);
      ctx.lineTo(bottomX, h);
      ctx.stroke();
    }
    for (const t of [0.1, 0.24, 0.44, 0.7, 1]) {
      const y = horizon + (h - horizon) * t;
      ctx.strokeStyle = `rgba(3,2,1,${0.24 + t * 0.18})`;
      ctx.lineWidth = 1 + t * 2;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    const reflection = ctx.createRadialGradient(w * 0.5, h * 0.82, 10, w * 0.5, h * 0.82, w * 0.5);
    reflection.addColorStop(0, "rgba(255,150,70,0.055)");
    reflection.addColorStop(0.55, "rgba(255,130,60,0.018)");
    reflection.addColorStop(1, "rgba(255,120,50,0)");
    ctx.fillStyle = reflection;
    ctx.fillRect(0, horizon, w, h - horizon);
    const shade = ctx.createLinearGradient(0, h * 0.82, 0, h);
    shade.addColorStop(0, "rgba(0,0,0,0)");
    shade.addColorStop(1, "rgba(0,0,0,0.38)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, h * 0.82, w, h * 0.18);
  }
  drawBamboo(ctx, w, h) {
    const drawStalk = (x, base, top, width, alpha) => {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = "#152b1c";
      ctx.lineWidth = width;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x, base);
      ctx.quadraticCurveTo(x + width * 0.3, (base + top) * 0.5, x + width * 0.1, top);
      ctx.stroke();
      ctx.strokeStyle = "rgba(126,178,104,0.16)";
      ctx.lineWidth = Math.max(1, width * 0.14);
      ctx.beginPath();
      ctx.moveTo(x - width * 0.16, base);
      ctx.quadraticCurveTo(x + width * 0.1, (base + top) * 0.5, x - width * 0.08, top);
      ctx.stroke();
      for (let i = 0; i < 4; i += 1) {
        const y = top + (base - top) * (0.16 + i * 0.2);
        const dir = i % 2 === 0 ? -1 : 1;
        fillPolygon(ctx, [
          [x, y],
          [x + dir * width * 5.2, y - width * 1.2],
          [x + dir * width * 4.2, y + width * 0.4]
        ], "rgba(21,43,28,0.9)");
      }
      ctx.restore();
    };
    drawStalk(w * 0.025, h * 1.02, h * 0.18, 9, 0.85);
    drawStalk(w * 0.093, h * 1.06, h * 0.29, 6, 0.7);
    drawStalk(w * 0.965, h * 1.04, h * 0.16, 10, 0.85);
    drawStalk(w * 0.9, h * 1.02, h * 0.32, 6, 0.62);
  }
  drawAtmosphere(ctx, w, h) {
    const topShade = ctx.createLinearGradient(0, 0, 0, h * 0.24);
    topShade.addColorStop(0, "rgba(0,0,0,0.5)");
    topShade.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = topShade;
    ctx.fillRect(0, 0, w, h * 0.24);
    const sideShade = ctx.createLinearGradient(0, 0, w, 0);
    sideShade.addColorStop(0, "rgba(0,0,0,0.3)");
    sideShade.addColorStop(0.16, "rgba(0,0,0,0)");
    sideShade.addColorStop(0.84, "rgba(0,0,0,0)");
    sideShade.addColorStop(1, "rgba(0,0,0,0.3)");
    ctx.fillStyle = sideShade;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 70; i += 1) {
      const x = rand(0, w);
      const y = rand(0, h * 0.68);
      ctx.fillStyle = `rgba(255,255,255,${rand(8e-3, 0.022)})`;
      ctx.fillRect(x, y, rand(1, 3), 1);
    }
    const centerGlow = ctx.createRadialGradient(w * 0.5, h * 0.52, 20, w * 0.5, h * 0.52, Math.max(w, h) * 0.58);
    centerGlow.addColorStop(0, "rgba(255,196,130,0.065)");
    centerGlow.addColorStop(0.55, "rgba(255,160,90,0.02)");
    centerGlow.addColorStop(1, "rgba(255,140,70,0)");
    ctx.fillStyle = centerGlow;
    ctx.fillRect(0, 0, w, h);
  }
  seedMotes() {
    const count = Math.round(24 + Math.min(30, this.width / 40));
    this.motes = Array.from({ length: count }, () => ({
      x: rand(0, this.width),
      y: rand(0, this.height),
      size: rand(0.7, 2.1),
      speed: rand(5, 18),
      drift: rand(3, 10),
      phase: rand(0, TAU),
      alpha: rand(0.08, 0.3)
    }));
  }
  seedLeaves() {
    this.leaves = Array.from({ length: 6 }, () => ({
      x: rand(-20, this.width + 20),
      y: rand(-40, this.height),
      vx: rand(8, 22),
      vy: rand(16, 34),
      rot: rand(0, TAU),
      vr: rand(-1.2, 1.2),
      size: rand(5, 11),
      alpha: rand(0.1, 0.26)
    }));
  }
};

// src/effects.ts
function blobPoints(radius) {
  const count = 7;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = i / count * TAU;
    const length = radius * rand(0.72, 1.16);
    points.push([Math.cos(angle) * length, Math.sin(angle) * length]);
  }
  return points;
}
function makeSplat(x, y, radius, color) {
  const blobs = [
    { x: 0, y: 0, r: radius * 0.62, points: blobPoints(radius * 0.62) }
  ];
  const satellites = 3 + Math.floor(Math.random() * 4);
  for (let i = 0; i < satellites; i += 1) {
    const angle = rand(0, TAU);
    const distance = radius * rand(0.42, 0.96);
    const size = radius * rand(0.12, 0.34);
    blobs.push({
      x: Math.cos(angle) * distance,
      y: Math.sin(angle) * distance,
      r: size,
      points: blobPoints(size)
    });
  }
  const highlights = [];
  for (let i = 0; i < 3; i += 1) {
    highlights.push([rand(-radius * 0.4, radius * 0.4), rand(-radius * 0.4, radius * 0.4), rand(1, 2.4)]);
  }
  return {
    x,
    y,
    angle: rand(0, TAU),
    age: 0,
    life: rand(9, 15),
    color,
    blobs,
    highlights,
    art: document.createElement("canvas"),
    artSize: 0
  };
}
var Effects = class {
  constructor() {
    this.particles = [];
    this.splats = [];
    this.popups = [];
    this.rings = [];
    this.shake = 0;
    this.flashColor = "#ffffff";
    this.flashAlpha = 0;
    this.flashDecay = 2;
    this.maxParticles = 420;
    this.maxSplats = 26;
    this.dpr = 1;
    this.reducedMotion = false;
  }
  setDpr(dpr) {
    this.dpr = clamp(dpr, 1, 1.5);
  }
  setReducedMotion(value) {
    this.reducedMotion = value;
  }
  /** 污渍形状不再变化；生成时烘焙，之后每帧只 drawImage。 */
  bakeSplat(splat) {
    const radius = Math.max(8, splat.blobs[0]?.r / 0.62 || 8);
    const logicalSize = Math.ceil(radius * 2.8);
    const scale = this.dpr;
    const [canvas2, ctx] = createCanvas(logicalSize * scale, logicalSize * scale);
    ctx.setTransform(scale, 0, 0, scale, canvas2.width / 2, canvas2.height / 2);
    ctx.rotate(splat.angle);
    ctx.globalAlpha = 0.42;
    ctx.fillStyle = splat.color;
    for (const blob of splat.blobs) {
      ctx.beginPath();
      blob.points.forEach(([x, y], index) => {
        if (index === 0) ctx.moveTo(blob.x + x, blob.y + y);
        else ctx.lineTo(blob.x + x, blob.y + y);
      });
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalAlpha = 0.21;
    ctx.fillStyle = withAlpha("#ffffff", 0.8);
    for (const [x, y, size] of splat.highlights) {
      ctx.beginPath();
      ctx.arc(x, y, size, 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    splat.art = canvas2;
    splat.artSize = logicalSize;
  }
  clearSplats() {
    this.splats = [];
  }
  reset() {
    this.particles = [];
    this.splats = [];
    this.popups = [];
    this.rings = [];
    this.shake = 0;
    this.flashAlpha = 0;
  }
  update(dt) {
    for (const particle of this.particles) {
      particle.age += dt;
      particle.vx *= Math.max(0, 1 - particle.drag * dt);
      particle.vy += particle.gravity * dt;
      particle.x += particle.vx * dt;
      particle.y += particle.vy * dt;
      particle.rot += particle.vr * dt;
      if (particle.grow !== 0) particle.size += particle.grow * dt;
    }
    this.particles = this.particles.filter((particle) => particle.age < particle.life);
    for (const splat of this.splats) splat.age += dt;
    this.splats = this.splats.filter((splat) => splat.age < splat.life);
    for (const popup of this.popups) {
      popup.age += dt;
      popup.y -= 44 * dt;
    }
    this.popups = this.popups.filter((popup) => popup.age < popup.life);
    for (const ring of this.rings) ring.age += dt;
    this.rings = this.rings.filter((ring) => ring.age < ring.life);
    this.shake = Math.max(0, this.shake - dt * 26);
    this.flashAlpha = Math.max(0, this.flashAlpha - this.flashDecay * dt);
  }
  getShake() {
    if (this.shake <= 0.1) return [0, 0];
    return [rand(-this.shake, this.shake), rand(-this.shake, this.shake)];
  }
  flash(color, alpha, decay = 2.2) {
    this.flashColor = color;
    this.flashAlpha = Math.max(this.flashAlpha, alpha);
    this.flashDecay = decay;
  }
  addShake(amount) {
    this.shake = Math.max(this.shake, amount);
  }
  addSplat(x, y, radius, color, life = 11) {
    const splat = makeSplat(x, y, radius, color);
    splat.life = life;
    this.bakeSplat(splat);
    this.splats.push(splat);
    if (this.splats.length > this.maxSplats) this.splats.shift();
  }
  addPopup(x, y, text, color, size = 22, sub = "", life = 1.1) {
    this.popups.push({ x, y, text, sub, color, size, age: 0, life });
  }
  addRing(x, y, r0, r1, color, life = 0.45, width = 2.5) {
    this.rings.push({ x, y, r0, r1, color, age: 0, life, width });
  }
  sliceBurst(x, y, radius, def, cutAngle, power = 1) {
    const normal = cutAngle + Math.PI / 2;
    const count = this.reducedMotion ? Math.max(3, Math.round(4 * power)) : Math.round(12 * power);
    for (let i = 0; i < count; i += 1) {
      const angle = normal + rand(-0.85, 0.85) + (i % 2 === 0 ? 0 : Math.PI);
      const speed = rand(60, 250) * power;
      this.addParticle({
        type: "juice",
        x: x + rand(-radius * 0.3, radius * 0.3),
        y: y + rand(-radius * 0.3, radius * 0.3),
        vx: Math.cos(angle) * speed + rand(-40, 40),
        vy: Math.sin(angle) * speed - rand(20, 100),
        gravity: 950,
        drag: 0.45,
        life: rand(0.5, 1.05),
        size: rand(2.2, 6.2),
        color: Math.random() > 0.32 ? def.colors.juice : def.colors.flesh
      });
    }
    const rindCount = this.reducedMotion ? 1 : Math.max(1, Math.round(radius / 10 * power));
    for (let i = 0; i < rindCount; i += 1) {
      const angle = rand(0, TAU);
      this.addParticle({
        type: "rind",
        x,
        y,
        vx: Math.cos(angle) * rand(40, 170),
        vy: Math.sin(angle) * rand(30, 140) - 40,
        gravity: 900,
        drag: 0.2,
        life: rand(0.45, 0.9),
        size: rand(2.5, 5.5),
        color: Math.random() > 0.4 ? def.colors.base : def.colors.dark,
        rot: rand(0, TAU),
        vr: rand(-10, 10)
      });
    }
    this.addSplat(
      x,
      y,
      radius * (0.75 + power * 0.55) * rand(1, 1.35),
      def.colors.juice,
      power < 0.6 ? 6 : 11
    );
    this.addRing(x, y, radius * 0.35, radius * (1.2 + power * 0.25), withAlpha("#ffffff", 0.7), 0.24, 2);
  }
  bananaBurst(x, y, radius, special) {
    const burstCount = this.reducedMotion ? 8 : 22;
    const palette = special === "freeze" ? ["#bff7ff", "#6ce8ff", "#ffffff"] : special === "double" ? ["#ffe9a8", "#ffcf5c", "#fff6d9"] : ["#e0c2ff", "#b78cff", "#ffcf5c"];
    for (let i = 0; i < burstCount; i += 1) {
      const angle = rand(0, TAU);
      const speed = rand(60, 250);
      this.addParticle({
        type: special === "freeze" ? "ice" : "spark",
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        gravity: special === "freeze" ? 300 : 120,
        drag: 0.6,
        life: rand(0.45, 1),
        size: rand(2, 5),
        color: palette[i % palette.length],
        rot: rand(0, TAU),
        vr: rand(-8, 8)
      });
    }
    this.addRing(x, y, radius * 0.4, radius * 2.4, special === "freeze" ? "#bff7ff" : special === "double" ? "#ffcf5c" : "#d3b5ff", 0.55, 3);
    this.flash(special === "freeze" ? "#bff7ff" : special === "double" ? "#ffcf5c" : "#c9a6ff", 0.16, 3.2);
  }
  bomb(x, y, radius) {
    this.addShake(24);
    this.flash("#fff1d6", 0.74, 2.4);
    for (let i = 0; i < 34; i += 1) {
      const angle = rand(0, TAU);
      const speed = rand(80, 460);
      this.addParticle({
        type: i % 3 === 0 ? "ember" : "spark",
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        gravity: 520,
        drag: 0.3,
        life: rand(0.35, 0.95),
        size: rand(1.8, 5),
        color: i % 3 === 0 ? "#ff9d3d" : i % 2 === 0 ? "#ffcf5c" : "#fff3cc"
      });
    }
    for (let i = 0; i < 18; i += 1) {
      const angle = rand(0, TAU);
      const speed = rand(25, 150);
      this.addParticle({
        type: "smoke",
        x: x + rand(-radius * 0.3, radius * 0.3),
        y: y + rand(-radius * 0.3, radius * 0.3),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 30,
        gravity: -28,
        drag: 0.8,
        life: rand(0.8, 1.7),
        size: rand(8, 20),
        color: i % 2 === 0 ? "#2a211b" : "#46332a",
        grow: 22
      });
    }
    this.addRing(x, y, radius * 0.4, radius * 3.4, "#ffd28a", 0.45, 4);
    this.addRing(x, y, radius * 0.2, radius * 2.1, "#ffffff", 0.28, 2);
    this.addSplat(x + rand(-20, 20), y + rand(-20, 20), radius * 1.8, "#1c130e", 16);
  }
  freezeBurst(width, height) {
    this.flash("#bff7ff", 0.24, 2.6);
    for (let i = 0; i < 32; i += 1) {
      this.addParticle({
        type: "ice",
        x: rand(0, width),
        y: rand(-30, height * 0.55),
        vx: rand(-18, 18),
        vy: rand(20, 70),
        gravity: 40,
        drag: 0.15,
        life: rand(0.8, 2),
        size: rand(1.5, 4.2),
        color: Math.random() > 0.5 ? "#bff7ff" : "#6ce8ff",
        rot: rand(0, TAU),
        vr: rand(-5, 5)
      });
    }
    this.addRing(width / 2, height * 0.5, 20, Math.max(width, height) * 0.75, withAlpha("#bff7ff", 0.35), 0.75, 2);
  }
  frenzyBurst(width, height) {
    this.flash("#d3b5ff", 0.14, 3);
    const burstCount = this.reducedMotion ? 8 : 22;
    for (let i = 0; i < burstCount; i += 1) {
      this.addParticle({
        type: "confetti",
        x: rand(0, width),
        y: rand(-20, height * 0.4),
        vx: rand(-40, 40),
        vy: rand(20, 90),
        gravity: 160,
        drag: 0.2,
        life: rand(1, 2.4),
        size: rand(2, 5),
        color: ["#b78cff", "#ffcf5c", "#ff5a6e"][i % 3],
        rot: rand(0, TAU),
        vr: rand(-8, 8)
      });
    }
  }
  drawSplats(ctx) {
    let hasDrawn = false;
    for (const splat of this.splats) {
      const fadeStart = splat.life * 0.55;
      const alpha = splat.age < fadeStart ? 1 : 1 - (splat.age - fadeStart) / (splat.life - fadeStart);
      if (alpha <= 0 || splat.artSize <= 0) continue;
      const half = splat.artSize / 2;
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.drawImage(splat.art, splat.x - half, splat.y - half, splat.artSize, splat.artSize);
      hasDrawn = true;
    }
    if (hasDrawn) ctx.globalAlpha = 1;
  }
  draw(ctx) {
    for (const particle of this.particles) {
      const t = particle.age / particle.life;
      if (t >= 1) continue;
      const alpha = particle.type === "smoke" ? (1 - t) * 0.16 : 1 - t;
      if (particle.type === "smoke") {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = particle.color;
        ctx.beginPath();
        ctx.arc(particle.x, particle.y, particle.size, 0, TAU);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const ring of this.rings) {
      const t = clamp(ring.age / ring.life, 0, 1);
      const radius = ring.r0 + (ring.r1 - ring.r0) * easeOutCubic(t);
      ctx.globalAlpha = (1 - t) * 0.75;
      ctx.strokeStyle = ring.color;
      ctx.lineWidth = ring.width * (1 - t * 0.5);
      ctx.beginPath();
      ctx.arc(ring.x, ring.y, radius, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();
    ctx.globalAlpha = 1;
    for (const particle of this.particles) {
      const t = particle.age / particle.life;
      if (t >= 1 || particle.type === "smoke") continue;
      const alpha = 1 - t;
      ctx.save();
      ctx.translate(particle.x, particle.y);
      if (particle.type === "juice") {
        ctx.rotate(particle.rot);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = particle.color;
        const s = particle.size;
        ctx.beginPath();
        ctx.moveTo(0, -s * 1.2);
        ctx.lineTo(s * 0.72, 0);
        ctx.lineTo(0, s);
        ctx.lineTo(-s * 0.72, 0);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.35)";
        ctx.beginPath();
        ctx.arc(-s * 0.18, -s * 0.28, s * 0.22, 0, TAU);
        ctx.fill();
      } else if (particle.type === "rind") {
        ctx.rotate(particle.rot);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = particle.color;
        const s = particle.size;
        ctx.beginPath();
        ctx.moveTo(-s, -s * 0.5);
        ctx.lineTo(s, so(particle.age, s));
        ctx.lineTo(-s * 0.2, s);
        ctx.closePath();
        ctx.fill();
      } else if (particle.type === "ice") {
        ctx.rotate(particle.rot);
        ctx.globalAlpha = alpha * 0.9;
        ctx.fillStyle = particle.color;
        const s = particle.size;
        ctx.beginPath();
        ctx.moveTo(0, -s * 1.4);
        ctx.lineTo(s, 0);
        ctx.lineTo(0, s * 1.4);
        ctx.lineTo(-s, 0);
        ctx.closePath();
        ctx.fill();
      } else if (particle.type === "confetti") {
        ctx.rotate(particle.rot);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = particle.color;
        ctx.fillRect(-particle.size, -particle.size * 0.45, particle.size * 2, particle.size * 0.9);
      } else if (particle.type === "ember") {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = particle.color;
        ctx.beginPath();
        ctx.arc(0, 0, particle.size, 0, TAU);
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,235,0.85)";
        ctx.beginPath();
        ctx.arc(0, 0, particle.size * 0.36, 0, TAU);
        ctx.fill();
      } else {
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = particle.color;
        ctx.lineWidth = Math.max(1.2, particle.size * 0.5);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(-particle.vx * 0.018, -particle.vy * 0.018);
        ctx.stroke();
      }
      ctx.restore();
    }
    for (const popup of this.popups) {
      const t = popup.age / popup.life;
      let alpha = 1;
      if (t > 0.68) alpha = 1 - (t - 0.68) / 0.32;
      const scale = popup.age < 0.16 ? 0.6 + 0.4 * easeOutCubic(popup.age / 0.16) + 0.08 * Math.sin(popup.age / 0.16 * Math.PI) : 1;
      ctx.save();
      ctx.translate(popup.x, popup.y);
      ctx.scale(scale, scale);
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `900 ${popup.size}px "Bahnschrift", "Arial Black", "Microsoft YaHei", sans-serif`;
      ctx.lineWidth = Math.max(3, popup.size * 0.18);
      ctx.strokeStyle = "rgba(8,6,5,0.72)";
      ctx.lineJoin = "round";
      ctx.strokeText(popup.text, 0, 0);
      ctx.fillStyle = popup.color;
      ctx.fillText(popup.text, 0, 0);
      if (popup.sub) {
        ctx.font = `700 ${Math.max(9, popup.size * 0.42)}px "Cascadia Code", Consolas, monospace`;
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = "rgba(8,6,5,0.6)";
        ctx.strokeText(popup.sub, 0, popup.size * 0.78);
        ctx.fillStyle = "rgba(243,234,216,0.82)";
        ctx.fillText(popup.sub, 0, popup.size * 0.78);
      }
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }
  drawFlash(ctx, width, height) {
    if (this.flashAlpha <= 2e-3) return;
    ctx.save();
    ctx.globalAlpha = clamp(this.flashAlpha, 0, 1);
    ctx.fillStyle = this.flashColor;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  }
  addParticle(options) {
    this.particles.push({
      vx: 0,
      vy: 0,
      gravity: 0,
      drag: 0,
      age: 0,
      size: 3,
      color: "#ffffff",
      rot: 0,
      vr: 0,
      grow: 0,
      ...options
    });
    if (this.particles.length > this.maxParticles) {
      this.particles.splice(0, this.particles.length - this.maxParticles);
    }
  }
};
function so(age, size) {
  return size * (0.36 + Math.sin(age * 20) * 0.12);
}

// src/fruits.ts
var SIZE = 400;
var CENTER = 200;
var R = 166;
var SPRITE_DRAW = SIZE / R;
var FRUIT_DEFS = {
  watermelon: {
    id: "watermelon",
    name: "\u897F\u74DC",
    size: 1.18,
    points: 10,
    shape: "melon",
    colors: {
      base: "#36a057",
      light: "#83e07b",
      dark: "#176238",
      outline: "#092418",
      leaf: "#83d45f",
      flesh: "#ff5a6e",
      fleshAlt: "#ffc3c8",
      juice: "#ff4d68",
      seed: "#241312"
    }
  },
  orange: {
    id: "orange",
    name: "\u6A59\u5B50",
    size: 0.94,
    points: 10,
    shape: "citrus",
    colors: {
      base: "#ff9f2e",
      light: "#ffc968",
      dark: "#cc6410",
      outline: "#572703",
      leaf: "#69b84b",
      flesh: "#ffb347",
      fleshAlt: "#ffe6a6",
      juice: "#ff9f2e",
      seed: "#fff0c8"
    }
  },
  apple: {
    id: "apple",
    name: "\u82F9\u679C",
    size: 0.93,
    points: 10,
    shape: "apple",
    colors: {
      base: "#e63b4c",
      light: "#ff7a76",
      dark: "#9b1d2e",
      outline: "#3c0911",
      leaf: "#6cbf4a",
      flesh: "#f7e9c6",
      fleshAlt: "#fff8e2",
      juice: "#ff6b5f",
      seed: "#4a2a16"
    }
  },
  kiwi: {
    id: "kiwi",
    name: "\u7315\u7334\u6843",
    size: 0.8,
    points: 10,
    shape: "kiwi",
    colors: {
      base: "#976a3e",
      light: "#ca9a63",
      dark: "#573920",
      outline: "#23150b",
      leaf: "#6fae4e",
      flesh: "#8ed84f",
      fleshAlt: "#e1f7b5",
      juice: "#9adf4d",
      seed: "#1d2612"
    }
  },
  strawberry: {
    id: "strawberry",
    name: "\u8349\u8393",
    size: 0.8,
    points: 10,
    shape: "berry",
    colors: {
      base: "#e5324e",
      light: "#ff7079",
      dark: "#9f1c35",
      outline: "#3c0712",
      leaf: "#62b84a",
      flesh: "#ff9290",
      fleshAlt: "#ffd0c8",
      juice: "#ff3d5d",
      seed: "#ffd86a"
    }
  },
  pineapple: {
    id: "pineapple",
    name: "\u83E0\u841D",
    size: 1.06,
    points: 10,
    shape: "pine",
    colors: {
      base: "#edb037",
      light: "#ffd86f",
      dark: "#a86c12",
      outline: "#3f2304",
      leaf: "#4f9a3e",
      flesh: "#ffe066",
      fleshAlt: "#fff2b0",
      juice: "#ffc93c",
      seed: "#9c620d"
    }
  },
  dragonfruit: {
    id: "dragonfruit",
    name: "\u706B\u9F99\u679C",
    size: 1,
    points: 10,
    shape: "dragon",
    colors: {
      base: "#ef5590",
      light: "#ff96bd",
      dark: "#a82057",
      outline: "#3b071d",
      leaf: "#8dcf5a",
      flesh: "#f5f0e6",
      fleshAlt: "#ffffff",
      juice: "#ff5fa2",
      seed: "#2b2328"
    }
  },
  pear: {
    id: "pear",
    name: "\u68A8",
    size: 0.92,
    points: 10,
    shape: "pear",
    colors: {
      base: "#c2d855",
      light: "#edf48e",
      dark: "#7f9728",
      outline: "#28320b",
      leaf: "#6b9e35",
      flesh: "#f0edc8",
      fleshAlt: "#fffce4",
      juice: "#d7e565",
      seed: "#4e3a1d"
    }
  },
  lemon: {
    id: "lemon",
    name: "\u67E0\u6AAC",
    size: 0.86,
    points: 10,
    shape: "lemon",
    colors: {
      base: "#f4d13c",
      light: "#fff08a",
      dark: "#b99714",
      outline: "#43370a",
      leaf: "#69a83c",
      flesh: "#fff0a8",
      fleshAlt: "#fff9d9",
      juice: "#ffe25a",
      seed: "#c9a72a"
    }
  }
};
var FRUIT_LIST = Object.values(FRUIT_DEFS);
var FRUIT_WEIGHTS = {
  watermelon: 14,
  orange: 15,
  apple: 14,
  kiwi: 11,
  strawberry: 11,
  pineapple: 10,
  dragonfruit: 8,
  pear: 8,
  lemon: 5
};
var WEIGHT_TOTAL = Object.values(FRUIT_WEIGHTS).reduce((sum, value) => sum + value, 0);
function randomFruitDef() {
  let roll = Math.random() * WEIGHT_TOTAL;
  for (const def of FRUIT_LIST) {
    roll -= FRUIT_WEIGHTS[def.id];
    if (roll <= 0) return def;
  }
  return FRUIT_DEFS.orange;
}
var fruitCache = /* @__PURE__ */ new Map();
var bananaCache = /* @__PURE__ */ new Map();
var bombArt = null;
function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function shapePoint(def, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let radius = 1;
  let sx = 1;
  let sy = 1;
  switch (def.shape) {
    case "melon":
      sx = 1.07;
      sy = 0.94;
      radius = 1 + 0.018 * Math.cos(angle * 5);
      break;
    case "citrus":
      radius = 1 + 0.014 * Math.cos(angle * 6);
      break;
    case "apple": {
      const topDist = Math.abs(angle + Math.PI / 2);
      radius = 1 - 0.17 * Math.exp(-((topDist / 0.3) ** 2));
      sy = 1.01;
      break;
    }
    case "kiwi":
      sx = 1.05;
      sy = 0.92;
      radius = 0.985 + 0.02 * Math.cos(angle * 4);
      break;
    case "berry":
      radius = 1.03 - 0.26 * (0.5 + 0.5 * sin);
      sy = 1.06;
      break;
    case "pine":
      sx = 0.92;
      sy = 1.09;
      radius = 1 + 0.018 * Math.cos(angle * 7);
      break;
    case "dragon":
      radius = 1 + 0.02 * Math.cos(angle * 5);
      break;
    case "pear":
      radius = 0.8 + 0.23 * (0.5 + 0.5 * sin);
      sy = 1.06;
      break;
    case "lemon":
      sx = 1.08;
      sy = 0.84;
      radius = 1 + 0.13 * Math.abs(cos) ** 7;
      break;
    default:
      break;
  }
  return [cos * radius * sx, sin * radius * sy];
}
function silhouettePath(points, scale = 1) {
  const path = new Path2D();
  points.forEach(([x, y], index) => {
    if (index === 0) path.moveTo(x * scale, y * scale);
    else path.lineTo(x * scale, y * scale);
  });
  path.closePath();
  return path;
}
function facetColor(def, angle, noise) {
  const nx = Math.cos(angle);
  const ny = Math.sin(angle);
  const light = Math.max(0, nx * -0.58 + ny * -0.81);
  const t = clamp(0.12 + light * 0.76 + (noise - 0.5) * 0.18, 0, 1);
  if (t < 0.5) return mixColor(def.colors.dark, def.colors.base, t * 2);
  return mixColor(def.colors.base, def.colors.light, clamp((t - 0.5) * 1.3, 0, 0.68));
}
function drawLeaf(ctx, x, y, angle, length, width, color, outline) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  const path = new Path2D();
  path.moveTo(0, 0);
  path.quadraticCurveTo(length * 0.42, -width, length, 0);
  path.quadraticCurveTo(length * 0.42, width, 0, 0);
  ctx.fillStyle = color;
  ctx.fill(path);
  ctx.strokeStyle = outline;
  ctx.lineWidth = 2.2;
  ctx.lineJoin = "round";
  ctx.stroke(path);
  ctx.strokeStyle = withAlpha("#ffffff", 0.22);
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(length * 0.08, 0);
  ctx.lineTo(length * 0.84, 0);
  ctx.stroke();
  ctx.restore();
}
function drawStem(ctx, x, y, length, angle, color = "#5b3a22") {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.strokeStyle = color;
  ctx.lineWidth = 8;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(length * 0.3, -length * 0.35, length, -length * 0.5);
  ctx.stroke();
  ctx.strokeStyle = withAlpha("#ffffff", 0.16);
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(2, -2);
  ctx.quadraticCurveTo(length * 0.3, -length * 0.33, length * 0.9, -length * 0.45);
  ctx.stroke();
  ctx.restore();
}
function drawCrown(ctx, def, rnd) {
  const baseY = -R * 0.7;
  for (let i = 0; i < 8; i += 1) {
    const spread = (i - 3.5) / 3.5;
    const angle = -Math.PI / 2 + spread * 0.78;
    const length = R * (0.38 + rnd() * 0.17);
    const width = R * (0.06 + rnd() * 0.028);
    drawLeaf(ctx, spread * R * 0.07, baseY, angle, length, width, def.colors.leaf, def.colors.outline);
  }
}
function drawPineCrown(ctx, def, rnd) {
  drawCrown(ctx, def, rnd);
}
function drawFruitDetails(ctx, def, path, rnd) {
  ctx.save();
  ctx.clip(path);
  switch (def.shape) {
    case "melon": {
      for (let stripe = -2; stripe <= 2; stripe += 1) {
        const offset = stripe * R * 0.21;
        const phase = stripe * 0.8;
        ctx.beginPath();
        for (let y = -R * 1.15; y <= R * 1.15; y += R * 0.14) {
          const x = offset + Math.sin(y / R * 2.2 + phase) * R * 0.055;
          if (y === -R * 1.15) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = withAlpha(def.colors.dark, 0.68);
        ctx.lineWidth = R * 0.052;
        ctx.lineCap = "round";
        ctx.stroke();
        ctx.strokeStyle = withAlpha(def.colors.light, 0.18);
        ctx.lineWidth = R * 0.012;
        ctx.stroke();
      }
      break;
    }
    case "citrus": {
      for (let i = 0; i < 30; i += 1) {
        const angle = rnd() * TAU;
        const distance = Math.sqrt(rnd()) * R * 0.86;
        const size = R * (6e-3 + rnd() * 0.013);
        ctx.fillStyle = withAlpha(def.colors.dark, 0.2 + rnd() * 0.16);
        ctx.beginPath();
        ctx.arc(Math.cos(angle) * distance, Math.sin(angle) * distance, size, 0, TAU);
        ctx.fill();
      }
      break;
    }
    case "apple": {
      const dimple = ctx.createRadialGradient(0, -R * 0.82, 2, 0, -R * 0.82, R * 0.3);
      dimple.addColorStop(0, withAlpha(def.colors.dark, 0.72));
      dimple.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = dimple;
      ctx.fillRect(-R * 0.4, -R * 1.05, R * 0.8, R * 0.5);
      break;
    }
    case "kiwi": {
      for (let i = 0; i < 64; i += 1) {
        const angle = rnd() * TAU;
        const distance = Math.sqrt(rnd()) * R * 0.92;
        const x = Math.cos(angle) * distance;
        const y = Math.sin(angle) * distance;
        ctx.strokeStyle = withAlpha(rnd() > 0.5 ? def.colors.light : def.colors.dark, 0.35);
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + (rnd() - 0.5) * R * 0.035, y + (rnd() - 0.5) * R * 0.035);
        ctx.stroke();
      }
      break;
    }
    case "berry": {
      for (let row = 0; row < 5; row += 1) {
        for (let col = 0; col < 5; col += 1) {
          const x = (col - 2) * R * 0.23 + row % 2 * R * 0.11;
          const y = (row - 2) * R * 0.22 + R * 0.06;
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(-0.2 + rnd() * 0.4);
          ctx.fillStyle = def.colors.seed;
          ctx.beginPath();
          ctx.ellipse(0, 0, R * 0.018, R * 0.033, 0, 0, TAU);
          ctx.fill();
          ctx.fillStyle = withAlpha("#ffffff", 0.45);
          ctx.beginPath();
          ctx.ellipse(-R * 4e-3, -R * 0.012, R * 5e-3, R * 9e-3, 0, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
      }
      break;
    }
    case "pine": {
      ctx.strokeStyle = withAlpha(def.colors.dark, 0.42);
      ctx.lineWidth = 2.4;
      for (let offset = -R * 1.6; offset <= R * 1.6; offset += R * 0.19) {
        ctx.beginPath();
        ctx.moveTo(-R, offset - R);
        ctx.lineTo(R, offset + R);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-R, offset + R);
        ctx.lineTo(R, offset - R);
        ctx.stroke();
      }
      break;
    }
    case "dragon": {
      for (let i = 0; i < 24; i += 1) {
        const angle = rnd() * TAU;
        const distance = Math.sqrt(rnd()) * R * 0.86;
        ctx.fillStyle = withAlpha(rnd() > 0.45 ? def.colors.light : def.colors.dark, 0.2);
        ctx.beginPath();
        ctx.arc(Math.cos(angle) * distance, Math.sin(angle) * distance, R * (0.012 + rnd() * 0.02), 0, TAU);
        ctx.fill();
      }
      break;
    }
    case "pear": {
      for (let i = 0; i < 32; i += 1) {
        const angle = rnd() * TAU;
        const distance = Math.sqrt(rnd()) * R * 0.9;
        ctx.fillStyle = withAlpha(def.colors.dark, 0.18 + rnd() * 0.16);
        ctx.beginPath();
        ctx.arc(Math.cos(angle) * distance, Math.sin(angle) * distance, R * (6e-3 + rnd() * 0.012), 0, TAU);
        ctx.fill();
      }
      break;
    }
    case "lemon": {
      for (let i = 0; i < 26; i += 1) {
        const angle = rnd() * TAU;
        const distance = Math.sqrt(rnd()) * R * 0.86;
        ctx.fillStyle = withAlpha(def.colors.dark, 0.16 + rnd() * 0.14);
        ctx.beginPath();
        ctx.arc(Math.cos(angle) * distance, Math.sin(angle) * distance, R * (6e-3 + rnd() * 0.01), 0, TAU);
        ctx.fill();
      }
      break;
    }
    default:
      break;
  }
  ctx.fillStyle = withAlpha(def.colors.light, 0.2);
  fillPolygon(ctx, [
    [-R * 0.62, -R * 0.5],
    [-R * 0.2, -R * 0.83],
    [R * 0.02, -R * 0.54],
    [-R * 0.32, -R * 0.27]
  ], withAlpha(def.colors.light, 0.2));
  ctx.restore();
}
function drawFruitStem(ctx, def, rnd) {
  switch (def.shape) {
    case "melon":
      drawStem(ctx, 0, -R * 0.9, R * 0.16, -0.12, "#4f3920");
      drawLeaf(ctx, R * 0.02, -R * 1.02, -2.5, R * 0.3, R * 0.09, def.colors.leaf, def.colors.outline);
      break;
    case "citrus":
      drawStem(ctx, 0, -R * 0.94, R * 0.11, 0.1, "#4d341d");
      drawLeaf(ctx, R * 0.01, -R * 1, -2.35, R * 0.34, R * 0.1, def.colors.leaf, def.colors.outline);
      break;
    case "apple":
      drawStem(ctx, 0, -R * 0.83, R * 0.19, 0.16, "#4c2e19");
      drawLeaf(ctx, R * 0.03, -R * 0.98, -2.15, R * 0.36, R * 0.11, def.colors.leaf, def.colors.outline);
      break;
    case "pear":
      drawStem(ctx, 0, -R * 0.84, R * 0.18, 0.08, "#4c2e19");
      drawLeaf(ctx, R * 0.02, -R * 0.97, -2.3, R * 0.32, R * 0.09, def.colors.leaf, def.colors.outline);
      break;
    case "lemon":
      drawLeaf(ctx, -R * 0.72, -R * 0.34, -1.9, R * 0.28, R * 0.075, def.colors.leaf, def.colors.outline);
      break;
    case "pine":
      drawPineCrown(ctx, def, rnd);
      break;
    case "berry": {
      drawStem(ctx, 0, -R * 0.94, R * 0.12, -0.08, "#4b6b2e");
      for (let i = 0; i < 5; i += 1) {
        const spread = (i - 2) / 2;
        drawLeaf(
          ctx,
          spread * R * 0.04,
          -R * 0.86,
          -Math.PI / 2 + spread * 0.8,
          R * (0.27 + rnd() * 0.05),
          R * 0.075,
          def.colors.leaf,
          def.colors.outline
        );
      }
      break;
    }
    case "dragon": {
      const points = [];
      for (let i = 0; i < 16; i += 1) {
        const angle = -Math.PI / 2 + i / 16 * TAU;
        points.push(shapePoint(def, angle));
      }
      for (let i = 0; i < 16; i += 2) {
        const p0 = points[i];
        const p1 = points[(i + 1) % 16];
        const midX = (p0[0] + p1[0]) * 0.5 * R;
        const midY = (p0[1] + p1[1]) * 0.5 * R;
        const length = Math.hypot(midX, midY) || 1;
        const tipX = midX + midX / length * R * 0.16;
        const tipY = midY + midY / length * R * 0.16;
        fillPolygon(ctx, [
          [p0[0] * R * 0.97, p0[1] * R * 0.97],
          [tipX, tipY],
          [p1[0] * R * 0.97, p1[1] * R * 0.97]
        ], def.colors.leaf);
        ctx.strokeStyle = def.colors.outline;
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }
      break;
    }
    default:
      break;
  }
}
function buildFruitArt(def) {
  const [canvas2, ctx] = createCanvas(SIZE, SIZE);
  const rnd = mulberry32(hashString(def.id));
  ctx.translate(CENTER, CENTER);
  const count = 16;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = -Math.PI / 2 + i / count * TAU;
    const [x, y] = shapePoint(def, angle);
    const jitter = 0.988 + rnd() * 0.026;
    points.push([x * R * jitter, y * R * jitter]);
  }
  const silhouette = points.map(([x, y]) => [x / R, y / R]);
  const path = silhouettePath(points);
  ctx.fillStyle = mixColor(def.colors.dark, def.colors.base, 0.68);
  ctx.fill(path);
  const inner = points.map(([x, y]) => {
    const length = Math.hypot(x, y) || 1;
    const factor = 0.46 + rnd() * 0.13;
    return [x * factor + (rnd() - 0.5) * R * 0.025, y * factor + (rnd() - 0.5) * R * 0.025];
  });
  fillPolygon(ctx, inner, shadeColor(def.colors.base, -0.04));
  for (let i = 0; i < count; i += 1) {
    const p0 = points[i];
    const p1 = points[(i + 1) % count];
    const n0 = inner[i];
    const n1 = inner[(i + 1) % count];
    const midAngle = Math.atan2((p0[1] + p1[1]) * 0.5, (p0[0] + p1[0]) * 0.5);
    fillPolygon(ctx, [n0, p0, p1], facetColor(def, midAngle, rnd()));
    fillPolygon(ctx, [n0, p1, n1], facetColor(def, midAngle + 0.14, rnd()));
  }
  ctx.save();
  ctx.clip(path);
  const shade = ctx.createRadialGradient(-R * 0.3, -R * 0.36, R * 0.08, 0, 0, R * 1.08);
  shade.addColorStop(0, "rgba(255,255,255,0.12)");
  shade.addColorStop(0.46, "rgba(255,255,255,0)");
  shade.addColorStop(0.78, "rgba(0,0,0,0.12)");
  shade.addColorStop(1, "rgba(0,0,0,0.34)");
  ctx.fillStyle = shade;
  ctx.fillRect(-R * 1.3, -R * 1.3, R * 2.6, R * 2.6);
  ctx.restore();
  drawFruitDetails(ctx, def, path, rnd);
  ctx.strokeStyle = def.colors.outline;
  ctx.lineWidth = 5;
  ctx.lineJoin = "round";
  ctx.stroke(path);
  ctx.strokeStyle = withAlpha(def.colors.light, 0.4);
  ctx.lineWidth = 1.6;
  ctx.stroke(path);
  drawFruitStem(ctx, def, rnd);
  return { canvas: canvas2, silhouette };
}
function warmupFruitArt() {
  for (const def of FRUIT_LIST) getFruitArt(def);
  getBombArt();
  getBananaArt("freeze");
  getBananaArt("double");
  getBananaArt("frenzy");
}
function getFruitArt(def) {
  const cached = fruitCache.get(def.id);
  if (cached) return cached;
  const art = buildFruitArt(def);
  fruitCache.set(def.id, art);
  return art;
}
function drawSeed(ctx, x, y, size, color, angle = 0) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(0, 0, size * 0.55, size, 0, 0, TAU);
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.18)";
  ctx.beginPath();
  ctx.ellipse(-size * 0.12, -size * 0.28, size * 0.18, size * 0.34, 0, 0, TAU);
  ctx.fill();
  ctx.restore();
}
function drawCutFaceBand(ctx, def, r, halfLength = r * 0.94) {
  const h = Math.max(3.2, r * 0.29);
  const len = Math.max(halfLength, r * 0.16);
  const rind = def.shape === "melon" ? "#1d6b3a" : shadeColor(def.colors.base, -0.16);
  ctx.save();
  ctx.fillStyle = withAlpha(def.colors.outline, 0.5);
  ctx.fillRect(-len, -h / 2 - 1.4, len * 2, h + 2.8);
  const gradient = ctx.createLinearGradient(0, -h / 2, 0, h / 2);
  gradient.addColorStop(0, shadeColor(def.colors.flesh, 0.28));
  gradient.addColorStop(0.32, def.colors.flesh);
  gradient.addColorStop(0.72, def.colors.flesh);
  gradient.addColorStop(1, shadeColor(def.colors.flesh, -0.24));
  ctx.fillStyle = gradient;
  ctx.fillRect(-len, -h / 2, len * 2, h);
  const rindWidth = Math.max(2.6, r * 0.115);
  ctx.fillStyle = rind;
  ctx.fillRect(-len, -h / 2, rindWidth, h);
  ctx.fillRect(len - rindWidth, -h / 2, rindWidth, h);
  if (def.shape === "melon") {
    ctx.fillStyle = "rgba(230,255,210,0.5)";
    ctx.fillRect(-len + rindWidth, -h / 2, Math.max(1, r * 0.018), h);
    ctx.fillRect(len - rindWidth - Math.max(1, r * 0.018), -h / 2, Math.max(1, r * 0.018), h);
  }
  switch (def.shape) {
    case "melon": {
      const seeds = [
        [-0.52, -0.15],
        [-0.18, 0.2],
        [0.18, -0.2],
        [0.52, 0.14]
      ];
      for (const [sx, sy] of seeds) {
        drawSeed(ctx, sx * r, sy * h, Math.max(1.6, r * 0.035), def.colors.seed, sx * 0.8);
      }
      break;
    }
    case "citrus": {
      ctx.fillStyle = "rgba(255,248,224,0.72)";
      ctx.fillRect(-len + rindWidth, -h * 0.07, len * 2 - rindWidth * 2, Math.max(1.4, h * 0.14));
      ctx.strokeStyle = "rgba(255,248,224,0.55)";
      ctx.lineWidth = 1.1;
      for (let i = -3; i <= 3; i += 1) {
        if (i === 0) continue;
        const x = i / 3.6 * (len - rindWidth);
        ctx.beginPath();
        ctx.moveTo(x, -h * 0.46);
        ctx.lineTo(x + r * 0.04, h * 0.46);
        ctx.stroke();
      }
      break;
    }
    case "apple":
    case "pear": {
      drawSeed(ctx, -r * 0.14, h * 0.08, Math.max(1.5, r * 0.032), def.colors.seed, -0.45);
      drawSeed(ctx, r * 0.14, -h * 0.06, Math.max(1.5, r * 0.032), def.colors.seed, 0.5);
      break;
    }
    case "kiwi": {
      ctx.fillStyle = "rgba(255,255,240,0.72)";
      ctx.fillRect(-len + rindWidth, -h * 0.13, len * 2 - rindWidth * 2, Math.max(1.6, h * 0.26));
      for (let i = -3; i <= 3; i += 1) {
        drawSeed(ctx, i / 4 * (len - rindWidth), (i % 2 === 0 ? -1 : 1) * h * 0.24, Math.max(1.2, r * 0.026), def.colors.seed, 0.2);
      }
      break;
    }
    case "berry": {
      for (let i = -2; i <= 2; i += 1) {
        drawSeed(ctx, i / 2.6 * (len - rindWidth), (i % 2 === 0 ? -1 : 1) * h * 0.18, Math.max(1.1, r * 0.022), def.colors.fleshAlt, 0.1);
      }
      break;
    }
    case "pine": {
      ctx.fillStyle = withAlpha(def.colors.seed, 0.7);
      for (let i = -3; i <= 3; i += 1) {
        const x = i / 3.4 * (len - rindWidth);
        const y = (i % 2 === 0 ? -1 : 1) * h * 0.2;
        ctx.beginPath();
        ctx.moveTo(x, y - 2);
        ctx.lineTo(x + 2.4, y);
        ctx.lineTo(x, y + 2);
        ctx.lineTo(x - 2.4, y);
        ctx.closePath();
        ctx.fill();
      }
      break;
    }
    case "dragon": {
      for (let i = -4; i <= 4; i += 1) {
        drawSeed(ctx, i / 4.4 * (len - rindWidth), (i % 3 === 0 ? 1 : -1) * h * (0.12 + Math.abs(i) % 2 * 0.14), Math.max(1, r * 0.022), def.colors.seed, i * 0.5);
      }
      break;
    }
    case "lemon": {
      ctx.fillStyle = "rgba(255,255,235,0.66)";
      ctx.fillRect(-len + rindWidth, -h * 0.06, len * 2 - rindWidth * 2, Math.max(1.2, h * 0.12));
      ctx.strokeStyle = "rgba(255,255,235,0.5)";
      ctx.lineWidth = 1;
      for (let i = -3; i <= 3; i += 1) {
        if (i === 0) continue;
        const x = i / 3.5 * (len - rindWidth);
        ctx.beginPath();
        ctx.moveTo(x, -h * 0.42);
        ctx.lineTo(x + r * 0.03, h * 0.42);
        ctx.stroke();
      }
      break;
    }
    default:
      break;
  }
  ctx.strokeStyle = "rgba(255,255,255,0.3)";
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(-len, -h / 2 + 0.7);
  ctx.lineTo(len, -h / 2 + 0.7);
  ctx.stroke();
  ctx.restore();
}
function buildBombArt() {
  const [canvas2, ctx] = createCanvas(SIZE, SIZE);
  const rnd = mulberry32(45237);
  ctx.translate(CENTER, CENTER);
  ctx.strokeStyle = "#4b3726";
  ctx.lineWidth = 6;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(R * 0.12, -R * 0.72);
  ctx.quadraticCurveTo(R * 0.42, -R * 0.94, R * 0.34, -R * 1.12);
  ctx.stroke();
  ctx.strokeStyle = "#2a1c12";
  ctx.lineWidth = 2;
  ctx.stroke();
  fillPolygon(ctx, [
    [-R * 0.2, -R * 0.78],
    [R * 0.18, -R * 0.8],
    [R * 0.24, -R * 0.9],
    [-R * 0.14, -R * 0.9]
  ], "#68707c");
  fillPolygon(ctx, [
    [-R * 0.2, -R * 0.78],
    [R * 0.18, -R * 0.8],
    [R * 0.16, -R * 0.72],
    [-R * 0.22, -R * 0.7]
  ], "#363c46");
  const sphereR = R * 0.82;
  const count = 16;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = -Math.PI / 2 + i / count * TAU;
    const jitter = 0.985 + rnd() * 0.03;
    points.push([Math.cos(angle) * sphereR * jitter, Math.sin(angle) * sphereR * jitter + R * 0.06]);
  }
  const path = silhouettePath(points);
  ctx.fillStyle = "#20242c";
  ctx.fill(path);
  const inner = points.map(([x, y]) => [x * (0.46 + rnd() * 0.12), y * (0.46 + rnd() * 0.12) + R * 0.012]);
  fillPolygon(ctx, inner, "#272c35");
  for (let i = 0; i < count; i += 1) {
    const p0 = points[i];
    const p1 = points[(i + 1) % count];
    const n0 = inner[i];
    const n1 = inner[(i + 1) % count];
    const mid = Math.atan2((p0[1] + p1[1]) * 0.5, (p0[0] + p1[0]) * 0.5);
    const light = Math.max(0, Math.cos(mid) * -0.6 + Math.sin(mid) * -0.8);
    const fill = mixColor("#101218", "#565f6d", 0.12 + light * 0.72);
    fillPolygon(ctx, [n0, p0, p1], fill);
    fillPolygon(ctx, [n0, p1, n1], shadeColor(fill, -0.12));
  }
  ctx.strokeStyle = "#05060a";
  ctx.lineWidth = 5;
  ctx.lineJoin = "round";
  ctx.stroke(path);
  ctx.save();
  ctx.clip(path);
  const glow = ctx.createRadialGradient(-R * 0.3, -R * 0.3, R * 0.06, 0, 0, R * 0.95);
  glow.addColorStop(0, "rgba(255,90,110,0.22)");
  glow.addColorStop(0.5, "rgba(255,90,110,0.03)");
  glow.addColorStop(1, "rgba(0,0,0,0.38)");
  ctx.fillStyle = glow;
  ctx.fillRect(-R, -R, R * 2, R * 2);
  ctx.restore();
  const ty = R * 0.08;
  fillPolygon(ctx, [
    [0, ty - R * 0.28],
    [R * 0.3, ty + R * 0.24],
    [-R * 0.3, ty + R * 0.24]
  ], "#e3354b");
  ctx.strokeStyle = "#ffd8d8";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = "#fff2e6";
  ctx.font = `900 ${Math.round(R * 0.34)}px "Arial Black", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("!", 0, ty + R * 0.045);
  ctx.fillStyle = "#ffcf5c";
  ctx.beginPath();
  ctx.arc(R * 0.34, -R * 1.12, R * 0.055, 0, TAU);
  ctx.fill();
  ctx.fillStyle = "#fff6cc";
  ctx.beginPath();
  ctx.arc(R * 0.34, -R * 1.12, R * 0.026, 0, TAU);
  ctx.fill();
  return canvas2;
}
function getBombArt() {
  if (!bombArt) bombArt = buildBombArt();
  return bombArt;
}
function drawSpecialIcon(ctx, special, color) {
  ctx.save();
  ctx.translate(0, R * 0.16);
  ctx.strokeStyle = "#161008";
  ctx.fillStyle = color;
  if (special === "freeze") {
    ctx.lineWidth = 7;
    ctx.lineCap = "round";
    for (let i = 0; i < 3; i += 1) {
      const angle = i / 3 * Math.PI;
      ctx.save();
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(-R * 0.14, 0);
      ctx.lineTo(R * 0.14, 0);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(R * 0.07, -R * 0.05);
      ctx.lineTo(R * 0.14, 0);
      ctx.lineTo(R * 0.07, R * 0.05);
      ctx.stroke();
      ctx.restore();
    }
  } else if (special === "double") {
    ctx.font = `900 ${Math.round(R * 0.28)}px "Arial Black", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 7;
    ctx.strokeStyle = "#161008";
    ctx.strokeText("\xD72", 0, 0);
    ctx.fillStyle = "#fff6cf";
    ctx.fillText("\xD72", 0, 0);
  } else {
    fillPolygon(ctx, [
      [R * 0.04, -R * 0.24],
      [-R * 0.1, R * 0.02],
      [0, R * 0.02],
      [-R * 0.05, R * 0.25],
      [R * 0.12, -R * 0.03],
      [R * 0.02, -R * 0.03]
    ], color);
    ctx.strokeStyle = "#161008";
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  ctx.restore();
}
function buildBananaArt(special) {
  const [canvas2, ctx] = createCanvas(SIZE, SIZE);
  ctx.translate(CENTER, CENTER);
  ctx.rotate(-0.16);
  const outer = [];
  const inner = [];
  const steps = 14;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = (t - 0.5) * R * 1.72;
    const centerY = Math.sin(Math.PI * t) * R * 0.36 + R * 0.04;
    const half = Math.pow(Math.sin(Math.PI * t), 0.62) * R * 0.23 + R * 0.014;
    outer.push([x, centerY + half]);
    inner.push([x, centerY - half]);
  }
  const shape = [...outer, ...inner.slice().reverse()];
  const path = new Path2D();
  shape.forEach(([x, y], i) => i === 0 ? path.moveTo(x, y) : path.lineTo(x, y));
  path.closePath();
  const body = ctx.createLinearGradient(0, -R * 0.3, 0, R * 0.58);
  body.addColorStop(0, "#ffe88a");
  body.addColorStop(0.45, "#ffd24c");
  body.addColorStop(1, "#d8951d");
  ctx.fillStyle = body;
  ctx.fill(path);
  ctx.save();
  ctx.clip(path);
  for (let i = 0; i < 5; i += 1) {
    const x = (i - 2) * R * 0.28;
    fillPolygon(ctx, [
      [x - R * 0.1, -R * 0.3],
      [x + R * 0.035, -R * 0.3],
      [x + R * 0.16, R * 0.6],
      [x + R * 0.02, R * 0.6]
    ], withAlpha(i % 2 === 0 ? "#b9780f" : "#fff0a0", i % 2 === 0 ? 0.2 : 0.26));
  }
  ctx.restore();
  ctx.strokeStyle = "#5f3d0b";
  ctx.lineWidth = 5;
  ctx.lineJoin = "round";
  ctx.stroke(path);
  for (const t of [0, 1]) {
    const x = (t - 0.5) * R * 1.72;
    const y = Math.sin(Math.PI * t) * R * 0.36 + R * 0.04;
    ctx.fillStyle = "#6d4a13";
    ctx.beginPath();
    ctx.arc(x, y, R * 0.045, 0, TAU);
    ctx.fill();
  }
  ctx.strokeStyle = "rgba(255,255,225,0.45)";
  ctx.lineWidth = 4;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const x = (t - 0.5) * R * 1.72;
    const y = Math.sin(Math.PI * t) * R * 0.36 - Math.pow(Math.sin(Math.PI * t), 0.62) * R * 0.14;
    if (i === 1) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.fillStyle = "rgba(22,16,8,0.82)";
  ctx.beginPath();
  ctx.ellipse(0, R * 0.16, R * 0.26, R * 0.2, 0, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = special === "freeze" ? "#6ce8ff" : special === "double" ? "#ffcf5c" : "#b78cff";
  ctx.lineWidth = 3;
  ctx.stroke();
  drawSpecialIcon(
    ctx,
    special,
    special === "freeze" ? "#bff5ff" : special === "double" ? "#ffcf5c" : "#e0c2ff"
  );
  ctx.strokeStyle = special === "freeze" ? "rgba(108,232,255,0.5)" : special === "double" ? "rgba(255,207,92,0.5)" : "rgba(183,140,255,0.5)";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(0, 0, R * 0.94, 0, TAU);
  ctx.stroke();
  return canvas2;
}
function getBananaArt(special) {
  const cached = bananaCache.get(special);
  if (cached) return cached;
  const art = buildBananaArt(special);
  bananaCache.set(special, art);
  return art;
}
var SPECIAL_COLORS = {
  freeze: { color: "#6ce8ff", glow: "rgba(108,232,255,0.55)", label: "\u51B0\u51BB", icon: "\u2744" },
  double: { color: "#ffcf5c", glow: "rgba(255,207,92,0.55)", label: "\u53CC\u500D", icon: "\xD72" },
  frenzy: { color: "#b78cff", glow: "rgba(183,140,255,0.55)", label: "\u72C2\u70ED", icon: "\u26A1" }
};

// src/game.ts
var MODE_CONFIG = {
  classic: { duration: null, lives: 3 },
  arcade: { duration: 60, lives: 0 },
  zen: { duration: 90, lives: 0 }
};
var LEGACY_BEST_KEY = "fruit-ninja:bests:v1";
var SCORES_KEY = "fruit-ninja:scores:v2";
var CAREER_KEY = "fruit-ninja:career:v1";
var TOP_COUNT = 5;
var MODES = ["classic", "arcade", "zen"];
var FRUIT_PITCH = {
  watermelon: 0.82,
  orange: 1.05,
  apple: 1.15,
  kiwi: 0.95,
  strawberry: 1.25,
  pineapple: 0.9,
  dragonfruit: 1.1,
  pear: 1.18,
  lemon: 1.3
};
var MAX_PIECE_CUTS = 4;
var MAX_PIECES = 56;
var MIN_PIECE_AREA_RATIO = 0.012;
function cleanInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function loadScores() {
  const stored = readStorage(SCORES_KEY, {});
  const legacy = readStorage(LEGACY_BEST_KEY, {});
  const result = {};
  for (const mode of MODES) {
    const list = stored[mode];
    if (Array.isArray(list)) {
      result[mode] = list.map((entry) => {
        const score = cleanInt(entry?.score);
        const at = typeof entry?.at === "number" && Number.isFinite(entry.at) ? entry.at : 0;
        return score > 0 ? { score, at } : null;
      }).filter((entry) => entry !== null).sort((a, b) => b.score - a.score || a.at - b.at).slice(0, TOP_COUNT);
    } else {
      const oldBest = cleanInt(legacy[mode]);
      result[mode] = oldBest > 0 ? [{ score: oldBest, at: 0 }] : [];
    }
  }
  return result;
}
function loadCareer() {
  const stored = readStorage(CAREER_KEY, {});
  return {
    games: cleanInt(stored.games),
    cuts: cleanInt(stored.cuts),
    bombs: cleanInt(stored.bombs),
    bestCombo: cleanInt(stored.bestCombo)
  };
}
function clipPolygon(poly, nx, ny, d) {
  if (poly.length < 3) return [];
  const output = [];
  const epsilon = 1e-7;
  for (let i = 0; i < poly.length; i += 1) {
    const current = poly[i];
    const previous = poly[(i + poly.length - 1) % poly.length];
    const currentDistance = nx * current[0] + ny * current[1] - d;
    const previousDistance = nx * previous[0] + ny * previous[1] - d;
    const currentInside = currentDistance <= epsilon;
    const previousInside = previousDistance <= epsilon;
    if (currentInside !== previousInside) {
      const denominator = previousDistance - currentDistance;
      const t = Math.abs(denominator) < 1e-12 ? 0 : previousDistance / denominator;
      output.push([
        previous[0] + (current[0] - previous[0]) * t,
        previous[1] + (current[1] - previous[1]) * t
      ]);
    }
    if (currentInside) output.push(current);
  }
  const cleaned = [];
  for (const point of output) {
    const last = cleaned[cleaned.length - 1];
    if (!last || Math.hypot(point[0] - last[0], point[1] - last[1]) > 1e-7) {
      cleaned.push(point);
    }
  }
  if (cleaned.length > 1) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-7) cleaned.pop();
  }
  return cleaned.length >= 3 ? cleaned : [];
}
function polygonStats(poly) {
  if (poly.length < 3) return { area: 0, centroid: [0, 0], boundR: 0 };
  let signedArea = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    const cross = x0 * y1 - x1 * y0;
    signedArea += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  const area = Math.abs(signedArea) * 0.5;
  if (area < 1e-9) return { area: 0, centroid: [0, 0], boundR: 0 };
  const divisor = 3 * signedArea;
  const centroid = [cx / divisor, cy / divisor];
  let boundR = 0;
  for (const [x, y] of poly) {
    boundR = Math.max(boundR, Math.hypot(x - centroid[0], y - centroid[1]));
  }
  return { area, centroid, boundR };
}
function polygonChord(poly, nx, ny, d) {
  const tx = -ny;
  const ty = nx;
  let min = Infinity;
  let max = -Infinity;
  const add = (x, y) => {
    const s = tx * x + ty * y;
    if (s < min) min = s;
    if (s > max) max = s;
  };
  for (let i = 0; i < poly.length; i += 1) {
    const p0 = poly[i];
    const p1 = poly[(i + 1) % poly.length];
    const f0 = nx * p0[0] + ny * p0[1] - d;
    const f1 = nx * p1[0] + ny * p1[1] - d;
    if (Math.abs(f0) < 1e-7) add(p0[0], p0[1]);
    if (Math.abs(f1) < 1e-7) add(p1[0], p1[1]);
    if (f0 * f1 < 0) {
      const t = f0 / (f0 - f1);
      add(p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t);
    }
  }
  if (!Number.isFinite(min) || max - min < 0.02) return null;
  return { center: (min + max) * 0.5, halfLength: (max - min) * 0.5 };
}
function lineFromSegment(segment, spriteX, spriteY, rot, r) {
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const dx = segment.x2 - segment.x1;
  const dy = segment.y2 - segment.y1;
  const localDx = dx * cos + dy * sin;
  const localDy = -dx * sin + dy * cos;
  const length = Math.hypot(localDx, localDy) || 1;
  const tx = localDx / length;
  const ty = localDy / length;
  const nx = -ty;
  const ny = tx;
  const rx = segment.x1 - spriteX;
  const ry = segment.y1 - spriteY;
  const localX = (rx * cos + ry * sin) / r;
  const localY = (-rx * sin + ry * cos) / r;
  return { nx, ny, d: nx * localX + ny * localY, tx, ty, speed: segment.speed };
}
function pieceSpriteCenter(piece) {
  const cos = Math.cos(piece.rot);
  const sin = Math.sin(piece.rot);
  const cx = piece.centroid[0] * piece.r;
  const cy = piece.centroid[1] * piece.r;
  return {
    x: piece.x - (cos * cx - sin * cy),
    y: piece.y - (sin * cx + cos * cy)
  };
}
function renderPieceArtTo(ctx, piece) {
  const art = getFruitArt(piece.def);
  const r = piece.r;
  const [cx, cy] = piece.centroid;
  const big = r * 4;
  for (const cut of piece.cuts) {
    const dq = r * (cut.d - cut.nx * cx - cut.ny * cy);
    const nx = cut.nx;
    const ny = cut.ny;
    const tx = -ny;
    const ty = nx;
    const lineX = nx * dq;
    const lineY = ny * dq;
    const path = new Path2D();
    path.moveTo(lineX + tx * big, lineY + ty * big);
    path.lineTo(lineX - tx * big, lineY - ty * big);
    path.lineTo(lineX - tx * big - nx * big, lineY - ty * big - ny * big);
    path.lineTo(lineX + tx * big - nx * big, lineY + ty * big - ny * big);
    path.closePath();
    ctx.clip(path);
  }
  const spriteX = -cx * r;
  const spriteY = -cy * r;
  ctx.drawImage(
    art.canvas,
    spriteX - r * SPRITE_DRAW / 2,
    spriteY - r * SPRITE_DRAW / 2,
    r * SPRITE_DRAW,
    r * SPRITE_DRAW
  );
  const silhouette = new Path2D();
  art.silhouette.forEach(([x, y], index) => {
    const px = (x - cx) * r;
    const py = (y - cy) * r;
    if (index === 0) silhouette.moveTo(px, py);
    else silhouette.lineTo(px, py);
  });
  silhouette.closePath();
  ctx.save();
  ctx.clip(silhouette);
  for (const cut of piece.cuts) {
    const chord = polygonChord(art.silhouette, cut.nx, cut.ny, cut.d);
    if (!chord) continue;
    const dq = r * (cut.d - cut.nx * cx - cut.ny * cy);
    const tx = -cut.ny;
    const ty = cut.nx;
    const bandX = cut.nx * dq + tx * chord.center * r;
    const bandY = cut.ny * dq + ty * chord.center * r;
    ctx.save();
    ctx.translate(bandX, bandY);
    ctx.rotate(Math.atan2(ty, tx));
    drawCutFaceBand(ctx, piece.def, r, chord.halfLength * r);
    ctx.restore();
  }
  ctx.restore();
}
var Game = class {
  constructor(canvas2, audio2, events) {
    this.background = new DojoBackground();
    this.effects = new Effects();
    this.blade = new Blade();
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.phase = "menu";
    this.mode = "classic";
    this.resumePhase = "playing";
    this.fruits = [];
    this.pieces = [];
    this.nextUid = 1;
    this.score = 0;
    this.lives = 0;
    this.maxLives = 0;
    this.timeLeft = null;
    this.elapsed = 0;
    this.stats = { cut: 0, maxCombo: 0, misses: 0, bombs: 0 };
    this.scores = loadScores();
    this.career = loadCareer();
    this.spawnTimer = 0;
    this.attractTimer = 0;
    this.readyTimer = 0;
    this.readyCount = 0;
    this.goBanner = 0;
    this.pendingEnd = null;
    this.freezeTimer = 0;
    this.doubleTimer = 0;
    this.frenzyTimer = 0;
    this.strokeSlices = 0;
    this.strokeHadBomb = false;
    this.strokeGuards = [];
    this.lastPointer = { x: 0, y: 0, has: false };
    this.lastWhoosh = 0;
    this.reducedMotion = false;
    const ctx = canvas2.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("canvas 2d context unavailable");
    this.canvas = canvas2;
    this.ctx = ctx;
    this.audio = audio2;
    this.events = events;
    warmupFruitArt();
  }
  resize(width, height, dpr) {
    if (width <= 0 || height <= 0) return;
    const oldWidth = this.width;
    const oldHeight = this.height;
    this.width = width;
    this.height = height;
    const dprLimit = Math.sqrt(85e5 / (width * height));
    this.dpr = clamp(Math.min(dpr, dprLimit), 0.85, 2);
    this.canvas.width = Math.round(width * this.dpr);
    this.canvas.height = Math.round(height * this.dpr);
    if (oldWidth > 0 && oldHeight > 0 && (oldWidth !== width || oldHeight !== height)) {
      const sx = width / oldWidth;
      const sy = height / oldHeight;
      const s = Math.min(sx, sy);
      for (const fruit of this.fruits) {
        fruit.x *= sx;
        fruit.y *= sy;
        fruit.vx *= sx;
        fruit.vy *= sy;
        fruit.r *= s;
        fruit.gravity *= sy;
      }
      for (const piece of this.pieces) {
        piece.x *= sx;
        piece.y *= sy;
        piece.vx *= sx;
        piece.vy *= sy;
        piece.r *= s;
        piece.boundR *= s;
        piece.gravity *= sy;
      }
    }
    this.background.resize(width, height, this.dpr);
    this.effects.setDpr(this.dpr);
    this.effects.clearSplats();
    this.blade.reset();
  }
  // ------------------------------------------------------------------ 状态切换
  start(mode) {
    this.mode = mode;
    const config = MODE_CONFIG[mode];
    this.score = 0;
    this.stats = { cut: 0, maxCombo: 0, misses: 0, bombs: 0 };
    this.lives = config.lives;
    this.maxLives = config.lives;
    this.timeLeft = config.duration;
    this.elapsed = 0;
    this.spawnTimer = 0.8;
    this.readyTimer = 1.8;
    this.readyCount = 0;
    this.goBanner = 0;
    this.pendingEnd = null;
    this.freezeTimer = 0;
    this.doubleTimer = 0;
    this.frenzyTimer = 0;
    this.strokeSlices = 0;
    this.strokeHadBomb = false;
    this.strokeGuards = [];
    this.lastPointer = { x: 0, y: 0, has: false };
    this.fruits = [];
    this.pieces = [];
    this.effects.reset();
    this.blade.reset();
    this.setPhase("ready");
    this.audio.playCountdown(false);
  }
  setReducedMotion(value) {
    this.reducedMotion = value;
    this.background.setReducedMotion(value);
    this.effects.setReducedMotion(value);
  }
  pause() {
    if (this.phase !== "playing" && this.phase !== "ready") return;
    this.resumePhase = this.phase;
    this.blade.reset();
    this.strokeSlices = 0;
    this.strokeGuards = [];
    this.setPhase("paused");
  }
  resume() {
    if (this.phase !== "paused") return;
    this.setPhase(this.resumePhase);
    void this.audio.ensure();
  }
  restart() {
    this.start(this.mode);
  }
  toMenu() {
    this.fruits = [];
    this.pieces = [];
    this.effects.reset();
    this.blade.reset();
    this.score = 0;
    this.lives = 0;
    this.maxLives = 0;
    this.timeLeft = null;
    this.pendingEnd = null;
    this.attractTimer = 0.6;
    this.strokeSlices = 0;
    this.strokeHadBomb = false;
    this.strokeGuards = [];
    this.readyTimer = 0;
    this.goBanner = 0;
    this.freezeTimer = 0;
    this.doubleTimer = 0;
    this.frenzyTimer = 0;
    this.setPhase("menu");
  }
  getPhase() {
    return this.phase;
  }
  getMode() {
    return this.mode;
  }
  /** 每个模式的最高分，供 HUD 和卡片使用。 */
  getBests() {
    return {
      classic: this.scores.classic[0]?.score ?? 0,
      arcade: this.scores.arcade[0]?.score ?? 0,
      zen: this.scores.zen[0]?.score ?? 0
    };
  }
  getScores(mode) {
    return this.scores[mode].map((entry) => entry.score);
  }
  getCareer() {
    return { ...this.career };
  }
  getHud() {
    const buffs = [];
    if (this.freezeTimer > 0) buffs.push({ kind: "freeze", left: this.freezeTimer, total: 5.5 });
    if (this.doubleTimer > 0) buffs.push({ kind: "double", left: this.doubleTimer, total: 8 });
    if (this.frenzyTimer > 0) buffs.push({ kind: "frenzy", left: this.frenzyTimer, total: 4.5 });
    return {
      mode: this.mode,
      score: this.score,
      best: Math.max(this.getBests()[this.mode], this.score),
      lives: this.lives,
      maxLives: this.maxLives,
      timeLeft: this.timeLeft == null ? null : Math.max(0, this.timeLeft),
      buffs
    };
  }
  // ------------------------------------------------------------------ 输入
  pointerDown(x, y, pointerId, now) {
    if (this.phase !== "playing") return;
    this.strokeGuards = [];
    this.blade.start(x, y, pointerId, now);
    this.lastPointer = { x, y, has: true };
    this.strokeSlices = 0;
    this.strokeHadBomb = false;
    this.lastWhoosh = now;
    this.audio.playWhoosh(0.4);
  }
  pointerMove(x, y, pointerId, now) {
    if (!this.blade.isActive || this.blade.activePointer !== pointerId) return;
    this.lastPointer = { x, y, has: true };
    const segment = this.blade.move(x, y, now);
    if (segment) {
      if (segment.speed > 130 && now - this.lastWhoosh > 110) {
        this.audio.playWhoosh(clamp(segment.speed / 1500, 0.2, 1));
        this.lastWhoosh = now;
      }
      this.trySlice(segment);
    }
    this.updateStrokeGuards(x, y);
  }
  pointerUp(now) {
    if (!this.blade.isActive) return;
    this.blade.end(now);
    this.finishStroke();
    this.strokeGuards = [];
  }
  pointerCancel(now) {
    if (!this.blade.isActive) return;
    this.blade.end(now);
    this.strokeSlices = 0;
    this.strokeHadBomb = false;
    this.strokeGuards = [];
  }
  // ------------------------------------------------------------------ 更新
  update(dtRaw) {
    const dt = clamp(dtRaw, 0, 0.05);
    const now = performance.now();
    this.audio.update(dt);
    this.blade.update(now);
    if (this.phase === "paused") return;
    this.background.update(dt);
    if (this.phase === "menu") {
      this.attractTimer -= dt;
      if (this.attractTimer <= 0) {
        this.attractTimer = rand(1.5, 2.7);
        if (this.fruits.length < 6) this.spawnEntity("fruit", null, true);
      }
      this.updateWorld(dt * 0.72, false);
      this.effects.update(dt);
      return;
    }
    if (this.phase === "ready") {
      this.readyTimer -= dt;
      const count = Math.ceil(this.readyTimer / 0.6);
      if (count > 0 && count !== this.readyCount) {
        this.readyCount = count;
        this.audio.playCountdown(false);
      }
      this.effects.update(dt);
      if (this.readyTimer <= 0) {
        this.readyTimer = 0;
        this.goBanner = 0.62;
        this.spawnTimer = 0.35;
        this.setPhase("playing");
        this.audio.playCountdown(true);
      }
      return;
    }
    if (this.phase === "ending") {
      if (this.pendingEnd) {
        this.pendingEnd.timer -= dt;
        if (this.pendingEnd.timer <= 0) {
          this.finishGame();
          return;
        }
      }
      this.updateWorld(dt * 0.6, false);
      this.effects.update(dt);
      return;
    }
    if (this.phase === "over") {
      this.updateWorld(dt * 0.45, false);
      this.effects.update(dt);
      return;
    }
    this.elapsed += dt;
    this.goBanner = Math.max(0, this.goBanner - dt);
    this.updateBuffs(dt);
    if (this.timeLeft != null) {
      this.timeLeft -= dt;
      if (this.timeLeft <= 0) {
        this.timeLeft = 0;
        this.startEnd("time");
        return;
      }
    }
    this.spawnTimer -= dt;
    if (this.spawnTimer <= 0) {
      const limit = this.frenzyTimer > 0 ? 18 : 13;
      if (this.fruits.length < limit) this.spawnWave();
      this.spawnTimer = this.nextSpawnDelay();
    }
    this.updateWorld(dt * (this.freezeTimer > 0 ? 0.34 : 1), true);
    this.effects.update(dt);
  }
  updateBuffs(dt) {
    this.freezeTimer = Math.max(0, this.freezeTimer - dt);
    this.doubleTimer = Math.max(0, this.doubleTimer - dt);
    this.frenzyTimer = Math.max(0, this.frenzyTimer - dt);
  }
  updateWorld(dt, scorable) {
    const { width, height } = this;
    for (const fruit of this.fruits) {
      fruit.age += dt;
      fruit.x += fruit.vx * dt;
      fruit.y += fruit.vy * dt;
      fruit.vy += fruit.gravity * dt;
      fruit.rot += fruit.vr * dt;
      fruit.fuse += dt;
    }
    const keepFruits = [];
    for (const fruit of this.fruits) {
      if (fruit.y - fruit.r > height + 80 && fruit.vy > 0) {
        if (scorable && this.phase === "playing" && fruit.kind === "fruit") {
          this.registerMiss(fruit);
        }
        continue;
      }
      if (fruit.x < -width * 0.4 || fruit.x > width * 1.4) continue;
      keepFruits.push(fruit);
    }
    this.fruits = keepFruits;
    for (const piece of this.pieces) {
      piece.age += dt;
      piece.x += piece.vx * dt;
      piece.y += piece.vy * dt;
      piece.vy += piece.gravity * dt;
      piece.rot += piece.vr * dt;
    }
    this.pieces = this.pieces.filter(
      (piece) => piece.age < piece.life && piece.y - piece.boundR < height + 120 && piece.x > -width * 0.5 && piece.x < width * 1.5
    );
  }
  registerMiss(fruit) {
    this.stats.misses += 1;
    if (this.mode !== "classic") return;
    this.lives = Math.max(0, this.lives - 1);
    this.effects.addPopup(fruit.x, this.height - 72, "\xD7", "#ff5a6e", 30, "\u6F0F\u6389\u4E86");
    this.effects.addShake(4);
    this.audio.playMiss();
    if (this.lives <= 0) this.startEnd("lives");
  }
  // ------------------------------------------------------------------ 生成
  nextSpawnDelay() {
    if (this.frenzyTimer > 0) return 0.15;
    if (this.mode === "arcade") return clamp(1.1 - this.elapsed * 8e-3, 0.48, 1.1) * rand(0.86, 1.16);
    if (this.mode === "zen") return clamp(1.6 - this.elapsed * 4e-3, 0.9, 1.6) * rand(0.9, 1.16);
    return clamp(1.3 - this.elapsed * 6e-3, 0.62, 1.3) * rand(0.86, 1.16);
  }
  spawnWave() {
    if (this.frenzyTimer > 0) {
      this.spawnEntity("fruit");
      if (chance(0.35)) this.spawnEntity("fruit");
      return;
    }
    let group = 1;
    const ramp = clamp(this.elapsed / 45, 0, 1);
    if (chance(0.28 + ramp * 0.35)) group += 1;
    if (this.mode === "arcade" && chance(0.16 + ramp * 0.22)) group += 1;
    if (this.mode === "zen") group = chance(0.3) ? 2 : 1;
    group = Math.min(group, 3);
    for (let i = 0; i < group; i += 1) {
      if (this.fruits.length >= 16) break;
      const activeBanana = this.fruits.some((fruit) => fruit.kind === "banana");
      const activeBombs = this.fruits.filter((fruit) => fruit.kind === "bomb").length;
      if (!activeBanana && this.elapsed > 7 && this.mode !== "zen" && chance(this.mode === "arcade" ? 0.06 : 0.021)) {
        this.spawnEntity("banana", chance(0.4) ? "freeze" : chance(0.5) ? "double" : "frenzy");
        continue;
      }
      if (this.mode !== "zen" && this.elapsed > 6 && activeBombs < 2) {
        const bombChance = this.mode === "arcade" ? 0.075 + Math.min(0.09, this.elapsed * 1e-3) : 0.03 + Math.min(0.07, this.elapsed * 11e-4);
        if (chance(bombChance)) {
          this.spawnEntity("bomb");
          continue;
        }
      }
      this.spawnEntity("fruit");
    }
  }
  spawnEntity(kind, special = null, menu = false) {
    const { width, height } = this;
    const def = kind === "fruit" ? randomFruitDef() : null;
    const base = clamp(Math.min(width, height) * 0.069, 25, 56);
    const depth = rand(0.12, 1);
    const depthScale = 0.87 + depth * 0.18;
    const r = kind === "bomb" ? base * 1.08 * depthScale : kind === "banana" ? base * 0.92 * depthScale : base * (def?.size ?? 1) * depthScale;
    const x = rand(width * 0.13, width * 0.87);
    const direction = x < width / 2 ? 1 : -1;
    const targetX = clamp(x + direction * rand(width * 0.06, width * 0.3), width * 0.08, width * 0.92);
    const gravity = height * (menu ? 1.08 : 1.55);
    const apex = height * (menu ? rand(0.55, 0.76) : rand(0.72, 0.9));
    const vy = -Math.sqrt(2 * gravity * apex);
    const timeUp = -vy / gravity;
    const vx = (targetX - x) / (2 * timeUp) * rand(0.82, 1.18);
    this.fruits.push({
      uid: this.nextUid++,
      kind,
      def,
      special: kind === "banana" ? special ?? (chance(0.4) ? "freeze" : chance(0.5) ? "double" : "frenzy") : null,
      x,
      y: height + r + 14,
      vx,
      vy,
      gravity,
      r,
      rot: rand(0, TAU),
      vr: rand(-2.4, 2.4) * (kind === "bomb" ? 0.5 : 1),
      depth,
      age: 0,
      fuse: 0
    });
  }
  // ------------------------------------------------------------------ 切割
  trySlice(segment) {
    if (this.phase !== "playing") return;
    if (segment.speed < 85) return;
    const fruitHits = this.fruits.filter((fruit) => {
      const radius = fruit.kind === "bomb" ? fruit.r * 0.88 : fruit.r;
      return segmentCircleHit(segment.x1, segment.y1, segment.x2, segment.y2, fruit.x, fruit.y, radius);
    });
    const protectedPieces = /* @__PURE__ */ new Set();
    for (const guard of this.strokeGuards) {
      for (const piece of guard.pieces) protectedPieces.add(piece);
    }
    const pieceHits = this.pieces.filter(
      (piece) => !protectedPieces.has(piece) && segmentCircleHit(segment.x1, segment.y1, segment.x2, segment.y2, piece.x, piece.y, piece.boundR * 0.96)
    );
    for (const fruit of fruitHits) {
      const index = this.fruits.indexOf(fruit);
      if (index === -1) continue;
      if (fruit.kind === "bomb") {
        this.fruits.splice(index, 1);
        this.hitBomb(fruit);
        if (this.phase !== "playing") return;
      } else if (fruit.kind === "banana") {
        this.fruits.splice(index, 1);
        this.hitBanana(fruit);
      } else {
        const pieces = this.hitFruit(fruit, segment);
        if (!pieces) continue;
        this.fruits.splice(index, 1);
        this.addPieces(pieces);
        this.addStrokeGuard(fruit.x, fruit.y, fruit.r * 1.06, pieces);
      }
    }
    if (this.phase !== "playing") return;
    for (const piece of pieceHits) {
      if (!this.pieces.includes(piece)) continue;
      this.hitPiece(piece, segment);
    }
  }
  hitFruit(fruit, segment) {
    if (!fruit.def) return null;
    const art = getFruitArt(fruit.def);
    const line = lineFromSegment(segment, fruit.x, fruit.y, fruit.rot, fruit.r);
    const baseArea = polygonStats(art.silhouette).area;
    const pieces = this.splitSource(
      {
        def: fruit.def,
        r: fruit.r,
        rot: fruit.rot,
        vx: fruit.vx,
        vy: fruit.vy,
        vr: fruit.vr,
        gravity: fruit.gravity,
        depth: fruit.depth,
        centroid: [0, 0],
        cuts: [],
        poly: art.silhouette,
        spriteX: fruit.x,
        spriteY: fruit.y
      },
      line,
      baseArea,
      true
    );
    if (!pieces) return null;
    const critical = chance(0.085);
    const double = this.doubleTimer > 0;
    const points = fruit.def.points * (critical ? 2 : 1) * (double ? 2 : 1);
    this.score += points;
    this.stats.cut += 1;
    this.strokeSlices += 1;
    const subParts = [];
    if (critical) subParts.push("\u4F1A\u5FC3");
    if (double) subParts.push("\u53CC\u500D");
    this.effects.addPopup(
      fruit.x,
      fruit.y - fruit.r * 0.5,
      `+${points}`,
      critical ? "#ffcf5c" : double ? "#ffe9a8" : "#f3ead8",
      clamp(fruit.r * 0.7, 18, 30),
      subParts.join(" \xB7 ")
    );
    this.effects.sliceBurst(fruit.x, fruit.y, fruit.r, fruit.def, segment.angle, clamp(fruit.r / 38, 0.7, 1.4));
    this.audio.playSlice(clamp(fruit.r / 48, 0.25, 1), FRUIT_PITCH[fruit.def.id]);
    if (critical) this.audio.playCritical();
    return pieces;
  }
  hitPiece(piece, segment) {
    if (piece.cuts.length >= MAX_PIECE_CUTS) return;
    const center = pieceSpriteCenter(piece);
    const line = lineFromSegment(segment, center.x, center.y, piece.rot, piece.r);
    const baseArea = polygonStats(getFruitArt(piece.def).silhouette).area;
    const nextPieces = this.splitSource(
      {
        def: piece.def,
        r: piece.r,
        rot: piece.rot,
        vx: piece.vx,
        vy: piece.vy,
        vr: piece.vr,
        gravity: piece.gravity,
        depth: piece.depth,
        centroid: piece.centroid,
        cuts: piece.cuts,
        poly: piece.poly,
        spriteX: center.x,
        spriteY: center.y
      },
      line,
      baseArea,
      false
    );
    if (!nextPieces) return;
    const index = this.pieces.indexOf(piece);
    if (index === -1) return;
    this.pieces.splice(index, 1);
    this.addPieces(nextPieces);
    this.addStrokeGuard(piece.x, piece.y, Math.max(12, piece.boundR * 1.04), nextPieces);
    this.effects.sliceBurst(
      piece.x,
      piece.y,
      Math.max(10, piece.boundR),
      piece.def,
      segment.angle,
      0.42
    );
    this.effects.addRing(
      piece.x,
      piece.y,
      piece.boundR * 0.25,
      piece.boundR * 1.45,
      withAlpha("#ffffff", 0.35),
      0.2,
      1.5
    );
    this.audio.playSlice(0.18, 1.3);
  }
  splitSource(source, line, baseArea, allowCenterFallback) {
    if (source.cuts.length >= MAX_PIECE_CUTS) return null;
    const minArea = baseArea * MIN_PIECE_AREA_RATIO;
    const attempt = (nx, ny, d) => {
      const polyA = clipPolygon(source.poly, nx, ny, d);
      const polyB = clipPolygon(source.poly, -nx, -ny, -d);
      if (polyA.length < 3 || polyB.length < 3) return null;
      const a = polygonStats(polyA);
      const b = polygonStats(polyB);
      if (a.area < minArea || b.area < minArea) return null;
      return { nx, ny, d, polyA, polyB, a, b };
    };
    let result = attempt(line.nx, line.ny, line.d);
    if (!result && allowCenterFallback) {
      result = attempt(line.nx, line.ny, 0);
    }
    if (!result) return null;
    return [
      this.makePiece(source, result.polyA, result.a, { nx: result.nx, ny: result.ny, d: result.d }, -1, line),
      this.makePiece(source, result.polyB, result.b, { nx: -result.nx, ny: -result.ny, d: -result.d }, 1, line)
    ];
  }
  makePiece(source, poly, stats, constraint, side, cut) {
    const cos = Math.cos(source.rot);
    const sin = Math.sin(source.rot);
    const [cx, cy] = stats.centroid;
    const offsetX = cx * source.r;
    const offsetY = cy * source.r;
    const x = source.spriteX + (cos * offsetX - sin * offsetY);
    const y = source.spriteY + (sin * offsetX + cos * offsetY);
    const dx = (cx - source.centroid[0]) * source.r;
    const dy = (cy - source.centroid[1]) * source.r;
    const leverX = cos * dx - sin * dy;
    const leverY = sin * dx + cos * dy;
    let vx = source.vx - source.vr * leverY;
    let vy = source.vy + source.vr * leverX;
    const sepX = -constraint.nx;
    const sepY = -constraint.ny;
    const sepWorldX = cos * sepX - sin * sepY;
    const sepWorldY = sin * sepX + cos * sepY;
    const impulse = rand(45, 95) * clamp(source.r / 45, 0.65, 1.2);
    vx += sepWorldX * impulse + rand(-10, 10);
    vy += sepWorldY * impulse - rand(4, 18);
    const alongWorldX = cos * cut.tx - sin * cut.ty;
    const alongWorldY = sin * cut.tx + cos * cut.ty;
    const along = rand(70, 130) * clamp(source.r / 45, 0.75, 1.35) * clamp(cut.speed / 1e3, 0.5, 2);
    vx += alongWorldX * along;
    vy += alongWorldY * along - rand(0, 5);
    const piece = {
      def: source.def,
      x,
      y,
      vx,
      vy,
      gravity: source.gravity,
      r: source.r,
      rot: source.rot,
      vr: source.vr + side * rand(1.2, 3.4),
      depth: source.depth,
      age: 0,
      life: rand(6, 8),
      poly,
      centroid: [cx, cy],
      boundR: stats.boundR * source.r,
      cuts: [...source.cuts, constraint],
      art: document.createElement("canvas"),
      artSize: 0
    };
    this.bakePieceArt(piece);
    return piece;
  }
  /** 果块形状不再变化；把裁切和切面一次性烘焙，避免每帧重复 clip / 渐变。 */
  bakePieceArt(piece) {
    const logicalSize = Math.ceil(piece.r * (SPRITE_DRAW + 0.7));
    const scale = clamp(this.dpr, 1, 1.5);
    const [canvas2, ctx] = createCanvas(logicalSize * scale, logicalSize * scale);
    ctx.setTransform(scale, 0, 0, scale, canvas2.width / 2, canvas2.height / 2);
    renderPieceArtTo(ctx, piece);
    piece.art = canvas2;
    piece.artSize = logicalSize;
  }
  addStrokeGuard(x, y, radius, pieces) {
    this.strokeGuards.push({ x, y, r: Math.max(8, radius), pieces });
  }
  updateStrokeGuards(x, y) {
    this.strokeGuards = this.strokeGuards.filter(
      (guard) => Math.hypot(x - guard.x, y - guard.y) <= guard.r
    );
  }
  addPieces(pieces) {
    for (const piece of pieces) this.pieces.push(piece);
    if (this.pieces.length > MAX_PIECES) {
      this.pieces.splice(0, this.pieces.length - MAX_PIECES);
    }
  }
  hitBomb(fruit) {
    this.stats.bombs += 1;
    this.effects.bomb(fruit.x, fruit.y, fruit.r);
    this.audio.playBomb();
    this.strokeSlices = 0;
    this.strokeHadBomb = true;
    if (this.mode === "classic") {
      this.events.onToast("\u70B8\u5F39\uFF01\u7ECF\u5178\u6A21\u5F0F\u7ED3\u675F", "bad");
      this.startEnd("bomb");
    } else {
      this.score = Math.max(0, this.score - 20);
      this.effects.addPopup(fruit.x, fruit.y - fruit.r * 0.5, "\u221220", "#ff5a6e", clamp(fruit.r * 0.7, 20, 30), "\u70B8\u5F39");
      this.events.onToast("\u70B8\u5F39\uFF01\u221220 \u5206", "bad");
    }
  }
  hitBanana(fruit) {
    const special = fruit.special ?? "freeze";
    this.stats.cut += 1;
    this.effects.bananaBurst(fruit.x, fruit.y, fruit.r, special);
    this.audio.playSpecial(special);
    if (special === "freeze") {
      this.freezeTimer = Math.max(this.freezeTimer, 5.5);
      this.effects.freezeBurst(this.width, this.height);
      this.events.onToast("\u51B0\u51BB\u9999\u8549\uFF01\u6C34\u679C\u6162\u4E0B\u6765\u4E86", "cool");
    } else if (special === "double") {
      this.doubleTimer = Math.max(this.doubleTimer, 8);
      this.events.onToast("\u53CC\u500D\u9999\u8549\uFF01\u5F97\u5206 \xD72", "gold");
    } else {
      this.frenzyTimer = Math.max(this.frenzyTimer, 4.5);
      this.spawnTimer = Math.min(this.spawnTimer, 0.1);
      this.effects.frenzyBurst(this.width, this.height);
      this.events.onToast("\u72C2\u70ED\u9999\u8549\uFF01\u6C34\u679C\u66B4\u8D70", "good");
    }
    this.effects.addPopup(
      fruit.x,
      fruit.y - fruit.r * 0.5,
      SPECIAL_COLORS[special].label,
      SPECIAL_COLORS[special].color,
      clamp(fruit.r * 0.55, 16, 24)
    );
  }
  finishStroke() {
    if (this.strokeHadBomb) {
      this.strokeSlices = 0;
      this.strokeHadBomb = false;
      return;
    }
    if (this.strokeSlices >= 3 && this.phase === "playing") {
      const multiplier = this.doubleTimer > 0 ? 2 : 1;
      const bonus = this.strokeSlices * 10 * multiplier;
      this.score += bonus;
      this.stats.maxCombo = Math.max(this.stats.maxCombo, this.strokeSlices);
      this.events.onCombo(this.strokeSlices, bonus);
      this.audio.playCombo(this.strokeSlices);
      this.effects.addRing(
        this.lastPointer.x,
        this.lastPointer.y,
        10,
        90 + this.strokeSlices * 14,
        withAlpha("#ffcf5c", 0.7),
        0.5,
        3
      );
    }
    this.strokeSlices = 0;
  }
  startEnd(reason) {
    if (this.phase === "ending" || this.phase === "over") return;
    this.blade.reset();
    this.strokeSlices = 0;
    this.pendingEnd = {
      timer: reason === "bomb" ? 1 : reason === "lives" ? 0.55 : 0.4,
      reason
    };
    this.setPhase("ending");
  }
  finishGame() {
    const reason = this.pendingEnd?.reason ?? "time";
    this.pendingEnd = null;
    this.freezeTimer = 0;
    this.doubleTimer = 0;
    this.frenzyTimer = 0;
    const previousBest = this.getBests()[this.mode];
    let rank = 0;
    if (this.score > 0) {
      const entry = { score: this.score, at: Date.now() };
      const list = [...this.scores[this.mode], entry].sort((a, b) => b.score - a.score || a.at - b.at).slice(0, TOP_COUNT);
      const index = list.indexOf(entry);
      rank = index >= 0 ? index + 1 : 0;
      this.scores[this.mode] = list;
    }
    const newBest = rank === 1 && this.score > 0;
    this.career.games += 1;
    this.career.cuts += this.stats.cut;
    this.career.bombs += this.stats.bombs;
    this.career.bestCombo = Math.max(this.career.bestCombo, this.stats.maxCombo);
    writeStorage(SCORES_KEY, this.scores);
    writeStorage(CAREER_KEY, this.career);
    this.phase = "over";
    this.blade.reset();
    this.audio.playGameOver();
    this.events.onGameOver({
      mode: this.mode,
      score: this.score,
      best: Math.max(previousBest, this.score),
      newBest,
      reason,
      stats: { ...this.stats },
      rank
    });
    this.events.onPhase(this.phase, this.mode);
  }
  setPhase(phase) {
    this.phase = phase;
    this.events.onPhase(phase, this.mode);
  }
  // ------------------------------------------------------------------ 渲染
  render(now) {
    if (this.width <= 0 || this.height <= 0) return;
    const ctx = this.ctx;
    const { width, height } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const [shakeX, shakeY] = this.effects.getShake();
    ctx.save();
    ctx.translate(shakeX, shakeY);
    this.background.draw(ctx);
    this.background.drawDynamic(ctx);
    this.effects.drawSplats(ctx);
    this.drawEntities(ctx, now);
    this.effects.draw(ctx);
    this.drawBuffTint(ctx);
    this.blade.draw(ctx, now, this.bladeAccent());
    ctx.restore();
    this.drawVignette(ctx, width, height);
    if (this.phase === "ready") this.drawCountdown(ctx);
    if (this.goBanner > 0 && this.phase === "playing") this.drawGoBanner(ctx);
    this.effects.drawFlash(ctx, width, height);
  }
  // 原 DOM .vignette 层烘焙进画布：DOM 层与 HUD 同静态段，段构建/变体切换要全屏重光栅化；
  // 烘焙后 HUD 自成小段（顶部窄条），每帧多两笔全屏渐变填充，在 GPU 画布上可忽略。
  drawVignette(ctx, width, height) {
    const r = Math.hypot(width / 2, height / 2);
    const radial = ctx.createRadialGradient(width / 2, height * 0.46, r * 0.42, width / 2, height * 0.46, r);
    radial.addColorStop(0, "rgba(2,3,6,0)");
    radial.addColorStop(0.42, "rgba(2,3,6,0)");
    radial.addColorStop(0.78, "rgba(2,3,6,.34)");
    radial.addColorStop(1, "rgba(2,3,6,.72)");
    ctx.fillStyle = radial;
    ctx.fillRect(0, 0, width, height);
    const linear = ctx.createLinearGradient(0, 0, 0, height);
    linear.addColorStop(0, "rgba(3,4,8,.22)");
    linear.addColorStop(0.2, "rgba(3,4,8,0)");
    linear.addColorStop(0.82, "rgba(3,4,8,0)");
    linear.addColorStop(1, "rgba(3,4,8,.34)");
    ctx.fillStyle = linear;
    ctx.fillRect(0, 0, width, height);
  }
  drawEntities(ctx, now) {
    const items = [];
    for (const fruit of this.fruits) {
      items.push({ depth: fruit.depth, run: () => this.drawFruitEntity(ctx, fruit, now) });
    }
    for (const piece of this.pieces) {
      items.push({ depth: piece.depth, run: () => this.drawPiece(ctx, piece) });
    }
    items.sort((a, b) => a.depth - b.depth);
    for (const item of items) item.run();
  }
  drawFruitEntity(ctx, fruit, now) {
    const { x, y, r, rot } = fruit;
    const pulse = 0.5 + 0.5 * Math.sin(now * 6e-3 + fruit.uid);
    ctx.save();
    ctx.translate(x, y);
    if (fruit.kind === "bomb") {
      const aura = ctx.createRadialGradient(0, 0, r * 0.2, 0, 0, r * 1.9);
      aura.addColorStop(0, `rgba(255,90,110,${0.12 + pulse * 0.08})`);
      aura.addColorStop(1, "rgba(255,90,110,0)");
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(0, 0, r * 1.9, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = `rgba(255,90,110,${0.2 + pulse * 0.24})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, r * 1.16, 0, TAU);
      ctx.stroke();
    } else if (fruit.kind === "banana" && fruit.special) {
      const special = SPECIAL_COLORS[fruit.special];
      const aura = ctx.createRadialGradient(0, 0, r * 0.1, 0, 0, r * 2.2);
      aura.addColorStop(0, special.glow);
      aura.addColorStop(0.45, withAlpha(special.color, 0.16));
      aura.addColorStop(1, withAlpha(special.color, 0));
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(0, 0, r * 2.2, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = withAlpha(special.color, 0.38 + pulse * 0.25);
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 7]);
      ctx.beginPath();
      ctx.arc(0, 0, r * 1.24, now * 1e-3, now * 1e-3 + TAU);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.rotate(rot);
    if (fruit.kind === "fruit" && fruit.def) {
      const art = getFruitArt(fruit.def);
      ctx.drawImage(
        art.canvas,
        -r * SPRITE_DRAW / 2,
        -r * SPRITE_DRAW / 2,
        r * SPRITE_DRAW,
        r * SPRITE_DRAW
      );
    } else if (fruit.kind === "bomb") {
      ctx.drawImage(
        getBombArt(),
        -r * SPRITE_DRAW / 2,
        -r * SPRITE_DRAW / 2,
        r * SPRITE_DRAW,
        r * SPRITE_DRAW
      );
      const flick = 1.6 + pulse * 2.4;
      ctx.fillStyle = "rgba(255,150,60,0.42)";
      ctx.beginPath();
      ctx.arc(r * 0.34, -r * 1.12, flick * 2.6, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "#ffe27a";
      ctx.beginPath();
      ctx.arc(r * 0.34, -r * 1.12, flick, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "#fffbe8";
      ctx.beginPath();
      ctx.arc(r * 0.34, -r * 1.12, flick * 0.42, 0, TAU);
      ctx.fill();
    } else if (fruit.kind === "banana" && fruit.special) {
      ctx.drawImage(
        getBananaArt(fruit.special),
        -r * SPRITE_DRAW / 2,
        -r * SPRITE_DRAW / 2,
        r * SPRITE_DRAW,
        r * SPRITE_DRAW
      );
    }
    ctx.restore();
  }
  drawPiece(ctx, piece) {
    const fade = piece.age > piece.life - 0.45 ? clamp((piece.life - piece.age) / 0.45, 0, 1) : 1;
    if (fade <= 0 || piece.artSize <= 0) return;
    const half = piece.artSize / 2;
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.translate(piece.x, piece.y);
    ctx.rotate(piece.rot);
    ctx.drawImage(piece.art, -half, -half, piece.artSize, piece.artSize);
    ctx.restore();
  }
  drawCountdown(ctx) {
    const { width, height } = this;
    const count = Math.max(1, Math.ceil(this.readyTimer / 0.6));
    const frac = 1 - this.readyTimer % 0.6 / 0.6;
    const size = Math.min(width, height) * 0.2;
    const scale = 0.88 + frac * 0.18;
    const alpha = 0.38 + 0.62 * (1 - frac);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(width / 2, height * 0.47);
    ctx.scale(scale, scale);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const ring = size * 0.92;
    ctx.strokeStyle = "rgba(255,90,110,0.35)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(0, 0, ring, -Math.PI / 2, -Math.PI / 2 + TAU * (1 - this.readyTimer % 0.6 / 0.6));
    ctx.stroke();
    ctx.font = `900 ${size}px "Bahnschrift", "Arial Black", "Microsoft YaHei", sans-serif`;
    ctx.lineWidth = size * 0.08;
    ctx.strokeStyle = "rgba(4,5,9,0.7)";
    ctx.lineJoin = "round";
    ctx.strokeText(String(count), 0, size * 0.03);
    ctx.fillStyle = "#f3ead8";
    ctx.fillText(String(count), 0, size * 0.03);
    ctx.font = '700 12px "Cascadia Code", Consolas, monospace';
    ctx.fillStyle = "rgba(243,234,216,0.58)";
    ctx.fillText("\u51C6 \u5907", 0, -size * 0.85);
    ctx.restore();
  }
  drawGoBanner(ctx) {
    const { width, height } = this;
    const t = 1 - this.goBanner / 0.62;
    const alpha = clamp(1 - t * 1.1, 0, 1);
    const size = Math.min(width, height) * 0.15;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(width / 2, height * 0.47);
    ctx.scale(0.9 + easeOutCubic(clamp(t * 1.8, 0, 1)) * 0.16, 0.9 + easeOutCubic(clamp(t * 1.8, 0, 1)) * 0.16);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${size}px "Bahnschrift", "Arial Black", "Microsoft YaHei", sans-serif`;
    ctx.lineWidth = size * 0.08;
    ctx.strokeStyle = "rgba(4,5,9,0.72)";
    ctx.lineJoin = "round";
    ctx.strokeText("\u5F00\u65A9", 0, 0);
    const gradient = ctx.createLinearGradient(-size, 0, size, 0);
    gradient.addColorStop(0, "#ff8491");
    gradient.addColorStop(0.5, "#ffcf5c");
    gradient.addColorStop(1, "#ff5a6e");
    ctx.fillStyle = gradient;
    ctx.fillText("\u5F00\u65A9", 0, 0);
    ctx.restore();
  }
  drawBuffTint(ctx) {
    const { width, height } = this;
    if (this.freezeTimer > 0) {
      const frost = ctx.createRadialGradient(width / 2, height / 2, Math.min(width, height) * 0.14, width / 2, height / 2, Math.max(width, height) * 0.72);
      frost.addColorStop(0, "rgba(108,232,255,0.015)");
      frost.addColorStop(0.55, "rgba(90,200,255,0.055)");
      frost.addColorStop(1, "rgba(120,225,255,0.22)");
      ctx.fillStyle = frost;
      ctx.fillRect(0, 0, width, height);
    }
    if (this.frenzyTimer > 0) {
      const pulse = 0.04 + 0.025 * Math.sin(performance.now() * 8e-3);
      const frenzy = ctx.createRadialGradient(width / 2, height / 2, Math.min(width, height) * 0.2, width / 2, height / 2, Math.max(width, height) * 0.7);
      frenzy.addColorStop(0, "rgba(183,140,255,0)");
      frenzy.addColorStop(1, `rgba(183,140,255,${pulse})`);
      ctx.fillStyle = frenzy;
      ctx.fillRect(0, 0, width, height);
    }
    if (this.doubleTimer > 0) {
      const gold = ctx.createRadialGradient(width / 2, height / 2, Math.min(width, height) * 0.25, width / 2, height / 2, Math.max(width, height) * 0.72);
      gold.addColorStop(0, "rgba(255,207,92,0)");
      gold.addColorStop(1, "rgba(255,207,92,0.07)");
      ctx.fillStyle = gold;
      ctx.fillRect(0, 0, width, height);
    }
  }
  bladeAccent() {
    if (this.freezeTimer > 0) return "#bff7ff";
    if (this.frenzyTimer > 0) return "#e0c2ff";
    if (this.doubleTimer > 0) return "#ffe9a8";
    return "#ffe4e8";
  }
  // ------------------------------------------------------------------ 调试
  debugSnapshot() {
    return {
      phase: this.phase,
      mode: this.mode,
      score: this.score,
      lives: this.lives,
      timeLeft: this.timeLeft,
      fruits: this.fruits.map((fruit) => ({
        uid: fruit.uid,
        kind: fruit.kind,
        x: fruit.x,
        y: fruit.y,
        r: fruit.r,
        special: fruit.special
      })),
      pieces: this.pieces.map((piece) => ({
        x: piece.x,
        y: piece.y,
        r: piece.boundR,
        cuts: piece.cuts.length,
        rot: piece.rot
      })),
      guards: this.strokeGuards.length,
      stats: { ...this.stats },
      career: this.getCareer(),
      scores: {
        classic: this.getScores("classic"),
        arcade: this.getScores("arcade"),
        zen: this.getScores("zen")
      },
      freeze: this.freezeTimer,
      double: this.doubleTimer,
      frenzy: this.frenzyTimer,
      width: this.width,
      height: this.height
    };
  }
  debugSpawn(kind = "fruit", fruitId, x, y, special = "freeze") {
    const def = kind === "fruit" ? fruitId && fruitId in FRUIT_DEFS ? FRUIT_DEFS[fruitId] : randomFruitDef() : null;
    const r = clamp(Math.min(this.width, this.height) * 0.069, 25, 56) * (def?.size ?? 1);
    const entity = {
      uid: this.nextUid++,
      kind,
      def,
      special: kind === "banana" ? special : null,
      x: x ?? this.width / 2,
      y: y ?? this.height * 0.42,
      vx: 0,
      vy: 0,
      gravity: 0,
      r,
      rot: 0,
      vr: 0,
      depth: 0.8,
      age: 0,
      fuse: 0
    };
    this.fruits.push(entity);
    return entity.uid;
  }
  debugSlice(x1, y1, x2, y2) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    this.strokeGuards = [];
    this.trySlice({ x1, y1, x2, y2, speed: 1400, angle });
  }
  debugLoseLife() {
    if (this.mode === "classic" && this.phase === "playing") {
      this.lives = Math.max(0, this.lives - 1);
      this.stats.misses += 1;
      if (this.lives <= 0) this.startEnd("lives");
    }
  }
  debugExpire() {
    if (this.timeLeft != null) this.timeLeft = 0.05;
  }
  debugFinish() {
    if (this.phase === "playing" || this.phase === "ending") {
      this.pendingEnd = { timer: 0, reason: "time" };
      this.finishGame();
    }
  }
};

// src/main.ts
var $ = (id) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing #${id}`);
  return element;
};
var MODE_LABEL = {
  classic: "\u7ECF\u5178",
  arcade: "\u8857\u673A",
  zen: "\u7985\u610F"
};
var MODE_STORAGE = "fruit-ninja:mode:v1";
var MUTE_STORAGE = "fruit-ninja:muted:v1";
var canvas = $("stage");
var app = $("app");
var hud = $("hud");
var hudMode = $("hud-mode");
var scoreEl = $("score");
var hudBest = $("hud-best");
var livesEl = $("lives");
var timerWrap = $("timer-wrap");
var timerEl = $("timer");
var buffsEl = $("buffs");
var pauseBtn = $("pause-btn");
var soundBtn = $("sound-btn");
var comboBanner = $("combo-banner");
var comboText = $("combo-text");
var comboBonus = $("combo-bonus");
var toast = $("toast");
var screenStart = $("screen-start");
var screenPause = $("screen-pause");
var screenOver = $("screen-over");
var modeCards = [...document.querySelectorAll(".mode-card")];
var startBtn = $("start-btn");
var startSound = $("start-sound");
var pauseSound = $("pause-sound");
var resumeBtn = $("resume-btn");
var restartBtn = $("restart-btn");
var pauseMenuBtn = $("pause-menu-btn");
var againBtn = $("again-btn");
var overMenuBtn = $("over-menu-btn");
var overTitle = $("over-title");
var overReason = $("over-reason");
var finalScore = $("final-score");
var finalBest = $("final-best");
var recordBadge = $("record-badge");
var statCut = $("stat-cut");
var statCombo = $("stat-combo");
var statMiss = $("stat-miss");
var careerLine = $("career-line");
var rankLine = $("rank-line");
var exitButtons = [
  $("exit-btn"),
  $("pause-exit"),
  $("over-exit")
];
var embedded = window.parent !== window;
var validModes = ["classic", "arcade", "zen"];
var params = new URLSearchParams(location.search);
var storedMode = readStorage(MODE_STORAGE, "classic");
var queryMode = params.get("mode");
var selectedMode = validModes.includes(queryMode) ? queryMode : validModes.includes(storedMode) ? storedMode : "classic";
var muted = readStorage(MUTE_STORAGE, false);
var audio = new AudioEngine(muted);
var game = new Game(canvas, audio, {
  onPhase,
  onGameOver,
  onCombo,
  onToast
});
canvas.tabIndex = -1;
var comboTimer = 0;
var toastTimer = 0;
var scoreBumpTimer = 0;
var lastScore = 0;
var lastLost = -1;
var lastBuffKey = "";
var lastTimerValue = "";
var lastBest = -1;
var activePointer = null;
var resizeRaf = 0;
var allowMenuFocus = false;
function isTextTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("button, a, input, select, textarea"));
}
function setSelectedMode(mode, silent = false) {
  selectedMode = mode;
  writeStorage(MODE_STORAGE, mode);
  for (const card of modeCards) {
    card.setAttribute("aria-pressed", String(card.dataset.mode === mode));
  }
  if (!silent) audio.playUi();
}
function updateBestLabels() {
  const bests = game.getBests();
  document.querySelectorAll("[data-best]").forEach((element) => {
    const mode = element.dataset.best;
    element.textContent = formatScore(bests[mode] ?? 0);
  });
}
function updateCareerLabels() {
  const career = game.getCareer();
  careerLine.textContent = `\u751F\u6DAF ${formatScore(career.cuts)} \u65A9 \xB7 ${formatScore(career.games)} \u5C40 \xB7 \u6700\u9AD8\u8FDE\u65A9 ${formatScore(career.bestCombo)}`;
}
function applyMuteUi() {
  soundBtn.classList.toggle("is-muted", muted);
  soundBtn.setAttribute("aria-pressed", String(!muted));
  soundBtn.title = muted ? "\u6253\u5F00\u97F3\u6548" : "\u5173\u95ED\u97F3\u6548";
  soundBtn.setAttribute("aria-label", soundBtn.title);
  startSound.textContent = muted ? "\u97F3\u6548\uFF1A\u5173" : "\u97F3\u6548\uFF1A\u5F00";
  pauseSound.textContent = muted ? "\u97F3\u6548\uFF1A\u5173" : "\u97F3\u6548\uFF1A\u5F00";
  startSound.setAttribute("aria-pressed", String(!muted));
  pauseSound.setAttribute("aria-pressed", String(!muted));
}
function toggleMute() {
  muted = !muted;
  writeStorage(MUTE_STORAGE, muted);
  audio.setMuted(muted);
  if (!muted) {
    void audio.ensure();
    audio.playUi();
  }
  applyMuteUi();
}
function setScreens(screen) {
  screenStart.hidden = screen !== "start";
  screenPause.hidden = screen !== "pause";
  screenOver.hidden = screen !== "over";
}
function clearCombo() {
  window.clearTimeout(comboTimer);
  comboBanner.hidden = true;
}
function clearToast() {
  window.clearTimeout(toastTimer);
  toast.hidden = true;
}
function releasePointer() {
  if (activePointer == null) return;
  try {
    if (canvas.hasPointerCapture(activePointer)) canvas.releasePointerCapture(activePointer);
  } catch {
  }
  activePointer = null;
  document.body.classList.remove("is-slicing");
}
function onPhase(phase) {
  const showHud = phase !== "menu" && phase !== "over";
  hud.hidden = !showHud;
  pauseBtn.disabled = phase !== "playing";
  document.body.classList.toggle("is-playing", phase === "ready" || phase === "playing" || phase === "ending");
  if (phase !== "playing") {
    clearCombo();
    releasePointer();
    document.body.classList.remove("is-slicing");
  }
  if (phase === "menu") {
    setScreens("start");
    updateBestLabels();
    updateCareerLabels();
    if (allowMenuFocus && document.hasFocus()) {
      window.requestAnimationFrame(() => startBtn.focus({ preventScroll: true }));
    }
  } else if (phase === "paused") {
    setScreens("pause");
    if (document.hasFocus()) {
      window.requestAnimationFrame(() => resumeBtn.focus({ preventScroll: true }));
    }
  } else if (phase === "over") {
    setScreens("over");
    if (document.hasFocus()) {
      window.requestAnimationFrame(() => againBtn.focus({ preventScroll: true }));
    }
  } else {
    setScreens("none");
    if (phase === "ready") {
      lastScore = 0;
      lastLost = -1;
      lastBuffKey = "__reset__";
      lastTimerValue = "";
      buffsEl.replaceChildren();
    }
    if (phase === "playing" && document.hasFocus()) {
      window.requestAnimationFrame(() => canvas.focus({ preventScroll: true }));
    }
  }
  if (phase !== "over") clearToast();
}
function onGameOver(result) {
  const titles = {
    time: "\u65F6\u95F4\u5230",
    lives: "\u673A\u4F1A\u7528\u5C3D",
    bomb: "\u70B8\u5F39\u7EC8\u7ED3",
    quit: "\u65A9\u51FB\u7ED3\u675F"
  };
  const reasons = {
    time: "TIME UP \xB7 \u65F6\u95F4\u5230",
    lives: "NO LIVES \xB7 \u4E09\u6B21\u5931\u8BEF",
    bomb: "BOOM \xB7 \u70B8\u5F39\u7EC8\u7ED3",
    quit: "ROUND OVER"
  };
  overTitle.textContent = titles[result.reason];
  overReason.textContent = reasons[result.reason];
  finalScore.textContent = formatScore(result.score);
  finalBest.textContent = formatScore(result.best);
  recordBadge.hidden = !result.newBest;
  rankLine.hidden = result.rank <= 0;
  if (result.rank > 0) rankLine.textContent = `\u672C\u5C40\u8FDB\u5165\u524D 5 \xB7 \u7B2C ${result.rank} \u540D`;
  statCut.textContent = formatScore(result.stats.cut);
  statCombo.textContent = formatScore(result.stats.maxCombo);
  statMiss.textContent = `${formatScore(result.stats.misses)} / ${formatScore(result.stats.bombs)}`;
  updateBestLabels();
  updateCareerLabels();
}
function onCombo(count, bonus) {
  comboText.textContent = `${count} \u8FDE\u65A9`;
  comboBonus.textContent = `+${formatScore(bonus)}`;
  comboBanner.hidden = true;
  void comboBanner.offsetWidth;
  comboBanner.hidden = false;
  window.clearTimeout(comboTimer);
  comboTimer = window.setTimeout(() => {
    comboBanner.hidden = true;
  }, 1e3);
}
function onToast(message, tone) {
  toast.textContent = message;
  toast.className = `toast is-${tone}`;
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 2100);
}
function startGame(mode = selectedMode) {
  if (mode !== selectedMode) setSelectedMode(mode, true);
  void audio.ensure();
  audio.playUi();
  clearCombo();
  clearToast();
  lastScore = 0;
  lastLost = -1;
  lastBuffKey = "__reset__";
  lastTimerValue = "";
  buffsEl.replaceChildren();
  game.start(mode);
}
function togglePause() {
  const phase = game.getPhase();
  if (phase === "playing") {
    game.pause();
    audio.playUi();
  } else if (phase === "paused") {
    game.resume();
    audio.playUi();
  }
}
function exitToHub() {
  if (embedded) {
    window.parent.postMessage({ type: "lowpoly:exit" }, "*");
  }
}
function bestBufferText(value) {
  return formatScore(value);
}
function syncHud() {
  if (hud.hidden) return;
  const snapshot = game.getHud();
  const phase = game.getPhase();
  hudMode.textContent = MODE_LABEL[snapshot.mode];
  const scoreText = formatScore(snapshot.score);
  if (scoreEl.textContent !== scoreText) {
    scoreEl.textContent = scoreText;
    if (snapshot.score > lastScore) {
      scoreEl.classList.remove("bump");
      void scoreEl.offsetWidth;
      scoreEl.classList.add("bump");
      window.clearTimeout(scoreBumpTimer);
      scoreBumpTimer = window.setTimeout(() => scoreEl.classList.remove("bump"), 190);
    }
    lastScore = snapshot.score;
  }
  if (lastBest !== snapshot.best) {
    hudBest.textContent = bestBufferText(snapshot.best);
    lastBest = snapshot.best;
  }
  if (snapshot.maxLives > 0) {
    livesEl.hidden = false;
    if (livesEl.childElementCount !== snapshot.maxLives) {
      livesEl.replaceChildren(
        ...Array.from({ length: snapshot.maxLives }, () => document.createElement("span"))
      );
      lastLost = -1;
    }
    const lost = snapshot.maxLives - snapshot.lives;
    [...livesEl.children].forEach((element, index) => {
      const shouldLose = index >= snapshot.maxLives - lost;
      element.classList.toggle("lost", shouldLose);
    });
    if (lastLost >= 0 && lost > lastLost) {
      const node = livesEl.children[snapshot.maxLives - lost];
      if (node) {
        node.classList.add("just-lost");
        window.setTimeout(() => node.classList.remove("just-lost"), 460);
      }
    }
    lastLost = lost;
  } else {
    livesEl.hidden = true;
    livesEl.replaceChildren();
  }
  if (snapshot.timeLeft == null) {
    timerWrap.hidden = true;
  } else {
    timerWrap.hidden = false;
    const value = String(Math.ceil(snapshot.timeLeft));
    if (value !== lastTimerValue) {
      timerEl.textContent = value;
      lastTimerValue = value;
    }
    timerWrap.classList.toggle("is-low", snapshot.timeLeft <= 10 && phase === "playing");
  }
  const buffKey = snapshot.buffs.map((buff) => `${buff.kind}:${Math.ceil(buff.left * 10)}`).join("|");
  if (buffKey !== lastBuffKey) {
    lastBuffKey = buffKey;
    buffsEl.replaceChildren(...snapshot.buffs.map((buff) => {
      const chip = document.createElement("span");
      chip.className = `buff buff-${buff.kind}`;
      const icon = document.createElement("i");
      icon.textContent = buff.kind === "freeze" ? "\u2744" : buff.kind === "double" ? "\xD72" : "\u26A1";
      const label = document.createElement("span");
      label.textContent = `${Math.ceil(buff.left)}s`;
      chip.append(icon, label);
      return chip;
    }));
  }
}
function scheduleResize() {
  if (resizeRaf) return;
  resizeRaf = window.requestAnimationFrame(() => {
    resizeRaf = 0;
    const width = app.clientWidth || window.innerWidth;
    const height = app.clientHeight || window.innerHeight;
    game.resize(width, height, window.devicePixelRatio || 1);
  });
}
function pointFromEvent(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}
canvas.addEventListener("pointerdown", (event) => {
  if (game.getPhase() !== "playing") return;
  if (activePointer != null) return;
  void audio.ensure();
  activePointer = event.pointerId;
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch {
  }
  const point = pointFromEvent(event);
  game.pointerDown(point.x, point.y, event.pointerId, performance.now());
  document.body.classList.add("is-slicing");
  event.preventDefault();
});
canvas.addEventListener("pointermove", (event) => {
  if (activePointer !== event.pointerId) return;
  const point = pointFromEvent(event);
  game.pointerMove(point.x, point.y, event.pointerId, performance.now());
  event.preventDefault();
});
var endPointer = (event) => {
  if (activePointer !== event.pointerId) return;
  game.pointerUp(performance.now());
  releasePointer();
};
window.addEventListener("pointerup", endPointer);
window.addEventListener("pointercancel", (event) => {
  if (activePointer !== event.pointerId) return;
  game.pointerCancel(performance.now());
  releasePointer();
});
canvas.addEventListener("contextmenu", (event) => event.preventDefault());
window.addEventListener("pointerdown", () => void audio.ensure(), { capture: true });
startBtn.addEventListener("click", () => startGame());
modeCards.forEach((card) => {
  card.addEventListener("click", () => {
    const mode = card.dataset.mode;
    if (validModes.includes(mode)) setSelectedMode(mode);
  });
});
resumeBtn.addEventListener("click", () => {
  void audio.ensure();
  game.resume();
  audio.playUi();
});
restartBtn.addEventListener("click", () => {
  void audio.ensure();
  game.restart();
  audio.playUi();
});
pauseMenuBtn.addEventListener("click", () => {
  game.toMenu();
  audio.playUi();
});
againBtn.addEventListener("click", () => {
  void audio.ensure();
  game.restart();
  audio.playUi();
});
overMenuBtn.addEventListener("click", () => {
  game.toMenu();
  audio.playUi();
});
pauseBtn.addEventListener("click", togglePause);
soundBtn.addEventListener("click", toggleMute);
startSound.addEventListener("click", toggleMute);
pauseSound.addEventListener("click", toggleMute);
exitButtons.forEach((button) => button.addEventListener("click", exitToHub));
document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented) return;
  const key = event.key;
  const phase = game.getPhase();
  void audio.ensure();
  if (key === "Escape") {
    if (phase === "playing") {
      event.preventDefault();
      game.pause();
      audio.playUi();
    } else if (phase === "paused") {
      event.preventDefault();
      game.resume();
      audio.playUi();
    } else if (phase === "over") {
      event.preventDefault();
      game.toMenu();
    }
    return;
  }
  if (key === "m" || key === "M") {
    event.preventDefault();
    toggleMute();
    return;
  }
  if (phase === "menu") {
    if (key === "1" || key === "2" || key === "3") {
      setSelectedMode(validModes[Number(key) - 1]);
      return;
    }
    if (key === "Enter" && !isTextTarget(document.activeElement)) {
      event.preventDefault();
      startGame();
    }
    return;
  }
  if (phase === "playing" && (key === "p" || key === "P")) {
    event.preventDefault();
    game.pause();
    audio.playUi();
    return;
  }
  if (phase === "paused" && key === "Enter" && !isTextTarget(document.activeElement)) {
    event.preventDefault();
    game.resume();
    return;
  }
  if (phase === "over" && (key === "r" || key === "R")) {
    event.preventDefault();
    game.restart();
    return;
  }
  if (phase === "over" && key === "Enter" && !isTextTarget(document.activeElement)) {
    event.preventDefault();
    game.restart();
  }
});
function pauseForFocusLoss() {
  if (game.getPhase() === "playing") game.pause();
}
window.addEventListener("blur", pauseForFocusLoss);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseForFocusLoss();
});
exitButtons.forEach((button) => {
  button.hidden = !embedded;
});
var footDot = document.querySelector(".foot-dot");
if (footDot) footDot.hidden = !embedded;
applyMuteUi();
setSelectedMode(selectedMode, true);
updateBestLabels();
updateCareerLabels();
var motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
game.setReducedMotion(motionQuery.matches);
motionQuery.addEventListener?.("change", (event) => game.setReducedMotion(event.matches));
scheduleResize();
game.toMenu();
allowMenuFocus = true;
audio.setMuted(muted);
var lastFrame = performance.now();
function frame(now) {
  const dt = (now - lastFrame) / 1e3;
  lastFrame = now;
  game.update(dt);
  game.render(now);
  syncHud();
  window.requestAnimationFrame(frame);
}
window.requestAnimationFrame(frame);
window.addEventListener("resize", scheduleResize);
new ResizeObserver(scheduleResize).observe(app);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) lastFrame = performance.now();
});
if (params.get("autostart") === "1") {
  window.setTimeout(() => startGame(selectedMode), 260);
}
if (embedded) {
  window.parent.postMessage({ type: "lowpoly:ready" }, "*");
}
window.__fruitNinja = {
  game,
  audio,
  start: (mode = selectedMode) => startGame(mode),
  state: () => game.debugSnapshot(),
  spawn: (kind = "fruit", fruitId, x, y, special) => game.debugSpawn(kind, fruitId, x, y, special),
  slice: (x1, y1, x2, y2) => game.debugSlice(x1, y1, x2, y2),
  loseLife: () => game.debugLoseLife(),
  expire: () => game.debugExpire(),
  finish: () => game.debugFinish(),
  bests: () => game.getBests(),
  scores: () => ({
    classic: game.getScores("classic"),
    arcade: game.getScores("arcade"),
    zen: game.getScores("zen")
  }),
  career: () => game.getCareer()
};
