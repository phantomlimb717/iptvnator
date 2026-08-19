---
type: fix
area: playback
---

Fixed garbled/corrupted video in Embedded VLC on systems where VLC's default
GPU-accelerated video output fails inside the embedded window — playback now
forces a software-rendered fallback that works reliably there.
