/**
 * air-web-boot: original game page bootstrap on VirtualDocument + air-webhost.
 *
 * `createAirGameBoot({ env, host?, baseUrl, fetchBytes?, fetchText?, shaperWasmBytes?, viewport?, options? })`
 * returns a boot handle with async `init()` / `start()`, synchronous idempotent `dispose()`,
 * and frame orchestration `render(timestamp)` / `frame(timestamp)`.
 *
 * Virtual clock / animation tick (M640): one boot-level clock (`platform.mjs`
 * `createBootClock`) owns the tick instant shared by game rAF drains, webhost
 * timers (`performance.now()`), the assembly frame timestamp, the canvas2d
 * present step and the input bridge. Default mode is live: `now()` passes the
 * injected source chain through (`options.clock` -> `options.now` -> `deps.now`
 * -> host -> env performance) exactly as before, while `tick()` additionally
 * records the instant and clamps rewinding candidates. Any finite caller
 * `render(ts)` (including negative values, matching the pre-M640
 * pass-through) is honored verbatim as the tick candidate. `options.virtualTime`
 * (number seed or `true`) pins the clock so screenshot/present harnesses can
 * scrub deterministically: `boot.setVirtualTime(ts)` is the only
 * backwards-moving API (in live mode it fails closed instead of
 * half-scrubbing pass-through reads) and `boot.now()` / `boot.getVirtualTime()`
 * read the pinned instant (unseeded `virtualTime: true` pins on its first
 * read and virtual `options.virtualTime` also pins webhost `performance.now`
 * even when `options.clock` is set). In virtual dom-ui mode any changed tick instant
 * (forward advance or deliberate rewind scrub) marks the root STYLE dirty
 * before the assembly frame so time-based styling re-resolves at the new
 * instant instead of hitting the runtime clean shortcut; identical-instant
 * idle frames and live mode are unchanged. Diagnostics expose `clock`
 * stats; `dispose()` disposes the clock and the frame queue (post-dispose
 * registrations fail closed, `boot.now()` keeps reporting the instant
 * frozen at dispose in both modes). A failed `init()` on a non-disposed boot
 * releases its clock and queue so `boot.now()` never stays frozen (M680 C3).
 * Reentrant `render()` during an active frame fails closed with
 * `{ rendered: false, reason: 'render-in-progress' }` (or throws when
 * `throwOnFrameError` is true), and `dispose()` during a frame's rAF or present
 * hook stops that frame cleanly (`reason: 'disposed'`) without touching torn
 * down handles (M680 D3).
 *
 * Phase timing (M966): every frame result (`boot.lastFrame`, `getDiagnostics().lastFrame`)
 * carries finite non-negative `layoutMs` (`0` when `layoutRan === false`, measured around
 * the layout pass on `nowMs()`), `layoutRan`, `styleMs`, `frameMs`, plus `buildMs` /
 * `uploadMs` / `drawMs` passthrough from the assembly result (null when unmeasured).
 * `timing` summaries (on `lastFrame.timing`, `boot.timing`, `getDiagnostics().timing`,
 * `getDiagnostics().assembly.stats.timing`, `getDiagnostics().assembly.diagnostics.timing`,
 * and published `__audit` snapshots) keep `bootPrewarmMs`/`mountMs`/`firstFrameMs` and add
 * `bootTotalMs` (raw wall monotonic ms from boot start to first presented frame, measured
 * via `rawNowMs()` in live mode and the raw clock source chain in virtual mode; `bootMs` is
 * its alias), `layoutFirstMs` (first layout pass on `nowMs()`), and the latest frame's
 * phase split. Previously `lastFrame` was the raw boot result without top-level timing
 * fields, while `assembly` `lastFrame.layoutMs` came from the runtime timer (null on
 * clean/render-only frames) rather than renderer timers.
 *
 * Boot sequence (`init()`):
 *   1. Resolve the host platform (`options.host` or air-platform BrowserHost over `env`).
 *   2. Fetch the game HTML from `baseUrl` (or use `options.html`) and build the live
 *      VirtualDocument with air-vnode `buildDocumentFromHtml`.
 *   3. Attach the air-canvas-host 2D/WebGL2 canvas backend to the document (`doc.setCanvasBackend`)
 *      so game scripts calling `canvas.getContext('2d')` receive host-canvas backed contexts and
 *      `canvas.getContext('webgl2')` receives the shared WebGL2 context (passthrough).
 *   4. Attach the layout feedback provider (`doc._layoutProvider`) backed by AIR1 runtime layout
 *      boxes once the assembly lays out (viewport root fallback before that).
 *   5. Create air-webhost `createAirWebHost({ doc, env, platform, viewport, baseUrl })` so the
 *      game sees virtual window/document globals, timers, location/history and DOM events.
 *   6. Prefetch the initial document's external `<link rel="stylesheet">` texts with the injected
 *      loader before game scripts run (browser parity: pending stylesheets block scripts and the
 *      initial layout needs the page CSS). The cache is keyed by resolved URL; scripts still run
 *      before the final CSS list is collected so script-added/mutated styles participate.
 *   7. Run scripts through webhost `runScripts`: classic inline/external scripts in document
 *      order, then deferred module scripts, then DOMContentLoaded on the document and load on
 *      the window. External scripts are fetched relative to the document base with the injected
 *      loader. Script failures are recorded; by default (`scriptErrors: 'throw'`) init fails
 *      closed with SCRIPT_LOAD_FAILED / SCRIPT_ERROR (`allowScriptErrors: true` / `'record'`
 *      keeps the boot alive with errors recorded).
 *   7b. Collect `<style>` texts and `<link rel="stylesheet">` sheets in document order after
 *      scripts (reusing the prefetched texts for unchanged external URLs, fetching new ones) and
 *      feed the combined list to the assembly.
 *   8. Resolve the pipeline mode: explicit `options.mode` (`dom-ui`, `canvas2d`, `webgl2-3d`)
 *      or `'auto'` detection from the canvas backend (webgl2 passthrough -> webgl2-3d, any
 *      canvas / 2D context -> canvas2d, otherwise dom-ui).
 *   9. Create the air-input bridge over `doc` connected to `platform.onInput` (hit testing via
 *      the layout feedback provider).
 *  10. Create the AIR1 runtime assembly (`createAir1RuntimeAssembly`) for the page DOM UI using
 *      the live document's serialized HTML (script mutations included, `<style>` elements
 *      removed because their texts are passed in order via `cssTexts`), plus fonts/shaper and a
 *      composite hook (M737: forwards to a boot-owned default air-composite pipeline when no user
 *      composite is set, so BACKDROP_BLUR items are consumed instead of dropped; an explicit
 *      `options.composite` still wins verbatim). Font/image/layout options (`fontFaces`, `fontFamilies`, `fontBytes`,
 *      `fontFamily`, `images`, `decodeImage`, `layoutOptions`, ...) are validated
 *      by the factory and forwarded verbatim; M897 also forwards the animation
 *      sampling channel (`options.animationStartMs`, `options.keyframesOf`,
 *      `options.getKeyframes`) so a host-pinned clock origin / explicit keyframes
 *      provider reaches the runtime (absent both, the resolver registry fed from
 *      compiled CSS text samples game `@keyframes` on the boot path).
 *      `resourceMap` caller entries seed the live
 *      boot resource map passed on as `options.resourceMap` (see the image/SVG wiring below).
 *      Explicit host options (`contextAttributes`, `canvas`, `gl`) are validated and forwarded
 *      to host creation. For `canvas2d` also create the air-canvas-host texture presenter.
 *  10b. Optional WebAudio shim: `options.audio` / `options.installAudio` (boolean or shim options
 *      object, `false`/`enabled:false` opts out) creates `air-audio` `createAudioShim()` and
 *      installs its `AudioContext` / `webkitAudioContext` globals on the webhost virtual window
 *      before game scripts run; `dispose()` closes contexts and uninstalls the globals.
 *  14b. Initial layout + resize notification (canvas2d / webgl2-3d, `options.notifyResizeOnInit`
 *      not `false`): run the layout engine once over the assembly document so the layout
 *      feedback provider reports real boxes, then dispatch a `resize` event on the virtual
 *      window (listeners + `onresize`). Scripts that sized their canvas from `clientWidth`
 *      before the assembly existed re-size it to the viewport here; `boot.initialLayout` /
 *      diagnostics `initialLayout` record `{ mode, layoutRan, resizeNotified }`.
 *
 * Pipeline modes (frame ordering in `render(timestamp)`):
 *   - dom-ui: drain queued game rAF/timers -> `assembly.renderFrame(timestamp)`. The AIR1
 *     assembly is the UI renderer for the original DOM page (renderer clears to background).
 *   - canvas2d: drain queued game rAF/timers -> presenter upload of the main game canvas
 *     (dirty-version driven) -> `assembly.renderFrame(timestamp)`. Inside the assembly frame the
 *     renderer `drawPlan` is wrapped: when the draw view carries render-plan items, the plan is
 *     split at the leading root (`html`/`body`) element prefix so the root page background is
 *     drawn first, the game canvas texture is presented over it, and the remaining DOM UI items
 *     draw on top (matching the original `<canvas>` child paint order); a root-only plan draws
 *     its root prefix, presents, and skips the empty suffix; without a root prefix the texture
 *     presents right after the clear, before the UI draw. The draw hook is
 *     `options.present(ctx)`, `options.drawGameTexture` via `presenter.draw({ drawFn, ... })`, a
 *     renderer `drawTextureQuad`/`compositeLayer`, or the presenter's built-in GL textured-quad
 *     draw `presenter.draw(presentCtx)` when the presenter exposes built-in draw capability
 *     (`drawBuiltIn`/`drawQuad`/`present`) and a shared GL context exists; without any of these
 *     (no presenter, no GL, not ready, or a custom presenter without built-in draw) the present
 *     step is reported as skipped in frame diagnostics. Renderers without a `drawPlan` method
 *     fall back to presenting inside the wrapped `beginFrame` after the clear.
 *   - webgl2-3d: game and AIR1 share the host WebGL2 context (`getSharedWebGLContext()` /
 *     `canvasBackend` passthrough). The shared native context's texture-source upload methods
 *     (`texImage2D` / `texSubImage2D` / `texImage3D` / `texSubImage3D`) are wrapped so virtual
 *     canvas sources (`VElement`) are swapped for their canvas-backend host backing canvas;
 *     M990: the shared context's `viewport()` is proxied so the game's default-framebuffer
 *     viewport lands in the primary virtual canvas's layout rect (letterbox) inside the
 *     full-viewport native buffer, and the owning canvas's `width`/`height` writes sync the
 *     native backing size; AIR's own passes bypass the proxy;
 *     `start()`/`render()` drive the assembly overlay with `clear: false` injected into
 *     `renderer.beginFrame` (unless `options.clearOnWebGL2: true`), so the game's 3D frame is
 *     preserved under the DOM UI overlay. M810 (M792): the single per-tick game-frame drain
 *     is deferred into the wrapped `drawPlan` split (root prefix -> game pass -> suffix,
 *     the same root-prefix split as canvas2d), so the opaque html/body background no longer
 *     covers the 3D `#stage` canvas; the drain stays once-per-tick (a second drawPlan in
 *     the same tick never re-runs it) and a renderer without `drawPlan` falls back to the
 *     pre-assembly drain position. The boot composite hook also delegates `snapshot(ctx)`
 *     (M810, unblocking the M765 pre-draw segmented backdrop path): an explicit caller
 *     `snapshot()` wins verbatim, otherwise the boot-owned default pipeline snapshots
 *     segment-scoped backdrop items, and segment-less requests return `null` so the runtime
 *     falls back to its classic composite-present pair.
 *
 * Single shared VirtualDocument: game scripts, the webhost, the AIR1 assembly's
 * StyleResolver, layout engine, runtime, render plan, air-input and getComputedStyle all
 * operate on the same `doc` instance (`createAir1RuntimeAssembly({ doc, ... })`; no HTML
 * serialization round-trip and no second document). One dirty channel connects them: DOM
 * mutations enqueue into `doc._enqueueDirty` and are flushed once per tick through
 * `flushLiveDocumentDirty()` (`doc.flushDirtyBatch({ notify: true })`), which synchronously
 * delivers the merged records to the runtime's `doc.onDirtyBatch` subscription
 * (`runtime.handleDirty`). The resolver stamps each resolved StyleRecord directly onto
 * `node.styleRecord` and reads `:hover` / `:focus` / `:active` state from each node's
 * `_pseudo` Set, so air-input hit testing and getComputedStyle resolve nodes directly
 * (the input bridge's style lookup recomputes changed nodes on demand so between-render
 * inline `display:none` / `pointer-events:none` mutations mask hit testing immediately).
 * Layout boxes are answered directly by `node` from the AIR1 runtime's
 * `runtime.getLayoutBox(node)` query, falling back to the per-pass layout result snapshot
 * captured through the same layout engine.
 *
 * Precompiled CSS rules (M1469, opt-in): `options.precompiledRules` (APR1
 * Uint8Array/ArrayBuffer bytes or a decoded `{ version, rules }` table) is
 * forwarded verbatim to `createAir1RuntimeAssembly` as
 * `assemblyOptions.precompiledRules`. `options.precompiledRulesUrl` fetches
 * the APR1 asset through the boot resource loader before assembly creation and
 * forwards the resulting bytes (Response-like results from global `env.fetch`
 * are unwrapped via `arrayBuffer()`); the two options are mutually exclusive. An
 * explicitly requested asset that fails to fetch or yields no bytes fails
 * closed with `AIR_WEB_BOOT_CSS_LOAD_FAILED` (never a silent fallback to
 * compiled CSS text). With neither option the boot path is unchanged (static
 * CSS texts keep going through the assembly's `compileCssTextsToRules` path).
 *
 * Document images and inline SVG resources (M566):
 *   - Right after the live VirtualDocument is built (before scripts run), boot attaches a
 *     document image loader through `doc.setImageLoader(loader)`. The loader resolves relative
 *     `src` values against the live document base URL (`<base href>` aware), reads `data:` URLs
 *     inline, fetches other URLs as bytes through `env.fetch` and decodes through
 *     `platform.decodeImage` (falling back to `env.decodeImage` / `env.createImageBitmap`).
 *     Existing `<img src>` elements parsed before the loader was attached are re-primed so
 *     their loads start; vnode's `load` / `error` events, `naturalWidth` / `naturalHeight` and
 *     `doc._imageCache` behave as with a native document.
 *   - The resolved document base URL is cached together with an anchor (the first
 *     `<base href>` element, its href text and ancestor chain). A later call reuses the cache
 *     only when the anchor still validates in O(1): same element, still connected with the same
 *     ancestors, unchanged href attribute, and no pending record that could introduce an earlier
 *     `<base>` (a `<base>` record itself, a document/fragment record, or a structural record on a
 *     subtree containing one). This catches same-turn `<base href>` rewrites that a
 *     `(node, mask)` pending signature cannot order, while clean frames, `img.src` bursts and
 *     `<base>`-free pages never re-walk the document. Flushed records that can change which
 *     `<base>` is first still invalidate outright, as do boot setup and post-script points.
 *   - Boot creates the air-svg resource registry over the live document with a `decodeImage`
 *     adapter (`env.createImageBitmap` over data-URL bytes, then `platform.decodeImage`, then
 *     `env.decodeImage`) and a lazy `resolveStyle` bridge that resolves each SVG node directly
 *     with the assembly StyleResolver on the same document (so cascade `fill` / `stroke` /
 *     `color` / `currentColor` / opacity and their invalidation signatures participate once the
 *     assembly exists; before that the registry sees inline style / presentation attributes
 *     only). The bridge's Map cache resolves entries on demand without a second retention map,
 *     and its `_rules` exposes only reset-relevant rules so
 *     normal stylesheets skip the per-node selector scan. The registry is refreshed only when
 *     flushed dirty records can affect an `<svg>` subtree or its cascade (dirty node inside or
 *     above an svg, style/link changes, or a detached registered svg), plus after scripts run;
 *     pending `<svg>` entries are ensured after the assembly is ready so decoded entries appear
 *     in `registry.resourceMap` and the registry's dirty invalidation bumps versions / drops
 *     stale keys. `dispose()` disposes the registry and clears the doc loader.
 *   - Resource map merge: the assembly reads `deps.resourceMap` live on every frame (captured
 *     once at creation), so boot passes its own live `Map` as `options.resourceMap`: seeded
 *     with caller entries (a Map is copied, never adopted; caller entries always win). A
 *     document image whose URL (resolved against the live document base) equals a decoded
 *     `options.images` descriptor URL (descriptors resolve against `baseUrlResolved`, matching
 *     the assembly `decodeInputOf`) reuses the descriptor's runtime resource without a second
 *     texture upload, while boot still publishes alias entries under the raw DOM `src` and the
 *     resolved URL so render-plan lookups emit image quads for every spelling; stale aliases
 *     are pruned with the other boot-owned document keys. When the assembly returns a different
 *     effective map (for example the merged container it creates when `options.images`
 *     descriptors exist), boot syncs decoded document-image resources (only `<img src>` values
 *     of currently connected images) and SVG registry resources into `handle.resourceMap` after
 *     assembly creation/ready and on every media settle / frame. Boot tracks which keys it owns
 *     by kind: stale SVG keys dropped by the registry and document-image keys whose `<img src>`
 *     left the DOM are pruned from the runtime map (the cached resource object is reused if
 *     the src returns, but its texture page was released on prune (M610) and re-uploads).
 *     When the assembly exposes its texture pipeline (`handle.textureManager.createImageTexture`),
 *     each synced resource is uploaded there as an RGBA8 image texture on an allocated page id
 *     above the descriptor range and its `textureRef` / `page` are stamped onto the resource
 *     (and the SVG registry entry via `ensure(node, { textureRef, page })`); an upload failure
 *     records the error and skips that resource instead of leaving a page-0 quad that fails the
 *     renderer closed. Page ids come from a reuse pool (M610, mirroring the air-texture M576
 *     `createImageResourceUploader` release/reuse semantics): a boot page is released when its
 *     last synced runtime key is pruned/replaced (refcounted across raw-src + resolved-alias
 *     keys), its stamp is cleared fail-closed before any pipeline release, and it becomes
 *     reusable only after the pipeline binding is confirmed gone (a pipeline
 *     `releaseImageTexture`/`releasePage` hook plus a null `getTexture` probe); pages the
 *     pipeline still binds are retired forever rather than risking a stale-texture binding.
 *     Diagnostics expose the pool as `imageResources.textures.{pages (live), poolFree,
 *     poolRetired, reused, highWater}`; `dispose()` releases every live boot page.
 *   - Render reachability (M764): the AIR1 render plan now consumes inline `<svg>`
 *     resources from `resourceMap` (one `TEXTURE_QUAD` role `'svg'` per emitted svg,
 *     subtree walk suppressed) through the node -> registry-key bridge stamped on
 *     the live resourceMap (`svgResourceOf`: plan node -> registry entry key; the
 *     plan node is the same node the registry scanned). `imageResources.svg.renderPlanSupported` flips to
 *     true only after a presented frame's plan actually carried an svg quad
 *     (observed on the composite ctx); pages without inline svg, stub assemblies,
 *     or frames before any svg emission keep it false.
 *   - Frame gating: while any document image load or SVG ensure is in flight, `render()`
 *     returns `{ rendered: false, pending: true, reason: 'images-pending' }` without calling
 *     the assembly (matching the assembly's own pending-resource gate) and without draining
 *     the game frame queue, so queued game rAF callbacks stay pending for the first presented
 *     frame instead of painting over the shared buffer with no overlay redraw (M669: in
 *     `webgl2-3d` the game pass clears the shared default framebuffer, so a gated tick that
 *     still ran the game loop left a 3D-only capture with the DOM menu overlay missing);
 *     once settled it marks a media-ready overlay dirty and renders with the resource map
 *     populated. Failures are counted in diagnostics
 *     (`imageResources.docImages.failed` / `imageResources.svg.error`) without failing the page.
 *     Opt-in held clock (M763): `options.holdClockWhileMediaGated` (default-off) freezes
 *     the game-visible `tick`/`now` instant at the episode's first gated instant for the
 *     duration of the hold, so queued rAF callbacks on the first presented frame observe a
 *     zero hold delta instead of one giant frame gap; the gate budget clock still runs on
 *     the raw wall source (the 5000ms fail-open budget is preserved verbatim), and the hold
 *     is exposed as `gate.heldTicks` / `gate.heldElapsedMs` / `gate.heldMs` (+
 *     `clock.holdOffsetMs`) diagnostics. Steady presented frames carry no held fields.
 *   - Media-gate timeout (M701 R4): a pending episode is held for at most a whole-gate time
 *     budget on the boot clock — `options.mediaGateTimeoutMs`, default
 *     `DEFAULT_MEDIA_GATE_TIMEOUT_MS` (5000ms); `0` fails open on the first pending tick and
 *     `Infinity` disables the timeout. Once the budget is reached the gate fails open (the
 *     tick renders normally and drains the queued game callbacks without waiting for the
 *     stuck source) and stays open until pending media returns to zero, so a never-settling
 *     image/SVG decode can no longer starve frames. A fail-open frame carries
 *     `mediaGateTimedOut: true`; `imageResources.gate` exposes `{ timeoutMs (null when
 *     disabled), pendingSince, elapsedMs, timedOut, oldestPendingAgeMs, timeouts,
 *     failOpenFrames }`, and per-source ages are `docImages.pendingSources` (`{ id, src, url,
 *     startedAt, ageMs }`) plus `svg.pendingSources` (`{ key, startedAt, ageMs }`).
 *     M717: the episode is keyed to the pending set identity — when the sources an
 *     episode timed out on have all settled and a different source is pending (an
 *     `<img src>` swap with no zero-pending tick in between), the budget/latch restart
 *     for the new source. A `STALE`/`CAP_EXCEEDED` SVG ensure rejection (entry
 *     invalidated/capped while decoding) is not a decode failure and never lands in
 *     `svg.lastError`/`svgFailedTotal`. `options.svgOptions.maxEntries` forwards a
 *     positive-integer cap to the SVG registry (default registry cap otherwise); cap
 *     overflow surfaced during scan stays in the registry's own errors, never boot's.
 *     M786: `options.svgOptions.decodeTimeoutMs` (positive finite ms; default
 *     disabled) bounds each tracked SVG ensure — a host decoder that never
 *     settles rejects as `svg decode timed out`, counted in
 *     `svgFailedTotal`/`svg.lastError` and latched out of the gate, so
 *     `decodeInFlight` cannot pin frames forever behind the whole-gate
 *     fail-open. Tracked ensures decode the exact pending entry via the
 *     registry's `ensureEntry(key)` (M786), so scoped twins settle too.
 *
 * Viewport and resize: explicit plain-object viewports are passed to the assembly as a live
 * getter so runtime, renderer and layout track `boot.viewport`; on host resize the screen
 * canvas is resized, stale layout boxes are invalidated, and one synchronous assembly layout
 * pass runs before `webhost.resize()` fires game resize listeners so they observe fresh
 * geometry. M701 R6: a host resize observed while a frame is in flight (present hook or held
 * rAF drain) or while a deferred resize flush is running is never allowed to nest a second
 * assembly layout/render pass inside the active frame. It is queued to the latest viewport
 * (intermediate sizes dropped; returning to the applied viewport cancels the pending target)
 * and flushed once in `render()`'s `finally` after the frame completes: viewport commit +
 * screen canvas sizing, one layout pass, then one `webhost.resize()` dispatch — bounded to a
 * few passes when the dispatch itself emits another resize, with `rendering` still armed so a
 * reentrant `render()` from a resize listener fails closed. Resizes between frames keep the
 * synchronous path. Diagnostics expose `resize: { pending, deferred, coalesced, applied,
 * flushCapped }` — `flushCapped` counts flushes that exhausted the pass bound with a
 * target still queued (listener emitting a fresh viewport on every pass, M717).
 * At init, canvas pipeline modes run one direct layout pass and notify the virtual
 * window of a resize (step 14b) so game scripts that sized their canvases before the assembly
 * existed re-read the real viewport-sized layout boxes.
 *
 * Host canvas and WebGL2 context: `applyScreenCanvasSizing()` sizes the host screen canvas
 * backing store to `round(viewport.width * dpr)` x `round(viewport.height * dpr)` and pins
 * its CSS box to `viewport.width` x `viewport.height` px at init and on host resize. In
 * `webgl2-3d` shared mode (M990 letterbox sync) that full-viewport native canvas is the
 * invariant: the native backing stays viewport-sized so AIR overlay coordinates and HUD in
 * the letterbox bars share one coordinate space, while the game's virtual canvas (which may
 * sit in a letterbox rect strictly inside the viewport) is mapped into a sub-rectangle of
 * the buffer by a viewport proxy on the shared GL context, and its `width`/`height`
 * attribute writes sync the native backing size exactly like Chrome resizes the element's
 * own buffer (`screenCanvasSize.letterbox` records the live mapping; see
 * applyScreenCanvasSizing). An owned
 * host is created with 3D-appropriate default WebGL2 context attributes (`depth: true`,
 * `antialias: true`) unless explicitly overridden; game `canvas.getContext('webgl2', attrs)`
 * requests are merged with `options.contextAttributes` and, before the shared context is
 * created, applied by recreating the owned host with the same screen canvas. Explicit host
 * options (`contextAttributes` / `canvas` / `gl`) are forwarded to `createBrowserHost(env, options)`.
 *
 * Shared-context presentation: `webgl2-3d` frames request a render-only redraw
 * (`runtime.markRenderOnlyDirty(reason)`, M547) so the AIR1 DOM UI overlay is rebuilt and
 * redrawn over the game's 3D pass without re-running style resolution or layout; `canvas2d`
 * frames do the same whenever the game rAF ran or a new canvas texture uploaded. M1414 gates
 * the `webgl2-3d` request to actual redraw need — the first presented frame, overlay state
 * changes flushed this tick (single live document dirty records, media-ready, layout/viewport
 * refresh, auto-mode switch) or queued game rAF callbacks that will repaint the shared 3D
 * buffer — so truly idle ticks skip the mark (runtime clean shortcut, planBuilds/layout flat)
 * while `assembly.renderFrame()` still runs every tick and active CSS animations advance
 * through the runtime's own animation gate. The live document is synchronized at most once
 * per tick (a second sync runs only when the game drain or a new live dirty record appeared
 * between the two call sites). `getBoundingClientRect()` reads on a dirty live document run
 * one bounded synchronous geometry flush per dirty generation (`layout.mjs` `flushGeometry`
 * option) unless a frame pass is already in progress. When the assembly runtime does not
 * expose `markRenderOnlyDirty()`, the previous STYLE-only root dirty mark
 * (`runtime.handleDirty` with `DIRTY.STYLE` and no mask widening) is used as the fallback
 * whenever the overlay must redraw. Inside the wrapped drawPlan the canvas2d present hook runs between the
 * root-prefix draw and the remaining UI draw; its GL state changes are isolated by invalidating
 * the renderer's per-frame state caches so the next drawPlan re-applies
 * viewport/blend/caps/VAO/program/uniforms/textures (and endFrame restores the pre-frame
 * context snapshot). Host font registration + shared-context `texImage*` source unwrapping are
 * recorded in diagnostics (`glSourceUnwrap`). A rendered `webgl2-3d` frame counts into
 * `frames.sharedGlFrames` (and `frames.sharedGlPresentedFrames` = presenter presents +
 * shared-context frames) and flushes the shared context once; the canvas2d presenter counters
 * (`uploadedFrames` / `presentedFrames`) intentionally stay zero in `webgl2-3d` (M609).
 * `presentCalls` counts every present attempt (hook/drawFn/renderer/built-in, M626);
 * `presentedFrames` counts successes only and throwing attempts count into `presentErrors`.
 *
 * Pure JS: zero Node imports, no ambient host globals (window/document/fetch/globalThis are
 * reached only through the injected env/options/deps), no eval / Function constructor.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { DIRTY } from '../air-contracts/vnode-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { createAirWebHost } from '../air-webhost/index.mjs';
import { defaultBaseHref } from '../air-webhost/url.mjs';
import { createBrowserHost } from '../air-platform/browser-host.mjs';
import { createCanvasBackend } from '../air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../air-canvas-host/texture-presenter.mjs';
import { createCompositePipeline } from '../air-composite/composite-pipeline.mjs';
import { collectBackdropBlurItems, isBackdropBlurItem } from '../air-composite/backdrop-blur-pass.mjs';
import { createAirInputBridge } from '../air-input/bridge.mjs';
import { createAir1RuntimeAssembly } from '../air-assembly/assembly.mjs';
import { normalizeSafeAreaInsetsInput } from '../viewport-env/safe-area.mjs';
import { normalizeImageDescriptors, IMAGE_PAGE_BASE } from '../air-assembly/image-resources.mjs';
import { createAudioShim } from '../air-audio/index.mjs';
import { createSvgResourceRegistry } from '../air-svg/index.mjs';
import {
  createDocumentImageLoader,
  createSvgResolverBridge,
  createSvgImageDecoder,
  documentImageResource,
  resolveDocumentImageUrl,
  resourceTargetDelete,
  resourceTargetGet,
  resourceTargetHas,
  resourceTargetSetIfAbsent,
  resourceTargetSize,
  seedBootResourceMap,
} from './images.mjs';
import {
  AIR_WEB_BOOT_VERSION,
  AIR_WEB_BOOT_ERROR as CODES,
  airWebBootError,
  errorMessage,
  isAirWebBootError,
} from './errors.mjs';
import {
  attrOf,
  createResourceLoader,
  collectCssSources,
  collectScriptEntries,
  detectCanvasMode,
  findMainCanvas,
  isNodeConnected,
  isObjectLike,
  resolveDocumentBaseUrl,
  tagLowerOf,
} from './resources.mjs';
import { createLayoutFeedback } from './layout.mjs';
import { installGlSourceUnwrap } from './gl-sources.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../air-contracts/instance-layout.mjs';
import { collectRootNodeIds, evidenceBelowPrefixCount, fullViewportVeilCount, planCumulativeTailRange, planPresentSplit, rootBackgroundPrefixCount, rootProppedBackgroundPrefixCount, sliceDrawPlanView } from './present-split.mjs';
import {
  createBootClock,
  createFrameQueue,
  createBootPlatform,
  createFrameLoop,
  normalizeViewportInput,
  readPlatformViewport,
  resolveInitialViewport,
  DEFAULT_BOOT_VIEWPORT,
} from './platform.mjs';

export const AIR_WEB_BOOT_MODES = Object.freeze(['auto', 'dom-ui', 'canvas2d', 'webgl2-3d']);

const QUIET_REQUEST_FRAME = () => 0;
const QUIET_CANCEL_FRAME = () => {};
// Single-tree dirty delivery is synchronous and owned by the boot tick
// (`flushLiveDocumentDirty` flushes once before the runtime frame). Pin the
// shared document's frame scheduler to a no-op so DOM mutations never queue
// a second, asynchronous delivery callback into the host frame queue.
const QUIET_DOC_DIRTY_SCHEDULER = Object.freeze(function quietDocDirtyScheduler() { return 0; });
const MAX_RECORDED_ERRORS = 100;
// M701 R4: media-gate timeout policy. While document images / inline SVG decodes are
// pending, boot holds game rAF callbacks and skips the assembly frame (M669) so a
// shared-GL game pass can never clear the overlay away. A source that never settles
// would starve that queue forever, so the gate carries a whole-gate time budget
// measured on the boot clock: once a pending episode has held frames for
// DEFAULT_MEDIA_GATE_TIMEOUT_MS, the gate fails open (frames render without the
// pending media) until the episode settles. `options.mediaGateTimeoutMs` overrides the
// budget (0 = fail open on the first pending tick, Infinity = disable the timeout).
export const DEFAULT_MEDIA_GATE_TIMEOUT_MS = 5000;
// M897: safe-area env source keys consulted when the explicit viewport and
// options carry none. The repository-wide canonical normalizer in
// viewport-env/safe-area.mjs stays the single parser; these keys only name
// the boot-level option fields (`options.safeArea`, `options.safeAreaInsets`,
// flat `safeAreaInset*` / `safe-area-inset-*` fields) plus host/env duck-types.
const SAFE_AREA_EDGES = Object.freeze(['top', 'right', 'bottom', 'left']);
// M701 R6: bound the deferred-resize flush loop (a resize emitted from inside the
// flush's own virtual resize dispatch is coalesced into one more pass, never forever).
const MAX_DEFERRED_RESIZE_PASSES = 8;

// Default WebGL2 attributes for an owned host: 3D games render to the default framebuffer
// (Three.js `renderer.render`), which needs a depth buffer, and request antialiasing. The
// drawing buffer is preserved by default (M609): game and AIR1 UI overlay share one default
// framebuffer that is read back asynchronously (canvas `toDataURL` and compositor screenshots
// taken after the frame), so a non-preserved buffer can be cleared before the readback lands
// and yield an empty capture. Game `canvas.getContext('webgl2', attrs)` requests and explicit
// `options.contextAttributes` override these before the shared context is created, with one
// exception (M733): a game-side `preserveDrawingBuffer: false` never downgrades the boot
// default. Three.js always sends an explicit boolean for this key (false when unset), so
// honoring it would silently recreate the M609 zero-byte capture shape for every Three.js
// game; only an explicit `options.contextAttributes` may opt out.
const BOOT_WEBGL2_CONTEXT_ATTRIBUTES = Object.freeze({
  depth: true,
  antialias: true,
  preserveDrawingBuffer: true,
});
const WEBGL2_BOOLEAN_ATTRIBUTE_KEYS = Object.freeze([
  'alpha', 'depth', 'stencil', 'antialias', 'premultipliedAlpha',
  'preserveDrawingBuffer', 'failIfMajorPerformanceCaveat', 'desynchronized',
]);
const WEBGL2_POWER_PREFERENCES = Object.freeze(['default', 'low-power', 'high-performance']);

function filterRequestedContextAttributes(attrs) {
  if (!attrs || typeof attrs !== 'object') return null;
  const out = {};
  let count = 0;
  for (let i = 0; i < WEBGL2_BOOLEAN_ATTRIBUTE_KEYS.length; i += 1) {
    const key = WEBGL2_BOOLEAN_ATTRIBUTE_KEYS[i];
    if (typeof attrs[key] === 'boolean') {
      // M733: ignore a game-side preserveDrawingBuffer:false. Three.js passes
      // an explicit false whenever the game does not opt in, which would
      // otherwise downgrade the M609 boot default and reintroduce empty
      // async readbacks. Explicit options.contextAttributes still win in
      // mergeRequestedContextAttributes below.
      if (key === 'preserveDrawingBuffer' && attrs[key] === false) continue;
      out[key] = attrs[key];
      count += 1;
    }
  }
  if (typeof attrs.powerPreference === 'string' && WEBGL2_POWER_PREFERENCES.includes(attrs.powerPreference)) {
    out.powerPreference = attrs.powerPreference;
    count += 1;
  }
  return count > 0 ? out : null;
}

function normalizeClearColorValue(value) {
  if (!value || typeof value !== 'object') return null;
  let channels = null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length < 3) return null;
    channels = [Number(value[0]), Number(value[1]), Number(value[2]), value[3] === undefined ? 1 : Number(value[3])];
  } else {
    channels = [Number(value.r), Number(value.g), Number(value.b), value.a === undefined ? 1 : Number(value.a)];
  }
  for (const channel of channels) {
    if (!Number.isFinite(channel)) return null;
  }
  return channels;
}

// M1274: diagnostics-only mirrors of the present-split / buffered-segment gates.
// They name the first gate that rejected a split (plus the first meta/items
// mismatch index) so ONE boot.getDiagnostics() snapshot shows which branch a
// wrapped drawPlan took and why the split path was skipped. Diagnostics only:
// these helpers never alter plan/packed/ctx and never feed the real split.
function diagItemAlpha(item, instances, index) {
  if (item && typeof item === 'object' && item.role === 'gradient') {
    const gradient = item.gradient;
    const stops = gradient && typeof gradient === 'object' && Array.isArray(gradient.stops)
      ? gradient.stops
      : null;
    if (stops && stops.length > 0) {
      let peak = null;
      for (const stop of stops) {
        let alpha = null;
        if (Array.isArray(stop)) {
          if (stop.length >= 5) alpha = Number(stop[4]);
          else if (stop.length >= 2 && Array.isArray(stop[1])) alpha = Number(stop[1][3]);
          else if (stop.length >= 2 && stop[1] && typeof stop[1] === 'object') alpha = Number(stop[1].a ?? stop[1].A ?? stop[1].alpha);
        } else if (stop && typeof stop === 'object') {
          const color = stop.color;
          if (Array.isArray(color)) alpha = Number(color[3]);
          else if (color && typeof color === 'object') alpha = Number(color.a ?? color.A ?? color.alpha);
          else if (typeof stop.alpha === 'number') alpha = stop.alpha;
        }
        if (alpha === null || alpha === undefined || !Number.isFinite(alpha)) continue;
        if (peak === null || alpha > peak) peak = alpha;
      }
      if (peak !== null) {
        const opacity = typeof item.opacity === 'number' && Number.isFinite(item.opacity) ? item.opacity : 1;
        return peak * opacity;
      }
    }
  }
  if (instances && Number.isInteger(index) && index >= 0) {
    const base = index * INSTANCE_STRIDE_FLOATS;
    if (base + 19 < instances.length) {
      const packed = Number(instances[base + 19]);
      if (Number.isFinite(packed)) return packed;
    }
  }
  if (typeof item.opacity === 'number' && Number.isFinite(item.opacity)) {
    const colorA = Array.isArray(item.color) && typeof item.color[3] === 'number' && Number.isFinite(item.color[3])
      ? item.color[3] : 1;
    return item.opacity * colorA;
  }
  if (Array.isArray(item.color) && typeof item.color[3] === 'number' && Number.isFinite(item.color[3])) return item.color[3];
  if (typeof item.alpha === 'number' && Number.isFinite(item.alpha)) return item.alpha;
  return 1;
}

// Leading full-viewport opaque background items that a split-miss whole-plan
// draw repaints AFTER the game drain (the overdraw-risk evidence for M1274).
function diagLeadingOpaqueBackgroundCount(items, instances) {
  try {
    if (!Array.isArray(items) || items.length === 0) return 0;
    const first = items[0];
    const vp = first && Array.isArray(first.rect) && first.rect.length >= 4 ? first.rect : null;
    if (!vp) return 0;
    let count = 0;
    while (count < items.length) {
      const it = items[count];
      if (!it || typeof it !== 'object') break;
      if (it.role !== 'background' && it.role !== 'gradient' && it.role !== 'background-image') break;
      if (it.pseudo !== undefined && it.pseudo !== null && it.pseudo !== '::before') break;
      const rect = Array.isArray(it.rect) && it.rect.length >= 4 ? it.rect : null;
      if (!rect || !Number.isFinite(rect[0]) || !Number.isFinite(rect[1]) || !Number.isFinite(rect[2]) || !Number.isFinite(rect[3])) break;
      if (rect[0] !== vp[0] || rect[1] !== vp[1] || rect[2] < vp[2] || rect[3] < vp[3]) break;
      if (!(diagItemAlpha(it, instances, count) >= 1)) break;
      count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

// Mirror planPresentSplit's rejection order (present-split.mjs) to name the
// first gate that returned null. Only called when planPresentSplit already
// returned null (so the trailing veil sub-gates are known to be the reason).
function classifyPlanSplitReject(planArg, rootIds) {
  try {
    if (!planArg || typeof planArg !== 'object') return { reason: 'no-plan', index: -1 };
    const items = Array.isArray(planArg.items) ? planArg.items : null;
    if (!items || items.length === 0) return { reason: 'no-items', index: -1 };
    const fullTotal = items.length;
    const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
    if (!instances) return { reason: 'no-instances', index: -1 };
    const hasCount = planArg.count !== undefined;
    const hasInstanceCount = planArg.instanceCount !== undefined;
    if (hasCount && hasInstanceCount && planArg.count !== planArg.instanceCount) {
      return { reason: 'count-disagreement', index: -1 };
    }
    const declaredCount = hasCount ? planArg.count : (hasInstanceCount ? planArg.instanceCount : undefined);
    let total = fullTotal;
    let cumulative = false;
    if (declaredCount !== undefined) {
      if (!Number.isInteger(declaredCount) || declaredCount < 0 || declaredCount > fullTotal) {
        return { reason: 'declared-count-invalid', index: -1 };
      }
      total = declaredCount;
      cumulative = declaredCount < fullTotal;
    } else if (instances.length < fullTotal * INSTANCE_STRIDE_FLOATS) {
      const buffered = Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
      if (buffered <= 0) return { reason: 'packed-buffer-empty', index: -1 };
      if (buffered >= fullTotal) return { reason: 'packed-buffer-short', index: -1 };
      total = buffered;
      cumulative = true;
    }
    if (total <= 0) return { reason: 'effective-total-zero', index: -1 };
    if (instances.length < total * INSTANCE_STRIDE_FLOATS) return { reason: 'instances-short', index: -1 };
    let metaVerified = false;
    if (cumulative) {
      const meta = Array.isArray(planArg.meta) ? planArg.meta : null;
      if (meta) {
        if (meta.length < total) return { reason: 'meta-short', index: meta.length };
        for (let i = 0; i < total; i += 1) {
          if (meta[i] !== items[i]) return { reason: 'meta-mismatch', index: i };
        }
        metaVerified = true;
      }
      const packedMetaSource = planArg.packed && typeof planArg.packed === 'object'
        ? (Array.isArray(planArg.packed.meta) ? planArg.packed.meta : null)
        : null;
      if (packedMetaSource && packedMetaSource !== meta) {
        if (packedMetaSource.length < total) return { reason: 'packed-meta-short', index: packedMetaSource.length };
        for (let i = 0; i < total; i += 1) {
          if (packedMetaSource[i] !== items[i]) return { reason: 'packed-meta-mismatch', index: i };
        }
        metaVerified = true;
      }
    }
    let hasBackdropEvidence = false;
    if (cumulative) {
      hasBackdropEvidence = (Array.isArray(planArg.backdropBlurs) && planArg.backdropBlurs.length > 0)
        || (planArg.packed && typeof planArg.packed === 'object'
          && Array.isArray(planArg.packed.backdropBlurs) && planArg.packed.backdropBlurs.length > 0);
      if (!metaVerified && !hasBackdropEvidence) return { reason: 'cumulative-no-evidence', index: -1 };
      const idMatched = rootBackgroundPrefixCount(items.slice(0, total), rootIds) > 0;
      if (!idMatched && !hasBackdropEvidence) return { reason: 'cumulative-foreign-ids-no-backdrop', index: -1 };
    }
    const viewItems = cumulative ? items.slice(0, total) : items;
    const prefix = rootBackgroundPrefixCount(viewItems, rootIds);
    if (prefix <= 0) {
      const propped = rootProppedBackgroundPrefixCount(viewItems, instances);
      if (propped <= 0) return { reason: 'no-root-prefix-or-backdrop-evidence', index: -1 };
      if (propped > total) return { reason: 'propped-exceeds-total', index: propped };
      if (cumulative && propped >= total) return { reason: 'propped-covers-total', index: propped };
      if (cumulative && !metaVerified && !hasBackdropEvidence) return { reason: 'cumulative-no-evidence', index: -1 };
      const hasKnownIds = rootIds && typeof rootIds.has === 'function' && rootIds.size > 0;
      if (!hasKnownIds) return { reason: 'none', index: -1 };
      const next = viewItems[propped];
      if (!next || typeof next !== 'object') return { reason: 'propped-next-missing', index: propped };
      if (next.role !== 'background' && next.role !== 'gradient' && next.role !== 'background-image') {
        return { reason: 'propped-next-not-backdrop', index: propped };
      }
      if (next.pseudo !== undefined && next.pseudo !== null && next.pseudo !== '::before') {
        return { reason: 'propped-next-pseudo', index: propped };
      }
      return { reason: 'propped-next-veil-gate', index: propped };
    }
    return { reason: 'none', index: -1 };
  } catch {
    return { reason: 'classify-error', index: -1 };
  }
}

// Mirror bufferedSegmentSplit's rejection order (boot wrapped drawPlan) to name
// the gate that rejected a cumulative-segment split after planPresentSplit did.
function classifyBufferedSplitReject(planArg, rootIds, packedArg) {
  try {
    if (!planArg || typeof planArg !== 'object') return { reason: 'no-plan', index: -1 };
    const items = Array.isArray(planArg.items) ? planArg.items : null;
    if (!items || items.length === 0) return { reason: 'no-items', index: -1 };
    const total = items.length;
    const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
    if (!instances) return { reason: 'no-instances', index: -1 };
    const declared = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
    const buffered = Number.isInteger(declared) && declared >= 0 && declared <= total
      ? declared
      : Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
    if (!Number.isInteger(buffered) || buffered <= 0) return { reason: 'buffered-empty', index: -1 };
    if (buffered >= total) return { reason: 'not-cumulative-partial', index: -1 };
    if (instances.length < buffered * INSTANCE_STRIDE_FLOATS) return { reason: 'instances-short', index: -1 };
    for (const meta of [Array.isArray(planArg.meta) ? planArg.meta : null,
      packedArg && Array.isArray(packedArg.meta) ? packedArg.meta : null]) {
      if (meta && meta.length >= buffered) {
        for (let i = 0; i < buffered; i += 1) {
          if (!meta[i] || meta[i] !== items[i]) return { reason: 'buffered-meta-mismatch', index: i };
        }
      }
    }
    let prefix = rootBackgroundPrefixCount(items, rootIds)
      + fullViewportVeilCount(items, rootIds, instances);
    if (prefix <= 0) {
      const hasBackdropEvidence = (Array.isArray(planArg.backdropBlurs) && planArg.backdropBlurs.length > 0)
        || (packedArg && Array.isArray(packedArg.backdropBlurs) && packedArg.backdropBlurs.length > 0);
      if (!hasBackdropEvidence) return { reason: 'buffered-no-backdrop-evidence', index: -1 };
      const propped = rootProppedBackgroundPrefixCount(items, instances);
      if (propped <= 0) return { reason: 'buffered-no-prefix', index: -1 };
      if (propped >= buffered) return { reason: 'buffered-propped-covers-buffer', index: propped };
      const hasKnownIds = rootIds && typeof rootIds.has === 'function' && rootIds.size > 0;
      if (hasKnownIds) {
        const next = items[propped];
        if (!next || typeof next !== 'object') return { reason: 'buffered-propped-next-missing', index: propped };
        if (next.role !== 'background' && next.role !== 'gradient' && next.role !== 'background-image') {
          return { reason: 'buffered-propped-next-not-backdrop', index: propped };
        }
        if (next.pseudo !== undefined && next.pseudo !== null && next.pseudo !== '::before') {
          return { reason: 'buffered-propped-next-pseudo', index: propped };
        }
        const firstRect = Array.isArray(items[0] && items[0].rect) ? items[0].rect : null;
        if (!firstRect || firstRect.length < 4) return { reason: 'buffered-no-viewport-rect', index: 0 };
        return { reason: 'buffered-veil-gate', index: propped };
      }
      prefix = propped;
    }
    if (prefix <= 0 || prefix > buffered) return { reason: 'buffered-prefix-invalid', index: -1 };
    return { reason: 'none', index: -1 };
  } catch {
    return { reason: 'classify-error', index: -1 };
  }
}

function normalizePrecompiledRulesOption(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value, (byte) => Number(byte) & 0xff);
  return null;
}

function isPrecompiledResponseLike(value) {
  return isObjectLike(value)
    && (typeof value.arrayBuffer === 'function' || typeof value.text === 'function');
}

// `loader.fetchBytes` passes Response-like results through unchanged (global
// `env.fetch` / native fetch return a Response with `.arrayBuffer()`), while
// injected `fetchBytes` callers normally return bytes directly. Unwrap
// Response-like payloads here so both loader shapes resolve to APR1 bytes;
// failures reject (caller wraps as CSS_LOAD_FAILED) instead of falling back.
async function resolveFetchedPrecompiledRules(value, url) {
  let payload = value;
  if (isPrecompiledResponseLike(payload)) {
    const status = payload.status;
    if (payload.ok === false || (typeof status === 'number' && Number.isFinite(status) && status >= 400)) {
      const detail = status !== undefined && status !== null && status !== '' ? ` (${status})` : '';
      throw new Error(`request failed${detail} for ${url}`);
    }
    if (typeof payload.arrayBuffer !== 'function') return null;
    payload = await payload.arrayBuffer();
  }
  return normalizePrecompiledRulesOption(payload);
}

function validateFactoryInput(input) {
  if (!isObjectLike(input) || Array.isArray(input)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options object is required');
  }
  const env = input.env;
  if (!isObjectLike(env) || Array.isArray(env)) {
    throw airWebBootError(
      CODES.ENV_REQUIRED,
      'createAirGameBoot: env (injected host environment object) is required',
      { received: env === null ? 'null' : typeof env },
    );
  }
  const opts = input.options;
  if (opts !== undefined && opts !== null && (!isObjectLike(opts) || Array.isArray(opts))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.options must be an object');
  }
  const options = opts && typeof opts === 'object' ? opts : {};
  const deps = isObjectLike(options.deps) && !Array.isArray(options.deps) ? options.deps : {};

  let host = null;
  if (input.host !== undefined && input.host !== null) {
    const check = (() => {
      try {
        return validatePlatform(input.host);
      } catch (err) {
        return { ok: false, missing: [], error: err };
      }
    })();
    if (!check.ok) {
      throw airWebBootError(
        CODES.HOST_INVALID,
        `createAirGameBoot: injected host platform is invalid${check.missing && check.missing.length ? ` (missing: ${check.missing.join(', ')})` : ''}`,
        { missing: check.missing || [] },
      );
    }
    host = input.host;
  }

  const validateFn = (name, value) => {
    if (value === undefined || value === null) return;
    if (typeof value !== 'function') {
      throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: ${name} must be a function`);
    }
  };
  validateFn('fetchBytes', input.fetchBytes);
  validateFn('fetchText', input.fetchText);
  validateFn('fetchBytes', options.fetchBytes);
  validateFn('fetchText', options.fetchText);
  validateFn('evaluator', options.evaluator);
  validateFn('evaluator', deps.evaluate);
  validateFn('present', options.present);
  validateFn('now', options.now);
  validateFn('now', deps.now);
  validateFn('drawGameTexture', options.drawGameTexture);
  validateFn('findMainCanvas', options.findMainCanvas);
  validateFn('getStyleOf', options.getStyleOf);
  validateFn('decodeImage', options.decodeImage);
  // M897: keyframes providers accept the shapes air-runtime's lookup accepts
  // (function `(name) => frames`, Map, plain `{ name: frames }` object, or a
  // `[{ name, frames }]` list); primitives fail closed.
  const validateKeyframeProvider = (name, value) => {
    if (value === undefined || value === null) return;
    if (typeof value === 'function' || Array.isArray(value) || isObjectLike(value)) return;
    throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: ${name} must be a function, Map, object or array of keyframe blocks`);
  };
  validateKeyframeProvider('keyframesOf', options.keyframesOf);
  validateKeyframeProvider('getKeyframes', options.getKeyframes);
  validateKeyframeProvider('keyframesOf', deps.keyframesOf);
  validateKeyframeProvider('getKeyframes', deps.getKeyframes);
  if (options.animationStartMs !== undefined && options.animationStartMs !== null
    && (typeof options.animationStartMs !== 'number' || !Number.isFinite(options.animationStartMs) || options.animationStartMs < 0)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.animationStartMs must be a finite non-negative number');
  }
  if (options.safeArea !== undefined && options.safeArea !== null && typeof options.safeArea !== 'object') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.safeArea must be an object');
  }
  if (options.safeAreaInsets !== undefined && options.safeAreaInsets !== null && typeof options.safeAreaInsets !== 'object') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.safeAreaInsets must be an object');
  }
  if (options.hostOptions !== undefined && options.hostOptions !== null
    && (!isObjectLike(options.hostOptions) || Array.isArray(options.hostOptions))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.hostOptions must be an object');
  }
  // M640 boot virtual clock: `options.virtualTime` pins the clock (number seed
  // or `true`; `false`/undefined keeps live mode), `options.clock` may supply
  // a { now } object whose readings seed the clock source chain.
  const virtualTime = options.virtualTime !== undefined && options.virtualTime !== null ? options.virtualTime : undefined;
  if (virtualTime !== undefined && virtualTime !== false && virtualTime !== true
    && (typeof virtualTime !== 'number' || !Number.isFinite(virtualTime) || virtualTime < 0)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.virtualTime must be a boolean or a finite non-negative number');
  }
  if (options.clock !== undefined && options.clock !== null) {
    const clockOpt = options.clock;
    const clockOk = typeof clockOpt === 'function'
      || (isObjectLike(clockOpt) && !Array.isArray(clockOpt)
        && (clockOpt.now === undefined || typeof clockOpt.now === 'function'));
    if (!clockOk) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.clock must be a function or an object with an optional now() function');
    }
  }
  if (options.getLayoutOf !== undefined && options.getLayoutOf !== null) {
    if (typeof options.getLayoutOf !== 'function' && typeof options.getLayoutOf !== 'object') {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.getLayoutOf must be a function or layout provider object');
    }
  }

  const isPlainObjectOption = (value) => isObjectLike(value) && typeof value !== 'function' && !Array.isArray(value);
  if (options.fontFaces !== undefined && options.fontFaces !== null) {
    if (!Array.isArray(options.fontFaces)) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.fontFaces must be an array of face descriptors');
    }
    for (let i = 0; i < options.fontFaces.length; i += 1) {
      if (!isPlainObjectOption(options.fontFaces[i])) {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.fontFaces[${i}] must be a face descriptor object`);
      }
    }
  }
  if (options.fontFamilies !== undefined && options.fontFamilies !== null) {
    const chain = Array.isArray(options.fontFamilies) ? options.fontFamilies : [options.fontFamilies];
    for (let i = 0; i < chain.length; i += 1) {
      const entry = chain[i];
      const isNameList = Array.isArray(entry) && entry.every((name) => typeof name === 'string');
      if (typeof entry !== 'string' && !isNameList && !isPlainObjectOption(entry)) {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.fontFamilies[${i}] must be a family name, name list or descriptor object`);
      }
    }
  }
  if (options.images !== undefined && options.images !== null) {
    try {
      normalizeImageDescriptors(options.images);
    } catch (err) {
      throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.images is invalid: ${errorMessage(err)}`, { cause: err });
    }
  }
  if (options.layoutOptions !== undefined && options.layoutOptions !== null && !isPlainObjectOption(options.layoutOptions)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.layoutOptions must be an object');
  }
  if (options.resourceMap !== undefined && options.resourceMap !== null && typeof options.resourceMap !== 'object') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.resourceMap must be a Map, array or object');
  }
  if (options.contextAttributes !== undefined && options.contextAttributes !== null && !isPlainObjectOption(options.contextAttributes)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.contextAttributes must be an object');
  }
  if (options.canvas !== undefined && options.canvas !== null && (typeof options.canvas !== 'object' || Array.isArray(options.canvas))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.canvas must be a canvas-like object');
  }
  if (options.gl !== undefined && options.gl !== null && typeof options.gl !== 'object') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.gl must be a WebGL2 context object');
  }
  for (const key of ['audio', 'installAudio']) {
    const value = options[key];
    if (value !== undefined && value !== null && typeof value !== 'boolean'
      && (!isObjectLike(value) || Array.isArray(value) || typeof value === 'function')) {
      throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.${key} must be a boolean or options object`);
    }
  }
  let audioSpec = null;
  const audioRaw = options.audio !== undefined && options.audio !== null
    ? options.audio
    : (options.installAudio !== undefined && options.installAudio !== null ? options.installAudio : null);
  if (audioRaw === true) {
    audioSpec = {};
  } else if (isObjectLike(audioRaw) && !Array.isArray(audioRaw) && typeof audioRaw !== 'function') {
    if (audioRaw.enabled !== false && audioRaw.install !== false) {
      audioSpec = { ...audioRaw };
      delete audioSpec.enabled;
      delete audioSpec.install;
    }
  }

  const rawMode = options.mode !== undefined ? options.mode : (input.mode !== undefined ? input.mode : 'auto');
  if (typeof rawMode !== 'string' || !AIR_WEB_BOOT_MODES.includes(rawMode)) {
    throw airWebBootError(
      CODES.MODE_INVALID,
      `createAirGameBoot: unsupported mode "${String(rawMode)}" (expected one of ${AIR_WEB_BOOT_MODES.join(', ')})`,
      { mode: rawMode },
    );
  }

  const baseUrl = input.baseUrl !== undefined ? input.baseUrl : options.baseUrl;
  if (baseUrl !== undefined && baseUrl !== null && typeof baseUrl !== 'string') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: baseUrl must be a string');
  }

  const html = options.html !== undefined ? options.html : input.html;
  if (html !== undefined && html !== null && typeof html !== 'string') {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.html must be a string');
  }

  const viewportOption = input.viewport !== undefined ? input.viewport : options.viewport;
  if (viewportOption !== undefined && viewportOption !== null && typeof viewportOption !== 'function') {
    if (!normalizeViewportInput(viewportOption)) {
      throw airWebBootError(CODES.VIEWPORT_INVALID, 'createAirGameBoot: viewport must have positive finite width/height and dpr');
    }
  }

  const cssTexts = options.cssTexts;
  if (cssTexts !== undefined && cssTexts !== null) {
    if (!Array.isArray(cssTexts)) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.cssTexts must be an array of CSS strings');
    }
    for (let i = 0; i < cssTexts.length; i += 1) {
      if (typeof cssTexts[i] !== 'string') {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.cssTexts[${i}] must be a string`);
      }
    }
  }

  // Precompiled CSS rules (M1469, opt-in): APR1 bytes / ArrayBuffer or a
  // decoded `{ version, rules }` table forwarded to the assembly, or an
  // explicit URL/path fetched through the boot loader (fail-closed: a failed
  // fetch or non-byte response throws, never silently falling back to compiled
  // CSS text). Absent both options, the boot path is unchanged.
  let precompiledRules = null;
  if (options.precompiledRules !== undefined && options.precompiledRules !== null) {
    const value = options.precompiledRules;
    const isBytes = value instanceof Uint8Array
      || (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer);
    const isTable = isObjectLike(value) && typeof value === 'object' && !Array.isArray(value)
      && Array.isArray(value.rules);
    if (!isBytes && !isTable) {
      throw airWebBootError(
        CODES.INVALID_OPTIONS,
        'createAirGameBoot: options.precompiledRules must be APR1 Uint8Array/ArrayBuffer bytes or a decoded rule table object',
      );
    }
    precompiledRules = value;
  }
  let precompiledRulesUrl = null;
  if (options.precompiledRulesUrl !== undefined && options.precompiledRulesUrl !== null) {
    if (typeof options.precompiledRulesUrl !== 'string' || options.precompiledRulesUrl.trim() === '') {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.precompiledRulesUrl must be a non-empty URL/path string');
    }
    precompiledRulesUrl = options.precompiledRulesUrl.trim();
  }
  if (precompiledRules !== null && precompiledRulesUrl !== null) {
    throw airWebBootError(
      CODES.INVALID_OPTIONS,
      'createAirGameBoot: options.precompiledRules and options.precompiledRulesUrl are mutually exclusive',
    );
  }

  const composite = options.composite;
  if (composite !== undefined && composite !== null) {
    if (!isObjectLike(composite) || (typeof composite.composite !== 'function' && typeof composite.present !== 'function')) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.composite must expose composite(ctx) or present(ctx)');
    }
  }

  const scriptErrors = options.scriptErrors;
  if (scriptErrors !== undefined && scriptErrors !== null && !['throw', 'fail', 'record'].includes(scriptErrors)) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.scriptErrors must be "throw" or "record"');
  }

  const shaperWasmBytes = input.shaperWasmBytes !== undefined ? input.shaperWasmBytes : options.shaperWasmBytes;
  if (shaperWasmBytes !== undefined && shaperWasmBytes !== null) {
    const bytesLike = shaperWasmBytes instanceof ArrayBuffer
      || ArrayBuffer.isView(shaperWasmBytes)
      || Array.isArray(shaperWasmBytes);
    if (!bytesLike) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: shaperWasmBytes must be Uint8Array/ArrayBuffer bytes');
    }
  }

  for (const key of ['clickThresholdPx', 'clickIntervalMs']) {
    if (options[key] !== undefined && options[key] !== null) {
      if (typeof options[key] !== 'number' || !Number.isFinite(options[key]) || options[key] < 0) {
        throw airWebBootError(CODES.INVALID_OPTIONS, `createAirGameBoot: options.${key} must be a non-negative finite number`);
      }
    }
  }
  if (options.svgOptions !== undefined && options.svgOptions !== null
    && (!isObjectLike(options.svgOptions) || Array.isArray(options.svgOptions))) {
    throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.svgOptions must be an object');
  }
  const svgOptions = options.svgOptions && typeof options.svgOptions === 'object' ? options.svgOptions : null;
  let svgMaxEntries;
  if (svgOptions && svgOptions.maxEntries !== undefined && svgOptions.maxEntries !== null) {
    if (typeof svgOptions.maxEntries !== 'number' || !Number.isInteger(svgOptions.maxEntries) || svgOptions.maxEntries < 1) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.svgOptions.maxEntries must be a positive integer');
    }
    svgMaxEntries = svgOptions.maxEntries;
  }
  // M786: per-decode timeout for inline SVG rasterization. A host decoder
  // that never settles (hanging createImageBitmap / <img> load) previously
  // held svgEnsurePromises — and with them the media gate — forever; the
  // 5000ms gate budget only fails the gate open per episode while
  // decodeInFlight stays stuck. `options.svgOptions.decodeTimeoutMs`
  // (positive finite ms; null/undefined = disabled, the default) bounds
  // each tracked ensure: on expiry the ensure rejects with an
  // `svg decode timed out` Error, counted as a real failure
  // (svgFailedTotal / lastError) so diagnostics name the cause. The
  // underlying raster decode is abandoned, not cancelled (the host API
  // offers no abort); its late settle is ignored by the registry's
  // stale-entry guard.
  let svgDecodeTimeoutMs;
  if (svgOptions && svgOptions.decodeTimeoutMs !== undefined && svgOptions.decodeTimeoutMs !== null) {
    const timeoutValue = svgOptions.decodeTimeoutMs;
    if (typeof timeoutValue !== 'number' || !Number.isFinite(timeoutValue) || timeoutValue <= 0) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.svgOptions.decodeTimeoutMs must be a positive finite number (ms), or null/undefined to disable');
    }
    svgDecodeTimeoutMs = timeoutValue;
  }
  const mediaGateTimeoutRaw = options.mediaGateTimeoutMs;
  let mediaGateTimeoutMs = DEFAULT_MEDIA_GATE_TIMEOUT_MS;
  if (mediaGateTimeoutRaw !== undefined && mediaGateTimeoutRaw !== null) {
    if (typeof mediaGateTimeoutRaw !== 'number' || Number.isNaN(mediaGateTimeoutRaw) || mediaGateTimeoutRaw < 0) {
      throw airWebBootError(
        CODES.INVALID_OPTIONS,
        'createAirGameBoot: options.mediaGateTimeoutMs must be a non-negative number (finite ms budget, or Infinity to disable the timeout)',
      );
    }
    mediaGateTimeoutMs = mediaGateTimeoutRaw;
  }
  // M763: opt-in held clock while the media gate holds frames (default-off).
  // Boolean only — the freeze is infinite until the gate opens; the raw-wall
  // fail-open budget above still bounds the wall episode.
  let holdClockWhileMediaGated = false;
  if (options.holdClockWhileMediaGated !== undefined && options.holdClockWhileMediaGated !== null) {
    if (typeof options.holdClockWhileMediaGated !== 'boolean') {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.holdClockWhileMediaGated must be a boolean (default false)');
    }
    holdClockWhileMediaGated = options.holdClockWhileMediaGated;
  }
  if (options.clearColor !== undefined && options.clearColor !== null) {
    if (!normalizeClearColorValue(options.clearColor)) {
      throw airWebBootError(CODES.INVALID_OPTIONS, 'createAirGameBoot: options.clearColor must be [r,g,b,a] (0..1 numbers) or {r,g,b,a}');
    }
  }

  return {
    env,
    host,
    options,
    deps,
    mode: rawMode,
    baseUrl: typeof baseUrl === 'string' ? baseUrl : null,
    html: typeof html === 'string' ? html : null,
    viewportOption: viewportOption === undefined ? null : viewportOption,
    viewportExplicit: viewportOption !== undefined && viewportOption !== null,
    fetchBytes: input.fetchBytes || options.fetchBytes || deps.fetchBytes || null,
    fetchText: input.fetchText || options.fetchText || deps.fetchText || null,
    shaperWasmBytes: shaperWasmBytes !== undefined ? shaperWasmBytes : null,
    composite: composite || null,
    cssTexts: Array.isArray(cssTexts) ? cssTexts.slice() : [],
    precompiledRules,
    precompiledRulesUrl,
    scriptErrorsMode: scriptErrors === 'record' || options.allowScriptErrors === true ? 'record' : 'throw',
    audioSpec,
    virtualTime: virtualTime === undefined ? null : virtualTime,
    clockOption: options.clock !== undefined && options.clock !== null ? options.clock : null,
    mediaGateTimeoutMs,
    holdClockWhileMediaGated,
    svgMaxEntries,
    svgDecodeTimeoutMs,
    animationStartMs: options.animationStartMs !== undefined && options.animationStartMs !== null ? options.animationStartMs : null,
    keyframesOf: options.keyframesOf !== undefined && options.keyframesOf !== null ? options.keyframesOf : (deps.keyframesOf !== undefined && deps.keyframesOf !== null ? deps.keyframesOf : null),
    getKeyframes: options.getKeyframes !== undefined && options.getKeyframes !== null ? options.getKeyframes : (deps.getKeyframes !== undefined && deps.getKeyframes !== null ? deps.getKeyframes : null),
    safeAreaOption: options.safeArea !== undefined && options.safeArea !== null ? options.safeArea : null,
    safeAreaInsetsOption: options.safeAreaInsets !== undefined && options.safeAreaInsets !== null ? options.safeAreaInsets : null,
  };
}

export function createAirGameBoot(input = {}) {
  const cfg = validateFactoryInput(input);
  const { env, options, deps } = cfg;

  // ---- boot state ----
  let state = 'created';
  let initPromise = null;
  let started = false;
  let disposed = false;

  let host = cfg.host;
  let ownsHost = false;
  let loader = null;
  let doc = null;
  let webhost = null;
  let backend = null;
  let presenter = null;
  let inputBridge = null;
  let handle = null;
  let layoutFeedback = null;
  let bootPlatform = null;
  let bootClock = null;
  let lastVirtualStyleTick = null;
  let rendering = false;
  let geometryFlushActive = false;
  let mediaViewportChangedFlag = false;
  let lastRenderTimestamp = null;
  // M701 R6: resize deferred while a frame (or a deferred resize flush) is in flight.
  let pendingResize = null;
  let resizeFlushActive = false;
  let gameFrameQueue = null;
  let loop = null;
  let resizeUnsubscribe = null;
  let mainCanvas = null;
  let rendererHookRecord = null;
  let audioShim = null;
  let audioInstall = null;
  let audioDisposed = false;
  let audioFinalStats = null;
  let presentError = null;
  let presentSuspended = 0;
  // M810: per-tick split-drain state. `activeFrameDrain` holds the single
  // game-frame drain for the tick currently inside `handle.renderFrame`
  // (webgl2-3d split drain); `gameDrainConsumedInTick` memoizes the early
  // drain result so the pre-assembly drain can never run the same queued
  // callbacks twice in one tick.
  let activeFrameDrain = null;
  let gameDrainConsumedInTick = null;
  let sharedGlState = { attempted: false, gl: null, error: null, externalGl: null };
  // M990 letterbox sync state (see applyScreenCanvasSizing): the virtual
  // canvas that owns the shared screen canvas, its last known layout rect,
  // and the viewport-proxy markers. Null until webgl2-3d mode + shared GL.
  let letterboxOwner = null;
  let letterboxRect = null;
  let glViewportProxyState = null;
  let glSourceUnwrap = null;
  let initialLayoutInfo = null;
  let hostCreationOptions = null;
  let hostFactory = null;
  let resolverEnvWrap = null;
  let viewport = { ...DEFAULT_BOOT_VIEWPORT };
  let safeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  let wxSafeAreaCache = null;
  let animationInfo = null;
  let resolvedMode = cfg.mode === 'auto' ? null : cfg.mode;
  let detectedMode = null;
  let baseUrlResolved = null;
  let cssSources = [];
  let cssTexts = [];
  let scriptSummary = null;
  let layoutStatsSnapshot = null;
  let teardownErrors = [];
  let hostDisposed = false;

  // M566 document image loader + inline SVG resource registry wiring
  let docImageLoader = null;
  let svgRegistry = null;
  let svgDecoder = null;
  let svgStyleBridge = null;
  let svgScanRoot = null;
  let svgEnsurePromises = new Map();
  const svgEnsureRejected = new Set();
  const svgEnsureStartedAt = new Map();
  // M786: per-key decode timers for svgOptions.decodeTimeoutMs, cleared on
  // settle (dispose clears any survivors) so a timed-out race never leaks.
  const svgDecodeTimers = new Map();
  let svgRefreshNeeded = false;
  // M701 R4: media-gate budget episode state (boot-clock ms).
  let mediaGatePendingSinceMs = null;
  let mediaGateTimedOut = false;
  // M717: identity of the pending set the current gate episode belongs to ('' when no
  // episode). Compared per tick so a source swap with no zero-pending gap restarts the
  // budget instead of inheriting the old source's fail-open latch.
  let mediaGatePendingSignature = '';
  // M737: held-clock bookkeeping across GATED ticks (M715). Each gated tick
  // advances the boot clock by the host delta even though no frame presents;
  // the whole span is accumulated so presented frames can report it (below)
  // instead of the hold surfacing as one giant frame delta to the game.
  let mediaGateHeldTicks = 0;
  let mediaGateHeldSinceMs = null;
  let mediaGateHeldMsTotal = 0;
  let mediaGateHeldMsLast = 0;
  let gameClockHeldTicks = 0;
  // M763: opt-in held clock (options.holdClockWhileMediaGated, default-off).
  // While the media gate holds frames, the game-visible tick/now instants
  // freeze at the episode's first gated instant; the gate budget keeps
  // running on the raw wall source (5000ms fail-open preserved), and the
  // hold is accumulated as gate.heldMs / clock.holdOffsetMs diagnostics.
  let clockHoldActive = false;
  let clockHoldSinceRawMs = null;
  let clockHoldTicks = 0;
  let clockHoldLastGapMs = 0;
  let clockHoldTotalMs = 0;
  let mediaDisposed = false;
  let bootResourceMap = null;
  let runtimeResourceMap = null;
  let descriptorRawKeys = new Set();
  let descriptorResolvedKeys = new Map();
  const docImageResourceCache = new Map();
  const ownedResourceKinds = new Map();
  const syncedResources = new Map();
  let liveDocImageScanNeeded = true;
  let liveDocImageSrcs = new Set();
  let cachedMediaBaseReady = false;
  let cachedMediaBaseDoc = null;
  let cachedMediaBaseUrlValue = null;
  let cachedMediaBasePending = null;
  // Anchor of the cached base: the first <base href> element found by the last full walk plus
  // its href text and ancestor chain. Validating the anchor (O(1) href read, connectivity and
  // ancestor identity) detects same-turn <base href> rewrites that a (node, mask) pending
  // signature cannot distinguish, and lets timer ticks skip the full-DOM re-walk entirely.
  let cachedMediaBaseElement = null;
  let cachedMediaBaseHref = null;
  let cachedMediaBaseAncestors = null;
  let lastMediaViewportKey = null;
  let mediaBaseUrlResolves = 0;
  let lastMediaPending = false;
  let mediaReadyDirty = false;
  let lastMediaSnapshot = null;
  let svgDecodedTotal = 0;
  let svgFailedTotal = 0;
  let lastSvgError = null;
  // M764: set once a presented frame's plan actually carries an svg quad
  // (composite ctx or renderFrame result); gates renderPlanSupported truth.
  let svgPlanSupportedObserved = false;
  const resourceStats = { syncedSvg: 0, syncedDoc: 0, aliasedDoc: 0, replaced: 0, removed: 0 };
  // Boot image texture page pool (M610, mirroring the air-texture M576
  // createImageResourceUploader release/reuse semantics): `bootTexturePages` holds
  // the LIVE boot-owned pages, `bootTexturePageOwners` maps each live page to the
  // resource stamped with it, and released pages land on `bootTexturePageFree` only
  // after the assembly pipeline binding is confirmed gone — pages the pipeline
  // still binds (no per-page release) are retired forever instead of risking a
  // stale-texture binding. `bootResourceKeyRefs` counts synced runtime keys per
  // resource so a page is released only when its last alias key goes away.
  let bootTexturePageNext = 0;
  const bootTexturePages = new Set();
  const bootTexturePageOwners = new Map();
  const bootTexturePageFree = [];
  const bootTexturePageRetired = new Set();
  const bootResourceKeyRefs = new Map();
  let bootTexturePageReusesTotal = 0;
  const textureFailedResources = new WeakSet();
  let textureUploadsTotal = 0;
  let textureFailuresTotal = 0;
  let lastTextureError = null;

  let renderCalls = 0;
  let renderedFrames = 0;
  const stats = {
    uploadCalls: 0,
    uploadedFrames: 0,
    presentCalls: 0,
    presentedFrames: 0,
    sharedGlFrames: 0,
    presentSkipped: 0,
    presentErrors: 0,
    compositeCalls: 0,
    compositeSnapshotCalls: 0,
    compositeBackdropRuns: 0,
    // M1426: segmented-snapshot subset of compositeBackdropRuns (backdrop
    // items handed to snapshot() presenters); published on diagnostics.frames
    // only once > 0, beside the total.
    compositeSnapshotBackdropRuns: 0,
    loopTicks: 0,
    // M840: per-tick game-drain honesty counters. `drainedCallbacks`/
    // `drainedFrames` aggregate every presented tick's drain (immediate,
    // split-point and fallback alike) so a `sharedGlPresentedFrames` total
    // can no longer mask ticks whose game pass invoked nothing. Gated and
    // aborted ticks never drain and never count here.
    drainedCallbacks: 0,
    drainedFrames: 0,
    emptyDrainFrames: 0,
    modeSwitches: 0,
    mediaGatedFrames: 0,
    mediaGateTimeouts: 0,
    mediaGateFailOpenFrames: 0,
    resizeDeferred: 0,
    resizeCoalesced: 0,
    resizeApplied: 0,
    resizeFlushCapped: 0,
    // M933: later-segment backdrop prefix skips on webgl2-3d (cumulative
    // replay segments whose leading root items the drain already passed).
    segmentPrefixSkips: 0,
    segmentPrefixSkippedInstances: 0,
  };

  // M1206: exact live gate evidence for backdrop segmentation + split-drain.
  // Tiny fixed object mutated in place on every wrapped drawPlan / composite
  // hook call (O(1) scalars only, never allocated per frame, never read by
  // any gate) so ONE real-Chrome boot.getDiagnostics() snapshot shows which
  // boolean blocked segmentation/composite live (M1151/M1191: Node thought
  // the gates pass; live clash compositeCalls/compositeBackdropRuns stay 0).
  // M1426: on the segmented path those classic counters stay 0 by design —
  // the pre-draw snapshot route counts into compositeSnapshotCalls and
  // compositeSnapshotBackdropRuns (and the compositeBackdropRuns total).
  const backdropGates = {
    resolvedMode: resolvedMode || null,
    mode: resolvedMode || null,
    needsSplitDrain: false,
    noClear: false,
    hasCompositePresentFn: false,
    hasCompositeSnapshotFn: false,
    compositeHookCallCount: 0,
    compositeHookSnapshotCallCount: 0,
    compositeHookLastPresentResultType: 'none',
    compositeHookLastPresentError: null,
    compositeHookSnapshotResultType: 'none',
    compositeHookSnapshotError: null,
    fullPlanBackdropBlursLen: -1,
    drawPlanItemsCount: 0,
    drawViewBackdropItemCount: 0,
    runtimeSegmentsLastCount: 0,
    drawPlanCallsThisFrame: 0,
    lastSegmentIndex: -1,
    lastSegmentCount: 0,
    lastSplitPrefix: -1,
    lastSplitTotal: 0,
    lastSplitReason: 'none',
    rootIdsSize: 0,
    rootBackgroundPrefixCount: 0,
    rootProppedBackgroundPrefixCount: 0,
    fullViewportVeilCount: 0,
    evidenceFallbackTaken: false,
    seg0FullPlanItemsPresent: false,
    lastSeg0SplitFired: false,
    lastLaterSegmentSkipStart: -1,
    lastLaterSegmentSkipEnd: -1,
    lastSegmentMetaMatches: false,
    totalInstancesDrawnEstimate: 0,
  };
  // M1274: split vs split-miss evidence for the wrapped drawPlan decision.
  // Diagnostics only: every field is a JSON-safe primitive, never read back by
  // any gate, never alters plan/packed/ctx. Exposed as a SIBLING of
  // `backdropGates` on getDiagnostics() because M1206's test pins the exact
  // `backdropGates` key set (`assertGateShape` rejects undocumented keys).
  // `branch` names the decision of the last wrapped drawPlan call; `rejectReason`
  // / `planSplitReason` / `bufferedSplitReason` / `firstMismatchReason` /
  // `firstMismatchIndex` name the first gate that rejected a split; the count
  // fields mirror the values the decision used; `drainCallsThisDraw` counts the
  // webgl2-3d game-drain inserts (`drainGameAtSplitPoint`) the last wrapped
  // call executed (1 on both the split and split-miss branches, 0 on branches
  // that return before the drain; canvas2d present inserts are not counted);
  // `splitMissLeadingOpaqueCount` / `splitMissOpaqueBackgroundAfterDrain` record
  // whether a split-miss whole-plan draw repaints leading full-viewport opaque
  // AIR background items AFTER the game drain.
  const splitDiagnostics = {
    branch: 'none',
    splitTaken: false,
    splitMiss: false,
    rejectReason: 'none',
    planSplitReason: 'none',
    bufferedSplitReason: 'not-attempted',
    firstMismatchReason: 'none',
    firstMismatchIndex: -1,
    itemsCount: 0,
    instancesCount: 0,
    declaredCount: -1,
    bufferedCount: 0,
    rootIdsSize: 0,
    rootPrefixCount: 0,
    proppedPrefixCount: 0,
    veilCount: 0,
    splitPrefix: -1,
    splitTotal: 0,
    segmentIndex: -1,
    drainCallsThisDraw: 0,
    drainCallsTotal: 0,
    drawPlanCalls: 0,
    splitCalls: 0,
    splitMissCalls: 0,
    splitMissLeadingOpaqueCount: 0,
    splitMissOpaqueBackgroundAfterDrain: false,
  };
  function backdropGateResultType(result) {
    if (result === null) return 'null';
    if (result === undefined) return 'undefined';
    if (typeof result === 'object' && result.ok === false) return 'error-object';
    return 'non-null';
  }
  // `needsSplitDrain`/`noClear` below are installRendererHooks locals; they
  // are copied onto backdropGates at hook install and re-synced per drawPlan.

  const boot = {
    version: AIR_WEB_BOOT_VERSION,
    platform: null,
    ownsHost: false,
    doc: null,
    window: null,
    webhost: null,
    inputBridge: null,
    canvasBackend: null,
    presenter: null,
    runtimeHandle: null,
    documentSync: null,
    layout: null,
    frameQueue: null,
    audio: null,
    audioInstalled: false,
    screenCanvas: null,
    screenCanvasSize: null,
    html: null,
    baseUrl: null,
    mode: resolvedMode,
    detectedMode: null,
    noClearMode: false,
    clearColor: null,
    viewport: { ...viewport },
    started: false,
    disposed: false,
    state: 'created',
    errors: [],
    teardownErrors: [],
    scriptSummary: null,
    scriptElements: [],
    cssSources: [],
    cssTexts: [],
    assemblyHtmlInfo: null,
    lastFrame: null,
    lastComposite: null,
    compositePipeline: null,
    initError: null,
    gl: null,
    glSourceUnwrap: null,
    initialLayout: null,
    animation: null,
    resourceMap: null,
    svgRegistry: null,
    docImageLoader: null,
    imageResources: null,
    timing: null,
  };

  function pushError(entry) {
    const record = { phase: entry && entry.phase ? entry.phase : 'boot', message: entry && entry.message ? String(entry.message) : String(entry), code: entry && entry.code ? entry.code : null, timestamp: entry && entry.timestamp !== undefined ? entry.timestamp : null };
    boot.errors.push(record);
    if (boot.errors.length > MAX_RECORDED_ERRORS) boot.errors.shift();
    return record;
  }

  // M640: one boot-level virtual clock. The source chain below is evaluated
  // only through the clock: in live mode (default) `now()` is a pass-through
  // (identical values to the previous direct chain, including the 0 fallback
  // and tolerance of throwing/NaN sources); `tick()` additionally records
  // the instant and clamps rewinding candidates. With
  // `options.virtualTime` the clock is pinned so `now()` returns the tick
  // instant and screenshot/present harnesses can scrub deterministically
  // via `boot.setVirtualTime(ts)` (the only backwards-moving API).
  function readClockSource() {
    const clockOption = cfg.clockOption;
    if (typeof clockOption === 'function') {
      try {
        const v = clockOption();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    } else if (clockOption && typeof clockOption.now === 'function') {
      try {
        const v = clockOption.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    if (typeof options.now === 'function') {
      try {
        const v = options.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    if (typeof deps.now === 'function') {
      try {
        const v = deps.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    if (host && typeof host.now === 'function') {
      try {
        const v = host.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    if (env && env.performance && typeof env.performance.now === 'function') {
      try {
        const v = env.performance.now();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      } catch {
        // fall through
      }
    }
    return null;
  }

  function ensureBootClock() {
    if (bootClock) return bootClock;
    const virtual = cfg.virtualTime === true
      || (typeof cfg.virtualTime === 'number' && Number.isFinite(cfg.virtualTime));
    bootClock = createBootClock({
      now: () => readClockSource(),
      virtual,
      startTime: typeof cfg.virtualTime === 'number' ? cfg.virtualTime : undefined,
      hold: cfg.holdClockWhileMediaGated === true,
    });
    return bootClock;
  }

  function nowMs() {
    return ensureBootClock().now();
  }

  // Advance the boot clock for one frame tick and return the tick instant.
  // Any finite caller timestamp (including negative values, pre-M640
  // pass-through semantics) is the tick candidate; otherwise the source
  // chain is consulted (live mode) or the pinned instant is kept (virtual).
  function tickClock(timestamp) {
    return ensureBootClock().tick(timestamp).timestamp;
  }

  // M763 raw wall instant (unheld): while the clock is held, gate-budget
  // and episode bookkeeping keep running on the raw source so the
  // mediaGateTimeoutMs fail-open budget is preserved exactly. Falls back
  // to the source chain when the clock is not hold-capable.
  function rawNowMs() {
    const clock = ensureBootClock();
    if (clock && typeof clock.rawNow === 'function') return clock.rawNow();
    return nowMs();
  }

  // M966 boot/frame phase timing. All clock reads go through nowMs() (boot
  // monotonic clock) or rawNowMs() (raw unheld wall clock), never Date.now,
  // and every helper fails closed to a finite number when a clock is missing
  // or throws.
  function safePhaseNowMs() {
    try {
      const v = nowMs();
      return typeof v === 'number' && Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  }

  // Raw wall monotonic instant for `bootTotalMs` (boot start -> first presented
  // frame, real wall ms). `rawNowMs()` is already raw/unheld in live mode; under
  // `virtualTime` the boot clock pins `rawNow()` to the virtual instant, so read
  // the raw source chain there to measure real wall time even in virtual mode.
  function rawWallNowMs() {
    try {
      const clock = ensureBootClock();
      if (clock && typeof clock.isVirtual === 'function' && clock.isVirtual()) {
        const src = readClockSource();
        if (typeof src === 'number' && Number.isFinite(src)) return src;
      }
    } catch {
      // Fall through to rawNowMs().
    }
    try {
      const raw = rawNowMs();
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    } catch {
      // Clock unavailable: fall back to finite 0 below.
    }
    return 0;
  }

  function elapsedOrZero(start, end) {
    if (typeof start !== 'number' || !Number.isFinite(start) || typeof end !== 'number' || !Number.isFinite(end)) return 0;
    const delta = end - start;
    return Number.isFinite(delta) && delta > 0 ? delta : 0;
  }

  function finiteNonNegOrNull(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  }

  function safeReadProp(obj, key) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
    try {
      return obj[key];
    } catch {
      return undefined;
    }
  }

  const bootStartWallMs = rawWallNowMs();
  let bootTotalMsLatched = null;
  let firstLayoutMs = null;
  let lastMeasuredLayoutMs = null;
  let lastMeasuredStyleMs = null;
  let phaseTickActive = false;
  let tickLayoutMs = 0;
  let tickLayoutCalls = 0;
  let tickStyleMs = 0;
  let tickStyleCalls = 0;
  let lastFramePhase = null;
  let phaseTimingHooks = null;

  function noteMeasuredLayout(durationMs) {
    lastMeasuredLayoutMs = durationMs;
    if (firstLayoutMs === null) firstLayoutMs = durationMs;
  }

  // Builds the boot timing summary: preserves assembly mount fields
  // (`bootPrewarmMs`, `mountMs`, `firstFrameMs`) and adds `bootTotalMs` (raw wall
  // monotonic ms from boot start to first presented frame; until then reports
  // elapsed-so-far so it is always finite), `bootMs` (alias of `bootTotalMs`),
  // `layoutFirstMs` (first layout pass duration on the `nowMs()` boot clock),
  // `layoutLastMs` (last measured layout pass, persists across clean frames),
  // plus the latest tick's `frameMs`/`layoutMs`/`styleMs`/`buildMs`/`uploadMs`/`drawMs` split.
  function buildTimingSummary(baseTiming) {
    const p = lastFramePhase;
    const totalMs = bootTotalMsLatched !== null
      ? bootTotalMsLatched
      : elapsedOrZero(bootStartWallMs, rawWallNowMs());
    return {
      bootPrewarmMs: finiteNonNegOrNull(safeReadProp(baseTiming, 'bootPrewarmMs')),
      mountMs: finiteNonNegOrNull(safeReadProp(baseTiming, 'mountMs')),
      firstFrameMs: finiteNonNegOrNull(safeReadProp(baseTiming, 'firstFrameMs')),
      bootTotalMs: totalMs,
      bootMs: totalMs,
      layoutFirstMs: firstLayoutMs,
      layoutLastMs: lastMeasuredLayoutMs,
      frameMs: p ? p.frameMs : null,
      layoutMs: p ? p.layoutMs : (lastMeasuredLayoutMs !== null ? lastMeasuredLayoutMs : 0),
      layoutRan: p ? p.layoutRan : false,
      styleMs: p ? p.styleMs : null,
      buildMs: p ? p.buildMs : null,
      uploadMs: p ? p.uploadMs : null,
      drawMs: p ? p.drawMs : null,
    };
  }

  function enrichAssemblyLastFrame(lf) {
    if (!lf || typeof lf !== 'object') lf = {};
    try {
      const out = { ...lf };
      const reported = finiteNonNegOrNull(safeReadProp(lf, 'layoutMs'));
      const layoutRan = reported !== null || (lastFramePhase ? lastFramePhase.layoutRan : false);
      out.layoutMs = reported !== null
        ? reported
        : (lastFramePhase && lastFramePhase.layoutRan ? lastFramePhase.layoutMs : (lastMeasuredLayoutMs !== null ? lastMeasuredLayoutMs : 0));
      if (!Object.prototype.hasOwnProperty.call(out, 'layoutRan')) out.layoutRan = layoutRan;
      if (!Object.prototype.hasOwnProperty.call(out, 'styleMs')) out.styleMs = lastFramePhase ? lastFramePhase.styleMs : lastMeasuredStyleMs;
      return out;
    } catch {
      return { layoutMs: lastMeasuredLayoutMs !== null ? lastMeasuredLayoutMs : 0, layoutRan: lastMeasuredLayoutMs !== null };
    }
  }

  function enrichAssemblyBlock(block) {
    if (!block || typeof block !== 'object') return block;
    try {
      const out = { ...block };
      out.timing = buildTimingSummary(safeReadProp(block, 'timing'));
      out.lastFrame = enrichAssemblyLastFrame(safeReadProp(block, 'lastFrame'));
      return out;
    } catch {
      return {
        timing: buildTimingSummary(null),
        lastFrame: { layoutMs: lastMeasuredLayoutMs !== null ? lastMeasuredLayoutMs : 0, layoutRan: lastMeasuredLayoutMs !== null },
      };
    }
  }

  function enrichPublishedDiagnosticsSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return snapshot;
    try {
      const out = { ...snapshot };
      out.timing = buildTimingSummary(safeReadProp(snapshot, 'timing'));
      const rawLf = safeReadProp(snapshot, 'lastFrame');
      if (rawLf && typeof rawLf === 'object') {
        const lf = enrichAssemblyLastFrame(rawLf);
        lf.layoutRan = safeReadProp(rawLf, 'layoutMs') !== null || (lastFramePhase ? lastFramePhase.layoutRan : false);
        out.lastFrame = lf;
      }
      return out;
    } catch {
      return snapshot;
    }
  }

  // Finalizes a frame result into `boot.lastFrame` with non-null finite `layoutMs`
  // (0 when layout did not run; `layoutRan` distinguishes skipped from zero-cost),
  // plus `layoutRan`, `frameMs`, `styleMs` and `buildMs`/`uploadMs`/`drawMs`
  // passthrough from the assembly result, and an additive `timing` summary.
  function publishLastFrame(frame, assemblyResult, tickStartMs) {
    const asmLayoutMs = finiteNonNegOrNull(safeReadProp(assemblyResult, 'layoutMs'));
    const layoutRan = tickLayoutCalls > 0 || asmLayoutMs !== null;
    const layoutMs = tickLayoutCalls > 0 ? tickLayoutMs : (asmLayoutMs !== null ? asmLayoutMs : 0);
    const asmFrameMs = finiteNonNegOrNull(safeReadProp(assemblyResult, 'frameMs'));
    const frameMs = asmFrameMs !== null ? asmFrameMs : elapsedOrZero(tickStartMs, safePhaseNowMs());
    const styleMs = tickStyleCalls > 0 ? tickStyleMs : 0;
    const buildMs = finiteNonNegOrNull(safeReadProp(assemblyResult, 'buildMs'));
    const uploadMs = finiteNonNegOrNull(safeReadProp(assemblyResult, 'uploadMs'));
    const drawMs = finiteNonNegOrNull(safeReadProp(assemblyResult, 'drawMs'));
    lastFramePhase = { frameMs, layoutMs, layoutRan: !!layoutRan, styleMs, buildMs, uploadMs, drawMs };
    const timing = buildTimingSummary(null);
    if (frame && typeof frame === 'object') {
      try {
        frame.layoutMs = layoutMs;
        frame.layoutRan = !!layoutRan;
        frame.styleMs = styleMs;
        frame.frameMs = frameMs;
        frame.buildMs = buildMs;
        frame.uploadMs = uploadMs;
        frame.drawMs = drawMs;
        frame.timing = timing;
      } catch {
        // Frozen result object: still expose fields via getDiagnostics().
      }
    }
    if (bootTotalMsLatched === null && safeReadProp(frame, 'rendered') === true) {
      bootTotalMsLatched = elapsedOrZero(bootStartWallMs, rawWallNowMs());
      timing.bootTotalMs = bootTotalMsLatched;
      timing.bootMs = bootTotalMsLatched;
    }
    boot.lastFrame = frame;
    boot.timing = timing;
    return frame;
  }

  function wrapTimedMethod(target, methodName, onDuration, onError) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return null;
    let original;
    try { original = target[methodName]; } catch { return null; }
    if (typeof original !== 'function') return null;
    const wrapped = function timedPhaseCall(...args) {
      const t0 = safePhaseNowMs();
      let out;
      try {
        out = original.apply(this, args);
      } catch (err) {
        const d = elapsedOrZero(t0, safePhaseNowMs());
        if (onError) onError(d);
        throw err;
      }
      onDuration(elapsedOrZero(t0, safePhaseNowMs()));
      return out;
    };
    try {
      target[methodName] = wrapped;
      if (target[methodName] !== wrapped) return null;
    } catch {
      return null;
    }
    return { target, methodName, original, wrapped };
  }

  function wrapPlainMethod(target, methodName, transform) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return null;
    let original;
    try { original = target[methodName]; } catch { return null; }
    if (typeof original !== 'function') return null;
    const wrapped = function wrappedStatsCall(...args) {
      const out = original.apply(this, args);
      try {
        return transform(out);
      } catch {
        return out;
      }
    };
    try {
      target[methodName] = wrapped;
      if (target[methodName] !== wrapped) return null;
    } catch {
      return null;
    }
    return { target, methodName, original, wrapped };
  }

  // Installed after layoutFeedback.attachAssembly / resolverEnvWrap so these
  // wrappers sit outermost, and restored FIRST in cleanupResources() so each
  // inner wrapper's identity-checked restore runs.
  function installPhaseTimingHooks(targetHandle) {
    if (phaseTimingHooks) return;
    const unwinds = [];
    try {
      const engine = targetHandle ? targetHandle.layoutEngine : null;
      const layoutUnwind = wrapTimedMethod(engine, 'layoutTree', (d) => {
        noteMeasuredLayout(d);
        if (phaseTickActive) {
          tickLayoutMs += d;
          tickLayoutCalls += 1;
        }
      }, (d) => {
        noteMeasuredLayout(d);
        if (phaseTickActive) {
          tickLayoutMs += d;
          tickLayoutCalls += 1;
        }
      });
      if (layoutUnwind) unwinds.push(layoutUnwind);

      const resolver = targetHandle ? targetHandle.styleResolver : null;
      for (const methodName of ['resolveTree', 'resolveDirty']) {
        const styleUnwind = wrapTimedMethod(resolver, methodName, (d) => {
          lastMeasuredStyleMs = d;
          if (phaseTickActive) {
            tickStyleMs += d;
            tickStyleCalls += 1;
          }
        }, (d) => {
          if (phaseTickActive) {
            tickStyleMs += d;
            tickStyleCalls += 1;
          }
        });
        if (styleUnwind) unwinds.push(styleUnwind);
      }

      const statsUnwind = wrapPlainMethod(targetHandle, 'getStats', (out) => enrichAssemblyBlock(out));
      if (statsUnwind) unwinds.push(statsUnwind);
      const diagUnwind = wrapPlainMethod(targetHandle, 'diagnostics', (out) => enrichAssemblyBlock(out));
      if (diagUnwind) unwinds.push(diagUnwind);
    } catch {
      // Best-effort instrumentation: never fail assembly setup.
    }
    phaseTimingHooks = { unwinds };
  }

  function restorePhaseTimingHooks() {
    const record = phaseTimingHooks;
    phaseTimingHooks = null;
    if (!record) return;
    for (let i = record.unwinds.length - 1; i >= 0; i -= 1) {
      const u = record.unwinds[i];
      try {
        if (u.target[u.methodName] === u.wrapped) u.target[u.methodName] = u.original;
      } catch {
        // Best-effort restore.
      }
    }
  }

  // M763: current held gap in raw-wall ms (0 while not held). After a
  // release the accumulated gap lives in clock.holdOffsetMs (getStats);
  // the boot-level mirrors below keep the last episode's gap readable.
  function clockHoldGapMs() {
    if (!clockHoldActive) return 0;
    const frozen = clockHoldSinceRawMs;
    if (frozen === null) return 0;
    // The absorbed tick candidate is the raw standpoint while held: in
    // virtual mode rawNow() IS the frozen instant, so the gap must come
    // from the last candidate the clock absorbed (lastCandidateRaw).
    const clock = ensureBootClock();
    const hs = clock && typeof clock.holdStats === 'function' ? clock.holdStats() : null;
    const cand = hs && typeof hs.lastCandidateRaw === 'number' ? hs.lastCandidateRaw : rawNowMs();
    return Math.max(0, cand - frozen);
  }

  function engageClockHold(firstGatedTs) {
    if (cfg.holdClockWhileMediaGated !== true || clockHoldActive) return;
    const clock = ensureBootClock();
    if (!clock || typeof clock.holdAt !== 'function') return;
    clock.holdAt(firstGatedTs);
    clockHoldActive = true;
    // Anchor on the freeze instant (the candidate axis ticks arrive on);
    // rawNowMs() would drift off-axis under explicit live timestamps.
    // holdAt resolved the raw freeze (heldRawBaseMs = raw freeze) — anchor
    // boot bookkeeping on it so repeat episodes stay raw-vs-raw (M763 r2;
    // firstGatedTs is already game-visible there, so gap math would fold
    // the prior offset a second time).
    const hs = typeof clock.holdStats === 'function' ? clock.holdStats() : null;
    const rawFreeze = hs && typeof hs.lastCandidateRaw === 'number' ? hs.lastCandidateRaw : null;
    clockHoldSinceRawMs = rawFreeze !== null
      ? rawFreeze
      : (typeof firstGatedTs === 'number' && Number.isFinite(firstGatedTs)
        ? firstGatedTs
        : rawNowMs());
    clockHoldTicks = 0;
    clockHoldLastGapMs = 0;
  }

  function releaseClockHold(atRawTs) {
    if (!clockHoldActive) return 0;
    const frozen = clockHoldSinceRawMs;
    const clock = ensureBootClock();
    const hs = clock && typeof clock.holdStats === 'function' ? clock.holdStats() : null;
    let rawAt = typeof atRawTs === 'number' && Number.isFinite(atRawTs) ? atRawTs : null;
    if (rawAt === null) {
      rawAt = hs && typeof hs.lastCandidateRaw === 'number' ? hs.lastCandidateRaw : rawNowMs();
    }
    let gap = 0;
    if (frozen !== null && rawAt > frozen) gap = rawAt - frozen;
    else if (frozen !== null && hs && typeof hs.lastCandidateRaw === 'number' && hs.lastCandidateRaw > frozen) {
      gap = hs.lastCandidateRaw - frozen;
    }
    clockHoldLastGapMs = gap;
    clockHoldTotalMs += gap;
    if (clock && typeof clock.releaseHold === 'function') {
      try { clock.releaseHold(rawAt); } catch { /* bookkeeping below still stands */ }
    }
    clockHoldActive = false;
    clockHoldSinceRawMs = null;
    clockHoldTicks = 0;
    return gap;
  }

  function checkDisposed(stage) {
    if (disposed) {
      throw airWebBootError(CODES.DISPOSED, `air-web-boot: ${stage} aborted because the boot instance was disposed`);
    }
  }

  function safeAreaInsetsFromSource(source, width, height) {
    if (!source || typeof source !== 'object') return null;
    // `normalizeSafeAreaInsetsInput` reads a bare `{top,right,bottom,left}`
    // map as inset distances and a `safeArea`-nested / wx-marked rect against
    // the window size; a `safeAreaInsets` wrapper needs unwrapping first
    // (the canonical normalizer does not descend into it). For wx rects the
    // rect's own windowWidth/windowHeight win over the caller hint: a
    // mid-render refresh at a drifting host size (e.g. readLiveViewport
    // syncing the closure viewport from host.getViewport) must not derive
    // the rect against the wrong window and throw to zeros.
    const rectWindow = (candidate) => {
      if (!candidate || typeof candidate !== 'object') return null;
      const w = Number(candidate.windowWidth);
      const h = Number(candidate.windowHeight);
      return Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0 ? { width: w, height: h } : null;
    };
    const hintFor = (value) => rectWindow(value)
      || rectWindow(value && typeof value === 'object' ? value.safeArea : null)
      || (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
        ? { width, height }
        : undefined);
    try {
      if (source.safeAreaInsets && typeof source.safeAreaInsets === 'object' && !source.safeArea) {
        const normalized = normalizeSafeAreaInsetsInput(
          source.safeAreaInsets,
          hintFor(source.safeAreaInsets),
        );
        return { ...normalized };
      }
      const normalized = normalizeSafeAreaInsetsInput(source, hintFor(source));
      return { ...normalized };
    } catch {
      return null;
    }
  }

  function hasAnySafeAreaSource(source) {
    if (!source || typeof source !== 'object') return false;
    if (source.safeAreaInsets || source.safeArea || source['safe-area'] || source.insets) return true;
    if (source.env && typeof source.env === 'object' && hasAnySafeAreaSource(source.env)) return true;
    return SAFE_AREA_EDGES.some((edge) => (
      source[edge] !== undefined
      || source[`safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`] !== undefined
      || source[`safe-area-inset-${edge}`] !== undefined
    ));
  }

  function anyInsetPositive(insets) {
    return SAFE_AREA_EDGES.some((edge) => insets && insets[edge] > 0);
  }

  function resolveViewportSafeAreaInsets(width, height) {
    const optionValue = cfg.viewportExplicit
      && cfg.viewportOption
      && typeof cfg.viewportOption === 'object'
      ? cfg.viewportOption
      : null;
    const fromViewport = optionValue ? safeAreaInsetsFromSource(optionValue, width, height) : null;
    if (fromViewport && (anyInsetPositive(fromViewport) || hasAnySafeAreaSource(optionValue))) return fromViewport;
    if (cfg.safeAreaInsetsOption) {
      const fromOption = safeAreaInsetsFromSource(cfg.safeAreaInsetsOption, width, height);
      if (fromOption) return fromOption;
    }
    if (cfg.safeAreaOption) {
      const fromOption = safeAreaInsetsFromSource({ safeArea: cfg.safeAreaOption }, width, height);
      if (fromOption) return fromOption;
    }
    const fromOptionsFlat = safeAreaInsetsFromSource(options, width, height);
    if (fromOptionsFlat && (anyInsetPositive(fromOptionsFlat) || hasAnySafeAreaSource(options))) {
      return fromOptionsFlat;
    }
    const fromHostViewport = host && typeof host.getViewport === 'function'
      ? (() => { try { return host.getViewport(); } catch { return null; } })()
      : null;
    const hostInsets = safeAreaInsetsFromSource(fromHostViewport, width, height);
    if (hostInsets && (anyInsetPositive(hostInsets) || hasAnySafeAreaSource(fromHostViewport))) return hostInsets;
    const hostMedia = host && typeof host.getMediaState === 'function'
      ? (() => { try { return host.getMediaState(); } catch { return null; } })()
      : null;
    const mediaInsets = safeAreaInsetsFromSource(hostMedia, width, height);
    if (mediaInsets && (anyInsetPositive(mediaInsets) || hasAnySafeAreaSource(hostMedia))) return mediaInsets;
    const envInsets = safeAreaInsetsFromSource(hasAnySafeAreaSource(env) ? env : null, width, height);
    if (envInsets && (anyInsetPositive(envInsets) || hasAnySafeAreaSource(env))) {
      // An env-level `safeArea` rect without window geometry yet derives
      // zeros here; keep walking so the wx leg below (which carries the
      // window size) can still supply the real insets.
      if (anyInsetPositive(envInsets)) return envInsets;
    }
    const envWindow = env && env.window && typeof env.window === 'object' ? env.window : null;
    const windowInsets = envWindow && hasAnySafeAreaSource(envWindow)
      ? safeAreaInsetsFromSource(envWindow, width, height)
      : null;
    if (windowInsets && anyInsetPositive(windowInsets)) return windowInsets;
    const wxValue = env && env.wx && typeof env.wx.getSystemInfoSync === 'function'
      ? (() => {
        if (wxSafeAreaCache && wxSafeAreaCache.width === width && wxSafeAreaCache.height === height) return wxSafeAreaCache.value;
        try {
          const value = env.wx.getSystemInfoSync();
          wxSafeAreaCache = { width, height, value };
          return value;
        } catch { return null; }
      })()
      : null;
    const wxInsets = safeAreaInsetsFromSource(wxValue, width, height);
    if (wxInsets && (anyInsetPositive(wxInsets) || hasAnySafeAreaSource(wxValue))) return wxInsets;
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }

  function viewportWithSafeArea() {
    return {
      ...viewport,
      env: {
        safeAreaInsets: { ...safeAreaInsets },
        safeAreaInsetTop: safeAreaInsets.top,
        safeAreaInsetRight: safeAreaInsets.right,
        safeAreaInsetBottom: safeAreaInsets.bottom,
        safeAreaInsetLeft: safeAreaInsets.left,
        'safe-area-inset-top': safeAreaInsets.top,
        'safe-area-inset-right': safeAreaInsets.right,
        'safe-area-inset-bottom': safeAreaInsets.bottom,
        'safe-area-inset-left': safeAreaInsets.left,
      },
      safeAreaInsets: { ...safeAreaInsets },
      safeAreaInsetTop: safeAreaInsets.top,
      safeAreaInsetRight: safeAreaInsets.right,
      safeAreaInsetBottom: safeAreaInsets.bottom,
      safeAreaInsetLeft: safeAreaInsets.left,
      'safe-area-inset-top': safeAreaInsets.top,
      'safe-area-inset-right': safeAreaInsets.right,
      'safe-area-inset-bottom': safeAreaInsets.bottom,
      'safe-area-inset-left': safeAreaInsets.left,
    };
  }

  function refreshSafeAreaInsets(width, height) {
    const next = resolveViewportSafeAreaInsets(width, height);
    const changed = !sameSafeAreaInsets(safeAreaInsets, next);
    safeAreaInsets = next;
    if (changed) {
      const resolver = handle && handle.styleResolver && typeof handle.styleResolver === 'object'
        ? handle.styleResolver
        : null;
      if (resolver && typeof resolver.invalidateAll === 'function') {
        try { resolver.invalidateAll(); } catch { /* best-effort; next resolve re-reads */ }
      }
    }
    return { ...next };
  }

  function sameSafeAreaInsets(a, b) {
    return !!a && !!b
      && a.top === b.top
      && a.right === b.right
      && a.bottom === b.bottom
      && a.left === b.left;
  }

  function readLiveViewport() {
    const live = readPlatformViewport(host, viewport);
    if (live) viewport = { width: live.width, height: live.height, dpr: live.dpr };
    refreshSafeAreaInsets(viewport.width, viewport.height);
    return { ...viewport };
  }

  // The viewport the boot has actually applied: the virtual window size webhost holds
  // (boot.viewport mirrors it). The closure `viewport` alone must not be trusted for change
  // detection: readLiveViewport() syncs it from host.getViewport() on query paths without
  // applying the size to webhost/canvas, so comparing against it would treat a genuine host
  // resize to that size as a duplicate and drop it (M561 review round 1).
  function appliedViewport() {
    if (webhost && typeof webhost.getViewport === 'function') {
      try {
        const parsed = normalizeViewportInput(webhost.getViewport());
        if (parsed) return parsed;
      } catch {
        // Fall back to the boot viewport below.
      }
    }
    const bootViewport = normalizeViewportInput(boot.viewport);
    if (bootViewport) return bootViewport;
    return { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
  }

  function currentViewportForAssembly() {
    return viewportWithSafeArea();
  }

  function explicitContextAttributes() {
    const nested = isObjectLike(options.hostOptions) && !Array.isArray(options.hostOptions) ? options.hostOptions : null;
    if (options.contextAttributes !== undefined) {
      return isObjectLike(options.contextAttributes) && !Array.isArray(options.contextAttributes)
        ? options.contextAttributes : null;
    }
    if (nested && nested.contextAttributes !== undefined) {
      return isObjectLike(nested.contextAttributes) && !Array.isArray(nested.contextAttributes)
        ? nested.contextAttributes : null;
    }
    return null;
  }

  function mergeRequestedContextAttributes(requested) {
    const merged = { ...BOOT_WEBGL2_CONTEXT_ATTRIBUTES, ...(requested || {}) };
    const explicit = explicitContextAttributes();
    if (explicit) {
      for (const key of Object.keys(explicit)) merged[key] = explicit[key];
    }
    return merged;
  }

  function hostCurrentContextAttributes() {
    if (host && typeof host.getContextAttributes === 'function') {
      try {
        const attrs = host.getContextAttributes();
        if (attrs && typeof attrs === 'object') return attrs;
      } catch {
        // Fall through to the creation-time options.
      }
    }
    return hostCreationOptions && isObjectLike(hostCreationOptions.contextAttributes)
      ? hostCreationOptions.contextAttributes
      : null;
  }

  function canRecreateOwnedHost() {
    return ownsHost && !disposed && !cfg.host && !handle && !inputBridge && !resizeUnsubscribe && !presenter
      && typeof deps.getSharedWebGL2 !== 'function' && typeof options.getSharedWebGL2 !== 'function'
      && !!host && typeof host.getWebGL2Context === 'function'
      && !(hostCreationOptions && hostCreationOptions.gl !== undefined);
  }

  // Recreate the owned BrowserHost with merged context attributes before the shared WebGL2
  // context exists (game scripts run before the assembly/renderer/input subscribe to the
  // host). The existing screen canvas is reused through `options.canvas`.
  function tryRecreateHostForContextAttributes(requested) {
    if (!requested || !canRecreateOwnedHost()) return false;
    const desired = mergeRequestedContextAttributes(requested);
    const current = hostCurrentContextAttributes();
    let same = !!current;
    if (same) {
      for (const key of Object.keys(desired)) {
        if (current[key] !== desired[key]) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;
    const nextOptions = { ...(hostCreationOptions || {}), contextAttributes: desired };
    if (nextOptions.canvas === undefined && boot.screenCanvas) nextOptions.canvas = boot.screenCanvas;
    let nextHost = null;
    try {
      nextHost = hostFactory ? hostFactory(env, nextOptions) : createBrowserHost(env, nextOptions);
    } catch {
      return false;
    }
    if (!nextHost || typeof nextHost !== 'object') return false;
    let check;
    try {
      check = validatePlatform(nextHost);
    } catch {
      check = { ok: false };
    }
    if (!check || !check.ok) return false;
    host = nextHost;
    hostCreationOptions = nextOptions;
    boot.platform = host;
    boot.ownsHost = true;
    sharedGlState = { attempted: false, gl: null, error: null };
    applyScreenCanvasSizing();
    return true;
  }

  function getSharedGL(requestAttrs) {
    if (sharedGlState.attempted) {
      if (sharedGlState.gl) return sharedGlState.gl;
      // M1220: a cached failure with no live context is NOT final. The
      // previous latch replayed sharedGlState.error on every later call,
      // so one transient host failure poisoned WebGL for the whole page
      // (Three's default-attributes retry still failed, clash M1219).
      // Fall through and retry acquisition; the last error stays
      // recorded in sharedGlState.error for diagnostics until a retry
      // succeeds or replaces it.
      sharedGlState.error = null;
    }
    sharedGlState.attempted = true;
    try {
      let gl = null;
      if (typeof deps.getSharedWebGL2 === 'function') gl = deps.getSharedWebGL2(host);
      else if (typeof options.getSharedWebGL2 === 'function') gl = options.getSharedWebGL2(host);
      else {
        const requested = filterRequestedContextAttributes(requestAttrs);
        if (requested) tryRecreateHostForContextAttributes(requested);
        if (!host || typeof host.getWebGL2Context !== 'function') {
          throw new Error('WebGL2 context is unavailable from the host platform');
        }
        gl = host.getWebGL2Context();
      }
      if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
        throw new Error('WebGL2 context is unavailable from the host platform');
      }
      if (backend && typeof backend.getHostCanvas === 'function') {
        try {
          glSourceUnwrap = installGlSourceUnwrap(gl, backend);
          boot.glSourceUnwrap = glSourceUnwrap;
        } catch (err) {
          pushError({ phase: 'gl-source-unwrap', message: errorMessage(err) });
        }
      }
      // M990: viewport proxy for the letterbox sub-rect (webgl2-3d shared mode
      // only; installed once, identity until an owner rect is known).
      if (resolvedMode === 'webgl2-3d') {
        try {
          installGlViewportProxy(gl);
        } catch (err) {
          pushError({ phase: 'canvas-letterbox', message: errorMessage(err) });
        }
      }
      sharedGlState.gl = gl;
      sharedGlState.error = null;
      return gl;
    } catch (err) {
      // M1220: keep the error for diagnostics, but clear `attempted` so
      // the NEXT call retries instead of replaying this stale failure.
      sharedGlState.error = err;
      sharedGlState.attempted = false;
      throw err;
    }
  }

  function resolveEvaluator() {
    const candidate = typeof options.evaluator === 'function'
      ? options.evaluator
      : (typeof deps.evaluate === 'function'
        ? deps.evaluate
        : (typeof env.evaluateScript === 'function' ? (code, win, meta) => env.evaluateScript(code, win, meta) : null));
    return candidate;
  }

  function restoreRendererHooks() {
    if (!rendererHookRecord) return;
    const record = rendererHookRecord;
    rendererHookRecord = null;
    try {
      if (record.wrappedBegin && record.renderer && record.renderer.beginFrame === record.wrappedBegin) {
        record.renderer.beginFrame = record.originalBegin;
      }
    } catch {
      // Best-effort restore.
    }
    try {
      if (record.wrappedDrawPlan && record.renderer && record.renderer.drawPlan === record.wrappedDrawPlan) {
        record.renderer.drawPlan = record.originalDrawPlan;
      }
    } catch {
      // Best-effort restore.
    }
    try {
      if (record.wrappedEndFrame && record.renderer && record.renderer.endFrame === record.wrappedEndFrame) {
        record.renderer.endFrame = record.originalEndFrame;
      }
    } catch {
      // Best-effort restore.
    }
  }

  function resolveHostOptions() {
    const out = {};
    const nested = isObjectLike(options.hostOptions) && !Array.isArray(options.hostOptions) ? options.hostOptions : null;
    if (nested) {
      for (const key of ['contextAttributes', 'canvas', 'gl']) {
        if (nested[key] !== undefined) out[key] = nested[key];
      }
    }
    if (options.contextAttributes !== undefined) out.contextAttributes = options.contextAttributes;
    if (options.canvas !== undefined) out.canvas = options.canvas;
    else if (options.screenCanvas !== undefined) out.canvas = options.screenCanvas;
    if (options.gl !== undefined) out.gl = options.gl;
    if (out.gl === undefined && out.contextAttributes === undefined) {
      // Owned host: default to 3D-appropriate WebGL2 context attributes so games rendering
      // to the default framebuffer keep depth testing/antialiasing unless overridden.
      out.contextAttributes = { ...BOOT_WEBGL2_CONTEXT_ATTRIBUTES };
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  // ---------------------------------------------------------------------------
  // M990 letterbox geometry (webgl2-3d shared mode only)
  //
  // Invariant: ONE native canvas displays both the game's 3D pass and the AIR
  // UI overlay, while the game's virtual canvas may sit in a letterbox rect
  // strictly inside the viewport (boxhead: virtual canvas 1000x750 at
  // viewport (0,75) inside a 1000x900 viewport — M937 §3.2/§4.4). Chrome keeps
  // two surfaces: the game canvas element at its CSS rect, HTML HUD above it.
  // On the shared surface this reconciles with a full-viewport native canvas:
  //   - Native CSS box stays full-viewport (fixed 0,0,vpW,vpH) and the native
  //     backing store stays viewport*dpr, so AIR overlay coordinates (which
  //     `renderer` maps 1:1 from viewport CSS px into pixelWidth/pixelHeight)
  //     and HUD in the letterbox bars (y < 75) land on the same screen pixels
  //     as Chrome — the native canvas is never CSS-offset or shrunk.
  //   - The game's GL commands target a sub-rectangle of that buffer: a
  //     viewport proxy on the shared context translates/scales the game's
  //     default-framebuffer viewport() into the virtual canvas layout rect
  //     scaled by the backing-store ratio (native px per virtual backing px),
  //     with GL-origin (bottom-left) conversion. Non-default framebuffers
  //     pass through untouched. AIR's own overlay passes are untouched too:
  //     the proxy is disarmed for exactly the calls AIR issues itself (its
  //     viewport() calls arrive through the same patched function — a bypass
  //     flag distinguishes them). The renderer's `_restoreContextState` also
  //     re-installs the game's saved viewport — the snapshot
  //     (`getParameter(VIEWPORT)` at beginFrame) holds the already-mapped
  //     native rect, so that restore must bypass too: boot wraps the
  //     renderer's `endFrame` in the same bypass, and AIR's own
  //     `_applyBatchScissor` calls (inside drawPlan) are bypassed likewise.
  //   - `gl.scissor` gets the identical treatment (same mapping, same
  //     FBO/bypass/identity rules): a game scissor test denominates its box
  //     in virtual backing px, and the native clip must land on the
  //     letterbox sub-rect, not on viewport px.
  //   - The proxy is an installer-owned patch on the shared/host context:
  //     `dispose()` (or a failed init's cleanup) restores the original
  //     `viewport`/`scissor`, clears the markers, and drops the doc
  //     `_canvasSizeHook`, so a later owner of the same context never
  //     inherits a stale mapping. Install is identity-guarded, so a second
  //     boot on the same context reuses the one live proxy instead of
  //     stacking a second wrap.
  //   - `canvas.width/height` writes on the owning virtual canvas sync the
  //     native backing size (via the doc-level `_canvasSizeHook` installed
  //     below): the native canvas takes the virtual backing size exactly like
  //     Chrome resizes the element's own buffer when Three.js calls
  //     `renderer.setSize(w, h)` + `setPixelRatio(p)`. The last known layout
  //     rect is kept so the next `applyScreenCanvasSizing()` restores the
  //     full-viewport backing (a native resize clears the buffer; the game
  //     redraws next frame).
  // Full-viewport (non-letterbox) games — layout rect == viewport rect, or
  // no layout yet — keep the pre-M990 behavior byte-for-byte: ratio 1, offset
  // 0, and the proxy is never installed.
  // ---------------------------------------------------------------------------

  // Layout rect of a virtual node as {x,y,width,height} CSS px (logical),
  // tolerant of every provider shape; null when unknown/invalid. The
  // provider's `clipRect` (ancestor clipping) is deliberately ignored: the
  // letterbox rect is the element's own box, matching Chrome's canvas CSS box.
  function readVirtualLayoutRect(node) {
    if (!node || typeof node !== 'object') return null;
    let raw = null;
    try {
      if (layoutFeedback && typeof layoutFeedback.getRect === 'function') raw = layoutFeedback.getRect(node);
    } catch {
      raw = null;
    }
    if (!raw || typeof raw !== 'object') {
      try {
        raw = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
      } catch {
        raw = null;
      }
    }
    if (!raw || typeof raw !== 'object') return null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    let x = num(raw.x) !== null ? num(raw.x) : num(raw.left);
    let y = num(raw.y) !== null ? num(raw.y) : num(raw.top);
    let w = num(raw.width) !== null ? num(raw.width) : num(raw.w);
    let h = num(raw.height) !== null ? num(raw.height) : num(raw.h);
    if (w === null && num(raw.left) !== null && num(raw.right) !== null) w = num(raw.right) - num(raw.left);
    if (h === null && num(raw.top) !== null && num(raw.bottom) !== null) h = num(raw.bottom) - num(raw.top);
    if (x === null && num(raw.right) !== null && w !== null) x = num(raw.right) - w;
    if (y === null && num(raw.bottom) !== null && h !== null) y = num(raw.bottom) - h;
    if (x === null || y === null || w === null || h === null) return null;
    if (!(w > 0) || !(h > 0)) return null;
    return { x, y, width: w, height: h };
  }

  function sameLetterboxRect(a, b) {
    if (!a || !b) return a === b;
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  }

  // The shared-mode geometry mapping. `backing` is the virtual canvas's own
  // backing size (attributes, px); `native` is the native canvas backing
  // size (viewport*dpr). Returns ratios (native px per virtual backing px)
  // and the GL viewport rect for a game viewport(x,y,w,h) call, or null when
  // the mapping is the identity (full-viewport / unknown geometry).
  function computeLetterboxMapping(rect, backingW, backingH, nativeW, nativeH) {
    if (!rect) return null;
    const bw = Number(backingW);
    const bh = Number(backingH);
    const nw = Number(nativeW);
    const nh = Number(nativeH);
    if (!(bw > 0) || !(bh > 0) || !(nw > 0) || !(nh > 0)) return null;
    if (!Number.isFinite(bw) || !Number.isFinite(bh) || !Number.isFinite(nw) || !Number.isFinite(nh)) return null;
    const vpW = Number(viewport.width);
    const vpH = Number(viewport.height);
    const isFullViewport = rect.x === 0 && rect.y === 0
      && rect.width === vpW && rect.height === vpH
      && nw === Math.max(1, Math.round(vpW * (Number(viewport.dpr) > 0 ? Number(viewport.dpr) : 1)))
      && nh === Math.max(1, Math.round(vpH * (Number(viewport.dpr) > 0 ? Number(viewport.dpr) : 1)));
    if (isFullViewport) return null;
    // Ratios are native px per virtual *CSS* px (rect size), not per
    // backing px: the game's viewport is denominated in its own backing
    // px, but it must land on the screen rect the element occupies. The
    // conversion game-px -> CSS-px is rect/backing (Three sizes the
    // backing to the CSS size times pixelRatio), so one game px covers
    // ratio = (native/vp) * (rect/backing) native px. At dpr=1 with
    // backing == rect CSS size the ratio is exactly 1 and the letterbox
    // maps 1:1: center (500,375 backing) -> CSS (500,450). The native
    // buffer rows are then CSS y 75..825 (GL 75..825 bottom-up in a
    // 900px buffer), leaving rows for the HUD bars untouched.
    const rectScaleX = rect.width / bw;
    const rectScaleY = rect.height / bh;
    return {
      offsetXPx: Math.round(rect.x * (nw / vpW)),
      offsetYPx: Math.round(rect.y * (nh / vpH)),
      rectHPx: Math.round(rect.height * (nh / vpH)),
      ratioX: (nw / vpW) * rectScaleX,
      ratioY: (nh / vpH) * rectScaleY,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  }

  // Viewport proxy state on the shared GL context. `bypass` marks calls AIR
  // issues itself; while bypassed, viewport() forwards verbatim. Otherwise a
  // default-framebuffer viewport(x,y,w,h) (virtual backing px) is translated
  // into the letterbox sub-rect of the native buffer (GL bottom-left origin):
  //   nx = offsetX + x*ratioX, nw = w*ratioX
  //   ny = nativeH - offsetY - rectHPx + y*ratioY, nh = h*ratioY
  // so a point at virtual-backing (x,y) (GL bottom-up in the game's own
  // buffer) maps to native GL (offsetX + x*ratioX,
  // nativeH - offsetY - rectHPx + y*ratioY) — i.e. screen CSS
  // (rect.x + x*rect.w/bw, rect.y + (bh-y)*rect.h/bh) —
  // matches Chrome: game center lands at (rect.x + rect.w/2, rect.y + rect.h/2).
  function installGlViewportProxy(gl) {
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return null;
    if (glViewportProxyState && typeof gl.viewport === 'function' && gl.viewport.__airViewportProxyState === glViewportProxyState) {
      return glViewportProxyState;
    }
    if (gl.__airViewportProxyState && typeof gl.viewport === 'function' && gl.viewport.__airViewportProxyState === gl.__airViewportProxyState) {
      glViewportProxyState = gl.__airViewportProxyState;
      return glViewportProxyState;
    }
    let original = null;
    try {
      original = gl.viewport;
    } catch {
      original = null;
    }
    if (typeof original !== 'function') return null;
    const state = {
      original,
      originalScissor: null,
      wrappedScissor: null,
      gl: null,
      bypass: false,
      mapping: null,
      nativeW: 0,
      nativeH: 0,
      result: null,
    };
    const wrapped = function airViewportProxy(x, y, w, h) {
      if (state.bypass || typeof original !== 'function') return original.call(this, x, y, w, h);
      if (!letterboxOwner) return original.call(this, x, y, w, h);
      const m = refreshLetterboxMapping(state.nativeW, state.nativeH);
      if (!m) return original.call(this, x, y, w, h);
      // Non-default framebuffer: render targets are not letterboxed.
      let boundFbo = undefined;
      let fboBinding = undefined;
      try {
        fboBinding = gl.FRAMEBUFFER_BINDING;
        boundFbo = typeof gl.getParameter === 'function' && fboBinding !== undefined ? gl.getParameter(fboBinding) : undefined;
      } catch {
        boundFbo = undefined;
      }
      if (boundFbo !== null && boundFbo !== undefined) return original.call(this, x, y, w, h);
      const nx = Math.round(m.offsetXPx + Number(x) * m.ratioX);
      const nw = Math.round(Number(w) * m.ratioX);
      // GL bottom edge of the mapped viewport: the element rect's bottom
      // sits at native row (nativeH - offsetYPx - rectHPx); the game's
      // viewport bottom edge (backing GL y) is y backing px above the
      // backing bottom (= rect bottom), i.e. y*ratioY native px higher.
      // Full-backing viewports (y=0,h=bh) land exactly on [rectBottomGL,
      // rectBottomGL+rectHPx); sub-rects convert with the same flip.
      const ny = Math.round(m.nativeH - m.offsetYPx - m.rectHPx + Number(y) * m.ratioY);
      const nh = Math.round(Number(h) * m.ratioY);
      return original.call(this, nx, ny, nw, nh);
    };
    // Scissor twin of the viewport proxy (same mapping/FBO/bypass rules):
    // a game scissor box denominates in virtual backing px, so the native
    // clip must translate into the letterbox sub-rect exactly like the
    // viewport — unproxied, a scissored pass would clip against
    // full-viewport native coordinates and bleed into the HUD bars.
    let originalScissor = null;
    try {
      originalScissor = gl.scissor;
    } catch {
      originalScissor = null;
    }
    let wrappedScissor = null;
    if (typeof originalScissor === 'function') {
      wrappedScissor = function airScissorProxy(x, y, w, h) {
        if (state.bypass || typeof originalScissor !== 'function') return originalScissor.call(this, x, y, w, h);
        if (!letterboxOwner) return originalScissor.call(this, x, y, w, h);
        const m = refreshLetterboxMapping(state.nativeW, state.nativeH);
        if (!m) return originalScissor.call(this, x, y, w, h);
        let boundFbo = undefined;
        let fboBinding = undefined;
        try {
          fboBinding = gl.FRAMEBUFFER_BINDING;
          boundFbo = typeof gl.getParameter === 'function' && fboBinding !== undefined ? gl.getParameter(fboBinding) : undefined;
        } catch {
          boundFbo = undefined;
        }
        if (boundFbo !== null && boundFbo !== undefined) return originalScissor.call(this, x, y, w, h);
        const nx = Math.round(m.offsetXPx + Number(x) * m.ratioX);
        const nw = Math.round(Number(w) * m.ratioX);
        const ny = Math.round(m.nativeH - m.offsetYPx - m.rectHPx + Number(y) * m.ratioY);
        const nh = Math.round(Number(h) * m.ratioY);
        return originalScissor.call(this, nx, ny, nw, nh);
      };
      try {
        Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
      } catch { /* marker is best-effort */ }
    }
    state.originalScissor = originalScissor;
    state.wrappedScissor = wrappedScissor;
    state.gl = gl;
    try {
      Object.defineProperty(wrapped, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
      gl.viewport = wrapped;
    } catch {
      return null;
    }
    if (wrappedScissor) {
      try {
        gl.scissor = wrappedScissor;
      } catch {
        try { gl.viewport = original; } catch { /* best-effort rollback */ }
        return null;
      }
    }
    try {
      Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
    } catch {
      try { gl.__airViewportProxyState = state; } catch { /* non-extensible context object */ }
    }
    try {
      Object.defineProperty(gl, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
    } catch {
      try { gl.__airScissorProxyState = state; } catch { /* non-extensible context object */ }
    }
    state.result = { installed: true };
    glViewportProxyState = state;
    return state;
  }

  // Undo installGlViewportProxy on the GL it owns: restore the original
  // viewport/scissor (only while our wrapper is still installed — a later
  // owner may have replaced it), clear the context markers, and drop this
  // boot's view of the mapping. Called from dispose/cleanup so a shared or
  // hosted context never keeps the letterbox mapping after this boot ends.
  function restoreGlViewportProxy() {
    const state = glViewportProxyState;
    if (!state) return false;
    glViewportProxyState = null;
    const gl = state.gl;
    if (!gl) return false;
    let restored = false;
    try {
      if (typeof gl.viewport === 'function'
        && gl.viewport.__airViewportProxyState === state
        && typeof state.original === 'function') {
        gl.viewport = state.original;
        restored = true;
      }
    } catch { /* best-effort restore */ }
    try {
      if (state.wrappedScissor && typeof gl.scissor === 'function'
        && gl.scissor.__airScissorProxyState === state
        && typeof state.originalScissor === 'function') {
        gl.scissor = state.originalScissor;
        restored = true;
      }
    } catch { /* best-effort restore */ }
    try {
      if (gl.__airViewportProxyState === state) delete gl.__airViewportProxyState;
    } catch { /* non-configurable marker: leave it */ }
    try {
      if (gl.__airScissorProxyState === state) delete gl.__airScissorProxyState;
    } catch { /* non-configurable marker: leave it */ }
    if (sharedGlState && sharedGlState.gl === gl) sharedGlState.gl = null;
    letterboxOwner = null;
    letterboxRect = null;
    state.mapping = null;
    return restored;
  }

  // Refresh the proxy mapping from the current owner rect + backing sizes.
  // Called lazily on every game viewport() (via the mapping getter below)
  // and eagerly from applyScreenCanvasSizing / the size hook, so layout or
  // resize changes are picked up without a dedicated invalidation path.
  function refreshLetterboxMapping(nativeW, nativeH) {
    const state = glViewportProxyState;
    if (!state || typeof nativeW !== 'number' || typeof nativeH !== 'number'
      || !(nativeW > 0) || !(nativeH > 0) || !Number.isFinite(nativeW) || !Number.isFinite(nativeH)) {
      if (state) state.mapping = null;
      return null;
    }
    state.nativeW = nativeW;
    state.nativeH = nativeH;
    const owner = letterboxOwner;
    if (!owner) {
      state.mapping = null;
      return null;
    }
    let rect = letterboxRect;
    const live = readVirtualLayoutRect(owner);
    if (live) {
      rect = live;
      letterboxRect = live;
    }
    let backingW = 0;
    let backingH = 0;
    try { backingW = Number(owner.width); } catch { backingW = 0; }
    try { backingH = Number(owner.height); } catch { backingH = 0; }
    const nw = Number(nativeW);
    const nh = Number(nativeH);
    const mapping = computeLetterboxMapping(rect, backingW, backingH, nw, nh);
    if (mapping) {
      mapping.backingW = backingW;
      mapping.backingH = backingH;
      mapping.nativeW = nw;
      mapping.nativeH = nh;
    }
    state.mapping = mapping;
    return mapping;
  }

  // Bypass helpers for callers wrapping AIR's own passes (drawPlan hooks): AIR's
  // viewport() calls must forward verbatim while bypassed; the game drain calls
  // run un-bypassed (the double-wrap keeps the drain cursor honest even when
  // drawPlan re-enters from game code). No state = identity.
  function withViewportProxyBypassed(fn) {
    const state = glViewportProxyState;
    if (!state) return fn();
    const prev = state.bypass;
    state.bypass = true;
    try {
      return fn();
    } finally {
      state.bypass = prev;
    }
  }

  function withViewportProxyUnbypassed(fn) {
    const state = glViewportProxyState;
    if (!state) return fn();
    const prev = state.bypass;
    state.bypass = false;
    try {
      return fn();
    } finally {
      state.bypass = prev;
    }
  }

  // Doc-level canvas width/height hook (nodes.mjs notifyCanvasBackingSize):
  // when the written element owns the shared screen canvas, sync the native
  // backing size to the virtual backing size (Chrome semantics), then let
  // applyScreenCanvasSizing restore the full-viewport backing + refresh the
  // mapping. Renderer is notified through the normal resize path only when
  // the mapping itself changes — see applyScreenCanvasSizing.
  function onVirtualCanvasSizeWrite(el) {
    if (el && el !== letterboxOwner) {
      // M1338: an isolated WebGL2 record renders into its own host-native
      // canvas; mirror Chrome's canvas.width/height drawing-buffer resize so
      // the game's first frame after setSize draws at full resolution instead
      // of being cleared later by the presenter's upload-time sync.
      try {
        if (backend && typeof backend.isWebGL2Isolated === 'function'
          && backend.isWebGL2Isolated(el) === true
          && typeof backend.syncElement === 'function') {
          backend.syncElement(el);
        }
      } catch { /* fail soft: upload-time sync still reconciles the backing */ }
      return;
    }
    if (!el || el !== letterboxOwner) return;
    const canvas = boot.screenCanvas;
    if (!canvas || typeof canvas !== 'object') return;
    let vw = 0;
    let vh = 0;
    try { vw = Number(el.width); } catch { vw = 0; }
    try { vh = Number(el.height); } catch { vh = 0; }
    if (!(vw > 0) || !(vh > 0) || !Number.isFinite(vw) || !Number.isFinite(vh)) return;
    try {
      if (canvas.width !== vw) canvas.width = vw;
    } catch { /* fail soft: diagnostics path in applyScreenCanvasSizing reports */ }
    try {
      if (canvas.height !== vh) canvas.height = vh;
    } catch { /* fail soft */ }
    applyScreenCanvasSizing();
  }

  function applyScreenCanvasSizing() {
    if (!host || typeof host.getScreenCanvas !== 'function') return null;
    let canvas;
    try {
      canvas = host.getScreenCanvas();
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
      return null;
    }
    if (!canvas || typeof canvas !== 'object') return null;
    boot.screenCanvas = canvas;
    const vp = viewport;
    const dpr = typeof vp.dpr === 'number' && Number.isFinite(vp.dpr) && vp.dpr > 0 ? vp.dpr : 1;
    const width = Math.max(1, Math.round(vp.width * dpr));
    const height = Math.max(1, Math.round(vp.height * dpr));
    try {
      if (canvas.width !== width) canvas.width = width;
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
    }
    try {
      if (canvas.height !== height) canvas.height = height;
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
    }
    const cssWidth = `${vp.width}px`;
    const cssHeight = `${vp.height}px`;
    let cssApplied = false;
    try {
      let style = canvas.style;
      if (!style || typeof style !== 'object') {
        style = {};
        try { canvas.style = style; } catch { /* read-only style host */ }
      }
      if (style && typeof style === 'object') {
        if (style.width !== cssWidth) style.width = cssWidth;
        if (style.height !== cssHeight) style.height = cssHeight;
        if (style.position !== 'fixed') style.position = 'fixed';
        if (style.left !== '0px') style.left = '0px';
        if (style.top !== '0px') style.top = '0px';
        cssApplied = true;
      }
    } catch (err) {
      pushError({ phase: 'canvas-size', message: errorMessage(err) });
    }
    // M990: in webgl2-3d shared mode the native canvas stays full-viewport
    // (above); refresh the letterbox mapping (owner rect + backing sizes)
    // and expose the geometry in diagnostics. No-op outside shared mode.
    let letterbox = null;
    if (resolvedMode === 'webgl2-3d' && letterboxOwner) {
      try {
        const live = readVirtualLayoutRect(letterboxOwner);
        if (live) letterboxRect = live;
      } catch { /* keep last known rect */ }
      letterbox = refreshLetterboxMapping(width, height);
    }
    // M990 P2-3: the `letterbox` key joins the diagnostics shape only when
    // a mapping exists, so non-shared/full-viewport consumers keep the
    // pre-M990 {width,height,cssWidth,cssHeight,dpr,cssApplied} shape.
    const info = { width, height, cssWidth, cssHeight, dpr, cssApplied };
    if (letterbox) info.letterbox = { ...letterbox };
    boot.screenCanvasSize = info;
    return info;
  }

  // M989: rewind a renderer's native GL state to its cached pre-AIR snapshot
  // on the shared WebGL2 context. The built-in renderer exposes
  // restoreRendererContextState() (non-consuming: the beginFrame snapshot
  // stays owned by endFrame); a foreign renderer without that method gets a
  // best-effort VAO unbind so its instance VAO can never stay ambient-bound
  // across the game drain. Never throws into the frame loop.
  function restoreRendererContextState(renderer) {
    if (!renderer || typeof renderer !== 'object') return false;
    try {
      if (typeof renderer.restoreRendererContextState === 'function') {
        return renderer.restoreRendererContextState() === true;
      }
      const gl = sharedGlState.gl;
      if (gl && typeof gl.bindVertexArray === 'function') {
        gl.bindVertexArray(null);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function supportsExternalGlHandoff(renderer) {
    return isSharedExternalGlActive()
      && renderer
      && typeof renderer.captureExternalGlState === 'function'
      && typeof renderer.restoreExternalGlState === 'function';
  }

  function isSharedExternalGlActive() {
    return resolvedMode === 'webgl2-3d' && Boolean(sharedGlState && sharedGlState.gl);
  }

  function externalSnapshotWithInitialDefault(gl, snap) {
    if (snap && snap.valid && snap.viewport) {
      const v = snap.viewport;
      const fbo = snap.framebuffer !== undefined ? snap.framebuffer : null;
      if (fbo === null && v[0] === 0 && v[1] === 0 && v[2] === 1 && v[3] === 1) {
        const bw = Number(gl.drawingBufferWidth);
        const bh = Number(gl.drawingBufferHeight);
        if (Number.isFinite(bw) && Number.isFinite(bh) && bw > 0 && bh > 0 && (bw > 1 || bh > 1)) {
          return {
            ...snap,
            viewport: [0, 0, Math.round(bw), Math.round(bh)],
            caps: snap.caps ? { ...snap.caps } : snap.caps,
            textures: snap.textures ? { ...snap.textures } : snap.textures,
          };
        }
      }
    }
    return snap;
  }

  let externalGlInitialDefaultDone = false;

  function snapshotSharedExternalGl(renderer, allowInitialViewportDefault) {
    const gl = sharedGlState && sharedGlState.gl;
    if (!gl || typeof renderer._snapshotContextState !== 'function') return null;
    try {
      let snap = renderer._snapshotContextState();
      if (snap && snap.valid && allowInitialViewportDefault && !externalGlInitialDefaultDone) {
        externalGlInitialDefaultDone = true;
        snap = externalSnapshotWithInitialDefault(gl, snap);
      }
      if (snap) {
        sharedGlState.externalGl = snap;
        try { renderer.captureExternalGlState(snap); } catch { /* renderer mirror best-effort */ }
      }
      return sharedGlState.externalGl;
    } catch {
      return sharedGlState.externalGl;
    }
  }

  function restoreSharedExternalGl(renderer) {
    return withViewportProxyBypassed(() => {
      try {
        return renderer.restoreExternalGlState() === true;
      } catch {
        return false;
      }
    });
  }

  function captureAndRestoreSharedExternalGlAfterDrain(renderer, completedNormally) {
    if (completedNormally || !sharedGlState.externalGl) {
      snapshotSharedExternalGl(renderer, false);
    } else if (renderer && typeof renderer.captureExternalGlState === 'function') {
      try { renderer.captureExternalGlState(sharedGlState.externalGl); } catch { /* ignore */ }
    }
    return restoreSharedExternalGl(renderer);
  }

  function resetRendererFrameCaches(renderer) {
    if (!renderer || typeof renderer !== 'object') return false;
    try {
      if ('_vaoBoundThisFrame' in renderer) renderer._vaoBoundThisFrame = false;
      if ('_stateReadyThisFrame' in renderer) renderer._stateReadyThisFrame = false;
      if ('_frameProgram' in renderer) renderer._frameProgram = null;
      if ('_frameTexture' in renderer) renderer._frameTexture = null;
      if ('_frameGradTexture' in renderer) renderer._frameGradTexture = null;
      if ('_frameClipTexture' in renderer) renderer._frameClipTexture = null;
      if ('_samplersProgram' in renderer) renderer._samplersProgram = null;
      if ('_uniformsDirty' in renderer) renderer._uniformsDirty = true;
      if ('_foreignDirty' in renderer) renderer._foreignDirty = true;
      if ('_scissorOn' in renderer) renderer._scissorOn = false;
      // M864 r2 (P2-1): re-baseline the renderer's clip-stat bookmark
      // (_trackInstanceClips _lastClip/_hasLastClip) exactly as
      // _resetFrameState does, so the suffix's first instance re-seeds
      // instead of comparing against the prefix tail across the split
      // insert. Without this, split frames inflate clipChanges by the
      // phantom prefix->suffix transition and diverge from the unsplit plan.
      if ('_hasLastClip' in renderer) renderer._hasLastClip = false;
      if ('_lastClip' in renderer && Array.isArray(renderer._lastClip)) {
        renderer._lastClip[0] = 0;
        renderer._lastClip[1] = 0;
        renderer._lastClip[2] = -1;
        renderer._lastClip[3] = 0;
      }
      return true;
    } catch {
      return false;
    }
  }

  // Force a runtime frame without invalidating the whole style tree: a STYLE-only mask
  // makes StyleResolver.resolveDirty recompute only the root entry while still marking
  // styleDirty/layoutDirty for the runtime; a null mask would invalidate every element
  // and descendant on every presented frame. This is a synthetic runtime-only mark —
  // real game DOM mutations travel exclusively through the single document dirty queue
  // (doc.flushDirtyBatch → runtime.handleDirty subscription).
  function markRootDirty(mask = DIRTY.STYLE) {
    if (!handle || !handle.root) return;
    const runtime = handle && handle.runtime;
    if (!runtime || typeof runtime.handleDirty !== 'function') return;
    try {
      runtime.handleDirty([{ node: handle.root, mask }]);
    } catch (err) {
      pushError({ phase: 'dirty-mark', message: errorMessage(err) });
    }
  }

  // M547 render-only invalidation for overlay redraw frames: ask the runtime for a render-plan
  // rebuild + redraw without style resolution or layout; a runtime without markRenderOnlyDirty
  // (or rejecting the request) keeps the previous STYLE-only root dirty mark as the fallback.
  function markOverlayDirty(reason) {
    const runtime = handle && handle.runtime;
    if (runtime && typeof runtime.markRenderOnlyDirty === 'function') {
      try {
        const result = runtime.markRenderOnlyDirty(reason);
        if (result && result.accepted === true) return { renderOnly: true, result };
      } catch (err) {
        pushError({ phase: 'dirty-mark', message: errorMessage(err) });
      }
    }
    markRootDirty();
    return { renderOnly: false, result: null };
  }

  // ---- M566 document image loader + inline SVG resource registry wiring ----

  // The resolved document base URL (<base href> aware) is cached: resolveDocumentBaseUrl walks
  // the DOM, so clean/idle frames must never re-run it. The cache is invalidated at boot setup,
  // after scripts run, and when a flushed dirty record can change which <base> is first in
  // document order (base element edits, or any structural CHILD_LIST/REMOVE/SUBTREE record on
  // an element — removals/moves dirty the parent, not the detached <base>). Pending unflushed
  // records are inspected without walking: only base-relevant pending records force a resolve,
  // and a repeated pending signature reuses the value, so img src bursts never re-walk the DOM.
  function invalidateMediaBaseUrlCache() {
    cachedMediaBaseReady = false;
    cachedMediaBaseDoc = null;
    cachedMediaBaseUrlValue = null;
    cachedMediaBasePending = null;
    cachedMediaBaseElement = null;
    cachedMediaBaseHref = null;
    cachedMediaBaseAncestors = null;
  }

  // Flushed records invalidate the cached base only when they can actually change the first
  // <base href>: a record on a <base> element, a document/fragment record, or a structural
  // record whose subtree contains a <base> (removal/move dirties the parent). Ordinary
  // structural ticks (e.g. timer textContent writes enqueue TEXT|CHILD_LIST) keep the anchor,
  // and mediaBaseUrl() then re-validates it in O(1) instead of re-walking the whole DOM. When
  // the document is known to have no <base href> anchor, any structural record may have
  // introduced one, so those still invalidate.
  function flushedRecordsMayChangeMediaBase(records) {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      const node = record && record.node ? record.node : null;
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 9 || node.nodeType === 11) return true;
      if (node.nodeType !== 1) continue;
      if (tagLowerOf(node) === 'base') return true;
      const mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? record.mask : 0;
      if ((mask & MEDIA_STRUCTURAL_MASK) === 0) continue;
      // Insertion dirties the parent, whose live subtree now contains the new <base>; a tick
      // whose subtree holds no <base> cannot have introduced one (removals/moves of the anchor
      // itself are caught by the connectivity/ancestor checks in cachedMediaBaseStillValid).
      if (subtreeContainsBase(node)) return true;
    }
    return false;
  }

  function recordMayChangeMediaBase(record) {
    const node = record && record.node ? record.node : null;
    if (!node || typeof node !== 'object') return false;
    const mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? record.mask : 0;
    if (node.nodeType === 1) {
      if ((mask & MEDIA_STRUCTURAL_MASK) !== 0) return true;
      return tagLowerOf(node) === 'base';
    }
    if (node.nodeType === 9 || node.nodeType === 11) return (mask & MEDIA_STRUCTURAL_MASK) !== 0;
    return false;
  }

  function ancestorChainOf(node) {
    const chain = [];
    let cur = node && typeof node === 'object' ? node.parentNode : null;
    let guard = 0;
    while (cur && guard < 10000) {
      chain.push(cur);
      cur = cur.parentNode;
      guard += 1;
    }
    return chain;
  }

  function sameNodeChain(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  // Walk the document once to learn the first <base href> (anchor element + href text) and its
  // resolved URL. The anchor is what later O(1) validations read; resolveDocumentBaseUrl below
  // stays the single source of truth for the resolved value.
  function scanFirstBaseElement() {
    let found = null;
    if (doc) {
      const stack = [doc];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (node.nodeType === 1 && tagLowerOf(node) === 'base') {
          const href = attrOf(node, 'href');
          if (href !== null && href.trim() !== '') {
            found = { element: node, href: href.trim() };
            break;
          }
        }
        const kids = node.childNodes;
        if (kids && typeof kids.length === 'number') {
          for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
        }
      }
    }
    return found;
  }

  // True only when the cached anchor still describes the live document: same first <base href>
  // element, still connected to the doc with the same ancestor chain, and an unchanged href
  // attribute. Any same-turn rewrite of that href (or a structural record that could introduce
  // an earlier <base>) fails validation and forces exactly one fresh walk.
  function cachedMediaBaseStillValid(pending) {
    if (!cachedMediaBaseReady || cachedMediaBaseDoc !== doc) return false;
    if (cachedMediaBaseElement) {
      const node = cachedMediaBaseElement;
      if (!isNodeConnected(node, doc)) return false;
      const href = attrOf(node, 'href');
      if (href === null || href.trim() !== cachedMediaBaseHref) return false;
      if (!sameNodeChain(ancestorChainOf(node), cachedMediaBaseAncestors)) return false;
    }
    if (pending && pending.length > 0) {
      for (let i = 0; i < pending.length; i += 2) {
        const node = pending[i];
        const mask = typeof pending[i + 1] === 'number' ? pending[i + 1] : 0;
        if (!node || typeof node !== 'object') continue;
        const nodeTag = node.nodeType === 1 ? tagLowerOf(node) : '';
        if (nodeTag === 'base') return false;
        if (node.nodeType === 9 || node.nodeType === 11) return false;
        if (node === cachedMediaBaseElement) return false;
        if (!cachedMediaBaseElement && (mask & MEDIA_STRUCTURAL_MASK) !== 0) return false;
        if ((mask & MEDIA_STRUCTURAL_MASK) !== 0 && subtreeContainsBase(node)) return false;
      }
    }
    return true;
  }

  function subtreeContainsBase(root) {
    if (!root || typeof root !== 'object') return false;
    const stack = [root];
    let guard = 0;
    while (stack.length > 0 && guard < 20000) {
      const node = stack.pop();
      guard += 1;
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 1 && tagLowerOf(node) === 'base') return true;
      const kids = node.childNodes;
      if (kids && typeof kids.length === 'number') {
        for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
      }
    }
    return false;
  }

  function pendingMediaBaseSignature() {
    let queue = null;
    try {
      queue = doc && doc._dirtyQueue ? doc._dirtyQueue : null;
    } catch {
      queue = null;
    }
    if (!Array.isArray(queue) || queue.length === 0) return null;
    let out = null;
    for (let i = 0; i < queue.length; i += 1) {
      const record = queue[i];
      if (!recordMayChangeMediaBase(record)) continue;
      if (!out) out = [];
      out.push(record.node, record.mask);
    }
    return out;
  }

  function sameMediaBasePending(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function mediaBaseUrl() {
    let pending = null;
    try {
      pending = pendingMediaBaseSignature();
    } catch {
      pending = null;
    }
    if (cachedMediaBaseReady && cachedMediaBaseDoc === doc && cachedMediaBaseStillValid(pending)) {
      return cachedMediaBaseUrlValue;
    }
    mediaBaseUrlResolves += 1;
    let value;
    try {
      value = resolveDocumentBaseUrl(doc, baseUrlResolved);
    } catch {
      value = baseUrlResolved;
    }
    cachedMediaBaseDoc = doc || null;
    cachedMediaBaseUrlValue = typeof value === 'string' ? value : baseUrlResolved;
    cachedMediaBasePending = pending ? pending.slice() : null;
    const anchor = scanFirstBaseElement();
    cachedMediaBaseElement = anchor ? anchor.element : null;
    cachedMediaBaseHref = anchor ? anchor.href : null;
    cachedMediaBaseAncestors = anchor ? ancestorChainOf(anchor.element) : null;
    cachedMediaBaseReady = true;
    return cachedMediaBaseUrlValue;
  }

  function primeDocumentImages() {
    if (!doc) return 0;
    let primed = 0;
    const stack = [doc];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 1 && typeof node.getAttribute === 'function' && typeof node.setAttribute === 'function') {
        const tag = typeof node._tagLower === 'string' ? node._tagLower : String(node.tagName || '').toLowerCase();
        if (tag === 'img') {
          const src = node.getAttribute('src');
          if (typeof src === 'string' && src.trim() !== '') {
            try {
              node.setAttribute('src', src);
              primed += 1;
            } catch {
              // Ignore priming failures on exotic nodes.
            }
          }
        }
      }
      const kids = node.childNodes;
      if (kids && typeof kids.length === 'number') {
        for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
      }
    }
    return primed;
  }

  function setupMediaResources() {
    if (!doc || typeof doc !== 'object') return;
    invalidateMediaBaseUrlCache();
    liveDocImageScanNeeded = true;
    liveDocImageSrcs = new Set();
    docImageLoader = createDocumentImageLoader({
      env,
      platform: host,
      getBaseUrl: () => mediaBaseUrl(),
      now: () => nowMs(),
    });
    boot.docImageLoader = docImageLoader;
    if (typeof doc.setImageLoader === 'function') doc.setImageLoader(docImageLoader);
    else doc._imageLoader = docImageLoader;
    primeDocumentImages();
    svgDecoder = createSvgImageDecoder({
      env,
      platform: host,
      // M786: forward the per-decode budget to the <img> leg as well, so a
      // hanging element load fails closed inside the decoder instead of
      // only at boot's tracked-ensure race.
      imageElementTimeoutMs: cfg.svgDecodeTimeoutMs,
    });
    // Lazy style bridge: the registry scans the single live document and the assembly
    // StyleResolver resolves those same nodes (created after this function runs), so the
    // resolver getter is read on every lookup.
    svgStyleBridge = createSvgResolverBridge({
      getResolver: () => (handle && handle.styleResolver && typeof handle.styleResolver === 'object'
        ? handle.styleResolver
        : null),
      getResolveOptions: () => ({ viewport: currentViewportForAssembly() }),
    });
    try {
      // Scan-root wrapper: exposes the live documentElement/childNodes without onDirtyBatch or
      // ownerDocument, so the registry does not subscribe to the document's dirty queue; boot
      // refreshes the registry explicitly whenever flushed records touch SVG resources.
      svgScanRoot = {
        nodeType: 9,
        get documentElement() { return doc ? doc.documentElement : null; },
        get childNodes() { return doc ? doc.childNodes : []; },
      };
      svgRegistry = createSvgResourceRegistry({
        doc: svgScanRoot,
        decodeImage: svgDecoder,
        resolveStyle: svgStyleBridge,
        maxEntries: cfg.svgMaxEntries,
      });
      boot.svgRegistry = svgRegistry;
    } catch (err) {
      svgRegistry = null;
      boot.svgRegistry = null;
      pushError({ phase: 'svg-registry', message: errorMessage(err) });
    }
    svgRefreshNeeded = true;
  }

  function reserveDescriptorKey(raw, canonicalKey) {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (trimmed === '') return;
    descriptorRawKeys.add(raw);
    descriptorRawKeys.add(trimmed);
    // Descriptor sources are decoded against baseUrlResolved (assembly options.baseUrl), not
    // the live document <base href>; reserve the same resolved URL the assembly decodes.
    const resolved = resolveDocumentImageUrl(trimmed, baseUrlResolved);
    if (resolved && !descriptorResolvedKeys.has(resolved)) {
      descriptorResolvedKeys.set(resolved, typeof canonicalKey === 'string' && canonicalKey !== '' ? canonicalKey : raw);
    }
  }

  function prepareBootResourceMap() {
    bootResourceMap = seedBootResourceMap(options.resourceMap);
    descriptorRawKeys = new Set();
    descriptorResolvedKeys = new Map();
    if (options.images !== undefined && options.images !== null) {
      try {
        for (const descriptor of normalizeImageDescriptors(options.images)) {
          const canonical = typeof descriptor.src === 'string' && descriptor.src !== '' ? descriptor.src : null;
          reserveDescriptorKey(descriptor.src, canonical);
          const aliases = Array.isArray(descriptor.aliases) ? descriptor.aliases : [];
          for (const alias of aliases) reserveDescriptorKey(alias, canonical);
        }
      } catch {
        descriptorRawKeys = new Set();
        descriptorResolvedKeys = new Map();
      }
    }
    boot.resourceMap = bootResourceMap;
    stampSvgBridge(bootResourceMap);
    return bootResourceMap;
  }

  // M764: the plan-side node -> registry-key bridge. Boot stamps it onto the
  // live resourceMap it hands the assembly (real assembly reads
  // `deps.resourceMap` on every frame; render-plan checks the map's own
  // `svgResourceOf` member before any registry-shaped input). The plan's node
  // is the same node the registry scanned (one shared VirtualDocument), so
  // the lookup is a direct registry read. Unknown nodes resolve to null and
  // the plan falls back to the legacy walk. Never throws into the plan builder.
  // M824: remember every map the bridge was stamped on so re-stamping is
  // idempotent and a frozen target records nothing. The bridge itself
  // closes over live state (svgRegistry), so a boot-svg map that becomes the
  // runtime map needs no second stamp — attachRuntimeResourceMap must not
  // clobber a caller-provided bridge on that shared map.
  const svgBridgeStampedTargets = new WeakSet();

  function stampSvgBridge(target, { force = false } = {}) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return false;
    if (!force && svgBridgeStampedTargets.has(target)) return true;
    // Never clobber a caller-provided bridge: a user resourceMap may carry
    // its own `svgResourceOf`/`getSvgResource` member (render-plan reads the
    // input's member before the map's), and boot's bridge must only fill a
    // missing slot. A pre-existing member on a fresh target is adopted as
    // already-stamped so later calls stay idempotent.
    try {
      const existing = target.svgResourceOf;
      if (typeof existing === 'function' && !svgBridgeStampedTargets.has(target)) {
        svgBridgeStampedTargets.add(target);
        return true;
      }
    } catch {
      // Hostile getter: fall through to the defineProperty attempt below,
      // which fails closed into the legacy walk.
    }
    try {
      Object.defineProperty(target, 'svgResourceOf', {
        value: (node) => {
          try {
            if (!svgRegistry || svgRegistry.disposed === true || !node
              || typeof node !== 'object') return null;
            const entry = typeof svgRegistry.get === 'function' ? svgRegistry.get(node) : null;
            return entry && typeof entry.key === 'string' && entry.key !== '' ? entry.key : null;
          } catch {
            return null;
          }
        },
        enumerable: false,
        configurable: true,
        writable: true,
      });
      svgBridgeStampedTargets.add(target);
      return true;
    } catch {
      // A frozen/shared target simply keeps the bridge-less legacy behavior.
      return false;
    }
  }

  function attachRuntimeResourceMap() {
    let target = bootResourceMap;
    if (handle && handle.resourceMap !== undefined && handle.resourceMap !== null
      && (typeof handle.resourceMap === 'object' || typeof handle.resourceMap === 'function')) {
      target = handle.resourceMap;
    }
    runtimeResourceMap = target || null;
    boot.resourceMap = runtimeResourceMap;
    // M764: keep the plan bridge on the live runtime map even when the
    // assembly returned its own merged container (the boot map stamp does
    // not survive that copy). M824: stampSvgBridge is now idempotent and
    // never clobbers a caller bridge, so the same-map case is a no-op and
    // a distinct runtime map gets its own bridge exactly once.
    if (runtimeResourceMap) stampSvgBridge(runtimeResourceMap);
    return runtimeResourceMap;
  }

  function ensureSvgResources() {
    if (!svgRegistry || mediaDisposed || svgRegistry.disposed === true) return;
    for (const [key, entry] of svgRegistry.entries) {
      if (!entry || entry.status !== 'pending') continue;
      if (svgEnsurePromises.has(key) || svgEnsureRejected.has(key)) continue;
      let raw;
      try {
        // M786: decode the exact pending entry. ensure(node) re-resolves
        // the node's default variant, so a scoped twin entry stayed
        // `pending` forever while its key sat in svgEnsurePromises and
        // held the media gate (the M781 14 -> 28 boxhead stall).
        // ensureEntry settles its own entry by key. Default entries keep
        // the legacy ensure(node) path (bare ensure now resolves the
        // default identity exactly, M786 registry fix) so cap/stale
        // rejections from ensure() keep flowing through the handler
        // below; registries without ensureEntry keep ensure(node) too.
        const isDefaultEntry = typeof svgRegistry.get === 'function'
          && svgRegistry.get(entry.node) === entry;
        raw = !isDefaultEntry && typeof svgRegistry.ensureEntry === 'function'
          ? svgRegistry.ensureEntry(key)
          : svgRegistry.ensure(entry.node);
      } catch (err) {
        raw = Promise.reject(err);
      }
      // M786: bound a never-settling decode. The tracked promise races
      // the registry decode against the svgOptions.decodeTimeoutMs
      // budget (real timers; the injected env may supply setTimeout).
      // On expiry the ensure rejects as a real failure below — the
      // entry stays registered/`pending` in the registry, but boot
      // stops gating on it and counts the failure, so frames present.
      // The abandoned decode's late settle is handled by the registry
      // (entry.promise catch is already swallowed there).
      if (typeof cfg.svgDecodeTimeoutMs === 'number') {
        const decodePromise = Promise.resolve(raw);
        // Real timers (mirroring images.mjs loadImageElement): the injected
        // env setTimeout may be a virtual/game clock that never fires while
        // media is gated, which would defeat the bound exactly when needed.
        raw = new Promise((resolve, reject) => {
          let settled = false;
          let timer = null;
          const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              svgDecodeTimers.delete(key);
              try { globalThis.clearTimeout(timer); } catch { /* best-effort */ }
              timer = null;
            }
            fn(value);
          };
          try {
            timer = globalThis.setTimeout(() => {
              const err = new Error(
                `svg decode timed out after ${cfg.svgDecodeTimeoutMs}ms for ${key}`,
              );
              err.code = 'SVG_DECODE_TIMEOUT';
              finish(reject, err);
            }, cfg.svgDecodeTimeoutMs);
            svgDecodeTimers.set(key, timer);
          } catch {
            timer = null;
          }
          decodePromise.then(
            (value) => finish(resolve, value),
            (err) => finish(reject, err),
          );
        });
      }
      const tracked = Promise.resolve(raw).then(
        () => {
          svgEnsurePromises.delete(key);
          svgEnsureStartedAt.delete(key);
          svgDecodedTotal += 1;
          if (!mediaDisposed) ensureSvgResources();
        },
        (err) => {
          svgEnsurePromises.delete(key);
          svgEnsureStartedAt.delete(key);
          const still = svgRegistry && svgRegistry.disposed !== true ? svgRegistry.entries.get(key) : null;
          // M717: a STALE/CAP_EXCEEDED rejection is not a decode failure of the live entry.
          // STALE means the key was removed (node invalidated/removed while decoding); the
          // replacement entry is ensured by the refresh that invalidated it. Counting it as
          // lastSvgError / svgFailedTotal (or latching the dead key in svgEnsureRejected)
          // polluted diagnostics — `svg.lastError` showed a stale-invalidation message next
          // to error:0. Only real failures of a still-registered entry count.
          const code = err && typeof err === 'object' ? err.code : undefined;
          if (code === 'STALE' || code === 'CAP_EXCEEDED') {
            if (!mediaDisposed) ensureSvgResources();
            return;
          }
          lastSvgError = errorMessage(err);
          // M786: a decode-timeout rejection leaves the registry entry
          // `pending` (the abandoned decode may still settle late and
          // flip it ready), so the `still.status === 'error'` test would
          // miss it. Timeouts always count as failures and latch the key
          // in svgEnsureRejected so the gate never re-holds on it; a
          // later refresh re-keys the entry and clears the latch.
          if (code === 'SVG_DECODE_TIMEOUT') {
            svgFailedTotal += 1;
            svgEnsureRejected.add(key);
          } else if (still && still.status === 'error') svgFailedTotal += 1;
          else svgEnsureRejected.add(key);
          if (!mediaDisposed) ensureSvgResources();
        },
      );
      svgEnsurePromises.set(key, tracked);
      svgEnsureStartedAt.set(key, nowMs());
    }
  }

  function refreshSvgResources(force, deferEnsure) {
    if (!svgRegistry || mediaDisposed || svgRegistry.disposed === true) return;
    const rootChanged = Boolean(svgScanRoot && svgRegistry.doc !== svgScanRoot);
    if (force === true || svgRefreshNeeded || rootChanged) {
      svgRefreshNeeded = false;
      try {
        svgRegistry.refresh(svgScanRoot);
      } catch (err) {
        pushError({ phase: 'svg-registry', message: errorMessage(err) });
      }
      for (const key of [...svgEnsureRejected]) {
        if (!svgRegistry.entries.has(key)) svgEnsureRejected.delete(key);
      }
    }
    // Before the assembly exists the style bridge resolves nothing, so decoding starts only
    // after the post-assembly refresh (deferred here) to avoid un-styled double decodes.
    if (deferEnsure !== true) ensureSvgResources();
  }

  function docResourceFor(cacheKey, key, entry) {
    const cached = docImageResourceCache.get(cacheKey);
    if (cached && cached.entry === entry) return cached.resource;
    const resource = documentImageResource(key, entry);
    if (!resource) return null;
    docImageResourceCache.set(cacheKey, { entry, resource });
    return resource;
  }

  // A resource that was uploaded (prepareResourceForRuntime stamped it) but whose key
  // insertion lost to a caller/assembly entry, a kind mismatch, or a set race keeps a live
  // boot page with zero synced keys; no prune loop visits it. Release the page when it is
  // not referenced by any synced key (M626).
  function releaseUnsyncedBootResource(resource) {
    if (!resource || (typeof resource !== 'object' && typeof resource !== 'function')) return;
    if (bootResourceKeyRefs.has(resource)) return;
    releaseBootTexturePage(resource);
  }

  function releasePrunedOwnedKey(target, key) {
    // Only drop the key's refcount/bookkeeping once the key is actually gone from
    // the runtime target (or now points at a foreign entry, which prune leaves in
    // place); a non-configurable target key that refuses deletion stays tracked so
    // its page is never released while still bound (M680 G1).
    const prunedResource = syncedResources.get(key);
    if (resourceTargetHas(target, key) && resourceTargetGet(target, key) === prunedResource) {
      resourceTargetDelete(target, key);
      if (resourceTargetGet(target, key) === prunedResource && resourceTargetHas(target, key)) return false;
    }
    ownedResourceKinds.delete(key);
    syncedResources.delete(key);
    if (prunedResource) releaseBootResourceKey(prunedResource);
    return true;
  }

  function insertOwnedResource(target, key, resource, kind) {
    if (!target || typeof key !== 'string' || key === '' || !resource) return false;
    const ownedKind = ownedResourceKinds.get(key);
    const owned = ownedKind !== undefined;
    if (resourceTargetHas(target, key)) {
      // Caller/assembly entries win unless boot owns the key; a key owned by one kind (svg vs
      // document image) is not reclaimed by the other. The two document-image kinds ('doc' and
      // 'doc-alias') share ownership: a <base href> change can move an <img src> into or out of
      // a descriptor's resolved URL, and the key must follow that transition (same or different
      // resource object) instead of keeping the stale binding.
      if (!owned) {
        releaseUnsyncedBootResource(resource);
        return false;
      }
      const ownedIsDoc = ownedKind === 'doc' || ownedKind === 'doc-alias';
      const nextIsDoc = kind === 'doc' || kind === 'doc-alias';
      if (ownedKind !== kind && !(ownedIsDoc && nextIsDoc)) {
        releaseUnsyncedBootResource(resource);
        return false;
      }
      if (syncedResources.get(key) === resource) {
        ownedResourceKinds.set(key, kind);
        return false;
      }
      // Replacement on a live target key: mutate the target FIRST and commit
      // refcount/bookkeeping changes only after the insert succeeds (M680 G1).
      // Deleting a non-configurable target property fails closed with nothing changed.
      if (!resourceTargetDelete(target, key) && resourceTargetHas(target, key)) {
        releaseUnsyncedBootResource(resource);
        return false;
      }
    } else if (owned && syncedResources.get(key) === resource) {
      // Key is already tracked by boot (refcount already held) but disappeared from the
      // shared target (external delete): restore the entry WITHOUT retaining a second ref.
      if (resourceTargetSetIfAbsent(target, key, resource)) {
        ownedResourceKinds.set(key, kind);
      }
      return false;
    }
    const previousResource = owned ? syncedResources.get(key) : undefined;
    if (!resourceTargetSetIfAbsent(target, key, resource)) {
      // Restore the previous target value on a failed replace so target and boot bookkeeping
      // stay consistent; neither refcount is touched on failure.
      if (previousResource !== undefined && !resourceTargetHas(target, key)) {
        resourceTargetSetIfAbsent(target, key, previousResource);
      }
      releaseUnsyncedBootResource(resource);
      return false;
    }
    const replaced = owned && syncedResources.get(key) !== resource;
    ownedResourceKinds.set(key, kind);
    syncedResources.set(key, resource);
    retainBootResourceKey(resource);
    // The old resource loses this key binding; its page is released when its
    // last synced key goes away (M610 pool release on replacement).
    if (previousResource && previousResource !== resource) releaseBootResourceKey(previousResource);
    if (replaced) resourceStats.replaced += 1;
    return true;
  }

  function bootPipelineTextureBound(pipeline, page) {
    if (!pipeline || typeof pipeline.getTexture !== 'function') return false;
    try {
      const existing = pipeline.getTexture(page);
      return existing !== null && existing !== undefined;
    } catch {
      return false;
    }
  }

  // Lowest-level page source: verified-free pooled pages first (re-probed against
  // the pipeline, because a binding confirmed gone at release time can be taken
  // by another owner before reuse; a re-bound page is retired, never handed out),
  // then fresh pages from the high-water counter with the original live-set +
  // pipeline probing. Total probing stays linear in pages ever minted.
  // Returns { page, reused } where reused marks a verified-free pooled page;
  // the caller counts the reuse only once the upload actually stamps the page
  // (a failed createImageTexture returns the page to the stack uncounted, M626).
  function allocateBootTexturePage() {
    const pipeline = handle && handle.textureManager ? handle.textureManager : null;
    while (bootTexturePageFree.length > 0) {
      const page = bootTexturePageFree.pop();
      if (bootTexturePages.has(page) || bootTexturePageRetired.has(page)) continue;
      if (bootPipelineTextureBound(pipeline, page)) {
        bootTexturePageRetired.add(page);
        continue;
      }
      return { page, reused: true };
    }
    if (bootTexturePageNext === 0) bootTexturePageNext = IMAGE_PAGE_BASE + 0x10000;
    for (let guard = 0; guard < 0x10000; guard += 1) {
      const page = bootTexturePageNext;
      bootTexturePageNext += 1;
      if (bootTexturePages.has(page) || bootTexturePageRetired.has(page)) continue;
      if (bootPipelineTextureBound(pipeline, page)) continue;
      return { page, reused: false };
    }
    return { page: 0, reused: false };
  }

  // Track one synced runtime key referencing a resource (raw src + resolved alias
  // share one resource object); the page is released when the count reaches zero.
  function retainBootResourceKey(resource) {
    if (!resource || (typeof resource !== 'object' && typeof resource !== 'function')) return;
    bootResourceKeyRefs.set(resource, (bootResourceKeyRefs.get(resource) || 0) + 1);
  }

  function releaseBootResourceKey(resource) {
    if (!resource || (typeof resource !== 'object' && typeof resource !== 'function')) return;
    const refs = bootResourceKeyRefs.get(resource);
    if (refs === undefined) return;
    if (refs > 1) {
      bootResourceKeyRefs.set(resource, refs - 1);
      return;
    }
    bootResourceKeyRefs.delete(resource);
    releaseBootTexturePage(resource);
  }

  // Page-id counterpart of the uploader's releasePage: frees the boot-owned page
  // for `resource` and returns it to the pool when the pipeline binding is gone.
  // Ownership is verified against the live-page map, so a foreign or stale stamp
  // fails closed (no-op). The stamp is cleared BEFORE any pipeline release; a
  // resource whose stamp cannot be cleared (frozen) retires its page and keeps
  // the pipeline binding, so the stamp never points at a freed texture.
  function releaseBootTexturePage(resource) {
    if (!resource || (typeof resource !== 'object' && typeof resource !== 'function')) return false;
    const page = resource.page !== undefined && resource.page !== null ? resource.page : resource.textureRef;
    if (!Number.isInteger(page) || bootTexturePageOwners.get(page) !== resource) return false;
    bootTexturePages.delete(page);
    bootTexturePageOwners.delete(page);
    if (bootTexturePageRetired.has(page)) return true;
    let stampCleared = false;
    try {
      resource.textureRef = null;
      resource.page = null;
      stampCleared = resource.textureRef === null && resource.page === null;
    } catch {
      stampCleared = false;
    }
    if (!stampCleared) {
      bootTexturePageRetired.add(page);
      return true;
    }
    const pipeline = handle && handle.textureManager ? handle.textureManager : null;
    let released = false;
    if (pipeline) {
      const releaseFn = typeof pipeline.releaseImageTexture === 'function'
        ? pipeline.releaseImageTexture
        : (typeof pipeline.releasePage === 'function' ? pipeline.releasePage : null);
      if (releaseFn) {
        try {
          released = releaseFn.call(pipeline, page) !== false;
        } catch {
          released = false;
        }
      }
    }
    if (released && !bootPipelineTextureBound(pipeline, page)) {
      bootTexturePageFree.push(page);
    } else {
      bootTexturePageRetired.add(page);
    }
    return true;
  }

  // Dispose-time release of every live boot page (best-effort): each page goes
  // through the same pipeline-release + verified-free path as a prune release.
  function releaseAllBootTexturePages() {
    for (const resource of Array.from(bootTexturePageOwners.values())) {
      releaseBootTexturePage(resource);
    }
    bootResourceKeyRefs.clear();
  }

  // Upload a decoded resource as a texture on an allocated page and stamp textureRef/page so
  // render-plan emits a bindable texture quad. Stub assemblies without a texture pipeline keep
  // the raw resource visible (render-plan is not exercised there); upload failures skip the
  // resource rather than leaving a page-0 quad that fails the renderer closed.
  function prepareResourceForRuntime(resource, key) {
    if (!resource || typeof resource !== 'object') return false;
    if (resource.textureRef !== undefined && resource.textureRef !== null) return true;
    if (resource.page !== undefined && resource.page !== null) return true;
    const pipeline = handle && handle.textureManager ? handle.textureManager : null;
    if (!pipeline || typeof pipeline.createImageTexture !== 'function') return true;
    if (textureFailedResources.has(resource)) return false;
    const wRaw = resource.naturalWidth !== undefined && resource.naturalWidth !== null
      ? resource.naturalWidth
      : resource.width;
    const hRaw = resource.naturalHeight !== undefined && resource.naturalHeight !== null
      ? resource.naturalHeight
      : resource.height;
    const width = Math.round(Number(wRaw));
    const height = Math.round(Number(hRaw));
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      textureFailedResources.add(resource);
      textureFailuresTotal += 1;
      lastTextureError = 'invalid image dimensions for texture upload';
      return false;
    }
    const allocated = allocateBootTexturePage();
    const page = allocated.page;
    if (!page) {
      textureFailedResources.add(resource);
      textureFailuresTotal += 1;
      lastTextureError = 'no free boot image texture page';
      return false;
    }
    try {
      pipeline.createImageTexture({
        page,
        width,
        height,
        source: resource.image,
        src: typeof resource.src === 'string' ? resource.src : key,
        filter: 'linear',
        wrap: 'clamp',
      });
    } catch (err) {
      // The pipeline never registered the page; return it to the pool so a failed
      // upload does not burn a page id.
      if (!bootTexturePages.has(page) && !bootTexturePageRetired.has(page)) {
        bootTexturePageFree.push(page);
      }
      textureFailedResources.add(resource);
      textureFailuresTotal += 1;
      lastTextureError = errorMessage(err);
      return false;
    }
    resource.textureRef = page;
    resource.page = page;
    bootTexturePages.add(page);
    bootTexturePageOwners.set(page, resource);
    if (allocated.reused === true) bootTexturePageReusesTotal += 1;
    textureUploadsTotal += 1;
    return true;
  }

  function syncSvgEntryTexture(key, resource) {
    if (!svgRegistry || svgRegistry.disposed === true) return;
    const entry = svgRegistry.entries.get(key);
    if (!entry || entry.status !== 'ready' || entry.resource !== resource) return;
    if (entry.textureRef === resource.textureRef && entry.page === resource.page) return;
    try {
      // M786: stamp through ensureEntry so a scoped twin entry (not the
      // node's default variant) receives its textureRef/page; registries
      // without ensureEntry keep the legacy ensure(node) path.
      const pending = typeof svgRegistry.ensureEntry === 'function'
        ? svgRegistry.ensureEntry(key, { textureRef: resource.textureRef, page: resource.page })
        : svgRegistry.ensure(entry.node, { textureRef: resource.textureRef, page: resource.page });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      // Entry bookkeeping is best-effort; the resource already carries textureRef/page.
    }
  }

  // Live `<img src>` values of connected elements are cached and rescanned only after dirty
  // records touching an image node or structure (child lists / subtree) flushed; clean or
  // text-only frames reuse the set instead of walking the DOM.
  const MEDIA_STRUCTURAL_MASK = DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE;

  function recordsTouchDocImages(records) {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      const node = record && record.node ? record.node : null;
      if (!node || node.nodeType !== 1) continue;
      if (tagLowerOf(node) === 'img') return true;
      const mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? record.mask : 0;
      if ((mask & MEDIA_STRUCTURAL_MASK) !== 0) return true;
    }
    return false;
  }

  function recordsMayChangeMediaBase(records) {
    for (let i = 0; i < records.length; i += 1) {
      if (recordMayChangeMediaBase(records[i])) return true;
    }
    return false;
  }

  // Inline SVG registry gating: only dirty records that can change an <svg> subtree or the
  // cascade that styles it justify a registry refresh; unrelated text/attr ticks (timers,
  // score counters) skip signature recomputation entirely.
  function isSvgContextNode(node) {
    let cur = node;
    for (let guard = 0; cur && guard < 1000; guard += 1) {
      if (cur.nodeType === 1) {
        const tag = tagLowerOf(cur);
        if (tag === 'svg' || tag === 'style' || tag === 'link') return true;
      }
      cur = cur.parentNode || null;
    }
    return false;
  }

  function subtreeHasSvgOrStyle(root) {
    if (!root || typeof root !== 'object') return false;
    const stack = [root];
    let guard = 0;
    while (stack.length > 0 && guard < 20000) {
      const node = stack.pop();
      guard += 1;
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 1) {
        const tag = tagLowerOf(node);
        if (tag === 'svg' || tag === 'style' || tag === 'link') return true;
      }
      const kids = node.childNodes;
      if (kids && typeof kids.length === 'number') {
        for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
      }
    }
    return false;
  }

  function registeredSvgDetached() {
    if (!svgRegistry || svgRegistry.disposed === true) return false;
    for (const entry of svgRegistry.entries.values()) {
      const node = entry && entry.node;
      if (node && typeof node === 'object' && !isNodeConnected(node, doc)) return true;
    }
    return false;
  }

  function recordsAffectSvgResources(records) {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      const node = record && record.node ? record.node : null;
      if (!node || typeof node !== 'object') continue;
      if (isSvgContextNode(node)) return true;
      if (subtreeHasSvgOrStyle(node)) return true;
      const mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? record.mask : 0;
      if ((mask & MEDIA_STRUCTURAL_MASK) !== 0 && registeredSvgDetached()) return true;
    }
    return false;
  }

  function refreshLiveDocImageSrcs() {
    if (!liveDocImageScanNeeded) return liveDocImageSrcs;
    liveDocImageScanNeeded = false;
    const next = new Set();
    if (doc) {
      const stack = [doc];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (node.nodeType === 1 && tagLowerOf(node) === 'img') {
          const src = attrOf(node, 'src');
          if (typeof src === 'string' && src.trim() !== '') next.add(src);
        }
        const kids = node.childNodes;
        if (kids && typeof kids.length === 'number') {
          for (let i = 0; i < kids.length; i += 1) stack.push(kids[i]);
        }
      }
    }
    liveDocImageSrcs = next;
    return next;
  }

  function descriptorResourceForDocImage(target, effectiveResolved) {
    if (!target || !effectiveResolved) return undefined;
    if (!descriptorResolvedKeys.has(effectiveResolved)) return undefined;
    const canonical = descriptorResolvedKeys.get(effectiveResolved);
    if (canonical && resourceTargetHas(target, canonical)) return resourceTargetGet(target, canonical);
    if (resourceTargetHas(target, effectiveResolved)) return resourceTargetGet(target, effectiveResolved);
    return undefined;
  }

  function syncMediaResourceMap() {
    if (mediaDisposed || !runtimeResourceMap) return;
    const target = runtimeResourceMap;
    if (svgRegistry && svgRegistry.disposed !== true) {
      for (const [key, resource] of svgRegistry.resourceMap) {
        if (typeof key !== 'string' || key === '' || !resource) continue;
        if (descriptorRawKeys.has(key) || descriptorResolvedKeys.has(key)) continue;
        if (!prepareResourceForRuntime(resource, key)) continue;
        if (insertOwnedResource(target, key, resource, 'svg')) resourceStats.syncedSvg += 1;
        if (resourceTargetHas(target, key)) syncSvgEntryTexture(key, resource);
      }
      for (const key of [...ownedResourceKinds.keys()]) {
        if (ownedResourceKinds.get(key) !== 'svg') continue;
        if (svgRegistry.resourceMap.has(key)) continue;
        const hadKey = resourceTargetHas(target, key);
        if (releasePrunedOwnedKey(target, key) && hadKey) resourceStats.removed += 1;
      }
    }
    const cache = doc && doc.imageCache instanceof Map
      ? doc.imageCache
      : (doc && doc._imageCache instanceof Map ? doc._imageCache : null);
    const keepDoc = new Set();
    const srcs = refreshLiveDocImageSrcs();
    const base = srcs.size > 0 ? mediaBaseUrl() : '';
    // M610: prune boot-owned document keys that this sync cannot keep BEFORE the
    // insert loop, so their texture pages return to the pool and replacements in
    // the same pass reuse them instead of minting fresh pages. The predicted keep
    // set (every live src plus its resolved alias) is a superset of the loop's
    // keep set, so pre-pruned keys are exactly the keys the post-loop prune below
    // would remove anyway; keys the loop then fails to keep (cache miss, failed
    // upload) are still pruned after the loop.
    const predictedKeepDoc = new Set();
    for (const src of srcs) {
      predictedKeepDoc.add(src);
      const resolved = base ? resolveDocumentImageUrl(src, base) : '';
      const effectiveResolved = resolved || src;
      if (effectiveResolved && effectiveResolved !== src) predictedKeepDoc.add(effectiveResolved);
    }
    for (const key of [...ownedResourceKinds.keys()]) {
      const kind = ownedResourceKinds.get(key);
      if (kind !== 'doc' && kind !== 'doc-alias') continue;
      if (predictedKeepDoc.has(key)) continue;
      const hadKey = resourceTargetHas(target, key);
      if (releasePrunedOwnedKey(target, key) && hadKey) resourceStats.removed += 1;
    }
    for (const src of srcs) {
      const resolved = base ? resolveDocumentImageUrl(src, base) : '';
      const effectiveResolved = resolved || src;
      const resolvedKey = effectiveResolved && effectiveResolved !== src ? effectiveResolved : '';
      // The render plan binds document images by their verbatim DOM `src` (air-runtime
      // render-plan.mjs resource lookup). A document image is therefore only bindable under the
      // raw `src` key here; the resolved-URL key is published solely as a lookup alias for
      // resources the render plan can actually reach through some spelling.
      //
      // A descriptor whose decode URL (resolved against baseUrlResolved, matching assembly
      // decodeInputOf) equals this image's URL covers it: reuse the descriptor's runtime
      // resource (no second texture upload) but still publish alias entries under the DOM src
      // attribute and resolved URL so render-plan lookups in every spelling find an image.
      if (descriptorResolvedKeys.has(effectiveResolved)) {
        keepDoc.add(src);
        if (resolvedKey) keepDoc.add(resolvedKey);
        const descriptorEntry = descriptorResourceForDocImage(target, effectiveResolved);
        if (descriptorEntry !== undefined && descriptorEntry !== null) {
          if (insertOwnedResource(target, src, descriptorEntry, 'doc-alias')) resourceStats.aliasedDoc += 1;
          if (resolvedKey && insertOwnedResource(target, resolvedKey, descriptorEntry, 'doc-alias')) resourceStats.aliasedDoc += 1;
        }
        continue;
      }
      // air-vnode keys doc.imageCache by the raw `src` and never reloads on <base> change, so a
      // base change that re-points this raw src at a descriptor-covered URL is handled by the
      // branch above; when the raw key is descriptor-owned (options.images publishes it) but
      // this document image resolves elsewhere, the raw-key descriptor entry is what the render
      // plan binds, so uploading a resolvedKey-only alias would allocate a texture page no quad
      // can ever bind. Keep the descriptor binding and skip the unbindable upload.
      if (descriptorRawKeys.has(src)) {
        keepDoc.add(src);
        continue;
      }
      if (!cache) continue;
      const entry = cache.get(src);
      if (!entry) continue;
      const resource = docResourceFor(src, src, entry);
      if (!resource) continue;
      if (!prepareResourceForRuntime(resource, src)) continue;
      keepDoc.add(src);
      if (insertOwnedResource(target, src, resource, 'doc')) resourceStats.syncedDoc += 1;
      if (resolvedKey) {
        keepDoc.add(resolvedKey);
        if (insertOwnedResource(target, resolvedKey, resource, 'doc')) resourceStats.syncedDoc += 1;
      }
    }
    // Prune boot-owned document-image keys (resources and descriptor aliases) whose <img src>
    // left the live document (vnode's imageCache is append-only, so kept entries would
    // otherwise accumulate forever).
    for (const key of [...ownedResourceKinds.keys()]) {
      const kind = ownedResourceKinds.get(key);
      if (kind !== 'doc' && kind !== 'doc-alias') continue;
      if (keepDoc.has(key)) continue;
      const hadKey = resourceTargetHas(target, key);
      if (releasePrunedOwnedKey(target, key) && hadKey) resourceStats.removed += 1;
    }
  }

  function currentMediaPending() {
    const docPending = docImageLoader && typeof docImageLoader.getPending === 'function'
      ? docImageLoader.getPending()
      : 0;
    return docPending + svgEnsurePromises.size;
  }

  function readLoaderStatsSafe() {
    if (mediaDisposed || !docImageLoader || typeof docImageLoader.getStats !== 'function') return null;
    try {
      const stats = docImageLoader.getStats();
      return stats && typeof stats === 'object' ? stats : null;
    } catch {
      return null;
    }
  }

  // M717: stable identity of the in-flight media set for gate-episode bookkeeping. A
  // pending episode is defined by WHICH sources are pending, not merely by a nonzero
  // count: when the stuck source settles and a different source is already pending (no
  // tick ever observed zero), the fail-open latch and budget must restart for the new
  // source instead of carrying over. The signature is built from the same per-source
  // identities the diagnostics snapshot exposes (doc load id/src/url, svg entry key);
  // `startedAt` is excluded so one source's identity is stable for its whole lifetime.
  function pendingMediaSignature() {
    const parts = [];
    if (docImageLoader && typeof docImageLoader.getPendingEntries === 'function') {
      let entries = null;
      try { entries = docImageLoader.getPendingEntries(); } catch { entries = null; }
      if (Array.isArray(entries)) {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (!entry || typeof entry !== 'object') continue;
          parts.push(`doc:${String(entry.id)}:${String(entry.src)}:${String(entry.url)}`);
        }
      }
    }
    for (const key of svgEnsurePromises.keys()) parts.push(`svg:${key}`);
    parts.sort();
    return parts.join('\n');
  }

  // M701 R4: per-source pending ages for diagnostics. Doc image entries come from the
  // loader's in-flight table (startedAt stamped when load() began); SVG entries come from
  // svgEnsureStartedAt (startedAt stamped when ensure() was launched). Ages are measured
  // against one snapshot clock reading so every source is comparable.
  function pendingDocSources(nowValue) {
    if (mediaDisposed || !docImageLoader || typeof docImageLoader.getPendingEntries !== 'function') return [];
    let entries = null;
    try {
      entries = docImageLoader.getPendingEntries();
    } catch {
      entries = null;
    }
    if (!Array.isArray(entries)) return [];
    const out = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || typeof entry !== 'object') continue;
      const startedAt = typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) ? entry.startedAt : nowValue;
      out.push({
        id: entry.id,
        src: entry.src,
        url: entry.url,
        startedAt,
        ageMs: Math.max(0, nowValue - startedAt),
      });
    }
    return out;
  }

  function pendingSvgSources(nowValue) {
    const out = [];
    if (svgRegistry && svgRegistry.disposed !== true) {
      for (const key of svgEnsurePromises.keys()) {
        const rawStartedAt = svgEnsureStartedAt.get(key);
        const startedAt = typeof rawStartedAt === 'number' && Number.isFinite(rawStartedAt) ? rawStartedAt : nowValue;
        out.push({ key, startedAt, ageMs: Math.max(0, nowValue - startedAt) });
      }
    }
    return out;
  }

  function buildMediaSnapshot(loaderStatsOverride, nowOverride) {
    const fallbackLoaderStats = { loadCalls: 0, decoded: 0, failed: 0, pending: 0, fetchCalls: 0, decodeCalls: 0, dataUrlCalls: 0 };
    const loaderStats = loaderStatsOverride && typeof loaderStatsOverride === 'object'
      ? loaderStatsOverride
      : (readLoaderStatsSafe() || fallbackLoaderStats);
    // M763: snapshot ages/startedAt are raw-wall readings (startedAt stamps
    // come from nowMs() — frozen during a hold, raw otherwise — so ages
    // must be computed against the raw source to stay comparable). The
    // default-off path keeps the pre-M763 single now() read.
    const snapshotNow = typeof nowOverride === 'number' && Number.isFinite(nowOverride)
      ? nowOverride
      : (cfg.holdClockWhileMediaGated === true ? rawNowMs() : nowMs());
    const docPendingSources = pendingDocSources(snapshotNow);
    const svgPendingSources = pendingSvgSources(snapshotNow);
    let oldestPendingAgeMs = null;
    for (let i = 0; i < docPendingSources.length; i += 1) {
      const age = docPendingSources[i].ageMs;
      if (oldestPendingAgeMs === null || age > oldestPendingAgeMs) oldestPendingAgeMs = age;
    }
    for (let i = 0; i < svgPendingSources.length; i += 1) {
      const age = svgPendingSources[i].ageMs;
      if (oldestPendingAgeMs === null || age > oldestPendingAgeMs) oldestPendingAgeMs = age;
    }
    let svgEntries = 0;
    let svgReady = 0;
    let svgPending = 0;
    let svgError = 0;
    if (svgRegistry && svgRegistry.disposed !== true) {
      for (const entry of svgRegistry.entries.values()) {
        svgEntries += 1;
        if (entry.status === 'ready') svgReady += 1;
        else if (entry.status === 'error') svgError += 1;
        else svgPending += 1;
      }
    }
    const pending = currentMediaPending();
    return {
      state: pending > 0 ? 'pending' : 'ready',
      pending,
      gate: {
        // timeoutMs is null when the timeout is disabled (options.mediaGateTimeoutMs: Infinity).
        timeoutMs: Number.isFinite(cfg.mediaGateTimeoutMs) ? cfg.mediaGateTimeoutMs : null,
        pendingSince: mediaGatePendingSinceMs,
        elapsedMs: mediaGatePendingSinceMs === null ? 0 : Math.max(0, snapshotNow - mediaGatePendingSinceMs),
        timedOut: mediaGateTimedOut,
        oldestPendingAgeMs,
        timeouts: stats.mediaGateTimeouts,
        failOpenFrames: stats.mediaGateFailOpenFrames,
        // M737: held-clock bookkeeping (M715). `heldTicks`/`heldMsLast`/
        // `heldMsTotal` describe gated ticks whose host deltas advanced the
        // boot clock without presenting; the first presented frame after a
        // hold also carries `mediaGateHeldTicks`/`mediaGateHeldMs` on its
        // result so a game's frame-time adaptation sees the hold explicitly.
        heldTicks: mediaGateHeldTicks,
        heldMsLast: mediaGateHeldMsLast,
        heldMsTotal: mediaGateHeldMsTotal,
        // M763: opt-in held clock (default-off; off => all zero/false).
        // `heldElapsedMs` aliases heldMsLast for the freeze-aware reader;
        // `heldMs` is the accumulated released gap (clock offset fold).
        holdClock: cfg.holdClockWhileMediaGated === true,
        clockHeld: clockHoldActive,
        heldElapsedMs: clockHoldActive ? clockHoldGapMs() : clockHoldLastGapMs,
        heldMs: clockHoldTotalMs,
      },
      docImages: {
        loadCalls: loaderStats.loadCalls,
        decoded: loaderStats.decoded,
        failed: loaderStats.failed,
        pending: loaderStats.pending,
        fetchCalls: loaderStats.fetchCalls,
        decodeCalls: loaderStats.decodeCalls,
        dataUrlCalls: loaderStats.dataUrlCalls,
        pendingSources: docPendingSources,
      },
      svg: {
        entries: svgEntries,
        pending: svgPending,
        ready: svgReady,
        error: svgError,
        decodeInFlight: svgEnsurePromises.size,
        decodedTotal: svgDecodedTotal,
        failedTotal: svgFailedTotal,
        lastError: lastSvgError,
        pendingSources: svgPendingSources,
        // M764: render-plan SVG emission now exists (render-plan consumes
        // inline `<svg>` resources stamped textureRef/page by boot through
        // the node -> registry-key bridge on the live resourceMap). The flag
        // stays truthful: it flips to true only after a presented frame's
        // plan actually carried an svg quad (observed on the composite ctx /
        // renderFrame result), never merely because emission code exists —
        // pages without inline svg, stub assemblies, or every-img pages keep
        // false instead of claiming svg quads paint.
        renderPlanSupported: svgPlanSupportedObserved === true,
      },
      gatedFrames: stats.mediaGatedFrames,
      baseUrl: {
        url: cachedMediaBaseReady ? cachedMediaBaseUrlValue : null,
        cached: cachedMediaBaseReady === true,
        resolves: mediaBaseUrlResolves,
        liveDocImages: liveDocImageSrcs.size,
        scanPending: liveDocImageScanNeeded === true,
      },
      resourceMap: {
        size: resourceTargetSize(runtimeResourceMap),
        syncedSvg: resourceStats.syncedSvg,
        syncedDoc: resourceStats.syncedDoc,
        aliasedDoc: resourceStats.aliasedDoc,
        replaced: resourceStats.replaced,
        removed: resourceStats.removed,
      },
      textures: {
        uploaded: textureUploadsTotal,
        failed: textureFailuresTotal,
        lastError: lastTextureError,
        // M610: `pages` is the LIVE boot-owned page count (M566 counted pages ever
        // allocated); poolFree/poolRetired/reused/highWater expose the pool state.
        pages: bootTexturePages.size,
        poolFree: bootTexturePageFree.length,
        poolRetired: bootTexturePageRetired.size,
        reused: bootTexturePageReusesTotal,
        highWater: bootTexturePageNext === 0 ? 0 : bootTexturePageNext - (IMAGE_PAGE_BASE + 0x10000),
      },
    };
  }

  // Viewport-only cascade changes (@media rules) enqueue no DOM dirty records, so the flushed
  // records gate in flushLiveDocumentDirty can never observe them; compare the viewport on every
  // media refresh (render frames and the post-resize refresh both pass through here) and force
  // an SVG registry refresh + resolver-cache invalidation when width/height/dpr actually moved.
  function noteMediaViewportChanged() {
    let vp = null;
    try {
      vp = currentAssemblyViewport();
    } catch {
      vp = null;
    }
    if (!vp) vp = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
    refreshSafeAreaInsets(vp.width, vp.height);
    const key = `${vp.width}x${vp.height}@${vp.dpr}|${safeAreaInsets.top},${safeAreaInsets.right},${safeAreaInsets.bottom},${safeAreaInsets.left}`;
    if (lastMediaViewportKey === null) {
      lastMediaViewportKey = key;
      return;
    }
    if (key === lastMediaViewportKey) return;
    lastMediaViewportKey = key;
    mediaViewportChangedFlag = true;
    svgRefreshNeeded = true;
    const resolver = handle && handle.styleResolver && typeof handle.styleResolver === 'object'
      ? handle.styleResolver
      : null;
    if (resolver && typeof resolver.invalidateAll === 'function') {
      try {
        resolver.invalidateAll();
      } catch {
        // Best-effort: the registry refresh below still recomputes signatures.
      }
    }
  }

  function refreshMediaResources(refreshOptions) {
    if (mediaDisposed) return lastMediaSnapshot;
    noteMediaViewportChanged();
    refreshSvgResources(Boolean(refreshOptions && refreshOptions.forceSvg === true));
    syncMediaResourceMap();
    const pending = currentMediaPending();
    if (lastMediaPending && pending === 0) mediaReadyDirty = true;
    lastMediaPending = pending > 0;
    const snapshot = buildMediaSnapshot();
    lastMediaSnapshot = snapshot;
    boot.imageResources = snapshot;
    return snapshot;
  }

  // Single-tree dirty channel: flush the one live document's dirty queue once.
  // `flushDirtyBatch({ notify: true })` synchronously delivers the merged
  // records to the runtime's `doc.onDirtyBatch` subscription
  // (`runtime.handleDirty`), so boot never forwards records a second time.
  // Side-effect flags derived from flushed records (SVG registry, document
  // images, <base> cache) are updated here exactly once per drained batch.
  function flushLiveDocumentDirty() {
    if (!doc || disposed) return null;
    let records = [];
    try {
      if (typeof doc.flushDirtyBatch === 'function') {
        const flushed = doc.flushDirtyBatch({ notify: true });
        if (Array.isArray(flushed)) records = flushed;
      }
    } catch (err) {
      pushError({ phase: 'doc-dirty', message: errorMessage(err) });
      return null;
    }
    const result = { records, count: records.length };
    if (records.length > 0) {
      if (recordsAffectSvgResources(records)) svgRefreshNeeded = true;
      if (recordsTouchDocImages(records)) liveDocImageScanNeeded = true;
      if (flushedRecordsMayChangeMediaBase(records)) invalidateMediaBaseUrlCache();
    }
    return result;
  }

  function docHasPendingDirty() {
    if (!doc) return false;
    try {
      if (typeof doc.hasPendingDirty === 'function') return doc.hasPendingDirty() === true;
    } catch {
      return false;
    }
    return false;
  }

  function syncRecordCount(result) {
    return result && Array.isArray(result.records) ? result.records.length : 0;
  }

  function gameFramesPending() {
    if (!gameFrameQueue) return false;
    try {
      if (typeof gameFrameQueue.size === 'function') {
        const size = gameFrameQueue.size();
        return typeof size === 'number' && size > 0;
      }
    } catch {
      return false;
    }
    return false;
  }

  function ensurePresenter() {
    if (presenter) return presenter;
    let gl;
    try {
      gl = getSharedGL();
    } catch (err) {
      throw airWebBootError(CODES.WEBGL2_UNAVAILABLE, `air-web-boot: shared WebGL2 context unavailable for canvas2d presenter: ${errorMessage(err)}`, { cause: err });
    }
    const createPresenterFn = typeof deps.createPresenter === 'function' ? deps.createPresenter : createCanvasTexturePresenter;
    let created;
    try {
      created = createPresenterFn({ gl, backend, format: options.presenterFormat || 'rgba8' });
    } catch (err) {
      throw airWebBootError(CODES.PRESENTER_FAILED, `air-web-boot: canvas texture presenter creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!created || typeof created.upload !== 'function') {
      if (created && typeof created.dispose === 'function') {
        try { created.dispose(); } catch { /* best effort */ }
      }
      throw airWebBootError(CODES.PRESENTER_FAILED, 'air-web-boot: canvas texture presenter is missing upload()');
    }
    presenter = created;
    boot.presenter = created;
    boot.gl = gl;
    return created;
  }

  // M1220 + M1338: a live WebGL2 binding on a CONNECTED main canvas proves
  // the page is WebGL2-primary, but only a SHARED passthrough binding (the
  // game drawing on the screen GL) may promote to webgl2-3d: that mode
  // skips upload/present and expects the game to paint on the shared
  // buffer. An ISOLATED binding (boxhead's detached-at-getContext renderer
  // canvas, M1314) renders into its own hidden native canvas and must stay
  // on the canvas2d presenter path so that native canvas is uploaded and
  // composited under the HUD every frame. Detached bindings
  // (probeSoftwareRenderer) and 2d-bound main canvases never promote:
  // fruit-ninja / brick-breaker stay canvas2d. Fail-soft: any backend shape
  // problem simply means "no promotion".
  function hasConnectedWebGL2Binding() {
    try {
      if (!backend || typeof backend.getStats !== 'function') return false;
      if (typeof backend.getCanvasElements !== 'function') return false;
      const stats = backend.getStats();
      if (!stats || !(stats.webgl2Passthroughs + stats.webgl2IsolatedContexts > 0)) return false;
      const main = findMainCanvas(doc, options);
      if (!main || typeof main !== 'object') return false;
      if (!isNodeConnected(main, doc)) return false;
      if (typeof main.getContext !== 'function') return false;
      // Re-requesting webgl2 on the main canvas returns its live binding
      // (or null when 2d-bound / never requested). A live binding whose
      // context is not lost is proof the main canvas is WebGL2-primary.
      const gl = main.getContext('webgl2');
      if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return false;
      if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return false;
      if (typeof backend.isWebGL2Isolated === 'function' && backend.isWebGL2Isolated(main) === true) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function syncAutoMode() {
    if (cfg.mode !== 'auto' || disposed) return false;
    let nextDetected = detectCanvasMode(doc, backend);
    if (nextDetected !== 'webgl2-3d' && hasConnectedWebGL2Binding()) {
      nextDetected = 'webgl2-3d';
    }
    detectedMode = nextDetected;
    boot.detectedMode = nextDetected;
    if (nextDetected === resolvedMode) return false;
    // M824 (mode-flip fail-safe): entering canvas2d acquires the presenter
    // BEFORE the flip is committed, so a presenter-creation failure leaves
    // `resolvedMode`/`boot.mode` on the previous mode (and its hooks intact)
    // instead of half-flipping into canvas2d with no presenter and counting
    // a switch that never landed. ensurePresenter() caches a live presenter,
    // so re-entry after a transient GL failure retries cleanly next tick.
    // A failure here is recorded, never thrown into the frame: the previous
    // mode keeps presenting this tick and the flip retries on a later tick.
    if (nextDetected === 'canvas2d' && !presenter) {
      try {
        ensurePresenter();
      } catch (err) {
        pushError({ phase: 'mode-switch', message: errorMessage(err) });
        return false;
      }
    }
    resolvedMode = nextDetected;
    boot.mode = resolvedMode;
    if (resolvedMode === 'canvas2d') {
      ensurePresenter();
    } else if (presenter) {
      const oldPresenter = presenter;
      presenter = null;
      boot.presenter = null;
      try {
        if (typeof oldPresenter.dispose === 'function') oldPresenter.dispose();
      } catch (err) {
        pushError({ phase: 'mode-switch', message: errorMessage(err) });
      }
    }
    installRendererHooks();
    markRootDirty();
    stats.modeSwitches += 1;
    return true;
  }

  function installRendererHooks() {
    restoreRendererHooks();
    const clearColor = normalizeClearColorValue(options.clearColor);
    boot.clearColor = clearColor;
    const noClear = resolvedMode === 'webgl2-3d' && options.clearOnWebGL2 !== true;
    const needsPresent = resolvedMode === 'canvas2d';
    // M810: webgl2-3d split drain wraps drawPlan too, so the game pass runs
    // between the root prefix and the suffix (see below).
    const needsSplitDrain = resolvedMode === 'webgl2-3d';
    // M1206: record the exact install-scope gate values for diagnostics.
    backdropGates.resolvedMode = resolvedMode || null;
    backdropGates.mode = resolvedMode || null;
    backdropGates.needsSplitDrain = needsSplitDrain;
    backdropGates.noClear = noClear;
    boot.noClearMode = noClear;
    const renderer = handle && handle.renderer;
    if (!renderer || typeof renderer.beginFrame !== 'function') return;
    if (!clearColor && !noClear && !needsPresent && !needsSplitDrain) return;
    rendererHookRecord = {
      renderer,
      originalBegin: renderer.beginFrame,
      wrappedBegin: null,
      originalDrawPlan: typeof renderer.drawPlan === 'function' ? renderer.drawPlan : null,
      wrappedDrawPlan: null,
      originalEndFrame: typeof renderer.endFrame === 'function' ? renderer.endFrame : null,
      wrappedEndFrame: null,
    };

    // Present the game canvas texture and isolate the renderer's per-frame GL state caches. The
    // presenter may bind its own program/VAO/uniforms; resetting the caches makes the next
    // drawPlan re-apply viewport/blend/caps/VAO/program/uniforms/textures (endFrame restores the
    // pre-frame context snapshot).
    function presentWithIsolation(timestamp) {
      try {
        presentInsideFrame(timestamp);
      } catch (err) {
        presentError = err;
        stats.presentErrors += 1;
      } finally {
        if (!disposed) resetRendererFrameCaches(renderer);
      }
    }

    const original = renderer.beginFrame;
    const wrapped = function beginFrameWithBootPipeline(frameOptions) {
      const frameInput = frameOptions && typeof frameOptions === 'object' ? frameOptions : {};
      const merged = { ...frameInput };
      if (noClear) merged.clear = false;
      if (clearColor) merged.color = clearColor;
      // M1298: only a genuine outer frame open snapshots the external GL
      // state. A mid-frame re-begin (runtime.mjs segmented backdrop
      // segRebegin) runs while the renderer is still inside its frame
      // (`_inFrame === true`): capturing there would record AIR's mid-frame
      // ACTIVE_TEXTURE=TEXTURE1 and glyph atlas on unit 0 as the external
      // baseline (M1272: Three then skipped activeTexture and bound icons to
      // physical unit 1 while map sampler 0 sampled the AIR atlas).
      const midFrameReback = Boolean(renderer && typeof renderer === 'object' && renderer._inFrame === true);
      if (!midFrameReback && supportsExternalGlHandoff(renderer)) snapshotSharedExternalGl(renderer, true);
      // M1338: beginFrame's renderer `_applyRenderState` sets AIR's own
      // full-viewport viewport/scissor and marks `_stateReadyThisFrame`, so
      // the split prefix drawPlan skips re-applying it. That call belongs to
      // AIR, not the game — bypass the letterbox proxy exactly like
      // drawPlan/endFrame or the prefix paints shifted/clipped by the
      // letterbox offset. Nested helper preserves any outer bypass state.
      return withViewportProxyBypassed(() => original.call(this, merged));
    };
    renderer.beginFrame = wrapped;
    rendererHookRecord.wrappedBegin = wrapped;

    // M990 P1-2: `endFrame` runs the renderer's `_restoreContextState`,
    // which re-installs the beginFrame snapshot's viewport/scissor. The
    // snapshot holds native (already letterbox-mapped) values read via
    // `getParameter`, so the restore must bypass the viewport/scissor
    // proxy — otherwise the native rect is re-interpreted as virtual
    // backing px and double-maps (the restored GL viewport shifts by the
    // letterbox offset). Wrap endFrame in the same bypass drawPlan uses;
    // restoreRendererHooks unwraps it on dispose.
    if (rendererHookRecord.originalEndFrame) {
      const originalEndFrame = rendererHookRecord.originalEndFrame;
      const wrappedEndFrame = function endFrameWithLetterboxBypass(...args) {
        const out = withViewportProxyBypassed(() => originalEndFrame.apply(this, args));
        if (!disposed && supportsExternalGlHandoff(renderer)) restoreSharedExternalGl(renderer);
        return out;
      };
      try {
        renderer.endFrame = wrappedEndFrame;
        rendererHookRecord.wrappedEndFrame = wrappedEndFrame;
      } catch { /* read-only endFrame host: hooks leave it untouched */ }
    }

    if (!needsPresent && !needsSplitDrain) return;
    const originalDrawPlan = rendererHookRecord.originalDrawPlan;
    if (typeof originalDrawPlan !== 'function') {
      // Renderer without drawPlan: fall back to presenting right after the clear.
      // M810: webgl2-3d has no split point here either; render()'s deferred
      // drain then runs in its end-of-tick fallback (exactly once), so the
      // beginFrame wrapper stays a pure clear-color/no-clear merge for it.
      const fallbackWrapped = function beginFrameWithBootPresent(frameOptions) {
        const frameInput = frameOptions && typeof frameOptions === 'object' ? frameOptions : {};
        const merged = { ...frameInput };
        if (noClear) merged.clear = false;
        if (clearColor) merged.color = clearColor;
        // M1338: AIR's beginFrame viewport/scissor must bypass the letterbox
        // proxy (same rule as the drawPlan-coupled wrapper above).
        const out = withViewportProxyBypassed(() => original.call(this, merged));
        if (presentSuspended === 0 && needsPresent) {
          const ts = typeof frameInput.timestamp === 'number' && Number.isFinite(frameInput.timestamp)
            ? frameInput.timestamp
            : (typeof lastRenderTimestamp === 'number' && Number.isFinite(lastRenderTimestamp) ? lastRenderTimestamp : nowMs());
          presentWithIsolation(ts);
        }
        return out;
      };
      renderer.beginFrame = fallbackWrapped;
      rendererHookRecord.wrappedBegin = fallbackWrapped;
      return;
    }
    // Paint order: root html/body backgrounds -> game canvas texture -> remaining DOM UI.
    // Rendering the game texture under the whole plan lets the opaque body background cover it;
    // split the draw at the root-element prefix so the canvas shows above the page backdrop and
    // beneath the UI overlay (matching the original <canvas> child paint order). A root-only
    // plan (`prefix === total`) still draws its root prefix before present and skips the empty
    // suffix; only a plan without a root prefix presents before the whole plan.
    // M810 (M792): webgl2-3d uses the same split, but the insert at the split
    // point is this tick's single game-frame drain instead of a texture
    // present: the game's shared-context 3D pass paints between the root
    // prefix and the remaining UI, so the opaque html/body background
    // (instances 0/1, full-screen) no longer covers the 3D `#stage` canvas.
    // The drain defers to `activeFrameDrain` (armed by render()'s
    // determinable path) and resets the renderer's per-frame GL caches
    // afterwards, exactly like the canvas2d present isolation.
    const drawPlanTimestamp = (planArg, ctxArg) => {
      if (ctxArg && typeof ctxArg === 'object' && typeof ctxArg.timestamp === 'number' && Number.isFinite(ctxArg.timestamp)) {
        return ctxArg.timestamp;
      }
      if (planArg && typeof planArg === 'object' && typeof planArg.timestamp === 'number' && Number.isFinite(planArg.timestamp)) {
        return planArg.timestamp;
      }
      // Present hooks and presenter draws share the active render tick (or the pinned
      // boot clock) instead of receiving `null` when drawPlan carries no timestamp (M680 P1).
      if (typeof lastRenderTimestamp === 'number' && Number.isFinite(lastRenderTimestamp)) {
        return lastRenderTimestamp;
      }
      return nowMs();
    };

    // M810 split-drain insert: run this tick's single game-frame drain at the
    // split point. Deferred drains (armed by render()) run their callbacks
    // here; an already-consumed drain is a no-op so a second drawPlan in the
    // same tick (segmented backdrop draws) can never re-run the game loop.
    // Cache reset mirrors the canvas2d present isolation because the game
    // pass binds its own program/VAO/uniforms on the shared context.
    function drainGameAtSplitPoint(timestamp) {
      // M1274: count game-drain inserts per wrapped drawPlan invocation
      // (diagnostics only; 1 on both the split and split-miss branches).
      try {
        splitDiagnostics.drainCallsThisDraw += 1;
        splitDiagnostics.drainCallsTotal += 1;
      } catch { /* diagnostics only */ }
      // On clean return, capture FRESH externalGlState from native GL (what
      // the game's caches now expect). If a callback threw (thrown directly,
      // reported via drainResult.errors, host callback error log, or frame-
      // queue error counter), keep pre-drain externalGlState and roll back to
      // it so partial throw-time state is not persisted as the new baseline.
      // Either way AIR's frame caches are invalidated so the suffix re-binds
      // AIR's VAO/state.
      const externalActive = supportsExternalGlHandoff(renderer);
      // M1298: only bracket the external snapshot around a drain that will
      // actually invoke game callbacks. A second drawPlan in the tick (the
      // per-tick drain is already consumed) or an empty frame queue has no
      // foreign code to run: restoring/re-capturing there would rewind AIR's
      // mid-frame state and re-snapshot AIR's ACTIVE_TEXTURE/unit bindings as
      // the external baseline (M1272).
      const drainReady = Boolean(activeFrameDrain && typeof activeFrameDrain.drain === 'function');
      let drainAlreadyConsumed = true;
      if (drainReady) {
        try {
          drainAlreadyConsumed = activeFrameDrain.consumed === true;
        } catch { /* treat as not consumed */ }
      }
      let pendingDrainCallbacks = 0;
      if (drainReady && !drainAlreadyConsumed) {
        if (gameFrameQueue && typeof gameFrameQueue.size === 'function') {
          try {
            const queued = gameFrameQueue.size();
            pendingDrainCallbacks = typeof queued === 'number' && Number.isFinite(queued) ? queued : 1;
          } catch { pendingDrainCallbacks = 1; }
        } else if (gameFrameQueue) {
          pendingDrainCallbacks = 1;
        }
      }
      const willRunDrainCallbacks = drainReady && !drainAlreadyConsumed && pendingDrainCallbacks > 0;
      const webhostErrors = (boot && boot.webhost && Array.isArray(boot.webhost.errors)) ? boot.webhost.errors : null;
      const webhostErrorsBefore = webhostErrors ? webhostErrors.length : -1;
      let frameQueueErrorsBefore = -1;
      if (gameFrameQueue && typeof gameFrameQueue.getStats === 'function') {
        try {
          const qStats = gameFrameQueue.getStats();
          if (qStats && typeof qStats.callbackErrors === 'number') frameQueueErrorsBefore = qStats.callbackErrors;
        } catch { /* optional stats */ }
      }
      let drainCompletedNormally = true;
      if (willRunDrainCallbacks && !disposed) {
        if (externalActive) {
          if (!restoreSharedExternalGl(renderer)) restoreRendererContextState(renderer);
        } else {
          restoreRendererContextState(renderer);
        }
      }
      try {
        if (drainReady && !drainAlreadyConsumed) {
          const drainResult = activeFrameDrain.drain(timestamp);
          if (drainResult && typeof drainResult.errors === 'number' && drainResult.errors > 0) drainCompletedNormally = false;
        }
      } catch (err) {
        drainCompletedNormally = false;
        presentError = err;
        stats.presentErrors += 1;
      } finally {
        if (willRunDrainCallbacks) {
          if (webhostErrors && webhostErrors.length > webhostErrorsBefore) drainCompletedNormally = false;
          if (frameQueueErrorsBefore >= 0 && gameFrameQueue && typeof gameFrameQueue.getStats === 'function') {
            try {
              const qStats = gameFrameQueue.getStats();
              if (qStats && typeof qStats.callbackErrors === 'number' && qStats.callbackErrors > frameQueueErrorsBefore) {
                drainCompletedNormally = false;
              }
            } catch { /* optional stats */ }
          }
        }
        // M810 r2 (P2-1): a callback that disposed the boot already restored
        // the renderer hooks and disposed the handle synchronously; touching
        // the renderer's frame-cache reset here would run boot machinery on
        // the torn-down renderer. Skip it once disposed.
        if (!disposed) {
          if (willRunDrainCallbacks) {
            if (externalActive && supportsExternalGlHandoff(renderer)) {
              captureAndRestoreSharedExternalGlAfterDrain(renderer, drainCompletedNormally);
            } else {
              restoreRendererContextState(renderer);
            }
          }
          resetRendererFrameCaches(renderer);
        }
      }
    }

    // M933 (crossy runtime backdrop segments): the air-runtime backdrop path
    // draws a tick as cumulative-replay segments — every segment carries the
    // FULL plan items on the draw input (`runtime.mjs` drawSegmentPart passes
    // `{ ...segDrawPlan, items: drawPlan.items }`) while the packed buffer
    // grows cumulatively. Segment 0 therefore fails planPresentSplit's
    // declared-count guard (190 packed != 337 items) and takes the
    // drain-then-whole-plan fallback, which is exactly the backdrop ordering
    // the split exists to avoid. Segment 1's cumulative pack coincides with
    // the full count (337 == 337), so the split suddenly fires there: its
    // 2-instance prefix repaints the opaque propagated html/body background
    // (#7ecdf2), the once-per-tick drain is already consumed (no-op), and the
    // 335-instance suffix repaints the same backdrop over the 3D scene.
    // Decide the split/drain against the SAME packed space the renderer
    // draws: when the declared count disagrees with items.length but the
    // packed buffer still holds a leading prefix of that same plan
    // (segment 0; instances match items[0..count) — packed meta when the
    // runtime carries it, else the leading full-viewport opaque/zero-alpha
    // paints the veil sweep recognizes), drain AFTER that buffered prefix
    // instead of before the whole draw. The prefix paints, the game pass
    // runs over it, and the segment-local instances after it (the segment's
    // own UI, never the root backdrop) paint above the scene; segment-local
    // buffers (count < items.length after the segment offset) keep the
    // legacy fallback. Fail closed to the legacy path on any other shape.
    function bufferedSegmentSplit(planArg, rootIds, packedArg) {
      try {
        if (!planArg || typeof planArg !== 'object') return null;
        const items = Array.isArray(planArg.items) ? planArg.items : null;
        if (!items || items.length === 0) return null;
        const total = items.length;
        const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
        if (!instances) return null;
        const declared = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
        const buffered = Number.isInteger(declared) && declared >= 0 && declared <= total
          ? declared
          : Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
        if (!Number.isInteger(buffered) || buffered <= 0 || buffered >= total) return null;
        if (instances.length < buffered * INSTANCE_STRIDE_FLOATS) return null;
        for (const meta of [Array.isArray(planArg.meta) ? planArg.meta : null, packedArg && Array.isArray(packedArg.meta) ? packedArg.meta : null]) {
          if (meta && meta.length >= buffered) {
            let aligned = true;
            for (let i = 0; i < buffered; i += 1) {
              if (!meta[i] || meta[i] !== items[i]) { aligned = false; break; }
            }
            if (!aligned) return null;
          }
        }
        let prefix = rootBackgroundPrefixCount(items, rootIds)
          + fullViewportVeilCount(items, rootIds, instances);
        if (prefix <= 0) {
          // M1164: the same foreign-id shape planPresentSplit repairs for
          // whole-plan draws (clash: plan roots 811/867 vs boot doc roots)
          // only earns a buffered-segment split when the evidence run is
          // followed by a translucent full-viewport veil — the clash
          // [root bg][root bg][vignette] shape. The veil's packed alpha is
          // read at the run's end INSIDE the buffered space: a run that
          // extends to/past the buffered boundary leaves no in-segment veil
          // to distinguish it from ordinary leading UI (M971 sheep shape),
          // so the legacy drain-before-plan fallback stands there.
          // Only a genuine segmented-runtime draw may earn this split: its
          // segment view carries the segment's backdropBlurs mirror (segment
          // 0 always closes at a backdrop run). Hand-made cumulative shapes
          // without backdrop evidence keep the legacy fallback (M971).
          const hasBackdropEvidence = (Array.isArray(planArg.backdropBlurs) && planArg.backdropBlurs.length > 0)
            || (packedArg && Array.isArray(packedArg.backdropBlurs) && packedArg.backdropBlurs.length > 0);
          if (!hasBackdropEvidence) return null;
          const propped = rootProppedBackgroundPrefixCount(items, instances);
          if (propped <= 0 || propped >= buffered) return null;
          const hasKnownIds = rootIds && typeof rootIds.has === 'function' && rootIds.size > 0;
          if (hasKnownIds) {
            const next = items[propped];
            if (!next || typeof next !== 'object') return null;
            if (next.role !== 'background' && next.role !== 'gradient' && next.role !== 'background-image') return null;
            if (next.pseudo !== undefined && next.pseudo !== null && next.pseudo !== '::before') return null;
            const firstRect = Array.isArray(items[0]?.rect) ? items[0].rect : null;
            if (!firstRect || firstRect.length < 4 || !(firstRect[2] > 0) || !(firstRect[3] > 0)) return null;
            const viewport = firstRect;
            // Translucent check via the packed alpha slot (offset 19), same
            // evidence planPresentSplit uses for the whole-plan shape.
            const base = propped * INSTANCE_STRIDE_FLOATS;
            const nextAlpha = instances && base + 19 < instances.length
              ? Number(instances[base + 19])
              : (Array.isArray(next.color) && typeof next.color[3] === 'number' ? next.color[3] : 1);
            if (!Number.isFinite(nextAlpha) || nextAlpha <= 0 || nextAlpha >= 1) return null;
            const rect = Array.isArray(next.rect) ? next.rect : null;
            if (!rect || rect[0] !== viewport[0] || rect[1] !== viewport[1] || rect[2] < viewport[2] || rect[3] < viewport[3]) return null;
          }
          prefix = propped;
        }
        if (prefix <= 0 || prefix > buffered) return null;
        return { prefix, total: buffered };
      } catch {
        return null;
      }
    }

    // Cumulative-replay segments carry the full `items` array while each
    // segment's packed buffer holds only `count` instances matching
    // `items[0..count)` in order (M1066 verified 0-float-diff against
    // packRenderPlan(items[0..count))). Segment 0 paints [0..seg0Buffered)
    // (below-insert prefix, game drain, then its buffered tail); every
    // later segment k>=1 must paint ONLY the not-yet-drawn packed tail
    // [drawnSoFar..count), never the root background [0..prefix) (which
    // would cover the 3D scene while the drain is a no-op — clash #06090e)
    // and never re-draw [prefix..drawnSoFar) (M971 double-compositing).
    // Advance `seg0DrawnCount` to track the running emitted lead within the
    // tick, and only trust it while segment 0's own meta matched items[0..N).
    let seg0DrawnCount = 0;
    let seg0DrawnPlanItems = null;
    let seg0FullPlanItems = null;
    let segChainTrusted = false;
    let lastSegmentZeroTimestamp = null;
    function leadingBufferedCount(planArg) {
      try {
        if (!planArg || typeof planArg !== 'object') return 0;
        const items = Array.isArray(planArg.items) ? planArg.items : null;
        if (!items || items.length === 0) return 0;
        const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
        if (!instances) return 0;
        const declared = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
        const declaredValid = Number.isInteger(declared) && declared >= 0 && declared <= items.length;
        const raw = declaredValid ? declared : Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
        const buffered = Math.min(items.length, raw, Math.floor(instances.length / INSTANCE_STRIDE_FLOATS));
        return buffered > 0 ? buffered : 0;
      } catch {
        return 0;
      }
    }
    function metaMatchesLead(meta, items, count) {
      if (!Array.isArray(meta)) return true;
      if (meta.length < count) return false;
      for (let i = 0; i < count; i += 1) {
        if (meta[i] !== items[i]) return false;
      }
      return true;
    }
    function noteSegmentZeroDrawn(planArg, packedArg, splitFired) {
      try {
        const buffered = leadingBufferedCount(planArg);
        const items = planArg && Array.isArray(planArg.items) ? planArg.items : null;
        seg0DrawnCount = buffered;
        seg0DrawnPlanItems = buffered > 0 && items ? items.slice(0, buffered) : null;
        const planMetaOk = metaMatchesLead(planArg.meta, items, buffered);
        const packedMetaOk = metaMatchesLead(packedArg && packedArg.meta, items, buffered);
        segChainTrusted = !items || buffered === 0 || (planMetaOk && packedMetaOk);
        // M1206 gate evidence (diagnostics only; mirrors the values above).
        backdropGates.lastSeg0SplitFired = splitFired === true;
        backdropGates.lastSegmentMetaMatches = planMetaOk && packedMetaOk;
        // Only a split-miss fallback emits `planArg.items` verbatim, so only
        // then does a later segment on the same array have nothing left to
        // paint. A fired split emitted just its buffered lead (recorded
        // above) and later segments skip that lead instead.
        seg0FullPlanItems = !splitFired && buffered > 0 && items ? items : null;
      } catch {
        seg0DrawnCount = 0;
        seg0DrawnPlanItems = null;
        seg0FullPlanItems = null;
        segChainTrusted = false;
      }
    }
    function resetSegmentZeroDrawn() {
      seg0DrawnCount = 0;
      seg0DrawnPlanItems = null;
      seg0FullPlanItems = null;
      segChainTrusted = false;
    }
    function laterSegmentSkip(planArg, rootIds) {
      try {
        if (!planArg || typeof planArg !== 'object') return null;
        const items = Array.isArray(planArg.items) ? planArg.items : null;
        if (!items || items.length === 0) return null;
        const total = items.length;
        const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
        if (!instances) return null;
        const buffered = leadingBufferedCount(planArg);
        if (buffered <= 0) return null;
        const prefix = evidenceBelowPrefixCount(items, instances, rootIds);
        // M1066: with a verified cumulative lead from this tick's segment 0,
        // draw only the packed range [start..buffered) not yet emitted. The
        // slice end is `buffered` (never items.length when buffered < total),
        // so intermediate segments neither replay root backgrounds nor read
        // past their packed instances.
        if (segChainTrusted && seg0DrawnCount > 0 && seg0DrawnPlanItems) {
          let aligned = seg0DrawnCount <= total;
          if (aligned) {
            for (let i = 0; i < seg0DrawnCount; i += 1) {
              if (seg0DrawnPlanItems[i] !== items[i]) { aligned = false; break; }
            }
          }
          if (aligned) {
            const tail = planCumulativeTailRange(planArg, rootIds, seg0DrawnCount);
            if (!tail) return null;
            if (tail.end - tail.start > 0) {
              seg0DrawnCount = tail.end;
              seg0DrawnPlanItems = items.slice(0, tail.end);
            }
            return { start: tail.start, end: tail.end };
          }
          return null;
        }
        if (instances.length < total * INSTANCE_STRIDE_FLOATS) return null;
        const declared = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
        if (declared !== undefined && declared !== total) return null;
        if (prefix >= total) return null;
        return { start: prefix, end: total };
      } catch {
        return null;
      }
    }

    function segmentIndexOf(ctxArg) {
      if (!ctxArg || typeof ctxArg !== 'object') return null;
      const idx = ctxArg.segmentIndex;
      return Number.isInteger(idx) && idx >= 0 ? idx : null;
    }

    const wrappedDrawPlan = function drawPlanWithBootPresent(planArg, packedArg, ctxArg) {
      // M990: AIR's own passes must bypass the letterbox viewport proxy so
      // `_applyRenderState`'s viewport(0,0,pixelWidth,pixelHeight) lands the
      // overlay on viewport coordinates verbatim (HUD outside the letterbox
      // rect included). The game drain between prefix/suffix runs un-bypassed.
      return withViewportProxyBypassed(() => drawPlanWithBootPresentInner.call(this, planArg, packedArg, ctxArg));
    };
    const drawPlanWithBootPresentInner = function drawPlanWithBootPresentInner(planArg, packedArg, ctxArg) {
      if (presentSuspended !== 0) {
        try {
          splitDiagnostics.branch = 'present-suspended';
          splitDiagnostics.splitTaken = false;
          splitDiagnostics.splitMiss = false;
          splitDiagnostics.rejectReason = 'none';
          splitDiagnostics.planSplitReason = 'not-attempted';
          splitDiagnostics.bufferedSplitReason = 'not-attempted';
          splitDiagnostics.firstMismatchReason = 'none';
          splitDiagnostics.firstMismatchIndex = -1;
          splitDiagnostics.drainCallsThisDraw = 0;
          splitDiagnostics.drawPlanCalls += 1;
          splitDiagnostics.splitPrefix = -1;
          splitDiagnostics.splitTotal = 0;
          splitDiagnostics.splitMissLeadingOpaqueCount = 0;
          splitDiagnostics.splitMissOpaqueBackgroundAfterDrain = false;
        } catch { /* diagnostics only */ }
        return originalDrawPlan.call(this, planArg, packedArg, ctxArg);
      }
      const timestamp = drawPlanTimestamp(planArg, ctxArg);
      const rootIds = collectRootNodeIds(handle ? handle.doc : null);
      const segmentIndex = segmentIndexOf(ctxArg);
      // M1206: cheap O(1) gate evidence for this drawPlan call (diagnostics
      // only; never read back by any gate, never alters plan/packed/ctx).
      try {
        const dbgItems = planArg && Array.isArray(planArg.items) ? planArg.items : null;
        const dbgInstances = planArg && ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
        if (segmentIndex === 0 || backdropGates.lastSegmentIndex < 0 || timestamp !== backdropGates._lastTimestamp) {
          backdropGates.drawPlanCallsThisFrame = 0;
        }
        backdropGates._lastTimestamp = timestamp;
        backdropGates.drawPlanCallsThisFrame += 1;
        backdropGates.resolvedMode = resolvedMode || null;
        backdropGates.mode = resolvedMode || null;
        backdropGates.needsSplitDrain = needsSplitDrain;
        backdropGates.noClear = noClear;
        backdropGates.rootIdsSize = rootIds.size;
        backdropGates.fullPlanBackdropBlursLen = planArg && Array.isArray(planArg.backdropBlurs)
          ? planArg.backdropBlurs.length
          : (ctxArg && Array.isArray(ctxArg.backdropBlurs) ? ctxArg.backdropBlurs.length : -1);
        backdropGates.drawPlanItemsCount = dbgItems ? dbgItems.length : 0;
        let dbgBackdropCount = 0;
        if (ctxArg && Array.isArray(ctxArg.backdropItems)) dbgBackdropCount = ctxArg.backdropItems.length;
        else if (ctxArg && Array.isArray(ctxArg.backdropBlurs)) dbgBackdropCount = ctxArg.backdropBlurs.length;
        else if (dbgItems) {
          for (let i = 0; i < dbgItems.length; i += 1) {
            try { if (isBackdropBlurItem(dbgItems[i])) dbgBackdropCount += 1; } catch { /* diagnostic only */ }
          }
          if (dbgBackdropCount === 0 && planArg && Array.isArray(planArg.backdropBlurs)) {
            dbgBackdropCount = planArg.backdropBlurs.length;
          }
        }
        backdropGates.drawViewBackdropItemCount = dbgBackdropCount;
        if (segmentIndex !== null) {
          backdropGates.lastSegmentIndex = segmentIndex;
          backdropGates.runtimeSegmentsLastCount = segmentIndex + 1;
          backdropGates.lastSegmentCount = segmentIndex + 1;
        }
        if (dbgItems && dbgItems.length > 0) {
          backdropGates.rootBackgroundPrefixCount = rootBackgroundPrefixCount(dbgItems, rootIds);
          backdropGates.rootProppedBackgroundPrefixCount = rootProppedBackgroundPrefixCount(dbgItems, dbgInstances);
          backdropGates.fullViewportVeilCount = fullViewportVeilCount(dbgItems, rootIds, dbgInstances);
        } else {
          backdropGates.rootBackgroundPrefixCount = 0;
          backdropGates.rootProppedBackgroundPrefixCount = 0;
          backdropGates.fullViewportVeilCount = 0;
        }
        backdropGates.seg0FullPlanItemsPresent = seg0FullPlanItems !== null;
        // M1274: reset this draw's split-decision evidence (diagnostics only).
        splitDiagnostics.drawPlanCalls += 1;
        splitDiagnostics.drainCallsThisDraw = 0;
        splitDiagnostics.segmentIndex = segmentIndex === null ? -1 : segmentIndex;
        splitDiagnostics.branch = 'none';
        splitDiagnostics.splitTaken = false;
        splitDiagnostics.splitMiss = false;
        splitDiagnostics.rejectReason = 'none';
        splitDiagnostics.planSplitReason = 'none';
        splitDiagnostics.bufferedSplitReason = 'not-attempted';
        splitDiagnostics.firstMismatchReason = 'none';
        splitDiagnostics.firstMismatchIndex = -1;
        splitDiagnostics.splitPrefix = -1;
        splitDiagnostics.splitTotal = 0;
        splitDiagnostics.splitMissLeadingOpaqueCount = 0;
        splitDiagnostics.splitMissOpaqueBackgroundAfterDrain = false;
        splitDiagnostics.itemsCount = dbgItems ? dbgItems.length : 0;
        splitDiagnostics.instancesCount = dbgInstances ? Math.floor(dbgInstances.length / INSTANCE_STRIDE_FLOATS) : 0;
        const dbgDeclaredCount = planArg
          ? (planArg.count !== undefined ? planArg.count : (planArg.instanceCount !== undefined ? planArg.instanceCount : undefined))
          : undefined;
        splitDiagnostics.declaredCount = Number.isInteger(dbgDeclaredCount) ? dbgDeclaredCount : -1;
        splitDiagnostics.bufferedCount = leadingBufferedCount(planArg);
        splitDiagnostics.rootIdsSize = rootIds.size;
        splitDiagnostics.rootPrefixCount = backdropGates.rootBackgroundPrefixCount;
        splitDiagnostics.proppedPrefixCount = backdropGates.rootProppedBackgroundPrefixCount;
        splitDiagnostics.veilCount = backdropGates.fullViewportVeilCount;
      } catch { /* M1206 diagnostics are best-effort only */ }
      // M971: segment 0 of a NEW tick clears last tick's emitted-lead record;
      // segment 0 of the current tick (re-entrant draws share the record).
      if (segmentIndex === 0 && lastSegmentZeroTimestamp !== timestamp) {
        resetSegmentZeroDrawn();
        lastSegmentZeroTimestamp = timestamp;
      }
      // M971: a segment-0 fallback draw emitted the WHOLE plan (its items
      // array went to the renderer verbatim), so a later cumulative segment
      // on the same array this tick has nothing left to paint — suppress the
      // replay instead of repainting the frame. Split segments record a
      // sliced lead instead, so this never fires for them. The later plan
      // must still be a well-formed cumulative draw (full items + packed
      // instances at the declared count); hostile shapes keep the legacy
      // passthrough below.
      if (needsSplitDrain && segmentIndex !== null && segmentIndex >= 1
        && seg0FullPlanItems === planArg?.items && seg0FullPlanItems !== null
        && ArrayBuffer.isView(planArg.instances)
        && planArg.instances.length >= planArg.items.length * INSTANCE_STRIDE_FLOATS
        && (planArg.count === undefined || planArg.count === planArg.items.length)
        && (planArg.instanceCount === undefined || planArg.instanceCount === planArg.items.length)) {
        // M1206: full-plan replay suppressed; nothing painted this segment.
        try { splitDiagnostics.branch = 'later-segment-replay-suppressed'; } catch { /* diagnostics only */ }
        backdropGates.lastLaterSegmentSkipStart = seg0FullPlanItems.length;
        backdropGates.lastLaterSegmentSkipEnd = seg0FullPlanItems.length;
        stats.segmentPrefixSkips += 1;
        stats.segmentPrefixSkippedInstances += seg0FullPlanItems.length;
        return { drawCalls: 0, instanceCount: 0 };
      }
      // M933: later cumulative-replay segments on webgl2-3d never re-emit the
      // below-insert prefix over the scene (see bufferedSegmentSplit above).
      // Segment 0 / segment-less draws keep the full split behaviour.
      if (needsSplitDrain && segmentIndex !== null && segmentIndex >= 1) {
        if (leadingBufferedCount(planArg) === 0 && planArg && Array.isArray(planArg.items) && planArg.items.length > 0) {
          try { splitDiagnostics.branch = 'later-segment-no-buffer'; } catch { /* diagnostics only */ }
          return { drawCalls: 0, instanceCount: 0 };
        }
        const skip = rootIds.size > 0 ? laterSegmentSkip(planArg, rootIds) : null;
        if (skip !== null) {
          // M1206: record the later-segment skip decision actually taken.
          try { splitDiagnostics.branch = 'later-segment-skip'; } catch { /* diagnostics only */ }
          backdropGates.lastLaterSegmentSkipStart = skip.start;
          backdropGates.lastLaterSegmentSkipEnd = skip.end;
          backdropGates.totalInstancesDrawnEstimate = Math.max(0, skip.end - skip.start);
          stats.segmentPrefixSkips += 1;
          stats.segmentPrefixSkippedInstances += Math.max(0, skip.start);
          if (skip.start >= skip.end) return { drawCalls: 0, instanceCount: 0 };
          const view = sliceDrawPlanView(planArg, packedArg, skip.start, skip.end);
          return originalDrawPlan.call(this, view.plan, view.packed, ctxArg);
        }
        backdropGates.lastLaterSegmentSkipStart = -1;
        backdropGates.lastLaterSegmentSkipEnd = -1;
        // M1066: even an unverified later segment never repaints the opaque
        // root background prefix over the already-presented 3D frame, and
        // never draws past its packed instance count. Its drain is consumed
        // for the tick, so only the non-prefix packed tail can still paint.
        if (planArg && Array.isArray(planArg.items) && planArg.items.length > 0) {
          const buffered = leadingBufferedCount(planArg);
          const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
          if (buffered > 0 && instances) {
            const prefix = evidenceBelowPrefixCount(planArg.items, instances, rootIds);
            if (buffered <= prefix) {
              try { splitDiagnostics.branch = 'later-segment-slice-empty'; } catch { /* diagnostics only */ }
              return { drawCalls: 0, instanceCount: 0 };
            }
            if (buffered < planArg.items.length || prefix > 0) {
              try { splitDiagnostics.branch = 'later-segment-slice'; } catch { /* diagnostics only */ }
              const view = sliceDrawPlanView(planArg, packedArg, prefix, buffered);
              return originalDrawPlan.call(this, view.plan, view.packed, ctxArg);
            }
          }
        }
      }
      let split = rootIds.size > 0 ? planPresentSplit(planArg, rootIds) : null;
      // M1206: which split branch fired (planPresentSplit returns no reason
      // field; the branch is derived from its own prefix inputs).
      let splitBranch = 'none';
      if (split) {
        splitBranch = backdropGates.rootBackgroundPrefixCount > 0 ? 'root-id' : 'evidence';
      }
      const planSplitAccepted = split !== null;
      if (!split && needsSplitDrain && rootIds.size > 0) {
        split = bufferedSegmentSplit(planArg, rootIds, packedArg);
        if (split) splitBranch = 'buffered-segment';
      }
      // M1274: split vs split-miss evidence for this wrapped draw call
      // (diagnostics only; never read back by the decision above).
      try {
        const diagItems = planArg && Array.isArray(planArg.items) ? planArg.items : null;
        const diagInstances = planArg && ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
        const accepted = split !== null;
        const planReject = planSplitAccepted
          ? { reason: 'split', index: -1 }
          : (rootIds.size > 0
            ? classifyPlanSplitReject(planArg, rootIds)
            : { reason: 'no-root-ids', index: -1 });
        if (!planSplitAccepted && planReject.reason === 'none') planReject.reason = 'other';
        let bufferedReject = { reason: 'not-attempted', index: -1 };
        if (!planSplitAccepted && needsSplitDrain && rootIds.size > 0) {
          bufferedReject = accepted
            ? { reason: 'split', index: -1 }
            : classifyBufferedSplitReject(planArg, rootIds, packedArg);
          if (!accepted && bufferedReject.reason === 'none') bufferedReject.reason = 'other';
        }
        splitDiagnostics.branch = accepted ? splitBranch : 'split-miss';
        splitDiagnostics.splitTaken = accepted;
        splitDiagnostics.splitMiss = !accepted;
        splitDiagnostics.planSplitReason = planReject.reason;
        splitDiagnostics.bufferedSplitReason = bufferedReject.reason;
        splitDiagnostics.rejectReason = accepted ? 'none' : planReject.reason;
        splitDiagnostics.firstMismatchReason = 'none';
        splitDiagnostics.firstMismatchIndex = -1;
        if (!accepted) {
          if (planReject.index >= 0) {
            splitDiagnostics.firstMismatchReason = planReject.reason;
            splitDiagnostics.firstMismatchIndex = planReject.index;
          } else if (bufferedReject.index >= 0) {
            splitDiagnostics.firstMismatchReason = bufferedReject.reason;
            splitDiagnostics.firstMismatchIndex = bufferedReject.index;
          } else {
            splitDiagnostics.firstMismatchReason = planReject.reason;
          }
        } else if (planReject.reason !== 'split') {
          // Buffered-segment branch rescued the draw: keep the plan-path
          // rejection as the mismatch evidence.
          splitDiagnostics.firstMismatchReason = planReject.reason;
          splitDiagnostics.firstMismatchIndex = planReject.index;
        }
        splitDiagnostics.splitPrefix = split ? split.prefix : -1;
        splitDiagnostics.splitTotal = split ? split.total : (diagItems ? diagItems.length : 0);
        if (accepted) splitDiagnostics.splitCalls += 1;
        else splitDiagnostics.splitMissCalls += 1;
        if (!accepted) {
          const opaqueLead = diagLeadingOpaqueBackgroundCount(diagItems, diagInstances);
          splitDiagnostics.splitMissLeadingOpaqueCount = opaqueLead;
          splitDiagnostics.splitMissOpaqueBackgroundAfterDrain = opaqueLead > 0;
        }
      } catch { /* M1274 diagnostics only */ }
      try {
        backdropGates.lastSplitPrefix = split ? split.prefix : -1;
        backdropGates.lastSplitTotal = split ? split.total : (planArg && Array.isArray(planArg.items) ? planArg.items.length : 0);
        backdropGates.lastSplitReason = splitBranch;
        backdropGates.evidenceFallbackTaken = splitBranch === 'evidence' || splitBranch === 'buffered-segment';
        backdropGates.seg0FullPlanItemsPresent = seg0FullPlanItems !== null;
      } catch { /* diagnostic only */ }
      // M971: record segment 0's emitted lead BEFORE any drain callback can
      // re-enter drawPlan (a game callback may draw or dispose mid-drain).
      if (segmentIndex === 0) noteSegmentZeroDrawn(planArg, packedArg, split !== null);
      if (split) {
        // M1206: instances painted by this split draw (prefix + suffix).
        backdropGates.totalInstancesDrawnEstimate = Math.max(0, split.total);
        const prefix = sliceDrawPlanView(planArg, packedArg, 0, split.prefix);
        const prefixResult = originalDrawPlan.call(this, prefix.plan, prefix.packed, ctxArg);
        // M990: the game drain runs with the letterbox proxy armed.
        if (needsPresent) withViewportProxyUnbypassed(() => presentWithIsolation(timestamp));
        else withViewportProxyUnbypassed(() => drainGameAtSplitPoint(timestamp));
        // M810 r2 (P2-1): the split drain runs arbitrary game rAF callbacks
        // inside drawPlan — one may dispose the boot mid-frame. dispose()
        // restores the renderer hooks and tears down the handle, so the
        // captured originalDrawPlan would now draw the suffix onto the live,
        // disposed renderer. Bail out with the prefix result instead;
        // render() re-checks `disposed` after handle.renderFrame returns
        // before any shared-GL accounting (D3), so the tick aborts cleanly.
        if (disposed) return prefixResult;
        if (split.prefix >= split.total) return prefixResult;
        const suffix = sliceDrawPlanView(planArg, packedArg, split.prefix, split.total);
        return originalDrawPlan.call(this, suffix.plan, suffix.packed, ctxArg);
      }
      // M990: the game drain runs with the letterbox proxy armed.
      if (needsPresent) withViewportProxyUnbypassed(() => presentWithIsolation(timestamp));
      else withViewportProxyUnbypassed(() => drainGameAtSplitPoint(timestamp));
      if (disposed) return undefined;
      // M971: a segment-0 draw that took the legacy fallback (split miss)
      // still emitted its whole buffered lead before the drain ran; the
      // record above already captured it, so later cumulative segments
      // skip exactly the replayed lead instead of repainting it.
      return originalDrawPlan.call(this, planArg, packedArg, ctxArg);
    };
    renderer.drawPlan = wrappedDrawPlan;
    rendererHookRecord.wrappedDrawPlan = wrappedDrawPlan;
  }

  function resolveMainCanvas() {
    if (mainCanvas && isNodeConnected(mainCanvas, doc)) {
      maybeAdoptLetterboxOwner(mainCanvas);
      return mainCanvas;
    }
    mainCanvas = doc ? findMainCanvas(doc, options) : null;
    maybeAdoptLetterboxOwner(mainCanvas);
    return mainCanvas;
  }

  // M990: adopt the primary virtual WebGL canvas as the shared-mode letterbox
  // owner (webgl2-3d only). Adoption is sticky once a connected canvas is
  // found; a disconnected owner is dropped on the next resolve.
  function maybeAdoptLetterboxOwner(candidate) {
    if (resolvedMode !== 'webgl2-3d') return;
    if (candidate && typeof candidate === 'object' && isNodeConnected(candidate, doc)) {
      if (letterboxOwner !== candidate) {
        letterboxOwner = candidate;
        letterboxRect = readVirtualLayoutRect(candidate);
        if (boot.screenCanvas) applyScreenCanvasSizing();
      }
      return;
    }
    if (letterboxOwner && !isNodeConnected(letterboxOwner, doc)) {
      letterboxOwner = null;
      letterboxRect = null;
      if (glViewportProxyState) glViewportProxyState.mapping = null;
    }
  }

  function summarizeUpload(result) {
    if (!result || typeof result !== 'object') return null;
    let texId = null;
    if (typeof result.texId === 'string' || typeof result.texId === 'number') texId = result.texId;
    let error = null;
    if (result.error) {
      error = typeof result.error === 'string'
        ? result.error
        : (typeof result.error.message === 'string' ? result.error.message : String(result.error));
    }
    return {
      ok: result.ok !== false,
      uploaded: result.uploaded === true,
      skipped: result.skipped === true,
      reason: result.reason !== undefined ? result.reason : null,
      width: typeof result.width === 'number' ? result.width : null,
      height: typeof result.height === 'number' ? result.height : null,
      texId,
      error,
    };
  }

  function isIsolatedMainWebGL2Canvas(canvas) {
    try {
      return Boolean(canvas && typeof backend === 'object' && backend
        && typeof backend.isWebGL2Isolated === 'function'
        && backend.isWebGL2Isolated(canvas) === true);
    } catch {
      return false;
    }
  }

  // M1338: present rect for an isolated WebGL2 main canvas. Unlike a 2d
  // canvas, the game renders into its own host-native backing at the
  // element's box; composite that texture at the element's layout rect so
  // letterboxed 3D (boxhead 4:3 inside a wider viewport) lands where Chrome
  // puts the canvas instead of stretching to the full viewport. Caller
  // options.presentRect still wins when explicitly supplied.
  function isolatedMainCanvasPresentRect() {
    if (options.presentRect !== undefined) return null;
    if (resolvedMode !== 'canvas2d') return null;
    const canvas = resolveMainCanvas();
    if (!isIsolatedMainWebGL2Canvas(canvas)) return null;
    const rect = readVirtualLayoutRect(canvas);
    if (!rect) return null;
    return [rect.x, rect.y, rect.width, rect.height];
  }

  function uploadMainCanvas() {
    if (disposed) return { uploaded: false, reason: 'disposed' };
    if (resolvedMode !== 'canvas2d' || !presenter) return { uploaded: false, reason: 'mode' };
    const canvas = resolveMainCanvas();
    if (!canvas) return { uploaded: false, reason: 'no-canvas' };
    stats.uploadCalls += 1;
    const uploadOptions = { backend };
    if (isIsolatedMainWebGL2Canvas(canvas)) {
      // M1338: an isolated WebGL2 context draws straight into its native
      // canvas without 2d ops bumping the backend dirty version; force a
      // fresh upload of the current pixels every presented frame.
      uploadOptions.dirty = true;
    }
    const result = presenter.upload(canvas, uploadOptions);
    if (result && result.uploaded === true) stats.uploadedFrames += 1;
    return result || { uploaded: false };
  }

  function buildPresentContext(timestamp) {
    let info = null;
    try {
      info = typeof presenter.getTextureInfo === 'function' ? presenter.getTextureInfo() : null;
    } catch {
      info = null;
    }
    return {
      presenter,
      handle,
      renderer: handle ? handle.renderer : null,
      gl: sharedGlState.gl,
      backend,
      doc,
      mode: resolvedMode,
      timestamp: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : null,
      viewport: { ...viewport },
      info,
      frameIndex: renderCalls,
    };
  }

  function presenterHasBuiltInDraw() {
    if (!presenter || typeof presenter.draw !== 'function') return false;
    return typeof presenter.drawBuiltIn === 'function'
      || typeof presenter.drawQuad === 'function'
      || typeof presenter.present === 'function';
  }

  function presentInsideFrame(timestamp) {
    if (disposed) return { presented: false, reason: 'disposed' };
    if (resolvedMode !== 'canvas2d' || !presenter) return { presented: false, reason: 'mode' };
    const ctx = buildPresentContext(timestamp);
    const hook = typeof options.present === 'function'
      ? options.present
      : (typeof deps.present === 'function' ? deps.present : null);
    const info = ctx.info;
    if (hook) {
      // M626: count the attempt before invoking so a throwing hook still
      // registers a call; presentWithIsolation records the error.
      stats.presentCalls += 1;
      const result = hook(ctx);
      stats.presentedFrames += 1;
      return { presented: true, via: 'hook', result };
    }
    const layoutPresentRect = isolatedMainCanvasPresentRect();
    const presentRect = layoutPresentRect !== null ? layoutPresentRect : options.presentRect;
    const ready = info ? info.ready === true : Boolean(typeof presenter.drawReady === 'function' && presenter.drawReady());
    const drawFn = typeof options.drawGameTexture === 'function'
      ? options.drawGameTexture
      : (typeof deps.drawGameTexture === 'function' ? deps.drawGameTexture : null);
    if (drawFn && ready) {
      stats.presentCalls += 1;
      const drawOpts = {
        drawFn,
        renderer: handle ? handle.renderer : null,
        rect: presentRect,
        uvRect: options.presentUvRect,
        timestamp,
      };
      if (layoutPresentRect !== null) {
        // M1338 P2-1: the layout rect is CSS px; a drawFn-forwarded
        // drawBuiltIn({}) inherits `viewport`/`rect` from these opts, so
        // carry dpr (object without width/height) for the presenter's
        // rect branch to DPR-scale the rect into the surface. The
        // presenter's drawBuiltIn bridge forwards only
        // rect/uvRect/viewport/opacity and drops a sibling
        // `surfaceHeight`, so wrap the drawFn and inject the surface
        // height into its drawBuiltIn overrides instead.
        const dpr = typeof viewport.dpr === 'number' && Number.isFinite(viewport.dpr) && viewport.dpr > 0 ? viewport.dpr : 1;
        const surfaceHeight = Math.max(1, Math.round(viewport.height * dpr));
        drawOpts.viewport = { dpr };
        drawOpts.surfaceHeight = surfaceHeight;
        const userDrawFn = drawFn;
        drawOpts.drawFn = (handleArg, infoArg, optsArg) => {
          const inner = optsArg && typeof optsArg === 'object' ? optsArg : {};
          const innerDrawBuiltIn = inner.drawBuiltIn;
          return userDrawFn(handleArg, infoArg, {
            ...inner,
            drawBuiltIn: typeof innerDrawBuiltIn === 'function'
              ? (overrides) => {
                  const ov = overrides && typeof overrides === 'object' ? overrides : {};
                  return innerDrawBuiltIn({ ...ov, surfaceHeight: ov.surfaceHeight ?? surfaceHeight });
                }
              : innerDrawBuiltIn,
          });
        };
      }
      const result = presenter.draw(drawOpts);
      stats.presentedFrames += 1;
      return { presented: true, via: 'drawFn', result };
    }
    const renderer = handle ? handle.renderer : null;
    if (ready && renderer && (typeof renderer.drawTextureQuad === 'function' || typeof renderer.compositeLayer === 'function')) {
      stats.presentCalls += 1;
      const result = presenter.draw({
        renderer,
        rect: presentRect,
        uvRect: options.presentUvRect,
        timestamp: ctx.timestamp,
      });
      stats.presentedFrames += 1;
      return { presented: true, via: 'renderer', result };
    }
    // Default built-in presenter draw path (M546): `presenter.draw(presentCtx)` draws the
    // uploaded game canvas as a WebGL2 textured quad. Only presenters exposing built-in draw
    // entry points (drawBuiltIn/drawQuad/present) with a shared GL context take this path;
    // custom presenters without built-in draw and frames without presenter/GL keep the
    // presentSkipped accounting below.
    if (ready && ctx.gl && presenterHasBuiltInDraw()) {
      stats.presentCalls += 1;
      let drawCtx = ctx;
      if (layoutPresentRect !== null) {
        // M1338: pass the layout rect (top-left CSS px) and let the
        // presenter map it into the surface; omit the full-viewport object
        // because the presenter prefers it over `rect`.
        const dpr = typeof viewport.dpr === 'number' && Number.isFinite(viewport.dpr) && viewport.dpr > 0 ? viewport.dpr : 1;
        drawCtx = {
          ...ctx,
          rect: layoutPresentRect,
          // M1338 P2-1: object without width/height so the presenter's
          // rect branch scales the CSS rect by dpr; a full-viewport
          // object would win over `rect` entirely.
          viewport: { dpr },
          surfaceHeight: Math.max(1, Math.round(viewport.height * dpr)),
        };
      }
      const result = presenter.draw(drawCtx);
      stats.presentedFrames += 1;
      return { presented: true, via: 'builtIn', result };
    }
    stats.presentSkipped += 1;
    return { presented: false, reason: ready ? 'no-present-hook' : 'not-ready' };
  }

  function presentGameCanvas(drawOptions) {
    if (disposed) throw airWebBootError(CODES.DISPOSED, 'air-web-boot: presentGameCanvas called after dispose');
    if (resolvedMode !== 'canvas2d' || !presenter) {
      return { presented: false, reason: 'mode' };
    }
    const extra = drawOptions && typeof drawOptions === 'object' ? drawOptions : {};
    const info = typeof presenter.getTextureInfo === 'function' ? presenter.getTextureInfo() : null;
    const ready = info ? info.ready === true : Boolean(typeof presenter.drawReady === 'function' && presenter.drawReady());
    if (!ready) return { presented: false, reason: 'not-ready' };
    const drawFn = typeof extra.drawFn === 'function'
      ? extra.drawFn
      : (typeof options.drawGameTexture === 'function' ? options.drawGameTexture : null);
    const renderer = handle ? handle.renderer : null;
    // M683 R3: present hooks share the active render tick (M680 P1 in-frame
    // path); the manual presentGameCanvas path resolves the same fallback
    // instead of passing an absent timestamp through as undefined.
    const presentTimestamp = (typeof extra.timestamp === 'number' && Number.isFinite(extra.timestamp))
      ? extra.timestamp
      : (typeof lastRenderTimestamp === 'number' && Number.isFinite(lastRenderTimestamp) ? lastRenderTimestamp : nowMs());
    // M626: count the attempt up front; a throwing draw counts as a call and
    // an error (never a presented frame) and still propagates to the caller.
    if (drawFn) {
      stats.presentCalls += 1;
      let result;
      try {
        result = presenter.draw({ drawFn, renderer, rect: extra.rect || options.presentRect, uvRect: extra.uvRect || options.presentUvRect, timestamp: presentTimestamp });
      } catch (err) {
        stats.presentErrors += 1;
        throw err;
      }
      stats.presentedFrames += 1;
      return { presented: true, via: 'drawFn', result };
    }
    if (renderer && (typeof renderer.drawTextureQuad === 'function' || typeof renderer.compositeLayer === 'function')) {
      stats.presentCalls += 1;
      let result;
      try {
        result = presenter.draw({ renderer, rect: extra.rect || options.presentRect, uvRect: extra.uvRect || options.presentUvRect, timestamp: presentTimestamp });
      } catch (err) {
        stats.presentErrors += 1;
        throw err;
      }
      stats.presentedFrames += 1;
      return { presented: true, via: 'renderer', result };
    }
    return { presented: false, reason: 'no-present-hook' };
  }

  function currentAssemblyViewport() {
    if (handle && typeof handle.getViewport === 'function') {
      try {
        const parsed = normalizeViewportInput(handle.getViewport());
        if (parsed) {
          refreshSafeAreaInsets(parsed.width, parsed.height);
          return parsed;
        }
      } catch {
        // Fall back to the cached boot viewport.
      }
    }
    refreshSafeAreaInsets(viewport.width, viewport.height);
    return { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
  }

  // Input hit-testing style source: resolve the queried node directly on the
  // single tree. The resolver invalidates the node's cached entry and
  // recomputes its ancestor chain from the live node state (inline display:none
  // / pointer-events:none set by a click handler is visible immediately, and
  // the resolved StyleRecord is stamped on the same node). The document dirty
  // queue is left intact so the next frame tick still flushes those mutations
  // through the single dirty channel (no swallowed/re-buffered records).
  function bootStyleOf(liveNode) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    const fallback = () => {
      if (liveNode.styleRecord !== undefined && liveNode.styleRecord !== null) return liveNode.styleRecord;
      if (liveNode.style && typeof liveNode.style === 'object') return liveNode.style;
      return null;
    };
    if (disposed || liveNode.nodeType !== 1) return fallback();
    const resolver = handle && handle.styleResolver && typeof handle.styleResolver === 'object'
      ? handle.styleResolver
      : null;
    if (!resolver || typeof resolver.resolveNode !== 'function') return fallback();
    try {
      if (typeof resolver.invalidate === 'function') resolver.invalidate(liveNode);
      const record = resolver.resolveNode(liveNode, { viewport: currentViewportForAssembly() });
      if (record !== null && record !== undefined) return record;
    } catch {
      // Fall through to the cached style record.
    }
    return fallback();
  }

  function sameViewportValue(a, b) {
    return !!a && !!b && a.width === b.width && a.height === b.height && a.dpr === b.dpr;
  }

  function sameResizeValue(a, b) {
    if (!sameViewportValue(a, b)) return false;
    const aInsets = a && a.safeAreaInsets ? a.safeAreaInsets : safeAreaInsets;
    const bInsets = b && b.safeAreaInsets ? b.safeAreaInsets : safeAreaInsets;
    return sameSafeAreaInsets(aInsets, bInsets);
  }

  // M701 R6: queue a resize observed while a frame (or deferred resize flush) is in flight.
  // Coalescing decision: the latest viewport wins, intermediate sizes are dropped without a
  // layout pass or virtual resize dispatch, and a resize that returns to the currently
  // applied viewport cancels the pending target entirely. The queued viewport is applied
  // once when the active frame ends (flushPendingResize).
  function queueDeferredResize(next) {
    if (!next) return false;
    const applied = appliedViewport();
    const appliedWithInsets = { ...applied, safeAreaInsets: { ...safeAreaInsets } };
    if (sameResizeValue(next, appliedWithInsets)) {
      if (pendingResize) {
        pendingResize = null;
        stats.resizeCoalesced += 1;
      }
      return false;
    }
    if (pendingResize) {
      if (sameResizeValue(next, pendingResize)) return true;
      stats.resizeCoalesced += 1;
    }
    stats.resizeDeferred += 1;
    pendingResize = {
      width: next.width,
      height: next.height,
      dpr: next.dpr,
      safeAreaInsets: next.safeAreaInsets ? { ...next.safeAreaInsets } : { ...safeAreaInsets },
    };
    return true;
  }

  function commitResizeViewport(next) {
    viewport = { width: next.width, height: next.height, dpr: next.dpr };
    if (next.safeAreaInsets) {
      const changed = !sameSafeAreaInsets(safeAreaInsets, next.safeAreaInsets);
      safeAreaInsets = { ...next.safeAreaInsets };
      if (changed) {
        const resolver = handle && handle.styleResolver && typeof handle.styleResolver === 'object'
          ? handle.styleResolver
          : null;
        if (resolver && typeof resolver.invalidateAll === 'function') {
          try { resolver.invalidateAll(); } catch { /* best-effort */ }
        }
      }
    } else {
      refreshSafeAreaInsets(viewport.width, viewport.height);
    }
    boot.viewport = { ...viewport };
    applyScreenCanvasSizing();
  }

  function dispatchVirtualResize() {
    if (disposed) return;
    if (webhost && typeof webhost.resize === 'function') {
      try {
        webhost.resize(viewport);
      } catch (err) {
        pushError({ phase: 'resize', message: errorMessage(err) });
      }
    }
  }

  // Runs after the active frame completes (render() finally) while `rendering` stays true so a
  // reentrant render() from a resize listener fails closed. Each pass commits the coalesced
  // viewport, reruns the synchronous layout pass, then dispatches one virtual window resize;
  // a resize emitted from inside that dispatch is coalesced into one more pass (bounded).
  function flushPendingResize() {
    if (disposed || resizeFlushActive || !pendingResize) return false;
    resizeFlushActive = true;
    let passes = 0;
    try {
      while (pendingResize && !disposed && passes < MAX_DEFERRED_RESIZE_PASSES) {
        const next = pendingResize;
        pendingResize = null;
        passes += 1;
        commitResizeViewport(next);
        refreshLayoutForResize();
        stats.resizeApplied += 1;
        if (disposed) break;
        dispatchVirtualResize();
      }
    } finally {
      resizeFlushActive = false;
    }
    // M717: a resize listener that keeps emitting a new viewport on every flush pass
    // exhausts the bound with a target still queued. Dropping it silently (the pre-M717
    // behavior) stranded the applied viewport and lost the final size with no signal, so
    // count the cap in diagnostics; the next presented frame / host resize re-applies.
    if (pendingResize && !disposed) stats.resizeFlushCapped += 1;
    return passes > 0;
  }

  // Run a synchronous assembly layout pass for the new viewport (before game resize
  // listeners read geometry) with the canvas2d present hook suspended so the resize
  // listeners observe fresh clientWidth/clientHeight and layout boxes.
  // M701 R6: never nest this pass inside an in-flight frame — a resize fired from a present
  // hook or held rAF callback is deferred to flushPendingResize instead (nesting a second
  // handle.renderFrame inside the outer frame is the same corruption class M680 D3 fixed
  // for reentrant render()).
  function refreshLayoutForResize() {
    if (!handle || disposed) return false;
    if (rendering && !resizeFlushActive) {
      queueDeferredResize({ ...viewport, safeAreaInsets: { ...safeAreaInsets } });
      return false;
    }
    if (layoutFeedback && typeof layoutFeedback.invalidateBoxes === 'function') {
      try {
        layoutFeedback.invalidateBoxes();
      } catch {
        // Best-effort box invalidation; runtime layout still overwrites the snapshot.
      }
    }
    flushLiveDocumentDirty();
    markRootDirty();
    if (typeof handle.renderFrame !== 'function') return false;
    presentSuspended += 1;
    try {
      // Internal layout passes read (never tick) the clock: only explicit
      // frame ticks advance the monotonic floor, so a host-resize layout at
      // source time ~1000 cannot poison a later caller-supplied render(16).
      handle.renderFrame(nowMs());
    } catch (err) {
      pushError({ phase: 'resize-layout', message: errorMessage(err) });
    } finally {
      presentSuspended -= 1;
    }
    return true;
  }

  // M1414: bounded synchronous geometry flush for dirty getBoundingClientRect reads.
  // Runs the same live sync + layout/render pass as the resize refresh so a dirty DOM read
  // observes fresh boxes without waiting for the next rAF tick. Never nests inside an
  // active frame (renderFrame, drawPlan/drain or deferred resize flush): reentrant reads
  // get `false` and the layout provider keeps serving the current map.
  // M1497: this pass is a geometry read side effect, not a boot render() tick (it suspends
  // present and skips frame accounting/drain). Input dispatch layout reads (hit-test,
  // focus scroll-into-view) and app rect reads routinely fire it right after :hover/:focus/
  // :active mutated pseudo state; consuming the runtime's dirty state there left the next
  // explicit render() short-circuiting to `{ rendered: false, reason: 'clean' }` with the
  // style change silently swallowed. Re-arm a render-only frame so the next render() still
  // paints the updated plan and clears the dirty only after that paint.
  function flushGeometryForRead() {
    if (disposed || !handle) return false;
    // Before the first render() the boot has not laid the page out in dom-ui mode
    // (and canvas modes already ran the direct initial layout); keep the pre-first-frame
    // "no layout boxes yet" contract instead of rendering a frame from a geometry read.
    if (renderCalls === 0) return false;
    if (rendering || resizeFlushActive || geometryFlushActive) return false;
    if (typeof handle.renderFrame !== 'function') return false;
    geometryFlushActive = true;
    try {
      const syncResult = flushLiveDocumentDirty();
      if (syncRecordCount(syncResult) === 0) markRootDirty();
      presentSuspended += 1;
      try {
        const result = handle.renderFrame(nowMs());
        if (result && result.rendered === true) {
          markOverlayDirty('geometry-flush');
          return true;
        }
        if (result && result.reason === 'clean') return true;
        return false;
      } catch (err) {
        pushError({ phase: 'geometry-flush', message: errorMessage(err) });
        return false;
      } finally {
        presentSuspended -= 1;
      }
    } finally {
      geometryFlushActive = false;
    }
  }

  // Initial layout pass for canvas pipeline modes (M558): scripts running during init see
  // `canvas.clientWidth === 0` because the AIR1 assembly only lays out on the first rendered
  // frame, so a top-level `resize()` sizes the game canvas backing to 1x1. Run the layout
  // engine once directly (style resolution + layout boxes captured by the layout feedback
  // provider, no runtime frame / GL work) so the immediate resize notification below lets the
  // game's resize handler observe the real viewport-sized layout boxes and size its canvas.
  function runInitialLayout() {
    if (!handle || disposed) return false;
    if (handle.imageState === 'pending' || handle.imageState === 'failed') return false;
    if (handle.fontState === 'pending' || handle.fontState === 'failed') return false;
    const engine = handle.layoutEngine;
    if (!engine || typeof engine.layoutTree !== 'function') return false;
    const vp = currentAssemblyViewport();
    const timestamp = nowMs();
    const resolver = handle.styleResolver && typeof handle.styleResolver === 'object' ? handle.styleResolver : null;
    const resolveOptions = { viewport: viewportWithSafeArea(), timestamp };
    const styleCache = new Map();
    const resolveResolverRecord = (node) => {
      if (!resolver || typeof resolver.resolveNode !== 'function') return null;
      try {
        const record = resolver.resolveNode(node, resolveOptions);
        return record === undefined ? null : record;
      } catch {
        return null;
      }
    };
    const getStyleRecord = (node) => {
      if (!node || typeof node !== 'object') return null;
      if (styleCache.has(node)) return styleCache.get(node);
      let record = resolveResolverRecord(node);
      if ((record === null || record === undefined) && node.styleRecord !== undefined && node.styleRecord !== null) {
        record = node.styleRecord;
      }
      if (record === null || record === undefined) {
        let parent = node.parentNode && typeof node.parentNode === 'object' ? node.parentNode : null;
        let guard = 0;
        while (parent && guard < 64) {
          if (parent.nodeType === 1) {
            record = resolveResolverRecord(parent);
            if ((record === null || record === undefined) && parent.styleRecord !== undefined && parent.styleRecord !== null) {
              record = parent.styleRecord;
            }
            break;
          }
          parent = parent.parentNode && typeof parent.parentNode === 'object' ? parent.parentNode : null;
          guard += 1;
        }
      }
      const out = record === undefined ? null : record;
      styleCache.set(node, out);
      return out;
    };
    const fontEngine = handle && handle.fontEngine && typeof handle.fontEngine === 'object' ? handle.fontEngine : null;
    const measureTextRun = (input) => {
      const inp = input && typeof input === 'object' ? input : {};
      const text = typeof inp.text === 'string' ? inp.text : '';
      const style = inp.style && typeof inp.style === 'object' ? inp.style : {};
      if (fontEngine && typeof fontEngine.measureText === 'function') {
        try {
          const measured = fontEngine.measureText(text, style, inp);
          if (measured && typeof measured === 'object') {
            const width = Number.isFinite(measured.width) ? Math.max(0, measured.width) : 0;
            const height = Number.isFinite(measured.height) ? Math.max(0, measured.height) : 0;
            const lines = Array.isArray(measured.lines) ? measured.lines : null;
            return lines ? { width, height, lines } : { width, height };
          }
        } catch {
          // Fall through to the deterministic size-based estimate.
        }
      }
      const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
      return { width: text.length * fontSize * 0.5, height: fontSize * 1.2 };
    };
    if (layoutFeedback && typeof layoutFeedback.invalidateBoxes === 'function') {
      try {
        layoutFeedback.invalidateBoxes();
      } catch {
        // Fresh capture below still replaces the snapshot.
      }
    }
    flushLiveDocumentDirty();
    const rootNode = handle.root || (handle.doc && handle.doc.documentElement) || null;
    if (!rootNode) return false;
    try {
      const result = engine.layoutTree(rootNode, {
        viewport: viewportWithSafeArea(),
        timestamp,
        getStyleRecord,
        measureTextRun,
      });
      return !!(result && result.nodes);
    } catch (err) {
      pushError({ phase: 'initial-layout', message: errorMessage(err) });
      return false;
    }
  }

  // Notify the virtual window of a resize after the initial layout so game resize listeners run
  // with fresh layout boxes (webhost.resize() no-ops when the viewport value is unchanged, so
  // dispatch the event directly on the virtual window / onresize handler like host resize does).
  function notifyInitialResize() {
    if (options.notifyResizeOnInit === false) return false;
    const win = webhost && webhost.window && typeof webhost.window === 'object' ? webhost.window : null;
    if (!win) return false;
    let event = null;
    if (typeof win.Event === 'function') {
      try {
        event = new win.Event('resize', { bubbles: false, cancelable: false });
      } catch {
        event = null;
      }
    }
    if (!event || typeof event !== 'object' || event.type !== 'resize') {
      event = {
        type: 'resize',
        bubbles: false,
        cancelable: false,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
      };
    }
    if (typeof win.dispatchEvent === 'function') {
      try {
        win.dispatchEvent(event);
      } catch (err) {
        pushError({ phase: 'initial-resize', message: errorMessage(err) });
      }
    }
    if (typeof win.onresize === 'function') {
      try {
        win.onresize.call(win, event);
      } catch (err) {
        pushError({ phase: 'initial-resize', message: errorMessage(err) });
      }
    }
    return true;
  }

  // M701 R4: evaluate the media-gate time budget for one tick. A pending episode starts
  // when the gate first observes pending media and is measured on the boot clock; once
  // it reaches `options.mediaGateTimeoutMs` the gate fails open for the rest of that
  // episode (`timedOut` latches until pending drops to 0) so a never-settling source can
  // no longer starve the queued game rAF callbacks. M717: the episode is keyed to the
  // pending SET identity — when every source the episode timed out on has settled and a
  // different source is pending (the common <img src> swap, with no tick ever observing
  // zero), the budget and latch restart for the new source instead of failing it open
  // for free. Returns `{ pending, gated, timedOut, elapsedMs }`; `gated` is true only
  // while the gate should still hold the frame.
  function evaluateMediaGate(pendingCount) {
    if (pendingCount <= 0) {
      const hadEpisode = mediaGatePendingSinceMs !== null || mediaGateTimedOut;
      mediaGatePendingSinceMs = null;
      mediaGateTimedOut = false;
      mediaGatePendingSignature = '';
      // M763: the gate opened (media settled) — release any held clock so
      // the present tick resumes game-visible time from the frozen point.
      if (clockHoldActive) releaseClockHold();
      // M737: the held-clock episode closes with the gate episode. The span
      // was already folded into totals on every gated tick; clear the anchor.
      mediaGateHeldSinceMs = null;
      if (hadEpisode && !mediaDisposed) {
        lastMediaSnapshot = buildMediaSnapshot();
        boot.imageResources = lastMediaSnapshot;
      }
      return { pending: 0, gated: false, timedOut: false, elapsedMs: 0 };
    }
    const now = nowMs();
    const signature = pendingMediaSignature();
    const episodeStale = mediaGatePendingSinceMs !== null
      && signature !== ''
      && mediaGatePendingSignature !== ''
      && signature !== mediaGatePendingSignature
      && !signatureHasTimedOutSource(signature, mediaGatePendingSignature);
    // M737: a stale-episode restart closes the previous held span (a new
    // episode starts a fresh anchor below); the totals already folded on the
    // gated ticks stand, so `heldMsLast` keeps describing the last episode.
    if (episodeStale) mediaGateHeldSinceMs = null;
    if (mediaGatePendingSinceMs === null || episodeStale) {
      mediaGatePendingSinceMs = now;
      mediaGateTimedOut = false;
      mediaGatePendingSignature = signature;
    } else if (mediaGatePendingSignature === '') {
      mediaGatePendingSignature = signature;
    }
    // M763 budget clock runs on the RAW wall source: while held, nowMs()
    // is frozen at the episode's first gated instant, so elapsed must be
    // measured raw-vs-raw (both anchors are raw) for the 5000ms fail-open
    // to fire on wall time exactly as before. Default-off keeps the
    // single-read path (`now` above).
    const elapsedMs = cfg.holdClockWhileMediaGated === true
      ? Math.max(0, rawNowMs() - mediaGatePendingSinceMs)
      : Math.max(0, now - mediaGatePendingSinceMs);
    if (!mediaGateTimedOut && elapsedMs >= cfg.mediaGateTimeoutMs) {
      mediaGateTimedOut = true;
      stats.mediaGateTimeouts += 1;
    }
    return { pending: pendingCount, gated: !mediaGateTimedOut, timedOut: mediaGateTimedOut, elapsedMs };
  }

  // True while at least one source the gate episode started with is still pending, so
  // the episode legitimately continues (a second source joining later shares the
  // episode's remaining elapsed budget by design — the whole-gate budget is
  // elapsed-based from the episode's first pending tick, not per-source).
  function signatureHasTimedOutSource(currentSignature, episodeSignature) {
    if (!currentSignature || !episodeSignature) return false;
    const current = new Set(currentSignature.split('\n'));
    const episode = episodeSignature.split('\n');
    for (let i = 0; i < episode.length; i += 1) {
      if (episode[i] && current.has(episode[i])) return true;
    }
    return false;
  }

  function buildAbortedFrameResult(frameIndex, ts, drainInvoked, uploadResult, reason) {
    return {
      rendered: false,
      frameIndex,
      timestamp: ts,
      mode: resolvedMode,
      reason,
      drainedCallbacks: drainInvoked,
      uploaded: !!(uploadResult && uploadResult.uploaded === true),
      upload: summarizeUpload(uploadResult),
      assembly: null,
    };
  }

  function render(timestamp) {
    if (disposed) {
      throw airWebBootError(CODES.DISPOSED, 'air-web-boot: render() called after dispose');
    }
    if (state !== 'ready') {
      throw airWebBootError(CODES.NOT_INITIALIZED, `air-web-boot: render() requires a successful init() first (state=${state})`);
    }
    if (rendering) {
      // Reentrant render() from a rAF/present hook would nest a second drawPlan inside the
      // current frame and reset renderer frame state; fail closed without running it (M680 D3).
      const busyError = airWebBootError(CODES.FRAME_FAILED, 'air-web-boot: render() called reentrantly while a frame is in progress');
      if (options.throwOnFrameError === true) throw busyError;
      return {
        rendered: false,
        reason: 'render-in-progress',
        frameIndex: renderCalls,
        timestamp: nowMs(),
        mode: resolvedMode,
        drainedCallbacks: 0,
        uploaded: false,
        upload: null,
        error: busyError.message,
        code: busyError.code,
      };
    }
    rendering = true;
    const ts = tickClock(timestamp);
    lastRenderTimestamp = ts;
    renderCalls += 1;
    const frameIndex = renderCalls;
    const tickStartMs = safePhaseNowMs();
    tickLayoutMs = 0;
    tickLayoutCalls = 0;
    tickStyleMs = 0;
    tickStyleCalls = 0;
    phaseTickActive = true;
    let drain = { invoked: 0, errors: 0 };
    let uploadResult = null;
    try {
      // M683 R1: no drain before the media gate. The M680 D3 early drain kept
      // by the serialized M669/M680 merge re-invoked held callbacks on gated
      // ticks (clearing the shared buffer with no overlay redraw) and again
      // post-gate, doubling self-re-registering loops. The single drain runs
      // after the gate below; dispose-during-drain is caught after it.
      if (disposed) {
        const aborted = buildAbortedFrameResult(frameIndex, ts, 0, uploadResult, 'disposed');
        return publishLastFrame(aborted, null, tickStartMs);
      }
      // M1414: record whether this tick starts with live dirty state, then flush once.
      // The post-drain sync below only runs when the drain or a new mutation produced
      // dirty state between the two call sites; overlay redraw marking is gated on this
      // flag plus the other real state changes collected during the tick.
      const docDirtyBeforeSync = docHasPendingDirty();
      const firstSyncResult = flushLiveDocumentDirty();
      const firstSyncRecords = syncRecordCount(firstSyncResult);
      let overlayStateDirtyThisTick = docDirtyBeforeSync || firstSyncRecords > 0;
      let overlayMarkedThisTick = false;
      refreshMediaResources();
      if (mediaViewportChangedFlag) {
        mediaViewportChangedFlag = false;
        overlayStateDirtyThisTick = true;
      }
      const mediaPendingCount = currentMediaPending();
      const mediaGate = evaluateMediaGate(mediaPendingCount);
      if (mediaGate.timedOut) {
        // M701 R4: the pending episode exceeded its time budget — fail open. The frame
        // below runs normally (queued game callbacks drain, overlay redraws) without
        // waiting for the stuck source; `mediaReadyDirty` still triggers a redraw once
        // the episode settles. Counters expose the fail-open frames in diagnostics.
        // M763: fail-open is a release point — the held clock resumes from
        // the frozen instant before the drain below runs game callbacks.
        if (clockHoldActive) releaseClockHold();
        stats.mediaGateFailOpenFrames += 1;
        lastMediaSnapshot = buildMediaSnapshot();
        boot.imageResources = lastMediaSnapshot;
      }
      if (mediaGate.timedOut && clockHoldActive) {
        // M763 fail-open release (see the timedOut block above): kept
        // adjacent to the drain so no presented path can skip it.
        releaseClockHold();
      }
      if (mediaGate.gated) {
        // M737: bookkeep the held span. Every gated tick advances the boot
        // clock by the host delta even though no frame presents (M715); fold
        // that delta into the episode totals here so the first presented
        // frame can report the hold instead of it arriving as one giant
        // game frame delta. Clamped (rewinding) ticks fold 0.
        if (mediaGateHeldSinceMs === null) {
          mediaGateHeldSinceMs = mediaGatePendingSinceMs === null ? ts : mediaGatePendingSinceMs;
          mediaGateHeldMsLast = 0;
        }
        mediaGateHeldTicks += 1;
        gameClockHeldTicks += 1;
        // M763: with the held clock on, the raw span (not the frozen ts
        // delta) is the hold; engage once per episode. The freeze engages
        // at THIS tick's instant, so held callbacks drain at the frozen
        // instant on the first presented frame.
        if (cfg.holdClockWhileMediaGated === true) {
          engageClockHold(ts);
          clockHoldTicks += 1;
          mediaGateHeldMsLast = clockHoldGapMs();
        } else {
          mediaGateHeldMsLast = Math.max(0, ts - mediaGateHeldSinceMs);
        }
        mediaGateHeldMsTotal = Math.max(mediaGateHeldMsTotal, mediaGateHeldMsLast);
        // M669: hold queued game rAF callbacks while media is pending. Draining first
        // lets a shared-context game pass clear/repaint the default framebuffer on a
        // tick that never redraws the AIR1 overlay, leaving 3D-only captures (the
        // boxhead menu overlay vanished under its Three.js scene). Callbacks stay in
        // the queue and run on the first presented frame after the gate opens.
        drain = { invoked: 0, errors: 0 };
        stats.mediaGatedFrames += 1;
        lastMediaSnapshot = buildMediaSnapshot();
        boot.imageResources = lastMediaSnapshot;
        const gated = {
          rendered: false,
          pending: true,
          reason: 'images-pending',
          frameIndex,
          timestamp: ts,
          mode: resolvedMode,
          drainedCallbacks: drain.invoked,
          // M683 R5: held game callbacks are visible on the gated result
          // itself instead of requiring a separate frameQueue stats read.
          pendingGameCallbacks: gameFrameQueue && typeof gameFrameQueue.size === 'function'
            ? gameFrameQueue.size()
            : 0,
          uploaded: false,
          upload: null,
          assembly: null,
          media: lastMediaSnapshot,
          // M737: the hold is visible on the gated result itself (host delta
          // since the episode's first gated tick), not only via diagnostics.
          // M763: held-clock ticks carry the raw hold span + tick count.
          mediaGateHeldMs: mediaGateHeldMsLast,
          ...(cfg.holdClockWhileMediaGated === true
            ? { clockHeld: true, heldElapsedMs: mediaGateHeldMsLast, heldTicks: mediaGateHeldTicks }
            : {}),
        };
        return publishLastFrame(gated, null, tickStartMs);
      }
      if (mediaReadyDirty) {
        mediaReadyDirty = false;
        overlayStateDirtyThisTick = true;
        overlayMarkedThisTick = true;
        markOverlayDirty('media-ready');
      }
      // M669: the game frame queue drains only on presented ticks (after the media
      // gate above), so a clearing shared-context game pass is always followed by
      // the AIR1 overlay redraw in the same tick. Mode detection runs after the
      // drain (pre-M669 order): callbacks that create the first canvas/context
      // switch the pipeline for this same tick.
      // M810 (M792): in webgl2-3d the single per-tick drain is deferred into
      // the wrapped drawPlan split point (root prefix -> game pass ->
      // suffix) so the opaque html/body background no longer covers the 3D
      // `#stage` canvas. Mode detection still runs first here (callbacks
      // that create the first canvas/context switch the pipeline for this
      // tick); the drain stays once-per-tick via `gameDrainConsumedInTick`
      // — a second drawPlan (segmented pieces) never re-runs the game loop,
      // and mode switches to canvas2d/dom-ui drain immediately as before.
      gameDrainConsumedInTick = resolvedMode === 'webgl2-3d' ? null : { invoked: 0, errors: 0 };
      if (gameDrainConsumedInTick === null) {
        drain = { invoked: 0, errors: 0 };
        const deferredTs = ts;
        activeFrameDrain = {
          drain(drainTs) {
            if (gameDrainConsumedInTick !== null) return gameDrainConsumedInTick;
            const at = typeof drainTs === 'number' && Number.isFinite(drainTs) ? drainTs : deferredTs;
            const ran = gameFrameQueue ? gameFrameQueue.drain(at) : { invoked: 0, errors: 0 };
            gameDrainConsumedInTick = ran;
            drain = ran;
            return ran;
          },
          get consumed() { return gameDrainConsumedInTick !== null; },
        };
      } else {
        drain = gameFrameQueue ? gameFrameQueue.drain(ts) : { invoked: 0, errors: 0 };
        gameDrainConsumedInTick = drain;
      }
      let modeSwitchedThisTick = false;
      if (cfg.mode === 'auto') modeSwitchedThisTick = syncAutoMode() === true;
      if (modeSwitchedThisTick) overlayStateDirtyThisTick = true;
      // M810: an auto-mode switch out of webgl2-3d consumes the deferred
      // drain immediately so the game loop cannot skip a tick when the
      // split-drain wrapper is replaced by the canvas2d present wrapper; a
      // switch into webgl2-3d after an immediate drain keeps the consumed
      // memo (the wrapped drawPlan insert no-ops).
      if (gameDrainConsumedInTick === null && resolvedMode !== 'webgl2-3d') {
        drain = gameFrameQueue ? gameFrameQueue.drain(ts) : { invoked: 0, errors: 0 };
        gameDrainConsumedInTick = drain;
      }
      // M1414: the pre-drain sync already flushed live dirty state. Re-sync only
      // when the drain ran (game rAF callbacks can mutate the DOM before the
      // assembly frame) or new live dirty records appeared in between, so an
      // idle tick syncs at most once without losing dirty records.
      const docDirtyAfterDrain = docHasPendingDirty();
      if (drain.invoked > 0 || docDirtyAfterDrain) {
        const secondSyncResult = flushLiveDocumentDirty();
        if (docDirtyAfterDrain || syncRecordCount(secondSyncResult) > 0) overlayStateDirtyThisTick = true;
      }
      if (resolvedMode === 'canvas2d') uploadResult = uploadMainCanvas();
      if (disposed || !handle) {
        const aborted = buildAbortedFrameResult(frameIndex, ts, drain.invoked, uploadResult, 'disposed');
        return publishLastFrame(aborted, null, tickStartMs);
      }
      const uploaded = !!(uploadResult && uploadResult.uploaded === true);
      const gameRan = drain.invoked > 0;
      if (resolvedMode === 'dom-ui' && bootClock && bootClock.isVirtual()
        && typeof handle.styleResolver === 'object' && handle.styleResolver !== null) {
        // M640 G3 (virtual mode only): a pinned-clock dom-ui frame whose
        // instant changed since the previous presented tick must re-resolve
        // style at the new time so time-based styling can advance (or be
        // rewound for a screenshot scrub) instead of short-circuiting to
        // the runtime `clean` result. Live mode keeps the clean shortcut:
        // the host clock advances on every query there, so unconditional
        // marking would force full style work on every idle frame. The mark
        // runs on any instant change - forward or rewind (M640 r1); an
        // identical-instant idle frame stays clean.
        if (lastVirtualStyleTick === null || ts !== lastVirtualStyleTick) {
          overlayStateDirtyThisTick = true;
          overlayMarkedThisTick = true;
          markRootDirty();
        }
        lastVirtualStyleTick = ts;
      }
      if (resolvedMode === 'canvas2d' && (uploaded || gameRan)) {
        // A newly uploaded game canvas frame (or any game rAF tick in canvas2d mode) must be
        // presented even when the DOM UI is unchanged; the runtime render-only request
        // bypasses the clean-frame shortcut without re-running style resolution or layout.
        markOverlayDirty('canvas2d-present');
        overlayMarkedThisTick = true;
      } else if (resolvedMode === 'webgl2-3d') {
        // Shared WebGL2-3D canvas: the game redraws its 3D pass on the same buffer, so the
        // AIR1 UI overlay must be re-composited above it whenever a new 3D frame is pending
        // (queued game rAF callbacks), on the first presented frame, or when overlay state
        // changed this tick (single-document dirty records, media/viewport refresh, mode
        // switch). Truly idle ticks skip the render-only request so the runtime clean
        // shortcut keeps planBuilds/layout flat while assembly.renderFrame still runs each
        // tick; active CSS animations advance through the runtime's own animation gate.
        const gameRedrawPending = gameFramesPending();
        const firstPresentedFrame = renderedFrames === 0;
        if (!overlayMarkedThisTick
          && (firstPresentedFrame || overlayStateDirtyThisTick || gameRedrawPending || gameRan)) {
          markOverlayDirty('webgl2-3d-overlay');
          overlayMarkedThisTick = true;
        }
      }
      presentError = null;
      let assemblyResult;
      try {
        assemblyResult = handle.renderFrame(ts);
      } catch (err) {
        if (disposed) {
          const aborted = buildAbortedFrameResult(frameIndex, ts, drain.invoked, uploadResult, 'disposed');
          return publishLastFrame(aborted, null, tickStartMs);
        }
        throw airWebBootError(CODES.FRAME_FAILED, `air-web-boot: assembly renderFrame threw: ${errorMessage(err)}`, { cause: err });
      }
      if (disposed) {
        presentError = null;
        const aborted = buildAbortedFrameResult(frameIndex, ts, drain.invoked, uploadResult, 'disposed');
        return publishLastFrame(aborted, null, tickStartMs);
      }
      if (presentError) {
        const err = presentError;
        presentError = null;
        throw err;
      }
      // M810: a deferred split drain that never reached a drawPlan (renderer
      // without drawPlan, clean-frame shortcut, or a gated/disposed return
      // above) must still run exactly once this tick — otherwise a
      // self-re-registering game loop stalls forever while frames present.
      if (gameDrainConsumedInTick === null && resolvedMode === 'webgl2-3d') {
        drain = gameFrameQueue ? gameFrameQueue.drain(ts) : { invoked: 0, errors: 0 };
        gameDrainConsumedInTick = drain;
        // M810 r3 (P2-1 residual): the fallback drain's game callback may
        // dispose the boot (drawPlan-less renderers rely on this drain point).
        // Re-check before the rendered/shared-GL accounting below so a
        // disposed boot never flushes or counts; the D3 aborted result
        // carries the fallback drain count.
        if (disposed) {
          presentError = null;
          const aborted = buildAbortedFrameResult(frameIndex, ts, drain.invoked, uploadResult, 'disposed');
          return publishLastFrame(aborted, null, tickStartMs);
        }
      }
      const rendered = !!(assemblyResult && assemblyResult.rendered === true);
      // M840: aggregate this tick's drain into the honesty counters exactly
      // once per presented tick (immediate, split-point and fallback drains
      // all funnel through `drain`). Gated ticks returned earlier and
      // aborted/disposed ticks return above, so neither inflates the totals.
      // A presented tick that invoked nothing is an empty drain — visible
      // here instead of being masked by sharedGlPresentedFrames.
      if (rendered) {
        stats.drainedFrames += 1;
        stats.drainedCallbacks += drain.invoked;
        if (drain.invoked <= 0) stats.emptyDrainFrames += 1;
      }
      if (rendered) {
        renderedFrames += 1;
        if (resolvedMode === 'webgl2-3d') {
          // Game 3D pass + AIR1 overlay both landed on the shared default framebuffer:
          // count the frame as presented on the shared context (the canvas2d presenter
          // counters stay zero in this mode by construction, M609) and submit the queued
          // commands so an immediate compositor/`toDataURL` readback sees a complete frame.
          stats.sharedGlFrames += 1;
          const sharedGl = sharedGlState.gl;
          if (sharedGl && typeof sharedGl.flush === 'function') {
            try {
              sharedGl.flush();
            } catch (err) {
              pushError({ phase: 'gl-flush', message: errorMessage(err) });
            }
          }
        }
      } else if (assemblyResult && assemblyResult.error) {
        pushError({ phase: 'assembly-frame', message: String(assemblyResult.error), code: assemblyResult.code || null, timestamp: ts });
      }
      const result = {
        rendered,
        frameIndex,
        timestamp: ts,
        mode: resolvedMode,
        drainedCallbacks: drain.invoked,
        uploaded: !!(uploadResult && uploadResult.uploaded === true),
        upload: summarizeUpload(uploadResult),
        assembly: assemblyResult,
      };
      if (mediaGate.timedOut) result.mediaGateTimedOut = true;
      // M737: surface the just-closed media-gate hold on the first presented
      // frame after it. `gameClockHeldTicks` counts gated ticks since the
      // previous presented frame (including fail-open frames, whose held
      // callbacks drain at the host instant); the counters reset here so
      // steady-state presented frames carry no held fields. Games doing
      // frameAvg->autoQuality style adaptation can subtract `mediaGateHeldMs`
      // from their observed delta instead of downgrading over a boot hold.
      if (gameClockHeldTicks > 0) {
        result.mediaGateHeldTicks = gameClockHeldTicks;
        result.mediaGateHeldMs = mediaGateHeldMsLast;
        // M763: with the held clock on, also surface the released hold
        // on the first presented frame. The release folded the whole
        // wall gap (presenting stamp included) into the clock offset, so
        // heldElapsedMs/heldMs here read the released fold — one present
        // delta past the M737 `mediaGateHeldMs` (gated ticks only).
        if (cfg.holdClockWhileMediaGated === true) {
          result.heldElapsedMs = clockHoldLastGapMs;
          result.heldMs = clockHoldTotalMs;
        }
        gameClockHeldTicks = 0;
      }
      return publishLastFrame(result, assemblyResult, tickStartMs);
    } catch (err) {
      const wrapped = isAirWebBootError(err)
        ? err
        : airWebBootError(CODES.FRAME_FAILED, `air-web-boot: frame failed: ${errorMessage(err)}`, { cause: err });
      if (disposed) {
        presentError = null;
        const aborted = buildAbortedFrameResult(frameIndex, ts, drain.invoked, uploadResult, 'disposed');
        return publishLastFrame(aborted, null, tickStartMs);
      }
      pushError({ phase: 'frame', message: wrapped.message, code: wrapped.code, timestamp: ts });
      const failure = {
        rendered: false,
        frameIndex,
        timestamp: ts,
        mode: resolvedMode,
        drainedCallbacks: drain.invoked,
        uploaded: !!(uploadResult && uploadResult.uploaded === true),
        upload: summarizeUpload(uploadResult),
        error: wrapped.message,
        code: wrapped.code,
      };
      publishLastFrame(failure, null, tickStartMs);
      if (options.throwOnFrameError === true) throw wrapped;
      return failure;
    } finally {
      phaseTickActive = false;
      // M810: close the split-drain window so a stray drawPlan outside this
      // tick (resize layout passes, manual renderer calls) can never consume
      // the next tick's game queue through a stale deferred drain.
      activeFrameDrain = null;
      try {
        if (pendingResize && !disposed) flushPendingResize();
      } catch (err) {
        pushError({ phase: 'resize-flush', message: errorMessage(err) });
      } finally {
        rendering = false;
      }
    }
  }

  function frame(timestamp) {
    return render(timestamp);
  }

  function cleanupResources() {
    const errors = [];
    phaseTickActive = false;
    // Unwind boot phase-timing wrappers first (outermost last installed) so
    // layoutFeedback / resolverEnvWrap / assembly restore in LIFO order.
    restorePhaseTimingHooks();
    pendingResize = null;
    resizeFlushActive = false;
    const attempt = (label, fn) => {
      if (typeof fn !== 'function') return;
      try {
        fn();
      } catch (err) {
        errors.push({ label, message: errorMessage(err) });
      }
    };
    if (loop) {
      const activeLoop = loop;
      loop = null;
      attempt('loop', () => activeLoop.stop());
    }
    // M897: restore the resolver env-injection wrappers after assembly
    // teardown (below) would be too late if the assembly disposed first;
    // restore here FIRST so a shared resolver returns to its own shape.
    if (resolverEnvWrap) {
      const wrap = resolverEnvWrap;
      resolverEnvWrap = null;
      attempt('resolverEnvWrap', () => wrap.restore());
    }
    // M737: boot owns the default composite pipeline when no user composite
    // was supplied; dispose it before the assembly so its FBO pool frees
    // while GL is still usable. A throwing dispose is a teardown error.
    if (boot.compositePipeline) {
      const pipeline = boot.compositePipeline;
      boot.compositePipeline = null;
      attempt('compositePipeline', () => { if (typeof pipeline.dispose === 'function') pipeline.dispose(); });
    }
    if (typeof resizeUnsubscribe === 'function') {
      const off = resizeUnsubscribe;
      resizeUnsubscribe = null;
      attempt('resize', off);
    }
    if (inputBridge) {
      const bridge = inputBridge;
      inputBridge = null;
      attempt('inputBridge', () => { if (typeof bridge.dispose === 'function') bridge.dispose(); });
    }
    if (audioShim) {
      const shim = audioShim;
      const installHandle = audioInstall;
      audioShim = null;
      audioInstall = null;
      boot.audioInstalled = false;
      boot.audio = null;
      if (typeof shim.diagnostics === 'function') {
        try { audioFinalStats = shim.diagnostics(); } catch { audioFinalStats = null; }
      }
      attempt('audio', () => {
        if (typeof shim.dispose === 'function') shim.dispose();
        else if (installHandle && typeof installHandle.uninstall === 'function') installHandle.uninstall();
      });
      audioDisposed = true;
    }
    if (webhost) {
      const wh = webhost;
      webhost = null;
      attempt('webhost', () => { if (typeof wh.dispose === 'function') wh.dispose(); });
    }
    if (layoutFeedback) {
      const layout = layoutFeedback;
      layoutFeedback = null;
      try {
        layoutStatsSnapshot = layout.getStats();
      } catch {
        layoutStatsSnapshot = null;
      }
      attempt('layout', () => layout.detach());
    }
    attempt('rendererHooks', restoreRendererHooks);
    // M990 P1-1: restore the shared-context viewport/scissor proxy this
    // boot installed (after renderer hooks, so no frame path can re-arm
    // it), and detach the doc-level canvas-size hook pointing at this
    // disposed boot.
    attempt('canvasLetterboxProxy', restoreGlViewportProxy);
    try {
      if (doc && doc._canvasSizeHook && doc._canvasSizeHook.__airLetterboxHook === true) {
        try { delete doc._canvasSizeHook; } catch { /* read-only doc host */ }
      }
    } catch { /* best-effort detach */ }
    letterboxOwner = null;
    letterboxRect = null;
    if (presenter) {
      const pr = presenter;
      presenter = null;
      attempt('presenter', () => { if (typeof pr.dispose === 'function') pr.dispose(); });
    }
    // M626: capture loader stats before the media gate closes below would zero
    // them; the pool teardown below rebuilds the snapshot so post-dispose
    // diagnostics report the torn-down (zero) pool state, not the live one.
    // Every loader read is guarded so a throwing getStats() never aborts dispose
    // halfway through (M680 D1).
    const preDisposeLoaderStats = readLoaderStatsSafe();
    if (preDisposeLoaderStats) {
      lastMediaSnapshot = buildMediaSnapshot(preDisposeLoaderStats);
      boot.imageResources = lastMediaSnapshot;
    }
    mediaDisposed = true;
    svgEnsurePromises = new Map();
    svgEnsureStartedAt.clear();
    svgEnsureRejected.clear();
    // M786: clear any live decode-timeout timers so dispose never leaks.
    for (const timer of svgDecodeTimers.values()) {
      try { globalThis.clearTimeout(timer); } catch { /* best-effort */ }
    }
    svgDecodeTimers.clear();
    svgScanRoot = null;
    svgStyleBridge = null;
    liveDocImageScanNeeded = true;
    liveDocImageSrcs = new Set();
    ownedResourceKinds.clear();
    syncedResources.clear();
    docImageResourceCache.clear();
    invalidateMediaBaseUrlCache();
    releaseAllBootTexturePages();
    bootTexturePageNext = 0;
    bootTexturePages.clear();
    bootTexturePageOwners.clear();
    bootTexturePageFree.length = 0;
    bootTexturePageRetired.clear();
    bootTexturePageReusesTotal = 0;
    // M626: rebuild the final snapshot after pool teardown (with the loader
    // stats captured above) so post-dispose diagnostics report zero pool
    // state instead of the pre-dispose live counts.
    lastMediaSnapshot = buildMediaSnapshot(preDisposeLoaderStats || undefined);
    boot.imageResources = lastMediaSnapshot;
    if (docImageLoader) {
      const loader = docImageLoader;
      docImageLoader = null;
      boot.docImageLoader = null;
      if (doc && typeof doc.setImageLoader === 'function') {
        try {
          doc.setImageLoader(null);
        } catch (err) {
          errors.push({ label: 'imageLoader', message: errorMessage(err) });
        }
      }
      attempt('imageLoader', () => { if (typeof loader.dispose === 'function') loader.dispose(); });
    }
    if (svgRegistry) {
      const registry = svgRegistry;
      svgRegistry = null;
      boot.svgRegistry = null;
      attempt('svgRegistry', () => { if (typeof registry.dispose === 'function') registry.dispose(); });
    }
    if (handle) {
      const h = handle;
      handle = null;
      attempt('assembly', () => { if (typeof h.dispose === 'function') h.dispose(); });
    }
    if (backend) {
      const b = backend;
      backend = null;
      attempt('canvasBackend', () => { if (typeof b.dispose === 'function') b.dispose(); });
    }
    if (bootPlatform) bootPlatform = null;
    if (gameFrameQueue) {
      const q = gameFrameQueue;
      // M640: dispose (not just clear) so post-dispose rAF registrations fail
      // closed instead of queueing forever on the retained queue object.
      attempt('frameQueue', () => {
        if (typeof q.dispose === 'function') q.dispose();
        else if (typeof q.clear === 'function') q.clear();
      });
      // Clear the closure reference on failed-init teardown too so a later
      // start() re-mints a fresh live queue instead of reusing a disposed one (M680 C3).
      gameFrameQueue = null;
    }
    if (disposed) {
      // Keep the disposed clock reachable: `boot.now()` and diagnostics must
      // keep reporting the final instant instead of minting a fresh clock.
      // Mint-and-dispose when the boot is disposed before the clock was ever
      // used (no init, no prior now/tick) so post-dispose reads stay frozen
      // instead of resurrecting an undisposed live clock (M640 r2). Only a
      // terminal dispose() freezes the clock: failed-init cleanup drops the
      // clock reference so a non-disposed boot keeps live `now()` reads (M680 C3).
      const clock = ensureBootClock();
      attempt('bootClock', () => { if (typeof clock.dispose === 'function') clock.dispose(); });
    } else {
      bootClock = null;
      lastVirtualStyleTick = null;
    }
    if (ownsHost && host && !hostDisposed) {
      hostDisposed = true;
      const owned = host;
      attempt('host', () => {
        if (typeof owned.dispose === 'function') owned.dispose();
        else if (typeof owned.close === 'function') owned.close();
      });
    }
    return errors;
  }

  async function runInit() {
    // 1. Host platform
    if (cfg.host) {
      host = cfg.host;
      ownsHost = false;
    } else {
      const hostOptions = resolveHostOptions();
      hostFactory = typeof deps.createBrowserHost === 'function' ? deps.createBrowserHost : createBrowserHost;
      hostCreationOptions = hostOptions ? { ...hostOptions } : null;
      try {
        host = hostOptions ? hostFactory(env, hostOptions) : hostFactory(env);
      } catch (err) {
        throw airWebBootError(CODES.HOST_FAILED, `air-web-boot: browser host creation failed: ${errorMessage(err)}`, { cause: err });
      }
      ownsHost = true;
    }
    const hostCheck = validatePlatform(host);
    if (!hostCheck.ok) {
      throw airWebBootError(CODES.HOST_INVALID, `air-web-boot: host platform missing required method(s): ${(hostCheck.missing || []).join(', ')}`, { missing: hostCheck.missing || [] });
    }
    boot.platform = host;
    boot.ownsHost = ownsHost;

    // 2. Viewport
    const vpResolved = resolveInitialViewport(cfg.viewportExplicit ? cfg.viewportOption : null, host);
    if (!vpResolved.ok) {
      throw airWebBootError(CODES.VIEWPORT_INVALID, `air-web-boot: ${vpResolved.reason}`);
    }
    viewport = { ...vpResolved.viewport };
    refreshSafeAreaInsets(viewport.width, viewport.height);
    boot.viewport = { ...viewport };
    applyScreenCanvasSizing();

    // 3. Resource loader + HTML
    loader = createResourceLoader({
      env,
      fetchText: cfg.fetchText,
      fetchBytes: cfg.fetchBytes,
      loadScriptBytes: deps.loadScriptBytes,
    });
    const rawBase = typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim() !== '' ? cfg.baseUrl : null;
    if (cfg.html === null && !rawBase) {
      throw airWebBootError(CODES.HTML_MISSING, 'air-web-boot: baseUrl or options.html is required to obtain the game HTML', { baseUrl: null });
    }
    const envHref = env && env.location && typeof env.location.href === 'string' && env.location.href.length > 0 ? env.location.href : null;
    baseUrlResolved = rawBase || envHref || defaultBaseHref();
    let htmlText;
    if (cfg.html !== null) {
      htmlText = cfg.html;
    } else {
      try {
        htmlText = await loader.fetchText(rawBase);
      } catch (err) {
        if (isAirWebBootError(err)) throw err;
        throw airWebBootError(CODES.HTML_FETCH_FAILED, `air-web-boot: failed to fetch game HTML from ${rawBase}: ${errorMessage(err)}`, { url: rawBase, cause: err });
      }
      checkDisposed('html');
    }
    if (typeof htmlText !== 'string' || htmlText.trim() === '') {
      throw airWebBootError(CODES.HTML_MISSING, `air-web-boot: game HTML is empty${rawBase ? ` (${rawBase})` : ''}`, { url: rawBase });
    }
    boot.html = htmlText;
    boot.baseUrl = baseUrlResolved;

    // 4. VirtualDocument + canvas backend
    doc = buildDocumentFromHtml(htmlText);
    boot.doc = doc;
    if (typeof doc.setFrameScheduler === 'function') {
      try { doc.setFrameScheduler(QUIET_DOC_DIRTY_SCHEDULER); } catch { /* host document keeps its scheduler */ }
    }
    setupMediaResources();

    const backendOptions = { env };
    const createHostCanvasFn = typeof options.createHostCanvas === 'function'
      ? options.createHostCanvas
      : (typeof deps.createHostCanvas === 'function' ? deps.createHostCanvas : null);
    if (createHostCanvasFn) backendOptions.createHostCanvas = createHostCanvasFn;
    backendOptions.getWebGL2 = (element, attrs) => {
      if (typeof deps.getCanvasWebGL2 === 'function') return deps.getCanvasWebGL2(element, attrs, host);
      if (typeof options.getCanvasWebGL2 === 'function') return options.getCanvasWebGL2(element, attrs);
      try {
        return getSharedGL(attrs);
      } catch {
        return null;
      }
    };
    if (options.strictCanvasErrors === true) backendOptions.strictErrors = true;
    // M1192: inject the texture-source unwrap installer into the canvas
    // backend so every WebGL2 context it vends (isolated, probe, and
    // canvas2d-mode direct contexts) gets virtual-canvas source unwrapping,
    // not only the boot shared context. air-canvas-host stays layer-clean
    // (no import of gl-sources.mjs); a deps-supplied backend factory that
    // cannot accept the option simply ignores it (boot's own getSharedGL
    // unwrap below still covers the shared path).
    backendOptions.installGlSourceUnwrap = installGlSourceUnwrap;
    const createBackendFn = typeof deps.createCanvasBackend === 'function' ? deps.createCanvasBackend : createCanvasBackend;
    try {
      backend = createBackendFn(backendOptions);
    } catch (err) {
      throw airWebBootError(CODES.CANVAS_BACKEND_FAILED, `air-web-boot: canvas backend creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!backend || typeof backend.getContext !== 'function') {
      throw airWebBootError(CODES.CANVAS_BACKEND_FAILED, 'air-web-boot: canvas backend is missing getContext()');
    }
    doc.setCanvasBackend(backend);
    boot.canvasBackend = backend;
    // M990: canvas width/height attribute writes on virtual canvases notify
    // the boot so the owning canvas's native backing store syncs (see
    // onVirtualCanvasSizeWrite). Fail-soft: a document that cannot take the
    // hook field simply never syncs.
    try {
      const hook = (el) => onVirtualCanvasSizeWrite(el);
      // M990 P1-1: tagged (non-enumerable) so dispose can detach exactly
      // this boot's hook without disturbing another owner's field.
      try {
        Object.defineProperty(hook, '__airLetterboxHook', { value: true, configurable: true, enumerable: false });
      } catch { /* marker is best-effort */ }
      doc._canvasSizeHook = hook;
    } catch { /* read-only document host */ }

    // 5. Layout feedback provider
    layoutFeedback = createLayoutFeedback({
      doc,
      getViewport: () => readLiveViewport(),
      fallback: options.getLayoutOf || deps.getLayoutOf || options.layoutProvider || null,
      flushGeometry: () => flushGeometryForRead(),
    });
    layoutFeedback.attach();
    boot.layout = layoutFeedback;

    // 6. Boot platform wrapper + frame queue
    gameFrameQueue = createFrameQueue();
    ensureBootClock();
    bootPlatform = createBootPlatform(() => host, gameFrameQueue, bootClock);
    if (bootPlatform && typeof bootPlatform.getViewport === 'function') {
      const originalGetViewport = bootPlatform.getViewport;
      bootPlatform.getViewport = () => {
        let raw = null;
        try { raw = originalGetViewport(); } catch { raw = null; }
        const parsed = normalizeViewportInput(raw) || { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
        // An explicit boot viewport stays authoritative for insets: only
        // refresh when the host size actually drives the boot viewport
        // (no explicit viewport), otherwise a host reporting a different
        // size (e.g. wx 640x480 default env) would wipe explicit insets
        // derived against the pinned window size.
        if (!cfg.viewportExplicit) refreshSafeAreaInsets(parsed.width, parsed.height);
        return viewportWithSafeArea();
      };
    }
    boot.frameQueue = gameFrameQueue;

    // 7. Virtual webhost
    const evaluator = resolveEvaluator();
    const webhostOptions = {
      doc,
      env,
      platform: bootPlatform,
      viewport: viewportWithSafeArea(),
      baseUrl: baseUrlResolved,
      loadBytes: (url, meta) => loader.loadScriptBytes(url, meta),
      // M991: the window computed-style surface on the live (virtual) nodes
      // uses the single tree's resolver: the assembly StyleResolver (which
      // owns every inline/link stylesheet text in document order, media
      // included) is adopted lazily once the assembly handle exists, and
      // resolves the queried node directly on the same document.
      [`get${'Computed'}StyleResolver`]: () => (handle && handle.styleResolver && typeof handle.styleResolver === 'object'
        ? handle.styleResolver
        : null),
      getComputedCssTexts: () => cssTexts.slice(),
    };
    // M640: pin the webhost clock to the boot clock so game timers,
    // `performance.now()` and the frame tick share one instant. A caller
    // `options.clock` function/object is honoured by the webhost directly in
    // live mode; in virtual mode the pinned boot clock always wins so
    // `performance.now()` cannot drift from the frame tick (M680 C2).
    if (!bootClock.isVirtual() && options.clock !== undefined && options.clock !== null) {
      webhostOptions.clock = options.clock;
    } else {
      webhostOptions.clock = { now: () => bootClock.now() };
    }
    if (evaluator) {
      webhostOptions.evaluator = function bootScriptEvaluator(code, win, meta) {
        return evaluator.apply(this, arguments);
      };
    }
    if (typeof options.onPostMessage === 'function') webhostOptions.onPostMessage = options.onPostMessage;
    else if (typeof deps.onPostMessage === 'function') webhostOptions.onPostMessage = deps.onPostMessage;
    if (typeof options.onClose === 'function') webhostOptions.onClose = options.onClose;
    const createWebHostFn = typeof deps.createWebHost === 'function' ? deps.createWebHost : createAirWebHost;
    try {
      webhost = createWebHostFn(webhostOptions);
    } catch (err) {
      throw airWebBootError(CODES.WEBHOST_FAILED, `air-web-boot: virtual webhost creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!webhost || typeof webhost.runScripts !== 'function') {
      throw airWebBootError(CODES.WEBHOST_FAILED, 'air-web-boot: virtual webhost is missing runScripts()');
    }
    boot.webhost = webhost;
    boot.window = webhost.window;

    // 7b. Optional WebAudio shim installed on the virtual window before game scripts execute
    if (cfg.audioSpec) {
      const createShimFn = typeof deps.createAudioShim === 'function' ? deps.createAudioShim : createAudioShim;
      const shimOptions = { env, ...cfg.audioSpec };
      if (shimOptions.env === undefined || shimOptions.env === null) shimOptions.env = env;
      let createdShim = null;
      try {
        createdShim = createShimFn(shimOptions);
      } catch (err) {
        throw airWebBootError(CODES.AUDIO_FAILED, `air-web-boot: audio shim creation failed: ${errorMessage(err)}`, { cause: err });
      }
      if (!createdShim || typeof createdShim.installOn !== 'function') {
        if (createdShim && typeof createdShim.dispose === 'function') {
          try { createdShim.dispose(); } catch { /* best effort */ }
        }
        throw airWebBootError(CODES.AUDIO_FAILED, 'air-web-boot: audio shim is missing installOn()');
      }
      try {
        audioInstall = createdShim.installOn(webhost.window);
      } catch (err) {
        try {
          if (typeof createdShim.dispose === 'function') createdShim.dispose();
        } catch { /* best effort */ }
        throw airWebBootError(CODES.AUDIO_FAILED, `air-web-boot: audio shim install failed: ${errorMessage(err)}`, { cause: err });
      }
      audioShim = createdShim;
      boot.audio = createdShim;
      boot.audioInstalled = true;
    }

    // 7c. External stylesheet prefetch: in a real browser pending stylesheets block script
    //     execution, and the initial layout pass must see the page CSS. Fetch external
    //     stylesheets already present in the initial document before running game scripts;
    //     the post-script collection below reuses this cache for unchanged URLs and still
    //     fetches script-added/mutated styles in document order.
    const prefetchedCss = new Map();
    for (const source of collectCssSources(doc, baseUrlResolved)) {
      if (source.kind !== 'external' || !source.url || prefetchedCss.has(source.url)) continue;
      try {
        const text = await loader.fetchText(source.url);
        checkDisposed('css-prefetch');
        prefetchedCss.set(source.url, { ok: true, text });
      } catch (err) {
        if (isAirWebBootError(err)) throw err;
        prefetchedCss.set(source.url, { ok: false, error: err });
      }
    }
    checkDisposed('css-prefetch');

    // 8. Script execution (classic inline/external then deferred module, then lifecycle events)
    const scriptErrorsMode = cfg.scriptErrorsMode;
    try {
      scriptSummary = await webhost.runScripts({
        stopOnError: scriptErrorsMode !== 'record',
        loadBytes: (url, meta) => loader.loadScriptBytes(url, meta),
      });
    } catch (err) {
      if (err && err.code === 'AIR_WEB_BOOT_DISPOSED') throw err;
      if (err && err.code === 'MODULE_IMPORT_EXPORT_UNSUPPORTED') {
        throw airWebBootError(CODES.SCRIPT_ERROR, `air-web-boot: ${errorMessage(err)}`, { cause: err, scriptCode: err.code });
      }
      if (err && typeof err.message === 'string' && err.message.includes('requires an injected evaluator')) {
        throw airWebBootError(CODES.EVALUATOR_REQUIRED, 'air-web-boot: game scripts require an injected evaluator (options.evaluator / env.evaluateScript)', { cause: err });
      }
      throw airWebBootError(CODES.SCRIPT_ERROR, `air-web-boot: script execution failed: ${errorMessage(err)}`, { cause: err });
    }
    checkDisposed('scripts');
    // Scripts may add or mutate a <base href>; recompute the cached document base lazily.
    invalidateMediaBaseUrlCache();
    boot.scriptSummary = scriptSummary;
    for (const rec of (webhost.errors || [])) {
      pushError({
        phase: typeof rec.phase === 'string' ? rec.phase : 'script',
        message: rec.message !== undefined ? rec.message : String(rec.error || ''),
        code: rec.code !== undefined ? rec.code : null,
      });
    }
    if (scriptSummary && scriptSummary.failed > 0 && scriptErrorsMode !== 'record') {
      const failed = (scriptSummary.entries || []).filter((entry) => entry.status === 'failed');
      const first = failed[0] || null;
      const firstError = first && first.error ? first.error : null;
      const loadFailure = firstError && (firstError.phase === 'load' || firstError.code === 'SCRIPT_LOAD_ERROR');
      const code = loadFailure ? CODES.SCRIPT_LOAD_FAILED : CODES.SCRIPT_ERROR;
      throw airWebBootError(
        code,
        `air-web-boot: ${scriptSummary.failed} script(s) failed${firstError && firstError.message ? `: ${firstError.message}` : ''}`,
        {
          failed: scriptSummary.failed,
          entries: failed.map((entry) => ({
            index: entry.index,
            kind: entry.kind,
            type: entry.type,
            status: entry.status,
            src: entry.src,
            error: entry.error ? {
              phase: entry.error.phase || 'evaluate',
              message: entry.error.message || '',
              code: entry.error.code || null,
            } : null,
          })),
        },
      );
    }

    // 9. CSS sources (inline styles + external stylesheet links, in document order, after
    //    scripts so script-added style/link elements participate in the cascade)
    const rawCssSources = collectCssSources(doc, baseUrlResolved);
    cssSources = [];
    cssTexts = [];
    for (const source of rawCssSources) {
      if (source.kind === 'inline') {
        cssSources.push({ kind: 'inline', index: source.index, media: source.media, length: source.text.length });
        if (source.text.trim() !== '') cssTexts.push(source.text);
        continue;
      }
      let text;
      const cachedCss = prefetchedCss.get(source.url);
      if (cachedCss && cachedCss.ok) {
        text = cachedCss.text;
      } else if (cachedCss && !cachedCss.ok) {
        const cause = cachedCss.error;
        throw airWebBootError(CODES.CSS_LOAD_FAILED, `air-web-boot: failed to load stylesheet ${source.url}: ${errorMessage(cause)}`, { url: source.url, href: source.href, cause });
      } else {
        try {
          text = await loader.fetchText(source.url);
        } catch (err) {
          if (isAirWebBootError(err)) throw err;
          throw airWebBootError(CODES.CSS_LOAD_FAILED, `air-web-boot: failed to load stylesheet ${source.url}: ${errorMessage(err)}`, { url: source.url, href: source.href, cause: err });
        }
        checkDisposed('css');
      }
      cssSources.push({ kind: 'external', index: source.index, href: source.href, url: source.url, media: source.media, length: text.length, prefetched: Boolean(cachedCss && cachedCss.ok) });
      if (text.trim() !== '') cssTexts.push(text);
    }
    for (const extra of cfg.cssTexts) {
      if (extra.trim() !== '') cssTexts.push(extra);
    }
    boot.cssSources = cssSources.map((s) => ({ ...s }));
    boot.cssTexts = cssTexts.slice();
    boot.scriptElements = collectScriptEntries(doc);
    // Register/scan inline SVG nodes now; decoding is deferred to the post-assembly refresh so
    // the style bridge (live->assembly resolver) is present for the first baked raster.
    refreshSvgResources(true, true);

    // 10. Mode resolution
    detectedMode = detectCanvasMode(doc, backend);
    resolvedMode = cfg.mode === 'auto' ? detectedMode : cfg.mode;
    boot.detectedMode = detectedMode;
    boot.mode = resolvedMode;

    // 11. Input bridge
    const ibExtra = isObjectLike(options.inputBridge) && !Array.isArray(options.inputBridge) ? options.inputBridge : {};
    // M969: layout feedback returns boxes with M922's pure-translation
    // %-shift already baked in (runtime boxes keep `resolvedTransform`).
    // The bridge resolves the full transform matrix from the forwarded
    // side tables and inverse-maps the pointer into the box's own space,
    // so it must be given the PRE-transform box — otherwise a centered
    // element shifts twice. Un-shift by the runtime box's resolved
    // pure-translation part only (non-translation matrices never moved
    // layout boxes); every failure path returns the rect unchanged.
    const bootInputLayoutOf = (node) => {
      const rect = layoutFeedback.getRect(node);
      if (!rect || typeof rect !== 'object') return rect;
      try {
        const runtimeHandle = handle && typeof handle === 'object'
          && handle.runtime && typeof handle.runtime === 'object'
          ? handle.runtime
          : null;
        if (!runtimeHandle || typeof runtimeHandle.getLayoutBox !== 'function') return rect;
        const box = runtimeHandle.getLayoutBox(node);
        const rt = box ? box.resolvedTransform : null;
        if (!Array.isArray(rt) || rt.length !== 6) return rect;
        if (!(rt[0] === 1 && rt[1] === 0 && rt[2] === 0 && rt[3] === 1)) return rect;
        const tx = Number(rt[4]);
        const ty = Number(rt[5]);
        if (!Number.isFinite(tx) || !Number.isFinite(ty) || (tx === 0 && ty === 0)) return rect;
        const x = rect.x - tx;
        const y = rect.y - ty;
        return {
          ...rect,
          x,
          y,
          left: x,
          top: y,
          right: x + rect.width,
          bottom: y + rect.height,
        };
      } catch {
        return rect;
      }
    };
    const inputBridgeOptions = {
      doc,
      platform: bootPlatform,
      getViewport: () => readLiveViewport(),
      getLayoutOf: bootInputLayoutOf,
      now: () => nowMs(),
    };
    for (const key of ['clickThresholdPx', 'clickIntervalMs', 'compatMouse', 'viewportToDocument']) {
      if (ibExtra[key] !== undefined) inputBridgeOptions[key] = ibExtra[key];
      if (options[key] !== undefined) inputBridgeOptions[key] = options[key];
    }
    const inputStyleOf = typeof options.getStyleOf === 'function'
      ? options.getStyleOf
      : (typeof deps.getStyleOf === 'function'
        ? deps.getStyleOf
        : (typeof ibExtra.getStyleOf === 'function' ? ibExtra.getStyleOf : null));
    inputBridgeOptions.getStyleOf = inputStyleOf || bootStyleOf;
    // M969: forward live transform side tables to the input bridge. The
    // bridge hit-tests the live doc, while M947 attaches
    // `_transformSideTables` to the assembly doc only — without this
    // forwarding, a %-translated element's StyleRecord TRANSFORM_REF
    // resolves to its abs-only matrix and hit-testing targets the
    // untransformed box. The getter reads the CURRENT handle on every
    // hit-test (the bridge is created before the assembly exists), the
    // assembly doc's attached getter wins where present (runtime/assembly
    // merged view), then resolver live tables, then an explicit caller
    // hook. Every source is fail-soft: absence or a throw yields null
    // (ordinary untransformed hit-testing), never an init failure.
    const callerSideTables = typeof options.getSideTables === 'function'
      ? options.getSideTables
      : (typeof deps.getSideTables === 'function'
        ? deps.getSideTables
        : (typeof ibExtra.getSideTables === 'function'
          ? ibExtra.getSideTables
          : (options.sideTables !== undefined
            ? options.sideTables
            : (deps.sideTables !== undefined ? deps.sideTables : ibExtra.sideTables))));
    const bootInputSideTables = () => {
      try {
        const current = handle && typeof handle === 'object' ? handle : null;
        if (current) {
          if (typeof current.getSideTables === 'function') {
            const tables = current.getSideTables();
            if (tables && typeof tables === 'object') return tables;
          }
          const assemblyDoc = current.doc && typeof current.doc === 'object' ? current.doc : null;
          const attached = assemblyDoc ? assemblyDoc._transformSideTables : null;
          if (typeof attached === 'function') {
            const tables = attached();
            if (tables && typeof tables === 'object') return tables;
          } else if (attached && typeof attached === 'object') {
            return attached;
          }
          const resolver = current.styleResolver && typeof current.styleResolver === 'object'
            ? current.styleResolver
            : null;
          const resolverTables = resolver ? resolver._tables : null;
          if (resolverTables && typeof resolverTables === 'object') {
            return {
              shadows: resolverTables.shadows,
              transforms: resolverTables.transforms,
              gradients: resolverTables.gradients,
              images: resolverTables.images,
              fontFamilies: resolverTables.fontFamilies,
              backgroundLayers: resolverTables.backgroundLayers,
            };
          }
          const runtimeHandle = current.runtime && typeof current.runtime === 'object'
            ? current.runtime
            : null;
          if (runtimeHandle && typeof runtimeHandle.getSideTables === 'function') {
            const tables = runtimeHandle.getSideTables();
            if (tables && typeof tables === 'object') return tables;
          }
        }
      } catch {
        // Fall through to the explicit caller hook / null below.
      }
      try {
        const tables = typeof callerSideTables === 'function' ? callerSideTables() : callerSideTables;
        return tables && typeof tables === 'object' ? tables : null;
      } catch {
        return null;
      }
    };
    // Always forwarded: the getter returns null (never throws) when no
    // source supplies tables, and a null result falls through to the
    // bridge/hit-test live-doc `_transformSideTables` fallback.
    inputBridgeOptions.getSideTables = bootInputSideTables;
    const createBridgeFn = typeof deps.createInputBridge === 'function' ? deps.createInputBridge : createAirInputBridge;
    try {
      inputBridge = createBridgeFn(inputBridgeOptions);
    } catch (err) {
      throw airWebBootError(CODES.INPUT_BRIDGE_FAILED, `air-web-boot: input bridge creation failed: ${errorMessage(err)}`, { cause: err });
    }
    if (!inputBridge || typeof inputBridge.handleInput !== 'function') {
      throw airWebBootError(CODES.INPUT_BRIDGE_FAILED, 'air-web-boot: input bridge is missing handleInput()');
    }
    boot.inputBridge = inputBridge;
    if (options.connectInput !== false && typeof inputBridge.connect === 'function') {
      try {
        inputBridge.connect();
      } catch (err) {
        throw airWebBootError(CODES.INPUT_BRIDGE_FAILED, `air-web-boot: input bridge connect() failed: ${errorMessage(err)}`, { cause: err });
      }
    }

    // 11b. Precompiled CSS rules (M1469, opt-in): explicit bytes/table pass
    //      through verbatim; `options.precompiledRulesUrl` is fetched through
    //      the boot loader before the assembly exists. Fail closed: an
    //      explicitly requested asset that fails to fetch or yields no bytes
    //      throws instead of silently falling back to compiled CSS text.
    let resolvedPrecompiledRules = cfg.precompiledRules;
    if (resolvedPrecompiledRules === null && cfg.precompiledRulesUrl !== null) {
      const rulesUrl = cfg.precompiledRulesUrl;
      let fetched;
      try {
        fetched = await loader.fetchBytes(rulesUrl);
      } catch (err) {
        if (isAirWebBootError(err)) throw err;
        throw airWebBootError(
          CODES.CSS_LOAD_FAILED,
          `air-web-boot: failed to fetch precompiled rules from ${rulesUrl}: ${errorMessage(err)}`,
          { url: rulesUrl, cause: err },
        );
      }
      checkDisposed('precompiled-rules');
      try {
        resolvedPrecompiledRules = await resolveFetchedPrecompiledRules(fetched, rulesUrl);
      } catch (err) {
        if (isAirWebBootError(err)) throw err;
        throw airWebBootError(
          CODES.CSS_LOAD_FAILED,
          `air-web-boot: failed to load precompiled rules from ${rulesUrl}: ${errorMessage(err)}`,
          { url: rulesUrl, cause: err },
        );
      }
      checkDisposed('precompiled-rules');
      if (resolvedPrecompiledRules === null) {
        throw airWebBootError(
          CODES.CSS_LOAD_FAILED,
          `air-web-boot: precompiled rules fetch from ${rulesUrl} did not return bytes`,
          { url: rulesUrl },
        );
      }
    }

    // 12. AIR1 runtime assembly
    const createAssemblyFn = typeof deps.createAssembly === 'function' ? deps.createAssembly : createAir1RuntimeAssembly;
    const usingRealAssembly = createAssemblyFn === createAir1RuntimeAssembly;
    if (usingRealAssembly && !cfg.shaperWasmBytes && !options.shaper) {
      throw airWebBootError(CODES.SHAPER_REQUIRED, 'air-web-boot: shaperWasmBytes (audit_font_shaper.wasm) or options.shaper is required for the AIR1 runtime assembly', {});
    }
    const userComposite = cfg.composite;
    // M737 (M733/M735/M736 B1): boot previously always injected this stats-only
    // hook, which shadows the assembly default branch
    // (`if (composite) runtimeComposite = composite; else createCompositePipeline`)
    // — so the ONLY backdrop-blur consumer was never constructed on the
    // web-boot path and `BACKDROP_BLUR` items were dropped by a no-op. Now
    // boot owns a default air-composite pipeline (created lazily on the GL
    // reachable here) and forwards to it when the caller supplied no
    // composite; an explicit caller composite still wins verbatim and stays
    // caller-owned. The hook is still always passed so `compositeCalls` /
    // `lastComposite` diagnostics keep their shape. Best-effort: pipeline
    // construction failure falls back to the pre-M737 no-op (counted in
    // diagnostics) instead of failing init on backdrop-unrelated pages.
    // Composite runs after `drawPlan` (air-runtime), so in webgl2-3d it
    // snapshots the shared buffer post-overlay — the pre-existing runtime
    // ordering (M548); reordering the pass before the overlay draw is an
    // air-runtime change outside this scope and stays a finding.
    // The shared GL is usually created AFTER assembly creation (step 13
    // `getSharedGL()` / game `getContext('webgl2')` passthrough), so the
    // default pipeline is created lazily on first composite by peeking at
    // `sharedGlState.gl` (read-only: never initialize a context here —
    // `getSharedGL()` would throw when WebGL2 is unavailable, turning a
    // backdrop-only concern into an init failure for GL-less pages).
    let bootCompositePipeline = boot.compositePipeline;
    let compositeDefaultAttempted = false;
    // Lazily create the boot-owned default pipeline on whichever hook entry
    // point reaches it first (`composite()` post-draw or `snapshot()`
    // pre-draw, M810). Peek-only GL read: never initialize a context here.
    const ensureBootCompositePipeline = () => {
      if (bootCompositePipeline) return bootCompositePipeline;
      if (compositeDefaultAttempted) return null;
      const compositeGl = sharedGlState && sharedGlState.gl ? sharedGlState.gl : null;
      if (!compositeGl) return null;
      compositeDefaultAttempted = true;
      try {
        bootCompositePipeline = createCompositePipeline({ gl: compositeGl, viewport: { ...viewport } });
        boot.compositePipeline = bootCompositePipeline;
      } catch (err) {
        pushError({ phase: 'composite-default', message: errorMessage(err) });
      }
      return bootCompositePipeline;
    };
    // M1206: exact runtime segmentation-gate inputs. Runtime checks
    // `compositePresentFn && compositeSnapshotFn && hasCompositeSnapshot()`
    // (runtime.mjs deps.composite -> assembly runtimeComposite), where
    // present fn = composite.composite|composite.present and snapshot fn =
    // composite.snapshot resolved at call time. Boot always passes this
    // hook, so both flags are true unless a wrapper strips them; the
    // counters/result types below are the live per-frame evidence.
    const compositeHook = {
      composite(ctx) {
        stats.compositeCalls += 1;
        backdropGates.compositeHookCallCount = stats.compositeCalls;
        boot.lastComposite = ctx || null;
        // M764: observe presented-plan svg emission for the truthful
        // renderPlanSupported gate. Read-only, never throws into the frame.
        try {
          const planLike = ctx && typeof ctx === 'object' && ctx.plan !== undefined ? ctx.plan : ctx;
          const items = planLike && Array.isArray(planLike.items) ? planLike.items : null;
          if (items && items.some((it) => it && it.role === 'svg')) svgPlanSupportedObserved = true;
        } catch {
          // Observation is best-effort; diagnostics stay as they were.
        }
        if (userComposite) {
          // M1206: record the delegated result kind (return value unchanged).
          try {
            if (typeof userComposite.composite === 'function') {
              const delegated = userComposite.composite(ctx);
              backdropGates.compositeHookLastPresentResultType = backdropGateResultType(delegated);
              backdropGates.compositeHookLastPresentError = null;
              return delegated;
            }
            if (typeof userComposite.present === 'function') {
              const delegated = userComposite.present(ctx);
              backdropGates.compositeHookLastPresentResultType = backdropGateResultType(delegated);
              backdropGates.compositeHookLastPresentError = null;
              return delegated;
            }
          } catch (err) {
            backdropGates.compositeHookLastPresentResultType = 'error';
            backdropGates.compositeHookLastPresentError = String(errorMessage(err)).slice(0, 240);
            throw err;
          }
          backdropGates.compositeHookLastPresentResultType = 'undefined';
          return undefined;
        }
        ensureBootCompositePipeline();
        if (bootCompositePipeline && typeof bootCompositePipeline.composite === 'function') {
          // Only forward when the plan actually carries backdrop items
          // (collectBackdropBlurItems is the pass's own predicate: kind/
          // role/backdropBlurs mirrors). Stub plans ({ boxes }) and plain
          // plans no-op silently instead of throwing INVALID_PLAN into
          // boot.errors every frame; a plan WITH backdrop items always
          // forwards, so no real blur work is ever skipped here.
          let backdropCount = 0;
          try {
            const planLike = ctx && typeof ctx === 'object' && ctx.plan !== undefined ? ctx.plan : ctx;
            backdropCount = collectBackdropBlurItems(planLike).length;
            // M1164: post-draw ctx.plan may be the segment DRAW VIEW whose
            // items already exclude backdrop-blur items while the full-plan
            // `backdropBlurs` mirror still carries them; collectBackdropBlurItems
            // prefers items and reads 0 there, so also count the mirror.
            if (backdropCount === 0) {
              const mirrors = [planLike, ctx];
              for (const src of mirrors) {
                if (src && Array.isArray(src.backdropBlurs)) {
                  backdropCount = Math.max(backdropCount, collectBackdropBlurItems(src.backdropBlurs).length);
                }
              }
            }
          } catch {
            backdropCount = 0;
          }
          if (backdropCount === 0) {
            backdropGates.compositeHookLastPresentResultType = 'undefined';
            return undefined;
          }
          stats.compositeBackdropRuns += 1;
          // Fail-soft like construction: assembly-owned default pipelines throw
          // fail-closed (CompositePipelineError). A blur-pass failure must not
          // fail the whole frame over the decorative pass; record and no-op.
          try {
            const delegated = bootCompositePipeline.composite(ctx);
            backdropGates.compositeHookLastPresentResultType = backdropGateResultType(delegated);
            backdropGates.compositeHookLastPresentError = null;
            return delegated;
          } catch (err) {
            backdropGates.compositeHookLastPresentResultType = 'error';
            backdropGates.compositeHookLastPresentError = String(errorMessage(err)).slice(0, 240);
            pushError({ phase: 'composite-default', message: errorMessage(err) });
            return undefined;
          }
        }
        backdropGates.compositeHookLastPresentResultType = 'undefined';
        return undefined;
      },
      // M810: delegate the pre-draw snapshot to the same owner as
      // composite() — an explicit caller composite that exposes snapshot()
      // wins verbatim; otherwise the boot-owned default pipeline (created
      // lazily here when GL is reachable) snapshots when the segment
      // carries backdrop items, and segment-less requests return null so
      // the runtime falls back to its classic composite-present pair.
      // This unblocks the M765 segmented backdrop path on the web-boot
      // route: without it the hook's missing snapshot() made
      // `hasCompositeSnapshot()` false and the runtime never segmented.
      // M1426 counters: a delegated snapshot that succeeds with
      // `itemCount > 0` backdrop items adds that count to both
      // `compositeSnapshotBackdropRuns` and the `compositeBackdropRuns`
      // total (counters only — delegation/return values unchanged).
      snapshot(ctx, options) {
        stats.compositeSnapshotCalls += 1;
        // M1206: wrapper-observed snapshot call count + last result kind.
        backdropGates.compositeHookSnapshotCallCount = stats.compositeSnapshotCalls;
        backdropGates.hasCompositeSnapshotFn = true;
        boot.lastComposite = ctx || null;
        // M824 (M737 ownership symmetry): an explicit caller composite owns
        // the whole composite pass on the composite() route, so it owns the
        // snapshot route too. A caller `snapshot()` wins verbatim; a caller
        // with only `composite()`/`present()` gets `null` here (the runtime
        // classic fallback re-enters the caller's own composite per segment)
        // instead of the boot-owned pipeline silently snapshotting segments
        // the caller never sees — and no boot pipeline is constructed for a
        // caller-owned pass. Only the no-caller-composite route below may
        // build/forward to the boot-owned default pipeline.
        if (userComposite) {
          if (typeof userComposite.snapshot === 'function') {
            // M1206: side-effect-safe observation around the REAL call.
            try {
              const delegated = userComposite.snapshot(ctx, options);
              // M1426 counter only: real pipeline snapshots carry
              // `itemCount` (backdrop items in the segment).
              if (delegated && delegated.ok === true
                && typeof delegated.itemCount === 'number' && delegated.itemCount > 0) {
                stats.compositeSnapshotBackdropRuns += delegated.itemCount;
                stats.compositeBackdropRuns += delegated.itemCount;
              }
              backdropGates.compositeHookSnapshotResultType = backdropGateResultType(delegated);
              backdropGates.compositeHookSnapshotError = null;
              return delegated;
            } catch (err) {
              backdropGates.compositeHookSnapshotResultType = 'error';
              backdropGates.compositeHookSnapshotError = String(errorMessage(err)).slice(0, 240);
              throw err;
            }
          }
          backdropGates.compositeHookSnapshotResultType = 'null';
          backdropGates.compositeHookSnapshotError = null;
          return null;
        }
        ensureBootCompositePipeline();
        if (!bootCompositePipeline || typeof bootCompositePipeline.snapshot !== 'function') {
          backdropGates.compositeHookSnapshotResultType = 'null';
          backdropGates.compositeHookSnapshotError = null;
          return null;
        }
        let backdropCount = 0;
        try {
          const planLike = ctx && typeof ctx === 'object' && ctx.plan !== undefined ? ctx.plan : ctx;
          backdropCount = collectBackdropBlurItems(planLike).length;
          // M1164: break the circular snapshot gate. The first snapshot()
          // probe carries the FULL plan, whose `items` may already be the
          // draw view (backdrop items excluded) while the plan's
          // `backdropBlurs` mirror still proves backdrop work exists.
          // collectBackdropBlurItems prefers items and reads 0 there, so
          // mirror evidence must forward too — otherwise segmentation never
          // engages and ctx.backdropItems never materialises.
          if (backdropCount === 0) {
            const mirrors = [planLike, ctx];
            for (const src of mirrors) {
              if (src && Array.isArray(src.backdropBlurs)) {
                backdropCount = Math.max(backdropCount, collectBackdropBlurItems(src.backdropBlurs).length);
              }
            }
          }
          const segmentItems = ctx && typeof ctx === 'object' && Array.isArray(ctx.backdropItems)
            ? ctx.backdropItems.length
            : 0;
          const segmentBlurs = ctx && typeof ctx === 'object' && Array.isArray(ctx.backdropBlurs)
            ? ctx.backdropBlurs.length
            : 0;
          // Segment-scoped snapshots forward even when the full plan has no
          // backdrop items of its own (the segment IS the backdrop set).
          backdropCount = Math.max(backdropCount, segmentItems, segmentBlurs);
        } catch {
          backdropCount = 0;
        }
        if (backdropCount === 0) {
          backdropGates.compositeHookSnapshotResultType = 'null';
          backdropGates.compositeHookSnapshotError = null;
          return null;
        }
        // Fail-soft like composite(): a snapshot failure must not fail the
        // whole frame over the decorative pass. Returning null hands the
        // runtime its classic composite-present fallback, which itself
        // no-ops through this hook when no backdrop work forwards.
        try {
          const delegated = bootCompositePipeline.snapshot(ctx, options);
          // M1426 counter only: real pipeline snapshots carry
          // `itemCount` (backdrop items in the segment).
          if (delegated && delegated.ok === true
            && typeof delegated.itemCount === 'number' && delegated.itemCount > 0) {
            stats.compositeSnapshotBackdropRuns += delegated.itemCount;
            stats.compositeBackdropRuns += delegated.itemCount;
          }
          backdropGates.compositeHookSnapshotResultType = backdropGateResultType(delegated);
          backdropGates.compositeHookSnapshotError = null;
          return delegated;
        } catch (err) {
          backdropGates.compositeHookSnapshotResultType = 'null';
          backdropGates.compositeHookSnapshotError = String(errorMessage(err)).slice(0, 240);
          pushError({ phase: 'composite-default', message: errorMessage(err) });
          return null;
        }
      },
    };
    backdropGates.hasCompositePresentFn = typeof compositeHook.composite === 'function' || typeof compositeHook.present === 'function';
    backdropGates.hasCompositeSnapshotFn = typeof compositeHook.snapshot === 'function';
    const assemblyOptions = {
      platform: bootPlatform,
      doc,
      cssTexts: cssTexts.slice(),
      baseUrl: baseUrlResolved,
      composite: compositeHook,
      env,
      requestFrame: QUIET_REQUEST_FRAME,
      cancelFrame: QUIET_CANCEL_FRAME,
    };
    if (resolvedPrecompiledRules !== null) assemblyOptions.precompiledRules = resolvedPrecompiledRules;
    if (cfg.viewportExplicit) {
      // Plain object viewports stay live across host resizes: air-assembly's
      // resolveViewportOption re-invokes function viewports on every read, so the runtime,
      // renderer and AIR1 layout follow boot.viewport instead of freezing the initial box.
      // M897: the getter returns the boot viewport enriched with the live
      // safe-area env (`viewport.env` + flat inset keys) so style resolution
      // can resolve env(safe-area-inset-*) when the host reports insets.
      assemblyOptions.viewport = typeof cfg.viewportOption === 'function'
        ? () => {
          let raw = null;
          try { raw = cfg.viewportOption(); } catch { raw = null; }
          const parsed = normalizeViewportInput(raw);
          if (parsed) {
            viewport = { ...parsed };
            const fnInsets = safeAreaInsetsFromSource(raw, parsed.width, parsed.height);
            if (fnInsets && (fnInsets.top > 0 || fnInsets.right > 0 || fnInsets.bottom > 0 || fnInsets.left > 0)) {
              safeAreaInsets = fnInsets;
            } else {
              refreshSafeAreaInsets(parsed.width, parsed.height);
            }
          }
          return viewportWithSafeArea();
        }
        : () => viewportWithSafeArea();
    }
    if (cfg.animationStartMs !== null) assemblyOptions.animationStartMs = cfg.animationStartMs;
    if (cfg.keyframesOf) assemblyOptions.keyframesOf = cfg.keyframesOf;
    else if (cfg.getKeyframes) assemblyOptions.getKeyframes = cfg.getKeyframes;
    if (cfg.shaperWasmBytes) assemblyOptions.shaperWasmBytes = cfg.shaperWasmBytes;
    for (const key of [
      'shaper', 'fontBytes', 'fontFaces', 'fontFamilies', 'fontFamily', 'loadFont',
      'rasterizeGlyph', 'rasterizeMissingGlyphs', 'images', 'decodeImage',
      'resourceMap', 'externalTextures', 'layoutOptions', 'resolverOptions', 'rendererOptions',
      'atlasOptions', 'metricsProvider', 'passThroughUnknownFamily', 'defaultFontSizePx',
      'defaultFontWeight', 'defaultFontStyle', 'faceIndex', 'bootPrewarmMs', 'packOptions',
      'maxTextureBytes', 'publishDiagnostics',
    ]) {
      if (options[key] !== undefined) assemblyOptions[key] = options[key];
    }
    // M966: forward enriched diagnostics snapshots (finite `lastFrame.layoutMs`,
    // `timing.bootTotalMs` / `layoutFirstMs`) to caller publishDiagnostics or the
    // host's own publisher (`window.__audit` via BrowserHost). Never throws on
    // enrichment failure.
    const innerPublishDiagnostics = typeof options.publishDiagnostics === 'function'
      ? options.publishDiagnostics
      : (bootPlatform && typeof bootPlatform.publishDiagnostics === 'function'
        ? (snapshot) => bootPlatform.publishDiagnostics(snapshot)
        : null);
    if (innerPublishDiagnostics) {
      assemblyOptions.publishDiagnostics = (snapshot) => innerPublishDiagnostics(enrichPublishedDiagnosticsSnapshot(snapshot));
    }
    // M640: runtime phase timing reads the boot clock so one tick instant is
    // shared with rAF drains, webhost timers and the present step. An explicit
    // caller `options.now` already feeds the clock source chain, so forwarding
    // the clock preserves its values while adding monotonic tick semantics.
    assemblyOptions.now = () => bootClock.now();
    // M566: boot owns the live resourceMap passed to the assembly (seeded from caller entries,
    // caller entries win); decoded document images and inline SVG registry entries are merged
    // into the runtime-visible map after assembly creation / on every media refresh.
    assemblyOptions.resourceMap = prepareBootResourceMap();
    let created;
    try {
      created = await createAssemblyFn(assemblyOptions);
    } catch (err) {
      if (isAirWebBootError(err)) throw err;
      const code = err && err.code === 'AIR_ASSEMBLY_SHAPER_REQUIRED' ? CODES.SHAPER_REQUIRED : CODES.ASSEMBLY_FAILED;
      throw airWebBootError(code, `air-web-boot: AIR1 runtime assembly creation failed: ${errorMessage(err)}`, { cause: err, assemblyCode: err && err.code ? err.code : null });
    }
    // M897: record the animation channel actually wired into the assembly so
    // diagnostics can prove @keyframes sampling is reachable on the boot path.
    {
      let compiledKeyframes = 0;
      try {
        const handleStats = created && typeof created.getStats === 'function' ? created.getStats() : null;
        compiledKeyframes = handleStats && handleStats.css && typeof handleStats.css.keyframesCount === 'number'
          ? handleStats.css.keyframesCount
          : 0;
      } catch {
        compiledKeyframes = 0;
      }
      animationInfo = {
        startMs: cfg.animationStartMs,
        provider: cfg.keyframesOf ? 'keyframesOf' : (cfg.getKeyframes ? 'getKeyframes' : null),
        compiledKeyframes,
      };
      boot.animation = { ...animationInfo };
    }
    // M897: the runtime normalizes the platform viewport to
    // `{width,height,scrollX,scrollY,dpr}` before style resolution, so
    // safe-area insets must ride the resolve OPTIONS env channel instead:
    // wrap the assembly resolver's resolve entry points to inject the live
    // `env` (viewport fields still win inside the resolver) and invalidate
    // its cache whenever the insets actually move. Restored on dispose /
    // cleanup below via `resolverEnvWrap`.
    {
      const resolver = created && created.styleResolver && typeof created.styleResolver === 'object'
        ? created.styleResolver
        : null;
      const wrappedNames = ['resolveTree', 'resolveNode', 'resolveDirty', 'resolvePseudo'];
      if (resolver && usingRealAssembly) {
        const originals = {};
        let wrapOk = true;
        for (const name of wrappedNames) {
          if (typeof resolver[name] !== 'function') { wrapOk = false; break; }
          originals[name] = resolver[name];
        }
        if (wrapOk) {
          // Per-method options index:
          // resolvePseudo(node, pseudoElement, options) carries options at
          // args[2]; injecting at args[1] would clobber the pseudo name.
          const optionsIndexByName = {
            resolveTree: 1,
            resolveNode: 1,
            resolveDirty: 1,
            resolvePseudo: 2,
          };
          const injectEnv = (args, optionsIndex) => {
            const opts = args[optionsIndex] && typeof args[optionsIndex] === 'object' ? args[optionsIndex] : {};
            // The resolver reads safe-area insets from the VIEWPORT object
            // (`getSafeAreaInsets(viewport)` in normalizeViewport) — the
            // top-level resolve-options `env` only feeds pointer/hover
            // media state. The runtime hands resolution a viewport it has
            // already normalized to `{width,height,scrollX,scrollY,dpr}`,
            // stripping insets, so mirror the live insets onto that
            // viewport object as top-level fields (any viewport-supplied
            // inset already present wins by only filling missing edges).
            const live = viewportWithSafeArea();
            const baseVp = opts.viewport && typeof opts.viewport === 'object' ? opts.viewport : {};
            const baseInsets = baseVp.safeAreaInsets && typeof baseVp.safeAreaInsets === 'object' ? baseVp.safeAreaInsets : null;
            const mergedInsets = {};
            for (const edge of SAFE_AREA_EDGES) {
              mergedInsets[edge] = baseInsets && typeof baseInsets[edge] === 'number' && Number.isFinite(baseInsets[edge])
                ? baseInsets[edge]
                : safeAreaInsets[edge];
            }
            const withVp = {
              ...baseVp,
              safeAreaInsets: mergedInsets,
              safeAreaInsetTop: mergedInsets.top,
              safeAreaInsetRight: mergedInsets.right,
              safeAreaInsetBottom: mergedInsets.bottom,
              safeAreaInsetLeft: mergedInsets.left,
              'safe-area-inset-top': mergedInsets.top,
              'safe-area-inset-right': mergedInsets.right,
              'safe-area-inset-bottom': mergedInsets.bottom,
              'safe-area-inset-left': mergedInsets.left,
            };
            const withEnv = {
              ...opts,
              viewport: withVp,
              env: { ...live.env, ...(opts.env && typeof opts.env === 'object' ? opts.env : {}) },
            };
            args[optionsIndex] = withEnv;
            return args;
          };
          for (const name of wrappedNames) {
            const original = originals[name];
            const optionsIndex = optionsIndexByName[name] ?? 1;
            const wrapped = function wrappedResolverCall(...callArgs) {
              return original.apply(this, injectEnv(callArgs.slice(), optionsIndex));
            };
            try {
              resolver[name] = wrapped;
            } catch {
              wrapOk = false;
              break;
            }
          }
          if (wrapOk) {
            for (const name of wrappedNames) {
              try { resolver[name].__m897EnvWrapped = true; } catch { /* frozen wrapper still functions */ }
            }
            resolverEnvWrap = {
              resolver,
              originals,
              restore() {
                // Only boot's env-injection layer wraps this resolver; restore
                // each method whose current value is still our marked wrapper
                // back to the captured original.
                let restored = 0;
                for (const name of wrappedNames) {
                  try {
                    const current = resolver[name];
                    if (!current || current === originals[name]) continue;
                    if (current.__m897EnvWrapped === true) {
                      resolver[name] = originals[name];
                      restored += 1;
                    }
                  } catch { /* best-effort restore */ }
                }
                return restored;
              },
            };
          } else {
            for (const name of wrappedNames) {
              try { if (originals[name] && resolver[name] !== originals[name]) resolver[name] = originals[name]; } catch { /* best-effort */ }
            }
          }
        }
      }
    }
    // Track the handle before the disposed check so a dispose racing the awaited factory
    // still tears the created assembly down during cleanup.
    if (created && (typeof created === 'object' || typeof created === 'function')) {
      handle = created;
      boot.runtimeHandle = created;
    }
    checkDisposed('assembly');
    if (!created || typeof created.renderFrame !== 'function') {
      throw airWebBootError(CODES.ASSEMBLY_FAILED, 'air-web-boot: AIR1 runtime assembly handle is missing renderFrame()');
    }
    try {
      layoutFeedback.attachAssembly(handle);
    } catch (err) {
      pushError({ phase: 'layout-attach', message: errorMessage(err) });
    }
    // 12b. Single-tree computed-style dirty flush hook: getComputedStyle
    //      flushes pending document mutations through the same single dirty
    //      channel boot uses (so side-effect flags and runtime delivery stay
    //      in sync) before resolving the queried node directly.
    if (handle && handle.styleResolver && typeof handle.styleResolver === 'object') {
      try {
        Object.defineProperty(handle.styleResolver, '__airFlushDirty', {
          value: () => flushLiveDocumentDirty(),
          enumerable: false,
          configurable: true,
          writable: true,
        });
      } catch {
        // Frozen resolver: computed-style falls back to doc.flushDirtyBatch().
      }
    }
    if (handle.ready && typeof handle.ready.then === 'function') {
      let readyResult;
      try {
        readyResult = await handle.ready;
      } catch (err) {
        throw airWebBootError(CODES.ASSEMBLY_FAILED, `air-web-boot: assembly ready rejected: ${errorMessage(err)}`, { cause: err });
      }
      checkDisposed('assembly-ready');
      if (readyResult && readyResult.ok === false && !readyResult.disposed) {
        const reason = readyResult.error && readyResult.error.message ? readyResult.error.message : 'font registration failed';
        throw airWebBootError(CODES.ASSEMBLY_FAILED, `air-web-boot: assembly failed to become ready: ${reason}`, { cause: readyResult.error || null });
      }
    }
    installPhaseTimingHooks(handle);
    boot.timing = buildTimingSummary(null);
    attachRuntimeResourceMap();
    refreshMediaResources({ forceSvg: true });

    // 13. Presenter (canvas2d) and shared context exposure
    if (resolvedMode === 'canvas2d') {
      ensurePresenter();
    } else {
      try {
        boot.gl = getSharedGL();
      } catch {
        boot.gl = null;
      }
    }

    // 14. Renderer hooks (presentation inside the cleared frame for canvas2d, no-clear for webgl2)
    installRendererHooks();

    // 14b. Initial layout + resize notification for canvas pipeline modes (M558): scripts that
    //      ran before the assembly existed sized their canvases from clientWidth=0 (1x1 backing)
    //      and only re-size from a window resize event. Lay out once, then notify resize while
    //      layout boxes report the real viewport so the game canvas matches the viewport.
    if ((resolvedMode === 'canvas2d' || resolvedMode === 'webgl2-3d') && options.notifyResizeOnInit !== false) {
      const layoutRan = runInitialLayout();
      checkDisposed('initial-layout');
      // M990: adopt the primary canvas + refresh the letterbox mapping now
      // that the initial layout boxes exist (game resize listeners below may
      // already write canvas.width/height — the size hook covers those).
      if (resolvedMode === 'webgl2-3d') {
        try {
          maybeAdoptLetterboxOwner(resolveMainCanvas());
          if (boot.screenCanvas) applyScreenCanvasSizing();
        } catch { /* letterbox adoption is fail-soft */ }
      }
      const resizeNotified = notifyInitialResize();
      initialLayoutInfo = {
        mode: resolvedMode,
        layoutRan,
        resizeNotified,
      };
      boot.initialLayout = { ...initialLayoutInfo };
      checkDisposed('initial-resize');
    } else {
      initialLayoutInfo = {
        mode: resolvedMode,
        layoutRan: false,
        resizeNotified: false,
      };
      boot.initialLayout = { ...initialLayoutInfo };
    }

    // 15. Host resize feedback -> virtual window resize event + cached viewport
    if (typeof host.onResize === 'function') {
      try {
        const off = host.onResize((pushedViewport) => {
          if (disposed) return;
          const nextParsed = normalizeViewportInput(pushedViewport) || readPlatformViewport(host, viewport);
          const pushedInsets = safeAreaInsetsFromSource(pushedViewport, nextParsed.width, nextParsed.height)
            || safeAreaInsetsFromSource(
              host && typeof host.getViewport === 'function'
                ? (() => { try { return host.getViewport(); } catch { return null; } })()
                : null,
              nextParsed.width,
              nextParsed.height,
            );
          const next = pushedInsets ? { ...nextParsed, safeAreaInsets: pushedInsets } : nextParsed;
          // M701 R6: a resize observed while a frame (or a deferred resize flush) is in
          // flight must not nest a second layout pass / assembly frame inside the active
          // one. Coalesce to the latest viewport and apply once when the frame ends.
          if (rendering || resizeFlushActive) {
            queueDeferredResize(next);
            return;
          }
          // ResizeObserver reports the observed screen canvas once on subscribe and again after
          // applyScreenCanvasSizing touches its style; when the applied viewport already matches,
          // rerunning the full layout pass and virtual resize dispatch is pure repeat work (and
          // mutating the observed canvas inside the observer callback feeds resize-loop
          // notifications). Compare against the applied viewport, not the closure `viewport`:
          // readLiveViewport() may have synced the closure from host.getViewport() without
          // applying it, and a real resize to that size must still go through.
          const applied = appliedViewport();
          const appliedWithInsets = { ...applied, safeAreaInsets: { ...safeAreaInsets } };
          if (sameResizeValue(next, appliedWithInsets)) return;
          commitResizeViewport(next);
          refreshLayoutForResize();
          stats.resizeApplied += 1;
          if (disposed) return;
          dispatchVirtualResize();
        });
        if (disposed) {
          if (typeof off === 'function') {
            try {
              off();
            } catch {
              // Best-effort unsubscribe after a synchronous dispose during subscription.
            }
          }
          checkDisposed('resize');
        }
        if (typeof off === 'function') resizeUnsubscribe = off;
      } catch (err) {
        if (isAirWebBootError(err) && err.code === CODES.DISPOSED) throw err;
        pushError({ phase: 'resize-subscribe', message: errorMessage(err) });
      }
    }

    refreshMediaResources();
    checkDisposed('final');
    state = 'ready';
    boot.state = state;
    return boot;
  }

  function init() {
    if (disposed) {
      return Promise.reject(airWebBootError(CODES.DISPOSED, 'air-web-boot: init() called after dispose()'));
    }
    if (initPromise) return initPromise;
    state = 'initializing';
    boot.state = state;
    initPromise = (async () => {
      try {
        const result = await runInit();
        if (disposed) {
          throw airWebBootError(CODES.DISPOSED, 'air-web-boot: init aborted because the boot instance was disposed');
        }
        state = 'ready';
        boot.state = state;
        return result;
      } catch (err) {
        const wrapped = isAirWebBootError(err)
          ? err
          : airWebBootError(CODES.BOOT_FAILED, `air-web-boot: init failed: ${errorMessage(err)}`, { cause: err });
        const finalError = disposed && wrapped.code !== CODES.DISPOSED
          ? airWebBootError(CODES.DISPOSED, 'air-web-boot: init aborted because the boot instance was disposed', { cause: wrapped })
          : wrapped;
        boot.initError = finalError;
        pushError({ phase: 'init', message: finalError.message, code: finalError.code });
        const errors = cleanupResources();
        for (const e of errors) teardownErrors.push(e);
        if (teardownErrors.length > 0) boot.teardownErrors = teardownErrors.slice();
        state = disposed ? 'disposed' : 'failed';
        boot.state = state;
        throw finalError;
      }
    })();
    return initPromise;
  }

  async function start() {
    if (disposed) throw airWebBootError(CODES.DISPOSED, 'air-web-boot: start() called after dispose()');
    await init();
    if (disposed) throw airWebBootError(CODES.DISPOSED, 'air-web-boot: start() aborted after dispose()');
    if (started) return boot;
    if (!gameFrameQueue || (typeof gameFrameQueue.isDisposed === 'function' && gameFrameQueue.isDisposed())) {
      gameFrameQueue = createFrameQueue();
      boot.frameQueue = gameFrameQueue;
    }
    loop = createFrameLoop(host, deps, (timestamp) => {
      if (disposed) return;
      stats.loopTicks += 1;
      if (loop) stats.loopTicks = loop.getStats().ticks;
      render(timestamp);
    }, (err) => {
      if (isAirWebBootError(err) && err.code === CODES.DISPOSED) return;
      pushError({ phase: 'loop', message: errorMessage(err) });
    });
    try {
      loop.start();
    } catch (err) {
      loop = null;
      throw airWebBootError(CODES.FRAME_FAILED, `air-web-boot: failed to attach frame loop: ${errorMessage(err)}`, { cause: err });
    }
    started = true;
    boot.started = true;
    return boot;
  }

  // M640 public clock surface: `now()` reads the boot virtual clock (never
  // throws, readable after dispose for diagnostics), `setVirtualTime(ts)`
  // scrubs the pinned instant for screenshot/present harnesses (the only
  // backwards-moving API; invalid instants fail closed).
  function bootNow() {
    return ensureBootClock().now();
  }

  function setVirtualTime(timestamp) {
    if (disposed) {
      throw airWebBootError(CODES.DISPOSED, 'air-web-boot: setVirtualTime() called after dispose');
    }
    try {
      return ensureBootClock().setTime(timestamp);
    } catch (err) {
      throw airWebBootError(CODES.INVALID_OPTIONS, `air-web-boot: setVirtualTime() ${errorMessage(err)}`, { cause: err });
    }
  }

  function stop() {
    if (!started) return false;
    started = false;
    boot.started = false;
    if (loop) {
      try {
        loop.stop();
      } catch {
        // ignore
      }
    }
    return true;
  }

  function dispose() {
    if (disposed) {
      return { disposed: true, alreadyDisposed: true, errors: teardownErrors.slice(), teardownErrors: teardownErrors.slice() };
    }
    disposed = true;
    boot.disposed = true;
    started = false;
    boot.started = false;
    if (loop) {
      try {
        loop.stop();
      } catch {
        // ignore stop failures
      }
    }
    const errors = cleanupResources();
    for (const e of errors) teardownErrors.push(e);
    boot.teardownErrors = teardownErrors.slice();
    state = 'disposed';
    boot.state = state;
    return { disposed: true, alreadyDisposed: false, errors: teardownErrors.slice(), teardownErrors: teardownErrors.slice() };
  }

  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  function audioDiagnostics() {
    if (!cfg.audioSpec) {
      return {
        enabled: false, installed: false, disposed: false,
        contextCount: 0, nodeCount: 0, bufferCount: 0, edgeCount: 0,
      };
    }
    let snap = audioFinalStats;
    if (audioShim && typeof audioShim.diagnostics === 'function') {
      try { snap = audioShim.diagnostics(); } catch { snap = audioFinalStats; }
    }
    return {
      enabled: true,
      installed: audioShim !== null && boot.audioInstalled === true,
      disposed: audioDisposed || Boolean(snap && snap.disposed === true),
      contextCount: snap && typeof snap.contextCount === 'number' ? snap.contextCount : 0,
      nodeCount: snap && typeof snap.nodeCount === 'number' ? snap.nodeCount : 0,
      bufferCount: snap && typeof snap.bufferCount === 'number' ? snap.bufferCount : 0,
      edgeCount: snap && typeof snap.edgeCount === 'number' ? snap.edgeCount : 0,
    };
  }

  function getDiagnostics() {
    // M1206: snapshot the live backdrop gate evidence (internal `_lastTimestamp`
    // bookkeeping is stripped; every documented field is always present).
    const backdropGatesSnapshot = {
      resolvedMode: backdropGates.resolvedMode,
      mode: backdropGates.mode,
      needsSplitDrain: backdropGates.needsSplitDrain,
      noClear: backdropGates.noClear,
      hasCompositePresentFn: backdropGates.hasCompositePresentFn,
      hasCompositeSnapshotFn: backdropGates.hasCompositeSnapshotFn,
      compositeHookCallCount: backdropGates.compositeHookCallCount,
      compositeHookSnapshotCallCount: backdropGates.compositeHookSnapshotCallCount,
      compositeHookLastPresentResultType: backdropGates.compositeHookLastPresentResultType,
      compositeHookLastPresentError: backdropGates.compositeHookLastPresentError,
      compositeHookSnapshotResultType: backdropGates.compositeHookSnapshotResultType,
      compositeHookSnapshotError: backdropGates.compositeHookSnapshotError,
      fullPlanBackdropBlursLen: backdropGates.fullPlanBackdropBlursLen,
      drawPlanItemsCount: backdropGates.drawPlanItemsCount,
      drawViewBackdropItemCount: backdropGates.drawViewBackdropItemCount,
      runtimeSegmentsLastCount: backdropGates.runtimeSegmentsLastCount,
      drawPlanCallsThisFrame: backdropGates.drawPlanCallsThisFrame,
      lastSegmentIndex: backdropGates.lastSegmentIndex,
      lastSegmentCount: backdropGates.lastSegmentCount,
      lastSplitPrefix: backdropGates.lastSplitPrefix,
      lastSplitTotal: backdropGates.lastSplitTotal,
      lastSplitReason: backdropGates.lastSplitReason,
      rootIdsSize: backdropGates.rootIdsSize,
      rootBackgroundPrefixCount: backdropGates.rootBackgroundPrefixCount,
      rootProppedBackgroundPrefixCount: backdropGates.rootProppedBackgroundPrefixCount,
      fullViewportVeilCount: backdropGates.fullViewportVeilCount,
      evidenceFallbackTaken: backdropGates.evidenceFallbackTaken,
      seg0FullPlanItemsPresent: backdropGates.seg0FullPlanItemsPresent,
      lastSeg0SplitFired: backdropGates.lastSeg0SplitFired,
      lastLaterSegmentSkipStart: backdropGates.lastLaterSegmentSkipStart,
      lastLaterSegmentSkipEnd: backdropGates.lastLaterSegmentSkipEnd,
      lastSegmentMetaMatches: backdropGates.lastSegmentMetaMatches,
      totalInstancesDrawnEstimate: backdropGates.totalInstancesDrawnEstimate,
    };
    // M1274: split vs split-miss evidence snapshot (sibling of backdropGates;
    // every field is a JSON-safe primitive, M1206 pins backdropGates itself).
    const backdropSplitDiagnosticsSnapshot = {
      branch: splitDiagnostics.branch,
      splitTaken: splitDiagnostics.splitTaken,
      splitMiss: splitDiagnostics.splitMiss,
      rejectReason: splitDiagnostics.rejectReason,
      planSplitReason: splitDiagnostics.planSplitReason,
      bufferedSplitReason: splitDiagnostics.bufferedSplitReason,
      firstMismatchReason: splitDiagnostics.firstMismatchReason,
      firstMismatchIndex: splitDiagnostics.firstMismatchIndex,
      itemsCount: splitDiagnostics.itemsCount,
      instancesCount: splitDiagnostics.instancesCount,
      declaredCount: splitDiagnostics.declaredCount,
      bufferedCount: splitDiagnostics.bufferedCount,
      rootIdsSize: splitDiagnostics.rootIdsSize,
      rootPrefixCount: splitDiagnostics.rootPrefixCount,
      proppedPrefixCount: splitDiagnostics.proppedPrefixCount,
      veilCount: splitDiagnostics.veilCount,
      splitPrefix: splitDiagnostics.splitPrefix,
      splitTotal: splitDiagnostics.splitTotal,
      segmentIndex: splitDiagnostics.segmentIndex,
      drainCallsThisDraw: splitDiagnostics.drainCallsThisDraw,
      drainCallsTotal: splitDiagnostics.drainCallsTotal,
      drawPlanCalls: splitDiagnostics.drawPlanCalls,
      splitCalls: splitDiagnostics.splitCalls,
      splitMissCalls: splitDiagnostics.splitMissCalls,
      splitMissLeadingOpaqueCount: splitDiagnostics.splitMissLeadingOpaqueCount,
      splitMissOpaqueBackgroundAfterDrain: splitDiagnostics.splitMissOpaqueBackgroundAfterDrain,
    };
    const activeHandle = boot.runtimeHandle;
    const activeBackend = boot.canvasBackend;
    const activePresenter = boot.presenter;
    const activeBridge = boot.inputBridge;
    const activeLayout = boot.layout;
    const activeQueue = boot.frameQueue;
    return {
      version: AIR_WEB_BOOT_VERSION,
      state,
      started,
      disposed,
      mode: boot.mode || null,
      detectedMode,
      noClearMode: boot.noClearMode === true,
      clearColor: boot.clearColor ? boot.clearColor.slice() : null,
      ownsHost,
      baseUrl: boot.baseUrl || null,
      viewport: { ...viewport },
      viewportEnv: {
        safeAreaInsets: { ...safeAreaInsets },
        safeAreaInsetTop: safeAreaInsets.top,
        safeAreaInsetRight: safeAreaInsets.right,
        safeAreaInsetBottom: safeAreaInsets.bottom,
        safeAreaInsetLeft: safeAreaInsets.left,
      },
      animation: animationInfo ? { ...animationInfo } : {
        startMs: cfg.animationStartMs,
        provider: cfg.keyframesOf ? 'keyframesOf' : (cfg.getKeyframes ? 'getKeyframes' : null),
        compiledKeyframes: 0,
      },
      html: { loaded: typeof boot.html === 'string', length: typeof boot.html === 'string' ? boot.html.length : 0 },
      css: { sources: cssSources.map((s) => ({ ...s })), textCount: cssTexts.length },
      scripts: scriptSummary ? {
        executed: scriptSummary.executed,
        failed: scriptSummary.failed,
        skipped: scriptSummary.skipped,
        stopped: scriptSummary.stopped,
        entries: (scriptSummary.entries || []).map((entry) => ({
          index: entry.index,
          kind: entry.kind,
          type: entry.type,
          scriptType: entry.scriptType,
          status: entry.status,
          src: entry.src,
        })),
      } : null,
      frames: {
        renderCalls,
        renderedFrames,
        uploadCalls: stats.uploadCalls,
        uploadedFrames: stats.uploadedFrames,
        presentCalls: stats.presentCalls,
        presentedFrames: stats.presentedFrames,
        sharedGlFrames: stats.sharedGlFrames,
        sharedGlPresentedFrames: stats.presentedFrames + stats.sharedGlFrames,
        // M840: aggregated per-tick game drains over presented ticks.
        // `drainedFrames` counts presented ticks, `drainedCallbacks` the
        // total game rAF callbacks they invoked, `emptyDrainFrames` the
        // presented ticks that invoked none — the drain-starvation signal
        // sharedGlPresentedFrames alone cannot express.
        drainedCallbacks: stats.drainedCallbacks,
        drainedFrames: stats.drainedFrames,
        emptyDrainFrames: stats.emptyDrainFrames,
        presentSkipped: stats.presentSkipped,
        presentErrors: stats.presentErrors,
        compositeCalls: stats.compositeCalls,
        // M810: pre-draw snapshot() delegations through the boot hook
        // (segmented backdrop path; 0 when no snapshot was requested).
        compositeSnapshotCalls: stats.compositeSnapshotCalls,
        // M1426: segmented-snapshot backdrop items (subset of the total
        // below); present only once > 0 so legacy frames keep their exact
        // diagnostics shape (same gate as segmentPrefixSkips).
        ...(stats.compositeSnapshotBackdropRuns > 0 ? {
          compositeSnapshotBackdropRuns: stats.compositeSnapshotBackdropRuns,
        } : {}),
        // M737/M1426: truthful backdrop-run total — classic composite()
        // forwards (+1 each) plus segmented snapshot backdrop items
        // (see compositeHook.snapshot). 0 when a user composite owns the
        // pass or no GL was reachable at assembly creation.
        compositeBackdropRuns: stats.compositeBackdropRuns,
        // M933: later-segment root-prefix skips (cumulative replay guard);
        // present only once a skip actually fired so legacy frames keep
        // their exact diagnostics shape.
        ...(stats.segmentPrefixSkips > 0 ? {
          segmentPrefixSkips: stats.segmentPrefixSkips,
          segmentPrefixSkippedInstances: stats.segmentPrefixSkippedInstances,
        } : {}),
        // M683 R5: mirror imageResources.gatedFrames beside the other frame counters.
        mediaGatedFrames: stats.mediaGatedFrames,
        loopTicks: loop ? safeCall(() => loop.getStats().ticks, stats.loopTicks) : stats.loopTicks,
      },
      frameQueue: activeQueue ? safeCall(() => activeQueue.getStats(), null) : null,
      clock: bootClock ? safeCall(() => bootClock.getStats(), null) : null,
      layout: activeLayout ? safeCall(() => activeLayout.getStats(), layoutStatsSnapshot) : layoutStatsSnapshot,
      canvas: activeBackend ? safeCall(() => activeBackend.getStats(), null) : (boot.canvasBackend ? safeCall(() => boot.canvasBackend.getStats(), null) : null),
      presenter: activePresenter && typeof activePresenter.getStats === 'function'
        ? safeCall(() => activePresenter.getStats(), null)
        : (boot.presenter && typeof boot.presenter.getStats === 'function' ? safeCall(() => boot.presenter.getStats(), null) : null),
      audio: audioDiagnostics(),
      input: activeBridge && typeof activeBridge.getState === 'function'
        ? safeCall(() => {
          const stateSnap = activeBridge.getState();
          return { connected: stateSnap.connected, disposed: stateSnap.disposed, stats: stateSnap.stats };
        }, null)
        : (boot.inputBridge && typeof boot.inputBridge.getState === 'function'
          ? safeCall(() => {
            const stateSnap = boot.inputBridge.getState();
            return { connected: stateSnap.connected, disposed: stateSnap.disposed, stats: stateSnap.stats };
          }, null)
          : null),
      assembly: activeHandle ? {
        version: activeHandle.version !== undefined ? activeHandle.version : null,
        fontState: activeHandle.fontState !== undefined ? activeHandle.fontState : null,
        stats: typeof activeHandle.getStats === 'function' ? enrichAssemblyBlock(safeCall(() => activeHandle.getStats(), null)) : null,
        diagnostics: typeof activeHandle.diagnostics === 'function' ? enrichAssemblyBlock(safeCall(() => activeHandle.diagnostics(), null)) : null,
      } : (boot.runtimeHandle ? {
        version: boot.runtimeHandle.version !== undefined ? boot.runtimeHandle.version : null,
        fontState: boot.runtimeHandle.fontState !== undefined ? boot.runtimeHandle.fontState : null,
        stats: typeof boot.runtimeHandle.getStats === 'function' ? enrichAssemblyBlock(safeCall(() => boot.runtimeHandle.getStats(), null)) : null,
        diagnostics: typeof boot.runtimeHandle.diagnostics === 'function' ? enrichAssemblyBlock(safeCall(() => boot.runtimeHandle.diagnostics(), null)) : null,
      } : null),
      timing: buildTimingSummary(null),
      errors: boot.errors.slice(),
      teardownErrors: teardownErrors.slice(),
      documentSync: null,
      screenCanvas: boot.screenCanvasSize ? { ...boot.screenCanvasSize } : null,
      modeSwitches: stats.modeSwitches,
      initialLayout: initialLayoutInfo ? { ...initialLayoutInfo } : null,
      resize: {
        pending: pendingResize ? { ...pendingResize } : null,
        deferred: stats.resizeDeferred,
        coalesced: stats.resizeCoalesced,
        applied: stats.resizeApplied,
        flushCapped: stats.resizeFlushCapped,
      },
      glSourceUnwrap: glSourceUnwrap ? {
        installed: glSourceUnwrap.installed === true,
        methods: Array.isArray(glSourceUnwrap.methods) ? glSourceUnwrap.methods.slice() : [],
        stats: glSourceUnwrap.stats ? { ...glSourceUnwrap.stats } : null,
      } : null,
      imageResources: mediaDisposed && lastMediaSnapshot ? lastMediaSnapshot : safeCall(() => buildMediaSnapshot(), lastMediaSnapshot),
      lastFrame: boot.lastFrame ? { ...boot.lastFrame, timing: boot.lastFrame.timing ? { ...boot.lastFrame.timing } : buildTimingSummary(null) } : null,
      // M1206: exact live gate values (see backdropGates above). This field
      // rides the SAME getDiagnostics() object browser-boot clones into
      // `__airSample.diagnostics` and run-sample polls verbatim — the
      // shaped report.json `diagnostics` block whitelists fields and drops
      // it, so read gates from the raw sample, not buildSampleReport.
      backdropGates: backdropGatesSnapshot,
      // M1274: split vs split-miss decision evidence (sibling object so the
      // M1206 exact-key pin on `backdropGates` stays green).
      backdropSplitDiagnostics: backdropSplitDiagnosticsSnapshot,
    };
  }

  boot.init = init;
  boot.start = start;
  boot.stop = stop;
  boot.dispose = dispose;
  boot.render = render;
  boot.frame = frame;
  boot.getDiagnostics = getDiagnostics;
  boot.uploadMainCanvas = uploadMainCanvas;
  boot.presentGameCanvas = presentGameCanvas;
  boot.getMainCanvas = resolveMainCanvas;
  boot.getSharedWebGLContext = () => getSharedGL();
  boot.getViewport = () => readLiveViewport();
  boot.getErrors = () => boot.errors.slice();
  boot.now = bootNow;
  boot.setVirtualTime = setVirtualTime;
  boot.getVirtualTime = bootNow;

  return boot;
}

export default createAirGameBoot;
