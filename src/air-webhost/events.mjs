/**
 * Event constructors and window event-target wiring backed by air-vnode events.
 * The host never touches a real DOM Event/Target global; all listeners live in
 * air-vnode listener maps (Map keyed by event type, capture/once/passive/signal
 * semantics inherited from air-vnode/events.mjs).
 *
 * The virtual window is given a numeric nodeType so air-vnode's dispatchTo
 * treats doc.defaultView as a VNode-like propagation endpoint: window capture
 * listeners run before the target (phase 1) and window bubble listeners run
 * after the target (phase 3), honoring stopPropagation and event.bubbles.
 * This module also filters its own listener delivery by capture phase.
 */
import {
  VEvent,
  EVENT_PHASE,
  addListener,
  removeListener,
  getListenerMap,
  callListener,
} from '../air-vnode/events.mjs';

export class VCustomEvent extends VEvent {
  constructor(type, init) {
    const options = init && typeof init === 'object' ? init : {};
    super(type, options);
    this.detail = options.detail === undefined ? null : options.detail;
  }
}

export class VErrorEvent extends VEvent {
  constructor(type, init) {
    const options = init && typeof init === 'object' ? init : {};
    super(type, options);
    this.message = options.message === undefined ? '' : String(options.message);
    this.filename = options.filename === undefined ? '' : String(options.filename);
    this.lineno = Number.isFinite(options.lineno) ? Number(options.lineno) : 0;
    this.colno = Number.isFinite(options.colno) ? Number(options.colno) : 0;
    this.error = options.error === undefined ? null : options.error;
  }
}

function safeSet(target, key, value) {
  try {
    target[key] = value;
  } catch {
    // Injected event objects may expose read-only target/currentTarget fields.
  }
}

/**
 * Attach addEventListener / removeEventListener / dispatchEvent to a plain
 * virtual window object and provide internal helpers for lifecycle dispatch.
 *
 * @param {object} target virtual window object
 * @param {{ onListenerError?: (err: any, event: object) => void }} [options]
 */
export function bindWindowEventTarget(target, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const onListenerError = typeof opts.onListenerError === 'function' ? opts.onListenerError : null;

  function addEventListener(type, listener, listenerOptions) {
    addListener(target, type, listener, listenerOptions);
  }

  function removeEventListener(type, listener, listenerOptions) {
    removeListener(target, type, listener, listenerOptions);
  }

  function runListeners(event, phase) {
    const map = getListenerMap(target, false);
    const list = map ? map.get(event.type) : null;
    if (!list || list.length === 0) return;
    const snapshot = list.filter((rec) => !rec.removed);
    if (snapshot.length === 0) return;
    const prevCurrent = event.currentTarget;
    const prevPhase = event.eventPhase;
    safeSet(event, 'currentTarget', target);
    safeSet(event, 'eventPhase', phase);
    try {
      for (const rec of snapshot) {
        if (rec.removed) continue;
        if (phase === EVENT_PHASE.CAPTURING_PHASE && !rec.capture) continue;
        if (phase === EVENT_PHASE.BUBBLING_PHASE && rec.capture) continue;
        if (rec.once) {
          rec.removed = true;
          if (rec.abortHandler && rec.signal && typeof rec.signal.removeEventListener === 'function') {
            try { rec.signal.removeEventListener('abort', rec.abortHandler); } catch { /* ignore */ }
          }
          rec.signal = null;
          rec.abortHandler = null;
        }
        safeSet(event, '_inPassive', rec.passive);
        try {
          callListener(rec, event, target);
        } catch (err) {
          if (onListenerError) {
            try { onListenerError(err, event); } catch { /* ignore */ }
          }
        } finally {
          safeSet(event, '_inPassive', false);
        }
        if (event._stopImmediate) break;
      }
    } finally {
      safeSet(event, 'currentTarget', prevCurrent === undefined ? null : prevCurrent);
      safeSet(event, 'eventPhase', typeof prevPhase === 'number' ? prevPhase : EVENT_PHASE.NONE);
      map.set(event.type, list.filter((rec) => !rec.removed));
    }
  }

  function dispatchEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
      throw new TypeError('dispatchEvent requires an event with a non-empty type');
    }
    if (event._inDispatch) {
      throw new TypeError('event is already being dispatched');
    }
    safeSet(event, '_inDispatch', true);
    safeSet(event, 'target', target);
    try {
      runListeners(event, EVENT_PHASE.AT_TARGET);
    } finally {
      safeSet(event, 'currentTarget', null);
      safeSet(event, 'eventPhase', EVENT_PHASE.NONE);
      safeSet(event, '_inDispatch', false);
    }
    return !event.defaultPrevented;
  }

  /**
   * Deliver an event to window listeners in the capture phase while keeping
   * event.target untouched (used before document-target dispatch).
   */
  function dispatchCaptured(event) {
    if (!event || typeof event !== 'object' || event._stop) {
      return !(event && event.defaultPrevented);
    }
    runListeners(event, EVENT_PHASE.CAPTURING_PHASE);
    return !event.defaultPrevented;
  }

  /**
   * Deliver an already-dispatched document event to window listeners in the
   * bubble phase while preserving event.target (document). Non-bubbling events
   * and events stopped during capture/target are not delivered.
   */
  function dispatchBubbled(event) {
    if (!event || typeof event !== 'object' || !event.bubbles || event._stop) {
      return !(event && event.defaultPrevented);
    }
    runListeners(event, EVENT_PHASE.BUBBLING_PHASE);
    return !event.defaultPrevented;
  }

  /**
   * Full document-target propagation with window as the outer endpoint:
   * window capture (phase 1) -> document target -> window bubble (phase 3,
   * bubbling events only), honoring stopPropagation at every step.
   * _inDispatch stays set for the whole dispatch so a window listener that
   * re-dispatches the same event object throws like element dispatch.
   */
  function dispatchDocumentEvent(documentTarget, event, dispatchTarget) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      throw new TypeError('dispatchDocumentEvent requires an event with a type');
    }
    if (event._inDispatch) {
      throw new TypeError('event is already being dispatched');
    }
    safeSet(event, '_inDispatch', true);
    safeSet(event, 'target', documentTarget);
    try {
      if (!event._stop) runListeners(event, EVENT_PHASE.CAPTURING_PHASE);
      if (!event._stop) {
        // The inner target dispatch owns _inDispatch during the target phase
        // (it sets it on entry and clears it on exit), so clear the outer mark
        // just for that call and restore it for the window bubble phase. This
        // keeps _inDispatch true throughout window capture/target/bubble while
        // letting the target dispatch run normally.
        safeSet(event, '_inDispatch', false);
        try {
          if (typeof dispatchTarget === 'function') dispatchTarget(event);
          else if (documentTarget && typeof documentTarget.dispatchEvent === 'function') documentTarget.dispatchEvent(event);
        } finally {
          safeSet(event, '_inDispatch', true);
        }
      }
      if (event.bubbles && !event._stop) runListeners(event, EVENT_PHASE.BUBBLING_PHASE);
      return !event.defaultPrevented;
    } finally {
      safeSet(event, '_inDispatch', false);
    }
  }

  target.addEventListener = addEventListener;
  target.removeEventListener = removeEventListener;
  target.dispatchEvent = dispatchEvent;
  return {
    addEventListener,
    removeEventListener,
    dispatchEvent,
    dispatchCaptured,
    dispatchBubbled,
    dispatchDocumentEvent,
  };
}
