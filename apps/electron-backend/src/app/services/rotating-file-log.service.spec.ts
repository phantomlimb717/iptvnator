import {
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    truncateSync,
    writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RotatingFileLogger } from './rotating-file-log.service';

describe('RotatingFileLogger', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'iptvnator-log-'));
    });

    afterEach(() => {
        rmSync(dir, { force: true, recursive: true });
    });

    it('creates the file and appends written lines', async () => {
        const filePath = join(dir, 'test.log');
        const logger = new RotatingFileLogger(filePath);

        logger.write('first line');
        logger.write('second line');
        await logger.close();

        expect(readFileSync(filePath, 'utf8')).toBe(
            'first line\nsecond line\n'
        );
    });

    it('appends to an existing file across separate logger instances', async () => {
        const filePath = join(dir, 'test.log');
        const first = new RotatingFileLogger(filePath);
        first.write('a');
        await first.close();

        const second = new RotatingFileLogger(filePath);
        second.write('b');
        await second.close();

        expect(readFileSync(filePath, 'utf8')).toBe('a\nb\n');
    });

    it('rotates an oversized file to .old before writing further', async () => {
        const filePath = join(dir, 'test.log');
        writeFileSync(filePath, 'stale content');
        truncateSync(filePath, 6 * 1024 * 1024); // exceeds the 5 MB cap

        const logger = new RotatingFileLogger(filePath);
        logger.write('fresh line');
        await logger.close();

        expect(existsSync(`${filePath}.old`)).toBe(true);
        expect(readFileSync(filePath, 'utf8')).toBe('fresh line\n');
    });

    it('does not rotate a file under the size cap', async () => {
        const filePath = join(dir, 'test.log');
        writeFileSync(filePath, 'small\n');

        const logger = new RotatingFileLogger(filePath);
        logger.write('more');
        await logger.close();

        expect(existsSync(`${filePath}.old`)).toBe(false);
        expect(readFileSync(filePath, 'utf8')).toBe('small\nmore\n');
    });

    it('does not crash the process when the log directory is unwritable', async () => {
        const logger = new RotatingFileLogger(
            join(dir, 'missing-dir', 'test.log')
        );

        logger.write('x');
        // Give the stream a tick to emit its (now-handled) 'error' event —
        // an unhandled 'error' event on a Node stream is an uncaught
        // exception, which Jest would surface as a failure here.
        await new Promise((resolve) => setImmediate(resolve));
    });
});
