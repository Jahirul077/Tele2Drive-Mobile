import './shims/silence-gramjs-alert.js';
import './ui/styles.css';
import { Capacitor } from '@capacitor/core';
import { startApp } from './ui/app.js';

// Register lightweight Service Worker only on Web/iPhone PWA (not inside native Capacitor APK)
if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

startApp().catch((err) => {
  console.error('MeghSilo startup failed:', err);
});
