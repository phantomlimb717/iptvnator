import {
    Component,
    ElementRef,
    ViewEncapsulation,
    computed,
    effect,
    input,
    signal,
    viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslateModule } from '@ngx-translate/core';
import {
    EmbeddedVlcBounds,
    ExternalPlayerSession,
} from '@iptvnator/shared/interfaces';
import { formatEmbeddedVlcTime } from './embedded-vlc-format.utils';

/**
 * Measures the host element in CSS pixels. The main process converts these
 * bounds to native (X11) pixels itself — mirrors the equivalent helper in
 * `embedded-mpv-player` (not imported: that lib's internals are not public
 * API and the function is eight lines).
 */
function measureViewportBounds(host: HTMLElement): EmbeddedVlcBounds {
    const rect = host.getBoundingClientRect();
    return {
        x: rect.left,
        y: rect.top,
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
    };
}

/**
 * Reserves the on-screen rectangle an embedded VLC session's video is drawn
 * into, and hosts its transport bar (play/pause, skip, scrub). Renders no
 * video pixels itself — the X11 child window VLC's `--drawable-xid` targets
 * is a separate OS window the compositor places directly over
 * `.embedded-vlc-viewport__stage`'s bounds, kept in sync via
 * ResizeObserver. Crucially, that means the transport bar can never be a
 * DOM overlay *on top of* the video (X11 doesn't know about CSS z-index —
 * the reparented window would just paint over it): it lives in a sibling
 * strip the video's measured bounds explicitly exclude, mirroring how
 * Embedded MPV's native-view dock is laid out.
 *
 * VLC's own keyboard/mouse hotkeys don't reach a window embedded this way,
 * so this bar is the only way to control playback — driven by RC commands
 * (`toggleEmbeddedVlcPause`/`seekEmbeddedVlc`) and the same position/
 * duration push (`onPlaybackPositionUpdate`) already used for resume
 * tracking, filtered to this session's id.
 *
 * Mounted/unmounted by `WorkspaceShellFacade.embeddedVlcSession()`, so its
 * own lifecycle already tracks "is an embedded VLC session active".
 */
@Component({
    selector: 'app-embedded-vlc-viewport',
    templateUrl: './embedded-vlc-viewport.component.html',
    styleUrls: ['./embedded-vlc-viewport.component.scss'],
    host: { class: 'embedded-vlc-viewport' },
    imports: [MatButtonModule, MatIconModule, TranslateModule],
    encapsulation: ViewEncapsulation.None,
})
export class EmbeddedVlcViewportComponent {
    readonly session = input.required<ExternalPlayerSession>();

    private readonly viewport =
        viewChild<ElementRef<HTMLDivElement>>('viewport');

    private animationFrame: number | null = null;
    private tickInterval: ReturnType<typeof setInterval> | null = null;

    readonly positionSeconds = signal(0);
    readonly durationSeconds = signal<number | null>(null);
    readonly paused = signal(false);
    /** Live value while dragging the scrub input; not yet committed. */
    private readonly dragPreviewSeconds = signal<number | null>(null);

    readonly hasProgress = computed(
        () => (this.durationSeconds() ?? 0) > 0
    );
    readonly displaySeconds = computed(
        () => this.dragPreviewSeconds() ?? this.positionSeconds()
    );
    readonly formattedPosition = computed(() =>
        formatEmbeddedVlcTime(this.displaySeconds())
    );
    readonly formattedDuration = computed(() =>
        formatEmbeddedVlcTime(this.durationSeconds() ?? 0)
    );

    constructor() {
        effect((onCleanup) => {
            const viewport = this.viewport();
            if (!viewport || !window.electron?.setEmbeddedVlcBounds) {
                return;
            }

            const host = viewport.nativeElement;
            const syncBounds = () => {
                void window.electron
                    ?.setEmbeddedVlcBounds(measureViewportBounds(host))
                    .catch(() => undefined);
            };
            const scheduleSync = () => {
                if (this.animationFrame !== null) {
                    cancelAnimationFrame(this.animationFrame);
                }
                this.animationFrame = requestAnimationFrame(() => {
                    this.animationFrame = null;
                    syncBounds();
                });
            };

            const resizeObserver = new ResizeObserver(() => scheduleSync());
            resizeObserver.observe(host);
            window.addEventListener('resize', scheduleSync);

            onCleanup(() => {
                resizeObserver.disconnect();
                window.removeEventListener('resize', scheduleSync);
                if (this.animationFrame !== null) {
                    cancelAnimationFrame(this.animationFrame);
                    this.animationFrame = null;
                }
            });
        });

        effect((onCleanup) => {
            const sessionId = this.session().id;
            // Fresh state for a new session — the same component instance
            // is reused across a content switch (an `@if` block only
            // destroys/recreates on a truthy/falsy transition, not on the
            // bound value changing), so a stale position/duration from the
            // previous session must not linger into the new one's first
            // render.
            this.positionSeconds.set(0);
            this.durationSeconds.set(null);
            this.paused.set(false);

            const unsubscribe = window.electron?.onPlaybackPositionUpdate?.(
                (data) => {
                    if (data.sessionId !== sessionId) {
                        return;
                    }
                    this.positionSeconds.set(data.positionSeconds);
                    // Only overwritten by a positive duration: VLC's RC
                    // poll occasionally misses just the `get_length` half
                    // of a round-trip (backend reports `durationSeconds:
                    // null` for that single poll) while position keeps
                    // updating fine. Keeping the last known-good duration
                    // instead of nulling it out pins the transport bar in
                    // place rather than letting one bad poll blank
                    // `hasProgress()` and hide it with no way to bring it
                    // back — the transient dip was never visible as
                    // anything other than the whole bar disappearing.
                    if (
                        typeof data.durationSeconds === 'number' &&
                        data.durationSeconds > 0
                    ) {
                        this.durationSeconds.set(data.durationSeconds);
                    }
                    if (typeof data.paused === 'boolean') {
                        this.paused.set(data.paused);
                    }
                }
            );
            this.startTicking();

            onCleanup(() => {
                unsubscribe?.();
                this.stopTicking();
            });
        });
    }

    togglePause(): void {
        void window.electron?.toggleEmbeddedVlcPause?.();
        // Optimistic flip so the icon responds immediately; the next real
        // position push (within ~2s) corrects it if this guess was wrong.
        this.paused.update((value) => !value);
    }

    seekBy(deltaSeconds: number): void {
        this.seekTo(this.displaySeconds() + deltaSeconds);
    }

    onScrubInput(value: number): void {
        this.dragPreviewSeconds.set(this.clampToDuration(value));
    }

    onScrubCommit(value: number): void {
        this.dragPreviewSeconds.set(null);
        this.seekTo(value);
    }

    private seekTo(seconds: number): void {
        const target = this.clampToDuration(seconds);
        this.positionSeconds.set(target);
        void window.electron?.seekEmbeddedVlc?.(target);
    }

    private clampToDuration(seconds: number): number {
        const duration = this.durationSeconds();
        const lowerBound = Math.max(0, seconds);
        return duration !== null
            ? Math.min(duration, lowerBound)
            : lowerBound;
    }

    private startTicking(): void {
        this.stopTicking();
        // Real position updates only arrive every ~2s (the backend's RC
        // poll cadence); interpolate locally in between so the bar moves
        // smoothly instead of visibly stepping.
        this.tickInterval = setInterval(() => {
            if (this.paused() || this.dragPreviewSeconds() !== null) {
                return;
            }
            this.positionSeconds.update((value) =>
                this.clampToDuration(value + 1)
            );
        }, 1000);
    }

    private stopTicking(): void {
        if (this.tickInterval !== null) {
            clearInterval(this.tickInterval);
            this.tickInterval = null;
        }
    }
}
