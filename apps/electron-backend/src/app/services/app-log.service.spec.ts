import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { IPTVNATOR_E2E_DATA_DIR_ENV } from '@iptvnator/shared/database';

describe('app-log.service', () => {
    let dataDir: string;
    let originalEnvValue: string | undefined;

    beforeEach(() => {
        jest.resetModules();
        dataDir = mkdtempSync(join(tmpdir(), 'iptvnator-app-log-'));
        originalEnvValue = process.env[IPTVNATOR_E2E_DATA_DIR_ENV];
        process.env[IPTVNATOR_E2E_DATA_DIR_ENV] = dataDir;
    });

    afterEach(() => {
        if (originalEnvValue === undefined) {
            delete process.env[IPTVNATOR_E2E_DATA_DIR_ENV];
        } else {
            process.env[IPTVNATOR_E2E_DATA_DIR_ENV] = originalEnvValue;
        }
        rmSync(dataDir, { force: true, recursive: true });
    });

    it('returns the same logger instance across calls', async () => {
        const { getAppLogger, getVlcLogger } = await import(
            './app-log.service'
        );

        expect(getAppLogger()).toBe(getAppLogger());
        expect(getVlcLogger()).toBe(getVlcLogger());
        expect(getAppLogger()).not.toBe(getVlcLogger());
    });

    it('writes the app and VLC logs under the data root logs directory', async () => {
        const { getAppLogger, getVlcLogger } = await import(
            './app-log.service'
        );

        getAppLogger().write('app line');
        getVlcLogger().write('vlc line');
        await getAppLogger().close();
        await getVlcLogger().close();

        expect(
            readFileSync(join(dataDir, 'logs', 'iptvnator.log'), 'utf8')
        ).toBe('app line\n');
        expect(readFileSync(join(dataDir, 'logs', 'vlc.log'), 'utf8')).toBe(
            'vlc line\n'
        );
    });

    it('tees console.log/warn/error to the app log without silencing the original', async () => {
        const { getAppLogger, installConsoleFileLogging } = await import(
            './app-log.service'
        );
        const originalLog = console.log;
        const logSpy = jest.spyOn(console, 'log');

        try {
            installConsoleFileLogging();
            console.log('hello', { a: 1 });
            await getAppLogger().close();

            expect(logSpy).toHaveBeenCalledWith('hello', { a: 1 });
            const contents = readFileSync(
                join(dataDir, 'logs', 'iptvnator.log'),
                'utf8'
            );
            expect(contents).toContain('[LOG] hello {"a":1}');
        } finally {
            console.log = originalLog;
        }
    });

    it('only installs the console tee once', async () => {
        const { installConsoleFileLogging } = await import(
            './app-log.service'
        );

        installConsoleFileLogging();
        const wrapped = console.log;
        installConsoleFileLogging();

        expect(console.log).toBe(wrapped);
    });
});
