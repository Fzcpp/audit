import { boxesToSnapshot, compareBoxSnapshots } from './lib/common.mjs';

export const BASE_TEXT_STRING = '圣水 4/10 经典卡组：巨人、火枪手与野蛮人协同推进';

export function buildLayoutScenarios() {
  return [
    {
      name: 'flex-row-chinese-mixed',
      descriptor: {
        viewport: { width: 960, height: 720, dpr: 1 },
        nodes: [
          { key: 'root', tag: 'div', style: { display: 'flex', width: '600px', height: '120px', columnGap: '12px', justifyContent: 'space-between', alignItems: 'center', padding: '8px' } },
          { key: 'card-a', parentKey: 'root', tag: 'div', style: { display: 'block', width: '150px', fontSize: '14px', lineHeight: '20px' }, text: '圣水 4/10 经典卡组' },
          { key: 'card-b', parentKey: 'root', tag: 'div', style: { display: 'block', width: '180px', height: '50px' } },
          { key: 'card-c', parentKey: 'root', tag: 'div', style: { display: 'flex', width: '120px', flexDirection: 'column', rowGap: '6px' } },
          { key: 'card-c1', parentKey: 'card-c', tag: 'div', style: { width: '90px', height: '22px' } },
          { key: 'card-c2', parentKey: 'card-c', tag: 'div', style: { width: '110px', fontSize: '13px', lineHeight: '19px' }, text: '经典挑战 12 胜' },
        ],
      },
    },
    {
      name: 'grid-template-three-columns',
      descriptor: {
        viewport: { width: 960, height: 720, dpr: 1 },
        nodes: [
          { key: 'grid', tag: 'div', style: { display: 'grid', width: '640px', gridTemplateColumns: '180px 1fr 140px', columnGap: '12px', rowGap: '10px', padding: '10px' } },
          { key: 'g1', parentKey: 'grid', tag: 'div', style: { height: '40px' }, text: '竞技场' },
          { key: 'g2', parentKey: 'grid', tag: 'div', style: { height: '60px' }, text: '圣水 4/10 经典卡组详情' },
          { key: 'g3', parentKey: 'grid', tag: 'div', style: { height: '40px' } },
          { key: 'g4', parentKey: 'grid', tag: 'div', style: { gridColumn: 'span 2', height: '32px' } },
          { key: 'g5', parentKey: 'grid', tag: 'div', style: { height: '24px', fontSize: '12px', lineHeight: '18px' }, text: '胜率 58%' },
        ],
      },
    },
    {
      name: 'multi-line-chinese-wrap',
      descriptor: {
        viewport: { width: 960, height: 720, dpr: 1 },
        nodes: [
          { key: 'wrap', tag: 'div', style: { display: 'block', width: '320px', fontSize: '14px', lineHeight: '22px' }, text: '圣水 4/10 经典卡组：圣水费用与卡牌循环节奏分析，巨人推进时搭配火枪手与哥布林投矛手形成双路压制，注意保留小法术应对骷髅军团。' },
          { key: 'sub', parentKey: 'wrap', tag: 'div', style: { display: 'block', width: '260px', fontSize: '13px', lineHeight: '20px', marginTop: '8px' }, text: '经典卡组胜率与圣水消耗曲线' },
        ],
      },
    },
  ];
}

export function buildTextBundleFromFontShaper(text, shaper, lineHeightPx, fontKeyId = 1) {
  const meta = shaper.face;
  const ascent = meta ? meta.ascenderPx : 12;
  const descent = meta ? Math.abs(meta.descenderPx) : 3;
  const bundle = shaper.buildTextBundleAdvances(text);
  const width = bundle.advances.reduce((sum, v) => sum + v, 0);
  const naturalLineHeight = meta && meta.lineHeightPx > 0 ? meta.lineHeightPx : lineHeightPx;
  const effectiveLineHeight = lineHeightPx || naturalLineHeight;
  return {
    text: bundle.text,
    inline: [{
      kind: 'text',
      width,
      ascent,
      descent,
      normalLineHeight: naturalLineHeight,
      trimWidth: width,
      strutAscent: ascent,
      text: bundle.text,
      textOffset: 0,
      advances: bundle.advances,
      lineAscent: ascent,
      lineBoxHeight: effectiveLineHeight,
      advanceOnly: false,
      naturalLineHeight,
    }],
    textMetrics: {
      width,
      ascent,
      descent,
      normalLineHeight: naturalLineHeight,
      xHeight: ascent * 0.52,
      strutAscent: ascent,
      lineAscent: ascent,
      lineBoxHeight: effectiveLineHeight,
    },
    fontMetrics: {
      ascent,
      descent,
      strutAscent: ascent,
      normalLineHeight: naturalLineHeight,
      lineAscent: ascent,
      lineBoxHeight: effectiveLineHeight,
      primaryNormalLineHeight: naturalLineHeight,
      primaryLineAscent: ascent,
    },
    metricsRev: fontKeyId,
  };
}

export function buildDeltaPlan(roundIndex) {
  const widthA = 200 + ((roundIndex * 7) % 90);
  const widthB = 120 + ((roundIndex * 11) % 70);
  const heightCardB = 44 + ((roundIndex * 3) % 30);
  const rowGap = 4 + (roundIndex % 5) * 2;
  const phrases = [
    '圣水 4/10 经典卡组',
    '圣水 5/10 快攻推进卡组',
    '圣水 3/10 防守反击卡组',
    '圣水 6/10 重型推进卡组',
    '圣水 2/10 速转循环卡组',
  ];
  const textA = `${phrases[roundIndex % phrases.length]} #${roundIndex}`;
  const ops = [
    { op: 'SetStyle', nodeId: 'card-a', style: { display: 'block', width: `${widthA}px`, fontSize: '14px', lineHeight: '20px' } },
    { op: 'SetText', nodeId: 'card-a', text: textA, advances: Array.from(textA, (ch) => (ch.codePointAt(0) > 0x2e80 ? 14 : 7.5)) },
    { op: 'SetStyle', nodeId: 'card-b', style: { display: 'block', width: `${widthB}px`, height: `${heightCardB}px` } },
    { op: 'SetStyle', nodeId: 'card-c', style: { display: 'flex', width: `${120 + (roundIndex % 3) * 15}px`, flexDirection: 'column', rowGap: `${rowGap}px` } },
  ];
  if (roundIndex % 5 === 4) {
    ops.push({ op: 'InsertNode', record: { key: `tmp-${roundIndex}`, parentKey: 'card-c', order: 9, style: { width: '70px', height: '18px' }, tag: 'div', text: `临时 ${roundIndex}` } });
  }
  if (roundIndex % 5 === 0 && roundIndex > 0) {
    ops.push({ op: 'RemoveNode', nodeId: `tmp-${roundIndex - 1}` });
  }
  return { ops };
}

export function buildCleanDescriptorFromPlan(mountDescriptor, plan) {
  const descriptor = {
    viewport: { ...mountDescriptor.viewport },
    nodes: mountDescriptor.nodes
      .filter((n) => !/^tmp-/.test(String(n.key)))
      .map((n) => ({ ...n, style: { ...(n.style || {}) } })),
  };
  const byKey = new Map(descriptor.nodes.map((n) => [n.key, n]));
  for (const op of plan.ops || []) {
    if (op.op === 'SetStyle') {
      const node = byKey.get(op.nodeId);
      if (node) node.style = { ...node.style, ...op.style };
    } else if (op.op === 'SetText') {
      const node = byKey.get(op.nodeId);
      if (node) {
        node.text = op.text;
        if (op.advances) node.advances = op.advances;
      }
    } else if (op.op === 'InsertNode' && op.record) {
      descriptor.nodes.push({ ...op.record, style: { ...(op.record.style || {}) } });
    } else if (op.op === 'RemoveNode') {
      const idx = descriptor.nodes.findIndex((n) => n.key === op.nodeId);
      if (idx >= 0) descriptor.nodes.splice(idx, 1);
    }
  }
  return descriptor;
}

export function runKernelCoreVerification(wasmBytes, createAuditKernelSession, options = {}) {
  const deltaRounds = options.deltaRounds || 100;
  const results = {
    ok: false,
    environment: typeof window !== 'undefined' ? 'browser' : 'node',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
    mount: null,
    scenarios: {},
    crossEnvironmentBitExact: null,
    delta100: null,
    memoryGrowth: null,
    fontBundleIntegration: null,
    dispose: null,
    errors: [],
  };

  let session = null;
  try {
    session = options.session || null;
    if (!session) {
      const startedAt = Date.now();
      session = createAuditKernelSession(wasmBytes);
      // createAuditKernelSession is async; callers await before invoking sync core.
      return session.then((s) => runKernelCoreWithSession(s, wasmBytes, createAuditKernelSession, deltaRounds, results));
    }
    return Promise.resolve(runKernelCoreWithSession(session, wasmBytes, createAuditKernelSession, deltaRounds, results));
  } catch (err) {
    results.errors.push(err && err.stack ? err.stack : String(err));
    if (session && typeof session.disposeAll === 'function') {
      try { session.disposeAll(); } catch { /* ignore */ }
    }
    return Promise.resolve(results);
  }
}

async function runKernelCoreWithSession(session, wasmBytes, createAuditKernelSession, deltaRounds, results) {
  const toPlain = (snap) => {
    const plain = {};
    for (const [k, arr] of Object.entries(snap)) plain[k] = Array.from(arr);
    return plain;
  };

  try {
    const scenarios = buildLayoutScenarios();
    for (const scenario of scenarios) {
      const res = session.mountTree(scenario.name, scenario.descriptor);
      const snap = toPlain(boxesToSnapshot(res.boxesSoA));
      let nonZeroOk = res.status === 0 && res.boxCount === scenario.descriptor.nodes.length;
      for (const node of scenario.descriptor.nodes) {
        const row = snap[String(node.key)];
        if (!row) { nonZeroOk = false; continue; }
        const [x, y, w, h] = row;
        if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) nonZeroOk = false;
      }
      results.scenarios[scenario.name] = {
        status: res.status,
        boxCount: res.boxCount,
        nonZeroOk,
        snapshot: snap,
      };
    }
    results.mount = { scenarioCount: scenarios.length, allNonZeroOk: Object.values(results.scenarios).every((s) => s.nonZeroOk) };

    const flexDesc = scenarios[0].descriptor;
    session.mountTree('delta-bench', flexDesc);
    const cleanSession = await createAuditKernelSession(wasmBytes);

    try {
      let lastDeltaRes = null;
      let nonOkCount = 0;
      let resyncCount = 0;
      let detachedViewError = false;
      const inputCapacities = [session.exports.audit_input_capacity()];
      const memBytesStart = session.exports.memory.buffer.byteLength;

      for (let i = 0; i < deltaRounds; i += 1) {
        const plan = buildDeltaPlan(i);
        const res = session.updateDelta('delta-bench', plan);
        if (res.status !== 0) nonOkCount += 1;
        if (res.resyncRecovered) resyncCount += 1;
        inputCapacities.push(session.exports.audit_input_capacity());

        const viewCheck = new Uint8Array(session.exports.memory.buffer, session.exports.audit_input_ptr() >>> 0, 4);
        if (viewCheck.length !== 4) detachedViewError = true;
        lastDeltaRes = res;
      }
      const memoryBytesAfterDeltas = session.exports.memory.buffer.byteLength;
      const inputCapStable = inputCapacities.every((c) => c === inputCapacities[0]);

      let cleanDescriptor = flexDesc;
      for (let i = 0; i < deltaRounds; i += 1) {
        cleanDescriptor = buildCleanDescriptorFromPlan(cleanDescriptor, buildDeltaPlan(i));
      }
      const cleanFinal = cleanSession.mountTree('clean-full', cleanDescriptor);
      const deltaSnap = toPlain(boxesToSnapshot(lastDeltaRes.boxesSoA));
      const cleanSnap = toPlain(boxesToSnapshot(cleanFinal.boxesSoA));
      const cmp = compareBoxSnapshots(deltaSnap, cleanSnap);

      results.delta100 = {
        rounds: deltaRounds,
        nonOkCount,
        resyncCount,
        statusAfterLast: lastDeltaRes ? lastDeltaRes.status : null,
        inputCapacityFirst: inputCapacities[0],
        inputCapacityLast: inputCapacities[inputCapacities.length - 1],
        inputCapacityStable: inputCapStable,
        inputCapacityMin: Math.min(...inputCapacities),
        inputCapacityMax: Math.max(...inputCapacities),
        detachedViewError,
        vsCleanFull: cmp,
        deltaSnapshot: deltaSnap,
        cleanSnapshot: cleanSnap,
      };

      const bigText = '圣水 4/10 经典卡组扩容验证段落。'.repeat(600);
      const bigAdv = Array.from(bigText, () => 12);
      const bigRes = session.updateDelta('delta-bench', {
        ops: [{ op: 'SetText', nodeId: 'card-a', text: bigText, advances: bigAdv }],
      });
      const memBytesAfterBigText = session.exports.memory.buffer.byteLength;

      const growClean = await createAuditKernelSession(wasmBytes);
      try {
        const cleanAfterBig = growClean.mountTree('g', {
          ...cleanDescriptor,
          nodes: cleanDescriptor.nodes.map((n) => n.key === 'card-a' ? { ...n, text: bigText, advances: bigAdv } : n),
        });
        const bigCompareVsCleanFull = compareBoxSnapshots(
          toPlain(boxesToSnapshot(bigRes.boxesSoA)),
          toPlain(boxesToSnapshot(cleanAfterBig.boxesSoA)),
        );

        const afterBigDelta = session.updateDelta('delta-bench', {
          ops: [{ op: 'SetStyle', nodeId: 'card-b', style: { width: '137px', height: '52px' } }],
        });
        const mirrorDelta = growClean.updateDelta('g', {
          ops: [{ op: 'SetStyle', nodeId: 'card-b', style: { width: '137px', height: '52px' } }],
        });
        const growCmp = compareBoxSnapshots(
          toPlain(boxesToSnapshot(afterBigDelta.boxesSoA)),
          toPlain(boxesToSnapshot(mirrorDelta.boxesSoA)),
        );
        results.memoryGrowth = {
          bigTextCodePoints: bigAdv.length,
          bigResStatus: bigRes.status,
          afterBigResStatus: afterBigDelta.status,
          memoryBytesBefore: memBytesStart,
          memoryBytesAfterDeltas,
          memoryBytesAfterBigText: memBytesAfterBigText,
          memoryGrew: memBytesAfterBigText > memoryBytesAfterDeltas,
          inputCapacityBeforeBig: inputCapacities[0],
          inputCapacityAfterBig: session.exports.audit_input_capacity(),
          bigCompareVsCleanFull,
          postGrowDeltaVsClean: growCmp,
        };
      } finally {
        growClean.disposeAll();
      }

      results.dispose = { beforeDisposeTrees: session.hasTree('delta-bench') };
      session.disposeAll();
      let disposedThrows = false;
      try {
        session.mountTree('after-dispose', flexDesc);
      } catch (err) {
        disposedThrows = Boolean(err);
      }
      results.dispose.afterDisposeHasTree = session.hasTree('delta-bench');
      results.dispose.mountAfterDisposeThrows = disposedThrows;
      results.ok = Boolean(
        results.mount.allNonZeroOk
        && nonOkCount === 0
        && cmp.equal
        && !detachedViewError
        && inputCapStable
        && results.memoryGrowth
        && results.memoryGrowth.bigResStatus === 0
        && results.memoryGrowth.bigCompareVsCleanFull.equal
        && results.memoryGrowth.postGrowDeltaVsClean.equal
        && results.dispose.afterDisposeHasTree === false
        && disposedThrows,
      );
      return results;
    } finally {
      cleanSession.disposeAll();
    }
  } catch (err) {
    results.errors.push(err && err.stack ? err.stack : String(err));
    try { session.disposeAll(); } catch { /* ignore */ }
    return results;
  }
}

export function runFontNodeCheck(wasmBytes, loadFontShaper) {
  const out = { ok: false, wasmByteLength: wasmBytes.byteLength || wasmBytes.length || 0 };
  return loadFontShaper(wasmBytes).then((shaper) => {
    out.moduleLoaded = true;
    out.hasKerningBeforeOpen = shaper.hasKerning;
    out.ok = true;
    return out;
  }).catch((err) => {
    out.error = err && err.stack ? err.stack : String(err);
    return out;
  });
}
