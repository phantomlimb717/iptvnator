import {
    createWriteStream,
    existsSync,
    renameSync,
    statSync,
    WriteStream,
} from 'fs';

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Minimal append-only file logger with a single-backup rotation (no
 * external logging dependency — this app's log volume doesn't warrant
 * one). Kept deliberately dumb: a logger must never be the reason the app
 * crashes, so every filesystem operation here is best-effort.
 */
export class RotatingFileLogger {
    private stream: WriteStream | null = null;

    constructor(private readonly filePath: string) {}

    write(line: string): void {
        try {
            this.ensureStream().write(`${line}\n`);
        } catch {
            // Logging must never throw into the caller.
        }
    }

    /** Resolves once buffered writes are actually flushed to disk. */
    close(): Promise<void> {
        const stream = this.stream;
        this.stream = null;
        if (!stream) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            stream.end(() => resolve());
        });
    }

    private ensureStream(): WriteStream {
        if (this.stream) {
            return this.stream;
        }

        this.rotateIfOversized();
        this.stream = createWriteStream(this.filePath, { flags: 'a' });
        // An unhandled 'error' event on a stream is an uncaught exception —
        // a missing log directory or a full disk must not crash the app.
        this.stream.on('error', () => undefined);
        return this.stream;
    }

    private rotateIfOversized(): void {
        try {
            if (!existsSync(this.filePath)) {
                return;
            }
            if (statSync(this.filePath).size < MAX_LOG_FILE_BYTES) {
                return;
            }
            renameSync(this.filePath, `${this.filePath}.old`);
        } catch {
            // A failed rotation must not block logging — worst case the
            // file keeps growing past the soft cap.
        }
    }
}
