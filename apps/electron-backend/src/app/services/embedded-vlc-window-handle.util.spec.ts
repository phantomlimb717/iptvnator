import { parseX11WindowHandle } from './embedded-vlc-window-handle.util';

describe('parseX11WindowHandle', () => {
    it('returns null for an empty buffer', () => {
        expect(parseX11WindowHandle(Buffer.alloc(0))).toBeNull();
    });

    it('returns null for a value of 0 (invalid XID)', () => {
        expect(parseX11WindowHandle(Buffer.from([0, 0, 0, 0]))).toBeNull();
    });

    it('returns null for a value of 1 (Wayland-without-X11 placeholder)', () => {
        expect(parseX11WindowHandle(Buffer.from([1, 0, 0, 0]))).toBeNull();
    });

    it('reads a little-endian 32-bit XID from a 4+ byte buffer', () => {
        const buffer = Buffer.alloc(8);
        buffer.writeUInt32LE(0x1234, 0);
        expect(parseX11WindowHandle(buffer)).toBe(0x1234);
    });

    it('reads from a buffer shorter than 4 bytes', () => {
        expect(parseX11WindowHandle(Buffer.from([5, 0]))).toBe(5);
    });
});
