#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GAME_IDS, SAFETY_TRAJECTORIES, getSafetyTrajectory } from './trajectories.mjs';
import {
  SAFETY_PROBE_VERSION,
  DEFAULT_MAX_STACK_LEN,
  DEFAULT_MAX_RECORDS,
  NAMED_CHECK_NAMES,
  installSafetyProbe,
  runNamedCheckInPage,
  healthSnapshotInPage,
  drainSafetyProbeInPage,
  expectTextInPage,
  boxheadInGameReadyInPage,
  checkPageHealthSnapshot,
  summarizeSafetyResult,
  summarizeSuiteResults,
  mergeConsoleErrorSources,
  isFaviconConsoleError,
} from './page-checks.mjs';

export {
  installSafetyProbe,
  runNamedCheckInPage,
  summarizeSafetyResult,
  summarizeSuiteResults,
  mergeConsoleErrorSources,
  checkPageHealthSnapshot,
  healthSnapshotInPage,
  drainSafetyProbeInPage,
  expectTextInPage,
  boxheadInGameReadyInPage,
  NAMED_CHECK_NAMES,
};

export const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_REPO_ROOT = path.resolve(AUDIT_ROOT, '..');
export const DEFAULT_OUT_DIR = path.join(AUDIT_ROOT, 'out', 'safety-audit');
export const REPORT_SCHEMA_VERSION = 'safety-audit/1';
export const DEFAULT_TIMEOUT_MS = 45000;
export const DEFAULT_NAV_TIMEOUT_MS = 60000;
export const MAX_STACK_LEN = DEFAULT_MAX_STACK_LEN;

export const ACTION_WHITELIST = Object.freeze([
  'goto',
  'waitForSelector',
  'click',
  'pressKey',
  'keyDownUp',
  'mouseMove',
  'wheel',
  'waitMs',
  'evaluateCheck',
]);
const ACTION_SET = new Set(ACTION_WHITELIST);

export const STEP_ALLOWED_FIELDS = new Set([
  'name',
  'action',
  'selector',
  'key',
  'x',
  'y',
  'deltaY',
  'ms',
  'expectSelector',
  'expectTextIncludes',
  'check',
  'expectHidden',
  'expectSelectorHiddenAfter',
  'expectBoxheadInGame',
  'evidence',
]);

export const FORBIDDEN_CODE_FIELD_NAMES = new Set([
  'code',
  'script',
  'js',
  'fn',
  'function',
  'func',
  'eval',
  'evalCode',
  'expression',
  'expr',
  'snippet',
  'bodyScript',
]);

const TRAJECTORY_ALLOWED_FIELDS = new Set([
  'id',
  'title',
  'lowpolyEntry',
  'entryPath',
  'viewport',
  'steps',
  'notes',
]);

const VIEWPORT_ALLOWED_FIELDS = new Set(['width', 'height', 'deviceScaleFactor']);

const POST_UI_HINT_FIELDS = new Set([
  'expectHidden',
  'expectSelectorHiddenAfter',
  'expectBoxheadInGame',
]);

function validationError(message) {
  const err = new Error(`轨迹校验失败: ${message}`);
  err.code = 'ERR_INVALID_TRAJECTORY';
  return err;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafePrimitive(value, label, options = {}) {
  if (typeof value === 'function') throw validationError(`${label} 不允许函数值`);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\s*(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|=>|function\b|async\s*\()/i.test(trimmed)) {
      throw validationError(`${label} 不允许函数字符串`);
    }
    const dynamicExecRe = new RegExp('(?:^|[^a-zA-Z])' + 'e' + 'val\\s*\\(|new\\s+' + 'Func' + 'tion\\b', 'i');
    if (dynamicExecRe.test(value)) {
      throw validationError(`${label} 不允许包含动态代码执行调用`);
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw validationError(`${label} 必须是有限数值`);
    return;
  }
  if (typeof value === 'boolean' || value === null) return;
  if (Array.isArray(value)) {
    if (options.disallowArrays) throw validationError(`${label} 不允许数组字段`);
    value.forEach((item, idx) => {
      if (item !== null && typeof item === 'object') throw validationError(`${label}[${idx}] 不允许嵌套对象`);
      assertSafePrimitive(item, `${label}[${idx}]`);
    });
    return;
  }
  throw validationError(`${label} 不允许的值类型 ${typeof value}`);
}

function validateSelectorString(value, label, allowEmpty = false) {
  if (typeof value !== 'string') throw validationError(`${label} 必须是非空字符串 selector`);
  const trimmed = value.trim();
  if (!trimmed && !allowEmpty) throw validationError(`${label} selector 不能为空`);
  if (/[<>]/.test(trimmed)) throw validationError(`${label} selector 不允许包含 HTML 尖括号字符`);
  return trimmed;
}

export function validateStep(step, contextLabel = 'step', options = {}) {
  if (!isPlainObject(step)) throw validationError(`${contextLabel} 必须是纯对象`);
  for (const key of Object.keys(step)) {
    if (FORBIDDEN_CODE_FIELD_NAMES.has(key)) {
      throw validationError(`${contextLabel} 包含禁止的代码/注入字段 "${key}"`);
    }
    if (typeof step[key] === 'function') {
      throw validationError(`${contextLabel}.${key} 不允许函数值`);
    }
  }

  const allowExtraFields = options.allowExtraFields === true;
  if (!allowExtraFields) {
    for (const key of Object.keys(step)) {
      if (!STEP_ALLOWED_FIELDS.has(key)) {
        throw validationError(`${contextLabel} 包含未在白名单内的字段 "${key}"`);
      }
    }
  }

  if (typeof step.action !== 'string' || !ACTION_SET.has(step.action)) {
    throw validationError(`${contextLabel}.action="${String(step.action)}" 不在白名单内（${ACTION_WHITELIST.join(', ')}）`);
  }

  if (step.name !== undefined) {
    if (typeof step.name !== 'string' || !step.name.trim()) throw validationError(`${contextLabel}.name 必须是非空字符串`);
  }
  if (step.evidence !== undefined) {
    if (!Array.isArray(step.evidence) || !step.evidence.every((s) => typeof s === 'string' && s.trim().length > 0)) {
      throw validationError(`${contextLabel}.evidence 必须是非空字符串数组`);
    }
  }

  const action = step.action;
  const requiresSelector = action === 'waitForSelector' || action === 'click';
  if (requiresSelector) {
    validateSelectorString(step.selector, `${contextLabel}(${action}).selector`);
  } else if (step.selector !== undefined) {
    validateSelectorString(step.selector, `${contextLabel}(${action}).selector`);
  }

  if (action === 'pressKey' || action === 'keyDownUp') {
    if (typeof step.key !== 'string' || !step.key.trim()) {
      throw validationError(`${contextLabel}(${action}) 需要非空字符串 key`);
    }
    if (/[\r\n]/.test(step.key)) throw validationError(`${contextLabel}.key 不能包含换行`);
  } else if (step.key !== undefined && typeof step.key !== 'string') {
    throw validationError(`${contextLabel}.key 必须是字符串`);
  }

  for (const numericField of ['x', 'y', 'deltaY', 'ms']) {
    if (step[numericField] !== undefined) {
      if (typeof step[numericField] !== 'number' || !Number.isFinite(step[numericField])) {
        throw validationError(`${contextLabel}.${numericField} 必须是有限数值`);
      }
    }
  }
  if (step.ms !== undefined && step.ms < 0) {
    throw validationError(`${contextLabel}(${action}) 的 ms（waitMs）不能为负数: ${step.ms}`);
  }
  if (step.ms !== undefined && step.ms > 120000) {
    throw validationError(`${contextLabel} 的 ms 过大（上限 120000ms）: ${step.ms}`);
  }

  if (action === 'wheel' && step.deltaY === undefined) {
    throw validationError(`${contextLabel}(wheel) 必须提供有限数值 deltaY`);
  }
  if (action === 'mouseMove') {
    if (step.x === undefined && step.y === undefined) {
      throw validationError(`${contextLabel}(mouseMove) 至少需要 x 或 y`);
    }
    if (step.x !== undefined && step.x < 0) throw validationError(`${contextLabel}(mouseMove).x 不能为负数`);
    if (step.y !== undefined && step.y < 0) throw validationError(`${contextLabel}(mouseMove).y 不能为负数`);
  }

  if (action === 'evaluateCheck') {
    if (typeof step.check !== 'string' || !NAMED_CHECK_NAMES.includes(step.check)) {
      throw validationError(`${contextLabel}(evaluateCheck).check 必须是预定义命名检查函数（${NAMED_CHECK_NAMES.join(', ')}），收到: ${String(step.check)}`);
    }
  } else if (step.check !== undefined) {
    throw validationError(`${contextLabel}.check 仅允许出现在 action=evaluateCheck 中`);
  }

  if (step.expectSelector !== undefined) {
    validateSelectorString(step.expectSelector, `${contextLabel}.expectSelector`);
  }
  if (step.expectHidden !== undefined) {
    validateSelectorString(step.expectHidden, `${contextLabel}.expectHidden`);
  }
  if (step.expectSelectorHiddenAfter !== undefined) {
    validateSelectorString(step.expectSelectorHiddenAfter, `${contextLabel}.expectSelectorHiddenAfter`);
  }
  if (step.expectTextIncludes !== undefined) {
    if (typeof step.expectTextIncludes !== 'string' || !step.expectTextIncludes.trim()) {
      throw validationError(`${contextLabel}.expectTextIncludes 必须是非空字符串`);
    }
    assertSafePrimitive(step.expectTextIncludes, `${contextLabel}.expectTextIncludes`);
  }
  if (step.expectBoxheadInGame !== undefined && typeof step.expectBoxheadInGame !== 'boolean') {
    throw validationError(`${contextLabel}.expectBoxheadInGame 必须是布尔值`);
  }

  for (const [key, value] of Object.entries(step)) {
    if (key === 'evidence') continue;
    assertSafePrimitive(value, `${contextLabel}.${key}`);
  }
  return true;
}

export function validateTrajectories(trajectories, options = {}) {
  const expectedIds = Array.isArray(options.expectedIds) ? options.expectedIds : GAME_IDS;
  const expectedSet = new Set(expectedIds);
  const strictOrder = options.strictOrder !== false;

  if (!Array.isArray(trajectories)) {
    throw validationError('SAFETY_TRAJECTORIES 必须是数组');
  }
  if (trajectories.length !== expectedIds.length) {
    throw validationError(`轨迹数量必须恰好为 ${expectedIds.length}（收到 ${trajectories.length}）`);
  }

  const seenIds = new Set();
  trajectories.forEach((traj, index) => {
    if (!isPlainObject(traj)) throw validationError(`第 ${index} 条轨迹必须是纯对象`);
    for (const key of Object.keys(traj)) {
      if (typeof traj[key] === 'function') throw validationError(`轨迹[${index}].${key} 不允许函数值`);
      if (FORBIDDEN_CODE_FIELD_NAMES.has(key)) throw validationError(`轨迹[${index}] 包含禁止字段 "${key}"`);
      if (!TRAJECTORY_ALLOWED_FIELDS.has(key)) throw validationError(`轨迹[${index}] 包含未知字段 "${key}"`);
    }

    const label = `轨迹[${index}]`;
    if (typeof traj.id !== 'string' || !expectedSet.has(traj.id)) {
      throw validationError(`${label}.id="${String(traj.id)}" 不是指定的 9 款游戏 ID 之一`);
    }
    if (seenIds.has(traj.id)) {
      throw validationError(`重复的游戏 ID: ${traj.id}`);
    }
    seenIds.add(traj.id);
    if (strictOrder && traj.id !== expectedIds[index]) {
      throw validationError(`第 ${index} 条轨迹顺序错误：期望 ${expectedIds[index]}，收到 ${traj.id}`);
    }

    if (typeof traj.title !== 'string' || !traj.title.trim()) {
      throw validationError(`${label}(${traj.id}).title 必须是非空字符串`);
    }
    if (traj.notes !== undefined && (typeof traj.notes !== 'string' || !traj.notes.trim())) {
      throw validationError(`${label}(${traj.id}).notes 必须是非空字符串`);
    }

    if (traj.entryPath !== undefined) {
      validateRelativeEntryPath(traj.entryPath, `${label}(${traj.id}).entryPath`);
    }
    if (traj.lowpolyEntry !== undefined) {
      validateRelativeEntryPath(traj.lowpolyEntry, `${label}(${traj.id}).lowpolyEntry`);
    }

    if (!isPlainObject(traj.viewport)) {
      throw validationError(`${label}(${traj.id}).viewport 必须是 { width, height } 对象`);
    }
    for (const key of Object.keys(traj.viewport)) {
      if (!VIEWPORT_ALLOWED_FIELDS.has(key)) throw validationError(`${label}.viewport 包含未知字段 "${key}"`);
    }
    const { width, height } = traj.viewport;
    if (!Number.isInteger(width) || width < 100 || width > 10000) {
      throw validationError(`${label}(${traj.id}).viewport.width 必须是 [100, 10000] 整数: ${String(width)}`);
    }
    if (!Number.isInteger(height) || height < 100 || height > 10000) {
      throw validationError(`${label}(${traj.id}).viewport.height 必须是 [100, 10000] 整数: ${String(height)}`);
    }
    if (traj.viewport.deviceScaleFactor !== undefined) {
      const dpr = traj.viewport.deviceScaleFactor;
      if (typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr < 0.5 || dpr > 4) {
        throw validationError(`${label}(${traj.id}).viewport.deviceScaleFactor 非法: ${String(dpr)}`);
      }
    }

    if (!Array.isArray(traj.steps) || traj.steps.length < 6) {
      throw validationError(`${label}(${traj.id}).steps 必须是数组且至少包含 6 个步骤（当前 ${Array.isArray(traj.steps) ? traj.steps.length : '非数组'}）`);
    }
    if (traj.steps[0].action !== 'goto') {
      throw validationError(`${label}(${traj.id}) 第 1 步必须是 action="goto" 加载首页`);
    }
    traj.steps.forEach((step, stepIndex) => {
      validateStep(step, `${label}(${traj.id}).steps[${stepIndex}]`, { allowExtraFields: false });
    });
    assertSafePrimitive(traj.notes || '', `${label}.notes`);
  });

  for (const id of expectedIds) {
    if (!seenIds.has(id)) throw validationError(`缺少必需的游戏轨迹: ${id}`);
  }
  return true;
}

function validateRelativeEntryPath(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw validationError(`${label} 必须是非空相对路径字符串`);
  const s = value.trim();
  if (s.includes('\\') || s.includes('\0')) throw validationError(`${label} 不允许反斜杠或 NUL: ${s}`);
  if (s.startsWith('/') || s.startsWith('\\') || /^[a-zA-Z]:/.test(s)) throw validationError(`${label} 必须是相对路径（不能以 / 或盘符开头）: ${s}`);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) throw validationError(`${label} 不允许 URL scheme: ${s}`);
  if (s.split('/').some((seg) => seg === '..')) throw validationError(`${label} 不允许 '..' 目录穿越: ${s}`);
  return s;
}

export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
});

export function mimeTypeFor(filePath) {
  return MIME_TYPES[path.extname(String(filePath || '')).toLowerCase()] || null;
}

function decodeUriOnce(raw) {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch {
    return { ok: false, reason: 'invalid-uri-encoding' };
  }
}

export function mapSafetyRequestPath(rawUrl, context = {}) {
  const rootAbs = path.resolve(context.siteRoot || '.');
  let raw = String(rawUrl == null ? '/' : rawUrl);
  if (/[\0]/.test(raw)) return { ok: false, status: 400, reason: 'nul-byte' };
  const q = raw.indexOf('?');
  if (q !== -1) raw = raw.slice(0, q);
  const hash = raw.indexOf('#');
  if (hash !== -1) raw = raw.slice(0, hash);

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith('//')) {
    return { ok: false, status: 400, reason: 'absolute-url-not-allowed' };
  }
  if (raw.includes('\\')) {
    return { ok: false, status: 403, reason: 'backslash-rejected' };
  }

  const decoded = decodeUriOnce(raw);
  if (!decoded.ok) return { ok: false, status: 400, reason: decoded.reason };
  const pathname = decoded.value;
  if (/%(?:2e|2f|5c|25)/i.test(pathname)) {
    return { ok: false, status: 400, reason: 'encoded-traversal-or-double-encoding' };
  }

  if (pathname.includes('\0') || /%00/i.test(pathname)) {
    return { ok: false, status: 400, reason: 'nul-byte' };
  }
  if (pathname.includes('\\')) {
    return { ok: false, status: 403, reason: 'encoded-backslash-rejected' };
  }

  const segments = pathname.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, status: 403, reason: 'path-traversal' };
  }

  let rel = pathname.replace(/^\/+/, '');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';

  let fsPath = path.resolve(rootAbs, rel);
  if (fsPath !== rootAbs && !fsPath.startsWith(rootAbs + path.sep)) {
    return { ok: false, status: 403, reason: 'outside-site-root' };
  }

  const relPosix = path.relative(rootAbs, fsPath).split(path.sep).join('/');

  if (typeof context.getPathType === 'function') {
    let type = context.getPathType(fsPath);
    if (type === 'directory') {
      fsPath = path.join(fsPath, 'index.html');
      type = context.getPathType(fsPath);
    }
    if (type !== 'file') {
      const faviconLike = /(^|\/)favicon\.(ico|svg|png|gif|webp)$/i.test(relPosix);
      return {
        ok: false,
        status: 404,
        reason: 'not-found',
        rel: relPosix,
        favicon: faviconLike,
      };
    }
    const ext = path.extname(fsPath).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(MIME_TYPES, ext)) {
      return { ok: false, status: 415, reason: 'unsupported-media-type', rel: relPosix };
    }
  }

  const contentType = mimeTypeFor(fsPath);
  if (!contentType) {
    return { ok: false, status: 415, reason: 'unsupported-media-type', rel: relPosix };
  }

  return {
    ok: true,
    status: 200,
    absPath: fsPath,
    filePath: fsPath,
    rel: relPosix,
    contentType,
    mime: contentType,
    directoryDefaulted: (raw.endsWith('/') || raw === '' || pathname.endsWith('/')),
  };
}

export function resolveStaticRequest(urlPath, rootDir) {
  return mapSafetyRequestPath(urlPath, { siteRoot: rootDir });
}

export async function startSafetyStaticServer(options = {}) {
  const root = path.resolve(options.root || options.repoRoot || DEFAULT_REPO_ROOT);
  const games = Array.isArray(options.games) && options.games.length ? options.games : GAME_IDS.slice();
  const gameSiteRoots = new Map();
  for (const id of games) {
    const dir = path.join(root, 'games', id, 'site');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`内置静态服务器缺少游戏 site/ 目录（只读检查，不会自动构建）: ${dir}`);
    }
    gameSiteRoots.set(id, path.resolve(dir));
  }

  const host = options.host || '127.0.0.1';
  const requestedPort = options.port === undefined ? 0 : options.port;
  const stats = { requests: 0, ok: 0, notFound: 0, rejected: 0, notFoundByPath: {} };
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    stats.requests += 1;
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Method Not Allowed');
      return;
    }

    const rawUrl = String(req.url || '/');
    const pathOnly = rawUrl.split('?')[0].split('#')[0];
    const segments = pathOnly.split('/').filter(Boolean);
    const firstSegment = (() => {
      try { return decodeURIComponent(segments[0] || ''); } catch { return ''; }
    })();

    if (!gameSiteRoots.has(firstSegment)) {
      stats.rejected += 1;
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Forbidden');
      return;
    }

    const siteRoot = gameSiteRoots.get(firstSegment);
    const withoutGamePrefix = '/' + segments.slice(1).join('/');
    const resolved = mapSafetyRequestPath(withoutGamePrefix, {
      siteRoot,
      getPathType(target) {
        try {
          const st = fs.statSync(target);
          return st.isDirectory() ? 'directory' : (st.isFile() ? 'file' : 'other');
        } catch {
          return 'missing';
        }
      },
    });

    if (!resolved.ok) {
      if (resolved.status === 404) {
        stats.notFound += 1;
        const key = `/${firstSegment}${withoutGamePrefix}`.slice(0, 160);
        stats.notFoundByPath[key] = (stats.notFoundByPath[key] || 0) + 1;
      } else {
        stats.rejected += 1;
      }
      res.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(resolved.reason || 'Error');
      return;
    }

    try {
      const realRoot = fs.realpathSync(siteRoot);
      const realFile = fs.realpathSync(resolved.filePath);
      if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
        stats.rejected += 1;
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Forbidden symlink');
        return;
      }
      const body = fs.readFileSync(realFile);
      stats.ok += 1;
      res.writeHead(200, {
        'Content-Type': resolved.contentType,
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end();
      else res.end(body);
    } catch (err) {
      stats.rejected += 1;
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Internal Error');
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : requestedPort;
  return {
    url: `http://${host}:${port}`,
    origin: `http://${host}:${port}`,
    port,
    host,
    root,
    stats,
    async close() {
      for (const socket of sockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function buildGameEntryUrl(options) {
  const gameId = options.gameId || options.id;
  const urlBase = options.urlBase || null;
  const entryPath = options.entryPath || 'site/index.html';
  const entryRel = entryPath.startsWith('site/') ? entryPath.slice('site/'.length) : entryPath;

  if (urlBase) {
    const cleanBase = String(urlBase).replace(/\/+$/, '');
    let pathnamePrefix = '';
    let searchSuffix = '';
    try {
      const parsed = new URL(cleanBase);
      const pathname = parsed.pathname.replace(/\/+$/, '');
      if (pathname.endsWith('/games/' + gameId)) {
        pathnamePrefix = pathname.slice(0, pathname.length - ('/games/' + gameId).length);
        searchSuffix = parsed.search || '';
        return `${parsed.origin}${pathnamePrefix}/games/${gameId}/${entryRel}${searchSuffix}`;
      }
      if (pathname === '/site' || pathname.endsWith('/site')) {
        return `${parsed.origin}${pathname}/games/${gameId}/${entryRel}${searchSuffix}`;
      }
    } catch {
      throw new Error(`--url-base 不是合法的 http(s) URL: ${String(urlBase)}`);
    }
    return `${cleanBase}/games/${gameId}/${entryRel}`;
  }

  if (!options.serverOrigin) throw new Error('buildGameEntryUrl 需要 urlBase 或 serverOrigin');
  return `${String(options.serverOrigin).replace(/\/+$/, '')}/${gameId}/${entryRel}`;
}

export const HELP_TEXT = `9 款游戏 pageerror / 崩溃 / 白屏安全巡检（M2/M3 硬门工具）

用法:
  node audit/tools/safety-audit/run-safety-audit.mjs [选项]

选项:
  --games <逗号分隔>       只巡检指定游戏子集（默认全部 9 款: ${GAME_IDS.join(', ')}）
  --root <dir>             lowpoly-game 根目录（内含 games/<id>/lowpoly.json 与 site/；默认从 --root > 仓库根自动推导）
  --url-base <url>         外部已启动 HTTP 服务前缀（如 http://127.0.0.1:8765；传入后不启动内置静态服务器）
  --out <dir>              报告输出目录（默认 audit/out/safety-audit/；严禁指向 games/ 或已提交 reports/）
  --executable-path <path> Chrome/Chromium 可执行文件路径（亦可用环境变量 CHROME）
  --playwright-root <dir>  指定 Playwright 包根或 node_modules 所在目录（亦可用环境变量 AUDIT_PLAYWRIGHT_ROOT）
  --typora-root <dir>      指定只读 Playwright 解析根（默认 AUDIT_TYPORA_ROOT > ../typora-wt-audit）
  --skip-lock-check        不申请主仓 .team/slots 槽位（Chief 外层统一管槽时使用）
  --width <px>             覆盖所有轨迹视口宽度（需同时给 --height，或单独覆盖宽度保留各自高度）
  --height <px>            覆盖所有轨迹视口高度
  --timeout <ms>           单步/selector 超时毫秒数（默认 ${DEFAULT_TIMEOUT_MS}；goto 默认 ${DEFAULT_NAV_TIMEOUT_MS}）
  --headed                 使用有头浏览器（默认 headless）
  --help, -h               打印本帮助并以 exit 0 退出

环境变量:
  AUDIT_PLAYWRIGHT_ROOT    优先用 createRequire 解析 playwright 的根（指向包根或 node_modules 所在目录）
  AUDIT_TYPORA_ROOT        锁定基线 typora-wt-audit 根（自带 playwright devDependency）
  CHROME                   Chrome/Chromium 可执行文件路径

硬门与退出码:
  每款 game.pass 判定：pageErrors===0、crashes===0、无白屏且轨迹步骤全部完成。
  consoleErrors（含 favicon 404）单独统计并列出 favicon 类数量，不混入 pageErrors 也不隐瞒。
  四源交叉计数：windowErrorEvents、unhandledRejections、pageErrors、crashes 均写入报告；
  window 'error' / unhandledrejection 计数用于交叉核对，硬门退出码按任务书规定以 pageErrors + crashes + 白屏 + 轨迹完成度判定。
  退出码：全部目标游戏（默认全部 9 款；--games 显式子集仅供局部诊断，报告标 partialSelection=true）pass=true → exit 0，否则 exit 1。
`;

function parsePositiveInt(value, flag) {
  if (value === undefined || value === '' || !/^\d+$/.test(String(value).trim())) {
    throw new Error(`参数 ${flag} 必须是正整数（收到 ${String(value)}）`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`参数 ${flag} 必须是正整数（收到 ${String(value)}）`);
  return n;
}

function parsePositiveDimension(value, flag) {
  const n = parsePositiveInt(value, flag);
  if (n < 100 || n > 10000) throw new Error(`参数 ${flag} 需在 [100, 10000] 像素范围内（收到 ${n}）`);
  return n;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const config = {
    games: GAME_IDS.slice(),
    gamesExplicit: false,
    root: null,
    urlBase: null,
    out: DEFAULT_OUT_DIR,
    executablePath: null,
    playwrightRoot: null,
    typoraRoot: null,
    skipLockCheck: false,
    width: null,
    height: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    headless: true,
    help: false,
  };

  const needValue = (name, next, inlineVal) => {
    if (inlineVal !== undefined) {
      if (inlineVal === '' || inlineVal.startsWith('--')) throw new Error(`参数 ${name} 需要一个非空值`);
      return inlineVal;
    }
    if (next === undefined || String(next).startsWith('--')) {
      throw new Error(`参数 ${name} 缺少取值`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h') {
      config.help = true;
      config.helpText = HELP_TEXT;
      return config;
    }
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      throw new Error(`未知参数（位置参数不受支持）: ${String(raw)}`);
    }
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineVal = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const take = () => {
      const v = needValue(flag, inlineVal === undefined ? argv[i + 1] : undefined, inlineVal);
      if (inlineVal === undefined) i += 1;
      return v;
    };

    switch (flag) {
      case '--help':
        if (inlineVal !== undefined) throw new Error('--help 不接受取值');
        config.help = true;
        config.helpText = HELP_TEXT;
        return config;
      case '--games': {
        const rawList = take();
        const list = rawList.split(',').map((s) => s.trim()).filter(Boolean);
        if (!list.length) throw new Error('--games 不能为空');
        const bad = list.filter((id) => !GAME_IDS.includes(id));
        if (bad.length) throw new Error(`--games 包含未知游戏 ID: ${bad.join(', ')}（可选: ${GAME_IDS.join(', ')}）`);
        config.games = Array.from(new Set(list));
        config.gamesExplicit = true;
        break;
      }
      case '--root':
        config.root = take();
        break;
      case '--url-base': {
        const u = take();
        let parsed;
        try { parsed = new URL(u); } catch { throw new Error(`--url-base 不是合法 URL: ${u}`); }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`--url-base 只支持 http/https: ${u}`);
        config.urlBase = u;
        break;
      }
      case '--out':
        config.out = take();
        break;
      case '--executable-path':
        config.executablePath = take();
        break;
      case '--playwright-root':
        config.playwrightRoot = take();
        break;
      case '--typora-root':
        config.typoraRoot = take();
        break;
      case '--skip-lock-check':
        if (inlineVal !== undefined) throw new Error('--skip-lock-check 不接受取值');
        config.skipLockCheck = true;
        break;
      case '--width':
        config.width = parsePositiveDimension(take(), '--width');
        break;
      case '--height':
        config.height = parsePositiveDimension(take(), '--height');
        break;
      case '--timeout':
        config.timeoutMs = parsePositiveInt(take(), '--timeout');
        break;
      case '--headed':
        if (inlineVal !== undefined) throw new Error('--headed 不接受取值');
        config.headless = false;
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }
  return config;
}

function findGitCommonDir(startDir) {
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: startDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return out ? path.resolve(out) : null;
  } catch {
    return null;
  }
}

function hasGamesMarker(dir, sampleGame = 'boxhead') {
  return Boolean(dir) && fs.existsSync(path.join(dir, 'games', sampleGame, 'lowpoly.json'));
}

function candidateLowpolyRoots(explicitRoot, options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const list = [];
  const push = (dir, source) => {
    if (!dir || typeof dir !== 'string' || !dir.trim()) return;
    const abs = path.resolve(cwd, dir.trim());
    if (!list.some((entry) => entry.path === abs)) list.push({ path: abs, source });
  };

  if (explicitRoot) push(explicitRoot, 'cli --root');
  if (env.AUDIT_LOWPOLY_ROOT) push(env.AUDIT_LOWPOLY_ROOT, 'env AUDIT_LOWPOLY_ROOT');

  push(DEFAULT_REPO_ROOT, 'audit-parent');
  const auditParent = path.resolve(AUDIT_ROOT, '..');
  push(auditParent, 'audit-sibling-parent');
  push(path.join(auditParent, '..'), 'audit-grandparent');

  const commonDir = findGitCommonDir(cwd) || findGitCommonDir(AUDIT_ROOT);
  if (commonDir) {
    const mainRoot = path.dirname(commonDir);
    push(mainRoot, 'git-common-dir-parent');
    push(path.dirname(mainRoot), 'git-common-dir-grandparent');
  }
  return list;
}

export function resolveLowpolyRoot(explicitRoot, options = {}) {
  const sampleGame = options.sampleGame || 'boxhead';
  if (explicitRoot) {
    const abs = path.resolve(explicitRoot);
    const lowpolyJson = path.join(abs, 'games', sampleGame, 'lowpoly.json');
    if (!fs.existsSync(lowpolyJson)) {
      throw new Error(`--root 不是有效的 lowpoly-game 根目录（缺 ${lowpolyJson}）: ${abs}`);
    }
    return abs;
  }

  const attempts = candidateLowpolyRoots(null, options).map((entry) => ({
    ...entry,
    ok: hasGamesMarker(entry.path, sampleGame),
  }));
  const hit = attempts.find((entry) => entry.ok);
  if (hit) return hit.path;

  const lines = attempts.map((a) => `- [${a.source}] ${a.path} (缺少 games/${sampleGame}/lowpoly.json)`);
  throw new Error(`无法定位 lowpoly-game 根目录，请传 --root <dir>。已尝试:\n${lines.join('\n')}`);
}

function findGitCommonDirSafe(dir) {
  return findGitCommonDir(dir);
}

export function resolveGamesSiteRoot(explicitRoot, options = {}) {
  if (explicitRoot) return path.resolve(explicitRoot);
  const env = options.env || process.env;
  if (env.AUDIT_GAMES_ROOT && fs.existsSync(path.join(env.AUDIT_GAMES_ROOT, 'boxhead', 'lowpoly.json'))) {
    return path.dirname(path.resolve(env.AUDIT_GAMES_ROOT));
  }
  const commonDir = findGitCommonDirSafe(AUDIT_ROOT);
  const candidates = [
    DEFAULT_REPO_ROOT,
    path.resolve(AUDIT_ROOT, '..', '..'),
    commonDir ? path.dirname(commonDir) : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'games', 'boxhead', 'lowpoly.json'))) return candidate;
  }
  return DEFAULT_REPO_ROOT;
}

export function resolveChromeExecutable(env = process.env, cliPath = null) {
  const candidates = [];
  if (cliPath) candidates.push(cliPath);
  if (env && env.CHROME) candidates.push(env.CHROME);
  candidates.push('C:/Program Files/Google/Chrome/Application/chrome.exe');
  candidates.push('C:/Program Files (x86)/Google/Chrome/Application/chrome.exe');
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'string') continue;
    const abs = path.resolve(candidate);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
    } catch { /* ignore */ }
  }
  return null;
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function expandPlaywrightBases(rootOrNodeModules, options = {}) {
  const cwd = options.cwd || process.cwd();
  const abs = path.resolve(cwd, String(rootOrNodeModules));
  const bases = [];
  const pushBase = (dir, label) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!bases.some((b) => b.dir === resolved)) bases.push({ dir: resolved, label });
  };

  if (path.basename(abs) === 'node_modules' && isDir(abs)) {
    pushBase(abs, `${abs}（直接 node_modules 目录）`);
  } else {
    pushBase(path.join(abs, 'node_modules'), `${abs}/node_modules`);
  }
  pushBase(abs, abs);

  return bases;
}

function tryResolveFromBases(bases, packageName) {
  const tried = [];
  for (const base of bases) {
    const anchors = [
      path.join(base.dir, '__safety_resolve__.js'),
      path.join(base.dir, 'package.json'),
      path.join(base.dir, 'index.js'),
    ];
    for (const anchor of anchors) {
      try {
        const req = createRequire(anchor);
        const entry = req.resolve(packageName);
        const pkgPath = tryResolvePackageJson(req, packageName);
        const version = readPackageVersion(pkgPath);
        tried.push({ ok: true, base: base.dir, label: base.label, anchor, entry });
        return { ok: true, entry, pkgPath, version, viaDir: base.dir, viaLabel: base.label, anchor, tried };
      } catch (err) {
        tried.push({
          ok: false,
          base: base.dir,
          label: base.label,
          anchor,
          error: String(err && err.message ? err.message : err).slice(0, 240),
        });
      }
    }
  }
  return { ok: false, tried };
}

function tryResolvePackageJson(req, packageName) {
  try {
    return req.resolve(`${packageName}/package.json`);
  } catch {
    return null;
  }
}

function readPackageVersion(pkgPath) {
  if (!pkgPath) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || null;
  } catch {
    return null;
  }
}

export function resolvePlaywright(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const groupBases = [];
  const addGroup = (bases, groupLabel) => {
    for (const b of bases) {
      const key = `${groupLabel}::${b.dir}`;
      if (!groupBases.some((item) => item.key === key)) groupBases.push({ ...b, key, group: groupLabel });
    }
  };

  if (options.playwrightRoot) addGroup(expandPlaywrightBases(options.playwrightRoot, { cwd }), '--playwright-root / options.playwrightRoot');
  if (env.AUDIT_PLAYWRIGHT_ROOT) addGroup(expandPlaywrightBases(env.AUDIT_PLAYWRIGHT_ROOT, { cwd }), 'env AUDIT_PLAYWRIGHT_ROOT');

  if (options.typoraRoot) {
    addGroup(expandPlaywrightBases(path.join(options.typoraRoot), { cwd }), `options.typoraRoot(${options.typoraRoot})`);
  } else {
    if (env.AUDIT_TYPORA_ROOT) addGroup(expandPlaywrightBases(env.AUDIT_TYPORA_ROOT, { cwd }), 'env AUDIT_TYPORA_ROOT');
    const commonDir = findGitCommonDirSafe(cwd);
    const mainRoot = commonDir ? path.dirname(commonDir) : path.resolve(AUDIT_ROOT, '..');
    const candidateTyprootDirs = Array.from(new Set([
      path.resolve(AUDIT_ROOT, '..', 'typora-wt-audit'),
      path.join(mainRoot, 'typora-wt-audit'),
      path.resolve(AUDIT_ROOT, '..', 'typora'),
      path.join(mainRoot, 'typora'),
      path.join(DEFAULT_REPO_ROOT, 'typora-wt-audit'),
      path.join(DEFAULT_REPO_ROOT, 'typora'),
    ]));
    for (const dir of candidateTyprootDirs) {
      addGroup(expandPlaywrightBases(dir, { cwd }), `typora候选(${dir})`);
    }
  }

  addGroup(expandPlaywrightBases(AUDIT_ROOT, { cwd }), 'audit/package.json');

  if (options.lowpolyRoot) {
    for (const id of GAME_IDS) {
      const gameDir = path.join(options.lowpolyRoot, 'games', id);
      addGroup(expandPlaywrightBases(gameDir, { cwd }), `games/${id}(${gameDir})`);
    }
  }

  const tried = [];
  for (const base of groupBases) {
    const res = tryResolveFromBases([base], 'playwright');
    for (const t of res.tried) tried.push(t);
    if (res.ok) {
      const req = createRequire(res.anchor);
      const playwright = req(res.entry);
      if (!playwright || !playwright.chromium) {
        throw new Error(`解析到 playwright 但缺少 chromium 导出: ${res.entry}`);
      }
      return {
        playwright,
        chromium: playwright.chromium,
        entry: res.entry,
        packageJsonPath: res.pkgPath,
        version: res.version,
        resolvedFromDir: res.viaDir,
        resolvedFromLabel: res.group || res.viaLabel,
        junctionRealEntryNote: fs.realpathSync(res.entry),
        tried: tried.slice(0, 40),
      };
    }
  }

  const summaryLines = tried.slice(0, 30).map((t) => `- [${t.ok ? 'ok' : 'fail'}] anchor=${t.anchor}${t.error ? ` (${t.error})` : ''}`);
  throw new Error(
    `无法只读解析 playwright（未执行 npm install）。请设置 AUDIT_PLAYWRIGHT_ROOT 或 AUDIT_TYPORA_ROOT。\n` +
    `尝试锚点摘要:\n${summaryLines.join('\n')}`,
  );
}

export function loadGameMetadata(lowpolyRoot, gameId) {
  const gameDir = path.join(lowpolyRoot, 'games', gameId);
  const manifestPath = path.join(gameDir, 'lowpoly.json');
  let manifest = null;
  if (fs.existsSync(manifestPath)) {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  }
  const title = (manifest && manifest.title) || (getSafetyTrajectory(gameId) && getSafetyTrajectory(gameId).title) || gameId;
  return { gameDir, manifestPath, manifest, title };
}

function isInsideOrSame(parent, target) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function realPathForCheck(target) {
  let current = path.resolve(target);
  const suffix = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return suffix.length ? path.join(real, ...suffix) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function validateOutDir(outDir, options = {}) {
  if (!outDir || typeof outDir !== 'string' || !String(outDir).trim()) {
    throw new Error('报告输出目录 --out 不能为空');
  }
  const resolved = path.resolve(outDir);
  const cwd = path.resolve(options.cwd || process.cwd());
  const protectedSubtrees = [
    path.join(cwd, 'games'),
    path.resolve(DEFAULT_REPO_ROOT, 'games'),
    path.resolve(AUDIT_ROOT, 'reports'),
    path.resolve(AUDIT_ROOT, 'docs'),
    path.resolve(AUDIT_ROOT, 'src'),
    path.resolve(AUDIT_ROOT, 'tools'),
    path.resolve(AUDIT_ROOT, 'test'),
    path.resolve(AUDIT_ROOT, 'crates'),
    path.join(cwd, '.team'),
    path.join(cwd, '.tower'),
    path.join(cwd, '.git'),
  ];
  for (const protectedDir of protectedSubtrees) {
    if (isInsideOrSame(protectedDir, resolved) || isInsideOrSame(resolved, protectedDir)) {
      throw new Error(`拒绝把 --out 指向游戏源码/只读报告/源码目录或其父级: ${resolved}（受保护: ${protectedDir}）`);
    }
  }
  const realResolved = realPathForCheck(resolved);
  for (const protectedDir of protectedSubtrees) {
    const realProtected = realPathForCheck(protectedDir);
    if (isInsideOrSame(realProtected, realResolved) || isInsideOrSame(realResolved, realProtected)) {
      throw new Error(`拒绝把 --out 指向游戏源码/只读报告/源码目录或其父级（真实路径复核）: ${resolved} -> ${realResolved}（受保护: ${protectedDir}）`);
    }
  }
  return resolved;
}

export function applyViewportOverride(viewport, widthOverride, heightOverride) {
  return {
    width: widthOverride != null ? widthOverride : viewport.width,
    height: heightOverride != null ? heightOverride : viewport.height,
  };
}

function truncateString(value, maxLen) {
  const s = String(value == null ? '' : value);
  const limit = maxLen > 0 ? maxLen : 400;
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

export async function executeTrajectoryStep(page, step, context = {}) {
  const timeoutMs = Number.isFinite(context.timeoutMs) && context.timeoutMs > 0 ? context.timeoutMs : DEFAULT_TIMEOUT_MS;
  const navTimeoutMs = Number.isFinite(context.navTimeoutMs) && context.navTimeoutMs > 0 ? context.navTimeoutMs : Math.max(timeoutMs, DEFAULT_NAV_TIMEOUT_MS);
  const action = step.action;

  switch (action) {
    case 'goto': {
      const targetUrl = context.targetUrl;
      if (!targetUrl) throw new Error('goto 缺少 context.targetUrl');
      await page.goto(targetUrl, { waitUntil: 'load', timeout: navTimeoutMs });
      return { targetUrl };
    }
    case 'waitForSelector': {
      await page.waitForSelector(step.selector, { state: 'visible', timeout: timeoutMs });
      return { selector: step.selector, state: 'visible' };
    }
    case 'click': {
      await page.click(step.selector, { timeout: timeoutMs });
      return { selector: step.selector };
    }
    case 'pressKey': {
      await page.keyboard.press(step.key, { timeout: timeoutMs });
      return { key: step.key };
    }
    case 'keyDownUp': {
      await page.keyboard.down(step.key);
      const holdMs = Number.isFinite(step.ms) && step.ms > 0 ? Math.min(step.ms, 30000) : 60;
      await page.waitForTimeout(holdMs);
      await page.keyboard.up(step.key);
      return { key: step.key, holdMs };
    }
    case 'mouseMove': {
      let x = step.x;
      let y = step.y;
      if (x === undefined || y === undefined) {
        const vp = page.viewportSize ? page.viewportSize() : null;
        const w = vp ? vp.width : 390;
        const h = vp ? vp.height : 844;
        if (x === undefined) x = Math.round(w / 2);
        if (y === undefined) y = Math.round(h / 2);
      }
      const steps = Number.isFinite(step.steps) && step.steps > 0 ? Math.floor(step.steps) : 5;
      await page.mouse.move(x, y, { steps });
      return { x, y };
    }
    case 'wheel': {
      if (step.x !== undefined && step.y !== undefined) {
        await page.mouse.move(step.x, step.y);
      }
      await page.mouse.wheel(0, step.deltaY);
      return { deltaY: step.deltaY };
    }
    case 'waitMs': {
      const ms = Number.isFinite(step.ms) ? step.ms : 0;
      await page.waitForTimeout(ms);
      return { ms };
    }
    case 'evaluateCheck': {
      const result = await page.evaluate(runNamedCheckInPage, { name: step.check, args: { selector: step.selector || null } });
      const checkOk = Boolean(result && result.ok);
      const extra = { selectorVisible: undefined, expectTextFound: undefined };
      if (checkOk && step.expectSelector && step.action !== 'waitForSelector') {
        await page.waitForSelector(step.expectSelector, { state: 'visible', timeout: Math.min(timeoutMs, 20000) });
        extra.expectSelector = step.expectSelector;
      }
      if (checkOk && step.expectTextIncludes) {
        const found = await page.evaluate(expectTextInPage, { selector: null, text: step.expectTextIncludes });
        extra.expectTextFound = found;
        if (!found) {
          return { check: step.check, ok: false, detail: { ...(result.detail || {}), ...extra }, message: `正文未包含期望文本: ${step.expectTextIncludes}` };
        }
      }
      return {
        check: step.check,
        ok: checkOk,
        detail: { ...(result && result.detail), ...extra },
        message: result && result.message,
      };
    }
    default:
      throw new Error(`不支持的白名单外动作: ${String(action)}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时（>${ms}ms）`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function listActiveTeamSlots(slotsDir) {
  try {
    return fs.readdirSync(slotsDir).filter((name) => {
      if (!name || name === 'README.md' || name.startsWith('V5-CLEANUP')) return false;
      if (name.startsWith('released') || name.includes('.released-')) return false;
      return true;
    });
  } catch {
    return [];
  }
}

export async function acquireBrowserSlotIfApplicable(options = {}) {
  const env = options.env || process.env;
  if (options.skipLockCheck === true || env.AUDIT_SAFETY_SKIP_SLOT_CHECK === '1') {
    return { skipped: true, reason: 'skipLockCheck / AUDIT_SAFETY_SKIP_SLOT_CHECK=1', release: async () => ({ released: false, skipped: true }) };
  }
  const commonDir = findGitCommonDirSafe(options.lowpolyRoot || AUDIT_ROOT);
  const mainRoot = commonDir ? path.dirname(commonDir) : null;
  if (!mainRoot) {
    return { skipped: true, reason: 'no-git-common-dir', release: async () => ({ released: false, skipped: true }) };
  }
  const teamDir = path.join(mainRoot, '.team');
  if (!isDir(teamDir)) {
    return { skipped: true, reason: 'no-.team-directory（独立检出/远端环境）', release: async () => ({ released: false, skipped: true }) };
  }

  const slotsDir = path.join(teamDir, 'slots');
  const chromeLock = path.join(teamDir, 'chrome.lock');
  const owner = 'audit-safety-audit';
  const pid = options.pid === undefined ? process.pid : options.pid;
  const maxWaitMs = options.lockMaxWaitMs || 10 * 60 * 1000;
  const pollMs = options.lockPollMs || 10000;
  const start = Date.now();

  for (;;) {
    const lockExists = fs.existsSync(chromeLock);
    const activeSlots = listActiveTeamSlots(slotsDir);
    if (!lockExists && activeSlots.length < 2) {
      fs.mkdirSync(slotsDir, { recursive: true });
      const lockFile = `slot-audit-safety-audit-${pid}-${Date.now()}.lock`;
      const lockPath = path.join(slotsDir, lockFile);
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ owner, pid, startedAt: new Date().toISOString(), tool: 'safety-audit' }), 'utf8');
        fs.closeSync(fd);
        fd = null;
        return {
          skipped: false,
          mainRoot,
          slotsDir,
          lockPath,
          lockFile,
          activeSlotsBefore: activeSlots,
          release: async () => releaseOwnedTeamSlot({ lockPath, pid, owner, slotsDir }),
        };
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
        if (err && err.code === 'EEXIST') {
          await sleep(500);
          continue;
        }
        throw err;
      }
    }
    if (Date.now() - start > maxWaitMs) {
      throw new Error(`等待浏览器槽位超时（chrome.lock=${lockExists}, activeSlots=${activeSlots.length}）`);
    }
    await sleep(Math.min(pollMs, Math.max(500, maxWaitMs - (Date.now() - start))));
  }
}

export function releaseOwnedTeamSlot(handle) {
  const { lockPath, pid, owner, slotsDir } = handle || {};
  if (!lockPath || !fs.existsSync(lockPath)) {
    return { released: false, alreadyAbsent: true, lockExistsAfterRelease: false };
  }
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { meta = null; }
  if (!meta || meta.pid !== pid || meta.owner !== owner) {
    return { released: false, refusedForeign: true, lockExistsAfterRelease: true };
  }
  const base = path.basename(lockPath, '.lock');
  const target = path.join(slotsDir || path.dirname(lockPath), `released-${base}-${Date.now()}.lock`);
  fs.renameSync(lockPath, target);
  return { released: true, renamedTo: path.basename(target), lockExistsAfterRelease: fs.existsSync(lockPath) };
}

export async function runSingleGameAudit(browser, trajectory, options = {}) {
  const gameId = trajectory.id;
  const gameStartMs = Date.now();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxStackLen = Number.isFinite(options.maxStackLen) && options.maxStackLen > 0 ? options.maxStackLen : MAX_STACK_LEN;
  const viewport = applyViewportOverride(trajectory.viewport, options.width, options.height);

  const meta = options.gameMeta || loadGameMetadata(options.lowpolyRoot, gameId);
  const title = trajectory.title || meta.title || gameId;

  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: (trajectory.viewport && trajectory.viewport.deviceScaleFactor) || 1,
  });

  const pageErrors = [];
  const crashes = [];
  const consoleErrors = [];
  const failedResponses = [];
  const blankScreenEvents = [];
  const steps = [];

  let page = null;
  let crashed = false;
  let fatalError = null;
  let drainData = null;

  try {
    page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(Math.max(timeoutMs, DEFAULT_NAV_TIMEOUT_MS));

    page.on('pageerror', (err) => {
      if (pageErrors.length < DEFAULT_MAX_RECORDS) {
        pageErrors.push({
          source: 'playwright.pageerror',
          message: truncateString(err && err.message ? err.message : String(err), 600),
          stack: truncateString(err && err.stack ? err.stack : String(err), maxStackLen),
          url: safePageUrl(page),
          time: Date.now(),
        });
      }
    });
    page.on('crash', () => {
      crashed = true;
      crashes.push({ reason: 'playwright page crash event', url: safePageUrl(page), time: Date.now() });
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      if (consoleErrors.length >= DEFAULT_MAX_RECORDS) return;
      let locUrl = '';
      try {
        const loc = msg.location ? msg.location() : null;
        if (loc && loc.url) locUrl = loc.url;
      } catch { locUrl = ''; }
      const text = msg.text ? msg.text() : '';
      consoleErrors.push({
        source: 'playwright.console',
        message: truncateString(text, 600),
        url: locUrl || safePageUrl(page),
        favicon: isFaviconConsoleError({ message: text, url: locUrl }),
        time: Date.now(),
      });
    });
    page.on('response', (res) => {
      try {
        if (res.status() >= 400 && failedResponses.length < DEFAULT_MAX_RECORDS) {
          const u = res.url();
          failedResponses.push({ status: res.status(), url: truncateString(u, 300), favicon: /favicon/i.test(u) });
        }
      } catch { /* ignore */ }
    });

    await page.addInitScript(installSafetyProbe, {
      version: SAFETY_PROBE_VERSION,
      maxStackLen,
      maxRecords: DEFAULT_MAX_RECORDS,
    });

    const targetUrl = buildGameEntryUrl({
      gameId,
      entryPath: trajectory.entryPath || 'site/index.html',
      urlBase: options.urlBase || null,
      serverOrigin: options.serverOrigin || null,
    });

    for (let index = 0; index < trajectory.steps.length; index += 1) {
      const step = trajectory.steps[index];
      const stepStartMs = Date.now();
      const record = {
        index,
        name: step.name || `step-${index}`,
        action: step.action,
        ok: false,
        durationMs: 0,
        error: null,
        detail: null,
      };
      steps.push(record);

      if (crashed) {
        record.error = '页面已崩溃（crash），跳过剩余步骤';
        break;
      }

      try {
        record.detail = await executeTrajectoryStep(page, step, {
          targetUrl,
          timeoutMs,
          navTimeoutMs: options.navTimeoutMs || DEFAULT_NAV_TIMEOUT_MS,
        });

        if (step.expectBoxheadInGame) {
          await page.waitForFunction(boxheadInGameReadyInPage, undefined, { timeout: timeoutMs });
        }
        if (step.expectSelector && step.action !== 'waitForSelector') {
          await page.waitForSelector(step.expectSelector, { state: 'visible', timeout: Math.min(timeoutMs, 20000) });
        }
        if (step.expectHidden) {
          await page.waitForSelector(step.expectHidden, { state: 'hidden', timeout: Math.min(timeoutMs, 20000) });
        }
        if (step.action !== 'keyDownUp' && step.action !== 'waitMs' && Number.isFinite(step.ms) && step.ms > 0) {
          await page.waitForTimeout(Math.min(step.ms, 60000));
        }
        if (step.expectSelectorHiddenAfter) {
          await page.waitForSelector(step.expectSelectorHiddenAfter, { state: 'hidden', timeout: timeoutMs });
        }
        if (step.expectTextIncludes && step.action !== 'evaluateCheck') {
          const found = await withTimeout(
            page.evaluate(expectTextInPage, { selector: null, text: step.expectTextIncludes }),
            Math.min(timeoutMs, 15000),
            `expectTextIncludes(${step.expectTextIncludes})`,
          );
          if (!found) throw new Error(`正文未包含期望文本: "${step.expectTextIncludes}"`);
        }

        if (step.action === 'evaluateCheck' && record.detail && record.detail.ok !== true) {
          throw new Error(`evaluateCheck(${step.check}) 未通过: ${record.detail ? record.detail.message : 'no result'}`);
        }

        let health = null;
        try {
          health = await withTimeout(page.evaluate(healthSnapshotInPage), 10000, `healthCheck(${gameId}#${index})`);
        } catch (healthErr) {
          health = { bodyExists: false, textLength: 0, hasSizedCanvas: false, error: String(healthErr && healthErr.message ? healthErr.message : healthErr) };
        }
        record.health = health;
        const healthVerdict = checkPageHealthSnapshot(health);
        record.healthOk = healthVerdict.ok;
        if (!healthVerdict.ok) {
          blankScreenEvents.push({
            stepIndex: index,
            stepName: record.name,
            reason: healthVerdict.reason,
            snapshot: health,
            time: Date.now(),
          });
          throw new Error(healthVerdict.reason);
        }

        record.ok = true;
      } catch (err) {
        record.ok = false;
        record.error = truncateString(err && err.stack ? err.stack : String(err && err.message ? err.message : err), 1200);
      } finally {
        record.durationMs = Date.now() - stepStartMs;
      }

      if (options.log !== false && options.log !== null) {
        const logger = typeof options.log === 'function' ? options.log : console.log;
        logger(`[safety-audit][${gameId}] step ${index + 1}/${trajectory.steps.length} ${record.name} (${record.action}) -> ${record.ok ? 'PASS' : 'FAIL'} (${record.durationMs}ms)`);
      }

      if (!record.ok && options.continueOnStepFailure !== true) {
        break;
      }
      if (crashed) break;
    }

    try {
      drainData = await withTimeout(page.evaluate(drainSafetyProbeInPage), 10000, `drainSafetyProbe(${gameId})`);
    } catch (drainErr) {
      drainData = {
        installed: false,
        drainError: String(drainErr && drainErr.message ? drainErr.message : drainErr),
        windowErrorEvents: [],
        unhandledRejections: [],
        consoleErrors: [],
      };
    }
  } catch (err) {
    fatalError = truncateString(err && err.stack ? err.stack : String(err && err.message ? err.message : err), 1500);
  } finally {
    try { await context.close(); } catch { /* ignore */ }
  }

  const windowDrain = drainData && drainData.windowErrorEvents ? drainData.windowErrorEvents : [];
  const unhandledDrain = drainData && drainData.unhandledRejections ? drainData.unhandledRejections : [];
  const hookUsable = Boolean(drainData && drainData.consolePatched && Array.isArray(drainData.consoleErrors));
  const mergedConsole = mergeConsoleErrorSources(hookUsable ? drainData.consoleErrors : [], consoleErrors);
  const hookReportedTotal = hookUsable && Number.isFinite(drainData.consoleErrorCount)
    ? drainData.consoleErrorCount
    : mergedConsole.length;

  const rawCapture = {
    id: gameId,
    gameId,
    title,
    startedAtMs: gameStartMs,
    finishedAtMs: Date.now(),
    durationMs: Date.now() - gameStartMs,
    pageErrors,
    crashes,
    windowErrorEvents: windowDrain,
    windowErrorEventCount: drainData && Number.isFinite(drainData.windowErrorEventCount) ? drainData.windowErrorEventCount : windowDrain.length,
    unhandledRejections: unhandledDrain,
    unhandledRejectionCount: drainData && Number.isFinite(drainData.unhandledRejectionCount) ? drainData.unhandledRejectionCount : unhandledDrain.length,
    consoleErrors: mergedConsole,
    consoleErrorCount: Math.max(mergedConsole.length, hookReportedTotal),
    faviconConsoleErrors: mergedConsole.filter((c) => c.favicon).length,
    nonFaviconConsoleErrors: mergedConsole.filter((c) => !c.favicon).length,
    steps,
    expectedSteps: trajectory.steps.length,
    stepsCompleted: steps.filter((s) => s.ok).length,
    trajectoryCompleted: steps.length === trajectory.steps.length && steps.every((s) => s.ok) && fatalError === null,
    blankScreenEvents,
    fatalError,
    crashed,
    pageProbeInstalled: Boolean(drainData && drainData.installed !== false),
    failedHttpResponses: failedResponses.filter((r) => !r.favicon).slice(0, 30),
    faviconHttp404Count: failedResponses.filter((r) => r.favicon).length,
  };

  const summary = summarizeSafetyResult(rawCapture);
  if (fatalError) {
    summary.pass = false;
    summary.status = 'fail';
    summary.reasons.push(`运行器页面级异常: ${fatalError}`);
  }
  if (!rawCapture.pageProbeInstalled && summary.pass) {
    summary.crossChannelNotices.push('页面内 window.__safetyProbe 未能回读（可能被页面覆盖或读取失败）；Playwright pageErrors/crashes 通道仍有效');
  }
  summary.entryPath = trajectory.entryPath || 'site/index.html';
  summary.entryUrl = buildGameEntryUrl({
    gameId,
    entryPath: trajectory.entryPath || 'site/index.html',
    urlBase: options.urlBase || null,
    serverOrigin: options.serverOrigin || null,
  });
  summary.lowpolyManifestEntry = meta.manifest ? meta.manifest.entry : null;
  summary.viewport = viewport;
  summary.evidenceNotes = trajectory.notes || null;
  summary.fatalError = fatalError;
  summary.faviconHttp404Count = rawCapture.faviconHttp404Count;
  summary.nonFaviconHttpErrors = rawCapture.failedHttpResponses;
  summary.crossChannel = {
    windowErrorEvents: summary.counts.windowErrorEvents,
    unhandledRejections: summary.counts.unhandledRejections,
    pageErrors: summary.counts.pageErrors,
    crashes: summary.counts.crashes,
    consoleErrors: summary.counts.consoleErrors,
    faviconConsoleErrors: summary.counts.faviconConsoleErrors,
  };
  return summary;
}

function safePageUrl(page) {
  try { return page && page.url ? String(page.url()) : ''; } catch { return ''; }
}

function mdEscapeCell(value) {
  return String(value == null ? '' : value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 200);
}

function mdSafeInline(value) {
  return String(value == null ? '' : value).replace(/\r?\n/g, ' ');
}

function defaultChiefRoot() {
  const candidates = [];
  const push = (dir) => {
    if (!dir) return;
    const abs = path.resolve(dir);
    if (!candidates.includes(abs)) candidates.push(abs);
  };
  if (process.env.AUDIT_GAMES_ROOT) push(path.dirname(path.resolve(process.env.AUDIT_GAMES_ROOT)));
  push(process.env.AUDIT_LOWPOLY_ROOT);
  push(DEFAULT_REPO_ROOT);
  push(path.resolve(AUDIT_ROOT, '..', '..'));
  const commonDir = findGitCommonDir(AUDIT_ROOT) || findGitCommonDir(process.cwd());
  if (commonDir) {
    push(path.dirname(commonDir));
    push(path.dirname(path.dirname(commonDir)));
  }
  return candidates.find((dir) => hasGamesMarker(dir, 'boxhead')) || DEFAULT_REPO_ROOT;
}

function defaultChiefTyporaRoot(root) {
  const commonDir = findGitCommonDir(AUDIT_ROOT) || findGitCommonDir(process.cwd());
  const mainRoot = commonDir ? path.dirname(commonDir) : null;
  const candidates = [
    path.join(root, 'typora-wt-audit'),
    process.env.AUDIT_TYPORA_ROOT,
    mainRoot && path.join(mainRoot, 'typora-wt-audit'),
    path.join(DEFAULT_REPO_ROOT, 'typora-wt-audit'),
  ].filter(Boolean);
  for (const dir of candidates) {
    const abs = path.resolve(dir);
    if (fs.existsSync(path.join(abs, 'package.json'))) return abs;
  }
  return path.join(root, 'typora-wt-audit');
}

function toGitBashPath(p) {
  const norm = String(p).replace(/\\/g, '/');
  const m = norm.match(/^([A-Za-z]):\/(.*)$/);
  return m ? `/${m[1].toLowerCase()}/${m[2]}` : norm;
}

function toForwardSlash(p) {
  return String(p).replace(/\\/g, '/');
}

function toWindowsPath(p) {
  return String(p).replace(/\//g, '\\');
}

export function buildChiefCliExamples(options = {}) {
  const root = options.root || defaultChiefRoot();
  const outDir = options.outDir || toForwardSlash(path.join(root, 'audit', 'out', 'safety-audit'));
  const typoraRoot = options.typoraRoot || defaultChiefTyporaRoot(root);
  const chrome = options.chrome || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  return {
    playwrightRootNote: 'playwright 解析顺序：--playwright-root / 环境变量 AUDIT_PLAYWRIGHT_ROOT（可指向含 playwright 的根或 node_modules 目录）→ AUDIT_TYPORA_ROOT（默认 <主仓>/typora-wt-audit）→ <主仓>/typora-wt-audit、<主仓>/typora → audit/package.json → games/<id>/node_modules，全程 createRequire 只读解析，绝不执行 npm install。',
    gitBash: [
      `cd ${toGitBashPath(root)}`,
      `export AUDIT_TYPORA_ROOT="${toForwardSlash(typoraRoot)}"`,
      `export AUDIT_PLAYWRIGHT_ROOT="${toForwardSlash(typoraRoot)}"`,
      `export CHROME="${chrome}"`,
      `node audit/tools/safety-audit/run-safety-audit.mjs --root "${toForwardSlash(root)}" --out "${toForwardSlash(outDir)}" --timeout 45000`,
      'echo "exit=$?"',
    ].join('\n'),
    powershell: [
      `Set-Location '${toWindowsPath(root)}'`,
      `$env:AUDIT_TYPORA_ROOT = '${typoraRoot.replace(/\//g, '\\')}'`,
      `$env:AUDIT_PLAYWRIGHT_ROOT = '${typoraRoot.replace(/\//g, '\\')}'`,
      `$env:CHROME = '${chrome.replace(/\//g, '\\')}'`,
      `node audit/tools/safety-audit/run-safety-audit.mjs --root '${root.replace(/\//g, '\\')}' --out '${outDir.replace(/\//g, '\\')}' --timeout 45000`,
      'Write-Host "exit=$LASTEXITCODE"',
    ].join('\n'),
    externalServerVariant: [
      '# 若已用站点服务伺服总站产物（如 python -m http.server 8765 --directory site --bind 127.0.0.1）：',
      `node audit/tools/safety-audit/run-safety-audit.mjs --root "${toForwardSlash(root)}" --url-base http://127.0.0.1:8765 --out "${toForwardSlash(outDir)}" --timeout 45000`,
    ].join('\n'),
    outDirSuggestion: outDir,
    auditSlotNote: '本机存在主根 .team/ 时自动遵守 audit/AGENTS.md §5：确认 .team/chrome.lock 不存在、活跃 slot < 2 后占 1 个非计时 slot，结束后用 renameSync 改名为 released-* 释放（不删除文件）；若 Chief 已在外层 wrapper 持有计时 chrome.lock，请先释放或在外层 wrapper 规划好串行窗口，并传 AUDIT_SAFETY_SKIP_SLOT_CHECK=1 由 Chief 外层统一管理槽位（本工具绝不在持 chrome.lock 的计时窗内并跑）。',
  };
}

export function renderMarkdownReport(report) {
  const lines = [];
  const recomputed = summarizeSuiteResults(report.games || [], {});
  const suite = report.summary || recomputed;
  const reportedPass = typeof report.pass === 'boolean' ? report.pass : recomputed.pass;
  const m2m3Pass = typeof report.m2m3HardGatePass === 'boolean'
    ? report.m2m3HardGatePass
    : (reportedPass && !report.partialSelection && recomputed.pass);

  lines.push('# 9 款游戏 pageerror 安全巡检报告');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 报告口径：\`${report.schemaVersion}\`（M2 / M3 安全巡检硬门：9 款 \`pageErrors=0\`、\`crashes=0\`、无白屏、巡检轨迹全部完成）`);
  lines.push(`- 本轮子集是否全过：**${reportedPass ? 'PASS' : 'FAIL'}**（${suite.passedGames}/${report.partialSelection ? report.games.length : suite.expectedGames}）`);
  lines.push(`- **M2/M3 九款完整硬门结论（m2m3HardGatePass）**：**${m2m3Pass ? 'PASS' : (report.partialSelection ? 'N/A —— 本次为 --games 子集运行，不能据此宣布九款硬门达标' : 'FAIL')}**`);
  if (report.partialSelection) {
    lines.push(`- ⚠️ 本次通过 \`--games\` 仅运行子集（${report.selectedGameIds.join(', ')}），缺少：${(report.missingNineIds || []).join(', ') || '无'}。正式 M2/M3 验收必须跑满全部 9 款。`);
  }
  lines.push(`- 运行时长：${report.durationMs} ms`);
  lines.push(`- Playwright：版本 \`${report.environment && report.environment.playwrightVersion || 'unknown'}\`，解析来源 \`${mdSafeInline(report.environment && report.environment.playwrightEntry || '')}\`（纯只读 \`createRequire\` 解析，未安装依赖）`);
  lines.push(`- 浏览器：\`${mdSafeInline(report.environment && report.environment.browserVersion || 'unknown')}\`，executablePath=\`${mdSafeInline(report.environment && report.environment.chromeExecutable || '(playwright 默认)')}\``);
  lines.push(`- 静态资源伺服：${report.urlMode === 'external' ? `外部 HTTP 服务 \`${mdSafeInline(report.urlBase)}\`（未启动内置服务器）` : `工具内置纯 Node http 静态服务器 \`${mdSafeInline(report.serverOrigin)}\`（绑定 127.0.0.1 随机端口，伺服 games/<id>/site，目录默认 index.html，防 ../、%2e%2e、反斜杠与未知扩展名 MIME）`}`);
  lines.push(`- 槽位纪律：${mdSafeInline(report.slotDiscipline && report.slotDiscipline.note ? report.slotDiscipline.note : JSON.stringify(report.slotDiscipline))}`);
  if (report.error) {
    lines.push(`- 顶层异常：**${mdSafeInline(report.error)}**`);
  }
  lines.push('');

  lines.push('## 一、逐款结论总表');
  lines.push('');
  lines.push('> `pageErrors` 为 Playwright `page.on("pageerror")` 捕获的未捕获页面异常；`crashes` 为 `page.on("crash")`；`windowErrorEvents` 与 `unhandledRejections` 为页内 addInitScript 探针交叉记录；`consoleErrors` 单列（含 `favicon 类 console error` 计数，M0b 实测 boxhead 在本地服务下 favicon.ico 404 产生 1–2 条 console error 即属此类，不混入 pageErrors 也不隐瞒）。');
  lines.push('');
  lines.push('| 游戏 | 标题 | 结论 | pageErrors | crashes | windowErrorEvents | unhandledRejections | consoleErrors（favicon 类 / 非 favicon） | 步骤完成 | 耗时(ms) | 失败/提示摘要 |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const g of report.games || []) {
    const c = g.counts || {};
    const reasonText = g.reasons && g.reasons.length
      ? g.reasons.join('；')
      : (g.crossChannelNotices && g.crossChannelNotices.length ? `通过（提示：${g.crossChannelNotices.join('；')}）` : '通过');
    lines.push(`| \`${mdEscapeCell(g.id)}\` | ${mdEscapeCell(g.title)} | **${g.pass ? 'PASS' : 'FAIL'}** | ${c.pageErrors || 0} | ${c.crashes || 0} | ${c.windowErrorEvents || 0} | ${c.unhandledRejections || 0} | ${c.consoleErrors || 0}（${c.faviconConsoleErrors || 0} / ${c.nonFaviconConsoleErrors || 0}） | ${c.stepsCompleted || 0}/${c.expectedSteps || 0} | ${g.durationMs == null ? '-' : g.durationMs} | ${mdEscapeCell(reasonText)} |`);
  }
  lines.push('');

  lines.push('## 二、逐款详情与轨迹步骤');
  lines.push('');
  for (const g of report.games || []) {
    lines.push(`### ${g.pass ? '✅ PASS' : '❌ FAIL'} · \`${g.id}\`（${g.title}）`);
    lines.push('');
    lines.push(`- 入口 URL：\`${mdSafeInline(g.entryUrl)}\`（轨迹 entryPath=\`${g.entryPath}\`，lowpoly.json entry=\`${g.lowpolyManifestEntry || '未知'}\`）`);
    lines.push(`- 视口：${g.viewport ? `${g.viewport.width}×${g.viewport.height}` : '-'}`);
    lines.push(`- 四源计数：windowErrorEvents=${g.counts.windowErrorEvents}、unhandledRejections=${g.counts.unhandledRejections}、pageErrors=${g.counts.pageErrors}、crashes=${g.counts.crashes}；consoleErrors=${g.counts.consoleErrors}（faviconConsoleErrors=${g.counts.faviconConsoleErrors}、nonFaviconConsoleErrors=${g.counts.nonFaviconConsoleErrors}；HTTP favicon 404 ${g.faviconHttp404Count || 0} 次）`);
    lines.push(`- 白屏检查异常：${g.counts.blankScreenEvents} 次；轨迹完成度：${g.counts.stepsCompleted}/${g.counts.expectedSteps}`);
    if (g.notes || g.evidenceNotes) lines.push(`- 轨迹说明：${mdSafeInline(g.evidenceNotes)}`);
    if (g.reasons && g.reasons.length) lines.push(`- 未通过原因：${g.reasons.map(mdSafeInline).join('；')}`);
    if (g.fatalError) lines.push(`- 页面/运行器异常：\`${mdSafeInline(g.fatalError).slice(0, 600)}\``);

    if (g.pageErrors && g.pageErrors.length) {
      lines.push('');
      lines.push(`**pageErrors 列表（共 ${g.counts.pageErrors} 条，最多展示前 ${g.pageErrors.length} 条，单条堆栈截断至 ${MAX_STACK_LEN} 字符）**：`);
      g.pageErrors.forEach((e, i) => {
        lines.push(`- [${i + 1}] ${mdSafeInline(e.message).slice(0, 300)}（url=${mdSafeInline(e.url).slice(0, 160)} line=${e.line ?? '-'}）`);
        if (e.stack) {
          lines.push('  ```text');
          for (const sl of String(e.stack).split('\n').slice(0, 16)) lines.push(`  ${sl.slice(0, 240)}`);
          lines.push('  ```');
        }
      });
    }

    if (g.windowErrorEvents && g.windowErrorEvents.length) {
      lines.push(`- window 'error' 事件样例（前 ${Math.min(g.windowErrorEvents.length, 10)} 条）：`);
      for (const e of g.windowErrorEvents.slice(0, 10)) {
        lines.push(`  - ${mdSafeInline(e.message).slice(0, 240)} @ ${mdSafeInline(e.url).slice(0, 140)}:${e.line ?? '-'}`);
      }
    }
    if (g.unhandledRejections && g.unhandledRejections.length) {
      lines.push(`- unhandledrejection 样例（前 ${Math.min(g.unhandledRejections.length, 10)} 条）：`);
      for (const e of g.unhandledRejections.slice(0, 10)) {
        lines.push(`  - ${mdSafeInline(e.message).slice(0, 240)}`);
      }
    }
    if (g.consoleErrors && g.consoleErrors.length) {
      lines.push(`- console.error 样例（前 ${Math.min(g.consoleErrors.length, 10)} 条，favicon 类已标注）：`);
      for (const e of g.consoleErrors.slice(0, 10)) {
        lines.push(`  - ${e.favicon ? '[favicon]' : '[其他]'} ${mdSafeInline(e.message).slice(0, 200)} @ ${mdSafeInline(e.url).slice(0, 140)}`);
      }
    }

    lines.push('');
    lines.push('| # | 步骤 | 动作 | 结果 | 耗时(ms) | 依据/说明 |');
    lines.push('|---:|---|---|---|---:|---|');
    (g.steps || []).forEach((s, idx) => {
      const note = s.ok
        ? (s.health ? `textLen=${s.health.textLength}, canvas=${s.health.hasSizedCanvas ? 1 : 0}` : '')
        : (s.error ? mdEscapeCell(s.error.split('\n')[0]) : '失败');
      lines.push(`| ${idx + 1} | ${mdEscapeCell(s.name)} | \`${mdEscapeCell(s.action)}\` | ${s.ok ? 'PASS' : 'FAIL'} | ${s.durationMs == null ? '-' : s.durationMs} | ${note} |`);
    });
    lines.push('');
  }

  const examples = report.cliExamples || buildChiefCliExamples({});
  lines.push('## 三、Chief 在干净窗口复跑的真实命令行');
  lines.push('');
  lines.push(`建议输出目录（位于已被 gitignore 的 \`out/\` 下，不污染已提交 \`reports/\`）：\`${mdSafeInline(examples.outDirSuggestion)}\``);
  lines.push('');
  lines.push(`依赖解析说明：${examples.playwrightRootNote}`);
  lines.push('');
  lines.push('Git Bash：');
  lines.push('```bash');
  lines.push(examples.gitBash);
  lines.push('```');
  lines.push('');
  lines.push('PowerShell：');
  lines.push('```powershell');
  lines.push(examples.powershell);
  lines.push('```');
  lines.push('');
  lines.push(examples.externalServerVariant);
  lines.push('');

  return lines.join('\n');
}

export async function runSafetyAudit(options = {}) {
  const startedAtMs = Date.now();
  const log = options.log === false ? null : (typeof options.log === 'function' ? options.log : console.log);

  let selectedIds = Array.isArray(options.games) && options.games.length ? options.games.slice() : GAME_IDS.slice();
  for (const id of selectedIds) {
    if (!GAME_IDS.includes(id)) throw new Error(`未知游戏 ID: ${id}`);
  }
  if (options.strictOrder !== false) {
    selectedIds = GAME_IDS.filter((id) => selectedIds.includes(id));
  }

  validateTrajectories(SAFETY_TRAJECTORIES);

  const lowpolyRoot = resolveLowpolyRoot(options.root || null, { sampleGame: selectedIds[0] || 'boxhead' });
  const outDir = validateOutDir(options.out || DEFAULT_OUT_DIR, { cwd: options.cwd || lowpolyRoot });
  fs.mkdirSync(outDir, { recursive: true });

  const games = [];
  let server = null;
  let browser = null;
  let slotRelease = null;
  let slotInfo = null;
  let playwrightInfo = null;
  let browserVersion = null;
  let chromeExecutable = options.executablePath || resolveChromeExecutable(options.env || process.env, null);
  let topError = null;

  try {
    if (!options.urlBase) {
      server = await startSafetyStaticServer({ root: lowpolyRoot, games: selectedIds, port: 0 });
      if (log) log(`[safety-audit] 内置静态服务器已启动: ${server.url}（伺服 ${lowpolyRoot}/games/<id>/site）`);
    }

    slotInfo = await acquireBrowserSlotIfApplicable({
      lowpolyRoot,
      skipLockCheck: options.skipLockCheck === true,
      env: options.env || process.env,
    });
    slotRelease = slotInfo.release;
    if (log && !slotInfo.skipped) log(`[safety-audit] 已占用非计时浏览器槽位: ${slotInfo.lockFile}`);

    let launchImpl = null;
    if (typeof options.launchBrowser === 'function') {
      launchImpl = options.launchBrowser;
    } else if (options.chromium && typeof options.chromium.launch === 'function') {
      playwrightInfo = { playwright: { chromium: options.chromium }, version: null, entry: '(injected chromium object)' };
      launchImpl = (launchOpts) => options.chromium.launch(launchOpts);
    } else {
      playwrightInfo = resolvePlaywright({
        playwrightRoot: options.playwrightRoot || null,
        typoraRoot: options.typoraRoot || null,
        lowpolyRoot,
        env: options.env || process.env,
        cwd: options.cwd || process.cwd(),
      });
      launchImpl = (launchOpts) => playwrightInfo.playwright.chromium.launch(launchOpts);
    }

    const launchOpts = {
      headless: options.headless !== false,
      ...(chromeExecutable ? { executablePath: chromeExecutable } : {}),
      ...(Array.isArray(options.launchArgs) ? { args: options.launchArgs } : (process.platform === 'linux' ? { args: ['--no-sandbox', '--disable-dev-shm-usage'] } : {})),
    };
    if (log) log(`[safety-audit] 启动 Chromium（executablePath=${chromeExecutable || 'playwright bundled'}）`);
    browser = await launchImpl(launchOpts);
    browserVersion = typeof browser.version === 'function' ? browser.version() : null;
    if (log) log(`[safety-audit] Chromium ${browserVersion || ''} 已启动`);

    for (const gameId of selectedIds) {
      const trajectory = getSafetyTrajectory(gameId);
      if (log) log(`[safety-audit] === 开始巡检 ${gameId} (${trajectory.title}) ===`);
      const gameResult = await runSingleGameAudit(browser, trajectory, {
        lowpolyRoot,
        urlBase: options.urlBase || null,
        serverOrigin: server ? server.url : null,
        width: options.width || null,
        height: options.height || null,
        timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
        navTimeoutMs: options.navTimeoutMs || Math.max(options.timeoutMs || 0, DEFAULT_NAV_TIMEOUT_MS),
        continueOnStepFailure: options.continueOnStepFailure === true,
        log,
      });
      games.push(gameResult);
      if (log) log(`[safety-audit] ${gameId} => ${gameResult.pass ? 'PASS' : 'FAIL'} (${gameResult.reasons.join('; ') || '全部通过'})`);
    }
  } catch (err) {
    topError = String(err && err.stack ? err.stack : err);
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    if (slotRelease) {
      try { await slotRelease(); } catch { /* ignore */ }
    }
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
  }

  const partialSelection = selectedIds.length !== GAME_IDS.length || !GAME_IDS.every((id) => selectedIds.includes(id));
  const expectedForSummary = partialSelection && options.strictFullNine !== true ? selectedIds : GAME_IDS;
  const summary = summarizeSuiteResults(games, { expectedGameIds: expectedForSummary });
  const m2m3HardGatePass = summary.pass && !partialSelection && games.length === GAME_IDS.length;

  if (topError) {
    summary.pass = false;
    summary.exitCode = 1;
  }

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    pass: summary.pass,
    m2m3HardGatePass,
    partialSelection,
    selectedGameIds: selectedIds,
    missingNineIds: GAME_IDS.filter((id) => !selectedIds.includes(id)),
    exitCode: summary.exitCode,
    durationMs: Date.now() - startedAtMs,
    lowpolyRoot,
    gamesRoot: path.join(lowpolyRoot, 'games'),
    urlMode: options.urlBase ? 'external' : 'builtin',
    urlBase: options.urlBase || null,
    serverOrigin: server ? server.url : null,
    outDir,
    summary,
    environment: {
      node: process.version,
      platform: process.platform,
      playwrightVersion: playwrightInfo ? playwrightInfo.version : null,
      playwrightEntry: playwrightInfo ? playwrightInfo.entry : null,
      playwrightResolvedFromDir: playwrightInfo ? playwrightInfo.resolvedFromDir : null,
      chromeExecutable,
      browserVersion,
    },
    slotDiscipline: slotInfo
      ? (slotInfo.skipped ? { skipped: true, note: slotInfo.reason } : { skipped: false, note: `已占 1 个非计时 slot 并于 finally rename 释放；进入时活跃槽 ${slotInfo.activeSlotsBefore.length} 个、chrome.lock 不存在` })
      : null,
    serverStats: server ? server.stats : null,
    error: topError,
    cliExamples: buildChiefCliExamples({
      root: lowpolyRoot,
      outDir,
      typoraRoot: options.typoraRoot || (process.env.AUDIT_TYPORA_ROOT || undefined),
      chrome: chromeExecutable || undefined,
    }),
    games,
  };

  const jsonPath = path.join(outDir, 'safety-audit-results.json');
  const mdPath = path.join(outDir, 'SAFETY-AUDIT-REPORT.md');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, renderMarkdownReport(report) + '\n', 'utf8');
  report.artifacts = { jsonPath, mdPath };
  return report;
}

export async function mainCli(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`参数错误: ${err && err.message ? err.message : err}\n\n${HELP_TEXT}`);
    return 1;
  }
  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  try {
    const report = await runSafetyAudit({
      games: opts.games,
      root: opts.root || undefined,
      urlBase: opts.urlBase || undefined,
      out: opts.out,
      executablePath: opts.executablePath || undefined,
      playwrightRoot: opts.playwrightRoot || undefined,
      typoraRoot: opts.typoraRoot || undefined,
      skipLockCheck: opts.skipLockCheck,
      width: opts.width || undefined,
      height: opts.height || undefined,
      timeoutMs: opts.timeoutMs,
      headless: opts.headless,
      env,
    });
    console.log(`[safety-audit] 报告已写入:\n  JSON: ${report.artifacts.jsonPath}\n  MD:   ${report.artifacts.mdPath}`);
    console.log(`[safety-audit] 总体结果: ${report.pass ? 'PASS' : 'FAIL'}，m2m3HardGatePass=${report.m2m3HardGatePass}，exitCode=${report.exitCode}`);
    return report.exitCode;
  } catch (err) {
    console.error(`[safety-audit] 运行失败: ${err && err.stack ? err.stack : err}`);
    return 1;
  }
}

const IS_MAIN = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (IS_MAIN) {
  mainCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exitCode = 1;
    },
  );
}
