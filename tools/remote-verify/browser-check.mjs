import {
  boxesToSnapshot,
  compareBoxSnapshots,
} from './lib/common.mjs';
import {
  buildCleanDescriptorFromPlan,
  buildDeltaPlan,
  buildLayoutScenarios,
  buildTextBundleFromFontShaper,
} from './scenarios.mjs';

function toPlainSnapshot(boxesSoA) {
  const raw = boxesToSnapshot(boxesSoA);
  const out = {};
  for (const [k, arr] of Object.entries(raw)) out[k] = Array.from(arr);
  return out;
}

function statsSummary(values) {
  if (!values.length) return { count: 0, mean: null, max: null };
  let sum = 0;
  let max = 0;
  for (const v of values) {
    const a = Math.abs(v);
    sum += a;
    max = Math.max(max, a);
  }
  return { count: values.length, mean: sum / values.length, max };
}

function buildFontCssFontFace(fontConfig, fontFormat, fontUrl, fontBuffer, shaper, fontSizePx) {
  const meta = shaper.openFont(fontBuffer, { faceIndex: fontConfig.faceIndex || 0, fontSizePx });
  return meta;
}

export async function runBrowserVerification({ origin } = {}) {
  const baseOrigin = origin || window.location.origin;
  const out = {
    ok: false,
    environment: 'browser-chromium',
    userAgent: navigator.userAgent,
    hrefOrigin: window.location.origin,
    wasmInstantiateKinds: {},
    kernel: null,
    crossEnvironment: null,
    fonts: [],
    errors: [],
  };

  try {
    const kernelMod = await import(`${baseOrigin}/kernel/session.mjs`);
    const fontMod = await import(`${baseOrigin}/src/font-shaper-rs/index.mjs`);
    out.dynamicImports = { kernel: typeof kernelMod.createAuditKernelSession === 'function', fontShaper: typeof fontMod.loadFontShaper === 'function' };

    const layoutWasmResp = await fetch(`${baseOrigin}/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`);
    if (!layoutWasmResp.ok) throw new Error(`layout wasm fetch HTTP ${layoutWasmResp.status}`);
    const layoutMime = layoutWasmResp.headers.get('content-type');
    let layoutStreamInstantiateOk = false;
    try {
      await WebAssembly.instantiateStreaming(layoutWasmResp.clone(), {});
      layoutStreamInstantiateOk = true;
    } catch {
      layoutStreamInstantiateOk = false;
    }
    const layoutBytes = new Uint8Array(await layoutWasmResp.arrayBuffer());

    const { instance: layoutInstance, module: layoutModule } = await WebAssembly.instantiate(layoutBytes, {});
    out.wasmInstantiateKinds.layout = {
      mime: layoutMime,
      instantiateStreaming: layoutStreamInstantiateOk,
      moduleViaInstantiate: Boolean(layoutModule instanceof WebAssembly.Module),
      exportsViaInstance: typeof layoutInstance.exports.audit_step === 'function',
    };
    out.wasmInstantiateKinds.TextEncoderNative = typeof TextEncoder !== 'undefined' && typeof new TextEncoder().encode('圣水').byteLength === 'number';

    const session = await kernelMod.createAuditKernelSession(layoutBytes);
    const scenarios = buildLayoutScenarios();
    const scenarioResults = {};
    for (const scenario of scenarios) {
      const res = session.mountTree(scenario.name, scenario.descriptor);
      const snap = toPlainSnapshot(res.boxesSoA);
      let nonZeroOk = res.status === 0 && res.boxCount === scenario.descriptor.nodes.length;
      for (const node of scenario.descriptor.nodes) {
        const row = snap[String(node.key)];
        if (!row) { nonZeroOk = false; continue; }
        const [x, y, w, h] = row;
        if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) nonZeroOk = false;
      }
      scenarioResults[scenario.name] = {
        status: res.status,
        boxCount: res.boxCount,
        nonZeroOk,
        snapshot: snap,
      };
    }

    const flexDesc = scenarios[0].descriptor;
    session.mountTree('delta-bench', flexDesc);
    const cleanSession = await kernelMod.createAuditKernelSession(layoutInstance.exports);

    let lastDeltaRes = null;
    let nonOkCount = 0;
    let resyncCount = 0;
    let detachedError = null;
    const inputCapacities = [session.exports.audit_input_capacity()];
    const memBytesBefore = session.exports.memory.buffer.byteLength;

    try {
      for (let i = 0; i < 100; i += 1) {
        const res = session.updateDelta('delta-bench', buildDeltaPlan(i));
        if (res.status !== 0) nonOkCount += 1;
        if (res.resyncRecovered) resyncCount += 1;
        inputCapacities.push(session.exports.audit_input_capacity());
        try {
          const fresh = new Float32Array(session.exports.memory.buffer, session.exports.audit_input_ptr() >>> 0, 4);
          if (fresh.length !== 4) detachedError = 'unexpected-f32-length';
        } catch (err) {
          detachedError = String(err && err.message || err);
        }
        lastDeltaRes = res;
      }
      const memBytesAfterDeltas = session.exports.memory.buffer.byteLength;
      const inputCapStable = inputCapacities.every((c) => c === inputCapacities[0]);

      let cleanDescriptor = flexDesc;
      for (let i = 0; i < 100; i += 1) {
        cleanDescriptor = buildCleanDescriptorFromPlan(cleanDescriptor, buildDeltaPlan(i));
      }
      const cleanFinal = cleanSession.mountTree('clean-full', cleanDescriptor);
      const deltaSnap = toPlainSnapshot(lastDeltaRes.boxesSoA);
      const cleanSnap = toPlainSnapshot(cleanFinal.boxesSoA);
      const vsCleanFull = compareBoxSnapshots(deltaSnap, cleanSnap);

      const bigText = '圣水 4/10 经典卡组扩容验证段落。'.repeat(1500);
      const bigAdv = Array.from(bigText, () => 12);
      const bigRes = session.updateDelta('delta-bench', {
        ops: [{ op: 'SetText', nodeId: 'card-a', text: bigText, advances: bigAdv }],
      });
      const memBytesAfterBig = session.exports.memory.buffer.byteLength;

      const growCleanSession = await kernelMod.createAuditKernelSession(layoutBytes);
      let bigCompareVsCleanFull = null;
      let postGrowDeltaVsClean = null;
      try {
        const cleanAfterBig = growCleanSession.mountTree('g', {
          ...cleanDescriptor,
          nodes: cleanDescriptor.nodes.map((n) => n.key === 'card-a' ? { ...n, text: bigText, advances: bigAdv } : n),
        });
        bigCompareVsCleanFull = compareBoxSnapshots(
          toPlainSnapshot(bigRes.boxesSoA),
          toPlainSnapshot(cleanAfterBig.boxesSoA),
        );
        const afterBigDelta = session.updateDelta('delta-bench', {
          ops: [{ op: 'SetStyle', nodeId: 'card-b', style: { width: '137px', height: '52px' } }],
        });
        const mirrorDelta = growCleanSession.updateDelta('g', {
          ops: [{ op: 'SetStyle', nodeId: 'card-b', style: { width: '137px', height: '52px' } }],
        });
        postGrowDeltaVsClean = compareBoxSnapshots(
          toPlainSnapshot(afterBigDelta.boxesSoA),
          toPlainSnapshot(mirrorDelta.boxesSoA),
        );
      } finally {
        growCleanSession.disposeAll();
      }

      const disposeCheck = { beforeDisposeHasTree: session.hasTree('delta-bench') };
      session.disposeAll();
      disposeCheck.afterDisposeHasTree = session.hasTree('delta-bench');
      disposeCheck.mountAfterDisposeThrows = false;
      try {
        session.mountTree('after-dispose', flexDesc);
      } catch {
        disposeCheck.mountAfterDisposeThrows = true;
      }

      out.kernel = {
        statusOk: nonOkCount === 0,
        mount: {
          scenarioCount: scenarios.length,
          allNonZeroOk: Object.values(scenarioResults).every((s) => s.nonZeroOk),
        },
        scenarios: scenarioResults,
        delta100: {
          rounds: 100,
          nonOkCount,
          resyncCount,
          statusAfterLast: lastDeltaRes ? lastDeltaRes.status : null,
          inputCapacityFirst: inputCapacities[0],
          inputCapacityLast: inputCapacities[inputCapacities.length - 1],
          inputCapacityStable: inputCapStable,
          inputCapacityMin: Math.min(...inputCapacities),
          inputCapacityMax: Math.max(...inputCapacities),
          memoryBytesBefore: memBytesBefore,
          memoryBytesAfterDeltas: memBytesAfterDeltas,
          memoryBytesAfterBig: memBytesAfterBig,
          memoryGrew: memBytesAfterBig > memBytesAfterDeltas,
          detachedError,
          vsCleanFull,
          deltaSnapshot: deltaSnap,
        },
        memoryGrowth: {
          bigTextCodePoints: bigAdv.length,
          bigResStatus: bigRes.status,
          bigCompareVsCleanFull,
          postGrowDeltaVsClean,
        },
        dispose: disposeCheck,
      };

      const fontManifestResp = await fetch(`${baseOrigin}/__fonts__/manifest.json`);
      if (!fontManifestResp.ok) throw new Error(`font manifest HTTP ${fontManifestResp.status}`);
      const fontManifest = await fontManifestResp.json();

      const fontWasmResp = await fetch(`${baseOrigin}/crates/audit-font-shaper/dist/audit_font_shaper.wasm`);
      if (!fontWasmResp.ok) throw new Error(`font wasm HTTP ${fontWasmResp.status}`);
      const fontMime = fontWasmResp.headers.get('content-type');
      const fontBytes = new Uint8Array(await fontWasmResp.arrayBuffer());
      out.wasmInstantiateKinds.fontShaper = { mime: fontMime, byteLength: fontBytes.byteLength };

      const shaper = await fontMod.loadFontShaper(fontBytes);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const container = document.createElement('div');
      container.style.position = 'absolute';
      container.style.left = '-10000px';
      container.style.top = '0px';
      container.style.visibility = 'hidden';
      document.body.appendChild(container);

      const fontResults = [];
      for (const fontConfig of fontManifest.fonts || []) {
        const fontUrl = `${baseOrigin}/__fontbin__/${fontConfig.key}${fontConfig.ext}`;
        const fontRes = await fetch(fontUrl);
        if (!fontRes.ok) throw new Error(`font binary HTTP ${fontRes.status} for ${fontConfig.key}`);
        const fontBuffer = await fontRes.arrayBuffer();

        const cssFontFamily = fontConfig.cssFamily;

        const fontSizePx = 16;
        const lineHeightPx = 22;
        let meta = null;
        try {
          meta = buildFontCssFontFace(fontConfig, fontConfig.ext, fontUrl, fontBuffer, shaper, fontSizePx);
        } catch (err) {
          fontResults.push({
            key: fontConfig.key,
            fileName: fontConfig.fileName,
            package: fontConfig.package,
            license: fontConfig.license,
            ok: false,
            error: `openFont failed: ${err.message || String(err)}`,
            code: err.code,
          });
          continue;
        }

        let fontFaceLoaded = false;
        let fontFaceError = null;
        try {
          const aliasFamily = fontConfig.fontFaceAliasFamily || cssFontFamily;
          const ff = new FontFace(aliasFamily, `url("${fontUrl}")`, {
            weight: '400',
            style: 'normal',
          });
          await ff.load();
          document.fonts.add(ff);
          fontFaceLoaded = true;
        } catch (err) {
          fontFaceError = String(err && err.message || err);
        }

        const probeSamples = fontConfig.samples;
        const charErrors = [];
        const stringErrors = [];
        const stringDetails = [];
        const lineChecks = [];
        const resolver = shaper.toAdvanceResolver({ mode: 'cp_prev', includeKerning: true });

        for (const sample of probeSamples) {
          const text = sample.text;
          const cps = Array.from(text, (ch) => ch.codePointAt(0));
          const advances = shaper.getAdvances(cps);
          let kernSum = 0;
          for (let i = 1; i < cps.length; i += 1) kernSum += shaper.getKerning(cps[i - 1], cps[i]);
          let shaperSum = 0;
          for (const v of advances) shaperSum += v;
          shaperSum += kernSum;

          for (let i = 0; i < cps.length; i += 1) {
            if (!sample.perChar || cps[i] === 32) continue;
            ctx.font = `${fontSizePx}px "${cssFontFamily}"`;
            const singleCanvasAdv = ctx.measureText(String.fromCodePoint(cps[i])).width;
            charErrors.push(Number(advances[i]) - singleCanvasAdv);
          }

          ctx.font = `${fontSizePx}px "${cssFontFamily}"`;
          ctx.letterSpacing = '0px';
          ctx.fontKerning = 'normal';
          const canvasWidth = ctx.measureText(text).width;
          stringErrors.push(shaperSum - canvasWidth);
          stringDetails.push({
            label: sample.label,
            lengthCodePoints: cps.length,
            shaperAdvancePx: shaperSum,
            shaperBaseOnlyPx: shaperSum - kernSum,
            canvasMeasurePx: canvasWidth,
            absErrorPx: Math.abs(shaperSum - canvasWidth),
            relErrorPct: canvasWidth > 0 ? (Math.abs(shaperSum - canvasWidth) / canvasWidth) * 100 : 0,
          });

          if (sample.wrap && lineHeightPx > 0) {
            const width = sample.wrapWidthPx;
            const bundle = buildTextBundleFromFontShaper(text, shaper, lineHeightPx);
            const kernelSession = await kernelMod.createAuditKernelSession(layoutBytes);
            let kernelLines = null;
            let kernelHeight = null;
            try {
              const kres = kernelSession.mountTree('line-check', {
                viewport: { width: 800, height: 600, dpr: 1 },
                nodes: [{
                  key: 'p',
                  tag: 'div',
                  style: { display: 'block', width: `${width}px`, fontSize: `${fontSizePx}px`, lineHeight: `${lineHeightPx}px` },
                  textBundle: bundle,
                }],
              });
              kernelLines = kres.boxesSoA.lineCount[0];
              kernelHeight = kres.boxesSoA.h[0];
            } finally {
              kernelSession.disposeAll();
            }

            const div = document.createElement('div');
            div.style.display = 'block';
            div.style.width = `${width}px`;
            div.style.fontSize = `${fontSizePx}px`;
            div.style.lineHeight = `${lineHeightPx}px`;
            div.style.fontFamily = `"${cssFontFamily}"`;
            div.style.boxSizing = 'content-box';
            div.style.padding = '0';
            div.style.margin = '0';
            div.textContent = text;
            container.appendChild(div);
            const offsetHeight = div.offsetHeight;
            const domLines = Math.round(offsetHeight / lineHeightPx);
            const divRectWidth = div.getBoundingClientRect().width;
            div.remove();

            lineChecks.push({
              label: sample.label,
              widthPx: width,
              divRectWidth,
              lineHeightPx,
              kernelLineCount: kernelLines,
              kernelHeightPx: kernelHeight,
              domOffsetHeightPx: offsetHeight,
              domLineCountFromOffsetHeight: domLines,
              lineCountMatch: Number(kernelLines) === domLines,
            });
          }
        }

        fontResults.push({
          key: fontConfig.key,
          fileName: fontConfig.fileName,
          package: fontConfig.package,
          license: fontConfig.license,
          fontLicenseNote: fontConfig.fontLicenseNote || null,
          cssFamily: cssFontFamily,
          faceIndex: fontConfig.faceIndex || 0,
          ok: true,
          fontFaceLoadedViaFontFaceApi: fontFaceLoaded,
          fontFaceLoadError: fontFaceError,
          faceMeta: {
            unitsPerEm: meta.unitsPerEm,
            ascenderPx: meta.ascenderPx,
            descenderPx: meta.descenderPx,
            lineHeightPx: meta.lineHeightPx,
          },
          resolverMode: resolver.advanceResolverArg,
          charAdvanceError: statsSummary(charErrors),
          stringAdvanceError: statsSummary(stringErrors),
          stringDetails,
          lineChecks,
          allLineCountsMatch: lineChecks.length > 0 && lineChecks.every((c) => c.lineCountMatch),
        });
      }
      container.remove();
      out.fonts = fontResults;
      void shaper;
    } catch (err) {
      out.errors.push(err && err.stack ? err.stack : String(err));
      try { session.disposeAll(); } catch { /* ignore */ }
      try { cleanSession.disposeAll(); } catch { /* ignore */ }
      return out;
    }

    out.crossEnvironment = null;
    out.ok = Boolean(
      out.kernel
      && out.kernel.mount.allNonZeroOk
      && out.kernel.delta100.nonOkCount === 0
      && out.kernel.delta100.vsCleanFull.equal
      && out.kernel.delta100.detachedError === null
      && out.kernel.memoryGrowth.bigCompareVsCleanFull.equal
      && out.kernel.memoryGrowth.postGrowDeltaVsClean.equal
      && out.kernel.dispose.afterDisposeHasTree === false
      && out.kernel.dispose.mountAfterDisposeThrows
      && out.fonts.length > 0
      && out.fonts.every((f) => f.ok)
      && out.fonts.every((f) => f.allLineCountsMatch),
    );
    return out;
  } catch (err) {
    out.errors.push(err && err.stack ? err.stack : String(err));
    return out;
  }
}

export { compareBoxSnapshots };

if (typeof window !== 'undefined') {
  window.__runM84BrowserVerify = runBrowserVerification;
  window.__M84_BROWSER_READY__ = true;
}
