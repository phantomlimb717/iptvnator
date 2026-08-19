import { join } from 'path';
import { getIptvnatorLogsDirectory } from '@iptvnator/shared/database';
import { RotatingFileLogger } from './rotating-file-log.service';

let appLogger: RotatingFileLogger | null = null;
let vlcLogger: RotatingFileLogger | null = null;
let consoleFileLoggingInstalled = false;

function timestamp(): string {
    return new Date().toISOString();
}

function formatLogArg(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    if (value instanceof Error) {
        return `${value.name}: ${value.message}`;
    }
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

export function getAppLogger(): RotatingFileLogger {
    if (!appLogger) {
        appLogger = new RotatingFileLogger(
            join(getIptvnatorLogsDirectory(), 'iptvnator.log')
        );
    }
    return appLogger;
}

/** VLC's own stdout/stderr, kept separate from the app's own log. */
export function getVlcLogger(): RotatingFileLogger {
    if (!vlcLogger) {
        vlcLogger = new RotatingFileLogger(
            join(getIptvnatorLogsDirectory(), 'vlc.log')
        );
    }
    return vlcLogger;
}

/**
 * Tees console.log/warn/error to `~/.iptvnator/logs/iptvnator.log` so
 * diagnostics survive a desktop-icon launch (no terminal to read stdout
 * from) without needing any of the opt-in `IPTVNATOR_TRACE_*` flags set.
 * Call once, from main-process startup only — never from a module that
 * tests import, since it permanently reassigns `console.*`.
 */
export function installConsoleFileLogging(): void {
    if (consoleFileLoggingInstalled) {
        return;
    }
    consoleFileLoggingInstalled = true;

    (['log', 'warn', 'error'] as const).forEach((level) => {
        const original = console[level].bind(console);
        console[level] = (...args: unknown[]) => {
            original(...args);
            getAppLogger().write(
                `[${timestamp()}] [${level.toUpperCase()}] ${args
                    .map(formatLogArg)
                    .join(' ')}`
            );
        };
    });
}
