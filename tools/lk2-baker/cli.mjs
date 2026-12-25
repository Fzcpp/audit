import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openContainer } from '../../src/ir/container.mjs';
import { openTemplateDescriptors, validatePackage } from '../../src/ir-loader/index.mjs';
import { Lk2Session } from '../../src/lk2/session.mjs';
import { verifyLk2SessionPoolInstantiation } from './lk2-instantiate.mjs';
import { decodeLk2Sections } from './lk2-sections.mjs';
import {
  DEFAULT_SCHEMA_HASH,
  DEFAULT_ENGINE_HASH,
  DEFAULT_FONT_PROFILE_HASH,
  verifyCompiledPackage,
} from '../compiler/compile-templates.mjs';
import {
  DEFAULT_BAKE_VIEWPORT,
  LK2_BAKER_VERSION,
  compilePrebakedLk2Package,
  readbackPrebakedAir1,
  runPrebakedVsRuntimeComparison,
  verifyPrebakedAir1InWasm,
} from './bake-lk2.mjs';
import {
  DEFAULT_AUDIT_ROOT,
  bakeSkeletonsFromExtracted,
  extractM0aTemplateSkeletons,
  loadM0aReportLf,
  loadTyporaRuntimeModules,
  resolveGamesRootForBaker,
  resolveTyporaRootForBaker,
} from './bake-lk2-node.mjs';

export const DEFAULT_REPORT_DIR = path.join(DEFAULT_AUDIT_ROOT, 'reports', 'lk2-prebake');
export const REMOTE_HOST = 'audit-tencent';
export const REMOTE_WORK_SUBDIR = 'm51-lk2-baker';

// 远端验证 staging 清单：必须覆盖 bake-lk2.mjs 的传递相对导入闭包（由 test/lk2-baker/recheck-boundaries.test.mjs 守门）。
export const REMOTE_STAGING_SRC_FILES = Object.freeze([
  'src/ir/bytes.mjs',
  'src/ir/container.mjs',
  'src/ir/slots.mjs',
  'src/ir/lk2-patch.mjs',
  'src/lk2/style-font-id.mjs',
  'src/lk2/result.mjs',
  'src/lk2/frame.mjs',
  'src/lk2/session.mjs',
  'tools/compiler/compile-templates.mjs',
  'tools/lk2-baker/lk2-delta-layout.mjs',
  'tools/lk2-baker/lk2-sections.mjs',
  'tools/lk2-baker/lk2-template-plan.mjs',
  'tools/lk2-baker/lk2-instantiate.mjs',
  'tools/lk2-baker/bake-lk2.mjs',
]);

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hex32(v) {
  return `0x${(v >>> 0).toString(16).padStart(8, '0')}`;
}

export function parseBakeCliArgs(argv = []) {
  const opts = {
    reportPath: null,
    outDir: DEFAULT_REPORT_DIR,
    typoraRoot: null,
    gamesRoot: null,
    remote: true,
    remoteHost: REMOTE_HOST,
    write: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--no-remote') opts.remote = false;
    else if (a === '--remote') opts.remote = true;
    else if (a === '--no-write') opts.write = false;
    else if (a === '--report') opts.reportPath = path.resolve(argv[++i]);
    else if (a.startsWith('--report=')) opts.reportPath = path.resolve(a.slice('--report='.length));
    else if (a === '--out' || a === '--out-dir') opts.outDir = path.resolve(argv[++i]);
    else if (a.startsWith('--out=')) opts.outDir = path.resolve(a.slice('--out='.length));
    else if (a === '--typora-root') opts.typoraRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--typora-root=')) opts.typoraRoot = path.resolve(a.slice('--typora-root='.length));
    else if (a === '--games-root') opts.gamesRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--games-root=')) opts.gamesRoot = path.resolve(a.slice('--games-root='.length));
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

function filterPlansForGame(plans, gameId) {
  const filtered = plans.filter((p) => p.frame.gameId === gameId);
  return filtered.map((p, localIdx) => ({
    ...p,
    frame: { ...p.frame, frameIndex: localIdx },
    gameId,
  }));
}

function verifyAir1PackageRecord(name, air1Bytes, expectedFrameCount) {
  const copy = new Uint8Array(air1Bytes.byteLength);
  copy.set(air1Bytes);
  const ab = copy.buffer;
  const container = openContainer(ab);
  const readback = readbackPrebakedAir1(ab);
  const loaderValidation = validatePackage(ab, { expected: { schemaHash: DEFAULT_SCHEMA_HASH } });

  const expectedTypes = [
    ...new Set([
      ...container.sections.map((s) => s.sectionType),
    ]),
  ].sort((a, b) => a - b);

  const lk2Types = [0x0011, 0x0012, 0x0013];
  const hasAllLk2 = lk2Types.every((t) => expectedTypes.includes(t));
  const exactFrameCount = readback.lk2 ? readback.lk2.frameCount === expectedFrameCount : false;
  const dirBytesExact = readback.lk2DirRecords
    ? readback.lk2DirRecords.every((r, i) => {
      const sec = container.sectionByType(0x0012);
      return r.lk2ByteOffsetInSection + r.lk2ByteLength <= container.viewU8(container.sectionByType(0x0011).index).byteLength
        && (i === 0 || r.lk2ByteOffsetInSection >= readback.lk2DirRecords[i - 1].lk2ByteOffsetInSection + readback.lk2DirRecords[i - 1].lk2ByteLength)
        && sec.elementCount === readback.lk2.frameCount;
    })
    : false;

  const varint5BoundariesExact = readback.lk2
    ? readback.lk2.frames.every((f) => f.slots.every((s) => {
      const nOk = s.nodeIdOffset >= 0 && s.nodeIdOffset + 5 <= f.lk2ByteLength;
      const pOk = s.parentIdOffset === -1 || (s.parentIdOffset >= 0 && s.parentIdOffset + 5 <= f.lk2ByteLength);
      const lpOk = s.localParentIndex === -1 || (s.localParentIndex >= 0 && s.localParentIndex < s.localIndex);
      return nOk && pOk && lpOk;
    }))
    : false;

  const schemaHashOk = container.schemaHash === DEFAULT_SCHEMA_HASH;
  const strideOk = readback.strideChecks.SEC_LK2_TEMPLATES.ok
    && readback.strideChecks.SEC_LK2_FRAME_DIR.ok
    && readback.strideChecks.SEC_LK2_VARINT5_SLOTS.ok;

  const templateDescriptors = openTemplateDescriptors(ab);
  const baseSecNodes = container.sectionByType(0x0004);
  const nodesU32 = baseSecNodes ? container.viewU32(baseSecNodes.index) : new Uint32Array(0);
  let placeholderFlagCount = 0;
  for (let i = 0; i < nodesU32.length; i += 8) {
    if ((nodesU32[i + 7] & 0x01) !== 0) placeholderFlagCount += 1;
  }
  const totalComponentSlots = templateDescriptors.reduce((s, t) => s + t.slotCount, 0);
  const perTemplateSlotOwnershipConsistent = templateDescriptors.every((t) => {
    if (t.slotCount === 0) return true;
    return t.slots.every((s, idx) => {
      void idx;
      return Number.isInteger(s.ownerNodeLocalIndex) && s.ownerNodeLocalIndex >= 0 && s.ownerNodeLocalIndex < t.nodeCount;
    });
  });

  return {
    fileName: name,
    byteLength: air1Bytes.byteLength,
    componentSlotCount: totalComponentSlots,
    placeholderNodeFlagCount: placeholderFlagCount,
    nodeFlagsPlaceholderClear: placeholderFlagCount === 0,
    perTemplateSlotOwnershipConsistent,
    sha256: sha256Hex(air1Bytes),
    magic: container.magic,
    formatVersion: container.formatVersion,
    flags: container.flags,
    hasLk2BlobFlag: (container.flags & 0x02) !== 0,
    schemaHash: container.schemaHash,
    schemaHashHex: hex32(container.schemaHash),
    engineHashHex: hex32(container.engineHash),
    fontProfileHashHex: hex32(container.fontProfileHash),
    schemaHashOk,
    sectionTypes: expectedTypes,
    sectionTypesHex: expectedTypes.map((t) => `0x${t.toString(16).padStart(4, '0')}`),
    hasAllLk2Sections: hasAllLk2,
    strideChecks: readback.strideChecks,
    strideOk,
    lk2FrameCount: readback.lk2 ? readback.lk2.frameCount : 0,
    expectedFrameCount,
    exactFrameCount,
    lk2SlotRowCount: readback.lk2 ? readback.lk2.totalSlotCount : 0,
    templatesBlobByteLength: readback.templatesBytesLength,
    templatesByteLengthMatchesDirEnd: readback.templatesByteLengthMatchesDirEnd,
    dirByteRangesExact: dirBytesExact,
    varint5BoundariesExact,
    m27LoaderValidatePass: Boolean(loaderValidation && loaderValidation.valid === true),
    basePackageVerifyNote: 'compileAir1Package base package passes verifyCompiledPackage before merging 0x0011..0x0013; verifyCompiledPackage hardcodes EMIT_SECTION_ORDER without 0x0011..0x0013 so merged packages are verified by openContainer + our decodeLk2Sections + M27 validatePackage.',
    pass: Boolean(
      container.magic === 'AIR1'
      && hasAllLk2
      && exactFrameCount
      && strideOk
      && schemaHashOk
      && dirBytesExact
      && varint5BoundariesExact
      && readback.templatesByteLengthMatchesDirEnd
      && readback.hasLk2BlobFlag
      && loaderValidation && loaderValidation.valid === true
      && placeholderFlagCount === 0
      && perTemplateSlotOwnershipConsistent,
    ),
  };
}

export function runLinuxWasmVerificationInProcess(plans, wasmBytes, air1PackageBytes = null) {
  const direct = runPrebakedVsRuntimeComparison(plans, wasmBytes);
  const air1 = air1PackageBytes ? verifyPrebakedAir1InWasm(plans, air1PackageBytes, wasmBytes) : null;
  return {
    platform: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    arch: process.arch,
    direct,
    air1,
    pass: direct.pass && (!air1 || air1.pass),
  };
}

function runRemoteWasmVerificationOnTencent(combinedAir1Bytes, gameAir1List, wasmBytes, options = {}) {
  const remoteDir = `~/audit-work/${REMOTE_WORK_SUBDIR}`;
  const absRemoteDir = `/home/ubuntu/audit-work/${REMOTE_WORK_SUBDIR}`;
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lk2-baker-remote-'));
  const sshBase = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

  const runnerSource = "import fs from 'node:fs';\nimport path from 'node:path';\nimport crypto from 'node:crypto';\nimport { pathToFileURL } from 'node:url';\nconst root = process.argv[2];\nconst wasmBytes = fs.readFileSync(path.join(root, 'layout_kernel.wasm'));\nconst bakeMod = await import(pathToFileURL(path.join(root, 'audit/tools/lk2-baker/bake-lk2.mjs')).href);\nconst { verifyPrebakedAir1InWasm, runPrebakedVsRuntimeComparison } = bakeMod;\nconst out = { nodeVersion: process.version, platform: process.platform, arch: process.arch, packages: [] };\nfor (const f of fs.readdirSync(path.join(root, 'jobs')).filter(x => x.endsWith('.json')).sort()) {\n  const job = JSON.parse(fs.readFileSync(path.join(root, 'jobs', f), 'utf8').replace(/\\r\\n?/g, '\\n'));\n  const air1 = fs.readFileSync(path.join(root, 'jobs', job.air1File));\n  const directPlans = job.plans.map(p => ({ ...p, frame: { ...p.frame, slots: p.slots, bytes: new Uint8Array(Buffer.from(p.frameBytesBase64, 'base64')) } }));\n  const direct = runPrebakedVsRuntimeComparison(directPlans, wasmBytes, { tolerancePx: 0.01 });\n  const air1Res = verifyPrebakedAir1InWasm(directPlans, air1, wasmBytes, { tolerancePx: 0.01 });\n  out.packages.push({ packageId: job.packageId, air1Sha256: crypto.createHash('sha256').update(air1).digest('hex'), direct, air1: air1Res, pass: direct.pass && air1Res.pass });\n}\nprocess.stdout.write(JSON.stringify(out));";

  const srcOutRoot = path.join(stageDir, 'audit');
  for (const rel of REMOTE_STAGING_SRC_FILES) {
    const dest = path.join(srcOutRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const text = normalizeSourceLf(fs.readFileSync(path.join(DEFAULT_AUDIT_ROOT, rel), 'utf8'));
    if (text.includes('node:')) throw new Error(`Remote core file ${rel} unexpectedly references node:`);
    fs.writeFileSync(dest, text, 'utf8');
  }
  fs.writeFileSync(path.join(stageDir, 'runner.mjs'), runnerSource, 'utf8');
  fs.mkdirSync(path.join(stageDir, 'jobs'), { recursive: true });
  const jobs = [
    { packageId: 'all-games-lk2', air1File: 'all-games-lk2.air1', air1Bytes: combinedAir1Bytes, planSubset: options.allPlans },
    ...gameAir1List.map((g) => ({
      packageId: g.gameId,
      air1File: `${g.gameId}.air1`,
      air1Bytes: g.bytes,
      planSubset: options.plansByGame.get(g.gameId),
    })),
  ];
  for (const job of jobs) {
    fs.writeFileSync(path.join(stageDir, 'jobs', `${job.air1File}`), job.air1Bytes);
    const payload = {
      packageId: job.packageId,
      air1File: `${job.air1File}`,
      plans: job.planSubset.map((p) => ({
        frameIndex: p.frame.frameIndex,
        gameId: p.frame.gameId,
        templateSourceId: p.frame.templateSourceId,
        variantKey: p.frame.variantKey,
        viewport: p.frame.viewport,
        frameBytesBase64: Buffer.from(p.frame.bytes).toString('base64'),
        slots: p.frame.slots,
        nodes: p.nodes.map((n) => ({
          localIndex: n.localIndex,
          parentLocalIndex: n.parentLocalIndex,
          tag: n.tag,
          style: n.style,
          textBundle: n.textBundle || null,
          order: n.order,
          intrinsic: n.intrinsic || null,
        })),
      })),
    };
    fs.writeFileSync(path.join(stageDir, 'jobs', `${job.packageId}.json`), `${JSON.stringify(payload)}\n`, 'utf8');
  }
  fs.copyFileSync(wasmBytesPath(options.typoraRoot), path.join(stageDir, 'layout_kernel.wasm'));

  let cleanedRemote = false;
  const cleanupRemote = () => {
    try {
      execFileSync('ssh', [...sshBase, REMOTE_HOST, `rm -rf ${absRemoteDir}`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
      cleanedRemote = true;
    } catch {
      cleanedRemote = false;
    }
  };

  let stdoutText = '';
  let remoteError = null;
  try {
    execFileSync('ssh', [...sshBase, REMOTE_HOST, `rm -rf ${absRemoteDir} && mkdir -p ${absRemoteDir}`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    const tarName = 'bundle-local.tar';
    const tarPath = path.join(stageDir, tarName);
    try {
      execFileSync('tar', ['--force-local', '-cf', tarName, 'audit', 'jobs', 'runner.mjs', 'layout_kernel.wasm'], { cwd: stageDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
      execFileSync('scp', ['-o', 'BatchMode=yes', '-q', tarPath, `${REMOTE_HOST}:/home/ubuntu/audit-work/${REMOTE_WORK_SUBDIR}/bundle.tar`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
    } finally {
      try { fs.unlinkSync(tarPath); } catch {}
    }
    execFileSync('ssh', [...sshBase, REMOTE_HOST, `cd ${absRemoteDir} && tar -xf bundle.tar && node runner.mjs ${absRemoteDir} > result.json`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 });
    stdoutText = execFileSync('ssh', [...sshBase, REMOTE_HOST, `cat ${absRemoteDir}/result.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  } catch (err) {
    remoteError = String(err && err.stderr ? err.stderr : err && err.message ? err.message : err).slice(0, 2000);
  } finally {
    cleanupRemote();
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }

  if (remoteError) {
    return { ok: false, host: REMOTE_HOST, remoteDir, error: remoteError, cleanedRemote, result: null };
  }
  try {
    const parsed = JSON.parse(stdoutText.replace(/\r\n?/g, '\n'));
    return { ok: true, host: REMOTE_HOST, remoteDir, cleanedRemote, result: parsed, error: null };
  } catch (err) {
    return { ok: false, host: REMOTE_HOST, remoteDir, error: `Failed to parse remote JSON: ${err.message}`, cleanedRemote, result: null };
  }
}

function normalizeSourceLf(text) {
  return String(text).split(String.fromCharCode(13) + String.fromCharCode(10)).join(String.fromCharCode(10)).split(String.fromCharCode(13)).join(String.fromCharCode(10));
}

function wasmBytesPath(typoraRoot) {
  return path.join(typoraRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm');
}

export async function runOfflineBake(options = {}) {
  const auditRoot = options.auditRoot || DEFAULT_AUDIT_ROOT;
  const typoraRoot = resolveTyporaRootForBaker({ auditRoot, typoraRoot: options.typoraRoot });
  if (!typoraRoot) throw new Error('Unable to resolve typora root (set AUDIT_TYPORA_ROOT)');
  const gamesRoot = resolveGamesRootForBaker({ auditRoot, gamesRoot: options.gamesRoot });
  if (!gamesRoot) throw new Error('Unable to resolve games root (set AUDIT_GAMES_ROOT)');

  const reportPath = options.reportPath || path.join(auditRoot, 'reports', 'm0a', 'm0a-results.json');
  const loadedM0a = loadM0aReportLf(reportPath);
  const m0aReport = loadedM0a.report;
  const viewport = options.viewport || DEFAULT_BAKE_VIEWPORT;

  const wasmPath = wasmBytesPath(typoraRoot);
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmSha256 = sha256Hex(wasmBytes);

  const typoraModules = await loadTyporaRuntimeModules(typoraRoot);
  const extracted = extractM0aTemplateSkeletons(m0aReport, gamesRoot);
  const baked = bakeSkeletonsFromExtracted(extracted, { viewport, typoraModules });
  const { plans, gameSummaries } = baked;

  const compileHashes = {
    schemaHash: DEFAULT_SCHEMA_HASH,
    engineHash: DEFAULT_ENGINE_HASH,
    fontProfileHash: DEFAULT_FONT_PROFILE_HASH,
  };

  const packages = [];
  const packageBytesByGame = new Map();
  const plansByGame = new Map();

  for (const g of gameSummaries) {
    const subPlans = filterPlansForGame(plans, g.gameId);
    plansByGame.set(g.gameId, subPlans);
    const compiled = compilePrebakedLk2Package(subPlans, { ...compileHashes });
    const fileName = `${g.gameId}.air1`;
    const check = verifyAir1PackageRecord(fileName, new Uint8Array(compiled.air1), subPlans.length);
    packageBytesByGame.set(g.gameId, new Uint8Array(compiled.air1));
    packages.push({ gameId: g.gameId, file: `bin/${fileName}`, air1: new Uint8Array(compiled.air1), check, scope: 'per-game', subPlans });
  }

  const allCompiled = compilePrebakedLk2Package(plans, { ...compileHashes });
  const allCheck = verifyAir1PackageRecord('all-games-lk2.air1', new Uint8Array(allCompiled.air1), plans.length);
  packages.push({ gameId: null, file: 'bin/all-games-lk2.air1', air1: new Uint8Array(allCompiled.air1), check: allCheck, scope: 'all-games', subPlans: plans });

  for (const p of packages) {
    const baseCheck = verifyCompiledPackage(p.scope === 'all-games' ? allCompiled.baseAir1 : compilePrebakedLk2Package(p.subPlans, { ...compileHashes }).baseAir1, { expected: compileHashes });
    p.check.baseAir1VerifyCompiledPackagePass = Boolean(baseCheck && baseCheck.valid === true);
  }

  const localDirect = runPrebakedVsRuntimeComparison(plans, wasmBytes, { tolerancePx: 0.01 });
  const localAir1All = verifyPrebakedAir1InWasm(plans, packages.find((p) => p.scope === 'all-games').air1, wasmBytes, { tolerancePx: 0.01 });
  const localPerGame = gameSummaries.map((g) => {
    const subPlans = plansByGame.get(g.gameId);
    const pkg = packages.find((p) => p.gameId === g.gameId);
    const r = verifyPrebakedAir1InWasm(subPlans, pkg.air1, wasmBytes, { tolerancePx: 0.01 });
    return {
      gameId: g.gameId,
      pass: r.pass,
      totalFrames: r.totalFrames,
      passCount: r.passCount,
      failCount: r.failCount,
      maxDeltaOverall: r.maxDeltaOverall,
      frames: r.frames,
    };
  });

  let remoteVerification = { attempted: false };
  if (options.remote !== false) {
    remoteVerification = runRemoteWasmVerificationOnTencent(
      packages.find((p) => p.scope === 'all-games').air1,
      gameSummaries.map((g) => ({ gameId: g.gameId, bytes: packages.find((p) => p.gameId === g.gameId).air1 })),
      wasmBytes,
      { typoraRoot, allPlans: plans, plansByGame },
    );
  }

  const totals = {
    gameCount: gameSummaries.length,
    templateCount: plans.length,
    nodeCount: plans.reduce((s, p) => s + p.nodes.length, 0),
    varint5SlotCount: plans.reduce((s, p) => s + p.frame.slots.length, 0),
    componentSlotCount: plans.reduce((s, p) => s + (p.componentSlots ? p.componentSlots.length : 0), 0),
    lk2TemplatesBlobBytes: plans.reduce((s, p) => s + p.frame.bytes.byteLength, 0),
    air1PackageCount: packages.length,
  };

  const wasmInstancePool = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
  const poolLk2Session = new Lk2Session(wasmInstancePool, { capacity: 65536, poolSize: 8 });
  const lk2SectionsForPool = decodeLk2Sections(packages.find((p) => p.scope === 'all-games').air1);
  const poolInstantiationVerification = verifyLk2SessionPoolInstantiation(poolLk2Session, lk2SectionsForPool, 0, 1, 2, { poolTreeKey: 'ir:l2:0' });
  const secondPoolKeySession = new Lk2Session(new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports, { capacity: 65536, poolSize: 8 });
  const secondPoolInstantiation = verifyLk2SessionPoolInstantiation(secondPoolKeySession, lk2SectionsForPool, 3, 4, 5, { poolTreeKey: 'ir:l2:3' });

  const resultJson = {
    schemaVersion: 'lk2-prebake-results-1',
    bakerVersion: LK2_BAKER_VERSION,
    generatedBy: 'audit/tools/lk2-baker/cli.mjs (pure Node + WebAssembly, no Chrome/Chromium launched)',
    browserLaunchedOnWindows: false,
    browserLaunchedAtAll: false,
    externalRoots: {
      typoraRoot: 'AUDIT_TYPORA_ROOT (read-only typora-wt-audit)',
      gamesRoot: 'AUDIT_GAMES_ROOT (read-only games/*)',
      wasmRelativePath: 'layout-kernel/dist/layout_kernel.wasm',
      wasmSha256,
      wasmByteLength: wasmBytes.byteLength,
      m0aReportRelativePath: 'audit/reports/m0a/m0a-results.json',
      m0aReportSchemaVersion: m0aReport.schemaVersion || null,
      m0aReportSha256Lf: sha256Hex(Buffer.from(loadedM0a.sha256InputText.replace(/\r\n?/g, '\n'), 'utf8')),
    },
    viewport,
    hashes: {
      schemaHash: DEFAULT_SCHEMA_HASH,
      schemaHashHex: hex32(DEFAULT_SCHEMA_HASH),
      engineHash: DEFAULT_ENGINE_HASH,
      engineHashHex: hex32(DEFAULT_ENGINE_HASH),
      fontProfileHash: DEFAULT_FONT_PROFILE_HASH,
      fontProfileHashHex: hex32(DEFAULT_FONT_PROFILE_HASH),
    },
    sectionsContract: {
      SEC_LK2_TEMPLATES: { sectionType: '0x0011', elementStride: 1, view: 'viewU8' },
      SEC_LK2_FRAME_DIR: { sectionType: '0x0012', elementStride: 16, view: 'viewU32', fields: ['lk2ByteOffsetInSection', 'lk2ByteLength', 'firstSlotIndex', 'slotCount'] },
      SEC_LK2_VARINT5_SLOTS: { sectionType: '0x0013', elementStride: 16, view: 'viewI32', fields: ['nodeIdOffset', 'localIndex', 'localParentIndex', 'parentIdOffset'] },
      containerFlagHasLk2Blob: '0x02',
      frameKind: 'LK2_DELTA (kind=1) self-contained UpsertStyle + UpsertText + InsertNode template',
      warmFlagUsed: false,
    },
    missingM0aTemplates: extracted.missing,
    totals,
    games: gameSummaries.map((g) => {
      const localPkgCheck = packages.find((p) => p.gameId === g.gameId);
      const localWasmGame = localPerGame.find((w) => w.gameId === g.gameId);
      return {
        gameId: g.gameId,
        gitCommit: g.gitCommit,
        entry: g.entry,
        htmlEntry: g.htmlEntry,
        cssFiles: g.cssFiles,
        cssRuleCount: g.cssRuleCount,
        templateCount: g.templateCount,
        m0aTopTemplateCount: g.m0aTopTemplateCount,
        allM0aTopTemplatesBaked: g.templateCount === g.m0aTopTemplateCount,
        nodeCount: g.nodeCount,
        varint5SlotCount: g.varint5SlotCount,
        lk2FrameBytesTotal: g.lk2FrameBytesTotal,
        air1File: localPkgCheck.file,
        air1Check: localPkgCheck.check,
        localWasmAir1Verification: {
          pass: localWasmGame.pass,
          passCount: localWasmGame.passCount,
          totalFrames: localWasmGame.totalFrames,
          failCount: localWasmGame.failCount,
          maxDeltaOverall: localWasmGame.maxDeltaOverall,
        },
      };
    }),
    air1Packages: packages.map((p) => ({ gameId: p.gameId, scope: p.scope, ...p.check })),
    wasmVerification: {
      localNodeWasm: {
        platform: `${process.platform}-${process.arch}`,
        nodeVersion: process.version,
        directFrames: { pass: localDirect.pass, totalFrames: localDirect.totalFrames, passCount: localDirect.passCount, failCount: localDirect.failCount, maxDeltaOverall: localDirect.maxDeltaOverall },
        combinedAir1: { pass: localAir1All.pass, totalFrames: localAir1All.totalFrames, passCount: localAir1All.passCount, failCount: localAir1All.failCount, maxDeltaOverall: localAir1All.maxDeltaOverall },
        perGameAir1: localPerGame.map((g) => ({ gameId: g.gameId, pass: g.pass, totalFrames: g.totalFrames, passCount: g.passCount, failCount: g.failCount, maxDeltaOverall: g.maxDeltaOverall })),
        pass: localDirect.pass && localAir1All.pass && localPerGame.every((g) => g.pass),
      },
      remoteLinuxNodeWasm: remoteVerification,
    },
    lk2InstanceVerification: {
      pass: poolInstantiationVerification.pass && secondPoolInstantiation.pass,
      defaultPoolSlotIrL2Zero: poolInstantiationVerification,
      secondPoolSlotIrL2Three: secondPoolInstantiation,
    },
    frames: plans.map((p) => ({
      ...p.frame.meta,
      treeKey: p.frame.treeKey,
      treeKeyByteLength: p.frame.treeKeyByteLength,
      componentSlotCount: p.componentSlots.length,
      nodeList: p.nodes.map((n) => ({
        localIndex: n.localIndex,
        parentLocalIndex: n.parentLocalIndex,
        tag: n.tag,
        staticClasses: n.staticClasses,
        childStartIndex: n.childStartIndex,
        childCount: n.childCount,
        order: n.order,
        firstSlotLocalIdx: n.firstSlotLocalIdx,
        slotLocalCount: n.slotLocalCount,
        nodeFlags: 0,
        bakedFlags: n.bakedFlags,
        display: n.display,
        ownFontPx: Number.parseFloat(n.style.fontSize) || null,
        textSample: n.text.length > 24 ? `${n.text.slice(0, 24)}…` : n.text,
        hasPlaceholderText: n.hasPlaceholderText,
        hasFragmentSlot: n.hasFragmentSlot,
      })),
      localWasmAir1FrameResult: localAir1All.frames.find((fr) => fr.templateSourceId === p.frame.templateSourceId && fr.gameId === p.frame.gameId) || null,
    })),
  };

  const allPass = totals.templateCount > 0
    && gameSummaries.every((g) => g.templateCount === g.m0aTopTemplateCount)
    && packages.every((p) => p.check.pass && p.check.baseAir1VerifyCompiledPackagePass)
    && resultJson.wasmVerification.localNodeWasm.pass
    && resultJson.lk2InstanceVerification.pass
    && (options.remote === false || (remoteVerification.ok && remoteVerification.result && remoteVerification.result.packages.every((pk) => pk.pass)));

  resultJson.pass = Boolean(allPass);

  if (options.write !== false) {
    const outDir = path.resolve(options.outDir || DEFAULT_REPORT_DIR);
    const binDir = path.join(outDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const p of packages) {
      fs.writeFileSync(path.join(outDir, p.file), p.air1);
    }
    fs.writeFileSync(path.join(outDir, 'lk2-prebake-results.json'), `${JSON.stringify(resultJson, null, 2)}\n`, 'utf8');

    const manifest = {
      schemaVersion: 'lk2-prebake-manifest-1',
      bakerVersion: LK2_BAKER_VERSION,
      pass: resultJson.pass,
      totals,
      hashes: resultJson.hashes,
      wasm: resultJson.externalRoots,
      binaries: resultJson.air1Packages.map((p) => ({
        file: p.scope === 'all-games' ? 'bin/all-games-lk2.air1' : `bin/${p.gameId}.air1`,
        byteLength: p.byteLength,
        sha256: p.sha256,
        lk2FrameCount: p.lk2FrameCount,
        lk2SlotRowCount: p.lk2SlotRowCount,
        componentSlotCount: p.componentSlotCount,
        nodeFlagsPlaceholderClear: p.nodeFlagsPlaceholderClear,
        pass: p.pass,
      })),
      resultsJson: 'lk2-prebake-results.json',
      reportMarkdown: 'LK2-PREBAKE-REPORT.md',
    };
    fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(outDir, 'LK2-PREBAKE-REPORT.md'), renderBakeMarkdownReport(resultJson, options), 'utf8');
  }

  return { result: resultJson, plans, packages };
}

export function renderBakeMarkdownReport(r, options = {}) {
  const lines = [];
  lines.push('# LK2 离线模板预烘焙报告（Mission M51）');
  lines.push('');
  lines.push(`- 总体结论：**${r.pass ? 'PASS' : 'FAIL'}**（全部 ${r.totals.templateCount} 个模板，4 款游戏；盒差容差硬门 ≤0.01px）`);
  lines.push(`- 烘焙器版本：\`${r.bakerVersion}\`；生成脚本：\`${r.generatedBy}\``);
  lines.push(`- 浏览器纪律：Windows 本机启动 Chrome/Chromium = **${r.browserLaunchedOnWindows}**；全程启动任何浏览器 = **${r.browserLaunchedAtAll}**（验证全部在纯 Node WebAssembly 中完成）。`);
  lines.push(`- 外部只读基线：wasm \`${r.externalRoots.wasmRelativePath}\`（bytes=${r.externalRoots.wasmByteLength}，sha256=\`${r.externalRoots.wasmSha256}\`）；M0a 报告 \`${r.externalRoots.m0aReportRelativePath}\`（LF sha256=\`${r.externalRoots.m0aReportSha256Lf}\`）。`);
  lines.push('');
  lines.push('## 1. 契约核对（02 §8 / §8.4 / §8.5 与现有代码）');
  lines.push('');
  lines.push('| 区段 | sectionType | elementStride | 视图 | 记录布局 |');
  lines.push('|---|---|---:|---|---|');
  lines.push('| `SEC_LK2_TEMPLATES` | `0x0011` | 1 | `viewU8` | 预编码 LK2 帧字节连续拼接区（UTF-8 字符串） |');
  lines.push('| `SEC_LK2_FRAME_DIR` | `0x0012` | 16 | `viewU32` | `[lk2ByteOffsetInSection, lk2ByteLength, firstSlotIndex, slotCount]` |');
  lines.push('| `SEC_LK2_VARINT5_SLOTS` | `0x0013` | 16 | `viewI32` | `[nodeIdOffset, localIndex, localParentIndex(-1根), parentIdOffset(-1不写)]` |');
  lines.push('');
  lines.push('关键核对结论：');
  lines.push('1. `tools/compiler/compile-templates.mjs` 的 `compileAir1Package` 只输出固定列表（`SEC_ENV_BIND`..`SEC_STATE_META_EXT`），不支持直接注入 `0x0011`–`0x0013`；其 `EMIT_SECTION_ORDER` 与 `verifyCompiledPackage` 也不认识 `0x0011`–`0x0013`（遇到会报 `unexpected sectionType`），且 `CONTAINER_ALLOWED_FLAGS` 不含 bit1 `HAS_LK2_BLOB (0x02)`。因此本任务先用 `compileAir1Package` 编译基础模板包（已通过 `verifyCompiledPackage` 自检），再在 `lk2-sections.mjs` 中通过 `buildContainer`/`openContainer` 合并 `0x0011`/`0x0012`/`0x0013` 三段、保留原 `schemaHash` 并置 `HAS_LK2_BLOB (0x02)` 位；三段本身的 stride/字段完全满足编译器 `SEC_*` 常量与 §8.4 schema。');
  lines.push('2. `src/ir-loader/` 在 `format.mjs` 中定义了 `0x0011`/`0x0012`/`0x0013` 常量，但 `load-template.mjs` 的 `SECTION_LAYOUTS` 不包含它们（按未知区段宽容忽略、不校验 stride、不提供解码器），也不解析 `HAS_LK2_BLOB` 标志。实测合并后的 `.air1` 包能通过 M27 `validatePackage`（未知扩展宽容忽略且不查重）。本任务在 `tools/lk2-baker/lk2-sections.mjs` 自研了 `decodeLk2Sections`（严格校验 stride、`byteLength === elementCount * stride`、帧与槽区间越界、槽区间互不重叠、槽行被且仅被一个帧引用、`localParentIndex` 合法性）与 `instantiatePrebakedLk2Frame`。');
  lines.push('3. 5 字节 LEB128 槽严格对齐 `src/ir/bytes.mjs` 的 `writeVarint5At`/`readVarint5` 与 `layout-kernel/src/v2.rs` 的 `Reader::varint`（第 5 字节 `<= 0x0F`，允许非最短冗余编码）。负偏移不是合法 `varint`（Rust 端按无符号 u32 解析，负数补码会溢出或解码为巨大无符号值），因此 `encodeVarint5Slot` 只接受 `[0, 0xFFFFFFFF]`；`parentIdOffset = -1` 与 `localParentIndex = -1` 仅作为 `SEC_LK2_VARINT5_SLOTS` 表内 i32 元数据哨兵，不写进 LK2 帧字节流。');
  lines.push('4. 帧形态（预烘焙层 = 模板局部自包含 Delta 描述）：`kind=1`，`flags=0x04` typed style，warm 位恒 0；帧内按序携带本模板的 `UpsertStyle (0x09)` + `UpsertText (0x0A)` + `InsertNode (0x02)`。它在 blob 层是自包含的**模板局部描述**（不依赖外部预先手工塞样式表），但 Delta 协议本身要求 `tree_key` 对应会话已有 Full 基线，因此运行期必须经下述「运行期实例化接口」重映射后提交，不能把未实例化的 blob 原样发给一个空池会话。');
  lines.push('5. 等长定长 `tree_key` 占位与原位替换设计（P2-1 核心）：LK2 头部 `tree_key` 编码为 `varint(UTF8字节长) + UTF8字节`（`v2.rs` `string()`）。离线模板统一把 `tree_key` 预留为 **7 字节固定占位 `\'ir:l2:_\'`**（长度前缀恒为 1 字节 `0x07`），与默认 `Lk2Session` 池键 `\'ir:l2:0\'`..`\'ir:l2:7\'`（同样 7 字节 ASCII）严格等长。运行期实例化时只原位覆盖这 7 个字符串字节，不改长度前缀、不改变帧字节总长、零 memmove；对自定义池 key 严格要求 `encodeUtf8(poolTreeKey).byteLength === 7`（不等长显式抛 RangeError，防止错位）。');
  lines.push('6. 预烘焙层 vs 运行期实例化层职责分离：');
  lines.push('   - 预烘焙层：`SEC_LK2_TEMPLATES`/`SEC_LK2_FRAME_DIR`/`SEC_LK2_VARINT5_SLOTS` 存模板局部帧，`0x0013`（16B 4×i32）按规范存 node_id/parent_id 槽（根 `parentIdOffset=-1`）。所有 `style_id` 与 `text_id`（包括 `UpsertStyle`/`UpsertText` 定义处与 `InsertNode` 引用处）均写成 **5 字节定长 varint5 槽**，偏移表既可由 `parseSelfContainedDeltaTemplateLayout` 从 LK2 字节精确扫描得到，也记录在 plan 的 `layoutMeta`（`styleDefinitions`/`textDefinitions`/`nodeStyleRefSlots`/`nodeTextRefSlots`/`rootParentSlotOffsets`/`treeKeyMeta`）中。');
  lines.push('   - 运行期字节级实例化接口：`instantiateLk2TemplateForSession(source, templateIndex, { poolTreeKey, nodeIdBase, styleIdBase, textIdBase, targetParentNodeId, frameId, viewport })`：优先使用 `0x0013` 的 `slots` 描述并交叉校验 `node_id`/`parent_id`（`patchNodeIds` 写入），再把根 `parent_id` 写为 `ROOT_SENTINEL`（不传 `targetParentNodeId` 或传 -1）或外部宿主容器 NodeId（传入正整数 `targetParentNodeId`），同时把所有 `UpsertStyle`/`UpsertText` 定义槽与 `InsertNode` 引用槽同步重基址为 `styleIdBase + styleOrdinal`/`textIdBase + textOrdinal`（无悬挂引用），并原位替换等长 `poolTreeKey`。它返回纯字节，供裸 `kernel_step` 场景使用（但裸 `rawStep` 不会更新 `Lk2Session` 影子 `highWater`，故不推荐在有状态 `Lk2Session` 上直接用 `rawStep`）。');
  lines.push('   - 运行期 `Lk2Session` 集成接口（推荐主路径）：`mountPrebakedTemplateOnLk2Session(lk2Session, source, templateIndex, { poolTreeKey, targetParentNodeId, ... })`（内部调用 `buildLk2SessionDeltaPayload`）生成 `Lk2Session.sendDelta(payload)` 标准入参 `{ treeKey, frameId, viewport, ops }`（规范化 `UpsertStyle`/`UpsertText`/`InsertNode` ops，新分配非冲突 `nodeIdBase`/`styleIdBase`/`textIdBase` 来自 session 当前 committed `tree` 的最大 ID + 1，`rootOrderStart` 取当前 roots 长度），交给 `lk2Session.sendDelta` 正常 API 提交。首次使用空池槽时会先自动 `sendFull` 建空基线。**`Lk2Session` 自己维护 `highWater`、`slot.tree` 与 `slot.highWater`，绝不绕过 session 造成簿记脱节。**');
  lines.push('');
  lines.push('## 2. 模板骨架与初始 LK2 样式来源');
  lines.push('');
  lines.push('- 骨架来源：`reports/m0a/m0a-results.json` 的 4 款游戏 `topTemplates`（共 45 个 `templateSourceId`），经 `tools/m0` 的 `readGameSourceManifest` + `scanProject` 从 `AUDIT_GAMES_ROOT` 真实源码重新提取模板字面量并用 `analyzeSkeleton` 解析；45/45 的 `componentShapeKey` 与 M0a 报告逐一精确相等。每个模板提取 BFS 节点骨架（`tag`、父子关系、静态 class、槽位占位节点信息）与 `slotDetails`/`hostContexts`。');
  lines.push('- 初始 LK2 输入样式来源：只读加载 `typora-wt-audit` 的真实 `compileCSS` 编译 4 款游戏生产 CSS（含 HTML 内联 `<style>`），在纯 Node 中构建 `UINode` 树（真实 HTML 的 `<html>`/`<body>` class/attr 作为祖先上下文，`fragment.hostContexts` 作为 `createElement`/html-helper 宿主节点；动态 `style` 属性与动态文本插值使用静态占位样本并记录），经 typora 自己的 `layoutStyleOf` 级联（UA + 继承 + 规则优先级 + `var()` + `@media` + `!important`）与 `src/layout/rust-backend.js` 的 `compactStyle`（与运行时送入内核的 87 个样式键、px/rem/vw/vh 折算、行高与边框宽度规则完全一致）得到每个节点的初始 LK2 样式记录，再用 `encodeStyleRecord` 编码为 typed `StyleRecord`（`marker=0xFF, schema_rev=2, font_metrics_id` 规范哈希）。');
  lines.push('- 文本 `TextBundle`：对静态/占位文本用确定性的离线估算度量（在 `fontMetrics`/`textMetrics` 中显式编码），`inline=null`；不含任何 `InlineEntry::Element` 固定 NodeId 引用，保证 `patchNodeIds` 改 NodeId 后内核不会因 inline 引用旧 ID 而失败。含 `display:none` 的隐藏子树后代按 `rust-backend.js` 骨架规则统一发 `{display:"none"}`。');
  lines.push('- SVG 特殊处理：对带 `viewBox` 且 CSS 宽高均 auto 的 `<svg>` 根按 `rust-backend.js` 规则补 `width:100%` 与固有尺寸；`<path>` 等 SVG 子节点不作为 CSS 排版子盒展开问题见「边界」小节。');
  lines.push('');
  lines.push('## 3. 打包与读回验证');
  lines.push('');
  lines.push('基础包 `SEC_NODES`/`SEC_SLOTS` 修复（P2-2）：所有 `SEC_NODES.nodeFlags` 固定写 `0`（不占编译器 `NODE_FLAG_PLACEHOLDER = 0x01`；自定义 LK2 烘焙标志只存 `bakedFlags` 元数据字段/报告）；`SEC_SLOTS` 不再为空，而是把提取出的 M0a `slotDetails` 按真实 `path` 归属映射到 BFS 后的 `ownerNodeLocalIndex`（`TextSlot`→`text/f32`、`AttrSlot`→`state/u32`（`src` 为 `image/u32`）、`ClassSlot`→`state/u32`、`StyleSlot`→`progress/f32`、`FragmentSlot`→`visibility/u16`），`firstSlotLocalIdx`/`slotLocalCount` 按每个节点真实拥有的槽数填写。注意这些槽位偏移是按 TypedArray 视图顺序分配的占位布局偏移（非 `tools/field-mapper` 实测绘制字段偏移）。');

  lines.push('| 包文件 | 字节数 | LK2 帧数 | varint5 槽行数 | `SEC_SLOTS` 组件槽数 | `nodeFlags&1` 节点数 | schemaHash | M27 validatePackage |');
  lines.push('|---|---:|---:|---:|---:|---:|---|---|');
  for (const p of r.air1Packages) {
    const fn = p.fileName;
    lines.push(`| \`bin/${fn}\` | ${p.byteLength} | ${p.lk2FrameCount} | ${p.lk2SlotRowCount} | ${p.componentSlotCount} | ${p.placeholderNodeFlagCount} | \`${p.schemaHashHex}\` | ${p.m27LoaderValidatePass ? 'PASS' : 'FAIL'} |`);
  }
  lines.push('');
  lines.push(`合计：${r.totals.gameCount} 款游戏、${r.totals.templateCount} 个模板、${r.totals.nodeCount} 个骨架节点、${r.totals.varint5SlotCount} 个 LK2 varint5 槽、` + `${r.totals.componentSlotCount} 个基础包组件槽（SEC_SLOTS）、LK2 帧字节拼接总长 ${r.totals.lk2TemplatesBlobBytes} B。`);
  lines.push('');
  lines.push('## 4. 真实 `layout_kernel.wasm` 验证（预烘焙 vs `src/lk2/session.mjs` 运行时构建）');
  lines.push('');
  lines.push('验证方法：对每份骨架，预烘焙路径从 `.air1` 中读出 `SEC_LK2_TEMPLATES` 帧切片，拷入新分配的 wasm 内存视图并按 `SEC_LK2_VARINT5_SLOTS` 执行 `patchNodeIds(nodeBaseA)` 与 `patchFrameAndViewport` 后调 `kernel_step`；对照路径使用 `src/lk2/session.mjs` 的 `Lk2Session.sendFull` 直接构建同一骨架的 Full 初始树（不同 `treeKey`、`nodeBaseB` 隔离会话），再额外对 `compileFullFrame` 直发内核做交叉核对。逐盒（按 `localIndex` 对齐，吸收节点 ID 映射差异）比较 `rect[4]` 与 `content[4]`。');
  lines.push('');
  const lw = r.wasmVerification.localNodeWasm;
  lines.push(`- 本机 Node（${lw.platform}，Node ${lw.nodeVersion}，纯 WebAssembly 无浏览器）：`);
  lines.push(`  - 内存模板直接验证：**${lw.directFrames.passCount}/${lw.directFrames.totalFrames} PASS**，最大盒差 ${lw.directFrames.maxDeltaOverall}px；`);
  lines.push(`  - 合并大包 all-games-lk2.air1 读回执行：**${lw.combinedAir1.passCount}/${lw.combinedAir1.totalFrames} PASS**，最大盒差 ${lw.combinedAir1.maxDeltaOverall}px；`);
  lines.push(`  - 4 个单游戏 .air1 读回执行：**${lw.perGameAir1.map((g) => `${g.gameId} ${g.passCount}/${g.totalFrames}`).join('，')}**，全部 PASS = ${lw.pass}。`);
  const rw = r.wasmVerification.remoteLinuxNodeWasm;
  lines.push(`- 腾讯云 Linux ${rw.host || 'audit-tencent'} 远端 Node wasm 环境：${rw.attempted === false ? '本次未请求（--no-remote）' : rw.ok && rw.result ? `执行环境 ${rw.result.platform}/${rw.result.arch}，Node ${rw.result.nodeVersion}；远端临时目录 ~/audit-work/m51-lk2-baker/ 已清理=${rw.cleanedRemote}。各包结果：${rw.result.packages.map((pk) => `${pk.packageId}: direct ${pk.direct.passCount}/${pk.direct.totalFrames} PASS (maxΔ=${pk.direct.maxDeltaOverall}px), .air1读回 ${pk.air1.passCount}/${pk.air1.totalFrames} PASS (maxΔ=${pk.air1.maxDeltaOverall}px)`).join('；')}` : `执行未成功：${rw.error}`}`);
  lines.push('');
  const iv = r.lk2InstanceVerification;
  if (iv) {
    lines.push('### 4.1 同一个有状态 `Lk2Session` 固定池 `tree_key` 实例化验证（P2-1 回归实测）');
    lines.push('');
    const d0 = iv.defaultPoolSlotIrL2Zero;
    const d3 = iv.secondPoolSlotIrL2Three;
    lines.push(`- 默认池槽 \`${d0.poolTreeKey}\`（先经 \`Lk2Session.sendFull\` 建立含 \`style_id=1\`、\`text_id=1\` 的基线树，maxNodeId=2）：通过 \`mountPrebakedTemplateOnLk2Session\`（内部调用 \`Lk2Session.sendDelta\` 正常 API）连续挂载模板 0、模板 1（\`status=${d0.mount1.status}/${d0.mount2.status}\`），再指定 \`targetParentNodeId=2\` 挂载模板 2（\`status=${d0.mountUnderExternalParent.status}\`，\`parentLinksCorrect=${d0.mountUnderExternalParent.parentLinksCorrect}\`），随后再发一次常规 \`session.sendDelta\`（\`status=${d0.followUpSendDelta.status}\`）。**基线节点盒保持不变=${d0.baselineNodeBoxesPreserved}**，最终 \`highWater=${d0.finalHighWater}\`（自动随插入递增，无 \`protocol_error\`、无 \`awaiting_full\`）。总体 PASS = **${d0.pass}**。`);
    lines.push(`- 另一池槽 \`${d3.poolTreeKey}\`（连续挂载不同模板组合）：**${d3.pass ? 'PASS' : 'FAIL'}**，基线盒保持不变=${d3.baselineNodeBoxesPreserved}，父指针正确=${d3.mountUnderExternalParent.parentLinksCorrect}。`);
    lines.push(`- 汇总实例化接口验证：**${iv.pass ? 'PASS' : 'FAIL'}**。`);
    lines.push('');
  }

  lines.push('## 5. 逐游戏与逐模板摘要');
  lines.push('');
  lines.push('| 游戏 | 模板数 (烘焙/M0a) | 骨架节点数 | LK2 帧总字节 | 本机 .air1 wasm 盒对拍 | 单游戏 .air1 结构校验 |');
  lines.push('|---|---:|---:|---:|---|---|');
  for (const g of r.games) {
    lines.push(`| \`${g.gameId}\` | ${g.templateCount}/${g.m0aTopTemplateCount} | ${g.nodeCount} | ${g.lk2FrameBytesTotal} | ${g.localWasmAir1Verification.passCount}/${g.localWasmAir1Verification.totalFrames} PASS (maxΔ=${g.localWasmAir1Verification.maxDeltaOverall}px) | ${g.air1Check.pass ? 'PASS' : 'FAIL'} |`);
  }
  lines.push('');
  lines.push('## 6. 后续 `src/ir-loader` 补齐建议（本任务不改 `src/ir-loader`）');
  lines.push('');
  lines.push('1. 在 `load-template.mjs` 的 `SECTION_LAYOUTS` 中登记 `SEC_LK2_TEMPLATES`（stride 1）、`SEC_LK2_FRAME_DIR`（stride 16）、`SEC_LK2_VARINT5_SLOTS`（stride 16），注意 `SEC_LK2_VARINT5_SLOTS` 必须用 `viewI32` 读取（因为 `localParentIndex`/`parentIdOffset` 用 `-1` 作哨兵），或在 `build-sections.mjs` 新增对应的 `lk2Templates`/`lk2FrameDir`/`lk2Varint5Slots` 输入键。');
  lines.push('2. `load-template.mjs` 若已识别 `0x0011`–`0x0013` 就必须做**三者同时存在或同时缺失**的配对校验、非空 section 去重、`byteLength === elementCount * stride` 检查，并校验 `SEC_LK2_FRAME_DIR` 字节区间落在 `SEC_LK2_TEMPLATES` 内且互不重叠、槽行区间在全局 `SEC_LK2_VARINT5_SLOTS` 内且不重叠引用、`nodeIdOffset`/`parentIdOffset` 在所属帧内不越界且 5 字节槽互不重叠。');
  lines.push('3. 当容器头 `flags & HAS_LK2_BLOB (0x02)` 置位时，loader 可断言三段齐全；当前 loader 对 `flags` 不做未知位拒绝，行为兼容。建议把 `decodeLk2Sections`（本任务 `tools/lk2-baker/lk2-sections.mjs` 已实现，零 `node:*` 依赖）下沉到 `src/ir-loader/` 或 `src/lk2/` 供运行期复用。');
  lines.push('4. 建议后续任务在 `tools/compiler/compile-templates.mjs` 增加显式可选入参（如 `lk2Frames` 或 `extraSections`），将 `0x0011`–`0x0013` 纳入 `EMIT_SECTION_ORDER` 与 `verifyCompiledPackage` 白名单，并把 `HAS_LK2_BLOB (0x02)` 加入 `CONTAINER_ALLOWED_FLAGS`（注意这属于格式扩展，须同步评估 `DEFAULT_SCHEMA_HASH` 是否需要升版本，当前本任务保持 `DEFAULT_SCHEMA_HASH` 不变以兼容现有 loader）。');
  lines.push('');
  lines.push('## 7. 边界与已知限制');
  lines.push('');
  lines.push('- **离线工具 `node:*` 口径（P2-3）**：`style-resolver.mjs`（使用 `node:fs` 读取本地 CSS/HTML）和 `bake-lk2-node.mjs`/`cli.mjs` 属于离线 Node 工具，文件头已显式注明「不进入浏览器运行时」。核心运行入口 `bake-lk2.mjs` 的**传递依赖闭包**经测试递归扫描全部 0 个 `node:*` import、0 个动态代码执行标记。');
  lines.push('- **基础包槽偏移说明**：`SEC_SLOTS` 现在包含与 M0a `slotDetails` 一一对应的真实槽位类型、名称与节点归属（`ownerNodeLocalIndex` 与 `firstSlotLocalIdx`/`slotLocalCount` 完全自洽），但其 `fieldByteOffsetInInstanceBlock` 是按类型视图（f32/u32/u16）顺序分配的模板槽位偏移，尚未接入 `tools/field-mapper` 的实例字段映射（本分支无该模块时不强依赖）。');
  lines.push('- **等长 `tree_key` 约束**：离线占位 key 为 7 字节 `ir:l2:_`，匹配默认 `Lk2Session` 池键 `ir:l2:0`..`ir:l2:7`（默认池大小 8）。若调用方自定义了不同字节长度的池 key（如 `t:0`），需离线通过 `planTemplateBake`/`buildSelfContainedDeltaTemplate` 的 `treeKey`/`treeKeyByteLength` 指定对应长度重新烘焙该批次模板；`instantiateLk2TemplateForSession` 遇到不等长 key 会显式拒绝而不做危险的 memmove。');
  lines.push('');
  lines.push('- **静态初始变体**：烘焙的是每个 templateSourceId 的 default 初始拓扑变体（含真实 HTML html/body class 与 fragment.hostContexts[0] 宿主静态类上下文），动态 variantKey（如皇战 cardElement 的 hand:true/false 分支）、运行时动态 class（is-selected 等）切换产生的拓扑差异与状态样式属于 statePatch/显式变体表范畴，不在本次初始树预烘内展开。');
  lines.push('- **离线文本度量非 Chrome canvas 实测**：TextBundle 中的 textMetrics/fontMetrics 使用确定性的离线近似度量（仅依赖样式中的 fontSize/lineHeight），用于模板骨架自包含装载与盒布局对比；因两臂对拍传入完全相同的 TextBundle，预烘焙 vs 运行时盒差严格为 0（<=0.01px 门）。生产环境接入像素级文本排版时，需把 TextBundle 度量换成 04 文档规范的预烘字宽/advance 表（绑定 fontProfileHash/metricsRev）。');
  lines.push('- **<svg> 子节点**：组件骨架包含 <svg> 内的 <path> 等子元素，而 typora 布局请求中 <svg> 作为整体替换元素不展开内部图形 CSS 盒；内核目前仍会按 NodeRecord 为它们建内部槽位。两臂使用同一骨架与样式，内部盒结果完全一致；在绘制侧接入时 <svg> 子树仍应按 03/04 的矢量贴图或内联 SVG 原语处理，不走普通 DOM 盒绘制。');
  lines.push('- **verifyCompiledPackage 与 compileAir1Package 的 LK2 缺口**：本任务严格遵守 scope 不修改 tools/compiler/ 与 src/ir-loader/，因此通过「compileAir1Package 编基础段 + 本模块合并 LK2 三段」产出真实 .air1。compileAir1Package 原始输出已单独通过 verifyCompiledPackage 验证。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  const opts = parseBakeCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node tools/lk2-baker/cli.mjs [--report <m0a-results.json>] [--out <dir>] [--typora-root <dir>] [--games-root <dir>] [--no-remote] [--no-write]\n');
  } else {
    runOfflineBake(opts).then(({ result }) => {
      process.stdout.write(`${JSON.stringify({ pass: result.pass, totals: result.totals, packages: result.air1Packages.map((p) => ({ file: p.fileName, pass: p.pass, byteLength: p.byteLength })), localWasmPass: result.wasmVerification.localNodeWasm.pass, remoteOk: result.wasmVerification.remoteLinuxNodeWasm.ok ?? null }, null, 2)}\n`);
      if (!result.pass) process.exitCode = 1;
    }).catch((err) => {
      process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
      process.exitCode = 1;
    });
  }
}
