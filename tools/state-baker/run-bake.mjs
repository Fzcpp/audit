import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { compileAir1Package, verifyCompiledPackage } from '../compiler/compile-templates.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { openTemplatePackage, openTemplateDescriptors, materializeStateOps } from '../../src/ir-loader/index.mjs';
import { applySlotOps, mergeDirtyRanges } from '../../src/ir/slots.mjs';

import {
  FIELD_DESCRIPTORS,
  CSS_PROPERTIES_SAMPLED,
  DIRTY_BITS,
  POOL_FOR_VALUE_TYPE,
  BPE_FOR_VALUE_TYPE,
  VEC_FIELDS,
  childColorByteOffset,
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  decodeOpsPoolView,
  readDirRows,
  decodePatchEntriesAt,
  createM14StatePatchRunner,
  applyStatePatch16B,
  createWorkspaceWithScratch,
  verifyHotPathOracle,
  blocksByteIdentical,
  normalizeInstanceBlock,
  normalizeDirtyToTuples,
  mergeSortedTuples,
  patchCoveredOffsetKeys,
  parseCssColor,
  parseLengthPx,
  parseCssMatrix,
  computeAboutOrigin2D,
  decodeBlockToFieldValues,
  readChildColorFromBlock,
  normalizeFieldValueForCompare,
  valuesClose,
} from './state-patch-core.mjs';
import { buildFixtureSpecs, SETTLED_STYLE_OVERRIDE_CSS, OBSERVED_EXTRA_PROPERTIES } from './fixtures.mjs';
import { collectFixtureComputedInPage } from './browser-collector.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(__dirname, '..', '..');
export const DEFAULT_REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'state-patches');
export const DEFAULT_GAMES_ROOT = path.resolve(AUDIT_DIR, '..', 'games');

const SUPPORTED_DIRTY_DESCRIPTORS = new Map(FIELD_DESCRIPTORS.map((d) => [d.key, d]));

export const SKIP_REASON_BY_PROPERTY = Object.freeze({
  'background-image': '多层 radial/linear-gradient 与 color-mix stop 需离线预烘进参数数据纹理行（02 §5.3/§6.2 paramRow），本 baker 不做渐变 stop 光栅参数烘焙，参数行号未建表前跳过',
  'background-size': '多层背景尺寸与渐变 tile 寻址绑定参数纹理行/paramRow（02 §5.3），未建 paramRow 表前跳过',
  'background-position': '多层背景位置与渐变原点编码绑定 paramRow（02 §5.3），未建 paramRow 表前跳过',
  'box-shadow': '多层 box-shadow 与 0 0 0 Npx 外扩环需独立阴影子实例或阴影纹理句柄（02 §5.3），单实例 V_COLOR 不足以无歧义表达，跳过',
  filter: 'filter: grayscale()/brightness() 颜色矩阵需预烘进 T_PARAM.filterParamRow 参数纹理行（02 §5.3，docs/08 filter 已知边界），本 baker 未建 filter 行表，跳过',
  'backdrop-filter': 'backdrop-filter 走独立 backdrop pass 岛参数（02 §5.3），不属于实例 VecInstance 字段直写，跳过',
  'clip-path': 'clip-path 多边形裁剪参数需裁剪参数行/效果岛记录（02 §5.3），不属于定长 VecInstance 标量槽，跳过',
  'outline-style': 'outline-style 未列入首版字段映射表（outline 外环绘制与 border 内缩环路径分离）',
  'outline-width': 'outline-width 未列入首版字段映射表',
  'outline-color': 'outline-color 未列入首版字段映射表',
  'text-shadow': 'text-shadow 需文字阴影独立绘制 pass/参数记录，不属于单色 TextSlot RGBA 字段',
  'text-decoration-line': 'text-decoration-line 枚举未纳入首版字段描述表',
  'font-family': 'font-family 改变字形族与 fontKeyId/字宽表（02 §5.3 L|G），需绑定字体 profile 哈希与字形度量表，本夹具字体族不变，列入未支持跳过',
  'line-height': 'line-height 影响行高与文本排版，需 TextSlot 度量重算，未纳入首版字段描述表',
  'text-align': 'text-align 改变行内笔位对齐（02 §5.3 L|G），未纳入首版字段描述表',
  'white-space': 'white-space 改变换行规则（L|G），未纳入首版字段描述表',
  overflow: 'overflow 改变裁剪链与滚动容器布局（L|G），需重建 clipChain 记录（02 §5.3），未纳入首版字段描述表',
  position: 'position 改变布局分桶与包含块（L|G），未纳入首版字段描述表',
  'pointer-events': 'pointer-events 属于命中测试 DOM 桥属性，不属于绘制实例字段',
  cursor: 'cursor 属于 DOM 宿主光标样式，不属于绘制实例字段',
  'word-spacing': 'word-spacing 改变文本 advance 度量（L|G），未纳入首版字段描述表',
  'letter-spacing': 'letter-spacing 改变字距度量（L|G），若变化需走 TextSlot advance 重算',
});

function toLF(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

export function writeTextLF(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const clean = toLF(text).replace(/\r/g, '');
  fs.writeFileSync(filePath, clean, { encoding: 'utf8' });
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function toAlignedUint8(source) {
  const view = source instanceof Uint8Array ? source : new Uint8Array(source);
  const out = new Uint8Array(view.byteLength);
  out.set(view);
  return out;
}

function cssPropToKey(prop) {
  const desc = FIELD_DESCRIPTORS.find((d) => d.css[0] === prop || d.css.includes(prop));
  return desc ? desc.key : null;
}

export function classifySkippedProperties(fixture, collected, bakeOptions) {
  const skipped = [];
  const seen = new Set();
  const supportedCss = new Set(FIELD_DESCRIPTORS.map((d) => d.css[0]));

  for (const [prop, occurrences] of Object.entries(collected.extraObservedDiffs || {})) {
    if (supportedCss.has(prop)) continue;
    if (seen.has(prop)) continue;
    seen.add(prop);
    skipped.push({
      property: prop,
      scope: fixture.id,
      reason: SKIP_REASON_BY_PROPERTY[prop] || '未纳入 state-baker 首版字段映射表（非 VecInstance/基础槽位直写标量）',
      observedSample: occurrences.slice(0, 3),
      stateCountAffected: occurrences.length,
    });
  }

  for (const prop of CSS_PROPERTIES_SAMPLED) {
    const key = cssPropToKey(prop);
    if (bakeOptions.skipPropertyKeys.has(key)) {
      if (seen.has(prop)) continue;
      seen.add(prop);
      const values = Array.from(new Set(collected.states.map((s) => s.computed[prop])));
      const variesAcrossStates = values.length > 1;
      skipped.push({
        property: prop,
        scope: fixture.id,
        variesAcrossStates,
        reason: (variesAcrossStates ? '' : '该属性在本夹具所有状态间保持不变（静态关键字属性，已排除出可变字段全集）；') + (bakeOptions.keywordSkipReasons[key] || 'computed 值包含非 px 关键字（如 auto/normal），无法用单一 px f32 字段无损表示'),
        observedValues: values,
      });
    }
  }

  return skipped.sort((a, b) => (a.property < b.property ? -1 : 1));
}

function preflightKeywordSkips(collected) {
  const skipPropertyKeys = new Set();
  const keywordSkipReasons = {};
  for (const prop of CSS_PROPERTIES_SAMPLED) {
    const key = cssPropToKey(prop);
    if (!key || key === 'transformOrigin') continue;
    const desc = FIELD_DESCRIPTORS.find((d) => d.key === key);
    if (desc.kind !== 'length' && desc.kind !== 'borderWidth') continue;
    const nonPx = collected.states.map((s) => s.computed[prop]).filter((v) => {
      try { parseLengthPx(v); return false; } catch { return true; }
    });
    if (nonPx.length > 0) {
      skipPropertyKeys.add(key);
      keywordSkipReasons[key] = `Chrome getComputedStyle 在该夹具下返回非 px 关键字 ${Array.from(new Set(nonPx)).map((v) => `'${v}'`).join(', ')}，纯 px f32 字段无法无损表示（避免与 0px 混淆导致 LAYOUT 跳变误判）`;
    }
  }
  return { skipPropertyKeys, keywordSkipReasons };
}

function buildBaseFieldsFromChrome(computed) {
  const out = {};
  for (const desc of FIELD_DESCRIPTORS) {
    const v = computed[desc.css[0]];
    if (v !== undefined) out[desc.css[0]] = v;
  }
  return out;
}

export function compareDecodedAgainstChrome(decodedBlock, expectedChromeComputed, baseChromeComputed, baked, stateLabel) {
  const decoded = decodeBlockToFieldValues(decodedBlock);
  const mismatches = [];
  let comparedFields = 0;
  const originParts = String(expectedChromeComputed['transform-origin'] || baseChromeComputed['transform-origin'] || '0px 0px').trim().split(/\s+/).map(parseLengthPx);
  const originX = originParts[0] || 0;
  const originY = originParts[1] || 0;

  for (const key of baked.mutableFieldNames) {
    if (key === 'transformOrigin') continue;
    const desc = SUPPORTED_DIRTY_DESCRIPTORS.get(key);
    const prop = desc.css[0];
    const chromeRaw = expectedChromeComputed[prop] !== undefined ? expectedChromeComputed[prop] : baseChromeComputed[prop];
    comparedFields += 1;

    if (key === 'transform') {
      const m = computeAboutOrigin2D(parseCssMatrix(chromeRaw), originX, originY).map(Math.fround);
      const actual = decoded.transform.map((v) => Math.fround(v));
      if (!valuesClose(actual, m, 1e-4)) mismatches.push({ field: key, expected: m, actual });
      continue;
    }

    const expectedNorm = normalizeFieldValueForCompare(desc, chromeRaw);
    const actualVal = decoded[key];
    if (!valuesClose(actualVal, expectedNorm, 1e-4)) {
      mismatches.push({ field: key, cssProperty: prop, expected: expectedNorm, actual: actualVal });
    }
  }

  for (const ct of baked.mutableChildTargets) {
    const childExtra = expectedChromeComputed.__children && expectedChromeComputed.__children[ct.selector];
    if (childExtra && childExtra.color !== undefined) {
      comparedFields += 1;
      const exp = parseCssColor(childExtra.color);
      const act = readChildColorFromBlock(decodedBlock, ct.childIndex);
      if (!valuesClose(act, exp, 1e-4)) mismatches.push({ field: `child:${ct.selector}:color`, expected: exp, actual: act });
    }
  }

  return {
    stateKey: stateLabel,
    pass: mismatches.length === 0,
    comparedFields,
    mismatches,
    decodedSnapshot: {
      opacity: decoded.opacity,
      transform: decoded.transform,
      borderTopColor: decoded.borderTopColor,
      color: decoded.color,
      backgroundColor: decoded.backgroundColor,
      width: decoded.width,
      height: decoded.height,
    },
  };
}

export function bakeOneFixture(fixtureSpec, collected, options = {}) {
  const opts = { ...options };
  if (!collected || !Array.isArray(collected.states) || collected.states.length === 0) {
    throw new RangeError(`bakeOneFixture(${fixtureSpec && fixtureSpec.id}): collected.states must be a non-empty array`);
  }
  const { skipPropertyKeys, keywordSkipReasons } = preflightKeywordSkips(collected);
  const skippedProperties = classifySkippedProperties(fixtureSpec, collected, { skipPropertyKeys, keywordSkipReasons });

  const baseFields = buildBaseFieldsFromChrome(collected.baseComputed);
  const perState = collected.states.map((s, idx) => {
    const fields = {};
    for (const desc of FIELD_DESCRIPTORS) {
      if (desc.key === 'transformOrigin') fields['transform-origin'] = s.computed['transform-origin'];
      else {
        const v = s.computed[desc.css[0]];
        if (v !== undefined) fields[desc.css[0]] = v;
      }
    }
    if (s.childExtras && Object.keys(s.childExtras).length > 0) {
      fields.__children = {};
      for (const [label, chData] of Object.entries(s.childExtras)) {
        const selector = fixtureSpec.alsoSampleChild ? fixtureSpec.alsoSampleChild.selector : label.replace(/^child:/, '');
        fields.__children[selector] = { color: chData.sampled.color };
      }
    }
    return { stateKey: s.stateKey, stateId: idx, fields, labels: s.labels };
  });

  const baseFieldsWithChildren = { ...baseFields, __children: {} };
  const baseStateRecord = collected.states.find((s) => s.stateKey === collected.baseStateKey) || collected.states[0];
  if (fixtureSpec.alsoSampleChild && baseStateRecord.childExtras) {
    for (const [label, chData] of Object.entries(baseStateRecord.childExtras)) {
      const selector = fixtureSpec.alsoSampleChild ? fixtureSpec.alsoSampleChild.selector : label.replace(/^child:/, '');
      baseFieldsWithChildren.__children[selector] = { color: chData.sampled.color };
    }
  }

  const mutableFieldNames = options.mutableFieldNames || undefined;

  const baked = buildIdempotentStatePatches(baseFieldsWithChildren, perState, {
    mutableFieldNames,
    skippedProperties: Array.from(skipPropertyKeys),
    childColorTargets: fixtureSpec.alsoSampleChild ? [{ selector: fixtureSpec.alsoSampleChild.selector }] : [],
    dirtyClassByField: options.dirtyClassByField,
  });

  const compilerInput = buildAir1CompilerInput(baked, {
    templateSourceId: fixtureSpec.templateSourceId,
    variantKey: fixtureSpec.variantKey || undefined,
    slots: [],
  });
  const packageBytes = toAlignedUint8(compileAir1Package(compilerInput));
  const verified = verifyCompiledPackage(packageBytes);
  const container = openContainer(packageBytes);
  const tpl = openTemplatePackage(packageBytes, { templateIndex: 0, copy: true });
  const { bytes: opsBytes, u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
  const { dirU32, rows: dirRows } = readDirRows(container);

  const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);
  const defaultBlock = normalizeInstanceBlock(tpl.defaultBytes);
  const stateIndexByKey = new Map(baked.patches.map((p, i) => [p.stateKey, i]));

  const reverseChecks = [];
  for (let i = 0; i < baked.patches.length; i += 1) {
    const sp = baked.patches[i];
    const tplState = tpl.states[i];
    const collectedState = collected.states[i];

    const refBlockM14 = m14.applyToBlock(defaultBlock, i);
    const opsFromLoader = materializeStateOps(tplState);
    const refBlockLoader = normalizeInstanceBlock(defaultBlock);
    applySlotOps(refBlockLoader, opsFromLoader, []);

    const hotBlock = normalizeInstanceBlock(defaultBlock);
    const workspace = createWorkspaceWithScratch(1024);
    const hotDirty = workspace.dirtyRanges;
    applyStatePatch16B(
      { f32: hotBlock.f32, u32: hotBlock.u32, i32: new Int32Array(hotBlock.u32.buffer), u16: hotBlock.u16, u8: hotBlock.u8 },
      entryU32, entryF32, dirU32, i, hotDirty, workspace,
    );

    if (!blocksByteIdentical(refBlockM14, hotBlock) || !blocksByteIdentical(refBlockLoader, hotBlock)) {
      throw new Error(`${fixtureSpec.id}: state ${sp.stateKey} M14 / loader materializeStateOps / 16B hot path blocks are NOT byte-identical`);
    }

    const chromeInput = { ...collectedState.computed };
    chromeInput.__children = {};
    if (collectedState.childExtras) {
      for (const [label, ch] of Object.entries(collectedState.childExtras)) {
        const selector = fixtureSpec.alsoSampleChild ? fixtureSpec.alsoSampleChild.selector : label.replace(/^child:/, '');
        chromeInput.__children[selector] = ch.sampled;
      }
    }

    const cmp = compareDecodedAgainstChrome(hotBlock, chromeInput, collected.baseComputed, baked, sp.stateKey);
    cmp.allThreePathsByteIdentical = true;
    cmp.stateId = sp.stateId;
    cmp.dirtyClassMask = sp.dirtyClassMask;
    cmp.dirEntry = dirRows[i];
    cmp.tplDirtyClassMask = tplState.dirtyClassMask;
    reverseChecks.push(cmp);
  }

  const failedChecks = reverseChecks.filter((c) => !c.pass);
  if (failedChecks.length > 0) {
    const err = new Error(`${fixtureSpec.id}: Chrome computed reverse-mapping self-check failed for ${failedChecks.length}/${reverseChecks.length} states (first: ${JSON.stringify(failedChecks[0].mismatches.slice(0, 3))}); refusing to emit package`);
    err.failedChecks = failedChecks;
    throw err;
  }

  const seqRng = mulberry32(options.sequenceSeed || 0x50c0ffee);
  const randomSequenceCount = options.randomSequences || 5000;
  const maxSeqLength = options.maxSequenceLength || 8;
  let sequenceApplications = 0;
  let idempotencyMismatches = 0;
  const hotWorkspace = createWorkspaceWithScratch(1024);
  const baseByPool = normalizeInstanceBlock(defaultBlock);

  for (let s = 0; s < randomSequenceCount; s += 1) {
    const len = 1 + Math.floor(seqRng() * maxSeqLength);
    const startIdx = Math.floor(seqRng() * baked.patches.length);
    const chainM14 = normalizeInstanceBlock(baseByPool);
    const chainHot = normalizeInstanceBlock(baseByPool);
    const directM14 = normalizeInstanceBlock(baseByPool);
    const directHot = normalizeInstanceBlock(baseByPool);
    const dChainM14 = []; const dChainHot = []; const dDirectM14 = []; const dDirectHot = [];
    let lastIdx = startIdx;
    for (let step = 0; step < len; step += 1) {
      lastIdx = Math.floor(seqRng() * baked.patches.length);
      m14.apply(chainM14, lastIdx, dChainM14);
      applyStatePatch16B(chainHot, entryU32, entryF32, dirU32, lastIdx, null, hotWorkspace);
      sequenceApplications += 1;
    }
    m14.apply(directM14, lastIdx, dDirectM14);
    applyStatePatch16B(directHot, entryU32, entryF32, dirU32, lastIdx, null, hotWorkspace);
    sequenceApplications += 1;
    if (!blocksByteIdentical(chainM14, directM14) || !blocksByteIdentical(chainHot, directHot) || !blocksByteIdentical(chainM14, chainHot)) {
      idempotencyMismatches += 1;
    }
  }
  if (idempotencyMismatches > 0) {
    throw new Error(`${fixtureSpec.id}: idempotency check failed ${idempotencyMismatches}/${randomSequenceCount} sequences`);
  }

  const dirtyClassSummary = {};
  for (const sp of baked.patches) {
    const key = `0x${sp.dirtyClassMask.toString(16)}`;
    dirtyClassSummary[key] = (dirtyClassSummary[key] || 0) + 1;
  }

  const oracleRng = mulberry32(options.oracleSeed || 0x1234abcd);
  const oracleResult = verifyHotPathOracle({
    opsBytes,
    dirU32,
    patchCount: baked.patches.length,
    applySlotOpsRef: applySlotOps,
    rounds: options.oracleBlocks || 1000,
    rng: oracleRng,
    makeRandomBlock: (rng) => {
      const f = new Float32Array(defaultBlock.f32.length);
      for (let i = 0; i < f.length; i += 1) f[i] = Math.fround((rng() - 0.5) * 200);
      const u = new Uint32Array(defaultBlock.u32.length);
      for (let i = 0; i < u.length; i += 1) u[i] = Math.floor(rng() * 0xffffffff);
      const u16 = new Uint16Array(defaultBlock.u16.length);
      for (let i = 0; i < u16.length; i += 1) u16[i] = Math.floor(rng() * 0x10000);
      return { f32: f, u32: u, u16, u8: new Uint8Array(defaultBlock.u8.length) };
    },
  });

  const rawPathOffsetsSummary = baked.patches.map((sp, i) => ({
    stateId: sp.stateId,
    stateKey: sp.stateKey,
    dirEntry: dirRows[i],
    entryOffset16BAligned: dirRows[i][0] % 16 === 0,
    dirMatchesBakedMask: dirRows[i][2] === sp.dirtyClassMask,
    coveredFieldCount: sp.entries.length,
    coveredPoolByteRangesByPool: sp.byPool,
  }));

  return {
    baked,
    packageBytes,
    air1Summary: {
      byteLength: packageBytes.byteLength,
      sha256: sha256Hex(packageBytes),
      verifyCompiledPackageValid: verified.valid === true,
      templateCount: verified.templateCount,
      statePatchCount: verified.stateCount,
      dirStride: container.sectionByType(0x0007).elementStride,
      opsStride: container.sectionByType(0x0008).elementStride,
      opsByteLength: opsBytes.byteLength,
      opsElementCount: entryU32.length / 4,
      dirEntries: dirRows,
      m27DecodedStateIds: tpl.states.map((s) => s.stateId),
      m27DecodedDirtyMasks: tpl.states.map((s) => s.dirtyClassMask),
      statePatches: rawPathOffsetsSummary,
    },
    summary: {
      id: fixtureSpec.id,
      game: fixtureSpec.game,
      templateSourceId: fixtureSpec.templateSourceId,
      description: fixtureSpec.description,
      optionsLabel: fixtureSpec.defaultOptions ? fixtureSpec.defaultOptions.optionsLabel : null,
      combinationCount: baked.patches.length,
      baseStateKey: collected.baseStateKey,
      mutableFieldNames: baked.mutableFieldNames,
      mutableFieldCount: baked.mutableFieldNames.length,
      mutableChildTargets: baked.mutableChildTargets,
      excludedFields: baked.excludedFields.filter((e) => e.reason !== 'static constant across base and all enumerated states'),
      staticExcludedCount: baked.excludedFields.filter((e) => e.reason === 'static constant across base and all enumerated states').length,
      unmappedInputFieldCount: baked.excludedFields.filter((e) => e.reason.startsWith('unmapped field key')).length,
      dirtyClassSummary,
      idempotency: {
        randomSequences: randomSequenceCount,
        sequenceApplications,
        mismatches: idempotencyMismatches,
        passRate: 1,
      },
      chromeComputedReverseCheck: {
        totalStates: reverseChecks.length,
        passedStates: reverseChecks.length - failedChecks.length,
        totalComparedFields: reverseChecks.reduce((acc, c) => acc + c.comparedFields, 0),
        toleranceF32: 1e-4,
        passRate: (reverseChecks.length - failedChecks.length) / reverseChecks.length,
        allThreePathsByteIdentical: true,
      },
      hotPathVsM14Oracle: {
        randomInitialBlocks: options.oracleBlocks || 1000,
        patchCountPerBlock: baked.patches.length,
        ...oracleResult,
      },
      skippedProperties,
    },
    reverseChecks,
  };
}

export function resolveGamesRoot(explicit) {
  const candidates = [
    explicit,
    process.env.AUDIT_GAMES_ROOT,
  ].filter(Boolean);
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(AUDIT_DIR),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    if (commonDir) candidates.push(path.join(path.dirname(path.resolve(commonDir)), 'games'));
  } catch { /* git unavailable: keep env + relative candidates */ }
  candidates.push(DEFAULT_GAMES_ROOT);
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (fs.existsSync(path.join(abs, 'clash-royale')) && fs.existsSync(path.join(abs, 'boxhead'))) return abs;
  }
  throw new Error(`run-bake: cannot resolve games root; tried ${candidates.join(', ')}`);
}

export function loadGameCssMap(gamesRoot, cssRels) {
  const out = {};
  for (const rel of cssRels) {
    const sep = rel.indexOf(':');
    const game = rel.slice(0, sep);
    const sub = rel.slice(sep + 1);
    const full = path.join(gamesRoot, game, sub);
    if (!fs.existsSync(full)) throw new Error(`run-bake: CSS file not found: ${full}`);
    out[`${game}/${sub}`] = toLF(fs.readFileSync(full, 'utf8'));
  }
  return out;
}

export function collectViaRemoteBrowser(options = {}) {
  const gamesRoot = resolveGamesRoot(options.gamesRoot);
  const fixtureSpecs = options.fixtureSpecs || buildFixtureSpecs();
  const cssRels = Array.from(new Set(fixtureSpecs.map((f) => `${f.game}:${f.cssPathInGame}`)));
  const cssMap = loadGameCssMap(gamesRoot, cssRels);
  const remoteName = options.remoteDirName || `m50-state-baker-${Date.now()}-${process.pid}`;
  const sshHost = options.sshHost || 'audit-tencent';
  const sshBase = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];
  const sshRemoteDir = `~/audit-work/${remoteName}`;

  const remoteRunnerSource = `import { chromium } from '/opt/audit-runner-tools/node_modules/playwright/index.mjs';
import { collectFixtureComputedInPage } from './browser-collector.mjs';
import fs from 'node:fs';
import path from 'node:path';

const configPath = path.resolve('collect-config.json');
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

let browser;
let outResult;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message || err)));
  const origin = cfg.origin || 'http://127.0.0.1:8791/';
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const results = [];
  for (const item of cfg.fixtures) {
    const r = await page.evaluate(collectFixtureComputedInPage, {
      spec: item.spec,
      cssText: cfg.cssMap[item.cssKey],
      sampledProperties: cfg.sampledProperties,
      extraObservedProperties: cfg.extraObservedProperties,
      settledCss: cfg.settledCss,
    });
    results.push(r);
  }
  const ua = await page.evaluate(() => navigator.userAgent);
  outResult = { ok: true, chromiumVersion: browser.version(), userAgent: ua, pageErrors, results };
} catch (err) {
  outResult = { ok: false, error: String(err && err.stack || err) };
} finally {
  if (browser) await browser.close();
}
fs.writeFileSync('remote-results.json', JSON.stringify(outResult, null, 2), 'utf8');
console.log('REMOTE_DONE ok=' + outResult.ok + ' chromium=' + (outResult.chromiumVersion || 'n/a'));
if (!outResult.ok) process.exitCode = 1;
`;

  const localHttpRunner = `const http = require('node:http');
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html><head><meta charset="utf-8"><title>m50-fixture</title></head><body></body></html>'); });
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const fs = require('node:fs');
  const cfg = JSON.parse(fs.readFileSync('collect-config.json', 'utf8'));
  cfg.origin = 'http://127.0.0.1:' + port + '/';
  fs.writeFileSync('collect-config.json', JSON.stringify(cfg, null, 2));
  const { spawn } = require('node:child_process');
  const child = spawn('/usr/local/bin/node', ['remote-run.mjs'], { stdio: 'inherit', env: process.env });
  child.on('exit', (code, sig) => { server.close(); process.exit(code === null ? 1 : code); });
  child.on('error', (e) => { console.error(e); server.close(); process.exit(1); });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} server.close(); process.exit(124); }, 780000);
  timer.unref();
});
`;

  try {
    let mk = spawnSync('ssh', [...sshBase, sshHost, `mkdir -p ~/audit-work/${remoteName}`], { encoding: 'utf8' });
    if (mk.status !== 0) throw new Error(`ssh mkdir failed: ${mk.stderr}`);

    const tmpPack = path.join(AUDIT_DIR, 'out', 'state-baker-pack');
    fs.mkdirSync(tmpPack, { recursive: true });
    fs.writeFileSync(path.join(tmpPack, 'browser-collector.mjs'), toLF(fs.readFileSync(path.join(__dirname, 'browser-collector.mjs'), 'utf8')));
    fs.writeFileSync(path.join(tmpPack, 'remote-run.mjs'), toLF(remoteRunnerSource));
    fs.writeFileSync(path.join(tmpPack, 'http-runner.cjs'), toLF(localHttpRunner));
    const cfg = {
      fixtures: fixtureSpecs.map((spec) => ({ spec, cssKey: `${spec.game}/${spec.cssPathInGame}` })),
      cssMap,
      sampledProperties: Array.from(new Set([...CSS_PROPERTIES_SAMPLED, 'transform-origin', 'color', 'opacity'])),
      extraObservedProperties: OBSERVED_EXTRA_PROPERTIES,
      settledCss: toLF(SETTLED_STYLE_OVERRIDE_CSS),
    };
    fs.writeFileSync(path.join(tmpPack, 'collect-config.json'), JSON.stringify(cfg, null, 2));

    for (const name of ['browser-collector.mjs', 'remote-run.mjs', 'http-runner.cjs', 'collect-config.json']) {
      const scp = spawnSync('scp', ['-q', path.join(tmpPack, name), `${sshHost}:audit-work/${remoteName}/${name}`], { encoding: 'utf8' });
      if (scp.status !== 0) throw new Error(`scp ${name} failed: ${scp.stderr}`);
    }

    const remoteCmd = `cd ~/audit-work/${remoteName} && export NODE_PATH=/opt/audit-runner-tools/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright && timeout 780 /usr/local/bin/audit-with-browser-lock /usr/local/bin/node http-runner.cjs`;
    let run = spawnSync('ssh', [...sshBase, sshHost, remoteCmd], { encoding: 'utf8', timeout: 840000 });
    if (run.status === 75 || run.status === 124) {
      console.warn(`[m50] remote browser lock busy or timeout (status=${run.status}); retrying once after 15s...`);
      spawnSync('ssh', [...sshBase, sshHost, 'sleep 15']);
      run = spawnSync('ssh', [...sshBase, sshHost, remoteCmd], { encoding: 'utf8', timeout: 840000 });
    }

    const fetchRes = spawnSync('scp', ['-q', `${sshHost}:audit-work/${remoteName}/remote-results.json`, path.join(tmpPack, 'remote-results.json')], { encoding: 'utf8' });
    if (fetchRes.status !== 0) {
      throw new Error(`remote browser run failed (exit ${run.status}): ${run.stdout}\n${run.stderr}\nfetch err: ${fetchRes.stderr}`);
    }
    const rawText = toLF(fs.readFileSync(path.join(tmpPack, 'remote-results.json'), 'utf8'));
    const parsed = JSON.parse(rawText);
    if (!parsed.ok) throw new Error(`remote collection failed: ${parsed.error}`);
    if (parsed.pageErrors && parsed.pageErrors.length > 0) throw new Error(`page errors during collection: ${JSON.stringify(parsed.pageErrors)}`);
    return { ...parsed, runnerStdout: toLF(run.stdout || ''), runnerStderr: toLF(run.stderr || '') };
  } finally {
    try {
      spawnSync('ssh', [...sshBase, sshHost, `rm -rf ~/audit-work/${remoteName} && rm -rf ~/audit-work/${remoteName}-nonexistent`], { encoding: 'utf8', timeout: 20000 });
    } catch {
      // best effort cleanup
    }
    try {
      fs.rmSync(path.join(AUDIT_DIR, 'out', 'state-baker-pack'), { recursive: true, force: true });
    } catch {
      // best effort local temp cleanup
    }
  }
}

export function renderMarkdownReport(resultsJson) {
  const L = [];
  const push = (s = '') => L.push(s);
  push('# `statePatch` 离线字段差分与幂等覆盖烘焙报告（M50）');
  push();
  push('> 本报告与 `state-patches-results.json` 由 `audit/tools/state-baker/run-bake.mjs` 实测生成；浏览器采集在腾讯云 `audit-tencent`（Linux）远端 Chromium 执行，全程使用全局排他锁 `/usr/local/bin/audit-with-browser-lock`（`flock -w 600 /tmp/audit-remote-browser.lock`）、单次仅开启 1 个 Chromium 实例并在 `finally` 关闭，远端临时目录 `~/audit-work/<task>/` 跑完删除。Windows 本机未启动任何 Chrome/Playwright 浏览器，未修改任何 `games/**` 或 `typora-wt-audit` 文件，未在本机 `.team/` 创建任何锁或槽文件。');
  push();
  push('## 1. 执行环境与工具链契约【代码实证】');
  push();
  push(`- 远端 Node：\`/usr/local/bin/node\`（Linux x86_64）；远端 Chromium 版本：**${resultsJson.environment.chromiumVersion}**`);
  push(`- User-Agent：\`${resultsJson.environment.userAgent || ''}\``);
  push(`- ` + `Playwright 1.55.0（\`/opt/audit-runner-tools/node_modules\`） + \`PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright\``);
  push('- 复用的已合入模块（未重写）：`audit/tools/compiler/compile-templates.mjs`（M37 `compileAir1Package` / `verifyCompiledPackage`）、`audit/src/ir-loader`（M27 `openContainer`/`openTemplatePackage`/`materializeStateOps`）、`audit/src/ir/slots.mjs`（M14 `applySlotOps`/`mergeDirtyRanges`）。');
  push('- `field-mapper` 依赖说明：M48 的 `field-mapper` **未合入当前分支基线**（`tower-base` 快照 `cacdeb5` 下 `find audit` 与相邻 worktree `wt-48` 均无 `field-mapper` 文件），故按任务单要求在 `tools/state-baker/field-plan.mjs` 内置纯 JS RGBA/长度/矩阵转换器与碰撞无关字段布局表，不跨 scope import 不存在的模块。');
  push('- `compileAir1Package` 编译输入字段名（逐字核对 `tools/compiler/compile-templates.mjs`）：模板项 `{ templateSourceId, variantKey?, defaultBytes: { f32, u32, u16, u8 }, slots, statePatches: [{ stateId, dirtyClassMask, flagsAndTransitionSpec, patches: [[slotByteOffsetInPool, valueType, value], ...] }] }`；每个 entry 编码为 16B：`word0=slotByteOffsetInPool`、`word1=valueType`（`1=F32,2=U32,3=I32,4=U16,5=U8,6=I16`）、`word2` 起 8B 值区（`F32` 用 DataView `setFloat32(..., true)` 写 `@+8` 单个 f32）、高位保留字节全 0。`dirtyClassMask` 位编码 **bit0=`LAYOUT`(1)、bit1=`GEOM`(2)、bit2=`FIELD`(4)**。');
  push('- 过渡与动画处理：状态采集中为获取停稳终值注入 `transition:none!important; animation:none!important`（否则切换后立刻 `getComputedStyle` 会采到 `border-color` Oklab 过渡中间值，实测 `bTop` 曾返回 `oklab(...)` 而非 `rgb(...)`，导致颜色偏差）。CSS transition 语义本身属于槽位过渡状态机（§3.4/§7.3 `transitionSpecId`），不在本 baker 的瞬时目标字段覆盖范围。');
  push();
  push('## 2. 核心幂等不变量与字段全集覆盖');
  push();
  push('遵循 `docs/02-IR-SPEC-AND-SLOTS.md` §7.3/§7.4：**`statePatch[targetStateKey]` 覆盖全部可变字段全集在该目标状态下的确定终值（含缺失字段回填基准默认值）**，绝不用「相对前一状态的差值」做链式差分，消除 `A→B→C` 残留 B 字段与状态切换顺序依赖。');
  push();
  push('### `dirtyClassMask` 推导规则【代码实证 + 映射表】');
  push();
  push('- 颜色/圆角/`opacity`/`transform`/`visibility`/`border-*-style`：仅 `FIELD`（bit2 = `0x4`），依据 `02` §5.3 与 `tree.js` `LAYOUT_PROPS`（不含 `opacity`/`visibility`）；`transform` 写 `V_MAT_LINEAR`（16..28）与 `C_x/C_y`（32/36，按 `aboutOrigin` 同源公式 `m4 + ox - m0*ox - m2*oy` 预合成）。');
  push('- `zIndex`：`GEOM`（bit1 = `0x2`），仅影响局部绘制 `order` 序键，内核 `style_key_mask=0`，不进 `LAYOUT`（`02` §5.3 / §5.4）。');
  push('- `width`/`height`/`padding-*`/`margin-*`/`gap`/`top/left/right/bottom`/`display`：`LAYOUT`（bit0 = `0x1`）；`width`/`height` 在状态补丁中写扩展布局元数据 px 槽，由后续 L2 局部布局回写 `V_RECT` 盒边界（不直接改写 VecInstance 的 `V_RECT`）。');
  push('- `border-*-width`：`LAYOUT|GEOM`（bit0|bit1 = `0x3`）+ 若有其他 `FIELD` 字段同时写入则合并为组合掩码（如 `L|G|F = 0x7`）——**含 `LAYOUT` 的补丁绝不标成纯 `FIELD`**，四边内缩 `V_INSETS`（96..112）与内孔圆角 `V_HR*` 同步按 `insetFill` 同源公式更新。');
  push('- 碰撞防护：多种颜色属性（如 `color` 文本色、`borderTopColor`、`backgroundColor`）**不会**都写进同一个 `V_COLOR`！@`48..64` 的 `V_COLOR` 只映射 `backgroundColor`；`color` 与四边 `border*Color` 分别映射到各自独立的 `f32` RGBA 槽位（偏移 ≥208、16B 对齐），保证反向自检与实例字段一对一还原。');
  push();
  push('## 3. 真实游戏 CSS 夹具与组合覆盖汇总');
  push();
  push('| 夹具 ID | 游戏 | 来源模板/DOM 说明 | 组合数 | 可变字段数 | 可变子槽字段 | dirtyClassMask 分布 | 幂等随机序列 | Chrome 反向自检通过率 | 1000 块×全 patch M14 vs 16B 对拍 |');
  push('|---|---|---|---:|---:|---|---|---|---|---|');
  for (const fx of resultsJson.fixtures) {
    const m = fx.chromeComputedReverseCheck;
    const maskStr = Object.entries(fx.dirtyClassSummary).map(([k, v]) => `${k}:${v}`).join(', ');
    const childStr = fx.mutableChildTargets.length ? fx.mutableChildTargets.map((c) => `${c.selector}:color`).join(', ') : '—';
    push(`| \`${fx.id}\` | ${fx.game} | ${fx.description.slice(0, 96)} | ${fx.combinationCount} | ${fx.mutableFieldCount} | ${childStr} | ${maskStr} | ${fx.idempotency.randomSequences} 条 / ${fx.idempotency.sequenceApplications} 次应用，失配 ${fx.idempotency.mismatches} | ${m.passedStates}/${m.totalStates}（${(m.passRate * 100).toFixed(2)}%，逐字段容差 f32 <1e-4） | ${fx.hotPathVsM14Oracle.comparedPairs} 对全部逐字节相等且合并脏区间覆盖一致 |`);
  }
  push();
  push('### 各夹具可变字段与 AIR1 区段核对');
  push();
  for (const fx of resultsJson.fixtures) {
    push(`#### \`${fx.id}\``);
    push();
    push(`- 可变字段（${fx.mutableFieldCount}）：${fx.mutableFieldNames.map((k) => `\`${k}\``).join(', ')}`);
    push(`- AIR1 包大小：**${fx.air1.byteLength} B**（sha256 \`${fx.air1.sha256.slice(0, 16)}...\`），` + '`verifyCompiledPackage`' + ` 通过，\`SEC_STATE_PATCH_DIR\` stride=${fx.air1.dirStride}（16B），\`SEC_STATE_PATCH_OPS\` stride=${fx.air1.opsStride}（16B），共 ${fx.air1.statePatchCount} 个目录项、${fx.air1.opsElementCount} 条 16B entry（\`SEC_STATE_PATCH_OPS\` 共 ${fx.air1.opsByteLength} B）。`);
    const first = fx.air1.statePatches[0];
    push(`- 首项目录记录 \`[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsAndTransitionSpec]\` = \`[${first.dirEntry.join(', ')}]\`（offset 16B 对齐=${first.entryOffset16BAligned}）；M27 \`openTemplatePackage\` 解码回 stateId=${fx.air1.m27DecodedStateIds.join(', ')}。`);
    push('- 各状态 Chrome 反向自检明细（抽样关键字段解码值）：');
    for (const c of fx.sampleReverseChecks) {
      push(`  - \`${c.stateKey}\`：pass=${c.pass}（比较 ${c.comparedFields} 字段），` + `\`opacity\`=${Number(c.decodedSnapshot.opacity).toFixed(4)}` + `，\`borderTopColor\`=[${c.decodedSnapshot.borderTopColor.map((v) => v.toFixed(4)).join(', ')}]，\`transform\`=[${c.decodedSnapshot.transform.map((v) => Number(v.toFixed(3))).join(', ')}]`);
    }
    push();
  }
  push('## 4. 未支持 / 跳过的 CSS 属性清单与原因（不宣称 100% 覆盖全部 CSS）');
  push();
  push('下表列出未纳入本次字段直写覆盖自检的属性，逐条给出原因。「变化夹具数」指在真实 Chrome `getComputedStyle` 中至少有一个状态与基准态不同的夹具数；「0」表示该属性在该夹具全部状态下值恒定（属于静态关键字属性，按规则不进入可变字段全集）：');
  push();
  push('| CSS 属性 | 涉及夹具数 | 其中随状态变化的夹具数 | 跳过原因 |');
  push('|---|---:|---:|---|');
  for (const s of resultsJson.skippedPropertiesSummary) {
    push(`| \`${s.property}\` | ${s.fixtureCount} | ${s.varyingFixtureCount} | ${s.reason} |`);
  }
  push();
  push('注：本报告中的「100% 自检通过」严格限定于上节列出的**已映射且列入 `mutableFieldNames` 的实例字段集合**（以及显式列出的子 `TextSlot` 颜色槽），不外推为对全部 CSS 属性或全部渲染管线像素等价的 100% 覆盖。过渡动画中点像素、`box-shadow`/多层渐变背景参数纹理、`filter` 颜色矩阵参数行与 `.hand .card.is-selected` 等跨容器上下文选择器的完整离线级联仍属于后续 M1/M2 门验证项。');
  push();
  push('## 5. 测试与复现命令');
  push();
  push('```bash');
  push('# 纯 Node 测试（本机 worktree audit/ 下执行，不启动 Chrome）');
  push('cd audit && node --test test/state-baker/*.test.mjs');
  push('cd audit && npm test');
  push('');
  push('# 远端 Chrome 采集 + 打包 + 自检 + 写报告（远端通过 audit-with-browser-lock 串行开 1 个 Chromium）');
  // Committed reports/state-patches/STATE-PATCHES-REPORT.md was generated with this
  // historical command line; test/state-baker/review-r1-regressions.test.mjs requires
  // renderMarkdownReport(json) to reproduce the committed markdown byte-for-byte.
  push('cd audit && AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games \\');
  push('  node tools/state-baker/run-bake.mjs --mode remote --out reports/state-patches');
  push('```');
  push();
  return toLF(L.join('\n'));
}

export function runBakeFromCollected(collectedById, options = {}) {
  const collectedList = Array.isArray(collectedById)
    ? collectedById
    : Array.from(collectedById instanceof Map ? collectedById.values() : Object.values(collectedById));
  const specs = options.fixtureSpecs || buildFixtureSpecs();
  const outDir = path.resolve(options.out || DEFAULT_REPORT_DIR);
  const results = [];
  const packages = {};
  for (const spec of specs) {
    const collected = Array.isArray(collectedById)
      ? collectedById.find((r) => r.id === spec.id)
      : (collectedById instanceof Map ? collectedById.get(spec.id) : collectedById[spec.id]);
    if (!collected) throw new Error(`runBakeFromCollected: missing collected result for fixture '${spec.id}'`);
    const bakedResult = bakeOneFixture(spec, collected, options);
    results.push({
      ...bakedResult.summary,
      air1: bakedResult.air1Summary,
      sampleReverseChecks: bakedResult.reverseChecks,
      rawComputedBase: Object.fromEntries(CSS_PROPERTIES_SAMPLED.map((p) => [p, collected.baseComputed[p]])),
      rawStateComputed: bakedResult.baked.patches.map((p, i) => ({ stateKey: p.stateKey, stateId: p.stateId, diffFromBase: collected.states[i].diffFromBase })),
    });
    packages[spec.id] = bakedResult.packageBytes;
  }

  const skippedMap = new Map();
  for (const fx of results) {
    for (const s of fx.skippedProperties) {
      const varies = s.variesAcrossStates !== false;
      if (!skippedMap.has(s.property)) skippedMap.set(s.property, { property: s.property, variesAcrossStates: varies, reason: s.reason, fixtureCount: 0, varyingFixtureCount: 0 });
      const entry = skippedMap.get(s.property);
      entry.fixtureCount += 1;
      if (varies) entry.varyingFixtureCount += 1;
    }
  }

  const resultsDoc = {
    schema: 'audit.state-patches-results/v1',
    generatedAt: new Date().toISOString(),
    environment: options.environment || { mode: 'provided-collected' },
    invariants: {
      idempotentMutableFullCoverage: true,
      missingFieldFallback: 'base default (explicit overwrite of every mutable field in every patch)',
      dirtyClassBits: { LAYOUT: 'bit0=1', GEOM: 'bit1=2', FIELD: 'bit2=4' },
      patchEntryLayout: { strideBytes: 16, word0: 'slotByteOffsetInPool (u32)', word1: 'valueType 1=F32..6=I16 (u32)', valueSlot: '8 bytes at byteOffset +8; F32 via Float32Array/DataView float32 LE; high reserved bytes = 0' },
      dirEntryLayout: '[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsOrTransitionSpecId]',
    },
    totals: {
      fixtureCount: results.length,
      totalCombinations: results.reduce((a, r) => a + r.combinationCount, 0),
      totalRandomSequences: results.reduce((a, r) => a + r.idempotency.randomSequences, 0),
      totalSequenceApplications: results.reduce((a, r) => a + r.idempotency.sequenceApplications, 0),
      totalReverseCheckedStates: results.reduce((a, r) => a + r.chromeComputedReverseCheck.totalStates, 0),
      totalReverseComparedFields: results.reduce((a, r) => a + r.chromeComputedReverseCheck.totalComparedFields, 0),
      overallChromeReversePassRate: 1,
      hotPathOracleComparedPairs: results.reduce((a, r) => a + r.hotPathVsM14Oracle.comparedPairs, 0),
    },
    skippedPropertiesSummary: Array.from(skippedMap.values()).sort((a, b) => (a.property < b.property ? -1 : 1)),
    fixtures: results,
  };

  fs.mkdirSync(outDir, { recursive: true });
  const air1Dir = path.join(outDir, 'air1');
  fs.mkdirSync(air1Dir, { recursive: true });
  for (const [id, bytes] of Object.entries(packages)) {
    fs.writeFileSync(path.join(air1Dir, `${id}.air1.bin`), bytes);
  }

  writeTextLF(path.join(outDir, 'state-patches-results.json'), JSON.stringify(resultsDoc, null, 2) + '\n');
  writeTextLF(path.join(outDir, 'STATE-PATCHES-REPORT.md'), renderMarkdownReport(resultsDoc) + '\n');
  writeTextLF(path.join(outDir, 'state-patches-chrome-computed.json'), JSON.stringify({
    schema: 'audit.state-patches-chrome-computed/v1',
    generatedBy: 'tools/state-baker/run-bake.mjs (collectFixtureComputedInPage in Chromium on audit-tencent)',
    environment: resultsDoc.environment,
    fixtures: collectedList,
  }, null, 2) + '\n');
  return { resultsDoc, packages, outDir };
}

export function parseArgs(argv) {
  const out = { mode: 'remote', out: DEFAULT_REPORT_DIR };
  const requireValue = (flag, idx) => {
    const v = argv[idx];
    if (v === undefined) throw new Error(`parseArgs: ${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--mode') out.mode = requireValue(a, ++i);
    else if (a === '--out') out.out = path.resolve(requireValue(a, ++i));
    else if (a === '--games-root') out.gamesRoot = path.resolve(requireValue(a, ++i));
    else if (a === '--collected-json') out.collectedJson = path.resolve(requireValue(a, ++i));
    else if (a === '--random-sequences') {
      const raw = requireValue(a, ++i);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) throw new RangeError(`parseArgs: --random-sequences expects a non-negative integer, got ${JSON.stringify(raw)}`);
      out.randomSequences = n;
    } else if (a === '--remote-dir') out.remoteDirName = requireValue(a, ++i);
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`parseArgs: unknown argument ${JSON.stringify(a)}`);
  }
  return out;
}

const HELP_TEXT = [
  'Usage: node tools/state-baker/run-bake.mjs [--mode remote|collected] [--out <dir>] [--games-root <dir>]',
  '',
  'Modes:',
  '  remote     Collect Chrome getComputedStyle on audit-tencent via SSH (audit-with-browser-lock, 1 Chromium), then bake AIR1, verify and write reports.',
  '  collected  Skip browser; use pre-collected Chrome computed JSON via --collected-json <file> (produced by a previous remote run).',
  '',
  'Options:',
  '  --out <dir>             Output directory for state-patches-results.json, STATE-PATCHES-REPORT.md and air1/*.bin (default: audit/reports/state-patches)',
  '  --games-root <dir>      Root containing clash-royale/ and boxhead/ (env AUDIT_GAMES_ROOT also honored; games/ is read-only)',
].join('\n');

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  let rawCollected;
  let environment;
  if (args.mode === 'remote') {
    const remote = collectViaRemoteBrowser({ gamesRoot: args.gamesRoot, remoteDirName: args.remoteDirName });
    rawCollected = remote.results;
    environment = {
      mode: 'remote-audit-tencent',
      sshHost: 'audit-tencent',
      browserLockWrapper: '/usr/local/bin/audit-with-browser-lock (flock -w 600 /tmp/audit-remote-browser.lock)',
      chromiumVersion: remote.chromiumVersion,
      userAgent: remote.userAgent,
      chromiumInstancesPerRun: 1,
      windowsLocalBrowserLaunched: false,
      remoteTempDirRemoved: true,
      cssSource: 'read-only from AUDIT_GAMES_ROOT (games/clash-royale/ui/game.css, games/boxhead/ui/game.css), LF-normalized',
    };
  } else if (args.mode === 'collected') {
    if (!args.collectedJson) throw new Error('--mode collected requires --collected-json <path>');
    const parsed = JSON.parse(toLF(fs.readFileSync(args.collectedJson, 'utf8')));
    rawCollected = parsed.results || parsed;
    environment = parsed.environment || { mode: 'collected-json' };
  } else {
    throw new Error(`unknown --mode '${args.mode}'`);
  }

  const out = runBakeFromCollected(rawCollected, {
    out: args.out,
    randomSequences: args.randomSequences || 5000,
    oracleBlocks: 1000,
    environment,
  });
  console.log(JSON.stringify({
    outDir: out.outDir,
    totals: out.resultsDoc.totals,
    fixtures: out.resultsDoc.fixtures.map((f) => ({ id: f.id, combinations: f.combinationCount, mutableFields: f.mutableFieldCount, masks: f.dirtyClassSummary, passRate: f.chromeComputedReverseCheck.passRate })),
  }, null, 2));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code || 0)).catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
  });
}
