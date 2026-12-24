import { executePlanOnBackend } from './plan-executor.mjs';
import { createNativeBackend } from './native-backend.mjs';
import { createBridgeBackend } from './bridge-backends.mjs';

export async function runPlanBatchInBrowser({ armMode, plans, injectedFault }) {
  const traces = [];
  for (const plan of plans) {
    const backend = armMode === 'chrome-native'
      ? createNativeBackend({ window, document })
      : createBridgeBackend(armMode, { window, document });
    let trace = await executePlanOnBackend(plan, backend);
    if (injectedFault && armMode === 'chrome-native') {
      trace = applyFaultInjection(trace, injectedFault);
    }
    traces.push(trace);
  }
  return traces;
}

export function applyFaultInjection(trace, kind) {
  const copy = JSON.parse(JSON.stringify(trace));
  if (kind === 'swap-event-order') {
    if (copy.events.length >= 2) {
      const tmp = copy.events[0];
      copy.events[0] = copy.events[1];
      copy.events[1] = tmp;
    }
  } else if (kind === 'drop-once-second-suppression') {
    // Drop the second firing suppression: duplicate a once-event entry so trace shows an extra invocation
    const idx = copy.events.findIndex((e) => /once/i.test(String(e.label || '')));
    const at = idx >= 0 ? idx : (copy.events.length ? 0 : -1);
    if (at >= 0) copy.events.splice(at + 1, 0, { ...copy.events[at], label: String(copy.events[at].label) + '-duplicated' });
    else copy.moBatchCount += 99;
  } else if (kind === 'corrupt-dataset-delete') {
    for (const st of copy.steps) {
      if (st && st.value === null) st.value = '1';
    }
    if (copy.finalDom && copy.finalDom.outerHTML) {
      copy.finalDom.outerHTML = copy.finalDom.outerHTML.replace('</div>', ' data-corrupted="1"></div>');
    }
    copy.finalDom.textContent = String(copy.finalDom.textContent || '') + '__FAULT__';
  }
  return copy;
}
