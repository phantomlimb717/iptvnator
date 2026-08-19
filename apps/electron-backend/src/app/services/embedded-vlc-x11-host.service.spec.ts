jest.mock('x11', () => ({
    createClient: jest.fn(),
}));

import x11 from 'x11';
import { EmbeddedVlcX11HostService } from './embedded-vlc-x11-host.service';

const createClientMock = x11.createClient as unknown as jest.Mock;

function makeFakeDisplay() {
    return {
        client: {
            AllocID: jest.fn(() => 42),
            CreateWindow: jest.fn(),
            MapWindow: jest.fn(),
            DestroyWindow: jest.fn(),
            MoveResizeWindow: jest.fn(),
            terminate: jest.fn(),
            on: jest.fn(),
        },
        screen: [{ root: 1, black_pixel: 0 }],
    };
}

describe('EmbeddedVlcX11HostService', () => {
    let display: ReturnType<typeof makeFakeDisplay>;
    let service: EmbeddedVlcX11HostService;

    beforeEach(() => {
        jest.clearAllMocks();
        display = makeFakeDisplay();
        createClientMock.mockImplementation((callback) => {
            queueMicrotask(() => callback(null, display));
            return display.client;
        });
        service = new EmbeddedVlcX11HostService();
    });

    it('creates a child window parented into the given XID and maps it', async () => {
        const wid = await service.createChildWindow(99, {
            x: 1,
            y: 2,
            width: 300,
            height: 200,
        });

        expect(wid).toBe(42);
        expect(display.client.CreateWindow).toHaveBeenCalledWith(
            42,
            99,
            1,
            2,
            300,
            200,
            0,
            0,
            0,
            0,
            { backgroundPixel: 0 }
        );
        expect(display.client.MapWindow).toHaveBeenCalledWith(42);
    });

    it('rounds fractional bounds and floors dimensions at 1', async () => {
        await service.createChildWindow(1, {
            x: 1.4,
            y: 1.6,
            width: 0,
            height: -5,
        });

        expect(display.client.CreateWindow).toHaveBeenCalledWith(
            42,
            1,
            1,
            2,
            1,
            1,
            0,
            0,
            0,
            0,
            { backgroundPixel: 0 }
        );
    });

    it('reuses a single X11 connection across calls', async () => {
        await service.createChildWindow(99, {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        });
        await service.setBounds(42, { x: 0, y: 0, width: 20, height: 20 });

        expect(createClientMock).toHaveBeenCalledTimes(1);
    });

    it('setBounds moves and resizes the window with rounded, min-1 dimensions', async () => {
        await service.setBounds(7, { x: 1.6, y: 2.4, width: 0, height: -5 });

        expect(display.client.MoveResizeWindow).toHaveBeenCalledWith(
            7,
            2,
            2,
            1,
            1
        );
    });

    it('destroyWindow is a no-op when never connected', async () => {
        await service.destroyWindow(5);
        expect(display.client.DestroyWindow).not.toHaveBeenCalled();
    });

    it('destroyWindow destroys once a connection exists', async () => {
        await service.createChildWindow(1, {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        });
        await service.destroyWindow(42);

        expect(display.client.DestroyWindow).toHaveBeenCalledWith(42);
    });

    it('isAvailable reports false and clears the cache on connect failure, allowing retry', async () => {
        createClientMock.mockImplementationOnce((callback) => {
            queueMicrotask(() => callback(new Error('no display')));
            return { on: jest.fn() };
        });

        await expect(service.isAvailable()).resolves.toBe(false);
        await expect(service.isAvailable()).resolves.toBe(true);
        expect(createClientMock).toHaveBeenCalledTimes(2);
    });

    it('dispose terminates the connection', async () => {
        await service.createChildWindow(1, {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        });

        service.dispose();
        await Promise.resolve();
        await Promise.resolve();

        expect(display.client.terminate).toHaveBeenCalled();
    });

    it('dispose before any connection is a no-op', () => {
        expect(() => service.dispose()).not.toThrow();
        expect(createClientMock).not.toHaveBeenCalled();
    });
});
