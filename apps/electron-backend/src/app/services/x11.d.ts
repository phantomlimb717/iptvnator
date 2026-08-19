/**
 * Minimal ambient typings for the `x11` package (pure-JS X11 protocol
 * client, no bundled types) covering only the calls
 * `embedded-vlc-x11-host.service.ts` makes.
 */
declare module 'x11' {
    export interface X11Screen {
        root: number;
        white_pixel: number;
        black_pixel: number;
        pixel_width: number;
        pixel_height: number;
    }

    export interface X11Client {
        AllocID(): number;
        CreateWindow(
            wid: number,
            parent: number,
            x: number,
            y: number,
            width: number,
            height: number,
            borderWidth?: number,
            depth?: number,
            windowClass?: number,
            visual?: number,
            values?: Record<string, unknown>
        ): void;
        MapWindow(wid: number): void;
        UnmapWindow(wid: number): void;
        DestroyWindow(wid: number): void;
        MoveResizeWindow(
            wid: number,
            x: number,
            y: number,
            width: number,
            height: number
        ): void;
        terminate(): void;
        on(event: 'error', listener: (error: Error) => void): void;
        on(event: 'event', listener: (event: unknown) => void): void;
    }

    export interface X11Display {
        client: X11Client;
        screen: X11Screen[];
    }

    export function createClient(
        callback: (err: Error | null, display: X11Display) => void
    ): X11Client;
}
