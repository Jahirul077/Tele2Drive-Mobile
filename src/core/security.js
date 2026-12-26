// Salted SHA-256 PIN hashing & Hidden Folder helpers for MeghSilo App Lock.
import { sha256 } from '@noble/hashes/sha256';
import { keyOf } from './index-store.js';

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function makeSalt() {
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function hashPin(pin, salt) {
  const clean = String(pin || '').trim();
  const data = new TextEncoder().encode(`meghsilo-pin-v1:${salt}:${clean}`);
  return bytesToHex(sha256(data));
}

export function createPinRecord(pin) {
  const clean = String(pin || '').trim();
  if (!/^\d{4}$/.test(clean)) {
    throw new Error('PIN must be exactly 4 digits.');
  }
  const salt = makeSalt();
  return {
    enabled: true,
    salt,
    hash: hashPin(clean, salt),
    at: Date.now(),
  };
}

export function verifyPin(record, pin) {
  if (!record || !record.enabled || !record.salt || !record.hash) return false;
  return hashPin(pin, record.salt) === record.hash;
}

/** Returns true if `path` is inside any hidden folder (case-insensitive). */
export function isPathHidden(path, hiddenList) {
  if (!Array.isArray(hiddenList) || !hiddenList.length) return false;
  const k = keyOf(path);
  for (const h of hiddenList) {
    const hk = keyOf(h);
    if (k === hk || k.startsWith(hk + '/')) return true;
  }
  return false;
}
