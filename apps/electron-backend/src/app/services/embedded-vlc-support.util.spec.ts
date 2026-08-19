jest.mock('electron', () => ({
    app: {
        commandLine: {
            getSwitchValue: jest.fn(() => ''),
        },
    },
}));

jest.mock('child_process', () => ({
    spawnSync: jest.fn(),
}));

jest.mock('../events/external-player-launch-context', () => ({
    isRunningInFlatpak: jest.fn(() => false),
}));

jest.mock('./embedded-vlc-x11-host.service', () => ({
    embeddedVlcX11HostService: {
        isAvailable: jest.fn(),
    },
}));

import { spawnSync } from 'child_process';
import { app } from 'electron';
import { isRunningInFlatpak } from '../events/external-player-launch-context';
import { getEmbeddedVlcSupport } from './embedded-vlc-support.util';
import { embeddedVlcX11HostService } from './embedded-vlc-x11-host.service';

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform });
}

describe('getEmbeddedVlcSupport', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        setPlatform('linux');
        delete process.env.WAYLAND_DISPLAY;
        delete process.env.DISPLAY;
        (isRunningInFlatpak as jest.Mock).mockReturnValue(false);
        (spawnSync as unknown as jest.Mock).mockReturnValue({ status: 0 });
        (
            embeddedVlcX11HostService.isAvailable as jest.Mock
        ).mockResolvedValue(true);
        (app.commandLine.getSwitchValue as jest.Mock).mockReturnValue('');
    });

    afterAll(() => {
        setPlatform(originalPlatform);
    });

    it('is supported on plain X11 Linux with vlc on PATH', async () => {
        await expect(getEmbeddedVlcSupport()).resolves.toEqual({
            supported: true,
            platform: 'linux',
        });
    });

    it('reports unsupported on non-Linux platforms', async () => {
        setPlatform('win32');
        const support = await getEmbeddedVlcSupport();
        expect(support.supported).toBe(false);
        expect(support.reason).toContain('Linux');
    });

    it('reports unsupported inside a Flatpak sandbox', async () => {
        (isRunningInFlatpak as jest.Mock).mockReturnValue(true);
        const support = await getEmbeddedVlcSupport();
        expect(support.supported).toBe(false);
        expect(support.reason).toContain('Flatpak');
    });

    it('reports unsupported under native Wayland without --ozone-platform=x11', async () => {
        process.env.WAYLAND_DISPLAY = 'wayland-0';
        process.env.DISPLAY = ':0';
        const support = await getEmbeddedVlcSupport();
        expect(support.supported).toBe(false);
        expect(support.reason).toContain('X11');
    });

    it('is supported under Xwayland when --ozone-platform=x11 was requested', async () => {
        process.env.WAYLAND_DISPLAY = 'wayland-0';
        process.env.DISPLAY = ':0';
        (app.commandLine.getSwitchValue as jest.Mock).mockReturnValue('x11');
        await expect(getEmbeddedVlcSupport()).resolves.toEqual({
            supported: true,
            platform: 'linux',
        });
    });

    it('reports unsupported when vlc is not on PATH', async () => {
        (spawnSync as unknown as jest.Mock).mockReturnValue({ status: 1 });
        const support = await getEmbeddedVlcSupport();
        expect(support.supported).toBe(false);
        expect(support.reason).toContain('PATH');
    });

    it('reports unsupported when the X server is unreachable', async () => {
        (
            embeddedVlcX11HostService.isAvailable as jest.Mock
        ).mockResolvedValue(false);
        const support = await getEmbeddedVlcSupport();
        expect(support.supported).toBe(false);
        expect(support.reason).toContain('X server');
    });
});
