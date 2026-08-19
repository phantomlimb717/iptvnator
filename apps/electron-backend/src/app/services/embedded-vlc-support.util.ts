import { app } from 'electron';
import { spawnSync } from 'child_process';
import { EmbeddedVlcSupport } from '@iptvnator/shared/interfaces';
import { isRunningInFlatpak } from '../events/external-player-launch-context';
import { embeddedVlcX11HostService } from './embedded-vlc-x11-host.service';

function isLinuxX11OzoneRequested(): boolean {
    return (
        app.commandLine.getSwitchValue('ozone-platform').toLowerCase() ===
        'x11'
    );
}

function isUnsupportedLinuxDisplayServer(): boolean {
    if (process.platform !== 'linux' || !process.env.WAYLAND_DISPLAY) {
        return false;
    }

    return !process.env.DISPLAY || !isLinuxX11OzoneRequested();
}

function isVlcExecutableAvailable(): boolean {
    const result = spawnSync('vlc', ['--version'], {
        stdio: 'ignore',
        timeout: 3000,
    });
    return result.status === 0;
}

/**
 * Capability probe for Settings: Embedded VLC needs Linux + X11/Xwayland (no
 * native Wayland embedding), a `vlc` executable on PATH, an unsandboxed X11
 * socket, and a live X server connection.
 */
export async function getEmbeddedVlcSupport(): Promise<EmbeddedVlcSupport> {
    if (process.platform !== 'linux') {
        return {
            supported: false,
            platform: process.platform,
            reason: 'Embedded VLC is currently available on Linux (X11/Xwayland) only.',
        };
    }

    if (isRunningInFlatpak()) {
        return {
            supported: false,
            platform: process.platform,
            reason: 'Embedded VLC is not available in the sandboxed Flatpak package because it cannot access the host X11 socket. Use the .deb/.rpm/AppImage/pacman package to enable it.',
        };
    }

    if (isUnsupportedLinuxDisplayServer()) {
        return {
            supported: false,
            platform: process.platform,
            reason: 'Embedded VLC requires X11 or Xwayland. Native Wayland embedding is not supported. Start IPTVnator with --ozone-platform=x11.',
        };
    }

    if (!isVlcExecutableAvailable()) {
        return {
            supported: false,
            platform: process.platform,
            reason: 'Embedded VLC requires the vlc executable on PATH. Install VLC and restart IPTVnator.',
        };
    }

    if (!(await embeddedVlcX11HostService.isAvailable())) {
        return {
            supported: false,
            platform: process.platform,
            reason: 'Could not connect to the X server to create an embedded video window.',
        };
    }

    return { supported: true, platform: process.platform };
}
