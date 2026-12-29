// src/util.ts
var TAU = Math.PI * 2;
var clamp = (value, min, max) => value < min ? min : value > max ? max : value;
var lerp = (a, b, t) => a + (b - a) * t;
var rand = (min, max) => min + Math.random() * (max - min);
var randInt = (min, max) => Math.floor(rand(min, max + 1));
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
function formatScore(value) {
  return Math.max(0, Math.round(value)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
function formatTime(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
function withAlpha(hex, alpha) {
  const value = hex.replace("#", "");
  const full = value.length === 3 ? value.split("").map((char) => char + char).join("") : value;
  const parsed = Number.parseInt(full, 16);
  const r = parsed >> 16 & 255;
  const g = parsed >> 8 & 255;
  const b = parsed & 255;
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`;
}
var toHex = (value) => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, "0");
function mixColor(a, b, t) {
  const parse = (hex) => {
    const normalized = hex.replace("#", "");
    const full = normalized.length === 3 ? normalized.split("").map((char) => char + char).join("") : normalized;
    const value = Number.parseInt(full, 16);
    return [value >> 16 & 255, value >> 8 & 255, value & 255];
  };
  const [r1, g1, b1] = parse(a);
  const [r2, g2, b2] = parse(b);
  const amount = clamp(t, 0, 1);
  return `#${toHex(lerp(r1, r2, amount))}${toHex(lerp(g1, g2, amount))}${toHex(lerp(b1, b2, amount))}`;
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
function chance(probability) {
  return Math.random() < probability;
}
function chamferRect(ctx2, x, y, w, h, cut) {
  const c = Math.min(cut, w / 2, h / 2);
  ctx2.beginPath();
  ctx2.moveTo(x + c, y);
  ctx2.lineTo(x + w - c, y);
  ctx2.lineTo(x + w, y + c);
  ctx2.lineTo(x + w, y + h - c);
  ctx2.lineTo(x + w - c, y + h);
  ctx2.lineTo(x + c, y + h);
  ctx2.lineTo(x, y + h - c);
  ctx2.lineTo(x, y + c);
  ctx2.closePath();
}

// src/levels.ts
var COLS = 13;
var WORLD_THEMES = [
  {
    id: 0,
    name: "\u9713\u8679\u6E2F",
    en: "NEON HARBOR",
    skyTop: "#030a14",
    skyBottom: "#071a27",
    accent: "#5de8ff",
    accent2: "#c8ff57",
    grid: "#2b6c86",
    shadow: "#04101a",
    glow: "#1e7fa0",
    caption: "\u6F6E\u6E7F\u7684\u9713\u8679\u706F\u7BA1\uFF0C\u5012\u6620\u5728\u5348\u591C\u7684\u6D77\u9762\u3002",
    brick: ["#eef7ff", "#ffb03a", "#5de8ff", "#8dff6a", "#ff5d7d", "#7c9dff", "#ff6ad5", "#ffe066"]
  },
  {
    id: 1,
    name: "\u6C34\u6676\u6D1E\u7A9F",
    en: "CRYSTAL CAVERN",
    skyTop: "#070417",
    skyBottom: "#17082d",
    accent: "#a78bfa",
    accent2: "#61f3ff",
    grid: "#5a3d8f",
    shadow: "#0a0517",
    glow: "#6d3eae",
    caption: "\u4F1A\u547C\u5438\u7684\u6676\u7C07\uFF0C\u628A\u6BCF\u4E00\u6B21\u649E\u51FB\u6298\u6210\u4E03\u79CD\u989C\u8272\u3002",
    brick: ["#f0ecff", "#ffb86b", "#6ff3ff", "#8dffc0", "#ff7a9c", "#9aa8ff", "#e08bff", "#ffe58a"]
  },
  {
    id: 2,
    name: "\u592A\u9633\u7194\u7089",
    en: "SOLAR FORGE",
    skyTop: "#120403",
    skyBottom: "#240b05",
    accent: "#ffb03a",
    accent2: "#ff6a3d",
    grid: "#8c4023",
    shadow: "#120504",
    glow: "#b6461c",
    caption: "\u7089\u5FC3\u628A\u91D1\u5C5E\u70E7\u6210\u7425\u73C0\u8272\uFF0C\u8FDE\u7A7A\u6C14\u90FD\u5728\u53D1\u70EB\u3002",
    brick: ["#fff1da", "#ff9a3d", "#6ff3ff", "#d4ff5a", "#ff5d4d", "#8a9bff", "#ff6ad5", "#ffd166"]
  }
];
var LEVELS = [
  {
    id: 0,
    world: 0,
    name: "\u9713\u8679\u5E8F\u66F2",
    code: "01",
    parTime: 55,
    speed: 1,
    hint: "\u79FB\u52A8\u6321\u677F\u63A5\u7403\uFF1B\u51FB\u4E2D\u6321\u677F\u4E2D\u5FC3\u89E6\u53D1\u5B8C\u7F8E\u51FB\u7403",
    rows: [
      "..333333333..",
      "...3333333...",
      "....33M33....",
      ".....2.2.....",
      "....2...2...."
    ]
  },
  {
    id: 1,
    world: 2,
    name: "\u5168\u9762\u8FC7\u8F7D",
    code: "02",
    parTime: 240,
    speed: 1.06,
    hint: "\u4E09\u9636\u6BB5\u9632\u7EBF\uFF1A\u7834\u9635\u3001\u8FC7\u8F7D\u3001\u6838\u5FC3\u3002\u6240\u6709\u673A\u5236\u90FD\u4F1A\u767B\u573A",
    rows: [],
    stages: [
      {
        label: "\u7834\u9635",
        motion: { rows: [2, 4], amp: 14, speed: 0.7 },
        phase2: {
          motion: { rows: [0, 3, 5], amp: 20, speed: 0.95 },
          armor: true,
          label: "\u7816\u5899\u6D3B\u5316"
        },
        rows: [
          "S..X..S..X..S",
          ".SS.88888.SS.",
          "..7TTTVTTT7..",
          "GG.6666666.GG",
          "..5XX5.5XX5..",
          "...SS.S.SS...",
          "..P.......P.."
        ]
      },
      {
        label: "\u8FC7\u8F7D",
        motion: { rows: [0, 2, 4], amp: 18, speed: 0.9 },
        phase2: {
          motion: { rows: [0, 1, 3, 4], amp: 26, speed: 1.2 },
          armor: true,
          label: "\u5168\u9762\u8FC7\u8F7D"
        },
        rows: [
          "G..S..X..S..G",
          ".SS.55555.SS.",
          "..T.5VVV5.T..",
          ".GG.55555.GG.",
          "..P...M...P..",
          "..8.8.8.8.8.."
        ]
      },
      {
        label: "\u6838\u5FC3",
        boss: true,
        bossHp: 60,
        rows: [
          ".............",
          "G...........G",
          "G...........G",
          ".............",
          "..S.......S..",
          "..P.......P.."
        ]
      }
    ]
  }
];
var ENDLESS_NAMES = [
  "\u566A\u58F0\u56DE\u5ECA",
  "\u5931\u91CD\u7801\u5934",
  "\u788E\u5149\u4E95",
  "\u9006\u6D41\u5854",
  "\u4F59\u70EC\u73AF",
  "\u96F6\u53F7\u6708\u53F0",
  "\u6298\u53E0\u6D77",
  "\u9759\u9ED8\u53CD\u5E94\u5806"
];
for (const level of LEVELS) {
  for (const [index, row] of level.rows.entries()) {
    if (row.length !== COLS) {
      throw new Error(`\u5173\u5361 ${level.code} \u7B2C ${index + 1} \u884C\u957F\u5EA6\u662F ${row.length}\uFF0C\u5E94\u4E3A ${COLS}`);
    }
  }
  for (const stage of level.stages ?? []) {
    for (const [index, row] of stage.rows.entries()) {
      if (row.length !== COLS) {
        throw new Error(
          `\u5173\u5361 ${level.code} ${stage.label} \u7B2C ${index + 1} \u884C\u957F\u5EA6\u662F ${row.length}\uFF0C\u5E94\u4E3A ${COLS}`
        );
      }
    }
  }
}
function generateEndlessWave(wave, seed) {
  const rng = mulberry32(seed + wave * 7919);
  const world = Math.floor((wave - 1) / 3) % WORLD_THEMES.length;
  const speed = 1 + Math.min(0.42, (wave - 1) * 0.022);
  const name = `\u7B2C ${wave} \u6CE2`;
  if (wave % 5 === 0) {
    return {
      id: -1,
      world,
      name: `${name} \xB7 \u8FF7\u4F60\u6838\u5FC3`,
      code: `WAVE ${wave}`,
      parTime: 70,
      speed,
      hint: "\u8FF7\u4F60\u6838\u5FC3 \xB7 \u51FB\u7834\u540E\u7EE7\u7EED\u524D\u8FDB",
      boss: true,
      bossHp: 18 + wave * 2,
      rows: [
        ".............",
        "G...........G",
        "G...........G",
        ".............",
        ".............",
        "............."
      ]
    };
  }
  const rowCount = Math.min(7, 4 + Math.floor(wave / 3));
  const pattern = Math.floor(rng() * 4);
  const rows = [];
  for (let row = 0; row < rowCount; row += 1) {
    let line = "";
    for (let col = 0; col < COLS; col += 1) {
      const edge = col === 0 || col === COLS - 1 || row === 0 || row === rowCount - 1;
      let filled = false;
      if (pattern === 0) {
        filled = row % 2 === 0 ? rng() < 0.9 : rng() < 0.46;
      } else if (pattern === 1) {
        const distance = Math.abs(col - 6);
        filled = rng() < (distance >= 2 && distance <= 5 ? 0.82 : 0.24);
      } else if (pattern === 2) {
        filled = (col + row * 2) % 4 !== 0 && rng() < 0.78;
      } else {
        filled = edge ? rng() < 0.8 : rng() < 0.38;
      }
      if (!filled) {
        line += ".";
        continue;
      }
      const roll = rng();
      if (wave >= 3 && roll < 0.045) line += "P";
      else if (wave >= 3 && roll < 0.09) line += "T";
      else if (wave >= 2 && roll < 0.13) line += "X";
      else if (wave >= 3 && roll < 0.18) line += "V";
      else if (wave >= 2 && roll < 0.18 + Math.min(0.1, wave * 6e-3)) line += "S";
      else if (wave >= 4 && edge && roll < 0.94) line += "G";
      else line += String(2 + Math.floor(rng() * 7));
    }
    rows.push(line);
  }
  if (rng() < 0.72) {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const row = Math.floor(rng() * rows.length);
      const col = Math.floor(rng() * COLS);
      if (rows[row]?.[col] && rows[row][col] !== "." && rows[row][col] !== "P") {
        rows[row] = `${rows[row].slice(0, col)}M${rows[row].slice(col + 1)}`;
        break;
      }
    }
  }
  const cells = [];
  for (let row = 0; row < rows.length; row += 1) {
    for (let col = 0; col < COLS; col += 1) {
      const ch = rows[row][col];
      if (ch && ch !== "." && ch !== "P") cells.push([row, col]);
    }
  }
  if (cells.length >= 2) {
    for (const [row, col] of [cells[0], cells[Math.floor(cells.length / 2)]]) {
      rows[row] = `${rows[row].slice(0, col)}P${rows[row].slice(col + 1)}`;
    }
  }
  const theme = wave % 3;
  const phase2 = theme === 1 ? {
    motion: {
      rows: [0, rowCount - 1],
      amp: 12 + Math.min(20, wave),
      speed: 0.8 + Math.min(0.5, wave * 0.02)
    },
    label: "\u91CD\u529B\u6270\u52A8"
  } : theme === 2 ? { armor: true, label: "\u6838\u5FC3\u8FC7\u8F7D" } : void 0;
  return {
    id: -1,
    world,
    name,
    code: `WAVE ${wave}`,
    parTime: 55 + rowCount * 4,
    speed,
    hint: ENDLESS_NAMES[(wave - 1) % ENDLESS_NAMES.length],
    phase2,
    motion: phase2?.motion,
    rows
  };
}

// src/game.ts
var W = 960;
var H = 640;
var PADDLE_Y = 590;
var PADDLE_BASE_W = 120;
var PADDLE_H = 14;
var BALL_R = 8;
var BASE_SPEED = 560;
var PADDLE_BOUNCE_ANGLE = 1.05;
var STEP = 1 / 120;
var BRICK_W = 60;
var BRICK_H = 22;
var BRICK_GAP_X = 6;
var BRICK_GAP_Y = 7;
var GRID_LEFT = 54;
var GRID_TOP = 138;
var POWER_TABLE = [
  "expand",
  "laser",
  "magnet",
  "slow",
  "multi",
  "fire",
  "shield",
  "life"
];
var Game = class {
  constructor(ctx2) {
    this.W = W;
    this.H = H;
    this.mode = "campaign";
    this.phase = "ready";
    this.levelIndex = 0;
    this.wave = 1;
    this.level = LEVELS[0];
    this.theme = WORLD_THEMES[0];
    this.stageIndex = 0;
    this.stageCount = 1;
    this.stageLabel = "";
    this.pendingStage = false;
    this.paddle = {
      x: W / 2,
      y: PADDLE_Y,
      w: PADDLE_BASE_W,
      h: PADDLE_H,
      targetX: W / 2,
      vx: 0
    };
    this.balls = [];
    this.bricks = [];
    this.capsules = [];
    this.bolts = [];
    this.orbs = [];
    this.particles = [];
    this.floats = [];
    this.boss = null;
    this.score = 0;
    this.lives = 3;
    this.combo = 0;
    this.comboTimer = 0;
    this.maxCombo = 0;
    this.time = 0;
    this.runTime = 0;
    this.bricksBroken = 0;
    this.levelLivesLost = 0;
    this.levelScoreStart = 0;
    this.nextLifeAt = 2e4;
    this.shake = 0;
    this.flash = 0;
    this.muted = false;
    this.paused = false;
    this.shield = 0;
    this.laserCooldown = 0;
    this.accumulator = 0;
    this.clearTimer = 0;
    this.clearAnnounced = false;
    this.pendingVictory = false;
    this.dropCounter = 0;
    this.lastDrop = null;
    this.worldTime = 0;
    this.inventory = [];
    this.overheat = false;
    this.hitStop = 0;
    this.slowmo = 0;
    this.danger = 0;
    this.paddleFlash = 0;
    this.rings = [];
    this.phase2Triggered = false;
    this.initialBreakable = 0;
    this.difficulty = "normal";
    this.seed = 20261205;
    this.powerups = {};
    this.onEvent = null;
    this.ctx = ctx2;
  }
  startCampaign(index, difficulty2 = this.difficulty) {
    this.mode = "campaign";
    this.difficulty = difficulty2;
    this.levelIndex = clamp(index, 0, LEVELS.length - 1);
    this.score = 0;
    this.lives = this.startingLives();
    this.runTime = 0;
    this.bricksBroken = 0;
    this.nextLifeAt = 2e4;
    this.levelLivesLost = 0;
    this.loadLevel(this.levelIndex);
    this.phase = "ready";
  }
  startEndless(seed = 20261205, difficulty2 = this.difficulty) {
    this.mode = "endless";
    this.difficulty = difficulty2;
    this.seed = seed;
    this.wave = 1;
    this.levelIndex = 0;
    this.score = 0;
    this.lives = this.startingLives();
    this.runTime = 0;
    this.bricksBroken = 0;
    this.nextLifeAt = 2e4;
    this.levelLivesLost = 0;
    this.loadEndlessWave();
    this.phase = "ready";
  }
  startDaily(seed, difficulty2 = this.difficulty) {
    this.startEndless(seed, difficulty2);
    this.mode = "daily";
  }
  startingLives() {
    return this.difficulty === "casual" ? 5 : this.difficulty === "hard" ? 2 : 3;
  }
  difficultySpeed() {
    return this.difficulty === "casual" ? 0.92 : this.difficulty === "hard" ? 1.14 : 1;
  }
  ballBaseSpeed() {
    return BASE_SPEED * this.level.speed * this.difficultySpeed();
  }
  nextLevel() {
    if (this.mode === "campaign" && this.levelIndex < LEVELS.length - 1) {
      this.levelIndex += 1;
      this.clearAnnounced = false;
      this.pendingVictory = false;
      this.loadLevel(this.levelIndex);
      this.phase = "ready";
      return;
    }
    this.phase = "victory";
    this.emit({ type: "victory" });
  }
  nextWave() {
    this.wave += 1;
    if (this.wave % 3 === 1 && this.lives < 5) {
      this.lives += 1;
      this.emit({ type: "extraLife" });
    }
    this.clearAnnounced = false;
    this.pendingVictory = false;
    this.loadEndlessWave();
    this.phase = "ready";
  }
  restart() {
    this.score = 0;
    this.lives = this.startingLives();
    this.runTime = 0;
    this.bricksBroken = 0;
    this.nextLifeAt = 2e4;
    this.levelLivesLost = 0;
    this.clearAnnounced = false;
    this.pendingVictory = false;
    if (this.mode === "endless") this.wave = 1;
    if (this.mode === "campaign") this.loadLevel(this.levelIndex);
    else this.loadEndlessWave();
    this.phase = "ready";
  }
  loadLevel(index) {
    this.level = LEVELS[index];
    this.theme = WORLD_THEMES[this.level.world] ?? WORLD_THEMES[0];
    this.stageIndex = 0;
    this.stageCount = this.level.stages?.length ?? 1;
    this.stageLabel = this.level.stages?.[0]?.label ?? "";
    this.currentMotion = this.level.stages?.[0]?.motion ?? this.level.motion;
    this.currentPhase2 = this.level.stages?.[0]?.phase2 ?? this.level.phase2;
    this.resetBoard(false);
    this.levelScoreStart = this.score;
    this.buildCurrentStage();
  }
  loadEndlessWave() {
    this.level = generateEndlessWave(this.wave, this.seed);
    this.theme = WORLD_THEMES[this.level.world] ?? WORLD_THEMES[0];
    this.stageIndex = 0;
    this.stageCount = 1;
    this.stageLabel = "";
    this.currentMotion = this.level.motion;
    this.currentPhase2 = this.level.phase2;
    this.resetBoard(false);
    this.levelScoreStart = this.score;
    this.buildCurrentStage();
  }
  buildCurrentStage() {
    const stage = this.level.stages?.[this.stageIndex];
    this.currentMotion = stage?.motion ?? this.level.motion;
    this.currentPhase2 = stage?.phase2 ?? this.level.phase2;
    const rows = stage?.rows ?? this.level.rows;
    this.buildBricks(rows);
    this.initialBreakable = this.bricks.filter((b) => b.kind !== "gold" && b.kind !== "portal").length;
    const boss = stage?.boss ?? this.level.boss;
    if (boss) this.spawnBoss(stage?.bossHp ?? this.level.bossHp ?? 45);
  }
  advanceStage() {
    const stages = this.level.stages;
    if (!stages || this.stageIndex >= stages.length - 1) return;
    this.stageIndex += 1;
    this.stageLabel = stages[this.stageIndex]?.label ?? "";
    this.resetBoard(true);
    this.buildCurrentStage();
    this.phase = "ready";
    this.emit({
      type: "stage",
      index: this.stageIndex,
      label: this.stageLabel,
      total: this.stageCount
    });
  }
  resetBoard(preserveLevelStats = false) {
    this.bricks = [];
    this.balls = [];
    this.capsules = [];
    this.bolts = [];
    this.orbs = [];
    this.particles = [];
    this.floats = [];
    this.rings = [];
    this.boss = null;
    this.inventory = [];
    this.overheat = false;
    this.hitStop = 0;
    this.slowmo = 0;
    this.danger = 0;
    this.paddleFlash = 0;
    this.phase2Triggered = false;
    this.paddle.x = W / 2;
    this.paddle.targetX = W / 2;
    this.paddle.w = PADDLE_BASE_W;
    this.paddle.vx = 0;
    this.combo = 0;
    this.comboTimer = 0;
    this.maxCombo = preserveLevelStats ? this.maxCombo : 0;
    this.shield = 0;
    this.laserCooldown = 0;
    if (!preserveLevelStats) this.levelLivesLost = 0;
    this.powerups = {};
    this.clearTimer = 0;
    this.clearAnnounced = false;
    this.pendingStage = false;
    this.pendingVictory = false;
    if (!preserveLevelStats) this.time = 0;
    this.worldTime = 0;
    this.dropCounter = 0;
    this.lastDrop = null;
    this.spawnBall();
  }
  buildBricks(rows) {
    for (let row = 0; row < rows.length; row += 1) {
      const line = rows[row] ?? "";
      for (let col = 0; col < line.length; col += 1) {
        const char = line[col];
        if (!char || char === ".") continue;
        const brick = {
          id: row * 100 + col,
          col,
          row,
          x: GRID_LEFT + col * (BRICK_W + BRICK_GAP_X),
          y: GRID_TOP + row * (BRICK_H + BRICK_GAP_Y),
          baseX: GRID_LEFT + col * (BRICK_W + BRICK_GAP_X),
          w: BRICK_W,
          h: BRICK_H,
          kind: "basic",
          hp: 1,
          maxHp: 1,
          digit: 1,
          points: 50,
          alive: true,
          flash: 0,
          motion: 0,
          motionSpeed: 0,
          motionPhase: 0,
          seed: rand(0, 1e3),
          timer: -1,
          portal: -1
        };
        if (char >= "1" && char <= "8") {
          const digit = Number(char);
          brick.kind = "basic";
          brick.digit = digit;
          brick.points = 50 + (digit - 1) * 10;
        } else if (char === "S") {
          brick.kind = "silver";
          brick.hp = 2;
          brick.maxHp = 2;
          brick.points = 100;
        } else if (char === "G") {
          brick.kind = "gold";
          brick.hp = 999;
          brick.maxHp = 999;
          brick.points = 0;
        } else if (char === "X") {
          brick.kind = "bomb";
          brick.hp = 1;
          brick.maxHp = 1;
          brick.points = 120;
        } else if (char === "V") {
          brick.kind = "split";
          brick.hp = 1;
          brick.maxHp = 1;
          brick.points = 100;
        } else if (char === "M") {
          brick.kind = "mystery";
          brick.hp = 1;
          brick.maxHp = 1;
          brick.points = 150;
        } else if (char === "P") {
          brick.kind = "portal";
          brick.hp = 999;
          brick.maxHp = 999;
          brick.points = 0;
        } else if (char === "T") {
          brick.kind = "timed";
          brick.hp = 1;
          brick.maxHp = 1;
          brick.points = 160;
          brick.timer = 9;
        }
        if (this.currentMotion) {
          brick.motion = this.currentMotion.amp;
          brick.motionSpeed = this.currentMotion.speed;
          brick.motionPhase = row * 0.5;
        }
        this.bricks.push(brick);
      }
    }
    const portals = this.bricks.filter((brick) => brick.kind === "portal");
    portals.forEach((brick, index) => {
      brick.portal = index;
    });
  }
  spawnBoss(hp) {
    this.boss = {
      x: W / 2,
      y: 160,
      w: 280,
      h: 90,
      hp,
      maxHp: hp,
      phase: 0,
      fireTimer: 2.4,
      flash: 0,
      hitDrop: 0,
      telegraph: 0,
      phaseFlash: 0,
      alive: true
    };
  }
  spawnBall() {
    this.balls.push({
      x: this.paddle.x,
      y: PADDLE_Y - BALL_R - 1,
      dx: 0,
      dy: 0,
      speed: this.ballBaseSpeed(),
      r: BALL_R,
      stuck: true,
      stuckOffset: 0,
      trail: [],
      perfect: 0,
      portalCooldown: 0
    });
  }
  clampPaddleX(x) {
    const half = this.paddle.w / 2;
    return clamp(x, half, W - half);
  }
  setPaddleTarget(x) {
    this.paddle.targetX = this.clampPaddleX(x);
  }
  setPaddle(x) {
    this.setPaddleTarget(x);
  }
  /**
   * 幽灵球轨迹预测：按真实物理逐步推进，遇到砖块/墙壁/首领反弹，
   * 遇到传送门跳转，直到挡板、掉底或达到预测上限。
   * 辅助线与挡板反弹共用 PADDLE_BOUNCE_ANGLE。
   */
  getAimPath() {
    const stuckBall = this.balls.find((item) => item.stuck);
    if (stuckBall) {
      const offset = clamp((stuckBall.x - this.paddle.x) / (this.paddle.w / 2), -1, 1);
      const angle = offset * PADDLE_BOUNCE_ANGLE;
      const length = 260;
      return {
        segments: [[
          { x: stuckBall.x, y: stuckBall.y },
          {
            x: stuckBall.x + Math.sin(angle) * length,
            y: stuckBall.y - Math.cos(angle) * length
          }
        ]],
        bounces: [],
        paddle: null,
        launching: true
      };
    }
    const falling = this.balls.filter((item) => !item.stuck && item.dy > 0);
    const ball = falling.length > 0 ? falling.reduce((lowest, item) => item.y > lowest.y ? item : lowest) : this.balls[0];
    if (!ball || ball.dy <= 0) return null;
    const r = ball.r;
    let x = ball.x;
    let y = ball.y;
    const speed = Math.hypot(ball.dx, ball.dy) || 1;
    let dx = ball.dx / speed;
    let dy = ball.dy / speed;
    const segments = [[{ x, y }]];
    const bounces = [];
    const bricks = this.bricks.filter((brick) => brick.alive).map((brick) => ({ ...brick }));
    const fire = (this.powerups.fire ?? 0) > 0;
    const maxDistance = 1250;
    let travelled = 0;
    let paddle = null;
    const pushPoint = () => {
      segments[segments.length - 1].push({ x, y });
    };
    for (let bounceCount = 0; bounceCount < 3 && travelled < maxDistance; bounceCount += 1) {
      let bestT = Infinity;
      let hitKind = "bottom";
      let hitBrick = null;
      let normalX = 0;
      let normalY = 0;
      let paddleContactX = 0;
      if (dx < -1e-5) {
        const t = (r - x) / dx;
        if (t > 0 && t < bestT) {
          bestT = t;
          hitKind = "wall";
          normalX = 1;
          normalY = 0;
        }
      } else if (dx > 1e-5) {
        const t = (W - r - x) / dx;
        if (t > 0 && t < bestT) {
          bestT = t;
          hitKind = "wall";
          normalX = -1;
          normalY = 0;
        }
      }
      if (dy < -1e-5) {
        const t = (r - y) / dy;
        if (t > 0 && t < bestT) {
          bestT = t;
          hitKind = "wall";
          normalX = 0;
          normalY = 1;
        }
      } else if (dy > 1e-5) {
        const t = (H - r - y) / dy;
        if (t > 0 && t < bestT) {
          bestT = t;
          hitKind = "bottom";
          normalX = 0;
          normalY = -1;
        }
      }
      const p = this.paddle;
      if (dy > 0) {
        const hit = this.rayAimHit(
          x,
          y,
          dx,
          dy,
          r,
          p.x - p.w / 2,
          p.y,
          p.x + p.w / 2,
          p.y + p.h
        );
        if (hit && hit.t < bestT) {
          bestT = hit.t;
          hitKind = "paddle";
          paddleContactX = x + dx * hit.t;
          normalX = hit.nx;
          normalY = hit.ny;
        }
      }
      for (const brick of bricks) {
        if (!brick.alive) continue;
        const hit = this.rayAimHit(
          x,
          y,
          dx,
          dy,
          r,
          brick.x,
          brick.y,
          brick.x + brick.w,
          brick.y + brick.h
        );
        if (!hit || hit.t >= bestT) continue;
        bestT = hit.t;
        hitKind = brick.kind === "portal" ? "portal" : "brick";
        hitBrick = brick;
        normalX = hit.nx;
        normalY = hit.ny;
      }
      const boss = this.boss;
      if (boss?.alive) {
        const hit = this.rayAimHit(
          x,
          y,
          dx,
          dy,
          r,
          boss.x - boss.w / 2,
          boss.y - boss.h / 2,
          boss.x + boss.w / 2,
          boss.y + boss.h / 2
        );
        if (hit && hit.t < bestT) {
          bestT = hit.t;
          hitKind = "boss";
          normalX = hit.nx;
          normalY = hit.ny;
        }
      }
      if (!Number.isFinite(bestT)) break;
      const travel = Math.min(bestT, maxDistance - travelled);
      x += dx * travel;
      y += dy * travel;
      travelled += travel;
      pushPoint();
      if (hitKind === "bottom") break;
      if (hitKind === "paddle") {
        const offset = clamp((paddleContactX - p.x) / (p.w / 2), -1, 1);
        paddle = { x: paddleContactX, y: p.y - r, angle: offset * PADDLE_BOUNCE_ANGLE };
        break;
      }
      if (hitKind === "portal" && hitBrick) {
        const portals = bricks.filter((brick) => brick.kind === "portal");
        const index = portals.indexOf(hitBrick);
        const target = portals.length >= 2 ? portals[(index + 1) % portals.length] : void 0;
        if (target) {
          segments.push([]);
          const direction = Math.sign(dx) || 1;
          x = target.x + target.w / 2 + direction * (target.w / 2 + r + 4);
          y = target.y + target.h / 2;
          segments[segments.length - 1].push({ x, y });
          bounces.push({ x, y });
          continue;
        }
      }
      if (hitKind === "brick" && hitBrick) {
        if (fire) {
          if (hitBrick.kind !== "gold") hitBrick.alive = false;
          bounces.push({ x, y });
          continue;
        }
        if (hitBrick.kind !== "gold") {
          if (hitBrick.hp <= 1) hitBrick.alive = false;
          else hitBrick.hp -= 1;
        }
        bounces.push({ x, y });
      } else if (hitKind === "boss" || hitKind === "wall") {
        bounces.push({ x, y });
      }
      if (normalX !== 0 || normalY !== 0) {
        const dot = dx * normalX + dy * normalY;
        if (dot < 0) {
          dx -= 2 * dot * normalX;
          dy -= 2 * dot * normalY;
        }
      }
    }
    if (!paddle) return null;
    return { segments, bounces, paddle, launching: false };
  }
  rayAimHit(x, y, dx, dy, radius, minX, minY, maxX, maxY) {
    const left = minX - radius;
    const right = maxX + radius;
    const top = minY - radius;
    const bottom = maxY + radius;
    let tmin = -Infinity;
    let tmax = Infinity;
    let nx = 0;
    let ny = 0;
    if (Math.abs(dx) < 1e-6) {
      if (x < left || x > right) return null;
    } else {
      let t1 = (left - x) / dx;
      let t2 = (right - x) / dx;
      let n1 = -1;
      if (t1 > t2) {
        const swap = t1;
        t1 = t2;
        t2 = swap;
        n1 = 1;
      }
      if (t1 > tmin) {
        tmin = t1;
        nx = n1;
        ny = 0;
      }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }
    if (Math.abs(dy) < 1e-6) {
      if (y < top || y > bottom) return null;
    } else {
      let t1 = (top - y) / dy;
      let t2 = (bottom - y) / dy;
      let n1 = -1;
      if (t1 > t2) {
        const swap = t1;
        t1 = t2;
        t2 = swap;
        n1 = 1;
      }
      if (t1 > tmin) {
        tmin = t1;
        nx = 0;
        ny = n1;
      }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }
    if (tmax < 0) return null;
    if (tmin <= 1e-4) return null;
    return { t: tmin, nx, ny };
  }
  movePaddle(dir, dt) {
    this.paddle.targetX = this.clampPaddleX(this.paddle.targetX + dir * 840 * dt);
  }
  setPaused(value) {
    this.paused = value;
  }
  launch() {
    if (this.phase !== "ready" && this.phase !== "playing") return;
    let launched = false;
    for (const ball of this.balls) {
      if (!ball.stuck) continue;
      const offset = clamp((ball.x - this.paddle.x) / (this.paddle.w / 2), -1, 1);
      const angle = offset * PADDLE_BOUNCE_ANGLE;
      ball.stuck = false;
      ball.trail.length = 0;
      ball.speed = this.ballBaseSpeed();
      ball.dx = Math.sin(angle) * ball.speed;
      ball.dy = -Math.cos(angle) * ball.speed;
      launched = true;
    }
    if (!launched) return;
    this.danger = Math.min(this.danger, 0.05);
    this.paddleFlash = 0.3;
    this.shake = Math.max(this.shake, 0.13);
    this.flash = Math.max(this.flash, 0.05);
    this.addRing(this.paddle.x, PADDLE_Y, 50, this.theme.accent, 2.5, 0.32);
    this.spawnParticles(this.paddle.x, PADDLE_Y - 8, this.theme.accent, 12, "spark", 230);
    if (this.phase === "ready") this.phase = "playing";
    this.emit({ type: "launch" });
  }
  fireLaser() {
    if (this.phase !== "playing") return;
    if ((this.powerups.laser ?? 0) <= 0) return;
    if (this.laserCooldown > 0) return;
    this.laserCooldown = 0.24;
    this.bolts.push({ x: this.paddle.x - this.paddle.w / 2 + 8, y: PADDLE_Y - 10, alive: true });
    this.bolts.push({ x: this.paddle.x + this.paddle.w / 2 - 8, y: PADDLE_Y - 10, alive: true });
    this.emit({ type: "laser" });
  }
  /**
   * 控球区：下行进入下半场后，短时间线性减到固定速度，然后匀速巡航。
   * 这样玩家有稳定时间窗选择挡板落点，而不是越往下越拖沓。
   */
  applyAirDrag(ball, dt) {
    if (ball.dy <= 0) return;
    const depth = clamp(ball.y / H, 0, 1);
    if (depth < 0.5) return;
    const base = this.ballBaseSpeed();
    const target = base * 0.34;
    const speed = Math.hypot(ball.dx, ball.dy);
    if (speed < 0.1) return;
    const next = speed > target ? Math.max(target, speed - base * 2.4 * dt) : Math.min(target, speed + base * 1.2 * dt);
    if (Math.abs(next - speed) < 1e-3) return;
    const scale = next / speed;
    ball.dx *= scale;
    ball.dy *= scale;
  }
  get timeScale() {
    return (this.slowmo > 0 ? 0.38 : 1) * (1 - this.danger * 0.42);
  }
  updateDanger(dt) {
    let target = 0;
    if (this.phase === "playing" || this.phase === "ready") {
      const falling = this.balls.filter((ball) => !ball.stuck && ball.dy > 0);
      if (falling.length > 0) {
        const lowest = falling.reduce((max, ball) => Math.max(max, ball.y), 0);
        if (lowest >= H * 0.5) {
          target = 0.55;
          if (this.lives <= 1) target += 0.15;
          else if (this.lives === 2) target += 0.05;
        }
      }
      for (const orb of this.orbs) {
        if (orb.y > H * 0.55 && Math.abs(orb.x - this.paddle.x) < this.paddle.w / 2 + 130) {
          target = Math.max(target, 0.6);
        }
      }
    }
    const rate = target < this.danger ? 9 : 7;
    this.danger += (target - this.danger) * Math.min(1, dt * rate);
    if (this.danger < 2e-3) this.danger = 0;
  }
  update(dt) {
    const real = Math.min(dt, 0.05);
    this.updateDanger(real);
    const frame = real * this.timeScale;
    this.worldTime += frame;
    if (this.paused) return;
    if (this.hitStop > 0) {
      this.hitStop -= real;
      this.updateEffects(frame);
      return;
    }
    if (this.slowmo > 0) this.slowmo -= real;
    if (this.phase === "playing" || this.phase === "ready") {
      this.accumulator += frame;
      let guard = 0;
      while (this.accumulator >= STEP && guard < 8) {
        this.step(STEP);
        this.accumulator -= STEP;
        guard += 1;
      }
    } else {
      this.accumulator = 0;
      this.updateEffects(frame);
      if (this.phase === "clearing") {
        this.clearTimer -= real;
        if (this.clearTimer <= 0 && !this.clearAnnounced) {
          this.clearAnnounced = true;
          if (this.pendingStage) {
            this.pendingStage = false;
            this.advanceStage();
          } else if (this.pendingVictory) {
            this.phase = "victory";
            this.emit({ type: "victory" });
          } else {
            this.phase = "clear";
            this.emit({ type: "levelClear" });
          }
        }
      }
    }
  }
  step(dt) {
    this.time += dt;
    this.runTime += dt;
    this.updatePowerups(dt);
    this.updatePaddle(dt);
    this.updateBrickMotion();
    this.updateBalls(dt);
    this.updateBoss(dt);
    this.updateBolts(dt);
    this.updateOrbs(dt);
    this.updateCapsules(dt);
    this.updateEffects(dt);
    this.updateCombo(dt);
    this.checkLevelClear();
  }
  updatePowerups(dt) {
    for (const key of Object.keys(this.powerups)) {
      const left = (this.powerups[key] ?? 0) - dt;
      if (left <= 0) delete this.powerups[key];
      else this.powerups[key] = left;
    }
    if (this.laserCooldown > 0) this.laserCooldown -= dt;
    const targetW = (this.powerups.expand ?? 0) > 0 ? PADDLE_BASE_W * 1.5 : PADDLE_BASE_W;
    this.paddle.w += (targetW - this.paddle.w) * Math.min(1, dt * 10);
    this.paddle.targetX = this.clampPaddleX(this.paddle.targetX);
  }
  updatePaddle(dt) {
    const oldX = this.paddle.x;
    this.paddle.x += (this.paddle.targetX - this.paddle.x) * Math.min(1, dt * 18);
    this.paddle.vx = (this.paddle.x - oldX) / dt;
    for (const ball of this.balls) {
      if (!ball.stuck) continue;
      ball.x = this.paddle.x + ball.stuckOffset;
      ball.y = PADDLE_Y - BALL_R - 1;
    }
  }
  updateBrickMotion() {
    for (const brick of this.bricks) {
      if (!brick.alive) continue;
      if (brick.timer > 0) {
        brick.timer -= STEP;
        if (brick.timer <= 0) {
          brick.kind = "silver";
          brick.hp = 2;
          brick.maxHp = 2;
          brick.points = 180;
          brick.timer = -1;
          brick.flash = 0.35;
          this.emit({ type: "brick", kind: brick.kind, combo: this.combo, hp: brick.hp });
        }
      }
      if (brick.motion > 0) {
        brick.x = brick.baseX + Math.sin(this.time * brick.motionSpeed + brick.motionPhase) * brick.motion;
      } else {
        brick.x = brick.baseX;
      }
    }
  }
  updateBalls(dt) {
    for (const ball of this.balls) {
      if (ball.perfect > 0) ball.perfect -= dt;
      if (ball.portalCooldown > 0) ball.portalCooldown -= dt;
      if (ball.stuck) continue;
      this.applyAirDrag(ball, dt);
      const fire = (this.powerups.fire ?? 0) > 0;
      const slow = (this.powerups.slow ?? 0) > 0 ? 0.65 : 1;
      const speedScale = slow;
      let remaining = Math.hypot(ball.dx * speedScale, ball.dy * speedScale) * dt;
      const nx = ball.dx * speedScale;
      const ny = ball.dy * speedScale;
      const len = Math.hypot(nx, ny) || 1;
      const ux = nx / len;
      const uy = ny / len;
      let steps = Math.max(1, Math.ceil(remaining / 4));
      steps = Math.min(steps, 8);
      const stepLen = remaining / steps * (len / Math.max(1, len));
      for (let i = 0; i < steps; i += 1) {
        ball.x += ux * stepLen;
        ball.y += uy * stepLen;
        this.collideWalls(ball);
        this.collideBricks(ball, fire);
        this.collidePaddle(ball);
        this.collideBoss(ball);
        this.avoidHorizontal(ball);
      }
      ball.trail.push({ x: ball.x, y: ball.y });
      if (ball.trail.length > 8) ball.trail.shift();
    }
    for (let i = this.balls.length - 1; i >= 0; i -= 1) {
      const ball = this.balls[i];
      if (ball.y - ball.r > H + 20) {
        if (this.shield > 0) {
          this.shield -= 1;
          ball.y = H - 26;
          ball.dy = -Math.abs(ball.dy);
          this.shake = Math.max(this.shake, 0.2);
          this.emit({ type: "shield" });
          this.spawnParticles(ball.x, H - 30, "#61f3ff", 8);
          continue;
        }
        this.balls.splice(i, 1);
      }
    }
    if (this.balls.length === 0) {
      this.loseLife();
    }
  }
  avoidHorizontal(ball) {
    const speed = Math.hypot(ball.dx, ball.dy);
    if (speed < 1) return;
    const minDy = Math.abs(ball.dx) * Math.tan(0.36);
    if (Math.abs(ball.dy) >= minDy) return;
    const sign = ball.dy >= 0 ? 1 : -1;
    ball.dy = sign * minDy;
    const len = Math.hypot(ball.dx, ball.dy) || 1;
    ball.dx = ball.dx / len * speed;
    ball.dy = ball.dy / len * speed;
  }
  collideWalls(ball) {
    if (ball.x - ball.r < 0) {
      ball.x = ball.r;
      ball.dx = Math.abs(ball.dx);
      this.emit({ type: "wall" });
    } else if (ball.x + ball.r > W) {
      ball.x = W - ball.r;
      ball.dx = -Math.abs(ball.dx);
      this.emit({ type: "wall" });
    }
    if (ball.y - ball.r < 0) {
      ball.y = ball.r;
      ball.dy = Math.abs(ball.dy);
      this.emit({ type: "wall" });
    }
  }
  collidePaddle(ball) {
    const p = this.paddle;
    if (ball.dy <= 0) return;
    const left = p.x - p.w / 2;
    const right = p.x + p.w / 2;
    if (ball.y + ball.r < p.y || ball.y - ball.r > p.y + p.h) return;
    if (ball.x < left - ball.r || ball.x > right + ball.r) return;
    const offset = clamp((ball.x - p.x) / (p.w / 2), -1, 1);
    const angle = offset * PADDLE_BOUNCE_ANGLE;
    const speed = Math.max(this.ballBaseSpeed(), Math.hypot(ball.dx, ball.dy));
    const perfect = Math.abs(offset) < 0.16;
    ball.speed = Math.min(speed * (perfect ? 1.09 : 1.001), BASE_SPEED * 2.2);
    ball.dx = Math.sin(angle) * ball.speed;
    ball.dy = -Math.abs(Math.cos(angle) * ball.speed);
    ball.y = p.y - ball.r - 1;
    this.danger = Math.min(this.danger, 0.05);
    if ((this.powerups.magnet ?? 0) > 0) {
      ball.stuck = true;
      ball.stuckOffset = clamp(ball.x - p.x, -p.w / 2 + ball.r, p.w / 2 - ball.r);
      ball.trail.length = 0;
    }
    this.paddleFlash = 0.26;
    this.shake = Math.max(this.shake, perfect ? 0.16 : 0.075);
    this.flash = Math.max(this.flash, perfect ? 0.08 : 0.035);
    this.addRing(ball.x, p.y, perfect ? 54 : 36, perfect ? "#ffe066" : this.theme.accent, perfect ? 3 : 2, perfect ? 0.4 : 0.26);
    this.spawnParticles(ball.x, p.y - 2, perfect ? "#ffe066" : this.theme.accent, perfect ? 14 : 7, "spark", 240);
    if (perfect) {
      ball.perfect = 0.5;
      this.score += 50;
      this.comboTimer = Math.max(this.comboTimer, 6.5);
      this.addRing(ball.x, p.y, 48, "#ffe066", 3, 0.35);
      this.floats.push({
        x: ball.x,
        y: p.y - 18,
        text: "\u5B8C\u7F8E",
        color: "#ffe066",
        size: 17,
        life: 0.55,
        maxLife: 0.55,
        vy: -42
      });
      this.emit({ type: "perfect", x: ball.x, y: p.y });
    }
    this.emit({ type: "paddle" });
  }
  collideBoss(ball) {
    const boss = this.boss;
    if (!boss || !boss.alive) return;
    const nearestX = clamp(ball.x, boss.x - boss.w / 2, boss.x + boss.w / 2);
    const nearestY = clamp(ball.y, boss.y - boss.h / 2, boss.y + boss.h / 2);
    const dx = ball.x - nearestX;
    const dy = ball.y - nearestY;
    if (dx * dx + dy * dy > ball.r * ball.r) return;
    const dist = Math.hypot(dx, dy);
    const nx = dist > 1e-3 ? dx / dist : 0;
    const ny = dist > 1e-3 ? dy / dist : -1;
    const dot = ball.dx * nx + ball.dy * ny;
    if (dot < 0) {
      ball.dx -= 2 * dot * nx;
      ball.dy -= 2 * dot * ny;
    }
    ball.x = nearestX + nx * (ball.r + 0.1);
    ball.y = nearestY + ny * (ball.r + 0.1);
    boss.hp -= 1;
    boss.flash = 0.2;
    this.score += 200;
    this.shake = Math.max(this.shake, 0.14);
    this.bossDrop(boss);
    this.emit({ type: "bossHit", hp: boss.hp });
    this.spawnParticles(ball.x, ball.y, "#ffb03a", 10);
    if (boss.hp <= 0 && boss.alive) {
      boss.alive = false;
      this.explodeBoss();
    }
  }
  bossDrop(boss) {
    boss.hitDrop += 1;
    if (boss.hitDrop < 6) return;
    boss.hitDrop = 0;
    const pool = ["expand", "multi", "laser", "shield", "slow", "fire", "magnet"];
    const kind = pool[randInt(0, pool.length - 1)];
    this.dropCapsule(boss.x, boss.y + boss.h / 2 - 6, kind);
  }
  explodeBoss() {
    if (!this.boss) return;
    this.score += 3e3;
    this.shake = 0.9;
    this.flash = 0.36;
    this.slowmo = 1.3;
    this.addRing(this.boss.x, this.boss.y, 500, "#ffffff", 6, 0.9);
    for (let i = 0; i < 80; i += 1) {
      this.spawnParticles(this.boss.x + rand(-120, 120), this.boss.y + rand(-40, 40), "#ff6ad5", 1);
    }
    this.emit({ type: "bossDie" });
    this.phase = "clearing";
    this.clearTimer = 2.2;
    this.clearAnnounced = false;
    this.pendingVictory = this.mode === "campaign";
  }
  collideBricks(ball, fire) {
    for (let i = this.bricks.length - 1; i >= 0; i -= 1) {
      const brick = this.bricks[i];
      if (!brick.alive) continue;
      const nearestX = clamp(ball.x, brick.x, brick.x + brick.w);
      const nearestY = clamp(ball.y, brick.y, brick.y + brick.h);
      const dx = ball.x - nearestX;
      const dy = ball.y - nearestY;
      if (dx * dx + dy * dy > ball.r * ball.r) continue;
      if (brick.kind === "portal") {
        if (ball.portalCooldown <= 0) {
          const portals = this.bricks.filter((item) => item.kind === "portal" && item.alive);
          if (portals.length >= 2) {
            const index = portals.indexOf(brick);
            const target = portals[(index + 1) % portals.length];
            const direction = Math.sign(ball.dx) || (brick.col < COLS / 2 ? 1 : -1);
            ball.x = target.x + target.w / 2 + direction * (target.w / 2 + ball.r + 4);
            ball.y = target.y + target.h / 2;
            ball.portalCooldown = 0.4;
            ball.trail.length = 0;
            this.addRing(brick.x + brick.w / 2, brick.y + brick.h / 2, 34, "#61f3ff", 2, 0.3);
            this.addRing(target.x + target.w / 2, target.y + target.h / 2, 34, "#ff6ad5", 2, 0.3);
            this.emit({ type: "portal" });
          }
        }
        return;
      }
      if (fire) {
        this.damageBrick(brick, 2);
        this.speedUpBall(ball);
        ball.trail.push({ x: ball.x, y: ball.y });
        if (this.bricks[i]?.alive === false) this.bricks.splice(i, 1);
        continue;
      }
      const dist = Math.hypot(dx, dy);
      let nx = 0;
      let ny = -1;
      if (dist > 1e-3) {
        nx = dx / dist;
        ny = dy / dist;
      } else {
        const overlapX = ball.x - (brick.x + brick.w / 2);
        const overlapY = ball.y - (brick.y + brick.h / 2);
        if (Math.abs(overlapX) > Math.abs(overlapY)) {
          nx = Math.sign(overlapX) || 1;
          ny = 0;
        } else {
          ny = Math.sign(overlapY) || -1;
          nx = 0;
        }
      }
      const dot = ball.dx * nx + ball.dy * ny;
      if (dot < 0) {
        ball.dx -= 2 * dot * nx;
        ball.dy -= 2 * dot * ny;
      }
      ball.x = nearestX + nx * (ball.r + 0.1);
      ball.y = nearestY + ny * (ball.r + 0.1);
      this.damageBrick(brick, 1);
      this.speedUpBall(ball);
      if (this.bricks[i]?.alive === false) this.bricks.splice(i, 1);
      break;
    }
  }
  speedUpBall(ball) {
    const speed = Math.hypot(ball.dx, ball.dy);
    if (speed < 1) return;
    const target = Math.min(BASE_SPEED * 1.9, speed * 1.004);
    ball.dx = ball.dx / speed * target;
    ball.dy = ball.dy / speed * target;
    ball.speed = target;
  }
  damageBrick(brick, amount) {
    if (brick.kind === "gold" || brick.kind === "portal") {
      this.spawnParticles(brick.x + brick.w / 2, brick.y + brick.h / 2, "#ffd166", 5, "spark", 190);
      return;
    }
    brick.hp -= amount;
    brick.flash = 0.18;
    this.emit({ type: "brick", kind: brick.kind, combo: this.combo, hp: brick.hp });
    if (brick.hp > 0) {
      this.spawnParticles(brick.x + brick.w / 2, brick.y + brick.h / 2, "#d7f7ff", 5, "spark", 210);
      this.addRing(brick.x + brick.w / 2, brick.y + brick.h / 2, 38, "#d7f7ff", 2, 0.24);
      this.shake = Math.max(this.shake, 0.035);
      return;
    }
    brick.alive = false;
    this.bricksBroken += 1;
    this.combo += 1;
    this.comboTimer = 5.5;
    this.maxCombo = Math.max(this.maxCombo, this.combo);
    if (this.combo >= 5 && this.combo % 5 === 0) {
      this.emit({ type: "combo", combo: this.combo });
    }
    if (this.combo >= 6 && !this.overheat) {
      this.overheat = true;
      this.flash = Math.max(this.flash, 0.16);
      this.addRing(brick.x + brick.w / 2, brick.y + brick.h / 2, 120, "#ff7a2f", 4, 0.6);
      this.emit({ type: "overheat", active: true });
    }
    const multiplier = (1 + Math.min(this.combo, 12) * 0.1) * (this.overheat ? 2 : 1);
    const points = Math.round(brick.points * multiplier);
    this.score += points;
    if (this.score >= this.nextLifeAt && this.lives < 5) {
      this.lives += 1;
      this.nextLifeAt += 6e4;
      this.emit({ type: "extraLife" });
    }
    this.floats.push({
      x: brick.x + brick.w / 2,
      y: brick.y + brick.h / 2,
      text: `+${points}`,
      color: brick.kind === "silver" ? "#c7f9ff" : "#ffe066",
      size: 18,
      life: 0.8,
      maxLife: 0.8,
      vy: -46
    });
    const burstColor = brick.kind === "silver" ? "#e2f7ff" : brick.kind === "bomb" ? "#ffb03a" : brick.kind === "split" ? "#e0c8ff" : brick.kind === "timed" ? "#ffb38a" : "#9df7ff";
    const cx = brick.x + brick.w / 2;
    const cy = brick.y + brick.h / 2;
    this.spawnParticles(cx, cy, burstColor, 12, "shard", 240);
    this.spawnParticles(cx, cy, "#ffffff", 7, "spark", 260);
    this.addRing(cx, cy, 54 + Math.min(24, this.combo * 2), burstColor, 2, 0.3);
    this.shake = Math.max(this.shake, 0.06 + Math.min(this.combo, 10) * 8e-3);
    this.hitStop = Math.max(this.hitStop, 0.012);
    this.emit({ type: "destroy", kind: brick.kind, points });
    if (brick.kind === "bomb") this.explodeBrick(brick);
    if (brick.kind === "split") this.splitBrick(brick);
    if (brick.kind === "mystery") this.dropCapsule(brick.x + brick.w / 2, brick.y, "mystery");
    this.maybeDrop(brick);
  }
  explodeBrick(source) {
    this.emit({ type: "explosion" });
    this.shake = Math.max(this.shake, 0.36);
    this.flash = Math.max(this.flash, 0.12);
    this.hitStop = Math.max(this.hitStop, 0.055);
    this.addRing(source.x + source.w / 2, source.y + source.h / 2, 190, "#ffb03a", 5, 0.55);
    this.spawnParticles(source.x + source.w / 2, source.y + source.h / 2, "#ffcf7a", 18, "shard", 320);
    this.spawnParticles(source.x + source.w / 2, source.y + source.h / 2, "#ffffff", 14, "spark", 380);
    for (const brick of this.bricks) {
      if (!brick.alive || brick === source || brick.kind === "gold") continue;
      const dx = brick.x + brick.w / 2 - (source.x + source.w / 2);
      const dy = brick.y + brick.h / 2 - (source.y + source.h / 2);
      if (Math.hypot(dx, dy) <= 150) this.damageBrick(brick, 2);
    }
  }
  splitBrick(brick) {
    const angle = rand(-0.6, 0.6);
    for (let i = 0; i < 2; i += 1) {
      this.balls.push({
        x: brick.x + brick.w / 2,
        y: brick.y + brick.h / 2,
        dx: Math.sin(angle + i) * this.ballBaseSpeed(),
        dy: -Math.cos(angle + i) * this.ballBaseSpeed(),
        speed: this.ballBaseSpeed(),
        r: BALL_R,
        stuck: false,
        stuckOffset: 0,
        trail: [],
        perfect: 0,
        portalCooldown: 0
      });
    }
  }
  updateCombo(dt) {
    if (this.comboTimer > 0) {
      this.comboTimer -= dt;
      if (this.comboTimer <= 0) {
        this.combo = 0;
        if (this.overheat) {
          this.overheat = false;
          this.emit({ type: "overheat", active: false });
        }
      }
    }
  }
  updateBoss(dt) {
    const boss = this.boss;
    if (!boss || !boss.alive) return;
    const ratio = clamp(boss.hp / boss.maxHp, 0, 1);
    const phase = ratio > 0.66 ? 0 : ratio > 0.33 ? 1 : 2;
    if (phase !== boss.phase) {
      boss.phase = phase;
      boss.phaseFlash = 0.7;
      boss.fireTimer = 0.9;
      boss.telegraph = 0;
      this.shake = Math.max(this.shake, 0.4);
      this.flash = Math.max(this.flash, 0.22);
      this.addRing(boss.x, boss.y, 320, "#ff6ad5", 5, 0.7);
      this.emit({ type: "bossPhase", phase });
    }
    boss.x += Math.sin(this.time * 0.8) * (70 + phase * 22) * dt;
    boss.x = clamp(boss.x, 180, W - 180);
    boss.y = 160 + Math.sin(this.time * 1.3) * 16;
    if (boss.flash > 0) boss.flash -= dt;
    if (boss.phaseFlash > 0) boss.phaseFlash -= dt;
    if (boss.telegraph > 0) {
      boss.telegraph -= dt;
      if (boss.telegraph <= 0) this.fireOrbSpread(phase === 2 ? 5 : 3);
    }
    boss.fireTimer -= dt;
    if (boss.fireTimer <= 0) {
      boss.fireTimer = Math.max(1.05, 2.6 - phase * 0.55);
      if (phase === 0) {
        this.fireOrb(0);
      } else {
        boss.telegraph = 0.5;
        this.addRing(boss.x, boss.y + boss.h / 2, 70, "#ff6ad5", 3, 0.5);
      }
    }
  }
  fireOrb(offset = 0) {
    const boss = this.boss;
    if (!boss) return;
    const dx = this.paddle.x - boss.x;
    const dy = PADDLE_Y - boss.y;
    const base = Math.atan2(dy, dx);
    const angle = base + offset;
    this.orbs.push({
      x: boss.x,
      y: boss.y + 20,
      vx: Math.cos(angle) * 195,
      vy: Math.sin(angle) * 195,
      r: 9,
      age: 0
    });
    this.emit({ type: "orb" });
  }
  fireOrbSpread(count) {
    for (let i = 0; i < count; i += 1) {
      this.fireOrb((i - (count - 1) / 2) * 0.2);
    }
  }
  updateOrbs(dt) {
    for (let i = this.orbs.length - 1; i >= 0; i -= 1) {
      const orb = this.orbs[i];
      orb.x += orb.vx * dt;
      orb.y += orb.vy * dt;
      orb.age += dt;
      const p = this.paddle;
      if (orb.y + orb.r > p.y && orb.y - orb.r < p.y + p.h && orb.x > p.x - p.w / 2 && orb.x < p.x + p.w / 2) {
        this.orbs.splice(i, 1);
        if (this.shield > 0) {
          this.shield -= 1;
          this.emit({ type: "shield" });
        } else {
          this.loseLife();
        }
        continue;
      }
      for (const ball of this.balls) {
        const dx = ball.x - orb.x;
        const dy = ball.y - orb.y;
        if (dx * dx + dy * dy < (ball.r + orb.r) ** 2) {
          this.orbs.splice(i, 1);
          this.score += 80;
          this.spawnParticles(orb.x, orb.y, "#ff6ad5", 8);
          break;
        }
      }
      if (orb.y > H + 40 || orb.x < -40 || orb.x > W + 40) this.orbs.splice(i, 1);
    }
  }
  updateBolts(dt) {
    for (let i = this.bolts.length - 1; i >= 0; i -= 1) {
      const bolt = this.bolts[i];
      if (!bolt.alive) {
        this.bolts.splice(i, 1);
        continue;
      }
      bolt.y -= 880 * dt;
      if (bolt.y < -20) {
        this.bolts.splice(i, 1);
        continue;
      }
      for (let j = this.bricks.length - 1; j >= 0; j -= 1) {
        const brick = this.bricks[j];
        if (!brick.alive) continue;
        if (bolt.x > brick.x && bolt.x < brick.x + brick.w && bolt.y > brick.y && bolt.y < brick.y + brick.h) {
          bolt.alive = false;
          this.damageBrick(brick, 1);
          if (this.bricks[j]?.alive === false) this.bricks.splice(j, 1);
          break;
        }
      }
      const boss = this.boss;
      if (bolt.alive && boss && boss.alive) {
        if (bolt.x > boss.x - boss.w / 2 && bolt.x < boss.x + boss.w / 2 && bolt.y > boss.y - boss.h / 2 && bolt.y < boss.y + boss.h / 2) {
          bolt.alive = false;
          boss.hp -= 1;
          boss.flash = 0.2;
          this.bossDrop(boss);
          this.emit({ type: "bossHit", hp: boss.hp });
          if (boss.hp <= 0) this.explodeBoss();
        }
      }
      for (let k = this.orbs.length - 1; k >= 0; k -= 1) {
        const orb = this.orbs[k];
        if (Math.hypot(bolt.x - orb.x, bolt.y - orb.y) < orb.r + 4) {
          bolt.alive = false;
          this.orbs.splice(k, 1);
          this.score += 80;
          this.spawnParticles(orb.x, orb.y, "#ff6ad5", 6);
          break;
        }
      }
    }
  }
  maybeDrop(brick) {
    if (brick.kind === "mystery") return;
    this.dropCounter += 1;
    if (!chance(0.16)) return;
    if (this.capsules.length >= 3) return;
    this.dropCounter = 0;
    const kind = POWER_TABLE[randInt(0, POWER_TABLE.length - 1)];
    if (kind === this.lastDrop && chance(0.6)) return;
    this.lastDrop = kind;
    this.dropCapsule(brick.x + brick.w / 2, brick.y, kind);
  }
  dropCapsule(x, y, kind) {
    const actual = kind === "mystery" ? POWER_TABLE[randInt(0, POWER_TABLE.length - 1)] : kind;
    this.capsules.push({
      x,
      y,
      vy: 110,
      w: 26,
      h: 18,
      kind: actual,
      rot: rand(0, Math.PI),
      age: 0
    });
  }
  updateCapsules(dt) {
    const p = this.paddle;
    for (let i = this.capsules.length - 1; i >= 0; i -= 1) {
      const capsule = this.capsules[i];
      capsule.y += capsule.vy * dt;
      capsule.age += dt;
      capsule.rot += dt * 2;
      if (capsule.y + capsule.h / 2 > p.y && capsule.y - capsule.h / 2 < p.y + p.h && capsule.x > p.x - p.w / 2 - capsule.w / 2 && capsule.x < p.x + p.w / 2 + capsule.w / 2) {
        this.capsules.splice(i, 1);
        this.collectPower(capsule.kind);
        continue;
      }
      if (capsule.y > H + 40) this.capsules.splice(i, 1);
    }
  }
  collectPower(kind) {
    if (this.inventory.length >= 3) {
      this.applyPowerup(kind);
      return;
    }
    this.inventory.push(kind);
    this.emit({ type: "stored", kind });
  }
  useSlot(index) {
    if (index < 0 || index >= this.inventory.length) return;
    const kind = this.inventory.splice(index, 1)[0];
    if (!kind) return;
    this.applyPowerup(kind);
  }
  applyPowerup(kind) {
    this.emit({ type: "powerup", kind });
    switch (kind) {
      case "expand":
        this.powerups.expand = 20;
        break;
      case "laser":
        this.powerups.laser = 12;
        break;
      case "magnet":
        this.powerups.magnet = 15;
        break;
      case "slow":
        this.powerups.slow = 12;
        break;
      case "fire":
        this.powerups.fire = 8;
        break;
      case "multi":
        this.spawnMultiBalls();
        break;
      case "shield":
        this.shield = Math.min(3, this.shield + 1);
        break;
      case "life":
        this.lives = Math.min(5, this.lives + 1);
        this.emit({ type: "extraLife" });
        break;
    }
  }
  spawnMultiBalls() {
    const source = this.balls[0];
    if (!source) return;
    for (let i = 0; i < 2; i += 1) {
      this.balls.push({
        x: source.x,
        y: source.y,
        dx: rand(-260, 260),
        dy: -this.ballBaseSpeed(),
        speed: this.ballBaseSpeed(),
        r: BALL_R,
        stuck: false,
        stuckOffset: 0,
        trail: [],
        perfect: 0,
        portalCooldown: 0
      });
    }
  }
  loseLife() {
    this.lives -= 1;
    this.levelLivesLost += 1;
    if (this.overheat) {
      this.overheat = false;
      this.emit({ type: "overheat", active: false });
    }
    this.shake = 0.45;
    this.flash = 0.18;
    this.combo = 0;
    this.comboTimer = 0;
    this.powerups = {};
    this.balls = [];
    this.orbs = [];
    this.emit({ type: "loseLife", lives: this.lives });
    if (this.lives <= 0) {
      this.phase = "over";
      this.emit({ type: "gameOver" });
      return;
    }
    this.spawnBall();
    this.phase = "ready";
  }
  checkLevelClear() {
    if (this.phase !== "playing" && this.phase !== "ready") return;
    const breakable = this.bricks.filter((brick) => brick.alive && brick.kind !== "gold" && brick.kind !== "portal");
    const bossAlive = this.boss?.alive ?? false;
    if (!this.phase2Triggered && this.currentPhase2 && !bossAlive && breakable.length > 0 && this.initialBreakable > 0 && breakable.length <= this.initialBreakable * 0.5) {
      this.triggerPhase2();
    }
    if (!breakable.length && !bossAlive) {
      this.phase = "clearing";
      this.clearAnnounced = false;
      if (this.level.stages && this.stageIndex < this.stageCount - 1) {
        this.pendingStage = true;
        this.pendingVictory = false;
        this.clearTimer = 1.1;
        this.slowmo = 0.5;
        return;
      }
      this.clearTimer = 1.2;
      this.slowmo = 0.8;
      this.score += 2e3;
      if (this.levelLivesLost === 0) this.score += 1e3;
    }
  }
  triggerPhase2() {
    this.phase2Triggered = true;
    const spec = this.currentPhase2;
    if (spec.armor) {
      for (const brick of this.bricks) {
        if (!brick.alive || brick.kind !== "silver") continue;
        brick.hp += 1;
        brick.maxHp += 1;
        brick.flash = 0.4;
      }
    }
    if (spec.motion) {
      for (const brick of this.bricks) {
        if (!brick.alive || !spec.motion.rows.includes(brick.row)) continue;
        brick.motion = spec.motion.amp;
        brick.motionSpeed = spec.motion.speed;
        brick.motionPhase = brick.row * 0.5;
      }
    }
    this.shake = Math.max(this.shake, 0.3);
    this.flash = Math.max(this.flash, 0.2);
    this.addRing(W / 2, 260, 420, this.theme.accent, 5, 0.8);
    this.emit({ type: "phase2", label: spec.label });
  }
  addRing(x, y, maxRadius, color, width = 3, life = 0.45) {
    this.rings.push({
      x,
      y,
      radius: 8,
      maxRadius,
      life,
      maxLife: life,
      color,
      width
    });
  }
  spawnParticles(x, y, color, count, kind = "spark", speed = 160) {
    if (this.particles.length > 420) {
      this.particles.splice(0, this.particles.length - 420);
    }
    for (let i = 0; i < count; i += 1) {
      const shard = kind === "shard";
      const spark = kind === "spark";
      const life = shard ? rand(0.45, 0.95) : spark ? rand(0.2, 0.55) : rand(0.3, 0.7);
      this.particles.push({
        x,
        y,
        vx: rand(-speed, speed),
        vy: shard ? rand(-speed * 1.25, -speed * 0.15) : rand(-speed * 0.9, speed * 0.35),
        size: shard ? rand(3, 7) : spark ? rand(1.4, 3.2) : rand(2.5, 5),
        rot: rand(0, Math.PI),
        vr: shard ? rand(-9, 9) : rand(-4, 4),
        gravity: shard ? 620 : spark ? 240 : 120,
        life,
        maxLife: life,
        color,
        kind
      });
    }
  }
  updateEffects(dt) {
    this.shake = Math.max(0, this.shake - dt * 2.4);
    this.flash = Math.max(0, this.flash - dt * 1.6);
    this.paddleFlash = Math.max(0, this.paddleFlash - dt * 4.5);
    for (let i = this.rings.length - 1; i >= 0; i -= 1) {
      const ring = this.rings[i];
      ring.life -= dt;
      ring.radius += (ring.maxRadius - ring.radius) * Math.min(1, dt * 7);
      if (ring.life <= 0) this.rings.splice(i, 1);
    }
    for (let i = this.particles.length - 1; i >= 0; i -= 1) {
      const p = this.particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        this.particles.splice(i, 1);
        continue;
      }
      p.vy += p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vr * dt;
    }
    for (let i = this.floats.length - 1; i >= 0; i -= 1) {
      const f = this.floats[i];
      f.life -= dt;
      f.y += f.vy * dt;
      if (f.life <= 0) this.floats.splice(i, 1);
    }
    for (const brick of this.bricks) {
      if (brick.flash > 0) brick.flash -= dt;
    }
    if (this.boss && this.boss.flash > 0) this.boss.flash -= dt;
  }
  emit(event) {
    this.onEvent?.(event);
  }
  getHud() {
    return {
      score: this.score,
      lives: this.lives,
      combo: this.combo,
      levelName: this.level.name,
      stageLabel: this.stageLabel,
      stageIndex: this.stageIndex,
      stageCount: this.stageCount,
      mode: this.mode,
      wave: this.wave,
      bossHp: this.boss && this.boss.alive ? this.boss.hp : null,
      bossMaxHp: this.boss ? this.boss.maxHp : null,
      powerups: this.powerups,
      shield: this.shield,
      phase: this.phase,
      ready: this.phase === "ready",
      time: this.time,
      maxCombo: this.maxCombo,
      bricksBroken: this.bricksBroken,
      runTime: this.runTime,
      inventory: this.inventory,
      overheat: this.overheat,
      difficulty: this.difficulty,
      danger: this.danger,
      timeScale: this.timeScale
    };
  }
  getStars() {
    if (this.mode !== "campaign") return 0;
    if (this.levelLivesLost > 0) return 1;
    return this.time <= this.level.parTime ? 3 : 2;
  }
  killBoss() {
    if (!this.boss || !this.boss.alive) return;
    this.boss.hp = 0;
    this.boss.alive = false;
    this.explodeBoss();
  }
  get debugState() {
    return {
      mode: this.mode,
      phase: this.phase,
      levelIndex: this.levelIndex,
      wave: this.wave,
      score: this.score,
      lives: this.lives,
      combo: this.combo,
      maxCombo: this.maxCombo,
      bricks: this.bricks.filter((b) => b.alive).length,
      bricksBroken: this.bricksBroken,
      bossHp: this.boss?.hp ?? null,
      balls: this.balls.length,
      stars: this.getStars(),
      overheat: this.overheat,
      inventory: this.inventory,
      difficulty: this.difficulty,
      mode2: this.mode,
      danger: this.danger,
      timeScale: this.timeScale
    };
  }
  destroyAllBricks() {
    for (const brick of this.bricks) {
      if (brick.alive && brick.kind !== "gold") {
        brick.hp = 0;
        this.damageBrick(brick, 1);
      }
    }
    this.bricks = this.bricks.filter((brick) => brick.alive);
  }
};

// src/visuals.ts
function renderAttract(ctx2, width, height, time) {
  const theme = { ...WORLD_THEMES[0] };
  const gradient = ctx2.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, theme.skyTop);
  gradient.addColorStop(1, theme.skyBottom);
  ctx2.fillStyle = gradient;
  ctx2.fillRect(0, 0, width, height);
  ctx2.save();
  ctx2.globalAlpha = 0.15;
  ctx2.strokeStyle = theme.grid;
  for (let x = 0; x < width; x += 48) {
    ctx2.beginPath();
    ctx2.moveTo(x, 0);
    ctx2.lineTo(x, height);
    ctx2.stroke();
  }
  for (let y = 0; y < height; y += 48) {
    ctx2.beginPath();
    ctx2.moveTo(0, y);
    ctx2.lineTo(width, y);
    ctx2.stroke();
  }
  ctx2.restore();
  const brickWidth = 64;
  const brickHeight = 22;
  const gap = 8;
  const columns = 5;
  const startX = width - (columns * brickWidth + (columns - 1) * gap) - 50;
  const startY = 150;
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      if ((row + col) % 3 === 0) continue;
      const x = startX + col * (brickWidth + gap);
      const y = startY + row * (brickHeight + 10);
      ctx2.save();
      ctx2.globalAlpha = 0.34;
      ctx2.fillStyle = row % 2 === 0 ? theme.accent : theme.accent2;
      ctx2.beginPath();
      ctx2.roundRect(x, y, brickWidth, brickHeight, 4);
      ctx2.fill();
      ctx2.restore();
    }
  }
  const ballX = width - 190 + Math.sin(time * 0.7) * 90;
  const ballY = 390 + Math.sin(time * 1.2) * 50;
  ctx2.save();
  const glow = ctx2.createRadialGradient(ballX, ballY, 1, ballX, ballY, 30);
  glow.addColorStop(0, withAlpha("#ffffff", 0.9));
  glow.addColorStop(0.4, withAlpha(theme.accent, 0.7));
  glow.addColorStop(1, withAlpha(theme.accent, 0));
  ctx2.fillStyle = glow;
  ctx2.beginPath();
  ctx2.arc(ballX, ballY, 30, 0, Math.PI * 2);
  ctx2.fill();
  ctx2.restore();
  ctx2.fillStyle = theme.accent;
  ctx2.beginPath();
  ctx2.roundRect(width / 2 - 60 + Math.sin(time * 0.6) * 180, height - 110, 120, 14, 7);
  ctx2.fill();
}
function renderGame(ctx2, game2) {
  const theme = game2.theme;
  drawBackground(ctx2, game2, theme);
  drawControlZone(ctx2, game2);
  drawAim(ctx2, game2);
  drawBricks(ctx2, game2, theme);
  drawPaddle(ctx2, game2, theme);
  drawShield(ctx2, game2);
  drawBalls(ctx2, game2, theme);
  drawCapsules(ctx2, game2);
  drawBolts(ctx2, game2);
  drawOrbs(ctx2, game2);
  drawBoss(ctx2, game2);
  drawParticles(ctx2, game2);
  drawRings(ctx2, game2);
  drawFloats(ctx2, game2);
  drawDanger(ctx2, game2);
  drawOverheatEdge(ctx2, game2);
  if (game2.flash > 0) {
    ctx2.save();
    ctx2.globalAlpha = clamp(game2.flash, 0, 0.5);
    ctx2.fillStyle = "#ffffff";
    ctx2.fillRect(0, 0, game2.W, game2.H);
    ctx2.restore();
  }
  drawServeHint(ctx2, game2);
}
function drawShield(ctx2, game2) {
  if (game2.shield <= 0) return;
  const y = 622;
  ctx2.save();
  const glow = ctx2.createLinearGradient(0, y - 12, 0, y + 12);
  glow.addColorStop(0, "rgba(93, 232, 255, 0)");
  glow.addColorStop(0.42, "rgba(93, 232, 255, .22)");
  glow.addColorStop(0.5, "rgba(93, 232, 255, .9)");
  glow.addColorStop(0.58, "rgba(93, 232, 255, .22)");
  glow.addColorStop(1, "rgba(93, 232, 255, 0)");
  ctx2.fillStyle = glow;
  ctx2.fillRect(44, y - 12, game2.W - 88, 24);
  ctx2.fillStyle = "#d8fbff";
  for (let i = 0; i < game2.shield; i += 1) {
    ctx2.fillRect(500 + i * 14, y - 2, 8, 4);
  }
  ctx2.restore();
}
function drawServeHint(ctx2, game2) {
  const stuck = game2.balls.some((ball) => ball.stuck);
  if (game2.phase !== "ready" && !stuck) return;
  const pulse = 0.62 + Math.sin(game2.time * 5) * 0.25;
  ctx2.save();
  ctx2.globalAlpha = pulse;
  ctx2.fillStyle = "#ffe6b0";
  ctx2.font = '700 15px "Microsoft YaHei", sans-serif';
  ctx2.textAlign = "center";
  ctx2.fillText(game2.phase === "ready" ? "\u70B9\u51FB / \u7A7A\u683C\u53D1\u7403" : "\u70B9\u51FB / \u7A7A\u683C\u653E\u51FA\u5C0F\u7403", game2.paddle.x, game2.paddle.y - 42);
  ctx2.strokeStyle = withAlpha("#ffe6b0", 0.55);
  ctx2.lineWidth = 1.5;
  ctx2.beginPath();
  ctx2.moveTo(game2.paddle.x, game2.paddle.y - 34);
  ctx2.lineTo(game2.paddle.x, game2.paddle.y - 22);
  ctx2.lineTo(game2.paddle.x - 5, game2.paddle.y - 27);
  ctx2.moveTo(game2.paddle.x, game2.paddle.y - 22);
  ctx2.lineTo(game2.paddle.x + 5, game2.paddle.y - 27);
  ctx2.stroke();
  ctx2.restore();
}
function drawBackground(ctx2, game2, theme) {
  const w = game2.W;
  const h = game2.H;
  const gradient = ctx2.createLinearGradient(0, 0, 0, h);
  gradient.addColorStop(0, theme.skyTop);
  gradient.addColorStop(1, theme.skyBottom);
  ctx2.fillStyle = gradient;
  ctx2.fillRect(0, 0, w, h);
  ctx2.save();
  ctx2.globalAlpha = 0.14;
  ctx2.strokeStyle = theme.grid;
  ctx2.lineWidth = 1;
  for (let x = 0; x < w; x += 32) {
    ctx2.beginPath();
    ctx2.moveTo(x, 0);
    ctx2.lineTo(x, h);
    ctx2.stroke();
  }
  for (let y = 0; y < h; y += 32) {
    ctx2.beginPath();
    ctx2.moveTo(0, y);
    ctx2.lineTo(w, y);
    ctx2.stroke();
  }
  ctx2.restore();
  ctx2.save();
  ctx2.globalAlpha = 0.2;
  for (let i = 0; i < 6; i += 1) {
    const y = 80 + i * 90;
    ctx2.fillStyle = theme.accent;
    ctx2.fillRect(0, y, w, 1);
  }
  ctx2.restore();
}
function drawBricks(ctx2, game2, theme) {
  for (const brick of game2.bricks) {
    if (!brick.alive) continue;
    const color = brickColor(brick, theme);
    const shake = brick.flash > 0 ? Math.sin((0.18 - brick.flash) * 70) * (brick.flash / 0.18) * 2.2 : 0;
    const x = brick.x + shake;
    const y = brick.y;
    const w = brick.w;
    const h = brick.h;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const special = brick.kind !== "basic";
    const pulse = 0.55 + Math.sin(game2.time * 3.2 + brick.seed) * 0.22;
    ctx2.save();
    if (special) {
      const radius = w * 0.75;
      const glow = ctx2.createRadialGradient(cx, cy, 2, cx, cy, radius);
      glow.addColorStop(0, withAlpha(color, 0.22 * pulse));
      glow.addColorStop(0.4, withAlpha(color, 0.09 * pulse));
      glow.addColorStop(0.72, withAlpha(color, 0.025 * pulse));
      glow.addColorStop(1, withAlpha(color, 0));
      ctx2.fillStyle = glow;
      ctx2.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    }
    ctx2.globalAlpha = 0.5;
    ctx2.fillStyle = "#02070c";
    chamferRect(ctx2, x + 2, y + 3, w, h, 4);
    ctx2.fill();
    ctx2.globalAlpha = 1;
    const body = ctx2.createLinearGradient(x, y, x, y + h);
    body.addColorStop(0, mixColor(color, "#ffffff", 0.42));
    body.addColorStop(0.42, color);
    body.addColorStop(0.78, mixColor(color, "#000000", 0.16));
    body.addColorStop(1, mixColor(color, "#000000", 0.45));
    ctx2.fillStyle = body;
    chamferRect(ctx2, x, y, w, h, 4);
    ctx2.fill();
    ctx2.save();
    chamferRect(ctx2, x, y, w, h, 4);
    ctx2.clip();
    ctx2.fillStyle = withAlpha("#ffffff", 0.2);
    ctx2.fillRect(x, y + 1, w, 3);
    ctx2.fillStyle = withAlpha("#ffffff", 0.09);
    ctx2.beginPath();
    ctx2.moveTo(x, y + h * 0.62);
    ctx2.lineTo(x + w * 0.38, y);
    ctx2.lineTo(x + w * 0.58, y);
    ctx2.lineTo(x, y + h * 0.92);
    ctx2.closePath();
    ctx2.fill();
    ctx2.fillStyle = withAlpha("#000000", 0.16);
    ctx2.fillRect(x, y + h - 4, w, 4);
    ctx2.strokeStyle = withAlpha("#000000", 0.16);
    ctx2.lineWidth = 1;
    ctx2.beginPath();
    ctx2.moveTo(x + 4, y + h * 0.52);
    ctx2.lineTo(x + w - 4, y + h * 0.52);
    ctx2.stroke();
    if (brick.kind === "gold") {
      const shineX = (game2.time * 90 + brick.seed * 5) % (w + 60) - 30;
      const shine = ctx2.createLinearGradient(x + shineX - 24, y, x + shineX + 24, y + h);
      shine.addColorStop(0, "rgba(255, 255, 255, 0)");
      shine.addColorStop(0.5, "rgba(255, 255, 255, .38)");
      shine.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx2.fillStyle = shine;
      ctx2.fillRect(x, y, w, h);
    }
    ctx2.restore();
    chamferRect(ctx2, x, y, w, h, 4);
    ctx2.strokeStyle = withAlpha("#ffffff", 0.32);
    ctx2.lineWidth = 1;
    ctx2.stroke();
    ctx2.strokeStyle = withAlpha("#030a10", 0.55);
    chamferRect(ctx2, x + 0.75, y + 0.75, w - 1.5, h - 1.5, 3.5);
    ctx2.stroke();
    ctx2.fillStyle = withAlpha("#ffffff", 0.4);
    ctx2.beginPath();
    ctx2.moveTo(x + 5, y + 2);
    ctx2.lineTo(x + 10, y + 2);
    ctx2.lineTo(x + 5, y + 6);
    ctx2.fill();
    ctx2.fillStyle = withAlpha("#000000", 0.22);
    ctx2.beginPath();
    ctx2.moveTo(x + w - 5, y + h - 2);
    ctx2.lineTo(x + w - 10, y + h - 2);
    ctx2.lineTo(x + w - 5, y + h - 6);
    ctx2.fill();
    if (brick.hp < brick.maxHp) {
      ctx2.strokeStyle = withAlpha("#061018", 0.72);
      ctx2.lineWidth = 1.5;
      ctx2.beginPath();
      ctx2.moveTo(x + w * 0.26, y + 3);
      ctx2.lineTo(x + w * 0.4, y + h * 0.4);
      ctx2.lineTo(x + w * 0.31, y + h * 0.65);
      ctx2.lineTo(x + w * 0.46, y + h - 3);
      ctx2.moveTo(x + w * 0.4, y + h * 0.4);
      ctx2.lineTo(x + w * 0.58, y + h * 0.5);
      ctx2.moveTo(x + w * 0.73, y + 2);
      ctx2.lineTo(x + w * 0.62, y + h * 0.45);
      ctx2.lineTo(x + w * 0.8, y + h - 2);
      ctx2.stroke();
      ctx2.strokeStyle = withAlpha("#ffffff", 0.35);
      ctx2.lineWidth = 0.7;
      ctx2.stroke();
    }
    if (brick.kind === "bomb") {
      ctx2.fillStyle = "#24080c";
      ctx2.beginPath();
      ctx2.arc(cx, cy, 5, 0, Math.PI * 2);
      ctx2.fill();
      ctx2.strokeStyle = "#ffd166";
      ctx2.lineWidth = 1.4;
      ctx2.beginPath();
      ctx2.moveTo(cx + 2, cy - 4);
      ctx2.lineTo(cx + 5, cy - 8);
      ctx2.stroke();
      ctx2.fillStyle = "#ffe066";
      ctx2.beginPath();
      ctx2.arc(cx + 6, cy - 9, 1.8 + pulse, 0, Math.PI * 2);
      ctx2.fill();
    } else if (brick.kind === "split") {
      ctx2.strokeStyle = "#f3e8ff";
      ctx2.lineWidth = 1.6;
      ctx2.beginPath();
      ctx2.moveTo(cx - 10, cy);
      ctx2.lineTo(cx - 2, cy);
      ctx2.moveTo(cx + 10, cy);
      ctx2.lineTo(cx + 2, cy);
      ctx2.stroke();
      ctx2.fillStyle = "#f3e8ff";
      ctx2.beginPath();
      ctx2.moveTo(cx - 13, cy - 3);
      ctx2.lineTo(cx - 8, cy);
      ctx2.lineTo(cx - 13, cy + 3);
      ctx2.moveTo(cx + 13, cy - 3);
      ctx2.lineTo(cx + 8, cy);
      ctx2.lineTo(cx + 13, cy + 3);
      ctx2.fill();
    } else if (brick.kind === "mystery") {
      ctx2.fillStyle = "rgba(20, 12, 4, .82)";
      ctx2.font = '900 12px "Microsoft YaHei", sans-serif';
      ctx2.textAlign = "center";
      ctx2.textBaseline = "middle";
      ctx2.fillText("?", cx, cy + 1);
      ctx2.fillStyle = withAlpha("#fff7ca", pulse);
      ctx2.beginPath();
      ctx2.arc(cx + 14, cy - 6, 1.6, 0, Math.PI * 2);
      ctx2.fill();
    } else if (brick.kind === "portal") {
      ctx2.save();
      ctx2.translate(cx, cy);
      ctx2.rotate(game2.time * 1.4 + brick.portal);
      ctx2.strokeStyle = withAlpha("#ffffff", 0.9);
      ctx2.lineWidth = 2;
      ctx2.beginPath();
      ctx2.arc(0, 0, 7, 0.2, Math.PI * 1.5);
      ctx2.stroke();
      ctx2.beginPath();
      ctx2.arc(0, 0, 3.5, 0, Math.PI * 2);
      ctx2.fillStyle = "#ffffff";
      ctx2.fill();
      ctx2.strokeStyle = withAlpha("#071018", 0.5);
      ctx2.lineWidth = 1;
      ctx2.beginPath();
      ctx2.arc(0, 0, 10, 0, Math.PI * 2);
      ctx2.stroke();
      ctx2.restore();
    } else if (brick.kind === "timed") {
      const left = clamp(brick.timer / 9, 0, 1);
      ctx2.fillStyle = "rgba(10, 8, 4, .78)";
      ctx2.fillRect(x + 5, y + h - 6, w - 10, 3);
      ctx2.fillStyle = left > 0.35 ? "#ffe066" : "#ff5d4d";
      ctx2.fillRect(x + 5, y + h - 6, (w - 10) * left, 3);
      ctx2.fillStyle = "#1a0c02";
      ctx2.font = '900 11px "Microsoft YaHei", sans-serif';
      ctx2.textAlign = "center";
      ctx2.textBaseline = "middle";
      ctx2.fillText("\u9650", cx, cy);
    }
    if (brick.maxHp > 1 && brick.kind !== "gold" && brick.kind !== "portal") {
      for (let i = 0; i < brick.maxHp; i += 1) {
        const px = x + w - 7 - i * 5;
        ctx2.fillStyle = i < brick.hp ? "#ffffff" : "rgba(0,0,0,.4)";
        ctx2.beginPath();
        ctx2.moveTo(px, y + h - 6);
        ctx2.lineTo(px + 2.5, y + h - 8);
        ctx2.lineTo(px + 5, y + h - 6);
        ctx2.lineTo(px + 2.5, y + h - 4);
        ctx2.closePath();
        ctx2.fill();
      }
    }
    if (brick.flash > 0) {
      ctx2.globalAlpha = clamp(brick.flash * 2.2, 0, 0.6);
      ctx2.fillStyle = "#ffffff";
      chamferRect(ctx2, x, y, w, h, 4);
      ctx2.fill();
      ctx2.globalAlpha = 1;
    }
    ctx2.restore();
  }
}
function brickColor(brick, theme) {
  if (brick.kind === "portal") return "#61f3ff";
  if (brick.kind === "timed") return "#ff8c42";
  if (brick.kind === "gold") return theme.accent2;
  if (brick.kind === "silver") return "#c9d6e8";
  if (brick.kind === "bomb") return "#ff6b6b";
  if (brick.kind === "split") return "#a78bfa";
  if (brick.kind === "mystery") return "#f4c95d";
  return theme.brick[brick.digit % theme.brick.length] ?? theme.accent;
}
function drawPaddle(ctx2, game2, theme) {
  const p = game2.paddle;
  const x = p.x - p.w / 2;
  const flash = game2.paddleFlash;
  const scale = 1 + flash * 0.06;
  ctx2.save();
  ctx2.translate(p.x, p.y + p.h / 2);
  ctx2.scale(scale, scale);
  ctx2.translate(-p.x, -(p.y + p.h / 2));
  const glowRadius = p.w * 0.8;
  const glowCenterY = p.y + p.h / 2;
  const glow = ctx2.createRadialGradient(p.x, glowCenterY, 4, p.x, glowCenterY, glowRadius);
  glow.addColorStop(0, withAlpha(theme.accent, 0.28 + flash * 0.5));
  glow.addColorStop(0.32, withAlpha(theme.accent, 0.12));
  glow.addColorStop(0.65, withAlpha(theme.accent, 0.035));
  glow.addColorStop(1, withAlpha(theme.accent, 0));
  ctx2.fillStyle = glow;
  ctx2.fillRect(p.x - glowRadius, glowCenterY - glowRadius, glowRadius * 2, glowRadius * 2);
  const gradient = ctx2.createLinearGradient(x, p.y, x, p.y + p.h);
  gradient.addColorStop(0, "#ffffff");
  gradient.addColorStop(0.28, mixColor(theme.accent, "#ffffff", 0.5));
  gradient.addColorStop(0.7, theme.accent);
  gradient.addColorStop(1, mixColor(theme.accent, "#000000", 0.55));
  ctx2.fillStyle = gradient;
  chamferRect(ctx2, x, p.y, p.w, p.h, 5);
  ctx2.fill();
  ctx2.strokeStyle = withAlpha("#ffffff", 0.85);
  ctx2.lineWidth = 1.2;
  ctx2.beginPath();
  ctx2.moveTo(x + 8, p.y + 1.5);
  ctx2.lineTo(x + p.w - 8, p.y + 1.5);
  ctx2.stroke();
  ctx2.fillStyle = withAlpha("#071018", 0.32);
  ctx2.fillRect(x + 10, p.y + p.h - 3, p.w - 20, 2);
  for (const side of [-1, 1]) {
    const capX = p.x + side * (p.w / 2 - 9);
    ctx2.fillStyle = mixColor(theme.accent, "#ffffff", 0.35);
    ctx2.beginPath();
    ctx2.moveTo(capX - side * 5, p.y + 2);
    ctx2.lineTo(capX + side * 5, p.y + p.h / 2);
    ctx2.lineTo(capX - side * 5, p.y + p.h - 2);
    ctx2.closePath();
    ctx2.fill();
  }
  for (let i = -1; i <= 1; i += 1) {
    const lx = p.x + i * 18;
    ctx2.fillStyle = withAlpha("#ffffff", 0.55 + flash * 0.4);
    ctx2.beginPath();
    ctx2.arc(lx, p.y + p.h / 2, 2, 0, Math.PI * 2);
    ctx2.fill();
  }
  if ((game2.powerups.laser ?? 0) > 0) {
    for (const side of [-1, 1]) {
      const lx = p.x + side * (p.w / 2 - 4);
      ctx2.fillStyle = "#ff5d7d";
      ctx2.fillRect(lx - 2, p.y - 5, 4, 6);
      ctx2.fillStyle = withAlpha("#ff9db2", 0.8);
      ctx2.fillRect(lx - 1, p.y - 7, 2, 2);
    }
  }
  if ((game2.powerups.magnet ?? 0) > 0) {
    ctx2.strokeStyle = withAlpha("#ffb03a", 0.45 + flash * 0.3);
    ctx2.lineWidth = 1.2;
    for (const side of [-1, 1]) {
      ctx2.beginPath();
      ctx2.arc(p.x + side * (p.w / 2 - 18), p.y - 8, 12, Math.PI * 0.15, Math.PI * 0.85);
      ctx2.stroke();
    }
  }
  if (flash > 0) {
    ctx2.globalAlpha = clamp(flash * 3, 0, 0.65);
    ctx2.fillStyle = "#ffffff";
    chamferRect(ctx2, x, p.y, p.w, p.h, 5);
    ctx2.fill();
    ctx2.globalAlpha = 1;
  }
  ctx2.fillStyle = withAlpha(theme.accent, 0.35);
  ctx2.fillRect(x + 10, p.y + p.h + 3, p.w - 20, 2);
  ctx2.restore();
}
function drawBalls(ctx2, game2, theme) {
  const hot = game2.overheat || (game2.powerups.fire ?? 0) > 0;
  const glowColor = hot ? "#ff7a2f" : game2.combo >= 4 ? "#ffe066" : theme.accent;
  for (const ball of game2.balls) {
    ctx2.save();
    ctx2.lineCap = "round";
    for (let i = 1; i < ball.trail.length; i += 1) {
      const prev = ball.trail[i - 1];
      const point = ball.trail[i];
      const t = i / Math.max(1, ball.trail.length - 1);
      ctx2.globalAlpha = t * (hot ? 0.75 : 0.5);
      ctx2.strokeStyle = glowColor;
      ctx2.lineWidth = 1 + t * (hot ? 6 : 4);
      ctx2.beginPath();
      ctx2.moveTo(prev.x, prev.y);
      ctx2.lineTo(point.x, point.y);
      ctx2.stroke();
    }
    ctx2.restore();
    ctx2.save();
    const radius = ball.r * (hot ? 4.2 : 3.2);
    const glow = ctx2.createRadialGradient(ball.x, ball.y, 1, ball.x, ball.y, radius);
    glow.addColorStop(0, "#ffffff");
    glow.addColorStop(0.32, withAlpha(glowColor, 0.9));
    glow.addColorStop(1, withAlpha(glowColor, 0));
    ctx2.fillStyle = glow;
    ctx2.beginPath();
    ctx2.arc(ball.x, ball.y, radius, 0, Math.PI * 2);
    ctx2.fill();
    const speed = Math.hypot(ball.dx, ball.dy);
    const stretch = clamp(speed / 2600, 0, 0.32);
    const angle = speed > 1 ? Math.atan2(ball.dy, ball.dx) : -Math.PI / 2;
    ctx2.translate(ball.x, ball.y);
    ctx2.rotate(angle);
    ctx2.scale(1 + stretch, 1 - stretch * 0.75);
    ctx2.fillStyle = "#ffffff";
    ctx2.beginPath();
    for (let i = 0; i < 6; i += 1) {
      const a = i / 6 * Math.PI * 2;
      const px = Math.cos(a) * ball.r;
      const py = Math.sin(a) * ball.r;
      if (i === 0) ctx2.moveTo(px, py);
      else ctx2.lineTo(px, py);
    }
    ctx2.closePath();
    ctx2.fill();
    ctx2.strokeStyle = withAlpha(glowColor, 0.9);
    ctx2.lineWidth = 1.5;
    ctx2.stroke();
    ctx2.fillStyle = withAlpha(glowColor, 0.75);
    ctx2.beginPath();
    ctx2.moveTo(ball.r * 0.55, 0);
    ctx2.lineTo(-ball.r * 0.25, ball.r * 0.45);
    ctx2.lineTo(-ball.r * 0.25, -ball.r * 0.45);
    ctx2.closePath();
    ctx2.fill();
    if (ball.perfect > 0) {
      ctx2.globalAlpha = clamp(ball.perfect / 0.5, 0, 1);
      ctx2.strokeStyle = "#ffe066";
      ctx2.lineWidth = 3;
      ctx2.beginPath();
      ctx2.arc(0, 0, ball.r + 8 + (1 - ball.perfect / 0.5) * 14, 0, Math.PI * 2);
      ctx2.stroke();
    }
    ctx2.restore();
  }
}
function drawCapsules(ctx2, game2) {
  for (const capsule of game2.capsules) {
    ctx2.save();
    ctx2.translate(capsule.x, capsule.y);
    ctx2.rotate(capsule.rot * 0.35);
    const color = capsuleColor(capsule.kind);
    ctx2.fillStyle = color;
    ctx2.beginPath();
    ctx2.roundRect(-capsule.w / 2, -capsule.h / 2, capsule.w, capsule.h, 8);
    ctx2.fill();
    ctx2.strokeStyle = withAlpha("#ffffff", 0.65);
    ctx2.lineWidth = 1;
    ctx2.stroke();
    ctx2.fillStyle = withAlpha("#ffffff", 0.4);
    ctx2.beginPath();
    ctx2.roundRect(-capsule.w / 2 + 3, -capsule.h / 2 + 2, capsule.w - 6, 3, 2);
    ctx2.fill();
    ctx2.fillStyle = "#071018";
    ctx2.font = '900 10px "Microsoft YaHei", sans-serif';
    ctx2.textAlign = "center";
    ctx2.textBaseline = "middle";
    ctx2.fillText(capsuleGlyph(capsule.kind), 0, 1);
    ctx2.restore();
  }
}
function capsuleGlyph(kind) {
  switch (kind) {
    case "expand":
      return "\u5BBD";
    case "laser":
      return "\u6FC0";
    case "magnet":
      return "\u78C1";
    case "slow":
      return "\u6162";
    case "multi":
      return "\u5206";
    case "fire":
      return "\u706B";
    case "shield":
      return "\u76FE";
    case "life":
      return "\u547D";
    default:
      return "?";
  }
}
function capsuleColor(kind) {
  switch (kind) {
    case "expand":
      return "#5de8ff";
    case "laser":
      return "#ff5d7d";
    case "magnet":
      return "#ffb03a";
    case "slow":
      return "#8dff6a";
    case "multi":
      return "#a78bfa";
    case "fire":
      return "#ff7a2f";
    case "shield":
      return "#61f3ff";
    case "life":
      return "#ffe066";
    default:
      return "#c9d6e8";
  }
}
function drawBolts(ctx2, game2) {
  ctx2.save();
  ctx2.fillStyle = "#ffd166";
  for (const bolt of game2.bolts) {
    ctx2.beginPath();
    ctx2.roundRect(bolt.x - 2, bolt.y - 12, 4, 12, 2);
    ctx2.fill();
  }
  ctx2.restore();
}
function drawOrbs(ctx2, game2) {
  for (const orb of game2.orbs) {
    ctx2.save();
    const glow = ctx2.createRadialGradient(orb.x, orb.y, 1, orb.x, orb.y, orb.r * 2);
    glow.addColorStop(0, "#ff9de2");
    glow.addColorStop(1, withAlpha("#ff9de2", 0));
    ctx2.fillStyle = glow;
    ctx2.beginPath();
    ctx2.arc(orb.x, orb.y, orb.r * 2, 0, Math.PI * 2);
    ctx2.fill();
    ctx2.fillStyle = "#ff6ad5";
    ctx2.beginPath();
    ctx2.arc(orb.x, orb.y, orb.r, 0, Math.PI * 2);
    ctx2.fill();
    ctx2.restore();
  }
}
function drawBoss(ctx2, game2) {
  const boss = game2.boss;
  if (!boss || !boss.alive) return;
  const ratio = clamp(boss.hp / boss.maxHp, 0, 1);
  const core = ratio > 0.66 ? "#ff6ad5" : ratio > 0.33 ? "#ffa63a" : "#ff4d4d";
  const x = boss.x - boss.w / 2;
  const y = boss.y - boss.h / 2;
  ctx2.save();
  const auraRadius = boss.w * 0.65;
  const aura = ctx2.createRadialGradient(boss.x, boss.y, 10, boss.x, boss.y, auraRadius);
  aura.addColorStop(0, withAlpha(core, 0.32));
  aura.addColorStop(0.4, withAlpha(core, 0.12));
  aura.addColorStop(0.72, withAlpha(core, 0.035));
  aura.addColorStop(1, withAlpha(core, 0));
  ctx2.fillStyle = aura;
  ctx2.fillRect(boss.x - auraRadius, boss.y - auraRadius, auraRadius * 2, auraRadius * 2);
  chamferRect(ctx2, x, y, boss.w, boss.h, 20);
  const body = ctx2.createLinearGradient(x, y, x, y + boss.h);
  body.addColorStop(0, mixColor(core, "#ffffff", 0.35));
  body.addColorStop(0.45, core);
  body.addColorStop(1, mixColor(core, "#120015", 0.55));
  ctx2.fillStyle = body;
  ctx2.fill();
  ctx2.save();
  chamferRect(ctx2, x, y, boss.w, boss.h, 20);
  ctx2.clip();
  ctx2.fillStyle = withAlpha("#ffffff", 0.16);
  ctx2.beginPath();
  ctx2.moveTo(x, y + 18);
  ctx2.lineTo(x + boss.w, y + 6);
  ctx2.lineTo(x + boss.w, y + 24);
  ctx2.lineTo(x, y + 38);
  ctx2.fill();
  ctx2.fillStyle = withAlpha("#000000", 0.15);
  ctx2.beginPath();
  ctx2.moveTo(x, y + boss.h - 18);
  ctx2.lineTo(x + boss.w, y + boss.h - 30);
  ctx2.lineTo(x + boss.w, y + boss.h);
  ctx2.lineTo(x, y + boss.h);
  ctx2.fill();
  ctx2.restore();
  chamferRect(ctx2, x, y, boss.w, boss.h, 20);
  ctx2.strokeStyle = withAlpha("#ffffff", 0.7);
  ctx2.lineWidth = 2;
  ctx2.stroke();
  ctx2.strokeStyle = withAlpha(core, 0.8);
  ctx2.lineWidth = 1;
  ctx2.stroke();
  const eyeGlow = ctx2.createRadialGradient(boss.x, boss.y, 2, boss.x, boss.y, 34);
  eyeGlow.addColorStop(0, "#ffffff");
  eyeGlow.addColorStop(0.35, withAlpha("#ffffff", 0.85));
  eyeGlow.addColorStop(0.6, withAlpha(core, 0.42));
  eyeGlow.addColorStop(1, withAlpha(core, 0));
  ctx2.fillStyle = eyeGlow;
  ctx2.beginPath();
  ctx2.arc(boss.x, boss.y, 34, 0, Math.PI * 2);
  ctx2.fill();
  ctx2.fillStyle = "#ffffff";
  ctx2.beginPath();
  ctx2.arc(boss.x, boss.y, 8, 0, Math.PI * 2);
  ctx2.fill();
  ctx2.save();
  ctx2.translate(boss.x, boss.y);
  ctx2.rotate(game2.time * 0.45);
  ctx2.strokeStyle = withAlpha("#ffffff", 0.26);
  ctx2.lineWidth = 1.2;
  for (let i = 0; i < 3; i += 1) {
    ctx2.beginPath();
    ctx2.arc(0, 0, 48 + i * 9, i * 0.7, i * 0.7 + 1.5);
    ctx2.stroke();
  }
  ctx2.rotate(-game2.time * 0.9);
  ctx2.fillStyle = withAlpha(core, 0.85);
  for (let i = 0; i < 6; i += 1) {
    const a = i / 6 * Math.PI * 2;
    const r = 62;
    ctx2.beginPath();
    ctx2.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    ctx2.lineTo(Math.cos(a + 0.12) * (r + 7), Math.sin(a + 0.12) * (r + 7));
    ctx2.lineTo(Math.cos(a - 0.12) * (r + 7), Math.sin(a - 0.12) * (r + 7));
    ctx2.closePath();
    ctx2.fill();
  }
  ctx2.restore();
  if (boss.telegraph > 0) {
    ctx2.save();
    ctx2.globalAlpha = 0.35 + Math.sin(game2.worldTime * 30) * 0.2;
    ctx2.strokeStyle = "#ff4d4d";
    ctx2.lineWidth = 3;
    ctx2.beginPath();
    ctx2.arc(boss.x, boss.y + boss.h / 2, 16 + (1 - boss.telegraph / 0.5) * 26, 0, Math.PI * 2);
    ctx2.stroke();
    ctx2.restore();
  }
  if (boss.phaseFlash > 0) {
    ctx2.save();
    ctx2.globalAlpha = clamp(boss.phaseFlash, 0, 1) * 0.7;
    ctx2.strokeStyle = "#ffffff";
    ctx2.lineWidth = 4;
    chamferRect(ctx2, x - 8, y - 8, boss.w + 16, boss.h + 16, 24);
    ctx2.stroke();
    ctx2.restore();
  }
  if (boss.flash > 0) {
    ctx2.save();
    ctx2.globalAlpha = boss.flash * 3;
    ctx2.fillStyle = "#ffffff";
    chamferRect(ctx2, x, y, boss.w, boss.h, 20);
    ctx2.fill();
    ctx2.restore();
  }
  ctx2.restore();
}
function drawParticles(ctx2, game2) {
  for (const particle of game2.particles) {
    const fade = clamp(particle.life / particle.maxLife, 0, 1);
    ctx2.save();
    ctx2.globalAlpha = fade;
    if (particle.kind === "shard") {
      ctx2.translate(particle.x, particle.y);
      ctx2.rotate(particle.rot);
      ctx2.fillStyle = particle.color;
      ctx2.beginPath();
      ctx2.moveTo(0, -particle.size);
      ctx2.lineTo(particle.size * 0.9, particle.size * 0.6);
      ctx2.lineTo(-particle.size * 0.8, particle.size * 0.5);
      ctx2.closePath();
      ctx2.fill();
      ctx2.strokeStyle = withAlpha("#ffffff", 0.35);
      ctx2.lineWidth = 0.8;
      ctx2.stroke();
    } else if (particle.kind === "spark") {
      ctx2.strokeStyle = particle.color;
      ctx2.lineWidth = Math.max(1, particle.size * 0.75);
      ctx2.lineCap = "round";
      ctx2.beginPath();
      ctx2.moveTo(particle.x, particle.y);
      ctx2.lineTo(particle.x - particle.vx * 0.022, particle.y - particle.vy * 0.022);
      ctx2.stroke();
    } else if (particle.kind === "glow") {
      const glow = ctx2.createRadialGradient(
        particle.x,
        particle.y,
        1,
        particle.x,
        particle.y,
        particle.size * 3
      );
      glow.addColorStop(0, particle.color);
      glow.addColorStop(1, withAlpha(particle.color, 0));
      ctx2.fillStyle = glow;
      ctx2.beginPath();
      ctx2.arc(particle.x, particle.y, particle.size * 3, 0, Math.PI * 2);
      ctx2.fill();
    } else {
      ctx2.fillStyle = particle.color;
      ctx2.beginPath();
      ctx2.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
      ctx2.fill();
    }
    ctx2.restore();
  }
}
function drawFloats(ctx2, game2) {
  for (const float of game2.floats) {
    ctx2.save();
    ctx2.globalAlpha = clamp(float.life / float.maxLife, 0, 1);
    ctx2.fillStyle = float.color;
    ctx2.font = `700 ${float.size}px "Microsoft YaHei", sans-serif`;
    ctx2.textAlign = "center";
    ctx2.fillText(float.text, float.x, float.y);
    ctx2.restore();
  }
}
function drawAim(ctx2, game2) {
  const path = game2.getAimPath();
  if (!path) return;
  const color = game2.overheat ? "#ff7a2f" : "#ffe066";
  const inControl = game2.balls.some((ball) => !ball.stuck && ball.dy > 0 && ball.y > game2.H * 0.5);
  ctx2.save();
  ctx2.globalAlpha = inControl ? 0.58 : 0.38;
  ctx2.strokeStyle = color;
  ctx2.lineWidth = 1.7;
  ctx2.setLineDash([7, 9]);
  for (const segment of path.segments) {
    if (segment.length < 2) continue;
    ctx2.beginPath();
    ctx2.moveTo(segment[0].x, segment[0].y);
    for (let i = 1; i < segment.length; i += 1) {
      ctx2.lineTo(segment[i].x, segment[i].y);
    }
    ctx2.stroke();
  }
  ctx2.setLineDash([]);
  ctx2.globalAlpha = 0.8;
  ctx2.fillStyle = color;
  for (const bounce of path.bounces) {
    ctx2.beginPath();
    ctx2.arc(bounce.x, bounce.y, 2.5, 0, Math.PI * 2);
    ctx2.fill();
  }
  if (path.launching) {
    const segment = path.segments[0];
    if (segment && segment.length >= 2) {
      const end = segment[segment.length - 1];
      const prev = segment[segment.length - 2];
      const dirX = end.x - prev.x;
      const dirY = end.y - prev.y;
      const len = Math.hypot(dirX, dirY) || 1;
      const ux = dirX / len;
      const uy = dirY / len;
      ctx2.globalAlpha = 0.9;
      ctx2.fillStyle = color;
      ctx2.beginPath();
      ctx2.moveTo(end.x, end.y);
      ctx2.lineTo(end.x - ux * 10 - uy * 5, end.y - uy * 10 + ux * 5);
      ctx2.lineTo(end.x - ux * 10 + uy * 5, end.y - uy * 10 - ux * 5);
      ctx2.closePath();
      ctx2.fill();
    }
  }
  if (path.paddle) {
    const dirX = Math.sin(path.paddle.angle);
    const dirY = -Math.cos(path.paddle.angle);
    const length = 260;
    const endX = path.paddle.x + dirX * length;
    const endY = path.paddle.y + dirY * length;
    ctx2.globalAlpha = 0.62;
    ctx2.strokeStyle = color;
    ctx2.lineWidth = 2;
    ctx2.setLineDash([10, 10]);
    ctx2.beginPath();
    ctx2.moveTo(path.paddle.x, path.paddle.y);
    ctx2.lineTo(endX, endY);
    ctx2.stroke();
    ctx2.setLineDash([]);
    ctx2.globalAlpha = 0.9;
    ctx2.beginPath();
    ctx2.arc(path.paddle.x, path.paddle.y, 5, 0, Math.PI * 2);
    ctx2.stroke();
    ctx2.beginPath();
    ctx2.moveTo(endX, endY);
    ctx2.lineTo(endX - dirX * 9 - dirY * 5, endY - dirY * 9 + dirX * 5);
    ctx2.lineTo(endX - dirX * 9 + dirY * 5, endY - dirY * 9 - dirX * 5);
    ctx2.closePath();
    ctx2.fill();
  }
  ctx2.restore();
}
function drawRings(ctx2, game2) {
  for (const ring of game2.rings) {
    ctx2.save();
    ctx2.globalAlpha = clamp(ring.life / ring.maxLife, 0, 1) * 0.85;
    ctx2.strokeStyle = ring.color;
    ctx2.lineWidth = ring.width;
    ctx2.beginPath();
    ctx2.arc(ring.x, ring.y, ring.radius, 0, Math.PI * 2);
    ctx2.stroke();
    ctx2.restore();
  }
}
function drawControlZone(ctx2, game2) {
  if (game2.phase !== "playing") return;
  if (!game2.balls.some((ball) => !ball.stuck)) return;
  const y = game2.H * 0.5;
  ctx2.save();
  ctx2.globalAlpha = 0.16;
  ctx2.strokeStyle = game2.theme.accent2;
  ctx2.lineWidth = 1;
  ctx2.setLineDash([2, 14]);
  ctx2.beginPath();
  ctx2.moveTo(44, y);
  ctx2.lineTo(game2.W - 44, y);
  ctx2.stroke();
  ctx2.setLineDash([]);
  ctx2.globalAlpha = 0.35;
  ctx2.fillStyle = game2.theme.accent2;
  ctx2.font = '700 10px "Microsoft YaHei", sans-serif';
  ctx2.textAlign = "right";
  ctx2.fillText("\u63A7\u7403\u533A \xB7 \u4E0B\u884C\u51CF\u901F", game2.W - 48, y - 8);
  ctx2.restore();
}
function drawOverheatEdge(ctx2, game2) {
  if (!game2.overheat) return;
  const pulse = 0.35 + Math.sin(game2.worldTime * 8) * 0.12;
  ctx2.save();
  const left = ctx2.createLinearGradient(0, 0, 26, 0);
  left.addColorStop(0, `rgba(255, 122, 47, ${(pulse * 0.5).toFixed(3)})`);
  left.addColorStop(1, "rgba(255, 122, 47, 0)");
  ctx2.fillStyle = left;
  ctx2.fillRect(0, 0, 26, game2.H);
  const right = ctx2.createLinearGradient(game2.W, 0, game2.W - 26, 0);
  right.addColorStop(0, `rgba(255, 122, 47, ${(pulse * 0.5).toFixed(3)})`);
  right.addColorStop(1, "rgba(255, 122, 47, 0)");
  ctx2.fillStyle = right;
  ctx2.fillRect(game2.W - 26, 0, 26, game2.H);
  ctx2.restore();
}
function drawDanger(ctx2, game2) {
  if (game2.phase !== "playing" || game2.danger <= 0.02) return;
  const intensity = game2.danger;
  const pulse = 0.32 + Math.sin(game2.worldTime * 9) * 0.18;
  ctx2.save();
  const glow = ctx2.createLinearGradient(0, game2.H - 150, 0, game2.H);
  glow.addColorStop(0, "rgba(255, 80, 80, 0)");
  glow.addColorStop(1, `rgba(255, 50, 50, ${(intensity * pulse * 0.7).toFixed(3)})`);
  ctx2.fillStyle = glow;
  ctx2.fillRect(0, game2.H - 150, game2.W, 150);
  if (intensity > 0.3) {
    ctx2.globalAlpha = (intensity - 0.3) * 0.5;
    ctx2.strokeStyle = "#ff5d5d";
    ctx2.lineWidth = 1;
    ctx2.setLineDash([8, 12]);
    ctx2.beginPath();
    ctx2.moveTo(0, game2.H * 0.55);
    ctx2.lineTo(game2.W, game2.H * 0.55);
    ctx2.stroke();
    ctx2.setLineDash([]);
  }
  if (intensity > 0.15) {
    ctx2.globalAlpha = clamp(intensity, 0, 1);
    ctx2.fillStyle = "#ff9a9a";
    ctx2.font = '700 12px "Microsoft YaHei", sans-serif';
    ctx2.textAlign = "left";
    ctx2.fillText(`\u65F6\u95F4 \xD7${game2.timeScale.toFixed(2)}`, 62, game2.H - 30);
  }
  ctx2.restore();
}

// src/audio.ts
var AudioEngine = class {
  constructor(muted) {
    this.ctx = null;
    this.master = null;
    this.sfxBus = null;
    this.musicBus = null;
    this.noise = null;
    this.padGain = null;
    this.padOscA = null;
    this.padOscB = null;
    this.padFilter = null;
    this.musicActive = false;
    this.paused = false;
    this.world = 0;
    this.musicTimer = 0;
    this.step = 0;
    this.intensity = 0;
    this.danger = 0;
    this.ready = false;
    this.muted = muted;
  }
  get isMuted() {
    return this.muted;
  }
  get available() {
    return this.ctx !== null;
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
    const ctx2 = new Ctor();
    this.ctx = ctx2;
    const compressor = ctx2.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.knee.value = 22;
    compressor.ratio.value = 7;
    compressor.attack.value = 4e-3;
    compressor.release.value = 0.22;
    compressor.connect(ctx2.destination);
    const master = ctx2.createGain();
    master.gain.value = this.muted ? 0 : 0.75;
    master.connect(compressor);
    this.master = master;
    const sfx = ctx2.createGain();
    sfx.gain.value = 0.9;
    sfx.connect(master);
    this.sfxBus = sfx;
    const music = ctx2.createGain();
    music.gain.value = this.paused ? 0.1 : 0.34;
    music.connect(master);
    this.musicBus = music;
    this.noise = this.makeNoise(ctx2);
    this.ready = true;
    if (ctx2.state === "suspended") {
      try {
        await ctx2.resume();
      } catch {
      }
    }
    if (this.musicActive) this.buildPad();
  }
  setMuted(muted) {
    this.muted = muted;
    if (!this.ctx || !this.master) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(muted ? 0 : 0.75, now, 0.04);
  }
  setPaused(paused) {
    this.paused = paused;
    if (!this.ctx || !this.musicBus) return;
    const target = paused ? 0.08 : 0.34;
    this.musicBus.gain.setTargetAtTime(target, this.ctx.currentTime, 0.12);
  }
  setIntensity(level) {
    this.intensity = clamp(level, 0, 2);
  }
  setDanger(level) {
    const next = clamp(level, 0, 1);
    if (Math.abs(next - this.danger) < 0.02) return;
    this.danger = next;
    if (!this.ctx || !this.padFilter) return;
    const root = this.padRoot();
    this.padFilter.frequency.setTargetAtTime(
      (240 + root * 3) * (1 - this.danger * 0.45),
      this.ctx.currentTime,
      0.25
    );
  }
  setWorld(world) {
    this.world = world;
    if (!this.ctx || !this.padFilter) return;
    const root = this.padRoot();
    const now = this.ctx.currentTime;
    this.padFilter.frequency.setTargetAtTime(240 + root * 3, now, 0.5);
    this.padOscA?.frequency.setTargetAtTime(root, now, 0.5);
    this.padOscB?.frequency.setTargetAtTime(root * 1.5, now, 0.5);
  }
  startMusic(world) {
    this.world = world;
    this.musicActive = true;
    this.musicTimer = 0;
    this.step = 0;
    if (this.ctx) this.buildPad();
    if (!this.ctx) void this.ensure();
  }
  stopMusic() {
    this.musicActive = false;
    if (!this.ctx || !this.padGain) return;
    const now = this.ctx.currentTime;
    this.padGain.gain.setTargetAtTime(1e-4, now, 0.3);
    const oldA = this.padOscA;
    const oldB = this.padOscB;
    this.padOscA = null;
    this.padOscB = null;
    this.padGain = null;
    this.padFilter = null;
    window.setTimeout(() => {
      oldA?.stop();
      oldB?.stop();
    }, 900);
  }
  update(dt) {
    if (!this.ctx || !this.musicActive || this.paused) return;
    this.musicTimer -= dt;
    if (this.musicTimer > 0) return;
    const base = this.intensity > 1 ? 0.19 : this.intensity > 0 ? 0.23 : 0.27;
    this.musicTimer = base * (1 + this.danger * 0.8);
    this.step += 1;
    const root = this.padRoot();
    const scale = [0, 3, 5, 7, 10, 12, 15, 19];
    const semitone = scale[(this.step * 3 + this.step % 5) % scale.length];
    const freq = root * 4 * 2 ** (semitone / 12);
    this.tone(freq, freq * 0.998, 0.22, "triangle", 0.014, void 0, "music");
    if (this.step % 4 === 0) {
      this.tone(freq * 0.5, freq * 0.5, 0.4, "sine", 0.012, void 0, "music");
    }
    if (this.step % 2 === 1) {
      this.noiseBurst(0.045, 45e-4, "highpass", 5200, 3400, 1.4, void 0, "music");
    }
    if (this.intensity > 0) {
      if (this.step % 2 === 0) {
        this.tone(110, 42, 0.16, "sine", 0.05 + this.intensity * 0.02, void 0, "music");
      }
      if (this.step % 4 === 2) {
        this.noiseBurst(0.1, 0.02 + this.intensity * 0.01, "bandpass", 1900, 900, 0.8, void 0, "music");
      }
    }
    if (this.intensity > 1 && this.step % 2 === 1) {
      this.noiseBurst(0.03, 0.012, "highpass", 7e3, 5200, 1.2, void 0, "music");
    }
  }
  playUi() {
    this.tone(440, 620, 0.07, "triangle", 0.045);
  }
  playPerfect() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(880, 1320, 0.1, "sine", 0.05, now);
    this.tone(1760, 2200, 0.07, "triangle", 0.025, now + 0.02);
  }
  playPhase2() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(160, 420, 0.5, "sawtooth", 0.075, now);
    this.tone(240, 640, 0.35, "triangle", 0.05, now + 0.08);
    this.noiseBurst(0.4, 0.09, "bandpass", 400, 2400, 0.9, now);
  }
  playOverheat(active) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (active) {
      [392, 523.25, 659.25, 880].forEach((freq, index) => {
        this.tone(freq, freq * 1.02, 0.35, "sawtooth", 0.045, now + index * 0.045);
      });
    } else {
      this.tone(440, 196, 0.35, "triangle", 0.04, now);
    }
  }
  playLaunch() {
    this.tone(220, 620, 0.14, "triangle", 0.09);
    this.tone(880, 1320, 0.08, "sine", 0.025, void 0);
  }
  playPaddle() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(180, 300, 0.09, "triangle", 0.11, now);
    this.tone(620, 820, 0.06, "sine", 0.035, now);
    this.noiseBurst(0.04, 0.03, "lowpass", 900, 500, 0.7);
  }
  playWall() {
    this.tone(320, 240, 0.05, "triangle", 0.035);
  }
  playBrick(combo, hp, kind) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const base = kind === "gold" ? 180 : 340 + clamp(combo, 0, 12) * 22;
    this.tone(base, base * 0.6, 0.07, kind === "gold" ? "sine" : "triangle", kind === "gold" ? 0.075 : 0.08, now);
    if (hp > 0 && kind !== "gold") {
      this.noiseBurst(0.05, 0.035, "bandpass", 1800, 850, 1.3);
    }
  }
  playDestroy(kind, combo) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const base = 440 + clamp(combo, 0, 10) * 30;
    if (kind === "bomb") {
      this.playExplosion();
      return;
    }
    this.tone(base, base * (kind === "split" ? 1.9 : 1.2), 0.12, "triangle", 0.085, now);
    this.tone(base * 2, base * 2.4, 0.08, "sine", 0.03, now);
    this.noiseBurst(0.15, 0.06, "bandpass", 2200, 650, 0.8, now);
  }
  playExplosion() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(110, 32, 0.7, "sine", 0.34, now);
    this.tone(70, 24, 0.9, "triangle", 0.18, now);
    this.noiseBurst(0.65, 0.28, "lowpass", 1500, 110, 0.6, now);
    this.noiseBurst(0.25, 0.14, "highpass", 2600, 700, 0.8, now);
  }
  playPowerup(kind) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const base = kind === "life" ? 523.25 : {
      expand: 392,
      laser: 659.25,
      magnet: 349.23,
      slow: 293.66,
      multi: 440,
      fire: 587.33,
      shield: 493.88,
      life: 523.25
    }[kind];
    [0, 4, 7, 12].forEach((semi, index) => {
      const freq = base * 2 ** (semi / 12);
      this.tone(freq, freq, 0.3, "triangle", 0.055, now + index * 0.06);
      this.tone(freq * 2, freq * 2, 0.16, "sine", 0.018, now + index * 0.06);
    });
    if (kind === "life") this.playExtraLife();
  }
  playDrop() {
    this.tone(880, 660, 0.1, "sine", 0.025);
  }
  playLaser() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(1400, 320, 0.12, "sawtooth", 0.035, now);
    this.tone(900, 2400, 0.07, "sine", 0.02, now);
  }
  playBossHit() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(140, 70, 0.16, "square", 0.07, now);
    this.noiseBurst(0.12, 0.08, "bandpass", 900, 300, 1.1, now);
  }
  playBossPhase() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(80, 180, 0.5, "sawtooth", 0.12, now);
    this.tone(160, 320, 0.4, "triangle", 0.06, now + 0.05);
    this.noiseBurst(0.3, 0.15, "bandpass", 300, 1800, 1.1, now);
  }
  playBossDie() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.playExplosion();
    [0, 4, 7, 12, 16, 19].forEach((semi, index) => {
      const freq = 196 * 2 ** (semi / 12);
      this.tone(freq, freq, 0.6, "triangle", 0.08, now + 0.25 + index * 0.08);
    });
  }
  playOrb() {
    this.tone(160, 90, 0.2, "sawtooth", 0.045);
  }
  playShield() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(240, 720, 0.25, "sine", 0.08, now);
    this.noiseBurst(0.2, 0.06, "highpass", 1200, 4200, 0.9, now);
  }
  playLoseLife() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [392, 329.63, 261.63, 196].forEach((freq, index) => {
      this.tone(freq, freq * 0.96, 0.32, "triangle", 0.075, now + index * 0.11);
    });
    this.tone(180, 40, 0.5, "sine", 0.12, now);
  }
  playExtraLife() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, index) => {
      this.tone(freq, freq, 0.28, "triangle", 0.05, now + index * 0.07);
    });
  }
  playLevelClear() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [392, 523.25, 659.25, 783.99, 1046.5].forEach((freq, index) => {
      this.tone(freq, freq, 0.5, "triangle", 0.075, now + index * 0.1);
      this.tone(freq * 2, freq * 2, 0.22, "sine", 0.02, now + index * 0.1);
    });
    this.tone(98, 98, 0.7, "sine", 0.09, now);
  }
  playGameOver() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [293.66, 261.63, 220, 196, 146.83].forEach((freq, index) => {
      this.tone(freq, freq * 0.98, 0.5, "triangle", 0.07, now + index * 0.16);
    });
    this.tone(70, 40, 1.2, "sine", 0.12, now);
  }
  playVictory() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    [261.63, 329.63, 392, 523.25, 659.25, 783.99, 1046.5].forEach((freq, index) => {
      this.tone(freq, freq, 0.7, "triangle", 0.07, now + index * 0.12);
      this.tone(freq * 1.5, freq * 1.5, 0.5, "sine", 0.025, now + index * 0.12);
    });
    this.tone(98, 98, 1.5, "sine", 0.1, now);
  }
  playCombo(combo) {
    const freq = 440 * 2 ** (Math.min(combo, 12) / 12);
    this.tone(freq, freq * 1.05, 0.1, "sine", 0.04);
  }
  padRoot() {
    return [55, 65.41, 49][this.world] ?? 55;
  }
  buildPad() {
    if (!this.ctx || !this.musicBus || this.padGain) return;
    const ctx2 = this.ctx;
    const now = ctx2.currentTime;
    const root = this.padRoot();
    const filter = ctx2.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 240 + root * 3;
    filter.Q.value = 0.7;
    const gain = ctx2.createGain();
    gain.gain.value = 1e-4;
    gain.connect(filter).connect(this.musicBus);
    const oscA = ctx2.createOscillator();
    oscA.type = "sine";
    oscA.frequency.value = root;
    oscA.connect(gain);
    const oscB = ctx2.createOscillator();
    oscB.type = "triangle";
    oscB.frequency.value = root * 1.5;
    oscB.detune.value = 4;
    const gainB = ctx2.createGain();
    gainB.gain.value = 0.5;
    oscB.connect(gainB).connect(gain);
    oscA.start(now);
    oscB.start(now);
    gain.gain.setTargetAtTime(0.024, now, 0.6);
    this.padFilter = filter;
    this.padGain = gain;
    this.padOscA = oscA;
    this.padOscB = oscB;
  }
  makeNoise(ctx2) {
    const length = Math.floor(ctx2.sampleRate * 1.5);
    const buffer = ctx2.createBuffer(1, length, ctx2.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }
  tone(startFreq, endFreq, duration, type, gainValue, when, bus = "sfx") {
    if (!this.ctx || !this.ready) return;
    const target = bus === "music" ? this.musicBus : this.sfxBus;
    if (!target) return;
    const ctx2 = this.ctx;
    const start = when ?? ctx2.currentTime;
    const osc = ctx2.createOscillator();
    const gain = ctx2.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(1, startFreq), start);
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), start + duration);
    gain.gain.setValueAtTime(1e-4, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(2e-4, gainValue), start + 8e-3);
    gain.gain.exponentialRampToValueAtTime(1e-4, start + duration);
    osc.connect(gain).connect(target);
    osc.start(start);
    osc.stop(start + duration + 0.04);
  }
  noiseBurst(duration, gainValue, filterType, startFreq, endFreq, q, when, bus = "sfx") {
    if (!this.ctx || !this.noise || !this.ready) return;
    const target = bus === "music" ? this.musicBus : this.sfxBus;
    if (!target) return;
    const ctx2 = this.ctx;
    const start = when ?? ctx2.currentTime;
    const source = ctx2.createBufferSource();
    source.buffer = this.noise;
    source.playbackRate.value = rand(0.9, 1.1);
    const filter = ctx2.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(20, startFreq), start);
    filter.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), start + duration);
    const gain = ctx2.createGain();
    gain.gain.setValueAtTime(1e-4, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(2e-4, gainValue), start + 6e-3);
    gain.gain.exponentialRampToValueAtTime(1e-4, start + duration);
    source.connect(filter).connect(gain).connect(target);
    source.start(start);
    source.stop(start + duration + 0.04);
  }
};

// src/main.ts
var SAVE_KEY = "lowpoly-brick-breaker-v1";
var DEFAULT_SAVE = {
  unlocked: 0,
  stars: [],
  bestLevels: [],
  bestEndless: 0,
  bestEndlessWave: 1,
  bestDaily: 0,
  muted: false,
  seenHelp: false,
  difficulty: "normal",
  achievements: [],
  scores: { campaign: [], endless: [], daily: [] }
};
var ACHIEVEMENTS = [
  { id: "first-clear", name: "\u9996\u6218\u544A\u6377", test: (c) => c.cleared },
  { id: "perfect", name: "\u7CBE\u51C6\u63A7\u7403", test: (c) => c.perfects >= 10 },
  { id: "combo-6", name: "\u8FDE\u51FB\u65B0\u624B", test: (c) => c.maxCombo >= 6 },
  { id: "combo-15", name: "\u8FDE\u51FB\u5927\u5E08", test: (c) => c.maxCombo >= 15 },
  { id: "overheat", name: "\u8FC7\u70ED\u72B6\u6001", test: (c) => c.overheated },
  { id: "three-star", name: "\u5B8C\u7F8E\u901A\u5173", test: (c) => c.stars >= 3 },
  { id: "deathless", name: "\u4E00\u547D\u901A\u5173", test: (c) => c.deathless },
  { id: "portal", name: "\u65F6\u7A7A\u7A7F\u68AD", test: (c) => c.portals >= 5 },
  { id: "bomb-chain", name: "\u8FDE\u9501\u7206\u7834", test: (c) => c.bombs >= 5 },
  { id: "boss", name: "\u6838\u5FC3\u51FB\u7834", test: (c) => c.bossKilled },
  { id: "wave-10", name: "\u65E0\u5C3D\u5341\u6CE2", test: (c) => c.wave >= 10 },
  { id: "daily", name: "\u6BCF\u65E5\u6311\u6218", test: (c) => c.daily }
];
var save = { ...DEFAULT_SAVE, ...readStorage(SAVE_KEY, DEFAULT_SAVE) };
save.unlocked = clamp(save.unlocked, 0, LEVELS.length - 1);
save.stars = Array.from({ length: LEVELS.length }, (_, index) => save.stars[index] ?? 0);
save.bestLevels = Array.from({ length: LEVELS.length }, (_, index) => save.bestLevels[index] ?? 0);
var audio = new AudioEngine(Boolean(save.muted));
var $ = (selector) => document.querySelector(selector);
var canvas = document.getElementById("game-canvas");
var ctx = canvas.getContext("2d");
if (!canvas || !ctx) throw new Error("game canvas unavailable");
var game = new Game(ctx);
game.onEvent = handleGameEvent;
var screens = {
  title: $("#screen-title"),
  level: $("#screen-level"),
  help: $("#screen-help"),
  pause: $("#screen-pause"),
  clear: $("#screen-clear"),
  over: $("#screen-over"),
  victory: $("#screen-victory")
};
var POWER_INFO = {
  expand: { label: "\u52A0\u5BBD", glyph: "\u5BBD", color: "#5de8ff" },
  laser: { label: "\u6FC0\u5149", glyph: "\u6FC0", color: "#ff5d7d" },
  magnet: { label: "\u78C1\u529B", glyph: "\u78C1", color: "#ffb03a" },
  slow: { label: "\u51CF\u901F", glyph: "\u6162", color: "#8dff6a" },
  multi: { label: "\u591A\u7403", glyph: "\u5206", color: "#a78bfa" },
  fire: { label: "\u706B\u7403", glyph: "\u706B", color: "#ff7a2f" },
  shield: { label: "\u62A4\u76FE", glyph: "\u76FE", color: "#61f3ff" },
  life: { label: "\u751F\u547D", glyph: "\u547D", color: "#ffe066" }
};
var currentScreen = "title";
var helpReturn = "title";
var gameStarted = false;
var toastTimer = 0;
var bannerTimer = 0;
var keys = /* @__PURE__ */ new Set();
var fireHeld = false;
var last = performance.now();
var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
var difficulty = save.difficulty;
var leaderTab = "campaign";
var session = { perfects: 0, portals: 0, bombs: 0, overheated: false, bossKilled: false };
function resetSession() {
  session.perfects = 0;
  session.portals = 0;
  session.bombs = 0;
  session.overheated = false;
  session.bossKilled = false;
}
function dailySeed() {
  const now = /* @__PURE__ */ new Date();
  return now.getFullYear() * 1e4 + (now.getMonth() + 1) * 100 + now.getDate();
}
function checkAchievements(context) {
  for (const entry of ACHIEVEMENTS) {
    if (save.achievements.includes(entry.id)) continue;
    if (!entry.test(context)) continue;
    save.achievements.push(entry.id);
    showToast(`\u6210\u5C31\u89E3\u9501\uFF1A${entry.name}`);
    audio.playExtraLife();
  }
  persist();
}
function recordScore(kind, stage) {
  const list = save.scores[kind] ?? [];
  list.push({ score: game.score, stage, date: (/* @__PURE__ */ new Date()).toISOString().slice(0, 10) });
  list.sort((a, b) => b.score - a.score);
  save.scores[kind] = list.slice(0, 5);
}
function showScreen(name) {
  currentScreen = name;
  for (const [key, el] of Object.entries(screens)) {
    if (el) el.hidden = key !== name;
  }
}
function hideScreens() {
  currentScreen = null;
  for (const el of Object.values(screens)) {
    if (el) el.hidden = true;
  }
}
function showHud(visible) {
  const hud = $("#hud");
  if (hud) hud.hidden = !visible;
  if (!visible) {
    const powerups = $("#powerup-bar");
    if (powerups) powerups.hidden = true;
    const skills = $("#skill-bar");
    if (skills) skills.hidden = true;
    const danger = $("#danger-badge");
    if (danger) danger.hidden = true;
  }
}
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
  canvas.height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
function worldTransform() {
  const scale = Math.min(canvas.clientWidth / game.W, canvas.clientHeight / game.H);
  return {
    scale,
    ox: (canvas.clientWidth - game.W * scale) / 2,
    oy: (canvas.clientHeight - game.H * scale) / 2
  };
}
function paintBackdrop(theme) {
  const gradient = ctx.createLinearGradient(0, 0, 0, canvas.clientHeight);
  gradient.addColorStop(0, theme.skyTop);
  gradient.addColorStop(1, theme.skyBottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  ctx.save();
  ctx.globalAlpha = 0.14;
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  for (let x = 0; x < canvas.clientWidth; x += 56) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvas.clientHeight);
    ctx.stroke();
  }
  for (let y = 0; y < canvas.clientHeight; y += 56) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.clientWidth, y);
    ctx.stroke();
  }
  ctx.restore();
}
function renderGameFrame() {
  const { scale, ox, oy } = worldTransform();
  paintBackdrop(game.theme);
  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(scale, scale);
  if (!reduceMotion && game.shake > 0) {
    const power = game.shake * 14;
    ctx.translate((Math.random() * 2 - 1) * power, (Math.random() * 2 - 1) * power);
  }
  renderGame(ctx, game);
  ctx.restore();
}
function renderAttractFrame(time) {
  const { scale, ox, oy } = worldTransform();
  paintBackdrop(WORLD_THEMES[0] ?? game.theme);
  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(scale, scale);
  renderAttract(ctx, game.W, game.H, time);
  ctx.restore();
}
function loop(now) {
  const dt = Math.min((now - last) / 1e3, 0.05);
  last = now;
  if (gameStarted) {
    const dir = (keys.has("right") ? 1 : 0) - (keys.has("left") ? 1 : 0);
    if (dir !== 0 && !game.paused && currentScreen === null) {
      game.movePaddle(dir, dt * (keys.has("slow") ? 0.45 : 1));
    }
    if (fireHeld && !game.paused && currentScreen === null && game.phase === "playing") {
      game.fireLaser();
    }
    game.update(dt);
    audio.update(dt);
    renderGameFrame();
    updateHud();
  } else {
    renderAttractFrame(now / 1e3);
  }
  requestAnimationFrame(loop);
}
function updateHud() {
  const hud = game.getHud();
  const score = $("#hud-score");
  if (score) score.textContent = formatScore(hud.score);
  const level = $("#hud-level");
  if (level) {
    const stage = hud.stageLabel ? ` \xB7 ${hud.stageLabel}` : "";
    level.textContent = hud.mode === "endless" || hud.mode === "daily" ? `${hud.mode === "daily" ? "\u6BCF\u65E5\u6311\u6218" : "\u65E0\u5C3D\u56DE\u5ECA"} \xB7 \u7B2C ${hud.wave} \u6CE2` : `${WORLD_THEMES[game.level.world]?.name ?? ""} \xB7 ${hud.levelName}${stage}`;
  }
  const bestValue = hud.mode === "endless" ? save.bestEndless : (save.bestLevels[game.levelIndex] ?? 0) + game.levelScoreStart;
  const best = $("#hud-best");
  if (best) best.textContent = formatScore(bestValue);
  const combo = $("#hud-combo");
  if (combo) {
    combo.hidden = hud.combo < 2;
    const count = combo.querySelector("b");
    if (count) count.textContent = String(hud.combo);
  }
  const lives = $("#hud-lives");
  if (lives) {
    const count = Math.max(0, hud.lives);
    if (lives.dataset.count !== String(count)) {
      lives.dataset.count = String(count);
      lives.innerHTML = "";
      for (let i = 0; i < count; i += 1) {
        const icon = document.createElement("span");
        icon.textContent = "\u2665";
        icon.setAttribute("aria-hidden", "true");
        lives.append(icon);
      }
      lives.setAttribute("aria-label", `\u5269\u4F59 ${count} \u6761\u751F\u547D`);
    }
  }
  const bossWrap = $("#hud-boss-wrap");
  const bossFill = $("#hud-boss-fill");
  if (bossWrap && bossFill) {
    bossWrap.hidden = hud.bossHp == null;
    if (hud.bossHp != null) {
      const pct = clamp(hud.bossHp / Math.max(1, hud.bossMaxHp ?? 1) * 100, 0, 100);
      bossFill.style.width = `${pct}%`;
    }
  }
  const bar = $("#powerup-bar");
  if (bar) {
    const entries = Object.entries(hud.powerups);
    const signature = entries.map(([kind, left]) => `${kind}:${Math.ceil(left)}`).join("|") + (hud.shield > 0 ? `|shield:${hud.shield}` : "");
    if (bar.dataset.signature !== signature) {
      bar.dataset.signature = signature;
      bar.innerHTML = "";
      for (const [kind, left] of entries) {
        const info = POWER_INFO[kind];
        if (!info) continue;
        const chip = document.createElement("span");
        chip.className = "power-chip";
        chip.style.setProperty("--c", info.color);
        chip.innerHTML = `<i>${info.glyph}</i>${info.label}<b>${Math.ceil(left)}s</b>`;
        bar.append(chip);
      }
      if (hud.shield > 0) {
        const chip = document.createElement("span");
        chip.className = "power-chip";
        chip.style.setProperty("--c", POWER_INFO.shield.color);
        chip.innerHTML = `<i>\u76FE</i>\u62A4\u76FE<b>\xD7${hud.shield}</b>`;
        bar.append(chip);
      }
      bar.hidden = signature.length === 0;
    }
  }
  const dangerBadge = $("#danger-badge");
  if (dangerBadge) {
    dangerBadge.hidden = hud.danger < 0.12;
    const value = dangerBadge.querySelector("b");
    if (value) value.textContent = `\xD7${hud.timeScale.toFixed(2)}`;
  }
  const overheat = $("#overheat-badge");
  if (overheat) overheat.hidden = !hud.overheat;
  const skillBar = $("#skill-bar");
  if (skillBar) {
    const signature = hud.inventory.join("|");
    if (skillBar.dataset.signature !== signature) {
      skillBar.dataset.signature = signature;
      const slots = skillBar.querySelectorAll(".skill-slot");
      slots.forEach((slot, index) => {
        const kind = hud.inventory[index];
        const label = slot.querySelector("span");
        slot.classList.toggle("is-empty", !kind);
        slot.disabled = !kind;
        if (label) {
          label.textContent = kind ? POWER_INFO[kind]?.glyph ?? "?" : "\xB7";
        }
        if (kind) slot.style.setProperty("--c", POWER_INFO[kind]?.color ?? "#fff");
        slot.setAttribute("aria-label", kind ? `${POWER_INFO[kind]?.label ?? "\u6280\u80FD"}\uFF0C\u6309 ${index + 1} \u91CA\u653E` : "\u7A7A\u6280\u80FD\u69FD");
      });
      skillBar.hidden = hud.inventory.length === 0;
    }
  }
  audio.setIntensity(hud.bossHp != null ? 2 : hud.overheat ? 2 : hud.combo >= 4 ? 1 : 0);
  audio.setDanger(hud.danger);
  const pauseScore = $("#pause-score");
  if (pauseScore) pauseScore.textContent = formatScore(hud.score);
}
function updateSoundUi() {
  const muted = audio.isMuted;
  for (const id of ["btn-mute"]) {
    const button = $(`#${id}`);
    if (!button) continue;
    button.classList.toggle("is-muted", muted);
    button.setAttribute("aria-pressed", String(!muted));
    button.setAttribute("aria-label", muted ? "\u6253\u5F00\u97F3\u6548" : "\u5173\u95ED\u97F3\u6548");
  }
  for (const id of ["btn-sound-title", "btn-pause-sound"]) {
    const button = $(`#${id}`);
    if (!button) continue;
    button.textContent = muted ? "\u97F3\u6548\uFF1A\u5173" : "\u97F3\u6548\uFF1A\u5F00";
    button.setAttribute("aria-pressed", String(!muted));
  }
}
function updateTitle() {
  const stars = save.stars.reduce((sum, value) => sum + (value ?? 0), 0);
  const progress = $("#title-progress");
  if (progress) progress.textContent = `${stars} / ${LEVELS.length * 3} \u661F`;
  const note = $("#title-campaign-note");
  if (note) {
    if (save.unlocked >= LEVELS.length - 1 && (save.stars[LEVELS.length - 1] ?? 0) > 0) {
      note.textContent = "\u5168\u90E8\u5173\u5361\u5DF2\u901A\u5173";
    } else if (save.unlocked > 0) {
      note.textContent = `\u5DF2\u89E3\u9501 ${save.unlocked + 1} / ${LEVELS.length} \u5173`;
    } else {
      note.textContent = "\u4ECE\u7B2C\u4E00\u5173\u5F00\u59CB";
    }
  }
  const endlessBest = $("#title-endless-best");
  if (endlessBest) endlessBest.textContent = formatScore(save.bestEndless);
  const dailyBest = $("#title-daily-best");
  if (dailyBest) dailyBest.textContent = formatScore(save.bestDaily);
  const achievements = $("#title-achievements");
  if (achievements) achievements.textContent = `${save.achievements.length} / ${ACHIEVEMENTS.length}`;
  document.querySelectorAll(".diff-btn").forEach((button) => {
    const active = button.dataset.difficulty === difficulty;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}
function renderLeaderboard() {
  const box = $("#help-leaderboard");
  if (!box) return;
  box.innerHTML = "";
  const tabs = document.createElement("div");
  tabs.className = "leader-tabs";
  const tabsDef = [
    ["campaign", "\u95EF\u5173"],
    ["endless", "\u65E0\u5C3D"],
    ["daily", "\u6BCF\u65E5"]
  ];
  for (const [key, label] of tabsDef) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.textContent = label;
    tab.classList.toggle("is-active", leaderTab === key);
    tab.addEventListener("click", () => {
      leaderTab = key;
      renderLeaderboard();
    });
    tabs.append(tab);
  }
  box.append(tabs);
  const list = save.scores[leaderTab] ?? [];
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "leader-row";
    empty.innerHTML = "<span>\u8FD8\u6CA1\u6709\u8BB0\u5F55</span><b>\u2014</b>";
    box.append(empty);
    return;
  }
  list.forEach((entry, index) => {
    const row = document.createElement("div");
    row.className = "leader-row";
    row.innerHTML = `<span>${String(index + 1).padStart(2, "0")} \xB7 ${leaderTab === "campaign" ? `\u7B2C ${entry.stage + 1} \u5173` : `\u7B2C ${entry.stage} \u6CE2`}</span><b>${formatScore(entry.score)}</b>`;
    box.append(row);
  });
}
function renderAchievements() {
  const box = $("#help-achievements");
  if (!box) return;
  box.innerHTML = "";
  for (const entry of ACHIEVEMENTS) {
    const chip = document.createElement("span");
    chip.className = "achievement-chip";
    if (save.achievements.includes(entry.id)) chip.classList.add("is-earned");
    chip.textContent = save.achievements.includes(entry.id) ? entry.name : "\u672A\u89E3\u9501";
    box.append(chip);
  }
}
function persist() {
  save.muted = audio.isMuted;
  writeStorage(SAVE_KEY, save);
}
function showToast(message) {
  const toast = $("#toast");
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  toast.style.animation = "none";
  void toast.offsetWidth;
  toast.style.animation = "";
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 2200);
}
function showBanner(kicker, name) {
  const banner = $("#level-banner");
  const world = $("#banner-world");
  const title = $("#banner-name");
  if (!banner || !world || !title) return;
  world.textContent = kicker;
  title.textContent = name;
  banner.hidden = false;
  banner.style.animation = "none";
  void banner.offsetWidth;
  banner.style.animation = "";
  window.clearTimeout(bannerTimer);
  bannerTimer = window.setTimeout(() => {
    banner.hidden = true;
  }, 2600);
}
function buildLevelSelect() {
  const grid = $("#level-grid");
  if (!grid) return;
  grid.innerHTML = "";
  LEVELS.forEach((level, index) => {
    const unlocked = index <= save.unlocked;
    const stars = save.stars[index] ?? 0;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "level-card";
    if (level.boss || level.stages?.some((stage) => stage.boss)) button.classList.add("is-boss");
    if (!unlocked) button.classList.add("is-locked");
    button.disabled = !unlocked;
    button.innerHTML = `
      <span class="level-num">${String(index + 1).padStart(2, "0")}</span>
      <span class="level-name">${level.name}</span>
      <span class="level-stars">${"\u2605".repeat(stars)}${"\u2606".repeat(3 - stars)}</span>
    `;
    if (unlocked) {
      button.addEventListener("click", () => startCampaign(index));
    }
    grid.append(button);
  });
}
function startCampaign(index) {
  resetSession();
  game.startCampaign(index, difficulty);
  game.setPaused(false);
  gameStarted = true;
  hideScreens();
  showHud(true);
  const theme = WORLD_THEMES[game.level.world] ?? WORLD_THEMES[0];
  const stage = game.stageLabel ? ` \xB7 ${game.stageLabel}` : "";
  showBanner(`${theme.name} \xB7 ${theme.en}`, `${String(index + 1).padStart(2, "0")} ${game.level.name}${stage}`);
  audio.ensure().then(() => {
    audio.setWorld(game.level.world);
    audio.startMusic(game.level.world);
  });
  audio.setPaused(false);
  updateHud();
  canvas.focus();
}
function startEndless() {
  resetSession();
  game.startEndless(20261205, difficulty);
  game.setPaused(false);
  gameStarted = true;
  hideScreens();
  showHud(true);
  showBanner("\u65E0\u5C3D\u56DE\u5ECA \xB7 ENDLESS", `\u7B2C ${game.wave} \u6CE2`);
  audio.ensure().then(() => {
    audio.setWorld(game.level.world);
    audio.startMusic(game.level.world);
  });
  audio.setPaused(false);
  updateHud();
  canvas.focus();
}
function startDaily() {
  resetSession();
  game.startDaily(dailySeed(), difficulty);
  game.setPaused(false);
  gameStarted = true;
  hideScreens();
  showHud(true);
  showBanner("\u6BCF\u65E5\u6311\u6218 \xB7 DAILY", `${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)} \u56FA\u5B9A\u79CD\u5B50`);
  audio.ensure().then(() => {
    audio.setWorld(game.level.world);
    audio.startMusic(game.level.world);
  });
  audio.setPaused(false);
  updateHud();
  canvas.focus();
}
function startLevelSelect() {
  gameStarted = false;
  game.setPaused(false);
  audio.stopMusic();
  showHud(false);
  buildLevelSelect();
  updateTitle();
  showScreen("level");
}
function returnToTitle() {
  gameStarted = false;
  game.setPaused(false);
  audio.stopMusic();
  showHud(false);
  hideScreens();
  updateTitle();
  showScreen("title");
  window.clearTimeout(bannerTimer);
  const banner = $("#level-banner");
  if (banner) banner.hidden = true;
}
function onLevelClear() {
  const stars = game.getStars();
  const index = game.levelIndex;
  const levelScore = Math.max(0, game.score - game.levelScoreStart);
  const oldBest = save.bestLevels[index] ?? 0;
  const isRecord = game.mode === "campaign" && levelScore > oldBest;
  if (game.mode === "campaign") {
    save.bestLevels[index] = Math.max(oldBest, levelScore);
    save.stars[index] = Math.max(save.stars[index] ?? 0, stars);
    save.unlocked = Math.max(save.unlocked, Math.min(LEVELS.length - 1, index + 1));
  } else if (game.mode === "endless") {
    save.bestEndless = Math.max(save.bestEndless, game.score);
    save.bestEndlessWave = Math.max(save.bestEndlessWave, game.wave);
  } else {
    save.bestDaily = Math.max(save.bestDaily, game.score);
  }
  const scoreKind = game.mode === "campaign" ? "campaign" : game.mode === "daily" ? "daily" : "endless";
  recordScore(scoreKind, game.mode === "campaign" ? index : game.wave);
  checkAchievements({
    cleared: game.mode === "campaign",
    perfects: session.perfects,
    maxCombo: game.maxCombo,
    overheated: session.overheated,
    stars,
    deathless: game.levelLivesLost === 0,
    portals: session.portals,
    bombs: session.bombs,
    bossKilled: session.bossKilled,
    wave: game.wave,
    daily: game.mode === "daily"
  });
  persist();
  audio.playLevelClear();
  const screen = screens.clear;
  if (!screen) return;
  const title = screen.querySelector("#clear-title");
  const name = screen.querySelector("#clear-name");
  const score = screen.querySelector("#clear-score");
  const scoreLabel = screen.querySelector("#clear-score-label");
  const record = screen.querySelector("#clear-record");
  const starsRow = screen.querySelector("#clear-stars");
  const time = screen.querySelector("#clear-time");
  const combo = screen.querySelector("#clear-combo");
  const bricks = screen.querySelector("#clear-bricks");
  const next = screen.querySelector("#btn-next");
  const retry = screen.querySelector("#btn-clear-retry");
  if (title) title.textContent = game.mode === "endless" ? "\u6CE2\u6B21\u6E05\u9664" : "\u7816\u5899\u6E05\u9664";
  if (name) {
    name.textContent = game.mode === "endless" ? game.level.hint ?? `\u7B2C ${game.wave} \u6CE2` : `\u7B2C ${String(index + 1).padStart(2, "0")} \u5173 \xB7 ${game.level.name}`;
  }
  if (score) score.textContent = formatScore(game.mode === "campaign" ? levelScore : game.score);
  if (scoreLabel) scoreLabel.textContent = game.mode === "endless" ? "\u672C\u6CE2\u603B\u5206" : "\u672C\u5173\u5F97\u5206";
  if (record) record.hidden = !isRecord;
  if (starsRow) {
    starsRow.hidden = game.mode === "endless";
    const spans = starsRow.querySelectorAll("span");
    spans.forEach((span, i) => {
      span.classList.toggle("on", i < stars);
      span.textContent = i < stars ? "\u2605" : "\u2606";
    });
  }
  if (time) time.textContent = formatTime(game.time);
  if (combo) combo.textContent = String(game.maxCombo);
  if (bricks) bricks.textContent = String(game.bricksBroken);
  if (next) {
    next.innerHTML = game.mode === "endless" ? "\u4E0B\u4E00\u6CE2 <kbd>Enter</kbd>" : index >= LEVELS.length - 1 ? "\u518D\u6B21\u6311\u6218 <kbd>Enter</kbd>" : "\u4E0B\u4E00\u5173 <kbd>Enter</kbd>";
  }
  if (retry) retry.textContent = game.mode === "endless" ? "\u91CD\u65B0\u5F00\u59CB" : "\u91CD\u73A9\u672C\u5173";
  showScreen("clear");
}
function onGameOver() {
  const oldBest = game.mode === "endless" ? save.bestEndless : save.bestLevels[game.levelIndex] ?? 0;
  const isRecord = game.mode === "endless" && game.score > oldBest;
  if (game.mode === "endless") {
    save.bestEndless = Math.max(save.bestEndless, game.score);
    save.bestEndlessWave = Math.max(save.bestEndlessWave, game.wave);
  } else if (game.mode === "daily") {
    save.bestDaily = Math.max(save.bestDaily, game.score);
  }
  const scoreKind = game.mode === "campaign" ? "campaign" : game.mode === "daily" ? "daily" : "endless";
  recordScore(scoreKind, game.mode === "campaign" ? game.levelIndex : game.wave);
  checkAchievements({
    cleared: false,
    perfects: session.perfects,
    maxCombo: game.maxCombo,
    overheated: session.overheated,
    stars: 0,
    deathless: false,
    portals: session.portals,
    bombs: session.bombs,
    bossKilled: session.bossKilled,
    wave: game.wave,
    daily: game.mode === "daily"
  });
  persist();
  audio.playGameOver();
  const screen = screens.over;
  if (!screen) return;
  const reason = screen.querySelector("#over-reason");
  const score = screen.querySelector("#over-score");
  const record = screen.querySelector("#over-record");
  const best = screen.querySelector("#over-best");
  const stage = screen.querySelector("#over-stage");
  const combo = screen.querySelector("#over-combo");
  const bricks = screen.querySelector("#over-bricks");
  if (reason) {
    reason.textContent = game.mode === "endless" ? `\u6B62\u6B65\u7B2C ${game.wave} \u6CE2` : `\u7B2C ${game.levelIndex + 1} \u5173 \xB7 \u751F\u547D\u8017\u5C3D`;
  }
  if (score) score.textContent = formatScore(game.score);
  if (record) record.hidden = !isRecord;
  if (best) best.textContent = formatScore(game.mode === "endless" ? save.bestEndless : oldBest);
  if (stage) stage.textContent = game.mode === "endless" ? `\u7B2C ${game.wave} \u6CE2` : `\u7B2C ${game.levelIndex + 1} \u5173`;
  if (combo) combo.textContent = String(game.maxCombo);
  if (bricks) bricks.textContent = String(game.bricksBroken);
  showScreen("over");
}
function onVictory() {
  const stars = game.getStars();
  save.unlocked = LEVELS.length - 1;
  save.stars[LEVELS.length - 1] = Math.max(stars, save.stars[LEVELS.length - 1] ?? 0);
  save.bestLevels[LEVELS.length - 1] = Math.max(save.bestLevels[LEVELS.length - 1] ?? 0, game.score);
  checkAchievements({
    cleared: true,
    perfects: session.perfects,
    maxCombo: game.maxCombo,
    overheated: session.overheated,
    stars,
    deathless: game.levelLivesLost === 0,
    portals: session.portals,
    bombs: session.bombs,
    bossKilled: true,
    wave: game.wave,
    daily: false
  });
  persist();
  audio.playVictory();
  const screen = screens.victory;
  if (!screen) return;
  const score = screen.querySelector("#victory-score");
  const time = screen.querySelector("#victory-time");
  const combo = screen.querySelector("#victory-combo");
  const bricks = screen.querySelector("#victory-bricks");
  if (score) score.textContent = formatScore(game.score);
  if (time) time.textContent = formatTime(game.runTime);
  if (combo) combo.textContent = String(game.maxCombo);
  if (bricks) bricks.textContent = String(game.bricksBroken);
  showScreen("victory");
}
function handleGameEvent(event) {
  switch (event.type) {
    case "paddle":
      audio.playPaddle();
      break;
    case "wall":
      audio.playWall();
      break;
    case "brick":
      audio.playBrick(Number(event.combo ?? 0), Number(event.hp ?? 0), event.kind);
      break;
    case "destroy":
      if (event.kind === "bomb") session.bombs += 1;
      audio.playDestroy(event.kind, Number(event.combo ?? 0));
      break;
    case "launch":
      audio.playLaunch();
      break;
    case "laser":
      audio.playLaser();
      break;
    case "explosion":
      audio.playExplosion();
      break;
    case "bossHit":
      audio.playBossHit();
      break;
    case "bossDie":
      session.bossKilled = true;
      audio.playBossDie();
      break;
    case "orb":
      audio.playOrb();
      break;
    case "shield":
      audio.playShield();
      showToast("\u62A4\u76FE\u62B5\u6D88\u4E86\u4E00\u6B21\u6F0F\u7403");
      break;
    case "powerup": {
      const kind = event.kind;
      audio.playPowerup(kind);
      const info = POWER_INFO[kind];
      showToast(info ? `${info.label} \xB7 \u5DF2\u751F\u6548` : "\u80F6\u56CA\u5DF2\u751F\u6548");
      break;
    }
    case "extraLife":
      audio.playExtraLife();
      showToast("\u989D\u5916\u751F\u547D +1");
      break;
    case "perfect":
      session.perfects += 1;
      audio.playPerfect();
      break;
    case "portal":
      session.portals += 1;
      audio.playUi();
      break;
    case "combo":
      audio.playCombo(Number(event.combo ?? 0));
      break;
    case "stage": {
      const index = Number(event.index ?? 0);
      const total = Number(event.total ?? 1);
      audio.playPhase2();
      showBanner("\u9636\u6BB5\u63A8\u8FDB", `${index + 1} / ${total} \xB7 ${String(event.label ?? "")}`);
      showToast(`\u8FDB\u5165\u9636\u6BB5 ${index + 1} / ${total}\uFF1A${String(event.label ?? "")}`);
      updateHud();
      break;
    }
    case "overheat": {
      const active = Boolean(event.active);
      session.overheated = session.overheated || active;
      audio.playOverheat(active);
      showToast(active ? "\u8FC7\u70ED\uFF01\u53CC\u500D\u5F97\u5206" : "\u8FDE\u51FB\u4E2D\u65AD");
      break;
    }
    case "phase2":
      audio.playPhase2();
      showBanner("\u5173\u5361\u53D8\u5316", String(event.label ?? "\u7B2C\u4E8C\u9636\u6BB5"));
      break;
    case "bossPhase":
      audio.playBossPhase();
      showToast(`\u6838\u5FC3\u8FDB\u5165\u7B2C ${Number(event.phase) + 1} \u9636\u6BB5`);
      break;
    case "stored": {
      const kind = event.kind;
      audio.playUi();
      showToast(`${POWER_INFO[kind]?.label ?? "\u80F6\u56CA"} \u5DF2\u5B58\u5165\u6280\u80FD\u69FD`);
      break;
    }
    case "loseLife":
      audio.playLoseLife();
      showToast(Number(event.lives) > 0 ? `\u8FD8\u5269 ${event.lives} \u6761\u547D` : "\u6700\u540E\u4E00\u6761\u547D\u4E5F\u6F0F\u6389\u4E86");
      break;
    case "levelClear":
      onLevelClear();
      break;
    case "gameOver":
      onGameOver();
      break;
    case "victory":
      onVictory();
      break;
  }
  updateSoundUi();
}
function nextStage() {
  if (game.mode === "campaign") {
    if (game.levelIndex >= LEVELS.length - 1) {
      restartGame();
      return;
    }
    game.nextLevel();
    const theme = WORLD_THEMES[game.level.world] ?? WORLD_THEMES[0];
    const stage = game.stageLabel ? ` \xB7 ${game.stageLabel}` : "";
    showBanner(`${theme.name} \xB7 ${theme.en}`, `${String(game.levelIndex + 1).padStart(2, "0")} ${game.level.name}${stage}`);
    audio.setWorld(game.level.world);
  } else {
    game.nextWave();
    showBanner("\u65E0\u5C3D\u56DE\u5ECA \xB7 ENDLESS", `\u7B2C ${game.wave} \u6CE2`);
    audio.setWorld(game.level.world);
  }
  gameStarted = true;
  hideScreens();
  showHud(true);
  updateHud();
}
function restartGame() {
  resetSession();
  game.restart();
  game.setPaused(false);
  gameStarted = true;
  hideScreens();
  showHud(true);
  const theme = WORLD_THEMES[game.level.world] ?? WORLD_THEMES[0];
  const stage = game.stageLabel ? ` \xB7 ${game.stageLabel}` : "";
  showBanner(
    game.mode === "endless" ? "\u65E0\u5C3D\u56DE\u5ECA \xB7 ENDLESS" : `${theme.name} \xB7 ${theme.en}`,
    game.mode === "endless" ? `\u7B2C ${game.wave} \u6CE2` : `${String(game.levelIndex + 1).padStart(2, "0")} ${game.level.name}${stage}`
  );
  audio.ensure().then(() => {
    audio.setWorld(game.level.world);
    audio.startMusic(game.level.world);
  });
  audio.setPaused(false);
  updateHud();
  canvas.focus();
}
function pauseGame() {
  if (!gameStarted || currentScreen !== null) return;
  game.setPaused(true);
  audio.setPaused(true);
  const level = $("#pause-level");
  const score = $("#pause-score");
  if (level) level.textContent = game.mode === "endless" ? `\u65E0\u5C3D\u56DE\u5ECA \xB7 \u7B2C ${game.wave} \u6CE2` : `${game.level.name}`;
  if (score) score.textContent = formatScore(game.score);
  showScreen("pause");
}
function resumeGame() {
  game.setPaused(false);
  audio.setPaused(false);
  hideScreens();
  canvas.focus();
}
function togglePause() {
  if (currentScreen === "pause") {
    resumeGame();
  } else if (currentScreen === null) {
    pauseGame();
  }
}
function openHelp(returnTo) {
  helpReturn = returnTo;
  if (gameStarted && currentScreen === null) {
    game.setPaused(true);
    audio.setPaused(true);
  }
  renderLeaderboard();
  renderAchievements();
  showScreen("help");
}
function closeHelp() {
  showScreen(helpReturn);
  if (helpReturn === "title" || helpReturn === "level") {
    gameStarted = false;
  }
}
function toggleSound() {
  audio.setMuted(!audio.isMuted);
  persist();
  updateSoundUi();
}
function exitGame() {
  if (window.parent !== window) {
    window.parent.postMessage({ type: "lowpoly:exit" }, "*");
  } else {
    showToast("\u8BF7\u4ECE\u6E38\u620F\u5385\u8FDB\u5165\uFF0C\u4F7F\u7528\u6E38\u620F\u5385\u9876\u680F\u8FD4\u56DE");
  }
}
function launchOrFire() {
  if (!gameStarted || currentScreen !== null) return;
  const hasStuckBall = game.balls.some((ball) => ball.stuck);
  if (game.phase === "ready" || hasStuckBall) {
    game.launch();
    return;
  }
  if (game.phase === "playing" && (game.getHud().powerups.laser ?? 0) > 0) {
    game.fireLaser();
  }
}
$("#btn-campaign")?.addEventListener("click", () => {
  audio.playUi();
  startLevelSelect();
});
$("#btn-endless")?.addEventListener("click", () => {
  audio.playUi();
  startEndless();
});
$("#btn-daily")?.addEventListener("click", () => {
  audio.playUi();
  startDaily();
});
document.querySelectorAll(".diff-btn").forEach((button) => {
  button.addEventListener("click", () => {
    const chosen = button.dataset.difficulty;
    if (!chosen) return;
    difficulty = chosen;
    save.difficulty = difficulty;
    persist();
    updateTitle();
    audio.playUi();
  });
});
document.querySelectorAll(".skill-slot").forEach((slot) => {
  slot.addEventListener("click", () => {
    if (!gameStarted || currentScreen !== null) return;
    const index = Number(slot.dataset.slot ?? "0");
    game.useSlot(index);
    updateHud();
  });
});
$("#btn-help")?.addEventListener("click", () => openHelp("title"));
$("#btn-level-help")?.addEventListener("click", () => openHelp("level"));
$("#btn-pause-help")?.addEventListener("click", () => openHelp("pause"));
$("#btn-help-back")?.addEventListener("click", () => closeHelp());
$("#btn-back")?.addEventListener("click", () => {
  audio.playUi();
  returnToTitle();
});
$("#btn-pause")?.addEventListener("click", () => togglePause());
$("#btn-resume")?.addEventListener("click", () => resumeGame());
$("#btn-restart-pause")?.addEventListener("click", () => restartGame());
$("#btn-clear-retry")?.addEventListener("click", () => restartGame());
$("#btn-retry")?.addEventListener("click", () => restartGame());
$("#btn-victory-again")?.addEventListener("click", () => restartGame());
$("#btn-next")?.addEventListener("click", () => nextStage());
$("#btn-clear-levels")?.addEventListener("click", () => startLevelSelect());
$("#btn-over-levels")?.addEventListener("click", () => startLevelSelect());
$("#btn-victory-levels")?.addEventListener("click", () => startLevelSelect());
$("#btn-clear-menu")?.addEventListener("click", () => returnToTitle());
$("#btn-over-menu")?.addEventListener("click", () => returnToTitle());
$("#btn-victory-menu")?.addEventListener("click", () => returnToTitle());
$("#btn-mute")?.addEventListener("click", () => toggleSound());
$("#btn-sound-title")?.addEventListener("click", () => toggleSound());
$("#btn-pause-sound")?.addEventListener("click", () => toggleSound());
$("#btn-pause-levels")?.addEventListener("click", () => startLevelSelect());
$("#btn-exit")?.addEventListener("click", () => exitGame());
$("#btn-pause-exit")?.addEventListener("click", () => exitGame());
canvas.addEventListener("pointermove", (event) => {
  if (!gameStarted || game.paused || currentScreen !== null) return;
  const rect = canvas.getBoundingClientRect();
  const { scale, ox } = worldTransform();
  const x = (event.clientX - rect.left - ox) / scale;
  game.setPaddle(x);
});
canvas.addEventListener("pointerdown", (event) => {
  if (!gameStarted || currentScreen !== null) return;
  audio.ensure();
  event.preventDefault();
  fireHeld = true;
  launchOrFire();
});
window.addEventListener("pointerup", () => {
  fireHeld = false;
});
window.addEventListener("pointercancel", () => {
  fireHeld = false;
});
window.addEventListener("keydown", (event) => {
  const key = event.key;
  if (key === "Escape" || key === "p" || key === "P") {
    event.preventDefault();
    if (currentScreen === "help") {
      closeHelp();
      return;
    }
    if (currentScreen === "level") {
      returnToTitle();
      return;
    }
    if (currentScreen === "pause") {
      resumeGame();
      return;
    }
    if (currentScreen === null) pauseGame();
    return;
  }
  if (!gameStarted) return;
  if (currentScreen === null && (key === "1" || key === "2" || key === "3")) {
    event.preventDefault();
    game.useSlot(Number(key) - 1);
    updateHud();
    return;
  }
  if (event.code === "ArrowLeft" || key === "a" || key === "A") {
    event.preventDefault();
    keys.add("left");
  } else if (event.code === "ArrowRight" || key === "d" || key === "D") {
    event.preventDefault();
    keys.add("right");
  } else if (key === "Shift") {
    keys.add("slow");
  }
  if (currentScreen === "clear" || currentScreen === "over") {
    if (key === "Enter") {
      event.preventDefault();
      if (currentScreen === "clear") nextStage();
      else restartGame();
      return;
    }
    if (key === "r" || key === "R") {
      event.preventDefault();
      restartGame();
      return;
    }
  }
  if (currentScreen === "victory" && key === "Enter") {
    event.preventDefault();
    restartGame();
    return;
  }
  if (currentScreen !== null) return;
  if (key === " " || key === "Enter") {
    event.preventDefault();
    fireHeld = true;
    launchOrFire();
  }
  if (key === "m" || key === "M") toggleSound();
});
window.addEventListener("keyup", (event) => {
  const key = event.key;
  if (event.code === "ArrowLeft" || key === "a" || key === "A") keys.delete("left");
  if (event.code === "ArrowRight" || key === "d" || key === "D") keys.delete("right");
  if (key === "Shift") keys.delete("slow");
  if (key === " " || key === "Enter") fireHeld = false;
});
window.addEventListener("resize", resize);
window.addEventListener("blur", () => {
  if (gameStarted && currentScreen === null) pauseGame();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && gameStarted && currentScreen === null) pauseGame();
});
resize();
updateSoundUi();
updateTitle();
renderLeaderboard();
renderAchievements();
showScreen("title");
requestAnimationFrame(loop);
if (window.parent !== window) {
  window.parent.postMessage({ type: "lowpoly:ready" }, "*");
}
window.__brickBreaker = {
  game,
  audio,
  startCampaign,
  startEndless,
  startDaily,
  startLevelSelect,
  restartGame,
  nextStage,
  pauseGame,
  resumeGame,
  returnToTitle,
  showScreen,
  winLevel: () => game.destroyAllBricks(),
  killBoss: () => game.killBoss(),
  state: () => game.debugState
};
