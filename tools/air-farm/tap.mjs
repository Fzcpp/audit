// TAP 汇总解析（纯函数，fail-closed）：解析 node --test --test-reporter=tap 输出末尾汇总。
// 兼容 `# tests N` 与 `ℹ tests N` 及前导空白；取每个字段最后一次出现（顶层汇总）。
// tests / pass / fail 任一缺失即返回 { ok:false, reason }，缺失数值字段保持 null 绝不伪造 0；
// skipped 在 Node TAP 汇总中可为 0 时省略，因此在三项核心字段齐全时缺省按 0 处理。

const SUMMARY_LINE_RE = /^[ \t]*(?:#|ℹ)[ \t]*(tests|pass|fail|skipped)[ \t]+(\d+)[ \t]*$/gm;

export function parseTapSummary(text) {
  const src = typeof text === 'string' ? text : '';
  const found = { tests: null, pass: null, fail: null, skipped: null };
  if (src) {
    SUMMARY_LINE_RE.lastIndex = 0;
    let m;
    while ((m = SUMMARY_LINE_RE.exec(src)) !== null) {
      found[m[1]] = Number(m[2]);
    }
  }
  const missing = ['tests', 'pass', 'fail'].filter((k) => found[k] === null);
  if (missing.length) {
    return {
      ok: false,
      reason: `missing TAP summary fields: ${missing.join(', ')}`,
      tests: found.tests,
      pass: found.pass,
      fail: found.fail,
      skipped: found.skipped,
    };
  }
  return {
    ok: true,
    tests: found.tests,
    pass: found.pass,
    fail: found.fail,
    skipped: found.skipped ?? 0,
  };
}
