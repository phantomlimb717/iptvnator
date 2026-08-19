import { spawn } from 'child_process';
import { AddressInfo, createServer } from 'net';
import { PlayerContentInfo } from '@iptvnator/shared/interfaces';
import { getVlcLogger } from '../services/app-log.service';
import {
    VLC_PLAYER_ARGUMENTS,
    VLC_PLAYER_PATH,
    VLC_REUSE_INSTANCE,
    store,
} from '../services/store.service';
import {
    destroyActiveEmbeddedVlcWindow,
    destroyEmbeddedVlcWindow,
    isEmbeddedVlcWindowActive,
    prepareEmbeddedVlcWindow,
} from './embedded-vlc-session';
import {
    buildExternalPlayerSpawnSpec,
    buildPlayerArgsWithCustomArguments,
    getDefaultVlcPath,
    isRunningInFlatpak,
    normalizeCustomPlayerPath,
    parseExternalPlayerArguments,
    PlayerPathOptions,
    resolveExternalPlayerLaunchContext,
    shouldReuseVlcInstance,
} from './external-player-launch-context';
import { resolveEffectiveExternalPlaybackRequest } from './external-player-playback-request';
import {
    buildPlayerStartError,
    ExternalPlaybackSnapshot,
    externalPlayerSessions,
    maskUrlForLogs,
    sendPlaybackPositionUpdate,
    sendPlayerErrorNotification,
    traceExternalPlayer,
} from './external-player-runtime';
import { externalPlayerProcessTeardownGate } from './external-player-process';
import {
    getVlcPlaybackSnapshot,
    getVlcPlaybackState,
    sendVlcRcCommand,
} from './vlc-rc';
export {
    buildVlcEnqueueCommands,
    parseVlcRcNumericResponse,
    parseVlcRcPlaybackState,
} from './vlc-rc';
export { setEmbeddedVlcBounds } from './embedded-vlc-session';
import {
    VlcReusableProcess,
    VlcReuseAttemptState,
} from './vlc-reusable-process';

export interface OpenVlcPlayerRequest {
    url: string;
    title: string;
    thumbnail?: string;
    userAgent?: string;
    referer?: string;
    origin?: string;
    contentInfo?: PlayerContentInfo;
    startTime?: number;
    headers?: Record<string, string>;
    /** Render VLC's video inside the app window via `--drawable-xid`. */
    embedded?: boolean;
}

const reusableVlcProcess = new VlcReusableProcess();
let vlcPollingInterval: NodeJS.Timeout | null = null;
/**
 * RC port for the currently embedded VLC session's transport controls
 * (play/pause/seek from the viewport's own UI, since VLC's own hotkeys
 * don't reach a window reparented into another app). Deliberately separate
 * from the reuse-eligible process's port — embedding can be active without
 * reuse enabled.
 */
let activeEmbeddedVlcRcPort: number | null = null;

/** No-op when no embedded VLC session is active. */
export async function toggleEmbeddedVlcPause(): Promise<void> {
    if (activeEmbeddedVlcRcPort === null) {
        return;
    }
    await sendVlcRcCommand(activeEmbeddedVlcRcPort, 'pause').catch(
        () => undefined
    );
}

/** No-op when no embedded VLC session is active. */
export async function seekEmbeddedVlc(seconds: number): Promise<void> {
    if (activeEmbeddedVlcRcPort === null) {
        return;
    }
    const target = Math.max(0, Math.floor(seconds));
    await sendVlcRcCommand(activeEmbeddedVlcRcPort, `seek ${target}`).catch(
        () => undefined
    );
}

function getVlcPath(options: PlayerPathOptions = {}): string {
    return (
        normalizeCustomPlayerPath(store.get(VLC_PLAYER_PATH)) ??
        getDefaultVlcPath(options)
    );
}

function stopVlcPositionPolling(): void {
    if (vlcPollingInterval) {
        clearInterval(vlcPollingInterval);
        vlcPollingInterval = null;
    }
}

// Position polls run every 2s, so these thresholds land at roughly 6s /
// 12s / 18s of observed no-progress before each step.
const VLC_STALL_NUDGE_BACKWARD_AFTER_POLLS = 3;
const VLC_STALL_NUDGE_FORWARD_AFTER_POLLS = 6;
const VLC_STALL_GIVE_UP_AFTER_POLLS = 9;

export interface VlcStallState {
    lastPosition: number | null;
    stalledPollCount: number;
    nudgeStage: 0 | 1 | 2;
}

export function createVlcStallState(): VlcStallState {
    return { lastPosition: null, stalledPollCount: 0, nudgeStage: 0 };
}

/**
 * VLC can freeze mid-playback (frame stuck, position not advancing) while
 * still reporting `state playing` and with its HTTP connection still open —
 * `--http-reconnect` only fires on an actual dropped socket, so a stall
 * like this otherwise goes undetected and unrecovered forever. Escalating
 * RC `seek` nudges force VLC's demuxer to re-sync: first a short rewind
 * (into data VLC has already buffered, so it doesn't depend on the network
 * recovering), then, if that doesn't help, a jump past the stuck point.
 * Bounded to two attempts so a genuinely dead connection doesn't get
 * seeked forever.
 */
export async function recoverFromVlcStall(
    port: number,
    positionSeconds: number,
    state: VlcStallState
): Promise<void> {
    const shouldNudgeBackward =
        state.stalledPollCount === VLC_STALL_NUDGE_BACKWARD_AFTER_POLLS &&
        state.nudgeStage === 0;
    const shouldNudgeForward =
        state.stalledPollCount === VLC_STALL_NUDGE_FORWARD_AFTER_POLLS &&
        state.nudgeStage === 1;
    const shouldGiveUp =
        state.stalledPollCount === VLC_STALL_GIVE_UP_AFTER_POLLS &&
        state.nudgeStage === 2;

    if (!shouldNudgeBackward && !shouldNudgeForward && !shouldGiveUp) {
        return;
    }

    // A user-paused (or otherwise non-playing) VLC also reports an
    // unchanged position; only a genuine stall while VLC still believes
    // it's playing should be auto-nudged.
    const playbackState = await getVlcPlaybackState(port);
    if (playbackState !== 'playing') {
        return;
    }

    if (shouldNudgeBackward) {
        const target = Math.max(0, positionSeconds - 2);
        traceExternalPlayer('vlc playback stalled, nudging backward', {
            positionSeconds,
            target,
        });
        getVlcLogger().write(
            `[${new Date().toISOString()}] stall: nudging backward from ${positionSeconds}s to ${target}s`
        );
        await sendVlcRcCommand(port, `seek ${target}`).catch(() => undefined);
        state.nudgeStage = 1;
        return;
    }

    if (shouldNudgeForward) {
        const target = positionSeconds + 5;
        traceExternalPlayer(
            'vlc playback still stalled after backward nudge, nudging forward',
            { positionSeconds, target }
        );
        getVlcLogger().write(
            `[${new Date().toISOString()}] stall: still stalled after backward nudge, nudging forward from ${positionSeconds}s to ${target}s`
        );
        await sendVlcRcCommand(port, `seek ${target}`).catch(() => undefined);
        state.nudgeStage = 2;
        return;
    }

    getVlcLogger().write(
        `[${new Date().toISOString()}] stall: still stalled after forward nudge at ${positionSeconds}s, giving up on auto-recovery`
    );
    traceExternalPlayer(
        'vlc playback still stalled after forward nudge, giving up on auto-recovery',
        { positionSeconds }
    );
}

function startVlcPositionPolling(
    port: number,
    contentInfo: PlayerContentInfo,
    sessionId: string,
    onSnapshot?: (snapshot: ExternalPlaybackSnapshot) => void,
    onStopped?: () => void
): void {
    stopVlcPositionPolling();
    const stallState = createVlcStallState();

    setTimeout(() => {
        vlcPollingInterval = setInterval(async () => {
            try {
                const snapshot = await getVlcPlaybackSnapshot(port);

                if (snapshot) {
                    onSnapshot?.(snapshot);
                    sendPlaybackPositionUpdate(
                        sessionId,
                        contentInfo,
                        snapshot
                    );

                    if (snapshot.positionSeconds === stallState.lastPosition) {
                        stallState.stalledPollCount += 1;
                        await recoverFromVlcStall(
                            port,
                            snapshot.positionSeconds,
                            stallState
                        );
                    } else {
                        stallState.lastPosition = snapshot.positionSeconds;
                        stallState.stalledPollCount = 0;
                        stallState.nudgeStage = 0;
                    }
                    return;
                }

                const playbackState = await getVlcPlaybackState(port);
                if (playbackState === 'stopped') {
                    onStopped?.();
                    stopVlcPositionPolling();
                }
            } catch {
                stopVlcPositionPolling();
            }
        }, 2000);
    }, 1500);
}

function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as AddressInfo;
            const port = address.port;
            server.close(() => {
                resolve(port);
            });
        });
    });
}

export function setVlcReuseInstance(reuseInstance: boolean): void {
    traceExternalPlayer('set vlc reuse instance', { reuseInstance });
    store.set(VLC_REUSE_INSTANCE, reuseInstance);

    if (!reuseInstance) {
        reusableVlcProcess.stopStored(
            'clean up vlc process after disabling reuse',
            stopVlcPositionPolling,
            true
        );
        activeEmbeddedVlcRcPort = null;
        void destroyActiveEmbeddedVlcWindow();
    }
}

/**
 * Kill the VLC instance kept alive for reuse. The reused process is spawned
 * non-detached, so without an explicit kill it outlives the app and keeps
 * playing after quit.
 */
export function shutdownVlcSession(): void {
    reusableVlcProcess.stopStored(
        'kill reused vlc process on app shutdown',
        stopVlcPositionPolling
    );
    activeEmbeddedVlcRcPort = null;
    void destroyActiveEmbeddedVlcWindow();
}

export async function openVlcPlayer({
    url,
    title,
    thumbnail,
    userAgent,
    referer,
    origin,
    contentInfo,
    startTime,
    headers,
    embedded,
}: OpenVlcPlayerRequest) {
    externalPlayerProcessTeardownGate.assertLaunchAllowed();
    const displacedSessionId = externalPlayerSessions.getActiveSessionId();
    const previousProcessSessionId = reusableVlcProcess.currentSessionId();
    // Same value as `displacedSessionId`; captured before `beginSession()`
    // reassigns `activeSessionId`. Used to close whatever external session
    // (VLC or MPV) was previously active before a brand-new spawn, so it is
    // not orphaned running headless with no reachable close handle.
    const previousActiveSessionId = displacedSessionId;
    const session = externalPlayerSessions.beginSession({
        player: 'vlc',
        title,
        thumbnail,
        streamUrl: url,
        contentInfo,
    });
    const reuseState: VlcReuseAttemptState = {
        teardownUnconfirmed: false,
        contentMutated: false,
        closeRequested: false,
        requestedClose: null,
    };
    let freshTeardownUnconfirmed = false;

    try {
        const isFlatpak = isRunningInFlatpak();
        const vlcLaunchContext = resolveExternalPlayerLaunchContext(
            'vlc',
            getVlcPath({ isFlatpak }),
            { isFlatpak }
        );
        const customVlcArguments = store.get(VLC_PLAYER_ARGUMENTS, '');
        const requestedReuseInstance = store.get(VLC_REUSE_INSTANCE, false);
        const reuseInstance = shouldReuseVlcInstance(
            requestedReuseInstance,
            isFlatpak
        );
        const {
            mergedHeaders,
            effectiveOrigin,
            effectiveReferer,
            effectiveUserAgent,
            headerFields,
        } = resolveEffectiveExternalPlaybackRequest({
            url,
            userAgent,
            referer,
            origin,
            headers,
        });
        traceExternalPlayer('open vlc player', {
            path: vlcLaunchContext.playerPath,
            launchMode: vlcLaunchContext.mode,
            requestedReuseInstance,
            reuseInstance,
            stream: maskUrlForLogs(url),
            hasUserAgent: Boolean(effectiveUserAgent),
            hasReferer: Boolean(effectiveReferer),
            hasOrigin: Boolean(effectiveOrigin),
            hasContentInfo: Boolean(contentInfo),
            startTime: startTime ?? null,
            customArgumentCount:
                parseExternalPlayerArguments(customVlcArguments).length,
        });

        if (reuseInstance) {
            const reused = await reusableVlcProcess.tryReuse({
                session,
                previousProcessSessionId,
                url,
                title,
                effectiveUserAgent,
                effectiveReferer,
                effectiveOrigin,
                mergedHeaders,
                contentInfo,
                startTime,
                state: reuseState,
                startPositionPolling: startVlcPositionPolling,
                stopPositionPolling: stopVlcPositionPolling,
            });
            if (reused) {
                // A running instance's embedding was decided at its own
                // spawn time and cannot change retroactively. If it is
                // embedded, reflect that on the new session and point the
                // transport controls at the reused RC port.
                if (isEmbeddedVlcWindowActive()) {
                    externalPlayerSessions.updateSession(session.id, {
                        embedded: true,
                    });
                    activeEmbeddedVlcRcPort =
                        reusableVlcProcess.currentRcPort();
                }
                return reused;
            }
        }

        // Reaching here means a brand-new process is about to be spawned
        // (reuse disabled, no live instance to reuse, or the reuse attempt
        // above failed) — so whatever was previously active, VLC or MPV,
        // must be torn down now or its process is orphaned running headless
        // with no reachable close handle. Guarded on the id (rather than
        // always awaiting) so the common first-launch case, where nothing
        // was active, has no extra microtask hop before the spawn's own
        // event listeners are attached below.
        if (previousActiveSessionId) {
            // A previous process already mid-teardown (e.g. reuse was just
            // disabled) must reject this launch via the gate rather than
            // have us await its dying session's closer here — otherwise the
            // close never resolves until that process exits and the launch
            // hangs instead of failing fast.
            externalPlayerProcessTeardownGate.assertLaunchAllowed();
            await externalPlayerSessions.closeSessionIfLive(
                previousActiveSessionId
            );
        }

        let rcPort = 0;
        if (contentInfo || reuseInstance) {
            try {
                rcPort = await getFreePort();
                traceExternalPlayer('using vlc rc port', { rcPort });
            } catch (e) {
                console.error('Failed to get free port for VLC:', e);
            }
        }

        const args: string[] = [];

        // Attempted whenever embedding was requested, regardless of
        // rcPort/reuse — `--drawable-xid` doesn't depend on the RC
        // interface. A failure here (no X11 handle, X server unreachable)
        // falls back to a normal, non-embedded VLC window rather than
        // failing playback.
        let embeddedWid: number | null = null;
        if (embedded) {
            embeddedWid = await prepareEmbeddedVlcWindow();
            if (embeddedWid !== null) {
                args.push(`--drawable-xid=${embeddedWid}`);
                // Suppresses VLC's own Qt window/chrome: with a foreign
                // drawable set, that window would otherwise still pop up
                // (blank, since the video went elsewhere) alongside the
                // embedded surface.
                args.push('--intf=dummy');
                // `--drawable-xid` is registered under the plain X11/XCB
                // video output module, but VLC's default vout selection
                // still tries the GL-accelerated path first (VA-API, then
                // VDPAU), whose GPU-interop fails inside a reparented
                // window and yields a broken render. Forcing plain X11
                // output plus software decoding avoids every failing
                // GPU-interop path; CPU decode cost is a non-issue on any
                // modern desktop.
                args.push('--vout=xcb_x11');
                args.push('--avcodec-hw=none');
                externalPlayerSessions.updateSession(session.id, {
                    embedded: true,
                });
                activeEmbeddedVlcRcPort = rcPort > 0 ? rcPort : null;
            }
        }

        if (rcPort > 0) {
            args.push('--extraintf=rc');
            args.push(`--rc-host=127.0.0.1:${rcPort}`);
        }

        // IPTV streams (especially live) commonly hiccup mid-connection;
        // without these VLC treats a dropped socket as end-of-stream and
        // just stops. `--http-reconnect` retries the connection at the
        // access layer, and the larger buffer gives brief drops more room
        // to recover before playback catches up to the edge of the buffer.
        args.push('--http-reconnect');
        args.push('--network-caching=3000');
        // `--repeat` is scoped to live content only: it re-plays the
        // current item on EOF, the desired "reconnect" fallback for a
        // channel, but would make a VOD/episode loop forever. The reuse
        // path re-states this per item via the RC `repeat` command since a
        // running process keeps whatever state this initial spawn set.
        if (!contentInfo) {
            args.push('--repeat');
        }

        if (effectiveUserAgent) {
            args.push(`:http-user-agent=${effectiveUserAgent}`);
        }

        if (effectiveReferer) {
            args.push(`:http-referrer=${effectiveReferer}`);
        }

        if (effectiveOrigin && !effectiveReferer) {
            args.push(`:http-referrer=${effectiveOrigin}`);
        }

        // Same field list MPV sends via --http-header-fields: a real
        // `Origin: ...` header (deduplicated against the merged headers)
        // plus every non-empty custom header.
        headerFields.forEach((field) => {
            args.push(`:http-header=${field}`);
        });

        if (startTime) {
            args.push(`--start-time=${startTime}`);
        }

        args.push(url);
        if (title) {
            args.push(`:meta-title=${title}`);
        }

        traceExternalPlayer('vlc args prepared', {
            argCount: args.length,
            hasRcPort: rcPort > 0,
        });
        let lastVlcSnapshot: ExternalPlaybackSnapshot | null = null;

        await new Promise<void>((resolve, reject) => {
            let settled = false;
            let closeRequested = false;
            let requestedClose: Promise<void> | null = null;

            const resolveSpawn = () => {
                if (settled) {
                    return;
                }

                settled = true;
                resolve();
            };

            const rejectSpawn = (error: Error) => {
                if (settled) {
                    return;
                }

                settled = true;
                reject(error);
            };

            const spawnVlc = (playerArgs: string[], isRetry = false) => {
                if (reuseState.closeRequested) {
                    closeRequested = true;
                    const pendingReuseClose =
                        reuseState.requestedClose ?? Promise.resolve();
                    void pendingReuseClose.then(() => {
                        externalPlayerSessions.markClosed(session.id);
                        resolveSpawn();
                    }, rejectSpawn);
                    return;
                }
                if (
                    externalPlayerSessions.getSession(session.id)?.status ===
                    'closed'
                ) {
                    closeRequested = true;
                    resolveSpawn();
                    return;
                }
                try {
                    // Port allocation and reuse fallback both yield. Another
                    // exact child can enter teardown during either wait, so
                    // the process-wide invariant must be checked at the
                    // actual spawn boundary as well as at request entry.
                    externalPlayerProcessTeardownGate.assertLaunchAllowed();
                } catch (error) {
                    const launchError =
                        error instanceof Error
                            ? error
                            : new Error(String(error));
                    if (settled) {
                        const current = externalPlayerSessions.getSession(
                            session.id
                        );
                        if (current?.status !== 'closed') {
                            externalPlayerSessions.markError(
                                session.id,
                                launchError.message
                            );
                        }
                    } else {
                        rejectSpawn(launchError);
                    }
                    return;
                }
                const spawnSpec = buildExternalPlayerSpawnSpec(
                    vlcLaunchContext,
                    buildPlayerArgsWithCustomArguments(
                        customVlcArguments,
                        playerArgs
                    )
                );
                // Reuse ownership exists only when an RC port was allocated.
                // Without it this child is a normal one-shot process whose
                // exact session closer must still terminate it.
                const trackProcess = reuseInstance && !isRetry && rcPort > 0;
                const proc = spawn(spawnSpec.command, spawnSpec.args, {
                    shell: false,
                    detached: !trackProcess,
                    // Always piped (not just for tracked/reused processes)
                    // so every VLC spawn's own stdout/stderr reaches
                    // ~/.iptvnator/logs/vlc.log for troubleshooting.
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
                getVlcLogger().write(
                    `[${new Date().toISOString()}] spawn: ${
                        spawnSpec.command
                    } ${spawnSpec.args.join(' ')}`
                );

                proc.once('spawn', () => {
                    if (!closeRequested) {
                        resolveSpawn();
                    }
                });

                if (trackProcess && rcPort > 0) {
                    reusableVlcProcess.track(proc, rcPort, session.id);
                    traceExternalPlayer('tracking vlc process for reuse', {
                        rcPort,
                    });
                }

                const markVlcSessionClosed = () => {
                    if (
                        externalPlayerSessions.getSession(session.id)
                            ?.status === 'closed'
                    ) {
                        return;
                    }

                    if (lastVlcSnapshot && contentInfo) {
                        sendPlaybackPositionUpdate(
                            session.id,
                            contentInfo,
                            lastVlcSnapshot
                        );
                    }

                    externalPlayerSessions.markClosed(session.id);
                };

                const flushVlcPlaybackPosition = async () => {
                    if (isRetry || rcPort <= 0 || !contentInfo) {
                        return;
                    }

                    const snapshot =
                        (await getVlcPlaybackSnapshot(rcPort)) ??
                        lastVlcSnapshot;
                    if (!snapshot) {
                        return;
                    }

                    lastVlcSnapshot = snapshot;
                    sendPlaybackPositionUpdate(
                        session.id,
                        contentInfo,
                        snapshot
                    );
                };

                externalPlayerSessions.attachCloser(session.id, () => {
                    closeRequested = true;
                    if (
                        trackProcess &&
                        !reusableVlcProcess.owns(proc, session.id)
                    ) {
                        return;
                    }
                    if (!requestedClose) {
                        // Position flush uses two bounded RC requests. Guard
                        // the exact child before either request yields so no
                        // replacement can reuse or overlap it while Stop is
                        // still preparing the teardown.
                        externalPlayerProcessTeardownGate.beginTeardown(proc);
                        const closeAttempt = (async () => {
                            await flushVlcPlaybackPosition();
                            await externalPlayerProcessTeardownGate.terminate(
                                proc
                            );
                        })();
                        requestedClose = closeAttempt;
                        void closeAttempt.catch((error) => {
                            if (requestedClose === closeAttempt) {
                                requestedClose = null;
                            }
                            const teardownError =
                                error instanceof Error
                                    ? error
                                    : new Error(String(error));
                            freshTeardownUnconfirmed = true;
                            externalPlayerSessions.markError(
                                session.id,
                                teardownError.message,
                                { canClose: true }
                            );
                            rejectSpawn(teardownError);
                        });
                    }
                    return requestedClose;
                });

                if (!isRetry && rcPort > 0 && contentInfo) {
                    startVlcPositionPolling(
                        rcPort,
                        contentInfo,
                        session.id,
                        (snapshot) => {
                            lastVlcSnapshot = snapshot;
                        },
                        () => {
                            markVlcSessionClosed();
                        }
                    );
                }

                if (proc.stdout) {
                    proc.stdout.on('data', (data) => {
                        const output = data.toString().trim();
                        if (output) {
                            traceExternalPlayer('vlc stdout', { output });
                            getVlcLogger().write(output);
                        }
                    });
                }

                if (proc.stderr) {
                    proc.stderr.on('data', (data) => {
                        const output = data.toString().trim();
                        if (output) {
                            console.error('[VLC stderr]:', output);
                            getVlcLogger().write(output);
                        }
                    });
                }

                proc.on('error', (err) => {
                    console.error('Failed to start VLC player:', err);
                    const processSessionId = reusableVlcProcess.sessionIdFor(
                        proc,
                        session.id
                    );
                    reusableVlcProcess.clear(proc);
                    if (closeRequested) {
                        void requestedClose?.then(() => {
                            // A spawn failure reports `close` without an
                            // `exit` event. Close the exact session before
                            // settling OPEN_VLC_PLAYER so the renderer
                            // cannot receive a stale `opened` result.
                            externalPlayerSessions.markClosed(session.id);
                            resolveSpawn();
                        }, rejectSpawn);
                        return;
                    }
                    if (!isRetry && rcPort > 0) {
                        traceExternalPlayer(
                            'retry vlc without rc interface after start error'
                        );
                        const retryArgs = playerArgs.filter(
                            (arg) =>
                                !arg.includes('--extraintf') &&
                                !arg.includes('--rc-host') &&
                                !arg.includes('--rc-quiet')
                        );
                        spawnVlc(retryArgs, true);
                    } else {
                        externalPlayerSessions.markError(
                            processSessionId,
                            `Failed to start VLC player: ${err.message}`
                        );
                        if (embeddedWid !== null) {
                            activeEmbeddedVlcRcPort = null;
                        }
                        void destroyEmbeddedVlcWindow(embeddedWid);
                        rejectSpawn(
                            buildPlayerStartError('VLC', err, vlcLaunchContext)
                        );
                    }
                });

                proc.on('exit', (code) => {
                    traceExternalPlayer('vlc exited', { code });
                    getVlcLogger().write(
                        `[${new Date().toISOString()}] exit: code=${code}`
                    );
                    const processSessionId = reusableVlcProcess.sessionIdFor(
                        proc,
                        session.id
                    );
                    reusableVlcProcess.clear(proc);
                    stopVlcPositionPolling();

                    if (
                        !closeRequested &&
                        lastVlcSnapshot &&
                        contentInfo &&
                        externalPlayerSessions.getSession(session.id)
                            ?.status !== 'closed'
                    ) {
                        sendPlaybackPositionUpdate(
                            session.id,
                            contentInfo,
                            lastVlcSnapshot
                        );
                    }

                    if (
                        code === 1 &&
                        !closeRequested &&
                        !isRetry &&
                        rcPort > 0
                    ) {
                        traceExternalPlayer(
                            'retry vlc without rc interface after exit'
                        );
                        stopVlcPositionPolling();
                        const retryArgs = playerArgs.filter(
                            (arg) =>
                                !arg.includes('--extraintf') &&
                                !arg.includes('--rc-host') &&
                                !arg.includes('--rc-quiet')
                        );
                        spawnVlc(retryArgs, true);
                        return;
                    }

                    // Non-retry terminal exit (clean close or hard error):
                    // the process is gone either way, so any window it drew
                    // into is now orphaned.
                    if (embeddedWid !== null) {
                        activeEmbeddedVlcRcPort = null;
                    }
                    void destroyEmbeddedVlcWindow(embeddedWid);

                    if (code !== 0 && code !== null) {
                        console.error(
                            `[VLC ERROR] VLC exited with error code ${code}`
                        );
                        sendPlayerErrorNotification(
                            'VLC',
                            `VLC player closed unexpectedly (exit code: ${code})`
                        );
                        externalPlayerSessions.markError(
                            processSessionId,
                            `VLC player closed unexpectedly (exit code: ${code})`
                        );
                        resolveSpawn();
                        return;
                    }

                    externalPlayerSessions.markClosed(processSessionId);
                    resolveSpawn();
                });

                if (!trackProcess) {
                    proc.unref();
                }
            };

            spawnVlc(args);
        });

        return externalPlayerSessions.markOpened(session.id) ?? session;
    } catch (error) {
        console.error('Error opening VLC player:', error);
        const restoredSession =
            reuseState.teardownUnconfirmed &&
            !reuseState.contentMutated &&
            displacedSessionId
                ? externalPlayerSessions.restoreActiveSession(
                      displacedSessionId,
                      session.id
                  )
                : null;
        externalPlayerSessions.markError(
            session.id,
            error instanceof Error ? error.message : String(error),
            {
                canClose:
                    freshTeardownUnconfirmed ||
                    (reuseState.teardownUnconfirmed &&
                        (reuseState.contentMutated || !restoredSession)),
            }
        );
        throw error;
    }
}
