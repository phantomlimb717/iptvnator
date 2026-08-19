import { screen } from 'electron';
import { EmbeddedVlcBounds } from '@iptvnator/shared/interfaces';
import App from '../app';
import { toNativeViewBounds } from '../services/embedded-mpv-bounds.util';
import { embeddedVlcX11HostService } from '../services/embedded-vlc-x11-host.service';
import { parseX11WindowHandle } from '../services/embedded-vlc-window-handle.util';

/** The child X11 window the currently-running embedded VLC draws into, if any. */
let embeddedVlcChildWid: number | null = null;

// Created with a near-zero size so a brief window between spawn and the
// renderer's first real bounds report never flashes full-window video; the
// viewport component's ResizeObserver reports the real size within a frame.
const DEFAULT_EMBEDDED_VLC_BOUNDS: EmbeddedVlcBounds = {
    x: 0,
    y: 0,
    width: 2,
    height: 2,
};

function resolveEmbeddedVlcParentXid(): number | null {
    if (!App.mainWindow || App.mainWindow.isDestroyed()) {
        return null;
    }
    return parseX11WindowHandle(App.mainWindow.getNativeWindowHandle());
}

/**
 * Renderer bounds arrive in CSS pixels; the X11 child window is positioned
 * in physical pixels (`XMoveResizeWindow`/`CreateWindow`), so at page zoom
 * or display scale ≠ 100% (e.g. a 1.25x HiDPI monitor) raw CSS values land
 * the video at a fraction of its real size/position — the same class of
 * bug #1145 already fixed for Embedded MPV's native-view engines. Reuses
 * that fix directly (`toNativeViewBounds`) rather than re-deriving the
 * rounding-edge-cases math: both live in this same Nx project
 * (`electron-backend`), so this isn't a cross-project boundary import, and
 * the bounds shape (`{x,y,width,height}`) is identical.
 */
function scaleEmbeddedVlcBounds(bounds: EmbeddedVlcBounds): EmbeddedVlcBounds {
    return toNativeViewBounds(bounds, {
        platform: process.platform,
        zoomFactor: getMainWindowZoomFactor(),
        displayScaleFactor: getMainWindowScaleFactor(),
    });
}

function getMainWindowZoomFactor(): number {
    try {
        if (!App.mainWindow || App.mainWindow.isDestroyed()) {
            return 1;
        }
        return App.mainWindow.webContents.getZoomFactor();
    } catch {
        return 1;
    }
}

function getMainWindowScaleFactor(): number {
    try {
        if (!App.mainWindow || App.mainWindow.isDestroyed()) {
            return 1;
        }
        return screen.getDisplayMatching(App.mainWindow.getBounds())
            .scaleFactor;
    } catch {
        return 1;
    }
}

/** True while a VLC process is currently drawing into an embedded window. */
export function isEmbeddedVlcWindowActive(): boolean {
    return embeddedVlcChildWid !== null;
}

export async function destroyEmbeddedVlcWindow(
    wid: number | null
): Promise<void> {
    if (wid === null) {
        return;
    }
    if (embeddedVlcChildWid === wid) {
        embeddedVlcChildWid = null;
    }
    await embeddedVlcX11HostService.destroyWindow(wid);
}

/** Destroys whichever embedded VLC window is currently active, if any. */
export async function destroyActiveEmbeddedVlcWindow(): Promise<void> {
    await destroyEmbeddedVlcWindow(embeddedVlcChildWid);
}

/** Applied to whichever embedded VLC window is currently active, if any. */
export async function setEmbeddedVlcBounds(
    bounds: EmbeddedVlcBounds
): Promise<void> {
    if (embeddedVlcChildWid === null) {
        return;
    }
    await embeddedVlcX11HostService.setBounds(
        embeddedVlcChildWid,
        scaleEmbeddedVlcBounds(bounds)
    );
}

/**
 * Creates (or replaces) the child X11 window VLC will draw into. Returns
 * `null` on any failure — the caller falls back to a normal, non-embedded
 * VLC window rather than failing playback outright.
 */
export async function prepareEmbeddedVlcWindow(): Promise<number | null> {
    const parentXid = resolveEmbeddedVlcParentXid();
    if (parentXid === null) {
        console.error(
            'Embedded VLC requires Electron to run under X11 or Xwayland; falling back to a normal VLC window.'
        );
        return null;
    }

    try {
        const previousWid = embeddedVlcChildWid;
        const wid = await embeddedVlcX11HostService.createChildWindow(
            parentXid,
            scaleEmbeddedVlcBounds(DEFAULT_EMBEDDED_VLC_BOUNDS)
        );
        embeddedVlcChildWid = wid;
        if (previousWid !== null && previousWid !== wid) {
            await embeddedVlcX11HostService.destroyWindow(previousWid);
        }
        return wid;
    } catch (error) {
        console.error('Failed to create embedded VLC window:', error);
        return null;
    }
}
