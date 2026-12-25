// Optional file encryption compatible byte-for-byte with Tele2Drive desktop (src/cifra.js).
// - Each file is encrypted with AES-256-CTR (16-byte IV, big-endian 128-bit counter).
// - The 32-byte master key is stored in index.meta.cifra wrapped with the user's password
//   via scrypt (N=32768, r=8, p=1, dkLen=32) + AES-256-GCM (12-byte IV, 16-byte tag).
import { scrypt } from '@noble/hashes/scrypt';
import { sha256 } from '@noble/hashes/sha256';
import { gcm, ctr } from '@noble/ciphers/aes';

const SCRYPT_PARAMS = { N: 1 << 15, r: 8, p: 1, dkLen: 32 };
const ID_PREFIX = new TextEncoder().encode('teledisco-id');

function bytesToBase64(bytes) {
  let bin = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, len)));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function randomBytes(n) {
  const buf = new Uint8Array(n);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function deriveKey(password, saltBytes) {
  const pwd = new TextEncoder().encode(String(password).normalize('NFC'));
  return scrypt(pwd, saltBytes, SCRYPT_PARAMS);
}

/** Short key fingerprint matching Tele2Drive desktop idChave(). */
export function keyId(masterKey) {
  return bytesToHex(sha256(concatBytes(ID_PREFIX, masterKey))).slice(0, 16);
}

/** Creates a new random master key and wrapped vault object for index.meta.cifra. */
export function createVault(password) {
  const key = randomBytes(32);
  return { key, vault: wrapKey(key, password) };
}

export function wrapKey(masterKey, password) {
  if (!password || String(password).length < 6) {
    throw new Error('The password must be at least 6 characters.');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const derived = deriveKey(password, salt);
  // @noble/ciphers gcm.encrypt appends the 16-byte authentication tag to ciphertext
  const sealed = gcm(derived, iv).encrypt(masterKey);
  const cipherText = sealed.subarray(0, sealed.length - 16);
  const tag = sealed.subarray(sealed.length - 16);
  return {
    v: 1,
    id: keyId(masterKey),
    sal: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    chave: bytesToBase64(cipherText),
    tag: bytesToBase64(tag),
    at: Date.now(),
  };
}

/** Unwraps index.meta.cifra with the password. Throws code='SENHA' on wrong password. */
export function openVault(vault, password) {
  try {
    const salt = base64ToBytes(vault.sal);
    const iv = base64ToBytes(vault.iv);
    const cipherText = base64ToBytes(vault.chave);
    const tag = base64ToBytes(vault.tag);
    const derived = deriveKey(password, salt);
    const sealed = concatBytes(cipherText, tag);
    return gcm(derived, iv).decrypt(sealed);
  } catch {
    throw Object.assign(new Error('Wrong encryption password.'), { code: 'SENHA' });
  }
}

/** 128-bit big-endian CTR counter at byte offset (matches OpenSSL/Node aes-256-ctr). */
export function counterAt(ivBytes, offset) {
  const ivHex = bytesToHex(ivBytes);
  const blockIndex = BigInt(Math.floor(offset / 16));
  const next = (BigInt('0x' + ivHex) + blockIndex) % (1n << 128n);
  return hexToBytes(next.toString(16).padStart(32, '0'));
}

/** Encrypts or decrypts a slice starting at byte `offset` in the file. */
export function applyCTR(masterKey, ivB64, offset, data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (!bytes.length) return bytes;
  const iv = base64ToBytes(ivB64);
  const blockCtr = counterAt(iv, offset);
  const skip = offset % 16;
  const cipher = ctr(masterKey, blockCtr);
  if (!skip) return cipher.encrypt(bytes);
  const padded = new Uint8Array(skip + bytes.length);
  padded.set(bytes, skip);
  return cipher.encrypt(padded).subarray(skip);
}

/** Streaming encryptor for a single uploaded part. */
export function createEncryptor(masterKey) {
  const iv = randomBytes(16);
  const ivB64 = bytesToBase64(iv);
  let pos = 0;
  return {
    iv: ivB64,
    encrypt(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      const out = applyCTR(masterKey, ivB64, pos, bytes);
      pos += bytes.length;
      return out;
    },
  };
}

export { bytesToBase64, base64ToBytes };
