import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { IndexStore } from '../src/core/index-store.js';
import { mesclarIndices, migrarCategorias, categoria, nomeSeguro } from '../src/core/sync.js';
import { keyId, createVault, openVault, wrapKey, applyCTR, createEncryptor } from '../src/core/crypto-vault.js';
import { isNewerVersion, detectAppUpdate } from '../src/core/updater.js';
import { TelegramStorage, parseInviteHash } from '../src/core/telegram-client.js';
import { createPinRecord, verifyPin, isPathHidden } from '../src/core/security.js';
import { evaluateLocalLicense, maskCode, normalizeCode } from '../src/core/license.js';

const require = createRequire(import.meta.url);
const desktopCifraPath = fileURLToPath(new URL('../../Tele2Drive/src/cifra.js', import.meta.url));
const desktopCifra = fs.existsSync(desktopCifraPath) ? require(desktopCifraPath) : null;

console.log('1) Testing IndexStore compatibility...');
const idx = new IndexStore(null);
idx.mkdir('/Documents');
idx.putFile('/Documents/hello.txt', { size: 12, parts: [{ msgId: 101, size: 12 }], mtime: 1000 });
const json = idx.toJSON();
assert.equal(json.app, 'xerife-teledisco');
assert.equal(json.version, 1);
assert.equal(idx.stats().files, 1);
assert.equal(idx.stats().dirs, 1);
assert.equal(idx.childCount('/Documents'), 1);
assert.equal(idx.childCount('/Missing'), 0);
assert.equal(idx.detailedStats(), idx.detailedStats()); // cached by rev
assert.equal(idx.search('hello').length, 1);

idx.move('/Documents/hello.txt', '/Documents/renamed.txt', false);
assert.equal(idx.get('/Documents/hello.txt'), null);
assert.ok(idx.get('/Documents/renamed.txt'));
assert.ok(idx.meta.tombstones['/documents/hello.txt']);

idx.remove('/Documents/renamed.txt');
assert.equal(idx.stats().files, 0);
console.log('   OK');

console.log('2) Testing 3-way merge (mesclarIndices)...');
const base = {
  app: 'xerife-teledisco',
  version: 1,
  rev: 1,
  nodes: [
    { path: '/', type: 'dir', mtime: 1, ctime: 1 },
    { path: '/a.txt', type: 'file', size: 10, parts: [{ msgId: 1, size: 10 }], mtime: 100, ctime: 100 },
    { path: '/del.txt', type: 'file', size: 5, parts: [{ msgId: 2, size: 5 }], mtime: 100, ctime: 100 },
  ],
  meta: {},
};
const local = {
  ...base,
  rev: 2,
  nodes: [
    ...base.nodes,
    { path: '/mobile.jpg', type: 'file', size: 20, parts: [{ msgId: 3, size: 20 }], mtime: 200, ctime: 200 },
  ],
};
const remote = {
  ...base,
  rev: 3,
  nodes: [
    { path: '/', type: 'dir', mtime: 1, ctime: 1 },
    { path: '/a.txt', type: 'file', size: 10, parts: [{ msgId: 1, size: 10 }], mtime: 100, ctime: 100 },
    { path: '/desktop.pdf', type: 'file', size: 99, parts: [{ msgId: 4, size: 99 }], mtime: 300, ctime: 300 },
  ],
  meta: { tombstones: { '/del.txt': 250 } },
};
const merged = mesclarIndices(base, local, remote);
const paths = merged.json.nodes.map((n) => n.path).sort();
assert.deepEqual(paths, ['/a.txt', '/desktop.pdf', '/mobile.jpg']);
assert.equal(merged.igualAoRemoto, false);
console.log('   OK');

console.log('3) Testing categories, safe names & legacy migration...');
assert.equal(categoria('photo.JPG'), 'Photos');
assert.equal(categoria('clip.mp4'), 'Videos');
assert.equal(categoria('track.flac'), 'Music');
assert.equal(categoria('notes.pdf'), 'Documents');
assert.equal(categoria('app.apk'), 'Programs');
assert.equal(categoria('backup.7z'), 'Archives');
assert.equal(categoria('blob.xyz'), 'Other');
assert.equal(nomeSeguro('a:b/c?d*.txt'), 'a_b_c_d_.txt');
const migIdx = new IndexStore(null);
migIdx.mkdirp('/Telegram/Saved Messages/Fotos', true);
migIdx.putFile('/Telegram/Saved Messages/Fotos/pic.jpg', { size: 100, parts: [{ msgId: 9, size: 100 }], mtime: 500 });
assert.equal(migrarCategorias(migIdx), 1);
assert.ok(migIdx.get('/Telegram/Saved Messages/Photos/pic.jpg'));
console.log('   OK');

console.log('4) Testing byte-for-byte encryption compatibility (Node crypto & desktop cifra.js)...');
const password = 'CorrectHorseBatteryStaple!2026';
const sample = new Uint8Array(4096);
for (let i = 0; i < sample.length; i++) sample[i] = (i * 31 + 17) & 0xff;

// Standalone mobile vault + streaming CTR round-trip
const mVault = createVault(password);
const mUnlocked = openVault(mVault.vault, password);
assert.equal(keyId(mUnlocked), keyId(mVault.key));

const mEnc = createEncryptor(mVault.key);
const part1 = mEnc.encrypt(sample.subarray(0, 1003));
const part2 = mEnc.encrypt(sample.subarray(1003));
const mCipher = new Uint8Array(part1.length + part2.length);
mCipher.set(part1, 0);
mCipher.set(part2, part1.length);

// Verify against standard Node.js crypto AES-256-CTR (same as Tele2Drive desktop)
const nodeDec = crypto.createDecipheriv('aes-256-ctr', Buffer.from(mVault.key), Buffer.from(mEnc.iv, 'base64'));
assert.deepEqual(new Uint8Array(nodeDec.update(Buffer.from(mCipher))), sample);

// Unaligned slice decryption (offset = 53, length = 777)
const mPlainSlice = applyCTR(mUnlocked, mEnc.iv, 53, mCipher.subarray(53, 53 + 777));
assert.deepEqual(mPlainSlice, sample.subarray(53, 53 + 777));

// Wrong password rejected
assert.throws(() => openVault(mVault.vault, 'wrong-pass'), { code: 'SENHA' });

// Password change (rewrap) opens cleanly
const rewrapped = wrapKey(mVault.key, 'NewPassword#999');
assert.equal(keyId(openVault(rewrapped, 'NewPassword#999')), keyId(mVault.key));

// Optional direct cross-check against sibling Tele2Drive desktop repo when present locally
if (desktopCifra) {
  const dVault = desktopCifra.criarCofre(password);
  const mKey = openVault(dVault.cofre, password);
  assert.equal(keyId(mKey), desktopCifra.idChave(dVault.chave));

  const dEnc = desktopCifra.novoCifrador(dVault.chave);
  const dCipher = new Uint8Array(dEnc.cifrar(Buffer.from(sample)));
  assert.deepEqual(applyCTR(mKey, dEnc.iv, 0, dCipher), sample);

  const dKey = desktopCifra.abrirCofre(rewrapped, 'NewPassword#999');
  assert.equal(desktopCifra.idChave(dKey), keyId(mVault.key));
  console.log('   OK (including direct Tele2Drive desktop cross-check)');
} else {
  console.log('   OK (standalone CI mode)');
}

console.log('5) Testing updater version comparison & update detection...');
assert.equal(isNewerVersion('0.2.1', '0.2.0'), true);
assert.equal(isNewerVersion('v1.0.0', '0.9.9'), true);
assert.equal(isNewerVersion('0.2.0', '0.2.0'), false);
assert.equal(isNewerVersion('0.1.9', '0.2.0'), false);

// Fresh install (no session, no lastSeenVersion) -> silent record
const fresh = detectAppUpdate({}, '0.5.0', 1000);
assert.equal(fresh.changed, true);
assert.equal(fresh.justUpdated, false);
assert.equal(fresh.lastSeenVersion, '0.5.0');
assert.equal(fresh.lastUpdatedAt, 1000);

// Existing user upgrading from a pre-tracking build (has session, no lastSeenVersion)
const legacy = detectAppUpdate({ session: 'abc' }, '0.5.0', 2000);
assert.equal(legacy.changed, true);
assert.equal(legacy.justUpdated, true);
assert.equal(legacy.previousVersion, null);

// Normal version upgrade
const upg = detectAppUpdate({ session: 'abc', lastSeenVersion: '0.4.4' }, '0.5.0', 3000);
assert.equal(upg.changed, true);
assert.equal(upg.justUpdated, true);
assert.equal(upg.previousVersion, '0.4.4');
assert.equal(upg.lastUpdatedAt, 3000);

// Same version -> no change
const same = detectAppUpdate({ session: 'abc', lastSeenVersion: '0.5.0', lastSeenVersionCode: 14 }, '0.5.0', 4000, 14);
assert.equal(same.changed, false);
assert.equal(same.justUpdated, false);

// Same versionName but newer Android versionCode -> still detected!
const codeBump = detectAppUpdate({ session: 'abc', lastSeenVersion: '0.5.1', lastSeenVersionCode: 15 }, '0.5.1', 5000, 16);
assert.equal(codeBump.changed, true);
assert.equal(codeBump.justUpdated, true);
console.log('   OK');

console.log('6) Testing upload chunk alignment & byte-for-byte integrity...');
{
  const TOTAL = 1_350_123; // ~1.35 MB (3 parts: 512KB, 512KB, 301,547B)
  const original = new Uint8Array(TOTAL);
  for (let i = 0; i < TOTAL; i++) original[i] = (i * 73 + (i >> 8) * 19 + 7) & 0xff;

  const sentParts = new Map();
  let finalized = null;
  const fakeTg = Object.create(TelegramStorage.prototype);
  fakeTg.peer = { fake: true };
  fakeTg._msgCache = new Map();
  fakeTg.client = {
    session: { dcId: 1 },
    async getSender() {
      return {
        async send(req) {
          assert.equal(req.bytes.byteOffset, 0, 'uploaded Buffer must have byteOffset 0');
          sentParts.set(req.filePart, new Uint8Array(req.bytes));
          return true;
        },
      };
    },
    async sendFile(_target, opts) {
      finalized = opts.file;
      return { id: 999 };
    },
  };

  const uploader = fakeTg.novoEnvio({ nome: 'test.jpg', tamanho: TOTAL });
  // Feed awkward non-512KB slices to prove the accumulator aligns parts strictly
  const slices = [100_000, 233_333, 600_000, 12_345, 404_445];
  let pos = 0;
  for (const len of slices) {
    await uploader.pushChunk(original.subarray(pos, pos + len));
    pos += len;
  }
  assert.equal(pos, TOTAL);
  const res = await uploader.finish('test caption');
  assert.equal(res.msgId, 999);
  assert.equal(res.size, TOTAL);
  assert.equal(finalized.parts, 3);

  // Every non-final part MUST be exactly 524,288 bytes (Telegram requirement)
  assert.equal(sentParts.get(0).length, 524288);
  assert.equal(sentParts.get(1).length, 524288);
  assert.equal(sentParts.get(2).length, TOTAL - 524288 * 2);

  // Reassembled bytes must match original byte-for-byte
  const reassembled = new Uint8Array(TOTAL);
  let outPos = 0;
  for (let i = 0; i < finalized.parts; i++) {
    reassembled.set(sentParts.get(i), outPos);
    outPos += sentParts.get(i).length;
  }
  assert.deepEqual(reassembled, original);

  // Truncated upload MUST reject instead of saving a half-grey corrupted file
  const badUploader = fakeTg.novoEnvio({ nome: 'bad.jpg', tamanho: 10000 });
  await badUploader.pushChunk(new Uint8Array(4000));
  await assert.rejects(() => badUploader.finish('bad'), /Incomplete upload/);
}
console.log('   OK');

console.log('7) Testing App Lock PIN & Hidden Folders helpers...');
{
  assert.throws(() => createPinRecord('123'), /4 digits/);
  assert.throws(() => createPinRecord('abcd'), /4 digits/);
  const rec = createPinRecord('2580');
  assert.equal(rec.enabled, true);
  assert.notEqual(rec.hash, '2580');
  assert.equal(verifyPin(rec, '2580'), true);
  assert.equal(verifyPin(rec, '0000'), false);
  assert.equal(verifyPin({ enabled: false }, '2580'), false);

  const hidden = ['/Secret', '/Work/Private'];
  assert.equal(isPathHidden('/Secret', hidden), true);
  assert.equal(isPathHidden('/secret/photo.jpg', hidden), true);
  assert.equal(isPathHidden('/Work/Private/doc.pdf', hidden), true);
  assert.equal(isPathHidden('/Secret2', hidden), false);
  assert.equal(isPathHidden('/Work/Public', hidden), false);
  assert.equal(isPathHidden('/Secret', []), false);
}
console.log('   OK');

console.log('8) Testing Memories invite link parsing...');
{
  assert.equal(parseInviteHash('https://t.me/+AbCdEfGhIj12345'), 'AbCdEfGhIj12345');
  assert.equal(parseInviteHash('https://t.me/joinchat/ZzYyXxWw123456'), 'ZzYyXxWw123456');
  assert.equal(parseInviteHash('RawHash_12345678'), 'RawHash_12345678');
  assert.equal(parseInviteHash(''), null);
  assert.equal(parseInviteHash('https://example.com/nope'), null);
}
console.log('   OK');

console.log('9) Testing Single-Device Activation Code logic...');
{
  const now = Date.parse('2026-12-26T12:00:00Z');
  assert.equal(normalizeCode(' ms-ab12-cd34-ef56 '), 'MS-AB12-CD34-EF56');
  assert.equal(maskCode('MS-AB12-CD34-EF56'), 'MS-AB12-****-EF56');

  // Not activated yet -> locked before Telegram login
  assert.equal(evaluateLocalLicense(null, 'DEV-1', now).active, false);
  assert.equal(evaluateLocalLicense(null, 'DEV-1', now).reason, 'not_activated');

  // Valid bound license on same device
  const lic = { code: 'MS-AB12-CD34-EF56', deviceId: 'DEV-1', status: 'active', expiresAt: '2027-12-26' };
  const ok = evaluateLocalLicense(lic, 'DEV-1', now);
  assert.equal(ok.active, true);
  assert.ok(ok.daysLeft >= 365);

  // Copied license onto another device -> BLOCKED!
  assert.equal(evaluateLocalLicense(lic, 'DEV-2', now).active, false);
  assert.equal(evaluateLocalLicense(lic, 'DEV-2', now).reason, 'device_mismatch');

  // Disabled license -> BLOCKED!
  assert.equal(evaluateLocalLicense({ ...lic, status: 'disabled' }, 'DEV-1', now).active, false);

  // Expired license -> BLOCKED!
  assert.equal(evaluateLocalLicense({ ...lic, expiresAt: '2026-12-20' }, 'DEV-1', now).active, false);
  assert.equal(evaluateLocalLicense({ ...lic, expiresAt: '2026-12-20' }, 'DEV-1', now).reason, 'expired');
}
console.log('   OK');

console.log('\nAll compatibility tests passed!');
