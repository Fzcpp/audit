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

function readEventInit(init) {
  return init && typeof init === 'object' ? init : {};
}

// Dictionary reads follow the existing VEvent convention: a present member
// is coerced with Number(...), non-finite values collapse to 0, an absent
// member stays undefined so callers can apply fallback chains, and a
// throwing getter propagates out of the constructor untouched.
function providedNumber(options, key) {
  const value = options[key];
  if (value === undefined) return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function providedInteger(options, key) {
  const num = providedNumber(options, key);
  return num === undefined ? undefined : Math.trunc(num);
}

function firstNumber(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return 0;
}

function defineReadOnlyField(target, key, value) {
  try {
    Object.defineProperty(target, key, {
      value,
      writable: false,
      enumerable: true,
      configurable: true,
    });
  } catch {
    // A constructed instance is always a fresh object; this only guards a
    // hostile Proxy `this` from a subclassed construction path.
  }
}

const KEY_CODE_BY_KEY = Object.freeze({
  ' ': 32, Spacebar: 32, Enter: 13, Escape: 27, Tab: 9, Backspace: 8,
  Delete: 46, Insert: 45, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  CapsLock: 20, Shift: 16, Control: 17, Alt: 18, Meta: 91, ContextMenu: 93,
  Pause: 19, PrintScreen: 44, NumLock: 144, ScrollLock: 145,
  ';': 186, '=': 187, ',': 188, '-': 189, '.': 190, '/': 191, '`': 192,
  '[': 219, '\\': 220, ']': 221, "'": 222,
});

const KEY_CODE_BY_CODE = Object.freeze({
  Enter: 13, NumpadEnter: 13, Space: 32, Escape: 27, Tab: 9, Backspace: 8,
  Delete: 46, Insert: 45, Home: 36, End: 35, PageUp: 33, PageDown: 34,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  CapsLock: 20, ShiftLeft: 16, ShiftRight: 16,
  ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18,
  MetaLeft: 91, MetaRight: 92, ContextMenu: 93,
  Pause: 19, PrintScreen: 44, NumLock: 144, ScrollLock: 145,
  Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190,
  Slash: 191, Backquote: 192, BracketLeft: 219, Backslash: 220,
  BracketRight: 221, Quote: 222,
  NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109,
  NumpadDecimal: 110, NumpadDivide: 111,
});

function keyCodeForCode(code) {
  if (typeof code !== 'string' || code === '') return 0;
  if (code.startsWith('Key') && code.length === 4) {
    const c = code.charCodeAt(3);
    if (c >= 65 && c <= 90) return c;
  }
  if (code.startsWith('Digit') && code.length === 6) {
    const c = code.charCodeAt(5);
    if (c >= 48 && c <= 57) return c;
  }
  if (code.startsWith('Numpad') && code.length === 7) {
    const c = code.charCodeAt(6);
    if (c >= 48 && c <= 57) return 96 + (c - 48);
  }
  if (code.startsWith('F') && code.length >= 2) {
    const n = Number(code.slice(1));
    if (Number.isInteger(n) && n >= 1 && n <= 24) return 111 + n;
  }
  const named = KEY_CODE_BY_CODE[code];
  return named === undefined ? 0 : named;
}

function keyCodeForKey(key) {
  if (typeof key !== 'string' || key === '') return 0;
  const named = KEY_CODE_BY_KEY[key];
  if (named !== undefined) return named;
  if (key.length === 1) {
    const c = key.charCodeAt(0);
    if (c >= 65 && c <= 90) return c;
    if (c >= 97 && c <= 122) return c - 32;
    if (c >= 48 && c <= 57) return c;
  }
  return 0;
}

export class VUIEvent extends VEvent {
  constructor(type, init) {
    const options = readEventInit(init);
    const detail = providedInteger(options, 'detail');
    const view = options.view;
    super(type, options);
    defineReadOnlyField(this, 'detail', detail === undefined ? 0 : detail);
    defineReadOnlyField(this, 'view', view === undefined ? null : view);
  }

  getModifierState(key) {
    const k = String(key);
    if (k === 'Alt') return Boolean(this.altKey);
    if (k === 'Control') return Boolean(this.ctrlKey);
    if (k === 'Meta') return Boolean(this.metaKey);
    if (k === 'Shift') return Boolean(this.shiftKey);
    return false;
  }
}

export class VMouseEvent extends VUIEvent {
  constructor(type, init) {
    const options = readEventInit(init);
    const givenClientX = providedNumber(options, 'clientX');
    const givenClientY = providedNumber(options, 'clientY');
    const givenPageX = providedNumber(options, 'pageX');
    const givenPageY = providedNumber(options, 'pageY');
    const givenX = providedNumber(options, 'x');
    const givenY = providedNumber(options, 'y');
    const givenScreenX = providedNumber(options, 'screenX');
    const givenScreenY = providedNumber(options, 'screenY');
    const givenOffsetX = providedNumber(options, 'offsetX');
    const givenOffsetY = providedNumber(options, 'offsetY');
    const givenMovementX = providedNumber(options, 'movementX');
    const givenMovementY = providedNumber(options, 'movementY');
    const clientX = firstNumber(givenClientX, givenPageX, givenX);
    const clientY = firstNumber(givenClientY, givenPageY, givenY);
    const pageX = firstNumber(givenPageX, givenClientX, givenX);
    const pageY = firstNumber(givenPageY, givenClientY, givenY);
    const x = firstNumber(givenX, clientX);
    const y = firstNumber(givenY, clientY);
    const button = providedInteger(options, 'button');
    const buttons = providedInteger(options, 'buttons');
    const relatedTarget = options.relatedTarget;
    const ctrlKey = options.ctrlKey;
    const shiftKey = options.shiftKey;
    const altKey = options.altKey;
    const metaKey = options.metaKey;
    super(type, options);
    defineReadOnlyField(this, 'screenX', firstNumber(givenScreenX, clientX));
    defineReadOnlyField(this, 'screenY', firstNumber(givenScreenY, clientY));
    defineReadOnlyField(this, 'clientX', clientX);
    defineReadOnlyField(this, 'clientY', clientY);
    defineReadOnlyField(this, 'x', x);
    defineReadOnlyField(this, 'y', y);
    defineReadOnlyField(this, 'pageX', pageX);
    defineReadOnlyField(this, 'pageY', pageY);
    defineReadOnlyField(this, 'offsetX', givenOffsetX === undefined ? 0 : givenOffsetX);
    defineReadOnlyField(this, 'offsetY', givenOffsetY === undefined ? 0 : givenOffsetY);
    defineReadOnlyField(this, 'movementX', givenMovementX === undefined ? 0 : givenMovementX);
    defineReadOnlyField(this, 'movementY', givenMovementY === undefined ? 0 : givenMovementY);
    defineReadOnlyField(this, 'ctrlKey', Boolean(ctrlKey));
    defineReadOnlyField(this, 'shiftKey', Boolean(shiftKey));
    defineReadOnlyField(this, 'altKey', Boolean(altKey));
    defineReadOnlyField(this, 'metaKey', Boolean(metaKey));
    defineReadOnlyField(this, 'button', button === undefined ? 0 : button);
    defineReadOnlyField(this, 'buttons', buttons === undefined ? 0 : buttons);
    defineReadOnlyField(this, 'relatedTarget', relatedTarget === undefined ? null : relatedTarget);
  }
}

export class VWheelEvent extends VMouseEvent {
  constructor(type, init) {
    const options = readEventInit(init);
    const deltaX = providedNumber(options, 'deltaX');
    const deltaY = providedNumber(options, 'deltaY');
    const deltaZ = providedNumber(options, 'deltaZ');
    const deltaMode = providedInteger(options, 'deltaMode');
    super(type, options);
    defineReadOnlyField(this, 'deltaX', deltaX === undefined ? 0 : deltaX);
    defineReadOnlyField(this, 'deltaY', deltaY === undefined ? 0 : deltaY);
    defineReadOnlyField(this, 'deltaZ', deltaZ === undefined ? 0 : deltaZ);
    defineReadOnlyField(this, 'deltaMode', deltaMode === undefined ? 0 : deltaMode);
  }
}

Object.defineProperties(VWheelEvent, {
  DOM_DELTA_PIXEL: { value: 0 },
  DOM_DELTA_LINE: { value: 1 },
  DOM_DELTA_PAGE: { value: 2 },
});
Object.defineProperties(VWheelEvent.prototype, {
  DOM_DELTA_PIXEL: { value: 0 },
  DOM_DELTA_LINE: { value: 1 },
  DOM_DELTA_PAGE: { value: 2 },
});

export class VKeyboardEvent extends VUIEvent {
  constructor(type, init) {
    const options = readEventInit(init);
    const keyValue = options.key;
    const codeValue = options.code;
    const key = keyValue === undefined ? '' : String(keyValue);
    const code = codeValue === undefined ? '' : String(codeValue);
    const location = providedInteger(options, 'location');
    const repeat = options.repeat;
    const isComposing = options.isComposing;
    const ctrlKey = options.ctrlKey;
    const shiftKey = options.shiftKey;
    const altKey = options.altKey;
    const metaKey = options.metaKey;
    const givenKeyCode = providedInteger(options, 'keyCode');
    const givenWhich = providedInteger(options, 'which');
    const givenCharCode = providedInteger(options, 'charCode');
    const derivedKeyCode = keyCodeForCode(code) || keyCodeForKey(key);
    const keyCode = firstNumber(givenKeyCode, givenWhich, derivedKeyCode);
    const which = firstNumber(givenWhich, givenKeyCode, derivedKeyCode);
    const charCode = givenCharCode !== undefined
      ? givenCharCode
      : (key.length === 1 ? key.charCodeAt(0) : (key === 'Enter' ? 13 : 0));
    super(type, options);
    defineReadOnlyField(this, 'key', key);
    defineReadOnlyField(this, 'code', code);
    defineReadOnlyField(this, 'location', location === undefined ? 0 : location);
    defineReadOnlyField(this, 'ctrlKey', Boolean(ctrlKey));
    defineReadOnlyField(this, 'shiftKey', Boolean(shiftKey));
    defineReadOnlyField(this, 'altKey', Boolean(altKey));
    defineReadOnlyField(this, 'metaKey', Boolean(metaKey));
    defineReadOnlyField(this, 'repeat', Boolean(repeat));
    defineReadOnlyField(this, 'isComposing', Boolean(isComposing));
    defineReadOnlyField(this, 'keyCode', keyCode);
    defineReadOnlyField(this, 'which', which);
    defineReadOnlyField(this, 'charCode', charCode);
  }
}

export class VPointerEvent extends VMouseEvent {
  constructor(type, init) {
    const options = readEventInit(init);
    const buttons = providedInteger(options, 'buttons');
    const pressure = providedNumber(options, 'pressure');
    const pointerId = providedInteger(options, 'pointerId');
    const width = providedNumber(options, 'width');
    const height = providedNumber(options, 'height');
    const tangentialPressure = providedNumber(options, 'tangentialPressure');
    const tiltX = providedNumber(options, 'tiltX');
    const tiltY = providedNumber(options, 'tiltY');
    const twist = providedNumber(options, 'twist');
    const altitudeAngle = providedNumber(options, 'altitudeAngle');
    const azimuthAngle = providedNumber(options, 'azimuthAngle');
    const pointerTypeValue = options.pointerType;
    const isPrimaryValue = options.isPrimary;
    super(type, options);
    defineReadOnlyField(this, 'pointerId', pointerId === undefined ? 1 : pointerId);
    defineReadOnlyField(this, 'width', width === undefined ? 1 : width);
    defineReadOnlyField(this, 'height', height === undefined ? 1 : height);
    defineReadOnlyField(
      this,
      'pressure',
      pressure === undefined ? ((buttons === undefined ? 0 : buttons) > 0 ? 0.5 : 0) : pressure,
    );
    defineReadOnlyField(this, 'tangentialPressure', tangentialPressure === undefined ? 0 : tangentialPressure);
    defineReadOnlyField(this, 'tiltX', tiltX === undefined ? 0 : tiltX);
    defineReadOnlyField(this, 'tiltY', tiltY === undefined ? 0 : tiltY);
    defineReadOnlyField(this, 'twist', twist === undefined ? 0 : twist);
    defineReadOnlyField(this, 'altitudeAngle', altitudeAngle === undefined ? Math.PI / 2 : altitudeAngle);
    defineReadOnlyField(this, 'azimuthAngle', azimuthAngle === undefined ? 0 : azimuthAngle);
    defineReadOnlyField(this, 'pointerType', pointerTypeValue === undefined ? 'mouse' : String(pointerTypeValue));
    defineReadOnlyField(this, 'isPrimary', isPrimaryValue === undefined ? true : Boolean(isPrimaryValue));
  }

  getCoalescedEvents() {
    return [];
  }

  getPredictedEvents() {
    return [];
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
