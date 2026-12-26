import { defineConfig } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const emptyShim = path.resolve(__dirname, 'src/shims/empty.js');

// Optionally embed a developer Telegram app key supplied via GitHub Secrets
// (TELEGRAM_API_ID / TELEGRAM_API_HASH) so regular users never have to enter API keys.
function encodeBuiltinApiKey() {
  const clean = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
  const id = clean(process.env.TELEGRAM_API_ID);
  const hash = clean(process.env.TELEGRAM_API_HASH).toLowerCase();
  if (!id && !hash) return null;
  if (!/^\d{4,15}$/.test(id)) {
    console.warn(`[MeghSilo build] TELEGRAM_API_ID invalid (length=${id.length}, digitsOnly=${/^\d+$/.test(id)})`);
    return null;
  }
  if (!/^[0-9a-f]{32}$/.test(hash)) {
    console.warn(`[MeghSilo build] TELEGRAM_API_HASH invalid (length=${hash.length}, hexOnly=${/^[0-9a-f]+$/.test(hash)})`);
    return null;
  }
  const mask = 0x5a;
  const src = Buffer.from(JSON.stringify({ id, hash }), 'utf8');
  const out = Buffer.alloc(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] ^ ((mask + i * 7) & 0xff);
  console.log('[MeghSilo build] Built-in Telegram API key embedded successfully.');
  return out.toString('base64');
}

const BUILTIN_KEY = encodeBuiltinApiKey();

export default defineConfig({
  base: './',
  plugins: [
    nodePolyfills({
      include: ['buffer', 'process', 'events', 'stream', 'util', 'path', 'os', 'crypto', 'string_decoder', 'constants', 'vm'],
      globals: {
        Buffer: true,
        global: true,
        process: true,
      },
      protocolImports: true,
    }),
  ],
  define: {
    global: 'globalThis',
    __MEGHSILO_BUILTIN_KEY__: JSON.stringify(BUILTIN_KEY),
  },
  resolve: {
    alias: {
      fs: emptyShim,
      net: emptyShim,
      tls: emptyShim,
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
    sourcemap: false,
    chunkSizeWarningLimit: 3000,
    commonjsOptions: {
      transformMixedEsModules: true,
    },
  },
  optimizeDeps: {
    include: ['buffer', 'big-integer', 'qrcode', 'telegram'],
  },
});
