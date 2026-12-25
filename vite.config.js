import { defineConfig } from 'vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const emptyShim = path.resolve(__dirname, 'src/shims/empty.js');

// Optionally embed a developer Telegram app key supplied via GitHub Secrets
// (TELEGRAM_API_ID / TELEGRAM_API_HASH) so regular users never have to enter API keys.
function encodeBuiltinApiKey() {
  const id = String(process.env.TELEGRAM_API_ID || '').trim();
  const hash = String(process.env.TELEGRAM_API_HASH || '').trim().toLowerCase();
  if (!/^\d{5,12}$/.test(id) || !/^[0-9a-f]{32}$/.test(hash)) return null;
  const mask = 0x5a;
  const payload = JSON.stringify({ id, hash });
  const bytes = Buffer.from(payload, 'utf8').map((b, i) => b ^ ((mask + i * 7) & 0xff));
  return bytes.toString('base64');
}

const BUILTIN_KEY = encodeBuiltinApiKey();

export default defineConfig({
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
    __SKYGRAM_BUILTIN_KEY__: JSON.stringify(BUILTIN_KEY),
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
