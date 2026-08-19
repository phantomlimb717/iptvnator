import x11, { X11Display } from 'x11';
import { EmbeddedVlcBounds } from '@iptvnator/shared/interfaces';

/**
 * Owns the single X11 connection used to create/resize/destroy the child
 * window VLC's `--drawable-xid` draws its video into. Pure-JS protocol
 * client (`x11` npm package) — no native compilation, kept fully separate
 * from the `embedded_mpv` native addon so this feature cannot regress it.
 */
export class EmbeddedVlcX11HostService {
    private displayPromise: Promise<X11Display> | null = null;

    async isAvailable(): Promise<boolean> {
        try {
            await this.connect();
            return true;
        } catch {
            return false;
        }
    }

    async createChildWindow(
        parentXid: number,
        bounds: EmbeddedVlcBounds
    ): Promise<number> {
        const display = await this.connect();
        const X = display.client;
        const wid = X.AllocID();
        X.CreateWindow(
            wid,
            parentXid,
            Math.round(bounds.x),
            Math.round(bounds.y),
            Math.max(1, Math.round(bounds.width)),
            Math.max(1, Math.round(bounds.height)),
            0,
            0,
            0,
            0,
            { backgroundPixel: display.screen[0].black_pixel }
        );
        X.MapWindow(wid);
        return wid;
    }

    async setBounds(wid: number, bounds: EmbeddedVlcBounds): Promise<void> {
        const display = await this.connect();
        display.client.MoveResizeWindow(
            wid,
            Math.round(bounds.x),
            Math.round(bounds.y),
            Math.max(1, Math.round(bounds.width)),
            Math.max(1, Math.round(bounds.height))
        );
    }

    async destroyWindow(wid: number): Promise<void> {
        if (!this.displayPromise) {
            return;
        }
        try {
            const display = await this.displayPromise;
            display.client.DestroyWindow(wid);
        } catch {
            // Best-effort: the connection may already be gone (app
            // shutdown), or the window may already be destroyed.
        }
    }

    /** Closes the X11 connection. Call on app shutdown only. */
    dispose(): void {
        const pending = this.displayPromise;
        this.displayPromise = null;
        if (!pending) {
            return;
        }
        pending
            .then((display) => {
                try {
                    display.client.terminate();
                } catch {
                    // ignore
                }
            })
            .catch(() => undefined);
    }

    private connect(): Promise<X11Display> {
        if (!this.displayPromise) {
            this.displayPromise = new Promise<X11Display>(
                (resolve, reject) => {
                    const client = x11.createClient((err, display) => {
                        if (err) {
                            reject(
                                err instanceof Error
                                    ? err
                                    : new Error(String(err))
                            );
                            return;
                        }
                        resolve(display);
                    });
                    client.on('error', (error) => {
                        console.error(
                            '[Embedded VLC] X11 connection error:',
                            error
                        );
                    });
                }
            ).catch((error) => {
                this.displayPromise = null;
                throw error;
            });
        }
        return this.displayPromise;
    }
}

export const embeddedVlcX11HostService = new EmbeddedVlcX11HostService();
