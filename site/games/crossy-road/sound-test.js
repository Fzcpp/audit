// src/config.ts
var SOUND_KEY = "crossy-road-sound";
var CHARACTERS = [
  { id: "chicken", name: "\u5C0F\u9E21", line: "\u4E00\u5207\u53F2\u8BD7\u65C5\u7A0B\u7684\u8D77\u70B9", price: 0, color: "#f7f2e2" },
  { id: "frog", name: "\u9752\u86D9", line: "\u6C60\u5858\u8FB9\u6700\u7075\u6D3B\u7684\u8DF3\u8DC3\u8005", price: 20, color: "#5fbf4a" },
  { id: "penguin", name: "\u4F01\u9E45", line: "\u8D70\u8DEF\u6447\u6446\uFF0C\u8FC7\u9A6C\u8DEF\u4E0D\u614C", price: 40, color: "#2b3547" },
  { id: "cat", name: "\u6A58\u732B", line: "\u4E5D\u6761\u547D\uFF1F\u8FD9\u91CC\u53EA\u7B97\u4E00\u6761", price: 70, color: "#f28f2e" },
  { id: "dog", name: "\u67F4\u72AC", line: "\u95FB\u7740\u91D1\u5E01\u5473\u4E00\u8DEF\u5411\u524D", price: 100, color: "#d9a05a" },
  { id: "robot", name: "\u673A\u5668\u4EBA", line: "\u7CBE\u786E\u8BA1\u7B97\u6BCF\u4E00\u6B21\u8D77\u8DF3", price: 150, color: "#8fa6b8" },
  { id: "dino", name: "\u5C0F\u6050\u9F99", line: "\u53F2\u524D\u5DE8\u517D\u4E5F\u6015\u706B\u8F66", price: 220, color: "#57b857" },
  { id: "unicorn", name: "\u72EC\u89D2\u517D", line: "\u8E29\u7740\u5F69\u8679\u6A2A\u7A7F\u9A6C\u8DEF", price: 300, color: "#f6d7e8" }
];
var CHARACTER_BY_ID = new Map(CHARACTERS.map((character) => [character.id, character]));

// src/audio.ts
var Sfx = class {
  ctx = null;
  ambientSource = null;
  ambientGain = null;
  ambientWanted = false;
  masterVolume = 1;
  enabled = true;
  constructor() {
    try {
      this.enabled = localStorage.getItem(SOUND_KEY) !== "off";
    } catch {
      this.enabled = true;
    }
  }
  ensure() {
    if (!this.ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return;
      this.ctx = new Ctor();
    }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {
    });
  }
  setVolume(value) {
    this.masterVolume = Math.max(0, Math.min(1, value));
    if (this.ambientGain && this.ctx) {
      this.ambientGain.gain.cancelScheduledValues(this.ctx.currentTime);
      this.ambientGain.gain.setTargetAtTime(
        Math.max(1e-4, 6e-3 * this.masterVolume),
        this.ctx.currentTime,
        0.05
      );
    }
    return this.masterVolume;
  }
  get volume() {
    return this.masterVolume;
  }
  get audioState() {
    return this.ctx?.state ?? "not-started";
  }
  toggle() {
    this.enabled = !this.enabled;
    try {
      localStorage.setItem(SOUND_KEY, this.enabled ? "on" : "off");
    } catch {
    }
    if (!this.enabled) {
      const wanted = this.ambientWanted;
      this.stopAmbient();
      this.ambientWanted = wanted;
    } else if (this.ambientWanted) {
      this.startAmbient();
    }
    return this.enabled;
  }
  /** Soft looping wind bed. Only runs during an active run. */
  startAmbient() {
    this.ambientWanted = true;
    if (!this.enabled) return;
    this.ensure();
    const ctx = this.ctx;
    if (!ctx || this.ambientSource) return;
    const length = Math.floor(ctx.sampleRate * 2.2);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let previous = 0;
    for (let i = 0; i < length; i++) {
      previous = previous * 0.96 + (Math.random() * 2 - 1) * 0.08;
      data[i] = previous;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(360, ctx.currentTime);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(1e-4, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(Math.max(1e-4, 6e-3 * this.masterVolume), ctx.currentTime + 1.2);
    source.connect(filter).connect(gain).connect(ctx.destination);
    source.start();
    this.ambientSource = source;
    this.ambientGain = gain;
  }
  stopAmbient() {
    this.ambientWanted = false;
    const ctx = this.ctx;
    if (!ctx || !this.ambientSource || !this.ambientGain) return;
    const source = this.ambientSource;
    const gain = this.ambientGain;
    this.ambientSource = null;
    this.ambientGain = null;
    gain.gain.cancelScheduledValues(ctx.currentTime);
    gain.gain.setValueAtTime(Math.max(1e-4, gain.gain.value), ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(1e-4, ctx.currentTime + 0.22);
    window.setTimeout(() => {
      try {
        source.stop();
        source.disconnect();
        gain.disconnect();
      } catch {
      }
    }, 280);
  }
  tone(freq, duration, type, volume, endFreq, delay = 0) {
    if (!this.enabled) return;
    this.ensure();
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (endFreq !== void 0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), t + duration);
    const level = Math.max(1e-4, volume * this.masterVolume);
    gain.gain.setValueAtTime(1e-4, t);
    gain.gain.linearRampToValueAtTime(level, t + 0.012);
    gain.gain.exponentialRampToValueAtTime(1e-4, t + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + duration + 0.05);
  }
  noise(duration, volume, cutoff, delay = 0) {
    if (!this.enabled) return;
    this.ensure();
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime + delay;
    const length = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(cutoff, t);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.max(1e-4, volume * this.masterVolume), t);
    gain.gain.exponentialRampToValueAtTime(1e-4, t + duration);
    src.connect(filter).connect(gain).connect(ctx.destination);
    src.start(t);
  }
  ui() {
    this.tone(620, 0.05, "triangle", 0.025, 760);
  }
  start() {
    this.tone(320, 0.09, "triangle", 0.035, 440);
    this.tone(480, 0.11, "triangle", 0.03, 640, 0.08);
  }
  hop(charged = 0) {
    const lift = 1 + Math.max(0, Math.min(1, charged)) * 0.22;
    this.tone(260 * lift, 0.09, "sine", 0.045, 430 * lift);
    this.noise(0.04, 0.012, 1400);
  }
  characterHop(id, charged = 0) {
    const lift = 1 + Math.max(0, Math.min(1, charged)) * 0.18;
    switch (id) {
      case "frog":
        this.tone(180 * lift, 0.06, "square", 0.032, 120 * lift);
        this.tone(150 * lift, 0.07, "square", 0.025, 95 * lift, 0.055);
        break;
      case "penguin":
        this.tone(360 * lift, 0.09, "triangle", 0.04, 270 * lift);
        this.noise(0.05, 0.012, 900);
        break;
      case "cat":
        this.tone(680 * lift, 0.12, "sine", 0.035, 940 * lift);
        break;
      case "dog":
        this.tone(430 * lift, 0.06, "square", 0.03, 250 * lift);
        this.tone(360 * lift, 0.07, "square", 0.025, 210 * lift, 0.06);
        break;
      case "robot":
        this.tone(860 * lift, 0.07, "square", 0.025, 1180 * lift);
        this.tone(1180 * lift, 0.05, "square", 0.018, 1320 * lift, 0.06);
        break;
      case "dino":
        this.tone(170 * lift, 0.11, "sawtooth", 0.038, 90 * lift);
        break;
      case "unicorn":
        this.tone(980 * lift, 0.07, "triangle", 0.03, 1380 * lift);
        this.tone(1480 * lift, 0.09, "sine", 0.02, 1800 * lift, 0.05);
        break;
      default:
        this.tone(560 * lift, 0.07, "triangle", 0.038, 780 * lift);
        this.noise(0.035, 0.01, 1500);
    }
  }
  chargeStart() {
    this.tone(180, 0.18, "sine", 0.018, 260);
  }
  chargeFull() {
    this.tone(880, 0.1, "triangle", 0.025, 1140);
    this.tone(1320, 0.1, "sine", 0.016, 1500, 0.06);
  }
  bump() {
    this.tone(120, 0.07, "square", 0.02, 85);
  }
  coin() {
    this.tone(980, 0.06, "triangle", 0.03, 1220);
    this.tone(1480, 0.08, "triangle", 0.022, 1720, 0.045);
  }
  splash() {
    this.noise(0.42, 0.055, 1e3);
    this.tone(220, 0.25, "sine", 0.025, 90);
  }
  crash() {
    this.noise(0.32, 0.08, 820);
    this.tone(95, 0.28, "sawtooth", 0.055, 40);
  }
  eagle() {
    this.tone(1400, 0.22, "sawtooth", 0.028, 480);
    this.tone(1100, 0.16, "square", 0.016, 320, 0.12);
  }
  milestone() {
    this.tone(740, 0.08, "triangle", 0.025, 980);
    this.tone(1120, 0.1, "triangle", 0.02, 1340, 0.07);
  }
  theme() {
    this.tone(392, 0.18, "sine", 0.02, 494);
    this.tone(587, 0.22, "sine", 0.018, 660, 0.16);
  }
  buy() {
    this.tone(520, 0.08, "triangle", 0.03, 660);
    this.tone(660, 0.08, "triangle", 0.03, 830, 0.07);
    this.tone(880, 0.12, "triangle", 0.03, 1100, 0.14);
  }
  deny() {
    this.tone(180, 0.09, "square", 0.025, 130);
    this.tone(140, 0.12, "square", 0.02, 95, 0.09);
  }
  record() {
    this.tone(660, 0.1, "triangle", 0.035, 880);
    this.tone(880, 0.1, "triangle", 0.035, 1100, 0.09);
    this.tone(1320, 0.18, "triangle", 0.04, 1760, 0.18);
  }
};

// src/sound-test.ts
var sfx = new Sfx();
sfx.enabled = true;
var VOLUME_KEY = "crossy-road-soundtest-volume";
var chargeInput = document.getElementById("charge");
var chargeValue = document.getElementById("charge-value");
var volumeInput = document.getElementById("volume");
var volumeValue = document.getElementById("volume-value");
var muteButton = document.getElementById("mute");
var ambientButton = document.getElementById("ambient");
var audioStatus = document.getElementById("audio-status");
var nowPlaying = document.getElementById("now-playing");
var repeatButton = document.getElementById("repeat");
var lastAction = null;
var ambientOn = false;
var statusTimer = 0;
var soundGroups = [
  {
    title: "\u79FB\u52A8\u4E0E\u84C4\u529B",
    subtitle: "\u70B9\u6309\u524D\u5148\u770B\u770B\u8FD9\u4E9B\u77ED\u4FC3\u53CD\u9988",
    container: "motion-grid",
    sounds: [
      { name: "\u84C4\u529B\u5F00\u59CB", note: "\u6309\u4F4F\u753B\u9762\u65F6", play: () => sfx.chargeStart() },
      { name: "\u84C4\u529B\u6EE1\u683C", note: "\u84C4\u529B\u5708\u586B\u6EE1\u65F6", play: () => sfx.chargeFull() },
      { name: "\u649E\u5230\u969C\u788D", note: "\u6811\u3001\u77F3\u5934\u6321\u8DEF", play: () => sfx.bump() },
      { name: "\u8DF3\u8DC3\u57FA\u7840\u97F3", note: "\u89D2\u8272\u58F0\u7EBF\u4E4B\u5916\u7684\u5E95\u97F3", play: () => sfx.hop(chargeInput.valueAsNumber / 100) }
    ]
  },
  {
    title: "\u4E16\u754C\u4E0E\u5956\u52B1",
    subtitle: "\u91D1\u5E01\u3001\u7EAA\u5F55\u548C\u5956\u52B1\u53CD\u9988",
    container: "world-grid",
    sounds: [
      { name: "\u91D1\u5E01", note: "\u62FE\u53D6\u4E00\u679A\u91D1\u5E01", play: () => sfx.coin() },
      { name: "\u91CC\u7A0B\u7891", note: "\u6BCF 10 \u683C\u5956\u52B1", play: () => sfx.milestone() },
      { name: "\u5730\u8C8C\u5207\u6362", note: "\u8FDB\u5165\u65B0\u5730\u8C8C", play: () => sfx.theme() },
      { name: "\u65B0\u7EAA\u5F55", note: "\u8D8A\u8FC7\u7EAA\u5F55\u95E8", play: () => sfx.record() }
    ]
  },
  {
    title: "\u5931\u8D25",
    subtitle: "\u6BCF\u4E00\u79CD\u7ED3\u675F\u90FD\u6709\u81EA\u5DF1\u7684\u58F0\u97F3",
    container: "fail-grid",
    sounds: [
      { name: "\u843D\u6C34", note: "\u6389\u8FDB\u6CB3\u91CC", play: () => sfx.splash() },
      { name: "\u8F66\u7978 / \u649E\u51FB", note: "\u88AB\u6C7D\u8F66\u6216\u706B\u8F66\u649E\u5230", play: () => sfx.crash() },
      { name: "\u8001\u9E70\u6293\u8D70", note: "\u7AD9\u5728\u539F\u5730\u592A\u4E45", play: () => sfx.eagle() }
    ]
  },
  {
    title: "\u754C\u9762\u4E0E\u5546\u5E97",
    subtitle: "\u83DC\u5355\u548C\u89D2\u8272\u6536\u85CF",
    container: "ui-grid",
    sounds: [
      { name: "\u754C\u9762\u70B9\u51FB", note: "\u83DC\u5355 / \u5F39\u5C42\u64CD\u4F5C", play: () => sfx.ui() },
      { name: "\u5F00\u5C40\u63D0\u793A", note: "\u5F00\u59CB\u4E00\u5C40\u65F6", play: () => sfx.start() },
      { name: "\u8D2D\u4E70\u6210\u529F", note: "\u89E3\u9501\u89D2\u8272", play: () => sfx.buy() },
      { name: "\u91D1\u5E01\u4E0D\u8DB3", note: "\u4E70\u4E0D\u8D77\u89D2\u8272", play: () => sfx.deny() }
    ]
  }
];
function setStatus(text) {
  nowPlaying.textContent = text;
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => {
    audioStatus.textContent = `\u97F3\u9891\u5F15\u64CE\uFF1A${sfx.audioState === "running" ? "\u8FD0\u884C\u4E2D" : sfx.audioState}`;
  }, 1200);
  audioStatus.textContent = `\u6B63\u5728\u8BD5\u542C\uFF1A${text}`;
}
function play(name, action) {
  sfx.ensure();
  lastAction = action;
  action();
  setStatus(name);
}
function makeSoundCard(def) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sound-card";
  const icon = document.createElement("span");
  icon.className = "sound-icon";
  icon.textContent = "\u266A";
  const copy = document.createElement("span");
  copy.className = "sound-copy";
  const name = document.createElement("b");
  name.textContent = def.name;
  const note = document.createElement("small");
  note.textContent = def.note;
  copy.append(name, note);
  button.append(icon, copy);
  button.addEventListener("click", () => {
    play(def.name, def.play);
    button.classList.remove("is-playing");
    void button.offsetWidth;
    button.classList.add("is-playing");
    window.setTimeout(() => button.classList.remove("is-playing"), 420);
  });
  return button;
}
for (const group of soundGroups) {
  const container = document.getElementById(group.container);
  if (!container) continue;
  for (const sound of group.sounds) container.appendChild(makeSoundCard(sound));
}
var characterGrid = document.getElementById("character-grid");
for (const character of CHARACTERS) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "character-card";
  button.style.setProperty("--character-accent", character.color);
  const dot = document.createElement("span");
  dot.className = "character-dot";
  const copy = document.createElement("span");
  copy.className = "character-copy";
  const name = document.createElement("b");
  name.textContent = character.name;
  const note = document.createElement("small");
  note.textContent = character.line;
  copy.append(name, note);
  button.append(dot, copy);
  button.addEventListener("click", () => {
    const charged = chargeInput.valueAsNumber / 100;
    play(`${character.name} \xB7 \u84C4\u529B ${Math.round(charged * 100)}%`, () => sfx.characterHop(character.id, charged));
    button.classList.remove("is-playing");
    void button.offsetWidth;
    button.classList.add("is-playing");
    window.setTimeout(() => button.classList.remove("is-playing"), 420);
  });
  characterGrid.appendChild(button);
}
function updateCharge() {
  chargeValue.textContent = `${chargeInput.value}%`;
}
function updateVolume() {
  const volume = volumeInput.valueAsNumber / 100;
  sfx.setVolume(volume);
  volumeValue.textContent = `${volumeInput.value}%`;
  try {
    localStorage.setItem(VOLUME_KEY, String(volumeInput.value));
  } catch {
  }
}
function updateMute() {
  muteButton.textContent = sfx.enabled ? "\u9759\u97F3" : "\u53D6\u6D88\u9759\u97F3";
  muteButton.classList.toggle("is-off", !sfx.enabled);
  ambientButton.disabled = !sfx.enabled;
}
function toggleAmbient() {
  ambientOn = !ambientOn;
  if (ambientOn) {
    sfx.startAmbient();
    ambientButton.textContent = "\u5173\u95ED\u73AF\u5883\u98CE\u58F0";
    setStatus("\u73AF\u5883\u98CE\u58F0");
  } else {
    sfx.stopAmbient();
    ambientButton.textContent = "\u5F00\u542F\u73AF\u5883\u98CE\u58F0";
    audioStatus.textContent = "\u73AF\u5883\u98CE\u58F0\u5DF2\u5173\u95ED";
  }
  ambientButton.classList.toggle("is-off", !ambientOn);
}
chargeInput.addEventListener("input", updateCharge);
volumeInput.addEventListener("input", updateVolume);
muteButton.addEventListener("click", () => {
  sfx.toggle();
  updateMute();
  if (!sfx.enabled && ambientOn) {
    ambientOn = false;
    ambientButton.textContent = "\u5F00\u542F\u73AF\u5883\u98CE\u58F0";
    ambientButton.classList.add("is-off");
  }
});
ambientButton.addEventListener("click", toggleAmbient);
repeatButton.addEventListener("click", () => {
  if (lastAction) {
    sfx.ensure();
    lastAction();
    setStatus("\u91CD\u64AD\u4E0A\u4E00\u4E2A\u58F0\u97F3");
  }
});
try {
  const raw = localStorage.getItem(VOLUME_KEY);
  if (raw !== null) {
    const stored = Number(raw);
    if (Number.isFinite(stored) && stored >= 0 && stored <= 100) volumeInput.value = String(stored);
  }
} catch {
}
updateCharge();
updateVolume();
updateMute();
ambientButton.classList.add("is-off");
audioStatus.textContent = "\u97F3\u9891\u5F15\u64CE\uFF1A\u70B9\u51FB\u4EFB\u610F\u58F0\u97F3\u5F00\u59CB";
window.addEventListener("keydown", (event) => {
  if (event.code === "KeyM") {
    sfx.toggle();
    updateMute();
  }
});
window.__soundTest = { sfx };
