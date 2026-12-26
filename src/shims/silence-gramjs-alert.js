// GramJS's TypeNotFoundError constructor unconditionally calls native browser alert()
// (even when GramJS itself immediately catches and ignores the error — e.g. MTProtoSender.js
// throws new TypeNotFoundError(0, Buffer.alloc(0)) for orphan RPC responses without a parent request).
// Intercept only those internal GramJS popups so they never freeze the Android WebView or PWA UI.
if (typeof window !== 'undefined' && typeof window.alert === 'function') {
  const originalAlert = window.alert.bind(window);
  window.alert = (msg) => {
    if (typeof msg === 'string' && msg.includes('Missing MTProto Entity')) {
      console.warn('[MeghSilo] Suppressed harmless GramJS alert:', msg);
      return;
    }
    return originalAlert(msg);
  };
}
