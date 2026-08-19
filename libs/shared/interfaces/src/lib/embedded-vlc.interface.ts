/**
 * On-screen rectangle (CSS pixels as measured by the renderer) that the
 * embedded VLC child X11 window is sized/positioned to match. Shape mirrors
 * `EmbeddedMpvBounds` — kept as its own type since embedded VLC is a
 * standalone, much smaller feature (no sessionId: only one embedded VLC
 * window can exist at a time).
 */
export interface EmbeddedVlcBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface EmbeddedVlcSupport {
    supported: boolean;
    platform: string;
    reason?: string;
}
