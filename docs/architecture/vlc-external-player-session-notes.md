# VLC External Player: Reconnect Fix and Embedded VLC

Session notes covering a build/install verification pass, a fix for VLC not
recovering from stream drops, and Embedded VLC — rendering VLC's video inside
the app window instead of a separate OS window, plus every bug found and
fixed against it through real use afterward. Local build lives at
`~/Projects/iptvnator` (upstream: https://github.com/4gray/iptvnator).

## History (what shipped, in order)

1. **Reconnect / repeat-on-drop fix** — live streams dropping mid-connection
   used to just stop playback outright; fixed independently of everything
   below. Details: "Reconnect / repeat-on-drop fix".
2. **Mid-playback stall recovery** — VLC occasionally froze mid-episode
   (stuck frame, stuck position counter) while still reporting itself as
   playing; also unrelated to embedding, reported and fixed separately.
   Details: "Mid-playback stall recovery".
3. **Embedded VLC shipped** — VLC's video now renders inside the app window
   (X11 `--drawable-xid` reparenting) instead of popping open its own OS
   window. Details: "Embedded VLC".
4. **First real-use report**: video looked wrong (comb/ghosting artifacts)
   and there was no way to seek or pause from inside the app (VLC's own
   hotkeys never reach a reparented window). The artifacts were initially
   (wrongly) diagnosed as an interlacing problem and "fixed" by forcing
   `--deinterlace` flags — the fix visually looked plausible but was later
   proven wrong.
5. **Diagnostic logging added** — requested specifically to get to the
   bottom of the stall/artifact reports; VLC's own stdout/stderr and the
   app's console output are now persisted to `~/.iptvnator/logs/`. Details:
   "Diagnostic logging".
6. **Transport controls added** — an in-app play/pause/±10s/scrub bar, since
   an embedded VLC window can't be clicked or key-pressed directly. Details:
   "Transport controls" (under "Embedded VLC").
7. **Corrected diagnosis, using the new logs**: the artifacts were never
   interlacing — see "How the pixelation/artifact bug was actually fixed"
   below for the plain-language version, and "Video output / hardware
   decode" for the full technical writeup.
8. **Two more real-use reports, same session**: (a) the video kept covering
   the rest of the app after navigating away to a different page via the
   sidebar, with the navbar/transport bar becoming unreachable, and (b) once
   those were fixed, switching to a different channel/movie left the
   previous VLC/MPV process silently running in the background with no way
   to close it, and separately the transport bar itself would randomly
   disappear mid-playback. All four fixed:
   - Video no longer stays visible after navigating away — "Route-aware
     collapse (not full teardown)".
   - Video sized/positioned correctly on scaled (HiDPI) displays —
     "CSS-pixel vs. physical-pixel bounds scaling".
   - Switching content always stops whatever was playing before, embedded or
     not, same player or a different one — "Switching content replaces the
     previous session (kill-switch)".
   - The transport bar no longer disappears on its own — "Pinned transport
     bar (no more auto-hide)".

## How the pixelation/artifact bug was actually fixed

The short version, in plain terms: it was never an interlacing problem, even
though the first fix attempt (forcing VLC's deinterlace filter) looked like
it might be addressing the right thing. The real cause was that VLC tries to
use the graphics card to decode and render video by default, and that
GPU-accelerated path breaks specifically when VLC's video is redirected
("reparented") into a window owned by another app — which is exactly what
Embedded VLC does. Once that GPU path failed, VLC silently fell back to a
broken render that happened to *look* like interlacing combing, without ever
surfacing an error in the UI.

This was only provable once the new `~/.iptvnator/logs/vlc.log` file existed
to check — it showed VLC's own error lines (graphics-driver failures, "video
output creation failed") happening at exactly the moment the bad video
appeared. The fix was to tell VLC to skip the graphics card entirely for
embedded playback and use a plain, software-only rendering path instead
(`--vout=xcb_x11 --avcodec-hw=none`) — modern CPUs handle the extra decode
work without any noticeable cost. This only applies when Embedded VLC is
active; a normal, separate VLC window is untouched and keeps using GPU
acceleration as before. Full technical detail: "Video output / hardware
decode" below.

## Reconnect / repeat-on-drop fix

**Problem**: live IPTV streams occasionally drop mid-connection. VLC treated a
dropped socket as end-of-file and simply stopped, with no recovery.

**Change**: `apps/electron-backend/src/app/events/vlc-session.service.ts`

- Every VLC spawn now gets `--http-reconnect` (retries the connection at the
  access layer on a dropped socket) and `--network-caching=3000` (larger
  buffer gives brief drops more room to recover). Both flags were verified
  against the installed VLC via `vlc --longhelp --advanced` rather than
  assumed.
- `--repeat` (`-R`, "repeat current item on EOF") is added **only** when the
  request has no `contentInfo` — i.e. only for live channels.
  `PlayerContentInfo.contentType` is `'vod' | 'episode'` only, so live
  channels never populate it; this is the same signal the existing position-
  polling code already uses to distinguish live from VOD.

**Why `--repeat` is gated, not global**: applying it unconditionally would
make VOD movies/episodes loop forever after finishing. This app has a global
`VLC_REUSE_INSTANCE` setting (not scoped by content type) that can hand a
different piece of content to an *already-running* VLC process over its RC
(remote-control) interface — so a live-spawned, now-repeating instance could
later be reused to play a movie.

**Fix for the reuse path**: `buildVlcEnqueueCommands()` now takes an `isLive`
flag and prepends a `repeat on` / `repeat off` RC command before `clear` /
`add` on every reuse, so a running instance's repeat state always matches
whatever is currently loaded. Confirmed `repeat [on|off]` is a real VLC RC
command by spinning up a headless VLC (`-I dummy --extraintf=rc`) and reading
its `help` output over the RC socket — the same channel
`sendVlcRcCommand`/`getVlcCommandResponse` already use for position polling.

**Tests**: updated/added in `vlc-session.service.spec.ts`,
`vlc-session.service.lifecycle.spec.ts`, and `player.events.spec.ts` (43
tests, all passing), including a case asserting `--repeat` is omitted when
`contentInfo` is present (the regression the gating prevents).

## Mid-playback stall recovery

**Problem**: VLC would occasionally freeze mid-episode (frame stuck, position
not advancing) while still reporting `state playing` over RC and with its
HTTP connection still open. `--http-reconnect` never fires here — it only
handles an actual dropped socket, not a stall with an open-but-stuck
connection — so playback stayed frozen forever until the user manually
stopped and restarted it. Reported as recurring across a few series/episode
items; reproduced independently of the Embedded VLC work in this same
session.

**Fix**: `apps/electron-backend/src/app/events/vlc-session.service.ts`'s
existing 2s position-polling loop (`startVlcPositionPolling`) now tracks
whether the polled position is actually advancing. Only VOD/episode content
polls position at all (`PlayerContentInfo` is required to start polling, and
live channels never populate it), which happens to match the reported scope
exactly.

`recoverFromVlcStall()` escalates over two RC `seek` nudges once a stall is
confirmed (checks `status` first — a genuinely paused VLC also shows an
unchanged position and must not be disturbed):

1. ~6s of no progress (3 polls): seek backward 2s, into data VLC has already
   buffered — doesn't depend on the network recovering, so it's the
   lowest-risk first attempt.
2. ~12s of no progress if that didn't help (3 more polls): seek forward 5s,
   past whatever's stuck.
3. ~18s of no progress if that also didn't help: give up on auto-recovery
   (traced for diagnostics) rather than seeking forever against what's
   likely a genuinely dead connection.

Position advancing again at any point resets the stall counters, so a later
stall gets the same two-stage treatment from scratch.

**Tests**: `vlc-session.service.stall-recovery.spec.ts` — a scriptable RC
socket mock (distinguishes `status`/`seek` responses, unlike the fixed-ack
mock the other VLC spec files use) drives `recoverFromVlcStall()` directly
through each threshold, the paused-VLC no-op case, and the backward-nudge
clamp near stream start.

## Embedded VLC

VLC's video can now render inside the app window instead of always opening
its own separate window. Selected via a new `VideoPlayer.EmbeddedVlc` setting
(`Settings > Playback`, labelled "Embedded VLC (Experimental)"), available
only on Linux under X11/Xwayland with `vlc` on PATH and outside a Flatpak
sandbox.

**Mechanism**: same class of trick as Embedded MPV's Linux path, but far
smaller in scope. VLC has an officially documented flag,
`--drawable-xid=<XID>`, that reparents its video output into a given X11
window — the equivalent of mpv's `--wid`. Unlike Embedded MPV, this does
**not** extend the shared, multi-platform `embedded_mpv` native addon (real
risk of regressing the working MPV path, and a much bigger lift than
needed). Instead it's a small, fully separate feature built on the pure-JS
`x11` npm package (`node-x11`, implements the X11 protocol directly — no
native compilation).

**Backend** (`apps/electron-backend/src/app/`):

- `services/embedded-vlc-x11-host.service.ts` — owns the one X11 connection;
  `createChildWindow(parentXid, bounds)`, `setBounds(wid, bounds)`,
  `destroyWindow(wid)`, `isAvailable()`.
- `services/embedded-vlc-window-handle.util.ts` — parses the X11 XID out of
  Electron's native window handle `Buffer`
  (`App.mainWindow.getNativeWindowHandle()`), mirroring the parsing pattern
  in `embedded-mpv-native.service.ts`'s `isInvalidLinuxWaylandWindowHandle()`
  as a small local copy rather than a shared export (that file is a
  sensitive, already-oversized baselined file).
- `services/embedded-vlc-support.util.ts` — `getEmbeddedVlcSupport()`
  capability probe: Linux only, rejects native Wayland without
  `--ozone-platform=x11`, rejects Flatpak (sandboxed, no host X11 socket),
  checks `vlc --version` on PATH, and confirms a live X11 connection.
- `events/embedded-vlc-session.ts` — the embedding lifecycle: tracks the
  single currently-active child window (module-level singleton, matching
  `vlc-session.service.ts`'s own `vlcProcess`/`vlcRcPort` singleton style —
  only one embedded VLC video can be on screen at a time, so there's no
  need for Embedded MPV's per-session-id design), `prepareEmbeddedVlcWindow()`
  (creates the child window, destroying any previous one), and
  `setEmbeddedVlcBounds()`.
- `events/vlc-session.service.ts` — `openVlcPlayer()` takes a new
  `embedded?: boolean` request field. When set, it calls
  `prepareEmbeddedVlcWindow()` **before** building spawn args (regardless of
  RC port/reuse — embedding doesn't depend on the RC interface) and, on
  success, adds `--drawable-xid=<wid>`, `--intf=dummy` (suppresses VLC's own
  Qt chrome — otherwise a second, blank window would still pop up since the
  video went elsewhere), and `--vout=xcb_x11 --avcodec-hw=none`
  (see "Video output / hardware decode" below), and marks the session
  `embedded: true` via `externalPlayerSessions.updateSession()`. Window
  creation failure falls
  back to a normal, non-embedded VLC window rather than failing playback.
  The window is destroyed in every terminal path that already existed for
  process cleanup: the session closer, non-retry `exit`, and non-retry
  `error` handlers, plus `killStoredVlcProcess()`. A code-1 retry-triggering
  exit does **not** destroy the window, since the retry reuses it.
  VLC's existing RC-based control logic (position polling, seek, headers,
  instance reuse, `repeat on/off`) needed no changes beyond what "Transport
  controls" below adds.
- IPC: `EMBEDDED_VLC_SUPPORT` (support probe), `EMBEDDED_VLC_SET_BOUNDS`,
  `EMBEDDED_VLC_TOGGLE_PAUSE`, and `EMBEDDED_VLC_SEEK` (the latter three take
  no sessionId — each applies to whichever embedded window/RC port is
  currently active) added to `ipc-commands.ts`, registered in
  `player.events.ts`, exposed on `window.electron` via `main.preload.ts` and
  the `ElectronBridgeApi` contract. `OPEN_VLC_PLAYER`/`openInVlc` gained a
  trailing `embedded?` argument. `ExternalPlayerSession` gained an
  `embedded?: boolean` field.

**Video output / hardware decode** (superseded an earlier, wrong
"deinterlacing" diagnosis — corrected here rather than left stale): real
Xtream content showed persistent comb/ghosting-like artifacts once embedded
that were absent in a normal (non-embedded) VLC window. Initially forced
`--deinterlace=1 --deinterlace-mode=yadif`, which visually looked plausible
but was the wrong fix — the actual cause, found in
`~/.iptvnator/logs/vlc.log` (see "Diagnostic logging" below) once it
existed to check:

```
access stream error: HTTP 500 error
glconv_vaapi_x11 gl error: vaDeriveImage: operation failed
main video output error: video output creation failed
main decoder error: failed to create video output
glconv_vdpau gl error: glVDPAUInitNV failed: 0x502
```

`--drawable-xid` is registered under VLC's plain X11/XCB video output
module (`xcb_window`), but doesn't itself constrain vout *selection* —
VLC's default `-V any` auto-selection still tries the modern
GL-accelerated path first (VA-API, then VDPAU on this NVIDIA machine), and
that path's GPU-interop fails when rendering into a reparented/embedded
window. VLC then falls back to a broken render, which is what actually
produced the artifacts. Fixed by forcing `--vout=xcb_x11 --avcodec-hw=none`
whenever embedding is active — skips every GPU-interop code path that's
failing (plain X11 output, software decode); CPU decode cost is a
non-issue on any modern desktop. Left untouched for plain external VLC,
which never goes through the reparented-window vout path and doesn't hit
this. The `HTTP 500` line above is a separate, transient server-side
hiccup already covered by `--http-reconnect`.

**Transport controls**: a VLC window reparented into another app's window
does not receive VLC's own keyboard/mouse hotkeys (confirmed: no seek/pause
response from clicking or using arrow keys on the embedded video). Fixed
with app-owned RC-backed controls rather than trying to route input to the
foreign window:

- `events/vlc-session.service.ts` tracks `activeEmbeddedVlcRcPort` (a
  module-level singleton, same rationale as the child-window tracking —
  deliberately separate from `vlcRcPort`, which only tracks a
  reuse-eligible process, since embedding can be active without reuse
  enabled), set wherever an embedded session's RC port becomes known (fresh
  spawn, or a reuse hand-off onto an already-embedded process) and cleared
  everywhere the child window is destroyed. `toggleEmbeddedVlcPause()` and
  `seekEmbeddedVlc(seconds)` send RC `pause`/`seek <n>` to that port,
  no-op when nothing is embedded.
- `getVlcPlaybackSnapshot()` now also queries `status` on every poll (a
  third RC round-trip every 2s; local loopback TCP, negligible cost) so the
  transport bar's play/pause icon reflects VLC's real state.
  `ExternalPlaybackSnapshot`/`PlaybackPositionData` gained an optional
  `paused` field carried through `sendPlaybackPositionUpdate()`'s existing
  `playback-position-update` push — VLC-only, MPV doesn't populate it.
- Scope: only wired up for VOD/episode content, which is exactly what
  already triggers position polling (`PlayerContentInfo` is required to
  start it, and live channels never populate it) — live streams correctly
  get no seek bar.
- `EmbeddedVlcViewportComponent` renders the bar in a **sibling DOM strip
  below the video**, not an overlay on top of it: X11 doesn't know about
  CSS z-index, so a reparented child window paints independently of
  Chromium's compositor and would simply cover a DOM overlay regardless of
  z-index. The video's measured bounds (what gets reported to
  `setEmbeddedVlcBounds`) come from `.embedded-vlc-viewport__stage`
  specifically, which a CSS flex column keeps sized to exclude the controls
  strip — mirroring how Embedded MPV's native-view dock is laid out.
  Position is polled every ~2s; a 1s local ticker interpolates between real
  updates so the bar visibly steps every second instead of every two.
  Scrubbing uses a native `<input type="range">` (built-in drag/click/
  keyboard support) — `input` events update a local preview signal only,
  `change` (on release) commits the seek.

**Renderer**:

- `EmbeddedVlcViewportComponent` (`libs/ui/components/src/lib/embedded-vlc-viewport/`)
  renders no video pixels itself — just an empty `<div>` whose bounds the
  main process positions the child X11 window against. A `ResizeObserver` +
  `requestAnimationFrame`-debounced `window.electron.setEmbeddedVlcBounds()`
  call keeps them in sync, the same pattern
  `embedded-mpv-session-controller.ts` uses for Embedded MPV's viewport.
- Mounted globally (not per-route) in `workspace-shell.component.html`,
  absolutely positioned inside `.workspace-content` — the routed-content grid
  cell only, never the sidebar/header — whenever
  `WorkspaceShellFacade.embeddedVlcSession()` is non-null (the active
  `ExternalPlayerSession` has `player: 'vlc'` and `embedded: true`). This
  reuses the existing global "now playing" plumbing
  (`ExternalPlaybackService`/`app-external-playback-dock`) for title/status/
  close, rather than integrating into `WebPlayerViewComponent`'s inline
  web-player application system (deliberately out of scope — that system has
  extensive ownership-token/diagnostic-recovery invariants built for
  HTML5/VideoJS/ArtPlayer/Embedded MPV that embedded VLC, an external-process
  variant, does not need).
- `PlayerService.openResolvedPlayback()` treats `VideoPlayer.EmbeddedVlc` as
  an external VLC launch with `embedded: true`, skipping the "opens outside
  the app" info dialog (`openExternalPlayback(playback, 'vlc', true)`).
  `libs/m3u-state/src/lib/effects.ts` (the M3U module's separate,
  parallel external-player launch path) got the same treatment for both the
  auto-launch-on-channel-select and archived/catch-up playback flows.
  `VideoPlayerComponent.isExternalPlayer()` (M3U player page) and
  `SettingsStore.isEmbeddedPlayer()`/`PlayerService.isEmbeddedPlayer()`
  treat `EmbeddedVlc` like plain `VLC` — external, not part of the inline
  web-player family — so the M3U page's own `.video-player` div is skipped
  the same way it already is for MPV/VLC.
- Settings: `SettingsEmbeddedVlcFacade` (mirrors
  `SettingsEmbeddedMpvFacade`) probes `getEmbeddedVlcSupport()`;
  `buildSettingsPlayerOptions()` only offers `VideoPlayer.EmbeddedVlc` when
  both `supportsManagedExternalPlayers` and the X11 capability probe are
  true. The VLC path/custom-arguments/reuse-instance settings
  (`vlcPlayerPath`/`vlcPlayerArguments`/`vlcReuseInstance`) show for
  `EmbeddedVlc` too — same launch context as plain VLC.
  `SettingsStore.sanitizeEmbeddedVlcSelection()` reverts a stored
  `Settings.player === EmbeddedVlc` back to the default player on load if
  the current environment turns out not to support it (e.g. settings synced
  from a Linux machine, opened on Windows).
- Command palette: `WorkspacePlayerCommandsContributor` registers a
  `switch-player-embedded-vlc` command, hidden until
  `ensureEmbeddedVlcSupportLoaded()` resolves `supported: true` (mirrors the
  embedded-MPV command's lazy support check).

**Scope limits, deliberate**: Linux X11/Xwayland only (no native Wayland, no
macOS/Windows); one embedded VLC video on screen at a time (no per-session
multiplicity — matches how the "now playing" dock already models a single
active external session). VLC's own vout never receives mouse/keyboard input
once reparented (see "Transport controls" above for why and how that's
covered instead); the existing dock's close button covers session teardown.

**Route-aware collapse (not full teardown)**: the viewport is mounted
globally, so without further work it stayed full-size and visually on top of
whatever route the user navigated to next (e.g. sidebar → Series) — VLC's
X11 child window has no notion of an Angular route change happening
underneath it, and being a real, separate OS window it also ignores CSS
`z-index`/`display` on anything painted "above" it in DOM order (see
"Transport controls" above for the same constraint). Chosen behavior (user
confirmed): match how plain external VLC/MPV already behave here — browse
layout stays, a small "now playing" dock is what's visible elsewhere, and
the full-size view returns only on navigating back to exactly the route
playback started from.

- `WorkspaceShellFacade` (`services/workspace-shell.facade.ts`) tracks
  `embeddedVlcOriginRoute` (a signal holding the URL captured when the
  current embedded VLC session first appears) via a constructor `effect()`
  keyed off session **id** (`lastEmbeddedVlcOriginSessionId`) — a
  position-poll-driven session object update (same id, new object, e.g. a
  `paused`/position refresh) must not re-anchor the origin, only a
  genuinely different session (a new id, e.g. the next episode) does. The
  computed `isEmbeddedVlcOnOriginRoute` compares that captured URL against
  `currentUrl` (the shell's existing router-derived signal) on every route
  change.
- `workspace-shell.component.html` adds
  `[class.workspace-embedded-vlc--collapsed]="!facade.isEmbeddedVlcOnOriginRoute()"`
  next to the existing `app-embedded-vlc-viewport` binding;
  `workspace-shell.component.scss` maps that class to `display: none`. This
  deliberately reuses the *existing* bounds-sync plumbing rather than adding
  a new "hide the native window" IPC path: per the `ResizeObserver` spec,
  toggling an ancestor to `display: none` reports a `0×0` content box, which
  `EmbeddedVlcViewportComponent`'s existing observer already turns into a
  `setEmbeddedVlcBounds()` call that shrinks the X11 child window to
  nothing. The RC connection, position polling, and audio keep running the
  whole time — only the picture (and its transport bar, which lives in the
  same component) disappears; navigating back restores real bounds through
  the same path.
- Test: `workspace-shell.facade.spec.ts` — `isEmbeddedVlcOnOriginRoute`
  tracks the route active when a session starts, un-collapses on returning
  to that exact route, and re-anchors only on a genuine session-identity
  change, not a same-id data refresh. Angular's `effect()` is scheduled, not
  synchronous, in a bare-service `TestBed.inject()` context (no
  `createComponent`), so these tests flush it with `TestBed.flushEffects()`
  (`appRef.tick()`) after each signal write that should trigger it — a
  local double-microtask `await Promise.resolve()` helper does **not**
  drive Angular's effect scheduler and silently leaves the effect
  unrun, matching the pattern already used elsewhere in the same spec file.

**CSS-pixel vs. physical-pixel bounds scaling**: `embedded-vlc-session.ts`
positioned the X11 child window using the renderer's bounds report
unmodified. `getBoundingClientRect()` reports CSS pixels, but
`XMoveResizeWindow`/`CreateWindow` expect physical pixels — at page zoom or
a display scale factor ≠ 100% (identical bug class to Embedded MPV's own
`toNativeViewBounds` fix, see `docs/architecture/embedded-mpv-native.md`)
the video landed at the wrong size and position. Fixed by reusing
`toNativeViewBounds()` from `services/embedded-mpv-bounds.util.ts` directly
— both files live in the same Nx project (`electron-backend`), so this is
an ordinary same-project import, not a cross-boundary one, and the bounds
shape (`{x,y,width,height}`) is identical. `scaleEmbeddedVlcBounds()` wraps
both `prepareEmbeddedVlcWindow()`'s placeholder bounds and every real
`setEmbeddedVlcBounds()` report, reading the main window's zoom factor
(`webContents.getZoomFactor()`) and the display's scale factor
(`screen.getDisplayMatching(...)`), each independently defensive (`try`/
`catch` → `1`) since a destroyed/missing main window must never throw out
of the bounds path. Test: `embedded-vlc-session.spec.ts` covers both the
placeholder-bounds and real-bounds-report scaling paths against a
zoomFactor/displayScaleFactor combination.

**Switching content replaces the previous session (kill-switch)**: starting
new playback while an old session was still alive (embedded or not) left the
old VLC/MPV process running headless with no reachable close handle — the
"now playing" dock immediately points at the NEW session the instant
`beginSession()` runs, so nothing could ever close the old one again short of
quitting the app. Invisible for plain external VLC/MPV (the orphaned process
still opens its own OS window a user can alt-tab to and close manually);
acutely visible for Embedded VLC, which spawns with `--intf=dummy` and has no
window of its own to find. Root cause:
`ExternalPlayerSessionRegistry.beginSession()` (shared by both
`openVlcPlayer()` and `openMpvPlayer()`, `external-player-session-registry.ts`)
reassigns `activeSessionId` to the new session unconditionally — nothing ever
closed whatever session was active before it. Fixed with
`ExternalPlayerSessionRegistry.closeSessionIfLive(id)`: both `openVlcPlayer()`
and `openMpvPlayer()` capture `getActiveSessionId()` **before** calling
`beginSession()` (which is what overwrites it), then call
`closeSessionIfLive()` with that captured id — but only once they've
determined a brand-new process is actually about to be spawned, i.e. *after*
each function's own instance-reuse branch has been tried and skipped or has
failed. This ordering matters: the reuse branch (existing behavior,
unchanged) keeps a single VLC/MPV process alive across a content switch by
sending it fresh RC/IPC commands rather than killing and respawning — closing
the previous session unconditionally at the top of the function, before
knowing whether reuse will happen, would run that previous session's
process-killing closer and kill the very process about to be reused.
Deliberately covers cross-player switches too (VLC → MPV or vice versa) since
both share one `externalPlayerSessions` registry instance. Guarded on the
captured id being non-null before awaiting (rather than always awaiting) so
the common first-ever-launch case has no extra microtask hop ahead of the
spawn's own event listeners being attached.

**Pinned transport bar (no more auto-hide)**: the embedded transport bar
(`EmbeddedVlcViewportComponent`) intermittently disappeared mid-playback with
no way to bring it back, unrelated to mouse position. Root cause: VLC's RC
`status` poll can independently miss just the `get_length` half of a 2s poll
round-trip (`getVlcPlaybackSnapshot()` in `vlc-session.service.ts` already
tolerates this — it reports `durationSeconds: null` for that one poll while
`positionSeconds` keeps updating fine), and the component overwrote its
`durationSeconds` signal with that transient `null` on every push. Since
`hasProgress()` (and therefore the `@if` gating the whole controls block in
the template) is derived from `durationSeconds() > 0`, one bad poll blanked
the bar. Fixed by only ever overwriting `durationSeconds` with a *positive*
incoming value — the last known-good duration is retained across a bad poll,
so once shown the bar stays shown (and its scrub max / formatted duration
stay stable) for the life of the session. Position and pause state keep
updating unconditionally, since the backend only omits an entire snapshot
when position itself fails to parse. While in there, also fixed a related
latent bug: the same component instance persists across a content switch (an
`@if` block only destroys/recreates on a truthy/falsy transition, not merely
a changed bound value), so the position-update effect now resets
`positionSeconds`/`durationSeconds`/`paused` to their defaults whenever
`session().id` changes, preventing the previous session's stale progress
from flashing in the new session's first render.

**Tests**: `embedded-vlc-x11-host.service.spec.ts`,
`embedded-vlc-window-handle.util.spec.ts`, `embedded-vlc-support.util.spec.ts`,
`embedded-vlc-session.spec.ts` (backend units), new cases in
`vlc-session.service.spec.ts` / `.lifecycle.spec.ts` / `player.events.spec.ts`
(spawn args, session `embedded` field, window cleanup on close/exit/error,
video output/decode flags), `vlc-session.service.embedded-transport.spec.ts`
(pause/seek routing to the active embedded RC port, including the
non-embedded no-op case), `external-player-session-registry.spec.ts`
(`closeSessionIfLive` live/no-op cases),
`vlc-session.service.lifecycle.spec.ts` ("switching content replaces the
previous session": kills the previous non-reused process + destroys its
embedded window, does not kill a process about to be reused),
`mpv-session.service.spec.ts` ("switching players closes the previous
session": cross-player VLC↔MPV kill-switch coverage),
`embedded-vlc-viewport.component.spec.ts` (transport bar rendering/
interpolation/scrub, pinning against a transient null-duration poll,
state reset on session id change, in addition to the bounds-sync coverage
from the base feature), `rotating-file-log.service.spec.ts` /
`app-log.service.spec.ts` (logging), `path-utils.spec.ts` (logs directory),
and renderer-side coverage in `player.service.spec.ts`,
`settings-options.spec.ts`, `settings-playback-section.component.spec.ts`,
`settings-store.service.spec.ts`, `effects.spec.ts` (m3u-state),
`workspace-shell.facade.spec.ts`, and
`workspace-player-commands.contributor.spec.ts`.

**ffplay was considered and rejected** as an alternative to VLC: for raw
decode/demux of Xtream's odder stream profiles the two are close (VLC wraps
`libavcodec`/`libavformat` for most codecs, same libraries ffplay uses
directly), but ffplay has no remote-control interface at all — no
position/seek/pause query without hacky stderr-parsing and synthetic
keypresses — and no reliable, documented embedding flag (the unofficial
`SDL_WINDOWID` trick is inconsistent across SDL2 backends/versions). VLC keeps
the app's existing resume/seek/header handling fully working and uses a
first-class embedding mechanism instead.

## Diagnostic logging

Added while chasing the stall reports above — up to that point the app had
no persistent log; `debug-trace.ts`'s `trace()` only ever wrote to
`console.log`, gated behind opt-in `IPTVNATOR_TRACE_*` env vars that require
launching from a terminal to see, which a desktop-icon launch never gets.

- `apps/electron-backend/src/app/services/rotating-file-log.service.ts` —
  `RotatingFileLogger`: minimal append-only file writer, single-backup
  rotation past a 5 MB soft cap, no external logging dependency. Every
  filesystem operation is best-effort (a logger must never be the reason
  the app crashes) — including an explicit no-op `error` listener on the
  underlying `WriteStream`, since an unhandled `error` event on a Node
  stream is an uncaught exception (a missing log directory or full disk
  must not crash the app). `close()` returns a `Promise<void>` that
  resolves once buffered writes are actually flushed (`stream.end(cb)`),
  which matters for tests that write-then-immediately-read.
- `apps/electron-backend/src/app/services/app-log.service.ts` —
  `getAppLogger()`/`getVlcLogger()` return singleton loggers for
  `~/.iptvnator/logs/iptvnator.log` and `~/.iptvnator/logs/vlc.log`
  (`getIptvnatorLogsDirectory()`, added to the shared
  `libs/shared/database/src/lib/path-utils.ts` alongside the existing
  database-path helpers — same E2E-override-aware data root, same
  ensure-directory-exists behavior). `installConsoleFileLogging()` tees
  `console.log`/`warn`/`error` to the app log — installed once, first thing,
  in `main.ts`'s startup path, so every already-existing `console.*` call
  throughout the backend (including VLC's own stderr passthrough) is
  captured automatically with no per-call-site changes.
- `vlc-session.service.ts`: VLC's stdout/stderr are now **always** piped
  (previously `stdio: 'ignore'` unless the process was tracked for reuse —
  every spawn is piped now, tracked or not) and written to `vlc.log`,
  alongside spawn/exit lines and the stall-recovery nudge log lines from
  the "Mid-playback stall recovery" section above.
- Test isolation: `getIptvnatorLogsDirectory()` (like the rest of
  `path-utils.ts`) respects the `IPTVNATOR_E2E_DATA_DIR_ENV` override, but
  the VLC spec files don't set it — they mock
  `apps/electron-backend/src/app/services/app-log.service.ts` entirely
  (`jest.mock('../services/app-log.service', ...)`) so unit tests never
  touch the real filesystem or the developer's actual `~/.iptvnator/logs`.

## Build & install verification (for reference)

- Packaged as a pacman package via `nx run electron-backend:make`, scoped to
  the `pacman` Linux target only (`deb`/`rpm`/`AppImage`/`Snap`/`Flatpak`
  skipped for local builds — Flatpak specifically requires an isolated
  packaging pass per this repo's own `afterPack` rules and can't be built in
  the same run as the other formats).
- Installed at `/opt/IPTVnator`. Verified it's a complete build, not a
  partial one: desktop entry + MIME registration present
  (`pacman -Ql iptvnator`), `app.asar` contains 14,924 entries including
  `electron-backend/main.js`, native addons (`better-sqlite3`,
  `embedded_mpv.node`) correctly unpacked outside the asar, all three workers
  present, and the packaged binary launches multiple Electron
  main/zygote/renderer processes with an empty error log.
- Reinstalling after a rebuild: `sudo pacman -U
  dist/executables/iptvnator-0.23.0-linux-x64.pacman`. Same package name and
  version, so pacman overwrites in place — no uninstall needed.

## Appendix: Wayland vs. X11, and why window embedding needs XWayland

Background knowledge for anyone hitting a *new* embedding-related issue later
— captured here because it directly explains the constraints Embedded
VLC/Embedded MPV's `native-view` engine operate under, not because anything
below needs to change for this app to work.

**What the two actually are**: both are display-server protocols — the layer
between the GPU/kernel and every graphical app that draws windows, composites
them, and delivers input. X11 (1987) hands raw drawing primitives to clients
and lets a separate compositor stitch windows together after the fact, with
essentially no isolation between clients: any X11 client can reference any
other client's window by its numeric ID (an XID), draw into it, read its
pixels, or inject input into it. Wayland (design work from ~2008 onward)
folds the compositor and the display server into one: a client can only ever
submit buffers into surfaces *it* created, and there is no protocol message
that means "let a different process draw into my surface." That isolation is
the deliberate point of Wayland — a reaction against X11 enabling
screenshot-without-permission, system-wide keylogging, and window/clickjack
spoofing by design.

**Why that breaks `--wid`/`--drawable-xid`-style embedding**: both engines
work by creating a window, obtaining its raw XID, and handing that plain
integer to an external player process (`mpv --wid=<id>`, `vlc
--drawable-xid=<id>`), which then connects to the *same X server* and draws
directly into it. That only works because X11's window namespace is global
and shared across clients. Wayland has no equivalent: surfaces are private
handles scoped to a single client↔compositor connection, so there is no XID
to hand out in the first place. Narrower Wayland protocols exist for related
but different needs — `xdg-foreign` (opaque token for stacking a dialog
above another app's window, not for drawing into it), screen-capture portals
(read-only, consent-gated pixel copies for screen sharing), `wl_subsurface`
(composing surfaces within one client's own tree only) — none of them amount
to "arbitrary process draws into my window." That's why `native-view`-style
embedding requires XWayland (Wayland's X11 compatibility shim) rather than
running under native Wayland, and why plain X11-window GPU-interop paths
(VA-API/VDPAU-over-GLX) are more fragile going through that shim than native
X11 — an extra translation layer sits between the app and the real (Wayland)
compositor.

**The Wayland-native alternative, and why it exists for mpv but not VLC
here**: the actual fix for the underlying limitation isn't a Wayland trick —
it's not sharing a window at all. Render off-screen into a buffer, then hand
that buffer back to the host app to paint itself (a texture/canvas), which
needs no cross-process window access whatsoever. That's exactly what this
app's `frame-copy` Embedded MPV engine does (separate native helper binary
linking `libmpv`, rendering through EGL, publishing frames over shared
memory to a Chromium-owned canvas) — see `docs/architecture/embedded-mpv-native.md`.
It works on native Wayland because there's no foreign-window step for
Wayland's isolation model to object to. VLC is not technically incapable of
the same approach — `libvlc` has an equivalent callback-based video API
(`libvlc_video_set_callbacks`) a future engine could build on — it simply
hasn't been built in this app: Embedded VLC was deliberately scoped to the
simpler `--drawable-xid` process-spawn approach to avoid the much larger
engineering lift frame-copy required, real risk of regressing the working
mpv path, for what shipped as an experimental feature. A VLC frame-copy
engine is a plausible future project, not a dead end, if native Wayland
support for Embedded VLC is ever wanted.

## Appendix: diagnosing similar GPU-decode/render artifacts outside IPTVnator

If a similar comb/ghosting-style visual artifact shows up somewhere that has
**nothing to do with window embedding** — e.g. plain, standalone VLC playing
a local MP4 file, no IPTVnator involved — it is a *different* bug from the
one fixed above (that one was specifically about GPU-interop failing once
video got reparented into a foreign window; a standalone player's own window
was never reparented into anything). It points at a more general
hardware-decode/render problem on the system rather than anything IPTVnator
did or does.

**"Turn off hardware decode" and "turn on software decode" are the same
setting**, not two different fixes — VLC's `Hardware-accelerated decoding`
option (Tools → Preferences → Input / Codecs, or `--avcodec-hw=none` on the
command line) is a single toggle between using the GPU's decode block or
`libavcodec`'s software decoder.

Recommended diagnostic order, cheapest/most-isolating first:

1. **Disable hardware decoding** (`Disable` in that dropdown, or
   `--avcodec-hw=none`) and replay the same file. If the artifact disappears,
   that confirms a GPU decode/driver-side issue on this system, not a VLC
   bug in general — mirrors exactly how this session's embedded-VLC fix was
   diagnosed and confirmed.
2. **Independently test with deinterlacing forced off** (Video menu →
   Deinterlace → Off), separately from step 1. Local MP4 files are
   virtually always progressive-scan, so if forcing deinterlace off alone
   fixes it, VLC's *automatic* deinterlace detection is misfiring on
   progressive content — a different bug from a decode-path failure, with a
   different fix (leave hardware decode on, just stop auto-deinterlacing).
3. If disabling hardware decode is what fixes it: on this machine, NVIDIA's
   VA-API support comes through the community `nvidia-vaapi-driver` package
   (`libva-nvidia-driver`, confirmed installed via `pacman -Q`) rather than a
   first-party VA-API implementation — NVIDIA GPUs have no native VA-API
   driver on Linux, only VDPAU (older/legacy) plus this shim for VA-API.
   VLC's hardware-decode dropdown can target VDPAU and VA-API separately, not
   just on/off — worth trying both explicitly, since one can work while the
   other doesn't.
4. The RTX 5060 Ti is a very new (Blackwell-generation, 2025) GPU. Brand-new
   GPU architectures routinely have rough edges in community driver shims
   like `nvidia-vaapi-driver` shortly after launch, before upstream support
   matures — worth checking for package updates or known upstream issues
   specific to Blackwell if this recurs.
5. `vainfo` (from the `libva-utils` package — not installed as of this
   check) reports exactly which codec/profile combinations the active VA-API
   driver claims to support, useful for narrowing whether the failure is
   codec-specific (e.g. HEVC/AV1 vs. H.264).

This system's GPU/driver stack was otherwise confirmed healthy at the time
of this investigation (2026-08-08): NVIDIA driver 610.57.04 (open kernel
modules) loaded cleanly, `nvidia-smi` reports no Xid/ECC errors, OpenGL
direct rendering and Vulkan both enumerate the RTX 5060 Ti correctly, normal
idle thermals/power draw, and no NVIDIA-related errors in `journalctl` for
the current boot. The desktop session is KDE Plasma on native Wayland
(`kwin_wayland`); IPTVnator itself runs under XWayland only because of the
embedding constraint explained in the appendix above — that does not affect
anything else on the system, including standalone VLC.
