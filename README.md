# Tele2Drive Mobile (Android)

Android companion app for **[Tele2Drive](../Tele2Drive)** built with **Capacitor** + **Vite** + **GramJS (MTProto)**.
It connects to the **exact same private Telegram channel (`#teledisco-v1`)**, shares the **exact same index format** with 3-way merge, supports **folder ↔ private channel** sync, and is **byte-for-byte compatible** with Tele2Drive's optional **AES-256-CTR encryption vault**.

## Features

- **Same drive on PC & Phone** — automatically syncs with Windows Tele2Drive via the pinned `teledisco-indice.json` backup in your private `Tele2Drive` channel.
- **Phone & QR sign-in** — supports phone + OTP code + 2FA cloud password, or QR code scan.
- **Bring your own Telegram API key** — no personal `api_id`/`api_hash` is bundled. On first launch enter your own key from [my.telegram.org](https://my.telegram.org).
- **Full file management** — browse folders, search, upload files/photos/videos (auto-splits files over 1.9 GB into parts), preview images/videos/audio/text, save to `Documents/Tele2Drive`, share via Android Share sheet, rename, move, delete.
- **Folder channels & Telegram chat import** — restore/unlink folder channels and import media from Saved Messages, groups, and channels into `/Telegram/<chat>/`.
- **Optional AES-256 encryption** — unlock, enable, disable, or change the password of the exact same encryption vault used by Tele2Drive desktop.

## Build the Android APK (GitHub Actions — recommended)

No local Android Studio or Java SDK required!

1. Create a GitHub repository (private or public) and push this folder:
   ```bash
   git init
   git add .
   git commit -m "Initial Tele2Drive Mobile"
   git branch -M main
   git remote add origin https://github.com/<your-user>/Tele2Drive-Mobile.git
   git push -u origin main
   ```
2. Open your repository on GitHub → **Actions** tab → click the **Build Android APK** workflow run.
3. Once it finishes (green checkmark), scroll down to **Artifacts** and download **`Tele2Drive-Mobile-APK`**.
4. Extract the zip and install **`Tele2Drive-Mobile-debug.apk`** on your Android phone (enable *Install unknown apps* if prompted).

To publish a GitHub Release with the APK attached automatically, push a version tag:
```bash
git tag v0.1.0
git push origin v0.1.0
```

## Local Development

```bash
npm install
npm test          # runs offline compatibility tests (incl. desktop encryption cross-check)
npm run dev       # run mobile UI in browser
npm run build     # build production bundle into dist/
npm run cap:sync  # sync web assets into android/
```

If you have Android Studio installed locally, run `npx cap open android` after `npm run android:build` to build or debug directly.

## Credits

Based on [Tele2Drive](https://github.com/dimzfrantic/Tele2Drive) by **dimzfrantic** and [Xerife TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco) by **Xerife Tech**. Not affiliated with Telegram.
