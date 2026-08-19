import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';
import {
    ExternalPlayerSession,
    PlaybackPositionData,
} from '@iptvnator/shared/interfaces';
import { EmbeddedVlcViewportComponent } from './embedded-vlc-viewport.component';

class MockResizeObserver {
    static instances: MockResizeObserver[] = [];
    readonly observe = jest.fn();
    readonly disconnect = jest.fn();
    constructor(readonly callback: () => void) {
        MockResizeObserver.instances.push(this);
    }
}

const testSession: ExternalPlayerSession = {
    id: 'session-1',
    player: 'vlc',
    status: 'playing',
    title: 'Test Episode',
    streamUrl: 'https://example.com/stream.m3u8',
    startedAt: '2026-03-07T10:00:00.000Z',
    updatedAt: '2026-03-07T10:00:00.000Z',
    canClose: true,
    embedded: true,
};

describe('EmbeddedVlcViewportComponent', () => {
    let fixture: ComponentFixture<EmbeddedVlcViewportComponent>;
    let setEmbeddedVlcBounds: jest.Mock;
    let toggleEmbeddedVlcPause: jest.Mock;
    let seekEmbeddedVlc: jest.Mock;
    let positionUpdateCallback: ((data: PlaybackPositionData) => void) | null;
    let unsubscribePositionUpdate: jest.Mock;

    function emitPositionUpdate(data: PlaybackPositionData): void {
        positionUpdateCallback?.(data);
        fixture.detectChanges();
    }

    beforeEach(() => {
        jest.useFakeTimers();
        MockResizeObserver.instances = [];
        positionUpdateCallback = null;
        unsubscribePositionUpdate = jest.fn();
        setEmbeddedVlcBounds = jest.fn().mockResolvedValue(undefined);
        toggleEmbeddedVlcPause = jest.fn().mockResolvedValue(undefined);
        seekEmbeddedVlc = jest.fn().mockResolvedValue(undefined);

        Object.defineProperty(window, 'electron', {
            configurable: true,
            value: {
                setEmbeddedVlcBounds,
                toggleEmbeddedVlcPause,
                seekEmbeddedVlc,
                onPlaybackPositionUpdate: jest.fn(
                    (callback: (data: PlaybackPositionData) => void) => {
                        positionUpdateCallback = callback;
                        return unsubscribePositionUpdate;
                    }
                ),
            },
        });
        Object.defineProperty(globalThis, 'ResizeObserver', {
            configurable: true,
            value: MockResizeObserver,
        });
        Object.defineProperty(window, 'requestAnimationFrame', {
            configurable: true,
            value: (callback: FrameRequestCallback) =>
                window.setTimeout(() => callback(0), 0),
        });
        Object.defineProperty(window, 'cancelAnimationFrame', {
            configurable: true,
            value: (handle: number) => window.clearTimeout(handle),
        });

        TestBed.configureTestingModule({
            imports: [
                EmbeddedVlcViewportComponent,
                TranslateModule.forRoot(),
            ],
        });
        fixture = TestBed.createComponent(EmbeddedVlcViewportComponent);
        fixture.componentRef.setInput('session', testSession);
    });

    afterEach(() => {
        jest.useRealTimers();
        delete (window as unknown as { electron?: unknown }).electron;
        jest.restoreAllMocks();
    });

    it('observes the viewport host for resize once rendered', () => {
        fixture.detectChanges();

        expect(MockResizeObserver.instances).toHaveLength(1);
        expect(MockResizeObserver.instances[0].observe).toHaveBeenCalledWith(
            fixture.nativeElement.querySelector(
                '.embedded-vlc-viewport__stage'
            )
        );
    });

    it('reports measured bounds through setEmbeddedVlcBounds on resize', async () => {
        fixture.detectChanges();
        const observer = MockResizeObserver.instances[0];

        observer.callback();
        jest.advanceTimersByTime(0);
        await Promise.resolve();

        expect(setEmbeddedVlcBounds).toHaveBeenCalledTimes(1);
        expect(setEmbeddedVlcBounds).toHaveBeenCalledWith(
            expect.objectContaining({
                x: expect.any(Number),
                y: expect.any(Number),
                width: expect.any(Number),
                height: expect.any(Number),
            })
        );
    });

    it('disconnects the observer and unsubscribes position updates on destroy', () => {
        fixture.detectChanges();
        const observer = MockResizeObserver.instances[0];
        const removeEventListenerSpy = jest.spyOn(
            window,
            'removeEventListener'
        );

        fixture.destroy();

        expect(observer.disconnect).toHaveBeenCalled();
        expect(unsubscribePositionUpdate).toHaveBeenCalled();
        expect(removeEventListenerSpy).toHaveBeenCalledWith(
            'resize',
            expect.any(Function)
        );
    });

    it('does not throw when the desktop bridge has no setEmbeddedVlcBounds method', () => {
        Object.defineProperty(window, 'electron', {
            configurable: true,
            value: {},
        });

        expect(() => fixture.detectChanges()).not.toThrow();
        expect(MockResizeObserver.instances).toHaveLength(0);
    });

    describe('transport bar', () => {
        it('ignores position updates for a different session', () => {
            fixture.detectChanges();

            emitPositionUpdate({
                sessionId: 'some-other-session',
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 90,
                durationSeconds: 1200,
            });

            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__controls'
                )
            ).toBeNull();
        });

        it('shows the transport bar once a real duration arrives', () => {
            fixture.detectChanges();

            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 90,
                durationSeconds: 1200,
                paused: false,
            });

            const controls = fixture.nativeElement.querySelector(
                '.embedded-vlc-viewport__controls'
            );
            expect(controls).not.toBeNull();
            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__time'
                )?.textContent
            ).toContain('1:30');
        });

        it('stays visible (pinned) when a later update reports no duration', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 90,
                durationSeconds: 1200,
                paused: false,
            });

            // A single RC poll can miss just the `get_length` half of a
            // round-trip; the backend then reports `durationSeconds: null`
            // for that poll even though the session is fine and position
            // keeps updating. The bar must not blink out of existence with
            // no way to bring it back.
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 92,
                durationSeconds: null,
                paused: false,
            });

            const controls = fixture.nativeElement.querySelector(
                '.embedded-vlc-viewport__controls'
            );
            expect(controls).not.toBeNull();
            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__time'
                )?.textContent
            ).toContain('1:32');
            // The last known-good duration is retained, not blanked to 0.
            expect(
                fixture.nativeElement.querySelectorAll(
                    '.embedded-vlc-viewport__time'
                )[1]?.textContent
            ).toContain('20:00');
        });

        it('resets stale position/duration when a new session id starts', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 90,
                durationSeconds: 1200,
                paused: true,
            });
            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__controls'
                )
            ).not.toBeNull();

            // Same component instance, new session (e.g. auto-advance to
            // the next episode) — the previous session's stale progress
            // must not linger into the new one's first render.
            fixture.componentRef.setInput('session', {
                ...testSession,
                id: 'session-2',
                title: 'Next Episode',
            });
            fixture.detectChanges();

            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__controls'
                )
            ).toBeNull();
        });

        it('toggles pause optimistically and calls the IPC command', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 10,
                durationSeconds: 100,
                paused: false,
            });

            const playPauseButton = fixture.nativeElement.querySelector(
                '.embedded-vlc-viewport__button'
            ) as HTMLButtonElement;
            playPauseButton.click();
            fixture.detectChanges();

            expect(toggleEmbeddedVlcPause).toHaveBeenCalledTimes(1);
            expect(
                fixture.nativeElement.querySelector('mat-icon')?.textContent
            ).toContain('play_arrow');
        });

        it('interpolates position locally between real updates while playing', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 10,
                durationSeconds: 100,
                paused: false,
            });

            jest.advanceTimersByTime(3000);
            fixture.detectChanges();

            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__time'
                )?.textContent
            ).toContain('0:13');
        });

        it('does not interpolate while paused', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 10,
                durationSeconds: 100,
                paused: true,
            });

            jest.advanceTimersByTime(5000);
            fixture.detectChanges();

            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__time'
                )?.textContent
            ).toContain('0:10');
        });

        it('seeks by +/-10s clamped to [0, duration]', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 5,
                durationSeconds: 100,
                paused: false,
            });

            const [, backButton, forwardButton] =
                fixture.nativeElement.querySelectorAll(
                    '.embedded-vlc-viewport__button'
                );
            (backButton as HTMLButtonElement).click();

            expect(seekEmbeddedVlc).toHaveBeenLastCalledWith(0);

            (forwardButton as HTMLButtonElement).click();

            expect(seekEmbeddedVlc).toHaveBeenLastCalledWith(10);
        });

        it('commits a scrub drag via the range input change event', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 5,
                durationSeconds: 100,
                paused: false,
            });

            const scrub = fixture.nativeElement.querySelector(
                '.embedded-vlc-viewport__scrub'
            ) as HTMLInputElement;
            scrub.valueAsNumber = 42;
            scrub.dispatchEvent(new Event('change'));

            expect(seekEmbeddedVlc).toHaveBeenCalledWith(42);
        });

        it('freezes the displayed position while dragging, before commit', () => {
            fixture.detectChanges();
            emitPositionUpdate({
                sessionId: testSession.id,
                contentXtreamId: 1,
                contentType: 'episode',
                positionSeconds: 5,
                durationSeconds: 100,
                paused: false,
            });

            const scrub = fixture.nativeElement.querySelector(
                '.embedded-vlc-viewport__scrub'
            ) as HTMLInputElement;
            scrub.valueAsNumber = 77;
            scrub.dispatchEvent(new Event('input'));
            fixture.detectChanges();

            expect(seekEmbeddedVlc).not.toHaveBeenCalled();
            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__time'
                )?.textContent
            ).toContain('1:17');

            // The interpolation ticker must not fight an in-progress drag.
            jest.advanceTimersByTime(3000);
            fixture.detectChanges();
            expect(
                fixture.nativeElement.querySelector(
                    '.embedded-vlc-viewport__time'
                )?.textContent
            ).toContain('1:17');
        });
    });
});
