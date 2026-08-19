/**
 * Coverage for `recoverFromVlcStall`: VLC can freeze mid-playback (frame
 * stuck, position not advancing) while its RC interface still reports
 * `state playing` and its HTTP connection stays open, so `--http-reconnect`
 * never fires. This is the escalating seek-nudge recovery for that case.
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

import { EventEmitter } from 'events';
import { createConnection } from 'net';
import {
    createVlcStallState,
    recoverFromVlcStall,
} from './vlc-session.service';

const PORT = 43210;

/** Scripts RC responses per command so `status`/`seek` can be told apart. */
function installScriptedRcSocketMock(
    respond: (command: string) => string
): { writes: string[] } {
    const writes: string[] = [];
    (createConnection as unknown as jest.Mock).mockImplementation(() => {
        const socket = Object.assign(new EventEmitter(), {
            destroyed: false,
            write: jest.fn((data: string) => {
                const command = data.trim();
                writes.push(command);
                const response = respond(command);
                setImmediate(() => socket.emit('data', Buffer.from(response)));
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

function respondPlaying(command: string): string {
    if (command === 'status') {
        return '( state playing )\n> ';
    }
    return '> ';
}

function respondPaused(command: string): string {
    if (command === 'status') {
        return '( state paused )\n> ';
    }
    return '> ';
}

describe('recoverFromVlcStall', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('does nothing before the backward-nudge threshold', async () => {
        const { writes } = installScriptedRcSocketMock(respondPlaying);
        const state = createVlcStallState();
        state.stalledPollCount = 2;

        await recoverFromVlcStall(PORT, 100, state);

        expect(writes).toEqual([]);
        expect(state.nudgeStage).toBe(0);
    });

    it('nudges backward into already-buffered data at the first threshold', async () => {
        const { writes } = installScriptedRcSocketMock(respondPlaying);
        const state = createVlcStallState();
        state.stalledPollCount = 3;

        await recoverFromVlcStall(PORT, 100, state);

        expect(writes).toEqual(['status', 'seek 98']);
        expect(state.nudgeStage).toBe(1);
    });

    it('clamps the backward nudge at 0 near the start of the stream', async () => {
        const { writes } = installScriptedRcSocketMock(respondPlaying);
        const state = createVlcStallState();
        state.stalledPollCount = 3;

        await recoverFromVlcStall(PORT, 1, state);

        expect(writes).toEqual(['status', 'seek 0']);
    });

    it('nudges forward past the stuck point at the second threshold', async () => {
        const { writes } = installScriptedRcSocketMock(respondPlaying);
        const state = createVlcStallState();
        state.stalledPollCount = 6;
        state.nudgeStage = 1;

        await recoverFromVlcStall(PORT, 100, state);

        expect(writes).toEqual(['status', 'seek 105']);
        expect(state.nudgeStage).toBe(2);
    });

    it('stops attempting recovery after the give-up threshold', async () => {
        const { writes } = installScriptedRcSocketMock(respondPlaying);
        const state = createVlcStallState();
        state.stalledPollCount = 9;
        state.nudgeStage = 2;

        await recoverFromVlcStall(PORT, 100, state);

        // Checks state once (to log/confirm) but issues no further seek.
        expect(writes).toEqual(['status']);
        expect(state.nudgeStage).toBe(2);
    });

    it('does not nudge a genuinely paused VLC', async () => {
        const { writes } = installScriptedRcSocketMock(respondPaused);
        const state = createVlcStallState();
        state.stalledPollCount = 3;

        await recoverFromVlcStall(PORT, 100, state);

        expect(writes).toEqual(['status']);
        expect(state.nudgeStage).toBe(0);
    });

    it('never checks state or nudges between thresholds', async () => {
        const { writes } = installScriptedRcSocketMock(respondPlaying);
        const state = createVlcStallState();

        for (const count of [1, 2, 4, 5, 7, 8]) {
            state.stalledPollCount = count;
            await recoverFromVlcStall(PORT, 100, state);
        }

        expect(writes).toEqual([]);
    });
});
