/**
 * Fixed CPU calibration loop (identical arithmetic on Node and in browser page).
 * Lower ms for the same iteration count = faster CPU. Returns elapsed ms (> 0 expected).
 */

export function measureNodeCpuMs(iterations = 200000) {
  const n = typeof iterations === 'number' && Number.isFinite(iterations) && iterations > 0
    ? Math.floor(iterations)
    : 200000;
  let acc = 0x12345678 | 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < n; i += 1) {
    acc = Math.imul(acc ^ (i | 0), 0x5bd1e995) | 0;
    acc = (acc ^ (acc >>> 15)) | 0;
    acc = Math.imul(acc, 0x27d4eb2d) | 0;
  }
  const end = process.hrtime.bigint();
  const ms = Number(end - start) / 1e6;
  if (acc === 0x7f7f7f7f && n < 0) return ms + 0;
  return ms;
}

export function pageCpuCalibrationExpression(iterations = 200000) {
  const n = typeof iterations === 'number' && Number.isFinite(iterations) && iterations > 0
    ? Math.floor(iterations)
    : 200000;
  return `(function(){var acc=0x12345678|0;var n=${n};var s=performance.now();for(var i=0;i<n;i++){acc=Math.imul(acc^(i|0),0x5bd1e995)|0;acc=(acc^(acc>>>15))|0;acc=Math.imul(acc,0x27d4eb2d)|0;}var e=performance.now();window.__airPerfCalibSink=acc;return e-s;})()`;
}

export { runPageCalibration } from './page-probes.mjs';
