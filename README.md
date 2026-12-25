# MeghKeep (Android)

Unlimited personal cloud drive for Android powered by **Telegram MTProto (GramJS)** and built with **Capacitor** + **Vite**.

## Features

- **Unlimited Cloud Storage** — stores photos, videos, and files directly in your own private Telegram channel (auto-splits files over 1.9 GB).
- **100% Original Quality** — uploads raw unmodified bytes (`forceDocument: true`) with zero compression or resizing.
- **Photos Auto-Backup** — automatically backs up selected gallery albums when opening the app (Wi-Fi Only, Include Videos, per-album scanning, duplicate ledger, clean Re-upload option).
- **Instant Gallery Lightbox** — full-screen pinch-to-zoom (1×–5×), double-tap zoom, swipe navigation, hardware-accelerated video playback, delete button, and detailed File Info sheet (`ⓘ`) with resolution & megapixels.
- **Persistent 300 MB Cache & Side Thumbnails** — List view side thumbnails, 3-column Gallery Grid view, lazy loading, and instant `0ms` preview for cached and local photos.
- **Optional AES-256-CTR Encryption** — encrypt files on-device before uploading to Telegram.
- **One-Tap In-App Updates** — automatic rate-limit-free update checks via GitHub Releases (`latest.json`).

## Local Development

```bash
npm install
npm test
npm run build
npm run cap:sync
```

Not affiliated with Telegram.
