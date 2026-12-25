import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEVICE_MATRIX_SCHEMA_VERSION,
  L4_CHECK_IDS,
  buildL4DeviceMatrix,
  summarizeL4DeviceMatrix,
  validateL4DeviceMatrix,
} from '../../tools/m3/device-matrix.mjs';

test('矩阵模板：设备×微信×基础库笛卡尔积 × 7 项全部 pending/unverified、不填假结论', () => {
  const m = buildL4DeviceMatrix({
    devices: ['Pixel', 'iPhone'],
    wechatVersions: ['8.0.28'],
    sdkVersions: ['3.4.9', '3.8.0'],
  });
  assert.equal(m.schemaVersion, DEVICE_MATRIX_SCHEMA_VERSION);
  assert.equal(m.overallVerdict, 'pending');
  assert.equal(m.summary.combos, 4);
  assert.equal(m.summary.cells, 28);
  assert.equal(m.summary.pending, 28);
  assert.equal(m.summary.verified, 0);
  assert.deepEqual(m.checks.map((c) => c.id), [...L4_CHECK_IDS]);
  assert.deepEqual([...L4_CHECK_IDS], [
    'EV-SYS-01', 'EV-CAP-01', 'EV-WEBGL2-01', 'EV-TEXT-01',
    'EV-JSVM-01', 'EV-IMG-01', 'EV-GLSTATE-01',
  ]);
  for (const cell of m.cells) {
    assert.equal(cell.status, 'unverified');
    assert.equal(cell.verdict, 'pending');
    assert.equal(cell.evidence, null);
    assert.ok(L4_CHECK_IDS.includes(cell.checkId));
  }
  const byCombo = new Map();
  for (const cell of m.cells) {
    const key = `${cell.device}/${cell.wechatVersion}/${cell.sdkVersion}`;
    byCombo.set(key, (byCombo.get(key) || 0) + 1);
  }
  assert.equal(byCombo.size, 4);
  for (const n of byCombo.values()) assert.equal(n, 7);
  assert.deepEqual(validateL4DeviceMatrix(m), { ok: true, errors: [] });
  assert.deepEqual(summarizeL4DeviceMatrix(m), { cells: 28, verified: 0, failed: 0, pending: 28, overallVerdict: 'pending' });
});

test('矩阵模板缺省维度：单点占位保持三维结构恒在', () => {
  const m = buildL4DeviceMatrix({});
  assert.deepEqual(m.dimensions.devices, ['unfilled-device']);
  assert.deepEqual(m.dimensions.wechatVersions, ['unfilled-wechat']);
  assert.deepEqual(m.dimensions.sdkVersions, ['unfilled-sdk']);
  assert.equal(m.summary.cells, 7);
  assert.equal(validateL4DeviceMatrix(m).ok, true);
});

test('矩阵模板非法输入 fail-closed：空数组/重复/空白项抛错', () => {
  assert.throws(() => buildL4DeviceMatrix({ devices: [] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix({ devices: ['a', 'a'] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix({ devices: ['  '] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix({ devices: [42] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix(null), TypeError);
});

test('验收表校验：回填 verified 无证据必红；伪造 checkId/节名必红', () => {
  const m = buildL4DeviceMatrix({ devices: ['Pixel'], wechatVersions: ['8.0.28'], sdkVersions: ['3.4.9'] });
  const tampered = structuredClone(m);
  tampered.cells[0].status = 'verified';
  tampered.cells[0].verdict = 'pass';
  const bad = validateL4DeviceMatrix(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /no evidence|evidence/.test(e)));

  const forged = structuredClone(m);
  forged.cells[0].checkId = 'EV-FAKE-99';
  forged.cells[1].probeSection = 'camera';
  const forgedBad = validateL4DeviceMatrix(forged);
  assert.equal(forgedBad.ok, false);
  assert.ok(forgedBad.errors.some((e) => /checkId/.test(e)));
  assert.ok(forgedBad.errors.some((e) => /probeSection/.test(e)));

  const wrongSchema = structuredClone(m);
  wrongSchema.schemaVersion = 'other/9';
  wrongSchema.cells = [];
  const schemaBad = validateL4DeviceMatrix(wrongSchema);
  assert.equal(schemaBad.ok, false);

  const good = structuredClone(m);
  good.cells[0].status = 'verified';
  good.cells[0].verdict = 'pass';
  good.cells[0].evidence = '[audit-wx-l4] probe=system status=ok (device=Pixel)';
  good.summary.verified = 1;
  good.summary.pending = 6;
  assert.deepEqual(validateL4DeviceMatrix(good), { ok: true, errors: [] });
  assert.deepEqual(summarizeL4DeviceMatrix(good), { cells: 7, verified: 1, failed: 0, pending: 6, overallVerdict: 'pending' });
});

test('矩阵完整性校验（P2-1）：空 cells、伪造 overall/summary、status/verdict 矛盾必红', () => {
  const m = buildL4DeviceMatrix({ devices: ['Pixel'], wechatVersions: ['8.0.28'], sdkVersions: ['3.4.9'] });

  // 空 cells：缺格必红。
  const empty = structuredClone(m);
  empty.cells = [];
  const emptyBad = validateL4DeviceMatrix(empty);
  assert.equal(emptyBad.ok, false);
  assert.ok(emptyBad.errors.some((e) => /missing cell/.test(e)));

  // 伪造 overallVerdict=pass + summary 计数谎报：全 pending 时 overall 非 pending 必红。
  const forgedOverall = structuredClone(m);
  forgedOverall.overallVerdict = 'pass';
  forgedOverall.summary.verified = 7;
  forgedOverall.summary.pending = 0;
  const forgedBad = validateL4DeviceMatrix(forgedOverall);
  assert.equal(forgedBad.ok, false);
  assert.ok(forgedBad.errors.some((e) => /overallVerdict/.test(e)));
  assert.ok(forgedBad.errors.some((e) => /summary/.test(e)));

  // 纯 summary 谎报（overall 仍 pending）同样必红。
  const forgedSummary = structuredClone(m);
  forgedSummary.summary.verified = 7;
  forgedSummary.summary.pending = 0;
  forgedSummary.summary.cells = 99;
  const summaryBad = validateL4DeviceMatrix(forgedSummary);
  assert.equal(summaryBad.ok, false);
  assert.ok(summaryBad.errors.some((e) => /summary/.test(e)));

  // status/verdict 交叉矛盾：status=unverified, verdict=pass 必红。
  const contra = structuredClone(m);
  contra.cells[0].status = 'unverified';
  contra.cells[0].verdict = 'pass';
  contra.cells[0].evidence = 'x';
  const contraBad = validateL4DeviceMatrix(contra);
  assert.equal(contraBad.ok, false);
  assert.ok(contraBad.errors.some((e) => /status=unverified|verdict=pass/.test(e)));

  // 反向矛盾：verdict=pending 配 status=verified 同样必红（pass⇒verified 的镜像：
  // verified 须对应非 pending 裁决由 fail-closed 的 pending 计数核对覆盖 —
  // 这里直接断言 status=verified+verdict=pending 非法）。
  const contra2 = structuredClone(m);
  contra2.cells[0].status = 'verified';
  contra2.cells[0].verdict = 'pending';
  contra2.cells[0].evidence = 'x';
  const contra2Bad = validateL4DeviceMatrix(contra2);
  assert.equal(contra2Bad.ok, false);

  // 重复格必红。
  const dup = structuredClone(m);
  dup.cells.push(structuredClone(dup.cells[0]));
  dup.summary.cells = dup.cells.length;
  dup.summary.pending = dup.cells.length;
  const dupBad = validateL4DeviceMatrix(dup);
  assert.equal(dupBad.ok, false);
  assert.ok(dupBad.errors.some((e) => /duplicate/.test(e)));

  // 非对象格（null/42/"x"）须走结构化 errors 而非未捕获 TypeError（R3 P2-1）。
  for (const badCell of [null, 42, 'x']) {
    const weird = structuredClone(m);
    weird.cells = [badCell];
    weird.summary.cells = 1;
    weird.summary.pending = 1;
    assert.doesNotThrow(() => validateL4DeviceMatrix(weird));
    const weirdBad = validateL4DeviceMatrix(weird);
    assert.equal(weirdBad.ok, false);
    assert.ok(weirdBad.errors.some((e) => /cells\[0\] must be an object/.test(e)), JSON.stringify(weirdBad.errors));
    assert.doesNotThrow(() => summarizeL4DeviceMatrix(weird));
    assert.deepEqual(summarizeL4DeviceMatrix(weird).pending, 1);
  }

  // 全部 verified+pass 时 overall=pass 才合法（summary 同步回填）。
  const allPass = structuredClone(m);
  for (const cell of allPass.cells) {
    cell.status = 'verified';
    cell.verdict = 'pass';
    cell.evidence = '[audit-wx-l4] attached';
  }
  allPass.overallVerdict = 'pass';
  allPass.summary.verified = 7;
  allPass.summary.pending = 0;
  assert.deepEqual(validateL4DeviceMatrix(allPass), { ok: true, errors: [] });
});
