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

export async function initNativeUI(onBack) {
  if (!Capacitor.isNativePlatform()) return;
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
}

export async function saveBlobToDevice(blob, fileName) {
  if (Capacitor.isNativePlatform()) {
    const data = await blobToBase64(blob);
    const safePath = `Tele2Drive/${fileName}`;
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
