import { computed, inject, Injectable, signal } from '@angular/core';
import { RuntimeCapabilitiesService } from '@iptvnator/services';
import { EmbeddedVlcSupport } from '@iptvnator/shared/interfaces';

/**
 * Probes the desktop backend for embedded VLC support (Linux X11/Xwayland +
 * `vlc` on PATH) so the playback section can hide the option the current
 * build/environment cannot deliver. Mirrors `SettingsEmbeddedMpvFacade`.
 */
@Injectable()
export class SettingsEmbeddedVlcFacade {
    private readonly runtime = inject(RuntimeCapabilitiesService);

    readonly support = signal<EmbeddedVlcSupport | null>(null);

    readonly supported = computed(
        () => this.runtime.isElectron && !!this.support()?.supported
    );

    async load(): Promise<void> {
        if (!this.runtime.isElectron) {
            this.support.set({
                supported: false,
                platform: 'web',
                reason: 'Embedded VLC requires the Electron desktop build.',
            });
            return;
        }

        if (!window.electron?.getEmbeddedVlcSupport) {
            this.support.set({
                supported: false,
                platform: window.electron.platform,
                reason: 'Embedded VLC support is not available in this build.',
            });
            return;
        }

        try {
            this.support.set(await window.electron.getEmbeddedVlcSupport());
        } catch (error) {
            this.support.set({
                supported: false,
                platform: window.electron.platform,
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }
}
