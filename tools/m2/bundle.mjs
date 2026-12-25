// Minimal deterministic ESM bundler for the M2 in-page bridge installer.
// Reuses the dom-p0-verify bundler core by importing its module loader
// shape: the dom-p0 bundle.mjs exports bundleModules(auditRoot, entries,
// globalName). We build the M2 bundle with a dedicated global and entry
// shim so the remote worker can install the bridge via addInitScript.

import { bundleModules } from '../dom-p0-verify/bundle.mjs';

export const M2_BROWSER_ENTRY_PATHS = [
  'src/dom-bridge/value-guards.mjs',
  'src/dom-bridge/computed-cache.mjs',
  'src/dom-bridge/attach-subtree.mjs',
  'src/dom-bridge/innerhtml-bridge.mjs',
  'src/reconcile/skeleton.mjs',
  'src/reconcile/reconcile.mjs',
  'tools/dom-p0-verify/serializer.mjs',
  'tools/dom-p0-verify/dom-storage-adapter.mjs',
  'tools/m2/bridge-install.mjs',
];

export function buildM2RunnerSource(auditRoot) {
  return bundleModules(auditRoot, M2_BROWSER_ENTRY_PATHS, '__M2Modules');
}

// The eval'able init-script body: expose the installer on globalThis so
// the worker can call it from Node via page.evaluate, and also auto-run
// it when executed as an init script before any game code. Auto-install
// must NOT require document.documentElement: Playwright addInitScript
// runs at document-start when documentElement is still null, and
// installBridgeGuard only needs Element/HTMLElement prototypes (which
// exist at document-start), so gating on documentElement silently
// skipped installation in real Chromium (M265 review P1-1).
export function buildM2InitScript(auditRoot) {
  const bundle = buildM2RunnerSource(auditRoot);
  const tail = [
    ';(function(){',
    '  try {',
    "    var mod = globalThis.__M2Modules.__load('tools/m2/bridge-install.mjs');",
    '    globalThis.__m2InstallBridge = function(){ return mod.installBridgeGuard(globalThis); };',
    "    if (globalThis.__M2_AUTO_INSTALL__ !== false) {",
    '      mod.installBridgeGuard(globalThis);',
    '    }',
    '  } catch (e) { globalThis.__m2InstallError = String(e && e.stack ? e.stack : e); }',
    '})();',
  ].join('\n');
  return bundle + '\n' + tail;
}

export function assertBundleSelfContained(source) {
  if (typeof source !== 'string' || source.length < 1000) {
    throw new Error('M2 bundle source is unexpectedly small');
  }
  if (/require\(['"]node:/.test(source)) {
    throw new Error('M2 bundle must not contain node: requires');
  }
  return true;
}
