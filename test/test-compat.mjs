import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { IndexStore } from '../src/core/index-store.js';
import { mesclarIndices, migrarCategorias, categoria, nomeSeguro } from '../src/core/sync.js';
import { keyId, createVault, openVault, wrapKey, applyCTR, createEncryptor } from '../src/core/crypto-vault.js';
import { isNewerVersion } from '../src/core/updater.js';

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

console.log('5) Testing updater version comparison...');
assert.equal(isNewerVersion('0.2.1', '0.2.0'), true);
assert.equal(isNewerVersion('v1.0.0', '0.9.9'), true);
assert.equal(isNewerVersion('0.2.0', '0.2.0'), false);
assert.equal(isNewerVersion('0.1.9', '0.2.0'), false);
console.log('   OK');

console.log('\nAll compatibility tests passed!');
