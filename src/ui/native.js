// Capacitor native integrations (StatusBar, BackButton, Filesystem, Share) with web fallbacks.
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { StatusBar, Style } from '@capacitor/status-bar';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function applyStatusBarTheme(theme) {
  const colors = {
    midnight: '#17212b',
    oled: '#000000',
    light: '#ffffff',
  };
  const bg = colors[theme] || colors.midnight;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', bg);
  if (!Capacitor.isNativePlatform()) return;
  try {
    await StatusBar.setStyle({ style: theme === 'light' ? Style.Light : Style.Dark });
    await StatusBar.setBackgroundColor({ color: bg });
  } catch {}
}

export async function initNativeUI(onBack, onResume, onPause) {
  if (!Capacitor.isNativePlatform()) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && onResume) onResume();
      else if (document.visibilityState === 'hidden' && onPause) onPause();
    });
    return;
  }
  try {
    await StatusBar.setStyle({ style: Style.Dark });
    await StatusBar.setBackgroundColor({ color: '#17212b' });
  } catch {}
  try {
    CapApp.addListener('backButton', () => {
      const handled = onBack ? onBack() : false;
      if (!handled) CapApp.minimizeApp();
    });
  } catch {}
  try {
    CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive && onResume) onResume();
      else if (!isActive && onPause) onPause();
    });
  } catch {}
}

export async function saveBlobToDevice(blob, fileName) {
  if (Capacitor.isNativePlatform()) {
    const data = await blobToBase64(blob);
    const safePath = `MeghSilo/${fileName}`;
    await Filesystem.writeFile({
      path: safePath,
      data,
      directory: Directory.Documents,
      recursive: true,
    });
    return `Documents/${safePath}`;
  }
  // Web fallback
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return fileName;
}

export async function shareBlob(blob, fileName) {
  if (Capacitor.isNativePlatform()) {
    const data = await blobToBase64(blob);
    const res = await Filesystem.writeFile({
      path: fileName,
      data,
      directory: Directory.Cache,
      recursive: true,
    });
    await Share.share({
      title: fileName,
      url: res.uri,
      dialogTitle: `Share ${fileName}`,
    });
    return;
  }
  if (navigator.share) {
    const file = new File([blob], fileName, { type: blob.type || 'application/octet-stream' });
    await navigator.share({ files: [file], title: fileName });
    return;
  }
  await saveBlobToDevice(blob, fileName);
}

/** Shares a text/link using Android's native share sheet (or Web Share API on iPhone/web). */
export async function shareTextLink({ title, text, url }) {
  if (Capacitor.isNativePlatform()) {
    await Share.share({
      title: title || 'Share Link',
      text: text || '',
      url: url || '',
      dialogTitle: title || 'Share Link',
    });
    return true;
  }
  if (navigator.share) {
    await navigator.share({ title, text, url });
    return true;
  }
  return false;
}

/** Copies text safely across Android WebView (falls back to execCommand when Clipboard API denies write). */
export async function copyTextSafe(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch {
    return false;
  }
}

/**
 * Returns a reliable playable URL for video/audio inside Android WebView.
 * Uses a temporary cache file + Capacitor.convertFileSrc so hardware video decoding
 * and seeking work cleanly (much more reliable than blob: URLs for MP4/MOV/MKV).
 */
export async function cacheBlobForPlayback(blob, fileName) {
  if (Capacitor.isNativePlatform() && blob.size <= 150 * 1024 * 1024) {
    try {
      const data = await blobToBase64(blob);
      const safe = 'preview_' + Date.now() + '_' + fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const res = await Filesystem.writeFile({
        path: safe,
        data,
        directory: Directory.Cache,
        recursive: true,
      });
      return {
        url: Capacitor.convertFileSrc(res.uri),
        cleanup: () => {
          Filesystem.deleteFile({ path: safe, directory: Directory.Cache }).catch(() => {});
        },
      };
    } catch {}
  }
  const url = URL.createObjectURL(blob);
  return {
    url,
    cleanup: () => URL.revokeObjectURL(url),
  };
}
