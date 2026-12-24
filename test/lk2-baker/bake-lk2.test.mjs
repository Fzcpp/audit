import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeUtf8, ByteReader } from '../../src/ir/bytes.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { STYLE_FIELD_KEYS, validateLk2Header } from '../../src/ir/lk2-patch.mjs';
import { openTemplateDescriptors, validatePackage, isValidPackage } from '../../src/ir-loader/index.mjs';
import {
  DEFAULT_SCHEMA_HASH,
  SEC_LK2_FRAME_DIR,
  SEC_LK2_TEMPLATES,
  SEC_LK2_VARINT5_SLOTS,
  compileAir1Package,
  verifyCompiledPackage,
} from '../../tools/compiler/compile-templates.mjs';
import {
  compilePrebakedLk2Package,
  planTemplateBake,
  readbackPrebakedAir1,
  runPrebakedVsRuntimeComparison,
  verifyPrebakedAir1InWasm,
} from '../../tools/lk2-baker/bake-lk2.mjs';
import { instantiatePrebakedLk2Frame } from '../../tools/lk2-baker/lk2-sections.mjs';
import {
  DEFAULT_AUDIT_ROOT,
  resolveTyporaRootForBaker,
} from '../../tools/lk2-baker/bake-lk2-node.mjs';

const VIEWPORT = { width: 390, height: 844, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function syntheticPlans() {
  const specs = [
    {
      templateSourceId: 'fixture/card:1:1',
      variantKey: 'hand',
      nodes: [
        { parentLocalIndex: null, tag: 'div', staticClasses: ['card', 'hand-card'] },
        { parentLocalIndex: 0, tag: 'span', staticClasses: ['cost'] },
        { parentLocalIndex: 0, tag: 'span', staticClasses: ['name'] },
      ],
      layouts: [
        { style: { display: 'flex', flexDirection: 'column', width: '100px', paddingTop: '6px', paddingLeft: '4px' }, textBundle: EMPTY_TEXT, text: '', hasPlaceholderText: false },
        { style: { display: 'block', width: '24px', height: '24px' }, textBundle: { ...EMPTY_TEXT, text: '3', textMetrics: { width: 8, ascent: 10, descent: 2, normalLineHeight: 14, xHeight: 6, strutAscent: 10, lineAscent: 10, lineBoxHeight: 14 }, fontMetrics: { ascent: 10, descent: 2, strutAscent: 10, normalLineHeight: 14, lineAscent: 10, lineBoxHeight: 14 } }, text: '3', hasPlaceholderText: true },
        { style: { display: 'block', width: '60px', height: '18px' }, textBundle: EMPTY_TEXT, text: '', hasPlaceholderText: false },
      ],
    },
    {
      templateSourceId: 'fixture/panel:2:1',
      variantKey: 'default',
      nodes: [
        { parentLocalIndex: null, tag: 'section', staticClasses: ['panel'] },
        { parentLocalIndex: 0, tag: 'header', staticClasses: ['hd'] },
        { parentLocalIndex: 0, tag: 'div', staticClasses: ['body'] },
        { parentLocalIndex: 2, tag: 'button', staticClasses: ['ok'] },
      ],
      layouts: [
        { style: { display: 'block', width: '220px' }, textBundle: EMPTY_TEXT, text: '', hasPlaceholderText: false },
        { style: { display: 'block', height: '28px' }, textBundle: EMPTY_TEXT, text: '', hasPlaceholderText: false },
        { style: { display: 'grid', gridTemplateColumns: '50px 1fr', columnGap: '4px', height: '80px' }, textBundle: EMPTY_TEXT, text: '', hasPlaceholderText: false },
        { style: { display: 'block', width: '40px', height: '20px' }, textBundle: EMPTY_TEXT, text: '', hasPlaceholderText: false },
      ],
    },
  ];
  return specs.map((s, i) => planTemplateBake(s, { viewport: VIEWPORT, gameId: 'fixture', frameIndex: i, treeKey: `ir:lk2:test:${i}` }));
}

function findWasmBytes(options = {}) {
  const typoraRoot = resolveTyporaRootForBaker({ auditRoot: DEFAULT_AUDIT_ROOT, typoraRoot: options.typoraRoot });
  if (!typoraRoot) return null;
  const wasmPath = path.join(typoraRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  if (!statSync(wasmPath, { throwIfNoEntry: false })) return null;
  return { typoraRoot, wasmPath, wasmBytes: readFileSync(wasmPath) };
}

test('compilePrebakedLk2Package + openContainer readback matches frameDir, varint5 slots, schemaHash and M27 loader', () => {
  const plans = syntheticPlans();
  const compiled = compilePrebakedLk2Package(plans);
  const baseVerify = verifyCompiledPackage(compiled.baseAir1);
  assert.equal(baseVerify.valid, true);
  assert.equal(baseVerify.templateCount, plans.length);

  const copy = new Uint8Array(compiled.air1);
  const ab = copy.buffer;
  const container = openContainer(ab);
  assert.equal(container.magic, 'AIR1');
  assert.equal(container.formatVersion, 1);
  assert.equal(container.schemaHash, DEFAULT_SCHEMA_HASH);
  assert.equal(container.flags & 0x02, 0x02);

  const tplSec = container.sectionByType(SEC_LK2_TEMPLATES);
  const dirSec = container.sectionByType(SEC_LK2_FRAME_DIR);
  const slotSec = container.sectionByType(SEC_LK2_VARINT5_SLOTS);
  assert.equal(tplSec.elementStride, 1);
  assert.equal(tplSec.elementCount, tplSec.byteLength);
  assert.equal(dirSec.elementStride, 16);
  assert.equal(dirSec.elementCount, plans.length);
  assert.equal(dirSec.byteLength, plans.length * 16);
  assert.equal(slotSec.elementStride, 16);
  assert.equal(slotSec.elementCount, 7);
  assert.equal(slotSec.byteLength, 7 * 16);

  const rb = readbackPrebakedAir1(ab);
  assert.equal(rb.hasAllLk2Sections, true);
  assert.equal(rb.templatesByteLengthMatchesDirEnd, true);
  assert.equal(rb.schemaHashMatches, true);
  assert.equal(rb.lk2.frameCount, plans.length);

  for (let i = 0; i < plans.length; i += 1) {
    const f = rb.lk2.frames[i];
    assert.deepEqual(f.bytes, plans[i].frame.bytes);
    assert.equal(f.slots.length, plans[i].frame.slots.length);
    for (let s = 0; s < f.slots.length; s += 1) {
      assert.equal(f.slots[s].nodeIdOffset, plans[i].frame.slots[s].nodeIdOffset);
      const expectedLp = plans[i].frame.slots[s].localParentIndex === null ? -1 : plans[i].frame.slots[s].localParentIndex;
      assert.equal(f.slots[s].localParentIndex, expectedLp);
      if (f.slots[s].localParentIndex === -1) assert.equal(f.slots[s].parentIdOffset, -1);
      else assert.ok(f.slots[s].parentIdOffset >= 0);
    }
    const beforeCopy = new Uint8Array(f.bytes.byteLength);
    beforeCopy.set(f.bytes);
    const inst = instantiatePrebakedLk2Frame(rb.lk2, i, { nodeBaseId: 900 + i * 20, frameId: 42, viewport: VIEWPORT });
    assert.deepEqual(f.bytes, beforeCopy, 'container-backed template bytes are read-only');
    assert.equal(validateLk2Header(inst).frameId, 42);
  }

  assert.equal(isValidPackage(ab, { expected: { schemaHash: DEFAULT_SCHEMA_HASH } }), true);
  assert.equal(validatePackage(ab, { expected: { schemaHash: DEFAULT_SCHEMA_HASH } }).valid, true);

  const compiled2 = compilePrebakedLk2Package(plans);
  assert.deepEqual(new Uint8Array(compiled2.air1), new Uint8Array(compiled.air1));

  const types = container.sections.map((s) => s.sectionType);
  assert.deepEqual(types, types.slice().sort((a, b) => a - b));

  // P2-2: SEC_NODES nodeFlags must never set NODE_FLAG_PLACEHOLDER (bit0), SEC_SLOTS reflects component slots.
  const secNodes = container.sectionByType(0x0004);
  const nodesU32 = container.viewU32(secNodes.index);
  for (let i = 0; i < nodesU32.length; i += 8) {
    assert.equal(nodesU32[i + 7] & 0x01, 0, `SEC_NODES node ${i / 8} must not carry NODE_FLAG_PLACEHOLDER bit0`);
  }
  const descs = openTemplateDescriptors(ab);
  assert.equal(descs.length, plans.length);
  for (let i = 0; i < descs.length; i += 1) {
    assert.equal(descs[i].slotCount, plans[i].componentSlots.length);
    assert.equal(descs[i].slotCount, descs[i].slots.length);
  }
});

test('compileAir1Package base package verifies and does not natively emit LK2 sections (documented boundary)', () => {
  const ab = compileAir1Package({
    templates: [{ templateSourceId: 'x:1:1', variantKey: 'default', templateId: 1, slots: [{ name: 's', kind: 'state', byteOffset: 0, targetType: 'u32' }] }],
    drawPlan: [],
  });
  const c = openContainer(ab);
  assert.equal(verifyCompiledPackage(ab).valid, true);
  assert.equal(c.sectionByType(SEC_LK2_TEMPLATES), undefined);
  assert.equal(c.sectionByType(SEC_LK2_FRAME_DIR), undefined);
  assert.equal(c.sectionByType(SEC_LK2_VARINT5_SLOTS), undefined);
});

test('real wasm: prebaked LK2 template patches execute and match Lk2Session.sendFull layout boxes within 0.01px', async (t) => {
  const found = findWasmBytes();
  if (!found) {
    t.skip('layout_kernel.wasm not found via AUDIT_TYPORA_ROOT or ../typora-wt-audit');
    return;
  }
  const plans = syntheticPlans();
  const compiled = compilePrebakedLk2Package(plans);

  const direct = runPrebakedVsRuntimeComparison(plans, found.wasmBytes, { tolerancePx: 0.01 });
  assert.equal(direct.failCount, 0, JSON.stringify(direct.frames.filter((f) => !f.pass).slice(0, 2)));
  assert.equal(direct.passCount, plans.length);
  assert.ok(direct.maxDeltaOverall <= 0.01);

  const fromAir1 = verifyPrebakedAir1InWasm(plans, compiled.air1, found.wasmBytes, { tolerancePx: 0.01 });
  assert.equal(fromAir1.pass, true);
  assert.equal(fromAir1.passCount, plans.length);
  assert.ok(fromAir1.maxDeltaOverall <= 0.01);

  const rb = readbackPrebakedAir1(compiled.air1);
  const b1 = instantiatePrebakedLk2Frame(rb.lk2, 0, { nodeBaseId: 5000, frameId: 11, viewport: VIEWPORT });
  const b2 = instantiatePrebakedLk2Frame(rb.lk2, 0, { nodeBaseId: 90000, frameId: 12, viewport: { width: 780, height: 1688, dpr: 2 } });
  assert.notDeepEqual(b1, b2);
  assert.equal(validateLk2Header(b2).frameId, 12);
  assert.equal(validateLk2Header(b2).viewport.width, 780);
});

test('real wasm + committed .air1: 4 games / 45 M0a templates prebaked vs session.mjs runtime tree boxes <= 0.01px', async (t) => {
  const found = findWasmBytes();
  if (!found) {
    t.skip('layout_kernel.wasm not found via AUDIT_TYPORA_ROOT or ../typora-wt-audit');
    return;
  }
  const reportDir = path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake');
  const manifestPath = path.join(reportDir, 'manifest.json');
  if (!statSync(manifestPath, { throwIfNoEntry: false })) {
    t.skip('reports/lk2-prebake artifacts not present; run node tools/lk2-baker/cli.mjs');
    return;
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(manifest.pass, true);
  assert.equal(manifest.totals.templateCount, 45);

  const allBytes = readFileSync(path.join(reportDir, 'bin', 'all-games-lk2.air1'));
  const allRb = readbackPrebakedAir1(allBytes);
  assert.equal(allRb.lk2.frameCount, 45);

  const resultsMeta = JSON.parse(readFileSync(path.join(reportDir, 'lk2-prebake-results.json'), 'utf8').replace(/\r\n?/g, '\n'));
  const plans = allRb.lk2.frames.map((lf, i) => decodeTemplateIntoPlan(lf, resultsMeta.frames[i], i));

  const overrides = allRb.lk2.frames.map((f) => ({ bytes: f.bytes, slots: f.slots }));
  const res = runPrebakedVsRuntimeComparison(plans, found.wasmBytes, { tolerancePx: 0.01, prebakedFrameOverride: overrides });
  assert.equal(res.failCount, 0, JSON.stringify(res.frames.filter((f) => !f.pass).slice(0, 3)));
  assert.equal(res.passCount, 45);
  assert.ok(res.maxDeltaOverall <= 0.01, `max box delta ${res.maxDeltaOverall} exceeds 0.01px`);

  for (const gameId of ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']) {
    const gBytes = readFileSync(path.join(reportDir, 'bin', gameId + '.air1'));
    const rb = readbackPrebakedAir1(gBytes);
    assert.ok(rb.lk2.frameCount > 0);
    const subPlans = rb.lk2.frames.map((lf, i) => {
      const globalIdx = allRb.lk2.frames.findIndex((f) => lf.bytes.byteLength === f.bytes.byteLength && Buffer.compare(Buffer.from(lf.bytes), Buffer.from(f.bytes)) === 0);
      assert.ok(globalIdx >= 0, `${gameId} frame ${i} also exists in all-games package`);
      return decodeTemplateIntoPlan(rb.lk2.frames[i], resultsMeta.frames[globalIdx], i);
    });
    const r = runPrebakedVsRuntimeComparison(subPlans, found.wasmBytes, {
      tolerancePx: 0.01,
      prebakedFrameOverride: rb.lk2.frames.map((f) => ({ bytes: f.bytes, slots: f.slots })),
    });
    assert.equal(r.pass, true, `${gameId}: ${r.passCount}/${r.totalFrames}`);
  }
});

function decodeTypedStyleFromReader(r) {
  const marker = r.u8();
  assert.equal(marker, 0xff);
  const rev = r.u8();
  assert.equal(rev, 2);
  r.u32();
  const out = {};
  const knownCount = r.varint();
  for (let i = 0; i < knownCount; i += 1) {
    const idx = r.varint();
    out[STYLE_FIELD_KEYS[idx]] = readTagged(r);
  }
  const extraCount = r.varint();
  for (let i = 0; i < extraCount; i += 1) {
    const key = readUtf8Str(r);
    out[key] = readTagged(r);
  }
  return out;
}

function readUtf8Str(r) {
  const len = r.varint();
  const slice = r.raw(len);
  return decodeUtf8(slice);
}

function readTagged(r) {
  const tag = r.u8();
  if (tag === 0) return null;
  if (tag === 1) return readUtf8Str(r);
  if (tag === 2) return r.f64();
  if (tag === 3) {
    const b = r.u8();
    assert.ok(b === 0 || b === 1);
    return b === 1;
  }
  throw new Error(`unknown tag ${tag}`);
}

function decodeTextBundleFromReader(r) {
  const text = readUtf8Str(r);
  const hasInline = r.u8();
  assert.equal(hasInline, 0, 'offline baked TextBundle uses inline=null');
  let textMetrics = null;
  if (r.u8()) {
    textMetrics = {
      width: r.f32(), ascent: r.f32(), descent: r.f32(),
      normalLineHeight: r.u8() ? r.f32() : null,
      xHeight: r.f32(), strutAscent: r.f32(), lineAscent: r.f32(), lineBoxHeight: r.f32(),
    };
  }
  let fontMetrics = null;
  if (r.u8()) {
    fontMetrics = {
      ascent: r.f32(), descent: r.f32(), strutAscent: r.f32(),
      normalLineHeight: r.u8() ? r.f32() : null,
      lineAscent: r.f32(), lineBoxHeight: r.f32(),
      primaryNormalLineHeight: r.u8() ? r.f32() : null,
      primaryLineAscent: r.u8() ? r.f32() : null,
    };
  }
  const metricsRev = r.u32();
  return { text, inline: null, textMetrics, fontMetrics, metricsRev };
}

function decodeTemplateIntoPlan(lf, meta, idxHint = 0) {
  const bytes = lf.bytes;
  const r = new ByteReader(bytes);
  const magic = r.raw(4);
  assert.deepEqual(Array.from(magic), [0x4c, 0x4b, 0x32, 0x00]);
  assert.equal(r.u16(), 2);
  assert.equal(r.u8(), 1, 'self-contained template is kind=1 Delta');
  r.u8();
  r.u32();
  const width = r.f32();
  const height = r.f32();
  const dpr = r.f32();
  const treeKey = readUtf8Str(r);

  const opCount = r.varint();
  const stylesById = new Map();
  const textsById = new Map();
  const records = [];
  for (let k = 0; k < opCount; k += 1) {
    const op = r.u8();
    if (op === 0x09) {
      const id = r.varint5();
      stylesById.set(id, decodeTypedStyleFromReader(r));
    } else if (op === 0x0a) {
      const id = r.varint5();
      textsById.set(id, decodeTextBundleFromReader(r));
    } else if (op === 0x02) {
      const id = r.varint5();
      const parentRaw = r.varint5();
      const order = r.varint();
      const styleId = r.varint5();
      const textRef = r.varint5();
      const tag = readUtf8Str(r);
      const colSpan = r.varint();
      const rowSpan = r.varint();
      const flags = r.u8();
      let intrinsic = null;
      if (flags & 1) intrinsic = [r.f32(), r.f32()];
      records.push({ id, parentRaw, order, styleId, textRef, tag, colSpan, rowSpan, intrinsic });
    } else {
      throw new Error(`unexpected opcode 0x${op.toString(16)}`);
    }
  }
  assert.equal(r.offset, bytes.byteLength, 'template byte cursor consumes exact frame length');

  const indexById = new Map(records.map((rec, idx) => [rec.id, idx]));
  const nodes = records.map((rec, i) => ({
    localIndex: i,
    parentLocalIndex: rec.parentRaw === 0xffffffff ? null : indexById.get(rec.parentRaw),
    tag: rec.tag,
    order: rec.order,
    style: stylesById.get(rec.styleId),
    textBundle: textsById.get(rec.textRef),
    ...(rec.intrinsic ? { intrinsic: rec.intrinsic } : {}),
  }));
  return {
    nodes,
    frame: {
      frameIndex: meta && meta.frameIndex !== undefined ? meta.frameIndex : idxHint,
      gameId: meta ? meta.gameId : '',
      templateSourceId: meta ? meta.templateSourceId : '',
      treeKey,
      viewport: { width, height, dpr },
      bytes,
      slots: lf.slots,
    },
  };
}
