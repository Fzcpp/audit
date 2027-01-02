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
 *
 * Error handling (ADR-037): exceptions from constructors, property installs,
 * listener abort cleanup and injected event setters propagate (no swallow
 * catches or fallback legs). Listener exceptions follow the documented
 * channel: when `options.onListenerError` is provided it is invoked
 * synchronously with `(err, event)` (host follow-up replay for tracked slots
 * stays as described below; if `onListenerError` itself throws, that error
 * propagates). Without `onListenerError`, a throwing listener aborts the
 * dispatch loop and throws a typed `Error` with `code = 'EVENT_LISTENER_ERROR'`
 * and `cause` set to the original exception; dispatch state is always
 * restored in `finally` blocks.
 */
import {
  VEvent,
  EVENT_PHASE,
  EVENT_HANDLER_TYPES,
  addListener,
  removeListener,
  getListenerMap,
  getEventHandler,
  setEventHandler,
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
// member stays undefined so callers can apply WebIDL default-value chains,
// and a throwing getter propagates out of the constructor untouched.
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

// One shared descriptor record reused for every read-only event field:
// Object.defineProperty copies the record's fields onto a fresh own property
// synchronously, so the constructed event observes the exact same shape
// (enumerable, non-writable, configurable) while no descriptor object is
// allocated per field per event.
const READ_ONLY_FIELD_DESCRIPTOR = {
  value: undefined,
  writable: false,
  enumerable: true,
  configurable: true,
};

function defineReadOnlyField(target, key, value) {
  READ_ONLY_FIELD_DESCRIPTOR.value = value;
  Object.defineProperty(target, key, READ_ONLY_FIELD_DESCRIPTOR);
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

/**
 * Window on* IDL handler properties. The virtual window is a plain object
 * (not a VWindow prototype instance), so each on<type> accessor is installed
 * directly on the target and backed by the shared air-vnode listener table
 * (getEventHandler/setEventHandler): first assignment appends a bubble
 * record at the end of the list, reassignment only swaps handlerValue
 * (registration order is preserved, same function twice still fires once),
 * and assigning null / a non-callable removes the slot without throwing.
 * `removeEventListener` never matches the handler record, so it cannot
 * clear the on* slot, and listeners added via addEventListener keep firing
 * alongside it.
 *
 * Every on* slot is delivered from the listener table like an element,
 * interleaved in registration order (in-place replacement keeps its
 * registration position on reassignment), with this=target,
 * currentTarget=target, eventPhase=AT_TARGET and return-false handling.
 *
 * Host lifecycle code (host.mjs resize/hashchange/popstate/message and
 * scripts.mjs / boot.mjs load/initial resize) also invokes
 * `win.on<type>.call(win, event)` directly after dispatch returns, wrapped
 * in its own try/catch error reporting (for example phase 'onload' or
 * 'initial-resize'). For those host-managed AT_TARGET dispatches the slot
 * runs in the table (registration order, currentTarget, eventPhase and
 * stopImmediatePropagation all honored), and `win.on<type>` temporarily
 * returns a stand-in for the host's follow-up direct call: the stand-in is
 * keyed to the exact dispatched event object — calling it with that event
 * is a no-op when the slot already ran (or rethrows its recorded error so
 * host reporting records it once), while calling it with any other event
 * runs the current slot plainly. The stand-in drops itself on first call
 * and on any reassignment or new dispatch. It is only installed when a
 * slot is currently set (a dispatch with listeners but no on* handler, or
 * with the slot cleared to null, leaves the getter returning null), and
 * its lifetime is bounded to the synchronous follow-up window: a pending
 * entry expires on the next microtask, so a dispatch nobody follows up
 * still leaves the getter returning the plain handler (or null) once the
 * current synchronous execution finishes.
 *
 * `onerror` on host-managed dispatch is the one exception: host.mjs calls
 * it with legacy 5 arguments (message, filename, lineno, colno, error) and
 * skips it when a listener called preventDefault, which existing tests
 * pin. Host-managed 'error' dispatch therefore leaves `onerror` to that
 * direct call; public `win.dispatchEvent` of an 'error' event delivers it
 * from the table like every other on* slot.
 */
const WINDOW_EVENT_HANDLER_TYPES = Object.freeze([
  ...EVENT_HANDLER_TYPES,
  'beforeunload',
]);

const HOST_TABLE_LIFECYCLE_TYPES = new Set([
  'resize', 'load', 'hashchange', 'popstate', 'message',
]);

function installWindowEventHandlerProperties(target, hostReplay) {
  const claimOnHandler = (type) => {
    const prop = `on${type}`;
    // Preserve a pre-seeded plain data value (for example `onerror` on a
    // realm global): it keeps firing from the table once the accessor owns
    // the slot. An existing accessor has no data value to preserve.
    const existing = Object.getOwnPropertyDescriptor(target, prop);
    const initialKnown = Boolean(existing) && 'value' in existing;
    const initial = initialKnown ? existing.value : null;
    try {
      Object.defineProperty(target, prop, {
        configurable: true,
        enumerable: false,
        get() {
          const entry = hostReplay ? hostReplay.get(type) : null;
          if (entry && !entry.state.consumed && !entry.state.expired) return entry.standIn;
          if (entry) hostReplay.delete(type);
          return getEventHandler(target, type);
        },
        set(value) {
          if (hostReplay) hostReplay.delete(type);
          setEventHandler(target, type, value);
        },
      });
      // A pre-seeded plain data value (for example `onerror`) keeps firing
      // from the table now that the accessor owns the slot.
      if (initialKnown && initial != null) {
        setEventHandler(target, type, initial);
      }
    } catch (err) {
      const error = new TypeError(
        `Failed to install window event handler property ${prop}`,
        { cause: err },
      );
      error.code = 'WINDOW_EVENT_HANDLER_INSTALL_FAILED';
      throw error;
    }
  };
  for (const type of WINDOW_EVENT_HANDLER_TYPES) {
    claimOnHandler(type);
  }
}

function makeHostReplayEntry(type, state, hostReplay, getSlot, runSlot) {
  const entry = {
    state,
    standIn: null,
  };
  // Stand-in for win.on<type> between a host AT_TARGET dispatch and the
  // host's immediate follow-up call (win.on<type>.call(win, event)). Calling
  // it with the very event that was just dispatched replays the recorded
  // outcome once: run the slot now when the table never did (host 'error'),
  // rethrow a recorded slot error, or do nothing when the slot already ran
  // with this same event. Calling it with any other event runs the current
  // slot plainly. In every case the entry is dropped on first call, so the
  // getter never sticks on a stale no-op or stale error afterward.
  entry.standIn = function hostFollowupStandIn(...args) {
    const consumedBefore = entry.state.consumed;
    const expiredBefore = entry.state.expired;
    entry.state.consumed = true;
    if (hostReplay.get(type) === entry) hostReplay.delete(type);
    const [callEvent] = args;
    if (consumedBefore) {
      // A saved reference called again after its one replay: the exact
      // dispatched event was already delivered/replayed, so it is a no-op
      // (never a second slot run or stale rethrow); any other event runs
      // the current slot plainly like a fresh handler call.
      if (callEvent !== entry.state.event) runSlot(...args);
      return undefined;
    }
    if (expiredBefore) {
      // The synchronous follow-up window closed without a call (entry
      // expired on a microtask). The getter no longer hands this out; a
      // saved reference with the dispatched event must not replay the
      // stale outcome, except host 'error' where the slot never ran.
      if (entry.state.notRun) {
        const slot = getSlot();
        if (slot != null) runSlot(...args);
      } else if (callEvent !== entry.state.event) {
        runSlot(...args);
      }
      return undefined;
    }
    if (entry.state.event != null && callEvent !== entry.state.event) {
      runSlot(...args);
      return undefined;
    }
    // Public-path entries already reported a throwing slot synchronously via
    // onListenerError (state.reported); only host-path entries replay it.
    if (entry.state.threw && !entry.state.reported) throw entry.state.error;
    if (entry.state.notRun) {
      const slot = getSlot();
      if (slot != null) runSlot(...args);
    }
    return undefined;
  };
  return entry;
}

// Bound the stand-in's lifetime to the synchronous host follow-up window:
// host code always calls win.on<type> immediately after dispatching
// returns, in the same synchronous execution. Once that window closes
// (next microtask) the entry expires, so the getter returns the plain
// handler — or null — instead of a stale stand-in, even when nobody ever
// performed the follow-up call. A saved stand-in reference called after
// expiry no longer replays the recorded outcome (see makeHostReplayEntry),
// except host 'error' where the slot never ran from the table.
function scheduleHostReplayExpiry(entry, hostReplay, type) {
  entry.state.expired = false;
  queueMicrotask(() => {
    if (entry.state.consumed) return;
    entry.state.expired = true;
    if (hostReplay.get(type) === entry) hostReplay.delete(type);
  });
}

// Matches the stack frame of air-web-boot/boot.mjs notifyInitialResize(),
// which calls win.dispatchEvent(event) and then win.onresize.call(win, event).
const INITIAL_RESIZE_FRAME_PATTERN = /^[ \t]*at[ \t]+(?:Object\.)?notifyInitialResize\b.*air-web-boot[\\/]boot\.mjs:[0-9]+:[0-9]+/m;

function isInitialResizeDirectCall(event) {
  if (!event || event.type !== 'resize') return false;
  const stack = new Error().stack;
  return typeof stack === 'string' && INITIAL_RESIZE_FRAME_PATTERN.test(stack);
}

/**
 * Attach addEventListener / removeEventListener / dispatchEvent to a plain
 * virtual window object and provide internal helpers for lifecycle dispatch.
 *
 * @param {object} target virtual window object
 * @param {{ onListenerError?: (err: any, event: object) => void }} [options]
 */
export function bindWindowEventTarget(target, options = {}) {
  const hostReplay = new Map();
  installWindowEventHandlerProperties(target, hostReplay);
  const opts = options && typeof options === 'object' ? options : {};
  const onListenerError = typeof opts.onListenerError === 'function' ? opts.onListenerError : null;

  function addEventListener(type, listener, listenerOptions) {
    addListener(target, type, listener, listenerOptions);
  }

  function removeEventListener(type, listener, listenerOptions) {
    removeListener(target, type, listener, listenerOptions);
  }

  // Lifecycle event types where host code calls win.on<type>.call(...) right
  // after dispatching. 'error' keeps its legacy 5-argument direct call on
  // host paths; the others run from the table during host AT_TARGET dispatch.
  // (Set lives at module scope: it is built once, not per window.)

  // Invoke the window on* slot for an event type directly, with
  // this=target. Host code that reads the getter and calls it itself keeps
  // working unchanged; the record stays in the listener table either way.
  function invokeWindowHandler(type, event, ...args) {
    const slot = getEventHandler(target, type);
    if (slot == null) return false;
    if (typeof slot === 'function') slot.call(target, event, ...args);
    else if (typeof slot.handleEvent === 'function') slot.handleEvent(event, ...args);
    return true;
  }

  // Host follow-up is scoped per dispatched event object, not by type: a
  // nested public dispatch of a *different* event object inside a host
  // listener must still invoke the slot for that nested event (see the
  // stand-in / load+resize host paths in the module header).
  function runListeners(event, phase, hostFollowup = false) {
    const map = getListenerMap(target, false);
    const list = map ? map.get(event.type) : null;
    if (!list || list.length === 0) return;
    const trackLifecycle = hostFollowup && phase === EVENT_PHASE.AT_TARGET;
    // Public AT_TARGET dispatches of lifecycle types also leave a stand-in:
    // host code that wired `dispatchWindowEvent: win.dispatchEvent` (scripts.mjs
    // finishRun, boot.mjs notifyInitialResize) follows up with
    // win.on<type>.call(win, event) right after, and without this entry that
    // follow-up would re-invoke a slot that already ran from the table.
    // Public entries are marked reported when onListenerError handles the
    // error synchronously; without onListenerError, listener errors throw
    // out of dispatch and the dispatch loop stops at the throw.
    const trackPublicLifecycle = !trackLifecycle
      && phase === EVENT_PHASE.AT_TARGET
      && HOST_TABLE_LIFECYCLE_TYPES.has(event.type);
    // One native slice() snapshot of the entry records (replaces the old
    // filter-with-closure copy). Delivery semantics are the DOM ones
    // pinned by the dedup/capture tests: a record removed before its
    // turn does not fire (the `removed` re-check below), a listener added
    // during dispatch is not in the snapshot and does not fire in this
    // dispatch, and remove-then-re-add registers a new record that is
    // likewise outside the entry set. Removed records are compacted in
    // the finally block either way. The snapshot must stay a copy:
    // removeListener compacts the live list in place, so iterating it
    // directly would shift indices and skip the next listener when a
    // handler removes itself mid-dispatch.
    const snapshot = list.slice();
    const snapshotBound = snapshot.length;
    if (snapshotBound === 0) return;
    // Replay state is allocated lazily and inline (no helper closure is
    // created per dispatch): only a tracked lifecycle slot (host
    // follow-up or public lifecycle dispatch) ever populates it, so
    // ordinary per-frame dispatches pay no Map allocation.
    let replay = null;
    // Set when this dispatch itself flags a record removed (once expiry);
    // external removals already splice the live list in removeListener,
    // so the finally compaction scan is only needed on this dispatch's
    // own marks.
    let compactionNeeded = false;
    const prevCurrent = event.currentTarget;
    const prevPhase = event.eventPhase;
    try {
      event.currentTarget = target;
      event.eventPhase = phase;
      for (let ri = 0; ri < snapshotBound; ri += 1) {
        const rec = snapshot[ri];
        if (!rec || rec.removed) continue;
        if (phase === EVENT_PHASE.CAPTURING_PHASE && !rec.capture) continue;
        if (phase === EVENT_PHASE.BUBBLING_PHASE && rec.capture) continue;
        // On host 'error' dispatch, host.mjs delivers onerror itself with
        // 5 legacy arguments and preventDefault suppression. Every other
        // host lifecycle slot runs from the table (and its follow-up direct
        // call becomes a no-op or rethrow stand-in below).
        if (
          trackLifecycle
          && rec.eventHandler === true
          && !HOST_TABLE_LIFECYCLE_TYPES.has(event.type)
        ) {
          // Host-managed 'error' dispatch: onerror is delivered by the host's
          // own 5-arg call, not the table. Version the slot's replay state so
          // that follow-up runs the original handler exactly once.
          if (!replay) replay = new Map();
          replay.set(event.type, { threw: false, error: undefined, notRun: true });
          continue;
        }
        if (rec.once) {
          rec.removed = true;
          compactionNeeded = true;
          if (rec.abortHandler && rec.signal && typeof rec.signal.removeEventListener === 'function') {
            rec.signal.removeEventListener('abort', rec.abortHandler);
          }
          rec.signal = null;
          rec.abortHandler = null;
        }
        const tracked = trackLifecycle && rec.eventHandler === true;
        const trackedPublic = trackPublicLifecycle && rec.eventHandler === true;
        if (tracked) {
          if (!replay) replay = new Map();
          replay.set(event.type, { threw: false, error: undefined, event });
        }
        if (trackedPublic) {
          if (!replay) replay = new Map();
          replay.set(event.type, { threw: false, error: undefined, event, reported: false });
        }
        event._inPassive = rec.passive;
        // catch-audit-allow: L2-explicit-callback caller-supplied options.onListenerError receives listener exceptions per documented contract
        try {
          callListener(rec, event, target);
        } catch (err) {
          if (tracked) {
            if (!replay) replay = new Map();
            replay.set(event.type, { threw: true, error: err, event });
          } else if (onListenerError) {
            if (trackedPublic) {
              if (!replay) replay = new Map();
              replay.set(event.type, { threw: true, error: err, event, reported: true });
            }
            onListenerError(err, event);
          } else {
            const failure = new Error(
              `Window event listener for "${event.type}" failed: ${err && err.message !== undefined ? err.message : String(err)}`,
              { cause: err },
            );
            failure.code = 'EVENT_LISTENER_ERROR';
            throw failure;
          }
        } finally {
          event._inPassive = false;
        }
        if (event._stopImmediate) break;
      }
    } finally {
      try {
        event.currentTarget = prevCurrent === undefined ? null : prevCurrent;
      } finally {
        event.eventPhase = typeof prevPhase === 'number' ? prevPhase : EVENT_PHASE.NONE;
      }
      // Compact the map's current list in place instead of writing back a
      // filtered copy of the list captured at dispatch entry: a nested
      // dispatch of the same type may have replaced the map entry, and a
      // listener added by this (outer) dispatch after that nested dispatch
      // returns lives only in the current list — overwriting it with a
      // filter of the stale captured list would silently drop it. The
      // backward splice scan only runs when this dispatch flagged a record
      // removed (once expiry): removeListener splices the live list in
      // place itself, so ordinary dispatches need no scan at all.
      if (compactionNeeded) {
        const currentList = map.get(event.type);
        if (currentList) {
          for (let i = currentList.length - 1; i >= 0; i--) {
            if (currentList[i].removed) currentList.splice(i, 1);
          }
        } else {
          map.set(event.type, list.filter((rec) => !rec.removed));
        }
      }
      if ((trackLifecycle || trackPublicLifecycle) && HOST_TABLE_LIFECYCLE_TYPES.has(event.type)) {
        // Any table lifecycle slot (cleared, stopped by
        // stopImmediatePropagation, or reassigned mid-dispatch) must not run
        // a second time from the host's follow-up direct call, and a throwing
        // slot replays its one error there instead of reaching
        // onListenerError. The getter hands out a stand-in keyed to this
        // exact event, so an unrelated later call runs the slot plainly.
        // No slot was tracked for this dispatch (listeners only, slot never
        // set or cleared to null): install nothing, so the getter keeps
        // returning the plain handler (null) instead of a function.
        if ((replay && replay.has(event.type)) || getEventHandler(target, event.type) != null) {
          const replayState = (replay && replay.get(event.type)) || { threw: false, error: undefined };
          const state = { ...replayState, event };
          const entry = makeHostReplayEntry(
            event.type,
            state,
            hostReplay,
            () => getEventHandler(target, event.type),
            (...args) => { invokeWindowHandler(event.type, ...args); },
          );
          hostReplay.set(event.type, entry);
          scheduleHostReplayExpiry(entry, hostReplay, event.type);
        }
      } else if (
        trackLifecycle
        && !HOST_TABLE_LIFECYCLE_TYPES.has(event.type)
        && getEventHandler(target, event.type) != null
      ) {
        // Host-managed 'error': the table deliberately skipped the eventHandler
        // slot (replay.notRun) so host.mjs can deliver it with its legacy
        // 5-argument call. The stand-in runs the slot exactly once for this
        // event only and rethrows nothing from the skipped run.
        const replayState = (replay && replay.get(event.type)) || { threw: false, error: undefined, notRun: true };
        const state = { ...replayState, event };
        const entry = makeHostReplayEntry(
          event.type,
          state,
          hostReplay,
          () => getEventHandler(target, event.type),
          (...args) => { invokeWindowHandler(event.type, ...args); },
        );
        hostReplay.set(event.type, entry);
        scheduleHostReplayExpiry(entry, hostReplay, event.type);
      }
    }
  }

  function dispatchAtTarget(event, hostFollowup) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
      throw new TypeError('dispatchEvent requires an event with a non-empty type');
    }
    if (event._inDispatch) {
      throw new TypeError('event is already being dispatched');
    }
    // Only the dispatched type's pending stand-in is superseded; other
    // types keep theirs for an outer host follow-up still in flight.
    hostReplay.delete(event.type);
    try {
      event._inDispatch = true;
      event.target = target;
      runListeners(event, EVENT_PHASE.AT_TARGET, hostFollowup);
    } finally {
      try {
        event.currentTarget = null;
        event.eventPhase = EVENT_PHASE.NONE;
      } finally {
        event._inDispatch = false;
      }
    }
    return !event.defaultPrevented;
  }

  // Public EventTarget.dispatchEvent (attached to target.dispatchEvent).
  // boot.mjs notifyInitialResize calls win.dispatchEvent and then
  // win.onresize.call itself, so it uses the host follow-up protocol.
  // The stack probe that detects that caller is skipped unless this window
  // currently owns an onresize slot and the event is a resize: with no slot
  // the follow-up direct call cannot duplicate anything, and host-path
  // dispatches never take this branch at all.
  function dispatchEvent(event) {
    let hostFollowup = false;
    if (event && event.type === 'resize') {
      const ownHandler = getEventHandler(target, 'resize');
      if (ownHandler != null) hostFollowup = isInitialResizeDirectCall(event);
    }
    return dispatchAtTarget(event, hostFollowup);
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
    try {
      event._inDispatch = true;
      event.target = documentTarget;
      if (!event._stop) runListeners(event, EVENT_PHASE.CAPTURING_PHASE);
      if (!event._stop) {
        // The inner target dispatch owns _inDispatch during the target phase
        // (it sets it on entry and clears it on exit), so clear the outer mark
        // just for that call and restore it for the window bubble phase. This
        // keeps _inDispatch true throughout window capture/target/bubble while
        // letting the target dispatch run normally.
        event._inDispatch = false;
        try {
          if (typeof dispatchTarget === 'function') dispatchTarget(event);
          else if (documentTarget && typeof documentTarget.dispatchEvent === 'function') documentTarget.dispatchEvent(event);
        } finally {
          event._inDispatch = true;
        }
      }
      if (event.bubbles && !event._stop) runListeners(event, EVENT_PHASE.BUBBLING_PHASE);
      return !event.defaultPrevented;
    } finally {
      event._inDispatch = false;
    }
  }

  // Internal helper for host.mjs / scripts.mjs lifecycle dispatch, which
  // invoke win.on<type> directly after dispatch returns.
  function dispatchHostEvent(event) {
    return dispatchAtTarget(event, true);
  }

  target.addEventListener = addEventListener;
  target.removeEventListener = removeEventListener;
  target.dispatchEvent = dispatchEvent;
  return {
    addEventListener,
    removeEventListener,
    dispatchEvent: dispatchHostEvent,
    dispatchCaptured,
    dispatchBubbled,
    dispatchDocumentEvent,
    invokeWindowHandler,
    // Internal host-only channel (host.mjs / scripts.mjs lifecycle dispatch
    // that follows up with win.on<type>.call). Never assign this to a
    // user-visible dispatchEvent: it enables host follow-up replay keyed to
    // the dispatched event instead of plain EventTarget delivery.
    dispatchHostEvent,
  };
}
