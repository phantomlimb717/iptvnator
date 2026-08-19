import { PlayerContentInfo } from './portal-playback.interface';

export type ExternalPlayerName = 'mpv' | 'vlc';

export type ExternalPlayerSessionStatus =
    'launching' | 'opened' | 'playing' | 'error' | 'closed';

export interface ExternalPlayerSession {
    id: string;
    player: ExternalPlayerName;
    status: ExternalPlayerSessionStatus;
    title: string;
    thumbnail?: string | null;
    streamUrl: string;
    contentInfo?: PlayerContentInfo;
    startedAt: string;
    updatedAt: string;
    error?: string;
    canClose: boolean;
    /** Exact failed replacement displaced by this restored live session. */
    restoredFromSessionId?: string;
    /**
     * True when this VLC session's video is reparented into the app window
     * (`--drawable-xid`) rather than shown in VLC's own OS window. Always
     * false/absent for MPV. Drives whether the renderer mounts the embedded
     * viewport that reserves screen space and reports bounds back.
     */
    embedded?: boolean;
}
