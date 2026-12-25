import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { openContainer } from '../../src/ir/container.mjs';
import {
  DEFAULT_ENGINE_HASH,
  DEFAULT_FONT_PROFILE_HASH,
  DEFAULT_SCHEMA_HASH,
  MAGIC,
  FORMAT_VERSION,
  U32_NONE,
  INTRINSIC_WIDTH_PROOF_VERSION,
  compileAir1Package,
  verifyCompiledPackage,
} from './compile-templates.mjs';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

export const SYNTHETIC_SLOT_OFFSETS_MODE = 'synthetic-layout-v1';
export const SLOT_OFFSETS_MODE = SYNTHETIC_SLOT_OFFSETS_MODE;
export const FROM_M0A_MANIFEST_SCHEMA_VERSION = 'compiled-ir-manifest-1';
export const NODE_FLAG_SYNTHETIC_PARENT_LINK = 0x02;

const TOOLS_COMPILER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(TOOLS_COMPILER_DIR, '..', '..');
export const DEFAULT_M0A_REPORT_PATH = path.join(AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json');
export const DEFAULT_COMPILED_IR_DIR = path.join(AUDIT_ROOT, 'reports', 'compiled-ir');

// Deterministic projection of M0a's 5 static slot buckets onto the 5 runtime slot kinds (1..5).
// This projection and every byteOffset produced here are SYNTHETIC placeholders: the static M0a
// report only counts slots by kind and does NOT contain measured field byte offsets from CSS/layout.
export const M0A_SLOT_PROJECTION = Object.freeze({
  TextSlot: Object.freeze({ kind: 'text', targetType: 'u32', order: 0, note: 'text string-pool index placeholder (u32)' }),
  AttrSlot: Object.freeze({ kind: 'state', targetType: 'u32', order: 1, note: 'attribute/state key placeholder (u32); src attrs projected to image handle slot' }),
  ClassSlot: Object.freeze({ kind: 'state', targetType: 'u32', order: 2, note: 'class-driven discrete state slot placeholder (u32)' }),
  StyleSlot: Object.freeze({ kind: 'progress', targetType: 'f32', order: 3, note: 'style parameter slot placeholder (f32)' }),
  FragmentSlot: Object.freeze({ kind: 'visibility', targetType: 'u16', order: 4, note: 'fragment activation/visibility placeholder (u16)' }),
});

const M0A_SLOT_TYPE_ORDER = ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];
const VIEW_OF_TARGET_TYPE = Object.freeze({ f32: 'f32', u32: 'u32', u16: 'u16', u8: 'u8' });
const BPE_OF_TARGET_TYPE = Object.freeze({ f32: 4, u32: 4, u16: 2, u8: 1 });

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeReportBytesLf(bytes) {
  const text = Buffer.from(bytes).toString('utf8').replace(/\r\n?/g, '\n');
  return Buffer.from(text, 'utf8');
}

function hex32(v) {
  return `0x${(v >>> 0).toString(16).padStart(8, '0')}`;
}

// Parse `root(tag.a.b(),tag2(...),...)` shape signature emitted by audit/tools/m0/skeleton.mjs.
export function parseComponentShapeSignature(signature) {
  if (typeof signature !== 'string' || signature.length === 0) {
    throw new TypeError('parseComponentShapeSignature: expected non-empty string');
  }
  let pos = 0;
  const parseNode = () => {
    const start = pos;
    while (pos < signature.length && signature[pos] !== '(' && signature[pos] !== ')' && signature[pos] !== ',' && signature[pos] !== '.') {
      pos += 1;
    }
    const tag = signature.slice(start, pos);
    if (!tag) throw new Error(`parseComponentShapeSignature: missing tag at offset ${pos}`);
    const classes = [];
    while (signature[pos] === '.') {
      pos += 1;
      const cStart = pos;
      while (pos < signature.length && signature[pos] !== '(' && signature[pos] !== ')' && signature[pos] !== ',' && signature[pos] !== '.') {
        pos += 1;
      }
      const cls = signature.slice(cStart, pos);
      if (cls) classes.push(cls);
    }
    const node = { tag, classes, children: [] };
    if (signature[pos] === '(') {
      pos += 1;
      if (signature[pos] === ')') {
        pos += 1;
        return node;
      }
      for (;;) {
        node.children.push(parseNode());
        if (signature[pos] === ',') {
          pos += 1;
          continue;
        }
        if (signature[pos] === ')') {
          pos += 1;
          break;
        }
        throw new Error(`parseComponentShapeSignature: unexpected '${signature[pos]}' at offset ${pos}`);
      }
    }
    return node;
  };

  const root = parseNode();
  if (pos !== signature.length) throw new Error(`parseComponentShapeSignature: trailing characters at ${pos}`);
  if (root.tag !== 'root') throw new Error(`parseComponentShapeSignature: expected outer 'root', got '${root.tag}'`);
  return root.children;
}

// Flatten top-level element forest in BFS order so every parent's direct children occupy a
// contiguous index range [childStartIndex, childStartIndex + childCount) as required by docs/02 SEC_NODES.
function buildNodesFromShapeSignature(signature, expectedElementCount) {
  const topLevel = parseComponentShapeSignature(signature);
  const flat = [];
  const indexOfNode = new Map();
  const queue = [];

  for (const top of topLevel) {
    indexOfNode.set(top, flat.length);
    flat.push({
      node: top,
      parentLocalIndex: U32_NONE,
      childStartIndex: 0,
      childCount: 0,
      childIndices: [],
      firstSlotLocalIdx: 0,
      slotLocalCount: 0,
    });
    queue.push(top);
  }

  for (let q = 0; q < queue.length; q += 1) {
    const orig = queue[q];
    const parentIdx = indexOfNode.get(orig);
    for (const child of orig.children) {
      indexOfNode.set(child, flat.length);
      flat.push({
        node: child,
        parentLocalIndex: parentIdx,
        childStartIndex: 0,
        childCount: 0,
        childIndices: [],
        firstSlotLocalIdx: 0,
        slotLocalCount: 0,
      });
      queue.push(child);
      flat[parentIdx].childIndices.push(flat.length - 1);
    }
  }

  const result = flat.map((rec, i) => {
    const kids = rec.childIndices;
    return {
      localIndex: i,
      parentLocalIndex: rec.parentLocalIndex,
      tag: rec.node.tag,
      staticClasses: rec.node.classes.slice(),
      childIndices: kids,
      childStartIndex: kids.length > 0 ? kids[0] : i,
      childCount: kids.length,
      firstSlotLocalIdx: 0,
      slotLocalCount: 0,
    };
  });

  for (const rec of result) {
    for (let k = 0; k < rec.childIndices.length; k += 1) {
      if (rec.childIndices[k] !== rec.childStartIndex + k) {
        throw new Error('internal BFS node order did not produce contiguous child indices');
      }
    }
  }

  if (result.length !== expectedElementCount) {
    throw new Error(`componentShapeSignature element count ${result.length} != skeletonElementCount ${expectedElementCount} (${signature})`);
  }

  return result;
}

function alignUp(value, align) {
  return Math.ceil(value / align) * align;
}

function projectAttrSlot(evidenceItem) {
  if (evidenceItem && evidenceItem.attrName === 'src') {
    return { kind: 'image', targetType: 'u32', projectionNote: 'src attribute projected to image slot handle placeholder' };
  }
  return M0A_SLOT_PROJECTION.AttrSlot;
}

// Convert one M0a topTemplates item into a compileAir1Package template descriptor + synthetic offset audit record.
export function templateFromM0aEntry(entry, context = {}) {
  if (!entry || typeof entry !== 'object') throw new TypeError('templateFromM0aEntry: entry must be an object');
  const gameId = context.gameId || entry.gameId;
  const label = `${gameId || 'unknown'}:${entry.templateSourceId || 'unknown'}`;

  if (typeof entry.templateSourceId !== 'string' || !entry.templateSourceId) {
    throw new TypeError(`${label}: missing templateSourceId`);
  }
  const skeletonElementCount = Number.isInteger(entry.skeletonElementCount) ? entry.skeletonElementCount : 0;
  const signature = entry.componentShapeSignature || entry.tagShapeKey;
  let nodes = buildNodesFromShapeSignature(signature, skeletonElementCount);

  const slotCounts = entry.slotCounts || {};
  if (!isPlainObject(slotCounts)) throw new TypeError(`${label}: slotCounts must be an object`);
  for (const key of Object.keys(slotCounts)) {
    if (!M0A_SLOT_TYPE_ORDER.includes(key)) {
      throw new Error(`${label}: unknown slotCounts bucket '${key}' (allowed: ${M0A_SLOT_TYPE_ORDER.join(', ')})`);
    }
  }
  const declaredSlotTotal = M0A_SLOT_TYPE_ORDER.reduce((acc, k) => {
    const c = slotCounts[k] || 0;
    if (!Number.isInteger(c) || c < 0) throw new RangeError(`${label}: invalid slotCounts.${k}=${c}`);
    return acc + c;
  }, 0);
  if (entry.slotTotal !== undefined && entry.slotTotal !== null && entry.slotTotal !== declaredSlotTotal) {
    throw new RangeError(`${label}: slotTotal ${entry.slotTotal} disagrees with sum of slotCounts ${declaredSlotTotal}`);
  }
  const slotsWithOrigin = [];
  for (const m0aType of M0A_SLOT_TYPE_ORDER) {
    const count = slotCounts[m0aType] || 0;
    if (!Number.isInteger(count) || count < 0) throw new RangeError(`${label}: invalid slotCounts.${m0aType}=${count}`);
    const evidenceList = Array.isArray(entry.variationEvidence)
      ? entry.variationEvidence.filter((e) => e && e.slotType === m0aType)
      : [];
    for (let k = 0; k < count; k += 1) {
      const ev = evidenceList[k] || null;
      const proj = m0aType === 'AttrSlot' ? projectAttrSlot(ev) : M0A_SLOT_PROJECTION[m0aType];
      slotsWithOrigin.push({
        m0aSlotType: m0aType,
        m0aOrdinalInKind: k,
        kind: proj.kind,
        targetType: proj.targetType,
        attrName: ev && typeof ev.attrName === 'string' && /^[A-Za-z_:][A-Za-z0-9_:.-]*$/.test(ev.attrName) ? ev.attrName : null,
        ownerNodeLocalIndex: 0,
      });
    }
  }

  // Deterministic node ownership: round-robin ordinal across skeleton nodes, then stable-sort by
  // (ownerNodeLocalIndex, originalSlotOrdinal) so each node's slots form a contiguous slice in SEC_SLOTS.
  const nodeTotal = nodes.length;
  for (let i = 0; i < slotsWithOrigin.length; i += 1) {
    slotsWithOrigin[i].originalOrdinal = i;
    slotsWithOrigin[i].ownerNodeLocalIndex = nodeTotal > 0 ? i % nodeTotal : 0;
  }
  slotsWithOrigin.sort((a, b) => (a.ownerNodeLocalIndex - b.ownerNodeLocalIndex) || (a.originalOrdinal - b.originalOrdinal));

  const cursors = { f32: 0, u32: 0, u16: 0, u8: 0 };
  const usedRanges = { f32: [], u32: [], u16: [], u8: [] };
  const nameCounters = new Map();
  const slots = [];
  const syntheticSlotOffsets = [];

  for (let i = 0; i < slotsWithOrigin.length; i += 1) {
    const item = slotsWithOrigin[i];
    const bpe = BPE_OF_TARGET_TYPE[item.targetType];
    const view = VIEW_OF_TARGET_TYPE[item.targetType];
    const byteOffset = alignUp(cursors[view], bpe);
    cursors[view] = byteOffset + bpe;
    for (const [a, b] of usedRanges[view]) {
      if (byteOffset < b && byteOffset + bpe > a) {
        throw new Error(`${label}: internal synthetic offset overlap at ${byteOffset}`);
      }
    }
    usedRanges[view].push([byteOffset, byteOffset + bpe]);

    const baseName = item.attrName && item.m0aSlotType === 'AttrSlot'
      ? `AttrSlot_${item.attrName}_${item.m0aOrdinalInKind}`
      : `${item.m0aSlotType}_${item.m0aOrdinalInKind}`;
    const seenCount = nameCounters.get(baseName) || 0;
    nameCounters.set(baseName, seenCount + 1);
    const name = seenCount === 0 ? baseName : `${baseName}__${seenCount}`;

    const slotDesc = {
      name,
      kind: item.kind,
      targetType: item.targetType,
      byteOffset,
      ownerNodeLocalIndex: item.ownerNodeLocalIndex,
      capacity: 1,
      flags: 0,
    };
    if (item.kind === 'progress') {
      slotDesc.min = 0;
      slotDesc.max = 1;
    } else if (item.kind === 'visibility') {
      slotDesc.min = 0;
      slotDesc.max = 1;
    }
    slots.push(slotDesc);
    syntheticSlotOffsets.push({
      slotIndex: i,
      localSlotIndex: i,
      name,
      ownerNodeLocalIndex: item.ownerNodeLocalIndex,
      m0aSlotType: item.m0aSlotType,
      kind: item.kind,
      targetType: item.targetType,
      byteOffset,
      byteLength: bpe,
      viewKey: view,
      source: SYNTHETIC_SLOT_OFFSETS_MODE,
    });
  }

  // Attach contiguous per-node slot ranges to skeleton nodes.
  for (let n = 0; n < nodes.length; n += 1) {
    const nodeSlots = slotsWithOrigin.map((s, idx) => (s.ownerNodeLocalIndex === n ? idx : -1)).filter((idx) => idx >= 0);
    if (nodeSlots.length > 0) {
      nodes[n].firstSlotLocalIdx = nodeSlots[0];
      nodes[n].slotLocalCount = nodeSlots.length;
    } else {
      nodes[n].firstSlotLocalIdx = 0;
      nodes[n].slotLocalCount = 0;
    }
  }

  const nodeRecords = nodes.map((n) => {
    // For multi-root forests, non-first roots carry parentLocalIndex = U32_NONE.
    // childStartIndex = first direct child local index (or self index when leaf), childCount = direct child count.
    const childStartIndex = n.childIndices.length > 0 ? n.childIndices[0] : n.localIndex;
    return {
      parentLocalIndex: n.parentLocalIndex === U32_NONE ? null : n.parentLocalIndex,
      tag: n.tag,
      staticClasses: n.staticClasses,
      childStartIndex,
      childCount: n.childIndices.length,
      firstSlotLocalIdx: n.firstSlotLocalIdx,
      slotLocalCount: n.slotLocalCount,
      nodeFlags: 0,
    };
  });

  // Strings that are pure identifiers/metadata (never source expressions like expr/loopSourceText).
  const stringsExtra = [];
  if (typeof entry.componentShapeKey === 'string' && entry.componentShapeKey) stringsExtra.push(entry.componentShapeKey);
  if (typeof entry.componentShapeSignature === 'string' && entry.componentShapeSignature) stringsExtra.push(entry.componentShapeSignature);

  const template = {
    templateSourceId: entry.templateSourceId,
    variantKey: 'default',
    componentShapeKey: entry.componentShapeKey || '',
    componentShapeSignature: entry.componentShapeSignature || '',
    skeletonElementCount,
    nodeCount: nodeRecords.length,
    nodes: nodeRecords,
    slots,
    slotOffsetsMode: SYNTHETIC_SLOT_OFFSETS_MODE,
    statePatches: [],
    flags: 0,
  };

  const perTemplateAudit = {
    templateIndex: context.templateIndex !== undefined ? context.templateIndex : null,
    templateSourceId: entry.templateSourceId,
    variantKey: template.variantKey,
    rank: entry.rank !== undefined ? entry.rank : null,
    file: entry.file || (entry.location ? entry.location.file : null),
    startLine: entry.startLine !== undefined ? entry.startLine : (entry.location ? entry.location.line : null),
    startColumn: entry.startColumn !== undefined ? entry.startColumn : (entry.location ? entry.location.column : null),
    fragmentKind: entry.fragmentKind || null,
    componentShapeKey: entry.componentShapeKey || null,
    componentShapeSignature: entry.componentShapeSignature || null,
    skeletonElementCount,
    nodeCount: nodeRecords.length,
    slotCount: slots.length,
    m0aSlotCounts: Object.assign({ TextSlot: 0, AttrSlot: 0, ClassSlot: 0, StyleSlot: 0, FragmentSlot: 0 }, slotCounts),
    slotTotalReported: entry.slotTotal !== undefined ? entry.slotTotal : slots.length,
    slotOffsetsMode: SYNTHETIC_SLOT_OFFSETS_MODE,
    syntheticSlotOffsets: syntheticSlotOffsets.map((s) => ({
      slotIndex: s.slotIndex,
      ownerNodeLocalIndex: s.ownerNodeLocalIndex,
      m0aSlotType: s.m0aSlotType,
      kind: s.kind,
      targetType: s.targetType,
      byteOffset: s.byteOffset,
      byteLength: s.byteLength,
    })),
    m0aProjectionNotes: {
      evidenceCountInReport: Array.isArray(entry.variationEvidence) ? entry.variationEvidence.length : 0,
      slotsDerivedFromSlotCounts: true,
      expressionsIncludedInBinary: false,
    },
  };

  return { template, stringsExtra, audit: perTemplateAudit };
}

// Deterministic SHA-256 over the source-identity tuples recorded in M0a for a game.
// Pure repository-local input -> identical across machines with or without external games/ checkout.
function computeGameSourceSha256(gameId, gitCommit, entries) {
  const tuples = entries.map((t) => ({
    gameId,
    gitCommit: gitCommit || null,
    templateSourceId: t.templateSourceId,
    file: t.file,
    startLine: t.startLine,
    startColumn: t.startColumn,
    componentShapeKey: t.componentShapeKey || null,
    componentShapeSignature: t.componentShapeSignature || null,
    skeletonElementCount: t.skeletonElementCount,
    slotCounts: t.slotCounts || null,
    slotTotal: t.slotTotal,
  }));
  return sha256Hex(Buffer.from(JSON.stringify(tuples), 'utf8'));
}

export function compileM0aReportToAir1(m0aReport, options = {}) {
  if (!m0aReport || typeof m0aReport !== 'object' || !Array.isArray(m0aReport.games)) {
    throw new TypeError('compileM0aReportToAir1: expected parsed m0a-results.json with games array');
  }
  const reportBytes = options.reportBytes
    ? normalizeReportBytesLf(options.reportBytes)
    : Buffer.from(JSON.stringify(m0aReport), 'utf8');
  const sourceReportSha256 = sha256Hex(reportBytes);
  const sourceSchemaVersion = m0aReport.schemaVersion || null;

  const hashes = {
    schemaHash: options.schemaHash !== undefined ? options.schemaHash : DEFAULT_SCHEMA_HASH,
    engineHash: options.engineHash !== undefined ? options.engineHash : DEFAULT_ENGINE_HASH,
    fontProfileHash: options.fontProfileHash !== undefined ? options.fontProfileHash : DEFAULT_FONT_PROFILE_HASH,
  };

  const compiledGames = [];
  const binaryFiles = new Map();
  let totalTemplates = 0;
  let totalSlots = 0;
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  const seenGameIds = new Set();
  for (const g of m0aReport.games) {
    if (!g || typeof g.id !== 'string' || !g.id.trim()) throw new TypeError('compileM0aReportToAir1: each game entry requires a non-empty string id');
    const gameId = g.id;
    if (gameId !== gameId.trim() || gameId === '.' || gameId === '..' || /[/\\]/.test(gameId) || gameId.includes('\0')) {
      throw new Error(`compileM0aReportToAir1: invalid game id '${gameId}' (path separators and dot segments are not allowed)`);
    }
    if (seenGameIds.has(gameId)) throw new Error(`compileM0aReportToAir1: duplicate game id '${gameId}'`);
    seenGameIds.add(gameId);
    const topTemplates = Array.isArray(g.topTemplates) ? g.topTemplates : [];

    // Preserve report order (already rank-sorted); resolve parentTemplateSourceId -> templateIndex for variantOfTemplateId.
    const indexBySourceId = new Map();
    topTemplates.forEach((t, i) => {
      if (!indexBySourceId.has(t.templateSourceId)) indexBySourceId.set(t.templateSourceId, i);
    });

    const templates = [];
    const stringsExtra = [];
    const perTemplateAudit = [];

    for (let i = 0; i < topTemplates.length; i += 1) {
      const entry = topTemplates[i];
      const built = templateFromM0aEntry(entry, { gameId, templateIndex: i });
      if (entry.parentTemplateSourceId && indexBySourceId.has(entry.parentTemplateSourceId)) {
        const parentIdx = indexBySourceId.get(entry.parentTemplateSourceId);
        if (parentIdx !== i) built.template.variantOfTemplateId = parentIdx;
      }
      templates.push(built.template);
      stringsExtra.push(...built.stringsExtra);
      perTemplateAudit.push(built.audit);
    }

    const pkgInput = {
      templates,
      stringsExtra,
      hashes,
      // SEC_DRAW_PLAN (0x0006) is emitted as a present, empty section (elementCount=0):
      // the static M0a report contains slot counts and tag skeletons, not prebaked draw primitives.
      drawPlan: [],
    };
    if (options.intrinsicWidthProof !== undefined) pkgInput.intrinsicWidthProof = options.intrinsicWidthProof;
    if (options.intrinsicWidthProofPolicy !== undefined) pkgInput.intrinsicWidthProofPolicy = options.intrinsicWidthProofPolicy;
    if (options.styleRules !== undefined) pkgInput.styleRules = options.styleRules;
    if (options.styleContext !== undefined) pkgInput.styleContext = options.styleContext;
    if (options.intrinsicWidthProofOptions !== undefined) pkgInput.intrinsicWidthProofOptions = options.intrinsicWidthProofOptions;

    const arrayBuffer = compileAir1Package(pkgInput);
    const intrinsicProofs = arrayBuffer.intrinsicProofs || null;
    const intrinsicProofSummary = arrayBuffer.intrinsicProofSummary || null;
    if (intrinsicProofs && Array.isArray(intrinsicProofs)) {
      for (const p of intrinsicProofs) {
        if (perTemplateAudit[p.templateIndex]) {
          if (!Array.isArray(perTemplateAudit[p.templateIndex].intrinsicWidthProofs)) {
            perTemplateAudit[p.templateIndex].intrinsicWidthProofs = [];
          }
          perTemplateAudit[p.templateIndex].intrinsicWidthProofs.push(p);
        }
      }
    }
    const bytes = new Uint8Array(arrayBuffer);
    const verified = verifyCompiledPackage(bytes, { expected: hashes });
    const container = openContainer(bytes);

    if (container.magic !== MAGIC || container.formatVersion !== FORMAT_VERSION) {
      throw new Error(`${gameId}: internal magic/version check failed`);
    }
    if (verified.templateCount !== templates.length) {
      throw new Error(`${gameId}: verified templateCount ${verified.templateCount} != input ${templates.length}`);
    }

    const fileName = `${gameId}.air1`;
    const relFile = `bin/${fileName}`;
    const sha256 = sha256Hex(bytes);
    const gz = gzipSync(bytes, { level: 9 });
    const sourceSha256 = computeGameSourceSha256(gameId, g.gitCommit || null, topTemplates);
    const slotTotalCompiled = verified.slotCount;
    totalTemplates += verified.templateCount;
    totalSlots += slotTotalCompiled;
    totalRawBytes += bytes.byteLength;
    totalGzipBytes += gz.byteLength;

    binaryFiles.set(relFile, bytes);

    const compiledGame = {
      gameId,
      file: relFile,
      fileName,
      sha256,
      byteLength: bytes.byteLength,
      rawByteLength: bytes.byteLength,
      gzipByteLength: gz.byteLength,
      compressedByteLengthGzip: gz.byteLength,
      compression: {
        inPackageFormat: 'uncompressed-raw-air1',
        note: 'Package keeps raw uncompressed AIR1 bytes for zero-inflate direct loading; gzipByteLength is size-budget reference only.',
      },
      templateCount: verified.templateCount,
      slotTotal: slotTotalCompiled,
      slotCount: slotTotalCompiled,
      nodeCount: verified.templates.reduce((acc, t) => acc + t.nodeCount, 0),
      statePatchCount: verified.stateCount,
      stringCount: verified.stringCount,
      sectionCount: verified.sectionCount,
      sectionTypes: verified.sectionTypes,
      schemaHash: container.schemaHash,
      schemaHashHex: hex32(container.schemaHash),
      engineHash: container.engineHash,
      engineHashHex: hex32(container.engineHash),
      fontProfileHash: container.fontProfileHash,
      fontProfileHashHex: hex32(container.fontProfileHash),
      sourceBinding: {
        sourceSha256,
        sourceSha256Basis: 'sha256(JSON of per-template M0a source-identity tuples: gameId, gitCommit, templateSourceId, file, line, col, componentShapeKey, componentShapeSignature, skeletonElementCount, slotCounts, slotTotal)',
        sourceReportSha256,
        sourceReportSchemaVersion: sourceSchemaVersion,
        sourceCommit: g.gitCommit || null,
        gitCommit: g.gitCommit || null,
        sourceTreeDirty: g.sourceTreeDirty === undefined ? null : Boolean(g.sourceTreeDirty),
      },
      m0aCoverage: {
        topTemplatesCount: topTemplates.length,
        topTemplatesTotalAvailable: g.topTemplatesTotalAvailable !== undefined ? g.topTemplatesTotalAvailable : topTemplates.length,
        topListLimit: g.topListLimit !== undefined ? g.topListLimit : null,
        allAvailableTopTemplatesCompiled: topTemplates.length === (g.topTemplatesTotalAvailable !== undefined ? g.topTemplatesTotalAvailable : topTemplates.length),
      },
      slotOffsetsMode: SYNTHETIC_SLOT_OFFSETS_MODE,
      syntheticSlotOffsetsMode: SYNTHETIC_SLOT_OFFSETS_MODE,
      syntheticSlotOffsets: true,
      m0aSlotCountsTotal: M0A_SLOT_TYPE_ORDER.reduce((acc, k) => {
        acc[k] = topTemplates.reduce((s, t) => s + ((t.slotCounts && t.slotCounts[k]) || 0), 0);
        return acc;
      }, {}),
      templates: perTemplateAudit,
    };
    if (intrinsicProofSummary !== null) {
      compiledGame.intrinsicProofSummary = intrinsicProofSummary;
    }
    compiledGames.push(compiledGame);
  }

  const manifest = {
    schemaVersion: FROM_M0A_MANIFEST_SCHEMA_VERSION,
    format: 'AIR1',
    formatVersion: FORMAT_VERSION,
    compiler: 'audit/tools/compiler/from-m0a.mjs + compileAir1Package (buildContainer)',
    binaryFormat: {
      containerMagic: MAGIC,
      sectionSchemaSource: 'audit/docs/02-IR-SPEC-AND-SLOTS.md §8.4 (+ M27 loader extension sections 0x0014/0x0015/0x0020..0x0022)',
      stringsEncoding: 'UTF-16 code-unit pool (src/ir/container.mjs encodeStringPool format)',
      compression: 'none (raw .air1 bytes; no runtime inflate)',
      drawPlanStatus: 'SEC_DRAW_PLAN (0x0006) is emitted with elementCount=0 because M0a static report has no prebaked draw primitives; populate in Editor prebake milestone.',
      statePatchStatus: 'SEC_STATE_PATCH_DIR / SEC_STATE_PATCH_OPS / SEC_STATE_META_EXT are emitted with 0 records because M0a static report has no precomputed state patches.',
      executableCodeInPackage: false,
      sourceExpressionsInStringPool: false,
      sectionTypes: {
        SEC_ENV_BIND: '0x0001',
        SEC_STRINGS: '0x0002',
        SEC_TEMPLATES: '0x0003',
        SEC_NODES: '0x0004',
        SEC_SLOTS: '0x0005',
        SEC_DRAW_PLAN: '0x0006',
        SEC_STATE_PATCH_DIR: '0x0007',
        SEC_STATE_PATCH_OPS: '0x0008',
        SEC_STYLE_POOL_F32: '0x000F',
        SEC_STYLE_POOL_U32: '0x0010',
        SEC_STYLE_POOL_U16: '0x0014',
        SEC_STYLE_POOL_U8: '0x0015',
        SEC_TEMPLATE_EXT: '0x0020',
        SEC_SLOT_META_EXT: '0x0021',
        SEC_STATE_META_EXT: '0x0022',
      },
    },
    source: {
      reportPath: 'reports/m0a/m0a-results.json',
      sha256: sourceReportSha256,
      sourceReportSha256,
      schemaVersion: sourceSchemaVersion,
      sourceSchemaVersion,
      gamesRootRecorded: m0aReport.gamesRoot || null,
      gamesRequested: Array.isArray(m0aReport.gamesRequested) ? m0aReport.gamesRequested.slice() : null,
    },
    slotOffsetsMode: SYNTHETIC_SLOT_OFFSETS_MODE,
    syntheticSlotOffsetsMode: SYNTHETIC_SLOT_OFFSETS_MODE,
    syntheticSlotOffsets: true,
    slotOffsetsDisclaimer: 'SYNTHETIC SLOT OFFSETS (synthetic-layout-v1): the static M0a report only counts slots by bucket (TextSlot/AttrSlot/ClassSlot/StyleSlot/FragmentSlot) and does NOT provide measured per-slot CSS/layout field byte offsets. Byte offsets here are assigned deterministically per TypedArray view block (u32/u16/f32 cursors starting at 0, aligned to element size, non-overlapping within each view). They are NOT measured offsets from resolved computed styles and MUST be replaced by real Editor-baked offsets before pixel-accurate mounting.',
    syntheticLayoutRule: {
      mode: SYNTHETIC_SLOT_OFFSETS_MODE,
      bucketOrder: M0A_SLOT_TYPE_ORDER,
      nodeOwnership: 'slot ordinal i -> ownerNodeLocalIndex = i % nodeCount, then stable sort by (ownerNodeLocalIndex, originalOrdinal) so per-node slot slices are contiguous',
      cursorRule: 'separate cursor per TypedArray view (f32/u32/u16), start=0, byteOffset=alignUp(cursor, bpe), cursor+=bpe; non-overlapping within each view',
      m0aBucketProjection: {
        TextSlot: { kind: 'text', targetType: 'u32' },
        AttrSlot: { kind: 'state', targetType: 'u32', srcAttrException: { kind: 'image', targetType: 'u32' } },
        ClassSlot: { kind: 'state', targetType: 'u32' },
        StyleSlot: { kind: 'progress', targetType: 'f32', min: 0, max: 1 },
        FragmentSlot: { kind: 'visibility', targetType: 'u16', min: 0, max: 1 },
      },
    },
    hashes: {
      schemaHash: typeof hashes.schemaHash === 'number' ? hashes.schemaHash : null,
      engineHash: typeof hashes.engineHash === 'number' ? hashes.engineHash : null,
      fontProfileHash: typeof hashes.fontProfileHash === 'number' ? hashes.fontProfileHash : null,
      schemaHashHex: typeof hashes.schemaHash === 'number' ? hex32(hashes.schemaHash) : null,
      engineHashHex: typeof hashes.engineHash === 'number' ? hex32(hashes.engineHash) : null,
      fontProfileHashHex: typeof hashes.fontProfileHash === 'number' ? hex32(hashes.fontProfileHash) : null,
    },
    totals: {
      gameCount: compiledGames.length,
      templateCount: totalTemplates,
      slotCount: totalSlots,
      totalTemplates,
      totalSlots,
      rawByteLength: totalRawBytes,
      gzipByteLength: totalGzipBytes,
    },
    games: compiledGames,
  };

  const hasIntrinsicProofSummary = compiledGames.some((gm) => gm.intrinsicProofSummary != null);
  if (hasIntrinsicProofSummary) {
    manifest.intrinsicProofSummary = {
      version: INTRINSIC_WIDTH_PROOF_VERSION,
      enabled: true,
      games: compiledGames.map((gm) => ({
        gameId: gm.gameId,
        intrinsicProofSummary: gm.intrinsicProofSummary || null,
      })),
    };
  }

  return { manifest, binaryFiles };
}

export function loadM0aReport(reportPath = DEFAULT_M0A_REPORT_PATH) {
  const abs = path.resolve(reportPath);
  const reportBytes = normalizeReportBytesLf(fs.readFileSync(abs));
  return { report: JSON.parse(reportBytes.toString('utf8')), reportBytes, absolutePath: abs };
}

export function writeCompiledIrArtifacts(options = {}) {
  const reportPath = options.reportPath || DEFAULT_M0A_REPORT_PATH;
  const outDir = path.resolve(options.outDir || DEFAULT_COMPILED_IR_DIR);
  const loaded = options.m0aReport
    ? { report: options.m0aReport, reportBytes: options.reportBytes || Buffer.from(JSON.stringify(options.m0aReport)), absolutePath: reportPath }
    : loadM0aReport(reportPath);

  const { manifest, binaryFiles } = compileM0aReportToAir1(loaded.report, {
    reportBytes: loaded.reportBytes,
    schemaHash: options.schemaHash,
    engineHash: options.engineHash,
    fontProfileHash: options.fontProfileHash,
    intrinsicWidthProof: options.intrinsicWidthProof,
    intrinsicWidthProofPolicy: options.intrinsicWidthProofPolicy,
    styleRules: options.styleRules,
    styleContext: options.styleContext,
    intrinsicWidthProofOptions: options.intrinsicWidthProofOptions,
  });

  const binDir = path.join(outDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  // Remove stale .air1 files for games no longer in the report only inside our own bin directory.
  const expectedFiles = new Set();
  for (const [rel, bytes] of binaryFiles) {
    const abs = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
    expectedFiles.add(path.basename(rel));
  }
  if (options.pruneStale !== false && fs.existsSync(binDir)) {
    for (const name of fs.readdirSync(binDir).slice().sort()) {
      if (name.endsWith('.air1') && !expectedFiles.has(name)) {
        fs.unlinkSync(path.join(binDir, name));
      }
    }
  }

  const manifestPath = path.join(outDir, 'manifest.json');
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(manifestPath, manifestText, 'utf8');

  return {
    outDir,
    manifestPath,
    manifest,
    manifestSha256: sha256Hex(Buffer.from(manifestText, 'utf8')),
    binaryFiles,
    games: manifest.games.map((g) => {
      const bytes = fs.readFileSync(path.join(outDir, g.file));
      const verify = verifyCompiledPackage(bytes, { expected: manifest.hashes });
      return {
        gameId: g.gameId,
        path: path.join(outDir, g.file),
        sha256Matches: sha256Hex(bytes) === g.sha256,
        roundTripTemplateCount: verify.templateCount,
        roundTripSlotCount: verify.slotCount,
        byteLength: bytes.byteLength,
        gzipByteLength: g.gzipByteLength,
        slotOffsetsMode: g.slotOffsetsMode,
      };
    }),
  };
}

export function parseCompilerCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    reportPath: DEFAULT_M0A_REPORT_PATH,
    outDir: DEFAULT_COMPILED_IR_DIR,
    help: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--report' || arg === '--m0a-report') {
      if (i + 1 >= argv.length || !String(argv[i + 1]).trim()) throw new Error(`Missing value for ${arg}`);
      opts.reportPath = path.resolve(argv[++i]);
      continue;
    }
    if (arg.startsWith('--report=') || arg.startsWith('--m0a-report=')) {
      const v = arg.slice(arg.indexOf('=') + 1);
      if (!v.trim()) throw new Error(`Missing value for ${arg.startsWith('--m0a-report') ? '--m0a-report' : '--report'}`);
      opts.reportPath = path.resolve(v);
      continue;
    }
    if (arg === '--out' || arg === '--out-dir') {
      if (i + 1 >= argv.length || !String(argv[i + 1]).trim()) throw new Error(`Missing value for ${arg}`);
      opts.outDir = path.resolve(argv[++i]);
      continue;
    }
    if (arg.startsWith('--out=') || arg.startsWith('--out-dir=')) {
      const v = arg.slice(arg.indexOf('=') + 1);
      if (!v.trim()) throw new Error(`Missing value for ${arg.startsWith('--out-dir') ? '--out-dir' : '--out'}`);
      opts.outDir = path.resolve(v);
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseCompilerCliArgs(argv);
  if (opts.help) {
    process.stdout.write([
      'Usage: node tools/compiler/from-m0a.mjs [--report <m0a-results.json>] [--out <dir>] [--json]',
      'Compiles M0a topTemplates into AIR1 .air1 packages (pure data, no JS code).',
      `Note: all slot offsets use ${SYNTHETIC_SLOT_OFFSETS_MODE} (synthetic placeholder offsets, NOT measured CSS offsets).`,
      '',
    ].join('\n'));
    return null;
  }
  const result = writeCompiledIrArtifacts({ reportPath: opts.reportPath, outDir: opts.outDir });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ manifestPath: result.manifestPath, manifestSha256: result.manifestSha256, totals: result.manifest.totals, games: result.games }, null, 2)}\n`);
  } else {
    const lines = [
      `AIR1 compiled IR written to ${result.outDir}`,
      `slotOffsetsMode=${result.manifest.slotOffsetsMode} (SYNTHETIC placeholders, NOT measured CSS offsets)`,
      `manifest sha256=${result.manifestSha256}`,
    ];
    for (const g of result.games) {
      lines.push(`  ${g.gameId}: ${g.byteLength} B (gzip ref ${g.gzipByteLength} B), templates=${g.roundTripTemplateCount}, slots=${g.roundTripSlotCount}, sha256=${g.sha256Matches ? 'OK' : 'MISMATCH'}`);
    }
    lines.push(`total: templates=${result.manifest.totals.totalTemplates}, slots=${result.manifest.totals.totalSlots}, bytes=${result.manifest.totals.rawByteLength}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return result;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  }
}

export { U32_NONE };
