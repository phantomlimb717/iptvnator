/**
 * Coverage for `toggleEmbeddedVlcPause`/`seekEmbeddedVlc`: the RC-backed
 * transport controls the embedded VLC viewport uses, since a VLC window
 * reparented into another app's window does not receive VLC's own
 * keyboard/mouse hotkeys.
 */
jest.mock('electron', () => ({
    ipcMain: { handle: jest.fn() },
}));

jest.mock('child_process', () => ({
    spawn: jest.fn(),
}));

jest.mock('net', () => ({
    createConnection: jest.fn(),
    createServer: jest.fn(),
}));

jest.mock('../app', () => ({
    __esModule: true,
    default: { mainWindow: null },
}));

jest.mock('../services/app-log.service', () => ({
    getVlcLogger: jest.fn(() => ({ write: jest.fn(), close: jest.fn() })),
    getAppLogger: jest.fn(() => ({ write: jest.fn(), close: jest.fn() })),
    installConsoleFileLogging: jest.fn(),
}));

jest.mock('./embedded-vlc-session', () => ({
    destroyActiveEmbeddedVlcWindow: jest.fn(),
    destroyEmbeddedVlcWindow: jest.fn(),
    isEmbeddedVlcWindowActive: jest.fn(() => false),
    prepareEmbeddedVlcWindow: jest.fn(),
    setEmbeddedVlcBounds: jest.fn(),
}));

jest.mock('../services/store.service', () => ({
    VLC_PLAYER_ARGUMENTS: 'VLC_PLAYER_ARGUMENTS',
    VLC_PLAYER_PATH: 'VLC_PLAYER_PATH',
    VLC_REUSE_INSTANCE: 'VLC_REUSE_INSTANCE',
    store: { get: jest.fn(), set: jest.fn() },
}));

import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { createConnection, createServer } from 'net';
import { store, VLC_PLAYER_PATH } from '../services/store.service';
import { prepareEmbeddedVlcWindow } from './embedded-vlc-session';
import {
    openVlcPlayer,
    seekEmbeddedVlc,
    shutdownVlcSession,
    toggleEmbeddedVlcPause,
} from './vlc-session.service';

const spawnMock = spawn as unknown as jest.Mock;
const streamUrl = 'https://example.com/stream.m3u8';

function createMockChildProcess(): ChildProcess {
    return Object.assign(new EventEmitter(), {
        killed: false,
        kill: jest.fn(() => true),
        stderr: null,
        stdout: null,
        unref: jest.fn(),
    }) as unknown as ChildProcess;
}

async function waitForSpawnCallCount(count: number): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        if (spawnMock.mock.calls.length >= count) {
            return;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`Expected ${count} player spawn calls`);
}

function installScriptedRcSocketMock(): { writes: string[] } {
    const writes: string[] = [];
    (createConnection as unknown as jest.Mock).mockImplementation(() => {
        const socket = Object.assign(new EventEmitter(), {
            destroyed: false,
            write: jest.fn((data: string) => {
                writes.push(data.trim());
                setImmediate(() => socket.emit('data', Buffer.from('> ')));
                return true;
            }),
            destroy: jest.fn(() => {
                socket.destroyed = true;
            }),
        });
        setImmediate(() => socket.emit('connect'));
        return socket;
    });
    return { writes };
}

describe('embedded VLC transport controls', () => {
    let consoleErrorSpy: jest.SpyInstance;
    // A test's own openVlcPlayer() call leaves position polling running on
    // a real (unmocked) timer once its content has `contentInfo` set, since
    // this file never emits a process exit. Without ending it here, the
    // next test's `closeSessionIfLive()` call for the still-"active"
    // previous session (see vlc-session.service.ts) — or, previously, the
    // dangling interval itself — would send stray RC writes into whichever
    // test happens to be running when the real timer fires, polluting its
    // `writes` assertions. Set by each test to whatever process it spawns.
    let currentProc: ChildProcess | null = null;

    beforeEach(() => {
        jest.clearAllMocks();
        currentProc = null;
        consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
        (store.get as unknown as jest.Mock).mockImplementation(
            (key: string, fallback?: unknown) =>
                key === VLC_PLAYER_PATH ? '/usr/bin/vlc' : fallback
        );
        (createServer as unknown as jest.Mock).mockImplementation(() => ({
            unref: jest.fn(),
            on: jest.fn(),
            listen: (_port: number, _host: string, cb: () => void) => cb(),
            address: () => ({ port: 43210 }),
            close: (cb?: () => void) => cb?.(),
        }));
    });

    afterEach(() => {
        if (currentProc && !(currentProc as { killed?: boolean }).killed) {
            currentProc.emit('exit', 0);
        }
        shutdownVlcSession();
        consoleErrorSpy.mockRestore();
    });

    it('is a no-op when no embedded VLC session is active', async () => {
        const { writes } = installScriptedRcSocketMock();

        await toggleEmbeddedVlcPause();
        await seekEmbeddedVlc(30);

        expect(writes).toEqual([]);
    });

    it('routes pause/seek to the active embedded session RC port', async () => {
        (prepareEmbeddedVlcWindow as jest.Mock).mockResolvedValue(4242);
        const { writes } = installScriptedRcSocketMock();
        const proc = createMockChildProcess();
        currentProc = proc;
        spawnMock.mockReturnValueOnce(proc);

        const openPromise = openVlcPlayer({
            title: 'Embedded',
            url: streamUrl,
            embedded: true,
            contentInfo: {
                contentXtreamId: 1,
                contentType: 'episode',
                playlistId: 'playlist-1',
            },
        });
        await waitForSpawnCallCount(1);
        proc.emit('spawn');
        await openPromise;

        await toggleEmbeddedVlcPause();
        await seekEmbeddedVlc(45.9);

        expect(writes).toEqual(['pause', 'seek 45']);
    });

    it('floors and clamps the seek target at 0', async () => {
        (prepareEmbeddedVlcWindow as jest.Mock).mockResolvedValue(4242);
        const { writes } = installScriptedRcSocketMock();
        const proc = createMockChildProcess();
        currentProc = proc;
        spawnMock.mockReturnValueOnce(proc);

        const openPromise = openVlcPlayer({
            title: 'Embedded',
            url: streamUrl,
            embedded: true,
            contentInfo: {
                contentXtreamId: 1,
                contentType: 'episode',
                playlistId: 'playlist-1',
            },
        });
        await waitForSpawnCallCount(1);
        proc.emit('spawn');
        await openPromise;

        await seekEmbeddedVlc(-5);

        expect(writes).toEqual(['seek 0']);
    });

    it('stops routing once the embedded session closes', async () => {
        (prepareEmbeddedVlcWindow as jest.Mock).mockResolvedValue(4242);
        const { writes } = installScriptedRcSocketMock();
        const proc = createMockChildProcess();
        currentProc = proc;
        spawnMock.mockReturnValueOnce(proc);

        const openPromise = openVlcPlayer({
            title: 'Embedded',
            url: streamUrl,
            embedded: true,
            contentInfo: {
                contentXtreamId: 1,
                contentType: 'episode',
                playlistId: 'playlist-1',
            },
        });
        await waitForSpawnCallCount(1);
        proc.emit('spawn');
        await openPromise;

        proc.emit('exit', 0);
        writes.length = 0;

        await toggleEmbeddedVlcPause();

        expect(writes).toEqual([]);
    });

    it('does not route to a plain, non-embedded VLC session', async () => {
        const { writes } = installScriptedRcSocketMock();
        const proc = createMockChildProcess();
        currentProc = proc;
        spawnMock.mockReturnValueOnce(proc);

        const openPromise = openVlcPlayer({
            title: 'Plain',
            url: streamUrl,
            contentInfo: {
                contentXtreamId: 1,
                contentType: 'episode',
                playlistId: 'playlist-1',
            },
        });
        await waitForSpawnCallCount(1);
        proc.emit('spawn');
        await openPromise;
        writes.length = 0;

        await toggleEmbeddedVlcPause();

        expect(writes).toEqual([]);
    });
});
