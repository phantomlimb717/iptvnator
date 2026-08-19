jest.mock('electron', () => ({
    screen: {
        getDisplayMatching: jest.fn(() => ({ scaleFactor: 1 })),
    },
}));

jest.mock('../app', () => ({
    __esModule: true,
    default: { mainWindow: null },
}));

jest.mock('../services/embedded-vlc-x11-host.service', () => ({
    embeddedVlcX11HostService: {
        createChildWindow: jest.fn(),
        setBounds: jest.fn(),
        destroyWindow: jest.fn(),
    },
}));

import { screen } from 'electron';
import App from '../app';
import { embeddedVlcX11HostService } from '../services/embedded-vlc-x11-host.service';
import {
    destroyActiveEmbeddedVlcWindow,
    destroyEmbeddedVlcWindow,
    isEmbeddedVlcWindowActive,
    prepareEmbeddedVlcWindow,
    setEmbeddedVlcBounds,
} from './embedded-vlc-session';

type MutableApp = { mainWindow: unknown };

function windowHandleFor(xid: number, byteLength = 4): Buffer {
    const buffer = Buffer.alloc(byteLength);
    buffer.writeUInt32LE(xid, 0);
    return buffer;
}

function mockMainWindow(
    handle: Buffer,
    options: { zoomFactor?: number } = {}
): void {
    (App as unknown as MutableApp).mainWindow = {
        isDestroyed: () => false,
        getNativeWindowHandle: () => handle,
        getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
        webContents: {
            getZoomFactor: () => options.zoomFactor ?? 1,
        },
    };
}

describe('embedded-vlc-session', () => {
    let consoleErrorSpy: jest.SpyInstance;

    beforeEach(() => {
        jest.clearAllMocks();
        consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
        (App as unknown as MutableApp).mainWindow = null;
    });

    afterEach(async () => {
        // Module-level "active window" state is a singleton, like the
        // production module it mirrors (vlcProcess/vlcRcPort) — reset it so
        // tests cannot leak state into each other regardless of order.
        await destroyActiveEmbeddedVlcWindow();
        consoleErrorSpy.mockRestore();
    });

    it('returns null and logs when there is no main window', async () => {
        const wid = await prepareEmbeddedVlcWindow();

        expect(wid).toBeNull();
        expect(
            embeddedVlcX11HostService.createChildWindow
        ).not.toHaveBeenCalled();
        expect(consoleErrorSpy).toHaveBeenCalled();
    });

    it('returns null when the window handle looks like Wayland-without-X11', async () => {
        mockMainWindow(windowHandleFor(0));

        const wid = await prepareEmbeddedVlcWindow();

        expect(wid).toBeNull();
        expect(
            embeddedVlcX11HostService.createChildWindow
        ).not.toHaveBeenCalled();
    });

    it('creates a child window parented into the main window XID with the default placeholder bounds', async () => {
        mockMainWindow(windowHandleFor(777));
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockResolvedValue(42);

        const wid = await prepareEmbeddedVlcWindow();

        expect(wid).toBe(42);
        expect(embeddedVlcX11HostService.createChildWindow).toHaveBeenCalledWith(
            777,
            { x: 0, y: 0, width: 2, height: 2 }
        );
        expect(isEmbeddedVlcWindowActive()).toBe(true);
    });

    it('scales the placeholder bounds by page zoom and display scale factor (bug #1145 class)', async () => {
        mockMainWindow(windowHandleFor(777), { zoomFactor: 2 });
        (screen.getDisplayMatching as jest.Mock).mockReturnValueOnce({
            scaleFactor: 1.25,
        });
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockResolvedValue(42);

        await prepareEmbeddedVlcWindow();

        // {x:0,y:0,width:2,height:2} scaled by zoomFactor(2) *
        // displayScaleFactor(1.25) = 2.5.
        expect(embeddedVlcX11HostService.createChildWindow).toHaveBeenCalledWith(
            777,
            { x: 0, y: 0, width: 5, height: 5 }
        );
    });

    it('scales real bounds reports from setEmbeddedVlcBounds the same way', async () => {
        mockMainWindow(windowHandleFor(1234));
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockResolvedValue(90);
        await prepareEmbeddedVlcWindow();

        (screen.getDisplayMatching as jest.Mock).mockReturnValueOnce({
            scaleFactor: 1.25,
        });
        await setEmbeddedVlcBounds({ x: 100, y: 50, width: 640, height: 360 });

        expect(embeddedVlcX11HostService.setBounds).toHaveBeenCalledWith(90, {
            x: 125,
            y: 63,
            width: 800,
            height: 450,
        });
    });

    it('destroys the previous window when a new one replaces it', async () => {
        mockMainWindow(windowHandleFor(1234));
        (embeddedVlcX11HostService.createChildWindow as jest.Mock)
            .mockResolvedValueOnce(10)
            .mockResolvedValueOnce(20);

        await prepareEmbeddedVlcWindow();
        const secondWid = await prepareEmbeddedVlcWindow();

        expect(secondWid).toBe(20);
        expect(embeddedVlcX11HostService.destroyWindow).toHaveBeenCalledWith(
            10
        );
        expect(isEmbeddedVlcWindowActive()).toBe(true);
    });

    it('returns null and logs on creation failure without touching active state', async () => {
        mockMainWindow(windowHandleFor(1234));
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockRejectedValue(new Error('boom'));

        const wid = await prepareEmbeddedVlcWindow();

        expect(wid).toBeNull();
        expect(consoleErrorSpy).toHaveBeenCalled();
        expect(isEmbeddedVlcWindowActive()).toBe(false);
    });

    it('setEmbeddedVlcBounds is a no-op when no window is active', async () => {
        await setEmbeddedVlcBounds({ x: 0, y: 0, width: 10, height: 10 });

        expect(embeddedVlcX11HostService.setBounds).not.toHaveBeenCalled();
    });

    it('setEmbeddedVlcBounds applies to the active window', async () => {
        mockMainWindow(windowHandleFor(1234));
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockResolvedValue(55);
        await prepareEmbeddedVlcWindow();

        await setEmbeddedVlcBounds({ x: 1, y: 2, width: 3, height: 4 });

        expect(embeddedVlcX11HostService.setBounds).toHaveBeenCalledWith(55, {
            x: 1,
            y: 2,
            width: 3,
            height: 4,
        });
    });

    it('destroyEmbeddedVlcWindow with a stale wid destroys it without clearing active state', async () => {
        mockMainWindow(windowHandleFor(1234));
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockResolvedValue(90);
        await prepareEmbeddedVlcWindow();

        await destroyEmbeddedVlcWindow(999);

        expect(embeddedVlcX11HostService.destroyWindow).toHaveBeenCalledWith(
            999
        );
        expect(isEmbeddedVlcWindowActive()).toBe(true);
    });

    it('destroyActiveEmbeddedVlcWindow destroys and clears the active window', async () => {
        mockMainWindow(windowHandleFor(1234));
        (
            embeddedVlcX11HostService.createChildWindow as jest.Mock
        ).mockResolvedValue(90);
        await prepareEmbeddedVlcWindow();

        await destroyActiveEmbeddedVlcWindow();

        expect(embeddedVlcX11HostService.destroyWindow).toHaveBeenCalledWith(
            90
        );
        expect(isEmbeddedVlcWindowActive()).toBe(false);
    });

    it('destroyEmbeddedVlcWindow(null) is a no-op', async () => {
        await destroyEmbeddedVlcWindow(null);
        expect(embeddedVlcX11HostService.destroyWindow).not.toHaveBeenCalled();
    });
});
