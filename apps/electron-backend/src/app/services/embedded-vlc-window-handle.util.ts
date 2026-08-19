/**
 * Reads the X11 window id (XID) out of Electron's native window handle
 * Buffer on Linux. Mirrors the parsing in
 * `embedded-mpv-native.service.ts`'s `isInvalidLinuxWaylandWindowHandle()`
 * (kept as a small local copy rather than a shared export — that file is a
 * sensitive, already-oversized baselined file and this is the only other
 * caller).
 *
 * Returns `null` when the handle looks like a Wayland-without-X11 handle
 * (value <= 1), which Electron can hand back when running under native
 * Wayland with no Xwayland X11 window backing it.
 */
export function parseX11WindowHandle(handle: Buffer): number | null {
    if (handle.length === 0) {
        return null;
    }

    const value =
        handle.length >= 4
            ? handle.readUInt32LE(0)
            : handle.readUIntLE(0, handle.length);

    return value > 1 ? value : null;
}
