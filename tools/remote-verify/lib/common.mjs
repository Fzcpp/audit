export const STATIC_EXTENSIONS = Object.freeze(['.html', '.js', '.mjs', '.wasm', '.json', '.css']);

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
});

export const FONT_ROUTE_PREFIX = '/__fonts__/';
export const FONT_BINARY_ROUTE_PREFIX = '/__fontbin__/';

function posixExtname(filePath) {
  const base = filePath.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function mimeTypeForPath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  const ext = posixExtname(filePath.replace(/\\/g, '/'));
  return MIME_TYPES[ext] || null;
}

export function isAllowedStaticExtension(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false;
  const ext = posixExtname(filePath.replace(/\\/g, '/'));
  return STATIC_EXTENSIONS.includes(ext);
}

export function resolveStaticPath(rootDir, rawRequestUrl) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) {
    return { ok: false, status: 500, reason: 'invalid-root-dir' };
  }
  if (typeof rawRequestUrl !== 'string' || rawRequestUrl.length === 0 || rawRequestUrl.length > 4096) {
    return { ok: false, status: 400, reason: 'invalid-request-url' };
  }
  if (rawRequestUrl.includes('\0') || /%00/i.test(rawRequestUrl)) {
    return { ok: false, status: 400, reason: 'null-byte' };
  }
  if (rawRequestUrl.includes('\\') || /%5c/i.test(rawRequestUrl)) {
    return { ok: false, status: 403, reason: 'backslash-not-allowed' };
  }

  const queryOrHash = rawRequestUrl.search(/[?#]/);
  const rawPath = queryOrHash >= 0 ? rawRequestUrl.slice(0, queryOrHash) : rawRequestUrl;

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, status: 400, reason: 'malformed-uri-encoding' };
  }

  if (decodedPath.includes('\\') || decodedPath.includes('\0')) {
    return { ok: false, status: 403, reason: 'decoded-separator-or-null' };
  }
  if (decodedPath.includes('%')) {
    return { ok: false, status: 403, reason: 'residual-percent-encoding' };
  }
  if (!decodedPath.startsWith('/')) {
    return { ok: false, status: 403, reason: 'path-must-start-with-slash' };
  }

  const segments = decodedPath.split('/').filter((seg) => seg.length > 0);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return { ok: false, status: 403, reason: 'dot-segment-not-allowed' };
    }
    if (seg.includes(':')) {
      return { ok: false, status: 403, reason: 'colon-in-segment' };
    }
  }

  if (!isAllowedStaticExtension(decodedPath)) {
    return { ok: false, status: 403, reason: 'extension-not-in-whitelist' };
  }

  const relativePath = segments.join('/');
  const ext = posixExtname(decodedPath);
  return {
    ok: true,
    status: 200,
    relativePath,
    extension: ext,
    mimeType: MIME_TYPES[ext],
  };
}

export function parseFontRouteKey(rawRequestUrl) {
  if (typeof rawRequestUrl !== 'string' || rawRequestUrl.length === 0 || rawRequestUrl.length > 256) return null;
  if (rawRequestUrl.includes('\\') || rawRequestUrl.includes('..') || /%5c|%2e|%00/i.test(rawRequestUrl)) return null;
  const queryOrHash = rawRequestUrl.search(/[?#]/);
  const rawPath = queryOrHash >= 0 ? rawRequestUrl.slice(0, queryOrHash) : rawRequestUrl;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decodedPath === `${FONT_ROUTE_PREFIX}manifest.json`) {
    return { type: 'manifest' };
  }
  if (!decodedPath.startsWith(FONT_BINARY_ROUTE_PREFIX)) return null;
  const rest = decodedPath.slice(FONT_BINARY_ROUTE_PREFIX.length);
  const m = /^([a-z0-9][a-z0-9-]{0,63})\.(ttf|otf|ttc|TTF|OTF|TTC)$/.exec(rest);
  if (!m) return null;
  return { type: 'font', key: m[1], ext: `.${m[2].toLowerCase()}` };
}

const SENSITIVE_KEY_RE = /(?:password|passwd|pwd|token|secret|api[_-]?key|authorization|private[_-]?key|credential|client[_-]?secret|session[_-]?key|id[_-]?token)/i;

export function redactString(text, extraSecrets = []) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/\bsk-[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b(\s*["']?\s*[:=]\s*["']?)([^\s"'&,;}\]]{3,})/gi,
    '$1$2[REDACTED]',
  );
  out = out.replace(/(?<![A-Za-z0-9/.])(?:\d{1,3}\.){3}\d{1,3}(?![.\d])/g, (ip) => {
    if (ip === '127.0.0.1' || ip === '0.0.0.0' || ip === '255.255.255.255' || ip.startsWith('127.')) return ip;
    return '[SERVER_IP]';
  });
  return out;
}

export function redactSensitive(value, extraSecrets = [], pathSeen = new WeakSet(), depth = 0) {
  if (typeof value === 'string') return redactString(value, extraSecrets);
  if (value == null || typeof value !== 'object') return value;
  if (depth > 40) return '[MAX_DEPTH]';
  if (pathSeen.has(value)) return '[CIRCULAR]';
  pathSeen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => redactSensitive(item, extraSecrets, pathSeen, depth + 1));
  } else {
    out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY_RE.test(key)
        ? '[REDACTED]'
        : redactSensitive(val, extraSecrets, pathSeen, depth + 1);
    }
  }
  pathSeen.delete(value);
  return out;
}

export function containsCredentialPattern(text) {
  if (typeof text !== 'string') return false;
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return true;
  if (/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/.test(text)) return true;
  if (/\bgithub_pat_[A-Za-z0-9_]{16,}\b/.test(text)) return true;
  if (/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/i.test(text)) return true;
  if (/\b(?:password|passwd|pwd|api[_-]?key|secret)\s*["']?\s*[:=]\s*["']?(?!\[REDACTED\])[^\s"'&,;}\]]{3,}/i.test(text)) return true;
  if (/\bsshpass\s+(?:-[a-zA-Z]\s+)*-[pP]\s+(?!\[REDACTED\])\S{3,}/i.test(text)) return true;
  return false;
}

export function assertNoCredentials(text, label = 'report') {
  if (containsCredentialPattern(text)) {
    throw new Error(`${label} contains a credential-like pattern after redaction`);
  }
}

export function validateRemoteWorkDir(remoteDir) {
  if (typeof remoteDir !== 'string' || remoteDir.length === 0 || remoteDir.length > 512) {
    return { ok: false, reason: 'empty-or-too-long' };
  }
  if (/[\s\\;&|$()<>`'"*?\n\r]/.test(remoteDir)) {
    return { ok: false, reason: 'shell-or-special-character' };
  }
  const tildePattern = /^~\/audit-work\/(?:m84-remote(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*|m84-remote-upload)$/;
  const absHomePattern = /^\/home\/[a-z_][a-z0-9_-]*\/audit-work\/(?:m84-remote(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*|m84-remote-upload)$/;
  const anyUploadPattern = /^~?\/audit-work\/m84-remote-upload\//.test(remoteDir)
    || /^\/home\/[a-z_][a-z0-9_-]*\/audit-work\/m84-remote-upload\//.test(remoteDir);
  if (anyUploadPattern) {
    return { ok: false, reason: 'upload-root-has-no-subdirectories' };
  }
  if (!tildePattern.test(remoteDir) && !absHomePattern.test(remoteDir)) {
    return { ok: false, reason: 'outside-allowed-m84-work-root' };
  }
  const segments = remoteDir.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') return { ok: false, reason: 'dot-segment' };
  }
  return { ok: true, dir: remoteDir };
}

export function buildRemoteCleanupCommand(remoteDir) {
  const check = validateRemoteWorkDir(remoteDir);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }
  let suffix;
  if (remoteDir.startsWith('~/')) {
    suffix = remoteDir.slice(2);
  } else {
    suffix = remoteDir.replace(/^\/home\/[a-z_][a-z0-9_-]*\//, '');
  }
  const target = `"$HOME/${suffix}"`;
  return { ok: true, command: `rm -rf -- ${target} && test ! -d ${target}` };
}

export function parseNodeTestSummary(output) {
  const text = typeof output === 'string' ? output : '';
  const readMetric = (names) => {
    for (const name of names) {
      const re = new RegExp(`^[#\\u2139]\\s*${name}\\s+(\\d+)\\s*$`, 'm');
      const m = text.match(re);
      if (m) return Number(m[1]);
    }
    return null;
  };
  const durationMatch = text.match(/^[#\u2139]\s*duration_ms\s+([0-9.]+)\s*$/m);
  const summary = {
    tests: readMetric(['tests']) ?? 0,
    pass: readMetric(['pass']) ?? 0,
    fail: readMetric(['fail']) ?? 0,
    skipped: readMetric(['skipped', 'skip']) ?? 0,
    cancelled: readMetric(['cancelled']) ?? 0,
    todo: readMetric(['todo']) ?? 0,
    durationMs: durationMatch ? Number(durationMatch[1]) : null,
  };
  const failures = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length && failures.length < 25; i += 1) {
    const line = lines[i];
    if (/^(?:not ok|✖)\s+\d*\s*/.test(line) || /^not ok\s+\d+/.test(line) || /^✖\s+/.test(line)) {
      const block = [line];
      for (let j = i + 1; j < Math.min(lines.length, i + 45); j += 1) {
        const next = lines[j];
        if (/^(?:ok|not ok)\s+\d+/.test(next) || /^✔\s+/.test(next) || /^✖\s+/.test(next)) break;
        block.push(next);
      }
      const joined = block.join('\n').trim();
      failures.push(joined.length > 4000 ? joined.slice(0, 4000) + '\n...[truncated]' : joined);
    }
  }
  summary.failures = failures;
  return summary;
}

const BOX_SNAPSHOT_COLUMNS = Object.freeze([
  'x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH', 'baselineY', 'lineCount',
]);

export function boxesToSnapshot(boxesSoA) {
  if (!boxesSoA || !Array.isArray(boxesSoA.nodeKeys)) {
    throw new TypeError('boxesToSnapshot expects boxesSoA with nodeKeys array');
  }
  for (const column of BOX_SNAPSHOT_COLUMNS) {
    const values = boxesSoA[column];
    if (!values || typeof values.length !== 'number' || values.length < boxesSoA.nodeKeys.length) {
      throw new TypeError(`boxesToSnapshot expects ${column} with at least nodeKeys.length entries`);
    }
  }
  const out = {};
  for (let i = 0; i < boxesSoA.nodeKeys.length; i += 1) {
    const key = String(boxesSoA.nodeKeys[i]);
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw new TypeError(`duplicate nodeKey in boxesToSnapshot: ${key}`);
    }
    out[key] = BOX_SNAPSHOT_COLUMNS.map((column) => boxesSoA[column][i]);
  }
  return out;
}

export const SNAPSHOT_COLUMN_NAMES = Object.freeze([
  'x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH', 'baselineY', 'lineCount',
]);

export function compareBoxSnapshots(actual, expected) {
  const keysA = Object.keys(actual || {}).sort();
  const keysB = Object.keys(expected || {}).sort();
  const onlyInActual = keysA.filter((k) => !Object.prototype.hasOwnProperty.call(expected || {}, k));
  const onlyInExpected = keysB.filter((k) => !Object.prototype.hasOwnProperty.call(actual || {}, k));
  let maxAbsError = 0;
  let maxErrorLocation = null;
  let comparedValues = 0;
  let bitExact = keysA.length > 0 && onlyInActual.length === 0 && onlyInExpected.length === 0;
  const mismatches = [];
  const f32BufA = new Float32Array(1);
  const u32ViewA = new Uint32Array(f32BufA.buffer);
  const f32BufB = new Float32Array(1);
  const u32ViewB = new Uint32Array(f32BufB.buffer);

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(expected || {}, key)) continue;
    const rowA = actual[key];
    const rowB = expected[key];
    for (let c = 0; c < SNAPSHOT_COLUMN_NAMES.length; c += 1) {
      const va = Number(rowA ? rowA[c] : undefined);
      const vb = Number(rowB ? rowB[c] : undefined);
      comparedValues += 1;
      f32BufA[0] = va;
      f32BufB[0] = vb;
      const diff = Math.abs(va - vb);
      const finiteDiff = Number.isFinite(diff);
      if (!Number.isFinite(va) || !Number.isFinite(vb) || !finiteDiff || u32ViewA[0] !== u32ViewB[0] || diff > 0) {
        bitExact = false;
      }
      if (!finiteDiff) {
        if (mismatches.length < 20) {
          mismatches.push({ key, column: SNAPSHOT_COLUMN_NAMES[c], actual: va, expected: vb, diff: null });
        }
        if (maxErrorLocation === null) {
          maxErrorLocation = { key, column: SNAPSHOT_COLUMN_NAMES[c] };
        }
        continue;
      }
      if (diff > 0) {
        if (mismatches.length < 20) {
          mismatches.push({ key, column: SNAPSHOT_COLUMN_NAMES[c], actual: va, expected: vb, diff });
        }
      }
      if (diff > maxAbsError) {
        maxAbsError = diff;
        maxErrorLocation = { key, column: SNAPSHOT_COLUMN_NAMES[c] };
      }
    }
  }

  return {
    boxCountActual: keysA.length,
    boxCountExpected: keysB.length,
    onlyInActual,
    onlyInExpected,
    comparedValues,
    maxAbsError,
    maxErrorLocation,
    bitExact,
    mismatchSample: mismatches,
    equal: bitExact,
  };
}
