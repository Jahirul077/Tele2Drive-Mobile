// Pure-Node.js MeghSilo License Server (zero external dependencies!)
// Serves:
//   - Public Website:      /
//   - Admin Dashboard:     /admin
//   - Public License API:  /api/config, /api/orders, /api/orders/status, /api/license/{activate,verify}
//   - Admin REST API:      /api/admin/{login,logout,overview,codes,orders,attempts,settings}
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'db.json');

const PORT = Number(process.env.PORT) || 8787;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin.password';
const ADMIN_MASTER_CODE_ENV = String(process.env.ADMIN_MASTER_CODE || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
const ADMIN_TG_BOT_TOKEN = process.env.ADMIN_TG_BOT_TOKEN || '';
const ADMIN_TG_CHAT_ID = process.env.ADMIN_TG_CHAT_ID || '';
const TOKEN_SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
// Permanent Cloud Storage (prevents data loss on Render Free Tier restarts/sleeps!)
// Supports BOTH Neon/PostgreSQL (primary) AND Google Sheets (live Excel backup) simultaneously.
const DATABASE_URL = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
const PG_KEY = String(process.env.PG_DB_KEY || 'meghsilo_license_db_v1').trim();
const SHEET_DB_URL = String(process.env.SHEET_DB_URL || '').trim();
const SHEET_DB_SECRET = String(process.env.SHEET_DB_SECRET || '').trim();
const UPSTASH_REDIS_REST_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_REDIS_REST_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const UPSTASH_KEY = String(process.env.UPSTASH_DB_KEY || 'meghsilo_license_db_v1').trim();
const ADMIN_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const USER_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.startsWith('8801') && digits.length === 13) digits = digits.slice(2);
  return digits;
}

function isValidBdPhone(phone) {
  return /^01[3-9]\d{8}$/.test(normalizePhone(phone));
}

function isValidTrxId(trx) {
  return /^[A-Z0-9]{6,20}$/.test(String(trx || '').trim().toUpperCase());
}

function hashUserPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password || ''), salt, 32);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyUserPassword(user, password) {
  if (!user?.salt || !user?.passHash) return false;
  const { hash } = hashUserPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(user.passHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createSignedToken(payloadObj, ttlMs) {
  const payload = Buffer.from(JSON.stringify({ ...payloadObj, exp: Date.now() + ttlMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySignedToken(token, expectedRole) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig || '');
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (Number(data.exp) <= Date.now()) return null;
    if (expectedRole && data.role !== expectedRole) return null;
    return data;
  } catch {
    return null;
  }
}

async function notifyAdminTelegram(text) {
  if (!ADMIN_TG_BOT_TOKEN || !ADMIN_TG_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${ADMIN_TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: ADMIN_TG_CHAT_ID, text }),
    });
  } catch {}
}

// Hash admin password at startup with scrypt for constant-time verification
const ADMIN_SALT = crypto.randomBytes(16);
const ADMIN_PASS_HASH = crypto.scryptSync(ADMIN_PASS, ADMIN_SALT, 32);

function verifyAdminPassword(username, password) {
  const userBuf = Buffer.from(String(username || ''));
  const targetUserBuf = Buffer.from(ADMIN_USER);
  const userMatch = userBuf.length === targetUserBuf.length && crypto.timingSafeEqual(userBuf, targetUserBuf);
  const hash = crypto.scryptSync(String(password || ''), ADMIN_SALT, 32);
  const passMatch = crypto.timingSafeEqual(hash, ADMIN_PASS_HASH);
  return userMatch && passMatch;
}

function createAdminToken() {
  return createSignedToken({ role: 'admin', u: ADMIN_USER }, ADMIN_TOKEN_TTL_MS);
}

function verifyAdminToken(token) {
  const data = verifySignedToken(token, 'admin');
  return !!(data && data.u === ADMIN_USER);
}

function createUserToken(user) {
  return createSignedToken({ role: 'user', uid: user.id, phone: user.phone }, USER_TOKEN_TTL_MS);
}

function getUserFromReq(req, fallbackToken = '') {
  const auth = req.headers.authorization || '';
  const tok = fallbackToken || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
  const data = verifySignedToken(tok, 'user');
  if (!data?.phone) return null;
  return db.users?.[data.phone] || null;
}

function requireUser(req, res) {
  const user = getUserFromReq(req);
  if (!user) {
    sendJson(res, 401, { error: 'Please sign in to your account first.' });
    return null;
  }
  return user;
}

function defaultDb() {
  return {
    settings: {
      appName: 'MeghSilo',
      priceBdt: 500,
      priceLabel: '৳500 / year',
      durationDays: 365,
      bkash: '01XXXXXXXXX (Send Money)',
      bkashEnabled: true,
      nagad: '01XXXXXXXXX (Send Money)',
      nagadEnabled: true,
      rocket: '',
      rocketEnabled: false,
      supportUrl: 'https://t.me/YourUsername',
      apkUrl: 'https://github.com/Jahirul077/MeghSilo/releases/latest/download/MeghSilo.apk',
      pwaUrl: 'https://jahirul077.github.io/MeghSilo/',
      sheetViewUrl: '',
      adminCode: ADMIN_MASTER_CODE_ENV || '',
      adminCodeLastSeenAt: null,
    },
    users: {}, // normalized phone (01XXXXXXXXX) -> { id, name, phone, email, salt, passHash, createdAt }
    codes: {}, // KEY (MS-XXXX-XXXX-XXXX) -> ...
    orders: [], // [{ id, name, phone, method, trxId, amount, status: pending|approved|rejected, code, reason, createdAt, updatedAt }]
    resets: [], // [{ id, phone, name, note, status: pending|completed, createdAt }]
    attempts: [], // [{ at, code, deviceId, deviceName, platform, ip, reason }]
  };
}

function normalizeDb(parsed) {
  const base = defaultDb();
  if (!parsed || typeof parsed !== 'object') return base;
  const settings = { ...base.settings, ...(parsed.settings || {}) };
  if (/github\.com\/Jahirul077\/Tele2Drive-Mobile\//i.test(String(settings.apkUrl || ''))) {
    settings.apkUrl = 'https://github.com/Jahirul077/MeghSilo/releases/latest/download/MeghSilo.apk';
  }
  if (/jahirul077\.github\.io\/Tele2Drive-Mobile\/?/i.test(String(settings.pwaUrl || ''))) {
    settings.pwaUrl = 'https://jahirul077.github.io/MeghSilo/';
  }
  return {
    ...base,
    ...parsed,
    users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
    codes: parsed.codes && typeof parsed.codes === 'object' ? parsed.codes : {},
    orders: Array.isArray(parsed.orders) ? parsed.orders : [],
    resets: Array.isArray(parsed.resets) ? parsed.resets : [],
    attempts: Array.isArray(parsed.attempts) ? parsed.attempts : [],
    settings,
  };
}

function hasAnyData(d) {
  if (!d || typeof d !== 'object') return false;
  return Object.keys(d.users || {}).length > 0
    || (Array.isArray(d.orders) && d.orders.length > 0)
    || Object.keys(d.codes || {}).length > 0;
}

function mergeDbs(baseDb, incomingDb) {
  const a = normalizeDb(baseDb);
  const b = normalizeDb(incomingDb);
  const ordersById = new Map();
  for (const o of a.orders) if (o?.id) ordersById.set(o.id, o);
  for (const o of b.orders) if (o?.id) ordersById.set(o.id, o);
  const resetsById = new Map();
  for (const r of a.resets) if (r?.id) resetsById.set(r.id, r);
  for (const r of b.resets) if (r?.id) resetsById.set(r.id, r);
  const attemptSeen = new Set();
  const attempts = [];
  for (const at of [...b.attempts, ...a.attempts]) {
    const k = `${at.at}|${at.code}|${at.deviceId}|${at.reason}`;
    if (!attemptSeen.has(k)) {
      attemptSeen.add(k);
      attempts.push(at);
    }
  }
  attempts.sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')));
  if (attempts.length > 500) attempts.length = 500;
  return normalizeDb({
    settings: { ...a.settings, ...b.settings },
    users: { ...a.users, ...b.users },
    codes: { ...a.codes, ...b.codes },
    orders: [...ordersById.values()],
    resets: [...resetsById.values()],
    attempts,
  });
}

function writeLocalDb(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, DB_PATH);
}

function ensureDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) {
    const initial = defaultDb();
    writeLocalDb(initial);
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    return normalizeDb(parsed);
  } catch {
    const fallback = defaultDb();
    writeLocalDb(fallback);
    return fallback;
  }
}

let db = null;
const HAS_PG = !!DATABASE_URL;
const HAS_UPSTASH = !!(UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN);
const HAS_SHEET = !!SHEET_DB_URL;
const CLOUD_CONFIGURED = HAS_PG || HAS_UPSTASH || HAS_SHEET;

let pgPool = null;
let pgSchemaReady = false;
let cloudLoaded = !CLOUD_CONFIGURED;
let cloudDirty = false;
let cloudInFlight = false;
let cloudLastSyncedAt = null;
let cloudLastError = null;
let cloudRetryTimer = null;
let cloudFlushTimer = null;
let activeFlushPromise = null;

function getStorageStatus() {
  const providers = [];
  if (HAS_PG) providers.push('postgres');
  if (HAS_UPSTASH) providers.push('upstash');
  if (HAS_SHEET) providers.push('google_sheet');
  const persistentDisk = DATA_DIR === '/data' || process.env.PERSISTENT_DISK === 'true';
  return {
    configured: CLOUD_CONFIGURED,
    providers,
    primary: providers[0] || (persistentDisk ? 'persistent_disk' : 'ephemeral_local'),
    isPersistent: CLOUD_CONFIGURED || persistentDisk,
    loaded: cloudLoaded,
    lastSyncedAt: cloudLastSyncedAt,
    lastError: cloudLastError,
    pending: cloudDirty || cloudInFlight,
  };
}

async function getPgPool() {
  if (!HAS_PG) return null;
  if (pgPool) return pgPool;
  const mod = await import('pg');
  const Pool = mod.Pool || mod.default?.Pool;
  if (!Pool) throw new Error('Could not load pg.Pool — make sure Build Command runs npm install.');
  const needsSsl = /sslmode=require|neon\.tech|supabase\.co|amazonaws\.com|render\.com|railway\.app/i.test(DATABASE_URL)
    || process.env.PG_SSL === 'true';
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    max: 3,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });
  return pgPool;
}

async function ensurePgSchema(pool) {
  if (pgSchemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS meghsilo_store (
      key TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS ms_accounts (
      phone TEXT PRIMARY KEY,
      name TEXT,
      email TEXT,
      orders_count INT DEFAULT 0,
      active_code TEXT,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS ms_orders (
      id TEXT PRIMARY KEY,
      name TEXT,
      phone TEXT,
      method TEXT,
      trx_id TEXT,
      amount NUMERIC,
      status TEXT,
      code TEXT,
      created_at TEXT
    );
    CREATE TABLE IF NOT EXISTS ms_codes (
      code TEXT PRIMARY KEY,
      customer_name TEXT,
      customer_phone TEXT,
      status TEXT,
      expires_at TEXT,
      device_name TEXT,
      platform TEXT,
      amount_paid NUMERIC,
      last_seen_at TEXT
    );
  `);
  pgSchemaReady = true;
}

async function pgGet() {
  const pool = await getPgPool();
  await ensurePgSchema(pool);
  const { rows } = await pool.query('SELECT data FROM meghsilo_store WHERE key = $1 LIMIT 1', [PG_KEY]);
  if (!rows.length || !rows[0].data) return { empty: true, db: null };
  const parsed = typeof rows[0].data === 'string' ? JSON.parse(rows[0].data) : rows[0].data;
  return { empty: false, db: normalizeDb(parsed) };
}

async function pgSet(snapshot) {
  const pool = await getPgPool();
  await ensurePgSchema(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO meghsilo_store (key, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [PG_KEY, JSON.stringify(snapshot)]
    );

    const orders = Array.isArray(snapshot.orders) ? snapshot.orders : [];
    const users = Object.values(snapshot.users || {});
    const codes = Object.values(snapshot.codes || {});

    // Keep human-readable SQL tables mirrored for easy viewing in Neon / TablePlus
    await client.query('DELETE FROM ms_accounts');
    for (const u of users) {
      const myOrders = orders.filter((o) => o.userPhone === u.phone || o.phone === u.phone || o.userId === u.id);
      const approved = myOrders.find((o) => o.status === 'approved' && o.code);
      await client.query(
        `INSERT INTO ms_accounts (phone, name, email, orders_count, active_code, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [String(u.phone || ''), String(u.name || ''), String(u.email || ''), myOrders.length, approved?.code || null, u.createdAt || null]
      );
    }

    await client.query('DELETE FROM ms_orders');
    for (const o of orders) {
      await client.query(
        `INSERT INTO ms_orders (id, name, phone, method, trx_id, amount, status, code, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [String(o.id || ''), String(o.name || ''), String(o.phone || ''), String(o.method || ''), String(o.trxId || ''), Number(o.amount) || 0, String(o.status || ''), o.code || null, o.createdAt || null]
      );
    }

    await client.query('DELETE FROM ms_codes');
    for (const c of codes) {
      const st = codePublicStatus(c);
      await client.query(
        `INSERT INTO ms_codes (code, customer_name, customer_phone, status, expires_at, device_name, platform, amount_paid, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [String(c.code || ''), String(c.customerName || ''), String(c.customerPhone || ''), st, c.expiresAt || null, c.deviceName || null, c.platform || null, Number(c.amountPaid) || 0, c.lastSeenAt || null]
      );
    }

    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function upstashGet() {
  const res = await fetchWithTimeout(`${UPSTASH_REDIS_REST_URL}/get/${encodeURIComponent(UPSTASH_KEY)}`, {
    headers: { Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}` },
  });
  if (!res.ok) throw new Error(`Upstash GET HTTP ${res.status}`);
  const data = await res.json();
  if (!data || data.result === null || data.result === undefined) return { empty: true, db: null };
  return { empty: false, db: normalizeDb(JSON.parse(data.result)) };
}

async function upstashSet(snapshot) {
  const res = await fetchWithTimeout(`${UPSTASH_REDIS_REST_URL}/set/${encodeURIComponent(UPSTASH_KEY)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'text/plain;charset=utf-8',
    },
    body: JSON.stringify(snapshot),
  });
  if (!res.ok) throw new Error(`Upstash SET HTTP ${res.status}`);
}

async function sheetGet() {
  const u = new URL(SHEET_DB_URL);
  if (SHEET_DB_SECRET) u.searchParams.set('secret', SHEET_DB_SECRET);
  const res = await fetchWithTimeout(u.toString(), { redirect: 'follow' }, 20000);
  if (!res.ok) throw new Error(`Google Sheet GET HTTP ${res.status}`);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Google Sheet returned non-JSON (check Web App access = Anyone).');
  }
  if (!data.ok) throw new Error(data.error || 'Google Sheet GET failed');
  if (typeof data.sheetUrl === 'string' && data.sheetUrl.startsWith('https://docs.google.com/spreadsheets/') && !db.settings.sheetViewUrl) {
    db.settings.sheetViewUrl = data.sheetUrl;
    writeLocalDb(db);
  }
  if (data.empty || !data.db) return { empty: true, db: null };
  return { empty: false, db: normalizeDb(data.db) };
}

async function sheetSet(snapshot) {
  const res = await fetchWithTimeout(SHEET_DB_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ secret: SHEET_DB_SECRET || undefined, db: snapshot }),
  }, 25000);
  if (!res.ok) throw new Error(`Google Sheet POST HTTP ${res.status}`);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Google Sheet POST returned non-JSON (check Web App access = Anyone).');
  }
  if (!data.ok) throw new Error(data.error || 'Google Sheet POST failed');
  if (typeof data.sheetUrl === 'string' && data.sheetUrl.startsWith('https://docs.google.com/spreadsheets/') && !db.settings.sheetViewUrl) {
    db.settings.sheetViewUrl = data.sheetUrl;
    writeLocalDb(db);
  }
}

async function pullFromCloud({ mergeLocal = false } = {}) {
  if (!CLOUD_CONFIGURED) return { ok: true, skipped: true };
  let remote = null;
  let anySucceeded = false;
  const errs = [];
  if (HAS_PG) {
    try {
      const r = await pgGet();
      anySucceeded = true;
      if (!r.empty && r.db) remote = r.db;
    } catch (e) {
      errs.push(`Postgres: ${e.message}`);
    }
  }
  if (!remote && HAS_UPSTASH) {
    try {
      const r = await upstashGet();
      anySucceeded = true;
      if (!r.empty && r.db) remote = r.db;
    } catch (e) {
      errs.push(`Upstash: ${e.message}`);
    }
  }
  if (!remote && HAS_SHEET) {
    try {
      const r = await sheetGet();
      anySucceeded = true;
      if (!r.empty && r.db) remote = r.db;
    } catch (e) {
      errs.push(`Sheet: ${e.message}`);
    }
  }
  // Only block cloud writes if EVERY configured provider failed to read
  if (!anySucceeded) {
    cloudLastError = errs.join(' | ') || 'All cloud providers failed';
    throw new Error(cloudLastError);
  }
  cloudLoaded = true;
  cloudLastError = errs.length ? errs.join(' | ') : null;
  if (remote) {
    db = mergeLocal ? mergeDbs(remote, db) : remote;
    writeLocalDb(db);
    cloudLastSyncedAt = new Date().toISOString();
    return { ok: true, empty: false, warning: cloudLastError, users: Object.keys(db.users).length, orders: db.orders.length, codes: Object.keys(db.codes).length };
  }
  // At least one provider connected and genuinely empty (brand-new DB): safe to mark loaded!
  if (hasAnyData(db)) {
    cloudDirty = true;
    scheduleCloudFlush(100);
  }
  return { ok: true, empty: true, warning: cloudLastError, users: Object.keys(db.users).length, orders: db.orders.length, codes: Object.keys(db.codes).length };
}

async function loadCloudDbWithRetry(attempts = 3) {
  if (!CLOUD_CONFIGURED) return;
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await pullFromCloud({ mergeLocal: hasAnyData(db) });
      console.log(`Cloud DB loaded (${getStorageStatus().providers.join(' + ')}): ${r.users} accounts, ${r.orders} orders, ${r.codes} codes`);
      return;
    } catch (err) {
      console.error(`Cloud DB load attempt ${i}/${attempts} failed: ${err.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
  // Keep retrying in background without ever overwriting cloud with empty state
  clearInterval(cloudRetryTimer);
  cloudRetryTimer = setInterval(async () => {
    if (cloudLoaded) { clearInterval(cloudRetryTimer); cloudRetryTimer = null; return; }
    try {
      await pullFromCloud({ mergeLocal: true });
      clearInterval(cloudRetryTimer);
      cloudRetryTimer = null;
      if (cloudDirty) await flushCloudDbNow();
    } catch {}
  }, 20000);
  cloudRetryTimer.unref?.();
}

function scheduleCloudFlush(delayMs = 200) {
  if (!CLOUD_CONFIGURED) return;
  cloudDirty = true;
  if (cloudFlushTimer) clearTimeout(cloudFlushTimer);
  cloudFlushTimer = setTimeout(() => {
    cloudFlushTimer = null;
    flushCloudDbNow().catch(() => {});
  }, delayMs);
}

function flushCloudDbNow() {
  if (!CLOUD_CONFIGURED) return Promise.resolve({ ok: true, skipped: true });
  if (cloudFlushTimer) {
    clearTimeout(cloudFlushTimer);
    cloudFlushTimer = null;
  }
  if (activeFlushPromise) {
    cloudDirty = true;
    return activeFlushPromise;
  }
  activeFlushPromise = (async () => {
    cloudInFlight = true;
    try {
      // Safety: NEVER push an empty snapshot over an unread cloud DB!
      if (!cloudLoaded) {
        await pullFromCloud({ mergeLocal: true });
      }
      do {
        cloudDirty = false;
        const snapshot = JSON.parse(JSON.stringify(db));
        const errs = [];
        let okCount = 0;
        if (HAS_PG) {
          try { await pgSet(snapshot); okCount++; } catch (e) { errs.push(`Postgres: ${e.message}`); }
        }
        if (HAS_UPSTASH) {
          try { await upstashSet(snapshot); okCount++; } catch (e) { errs.push(`Upstash: ${e.message}`); }
        }
        if (HAS_SHEET) {
          try { await sheetSet(snapshot); okCount++; } catch (e) { errs.push(`Sheet: ${e.message}`); }
        }
        if (errs.length) {
          cloudLastError = errs.join(' | ');
          if (okCount === 0) {
            cloudDirty = true;
            throw new Error(cloudLastError);
          }
        } else {
          cloudLastError = null;
        }
        cloudLastSyncedAt = new Date().toISOString();
      } while (cloudDirty);
      return { ok: true, syncedAt: cloudLastSyncedAt };
    } catch (e) {
      cloudLastError = e.message;
      // Retry failed cloud write automatically in 15s
      if (!cloudFlushTimer) {
        cloudFlushTimer = setTimeout(() => {
          cloudFlushTimer = null;
          flushCloudDbNow().catch(() => {});
        }, 15000);
        cloudFlushTimer.unref?.();
      }
      return { ok: false, error: e.message };
    } finally {
      cloudInFlight = false;
      activeFlushPromise = null;
    }
  })();
  return activeFlushPromise;
}

function saveDb(next = db) {
  db = next;
  writeLocalDb(db);
  if (CLOUD_CONFIGURED) scheduleCloudFlush(150);
}

db = ensureDb();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I ambiguity
function generateCode() {
  const seg = () => {
    const bytes = crypto.randomBytes(4);
    let out = '';
    for (let i = 0; i < 4; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return out;
  };
  let code;
  do {
    code = `MS-${seg()}-${seg()}-${seg()}`;
  } while (db.codes[code]);
  return code;
}

function normalizeCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function parseExpiryEnd(val) {
  if (!val) return null;
  const s = String(val).trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T23:59:59.999Z`) : Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function toIsoDate(ms) {
  if (!ms || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function recordAttempt({ code, deviceId, deviceName, platform, ip, reason }) {
  db.attempts.unshift({
    at: new Date().toISOString(),
    code: normalizeCode(code),
    deviceId: String(deviceId || '').slice(0, 80),
    deviceName: String(deviceName || 'Unknown').slice(0, 80),
    platform: String(platform || 'unknown').slice(0, 30),
    ip: String(ip || '').slice(0, 64),
    reason: String(reason || 'denied'),
  });
  if (db.attempts.length > 500) db.attempts.length = 500;
}

function getClientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.trim()) return xf.split(',')[0].trim();
  return req.socket?.remoteAddress || '';
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}

function sendJson(res, status, data) {
  setCors(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function requireAdmin(req, res) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!verifyAdminToken(token)) {
    sendJson(res, 401, { error: 'Admin login required.' });
    return false;
  }
  return true;
}

function codePublicStatus(entry, now = Date.now()) {
  if (!entry) return 'not_found';
  if (!entry.active) return 'disabled';
  const expMs = parseExpiryEnd(entry.expiresAt);
  if (expMs && now > expMs) return 'expired';
  if (!entry.deviceId) return 'unused';
  return 'active';
}

function serveStatic(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    return;
  }
  setCors(res);
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
  fs.createReadStream(filePath).pipe(res);
}

function createCodeRecord({ durationDays, customerName, customerPhone, customerEmail, paymentMethod, trxId, amountPaid, note, orderId, expiresAt }) {
  const code = generateCode();
  const days = Math.max(1, Number(durationDays) || Number(db.settings.durationDays) || 365);
  const rec = {
    code,
    active: true,
    durationDays: days,
    createdAt: new Date().toISOString(),
    activatedAt: null,
    expiresAt: expiresAt ? toIsoDate(parseExpiryEnd(expiresAt)) : null,
    deviceId: null,
    deviceName: null,
    platform: null,
    appVersion: null,
    lastSeenAt: null,
    customerName: String(customerName || '').trim().slice(0, 80),
    customerPhone: String(customerPhone || '').trim().slice(0, 32),
    customerEmail: String(customerEmail || '').trim().slice(0, 120),
    paymentMethod: String(paymentMethod || '').trim().slice(0, 24),
    trxId: String(trxId || '').trim().toUpperCase().slice(0, 64),
    amountPaid: Number(amountPaid) || 0,
    note: String(note || '').trim().slice(0, 200),
    orderId: orderId || null,
    blockedAttempts: 0,
  };
  db.codes[code] = rec;
  return rec;
}

// ---------- Real-Time SSE Registry ----------
const licenseStreams = new Map(); // CODE -> Set<{ res, deviceId }>
const adminStreams = new Set(); // Set<res>
const userStreams = new Map(); // PHONE -> Set<res>

function pushUserUpdate(phone, type = 'updated') {
  const key = normalizePhone(phone);
  const set = userStreams.get(key);
  if (!set || !set.size) return;
  for (const res of [...set]) {
    writeSse(res, 'account', { type, at: new Date().toISOString() });
  }
}

function buildUserAccountPayload(user) {
  const now = Date.now();
  const phone = normalizePhone(user.phone);
  const orders = db.orders
    .filter((o) => normalizePhone(o.userPhone || o.phone) === phone || o.userId === user.id)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((o) => {
      const codeRec = o.code ? db.codes[o.code] : null;
      return {
        id: o.id,
        method: o.method,
        senderPhone: o.phone,
        trxId: o.trxId,
        amount: o.amount,
        status: o.status,
        reason: o.reason || '',
        code: o.status === 'approved' ? o.code : null,
        expiresAt: codeRec?.expiresAt || null,
        codeStatus: codeRec ? codePublicStatus(codeRec, now) : null,
        deviceName: codeRec?.deviceName || null,
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
      };
    });
  const hasApproved = orders.some((o) => o.status === 'approved' && o.code);
  const dlToken = hasApproved ? createSignedToken({ role: 'dl', uid: user.id }, 2 * 60 * 60 * 1000) : '';
  return {
    user: { id: user.id, name: user.name, phone: user.phone, email: user.email || '', createdAt: user.createdAt },
    hasApproved,
    apkUrl: hasApproved && db.settings.apkUrl ? `/download/MeghSilo.apk?t=${encodeURIComponent(dlToken)}` : null,
    pwaUrl: hasApproved ? db.settings.pwaUrl : null,
    orders,
  };
}

function writeSse(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {}
}

function isCodeOnline(code) {
  const set = licenseStreams.get(code);
  return !!(set && set.size > 0);
}

function onlineDeviceCount() {
  let count = 0;
  for (const set of licenseStreams.values()) {
    if (set.size > 0) count++;
  }
  return count;
}

function getAdminMasterCode() {
  return normalizeCode(db.settings.adminCode || ADMIN_MASTER_CODE_ENV || '');
}

function pushLicenseState(code) {
  const norm = normalizeCode(code);
  const set = licenseStreams.get(norm);
  if (!set || !set.size) return;
  const master = getAdminMasterCode();
  if (master && norm === master) {
    for (const client of [...set]) {
      writeSse(client.res, 'license', { ok: true, code: master, isAdmin: true, expiresAt: null, plan: 'Admin Master License' });
    }
    return;
  }
  const entry = db.codes[norm];
  const now = Date.now();
  for (const client of [...set]) {
    if (!entry) {
      writeSse(client.res, 'license', { ok: false, reason: 'not_found', error: 'Activation code was removed by admin.' });
    } else if (!entry.active) {
      writeSse(client.res, 'license', { ok: false, reason: 'disabled', error: 'This activation code has been disabled by admin.' });
    } else {
      const expMs = parseExpiryEnd(entry.expiresAt);
      if (expMs && now > expMs) {
        writeSse(client.res, 'license', { ok: false, reason: 'expired', expiresAt: entry.expiresAt, error: `This activation code expired on ${entry.expiresAt}.` });
      } else if (!entry.deviceId || entry.deviceId !== client.deviceId) {
        writeSse(client.res, 'license', { ok: false, reason: 'device_mismatch', error: 'Device binding was reset or changed by admin. Please re-activate.' });
      } else {
        writeSse(client.res, 'license', { ok: true, code: entry.code, expiresAt: entry.expiresAt, plan: `${entry.durationDays || 365}-Day License` });
      }
    }
  }
}

function pushAdminEvent(type, extra = {}) {
  if (!adminStreams.size) return;
  const payload = { type, at: new Date().toISOString(), onlineNow: onlineDeviceCount(), ...extra };
  for (const res of [...adminStreams]) {
    writeSse(res, 'update', payload);
  }
}

function pushOrderUpdate(order) {
  if (!order) return;
  pushUserUpdate(order.userPhone || order.phone, `order_${order.status}`);
}

// Keep proxies/CDNs alive with lightweight SSE ping every 25s
const sseHeartbeat = setInterval(() => {
  for (const set of licenseStreams.values()) {
    for (const c of set) {
      try { c.res.write(': ping\n\n'); } catch {}
    }
  }
  for (const set of userStreams.values()) {
    for (const res of set) {
      try { res.write(': ping\n\n'); } catch {}
    }
  }
  for (const res of adminStreams) {
    try { res.write(': ping\n\n'); } catch {}
  }
}, 25000);
sseHeartbeat.unref?.();

function handleLicenseCheck(mode, body, req, res) {
  const code = normalizeCode(body.code);
  const deviceId = String(body.deviceId || '').trim().slice(0, 80);
  const deviceName = String(body.deviceName || 'Unknown Device').trim().slice(0, 80);
  const platform = String(body.platform || 'unknown').trim().slice(0, 30);
  const appVersion = String(body.appVersion || '').trim().slice(0, 20);
  const ip = getClientIp(req);
  const now = Date.now();

  if (!code || !deviceId) {
    return sendJson(res, 400, { ok: false, reason: 'missing_fields', error: 'Activation code and device ID are required.' });
  }

  // Fixed Admin Master Code — never expires, editable anytime from /admin Settings or ADMIN_MASTER_CODE env
  const master = getAdminMasterCode();
  if (master && code === master) {
    db.settings.adminCodeLastSeenAt = new Date(now).toISOString();
    saveDb();
    return sendJson(res, 200, {
      ok: true,
      isAdmin: true,
      code: master,
      activatedAt: new Date(now).toISOString(),
      expiresAt: null,
      durationDays: 9999,
      deviceId,
      plan: 'Admin Master License',
    });
  }

  const entry = db.codes[code];
  if (!entry) {
    recordAttempt({ code, deviceId, deviceName, platform, ip, reason: 'invalid_code' });
    saveDb();
    return sendJson(res, 404, { ok: false, reason: 'invalid_code', error: 'Invalid activation code. Please check and try again.' });
  }

  if (!entry.active) {
    entry.blockedAttempts = (entry.blockedAttempts || 0) + 1;
    recordAttempt({ code, deviceId, deviceName, platform, ip, reason: 'disabled' });
    saveDb();
    return sendJson(res, 403, { ok: false, reason: 'disabled', error: 'This activation code has been disabled by admin.' });
  }

  const expMs = parseExpiryEnd(entry.expiresAt);
  if (expMs && now > expMs) {
    entry.blockedAttempts = (entry.blockedAttempts || 0) + 1;
    recordAttempt({ code, deviceId, deviceName, platform, ip, reason: 'expired' });
    saveDb();
    return sendJson(res, 403, {
      ok: false,
      reason: 'expired',
      expiresAt: entry.expiresAt,
      error: `This activation code expired on ${entry.expiresAt}. Please renew.`,
    });
  }

  // First activation binds the code strictly to THIS single device!
  if (!entry.deviceId) {
    if (mode === 'verify') {
      // Unbound code trying to verify without activating first
      entry.deviceId = deviceId;
      entry.deviceName = deviceName;
      entry.platform = platform;
      entry.activatedAt = new Date(now).toISOString();
      if (!entry.expiresAt) {
        entry.expiresAt = toIsoDate(now + (entry.durationDays || 365) * 86400000);
      }
    } else {
      entry.deviceId = deviceId;
      entry.deviceName = deviceName;
      entry.platform = platform;
      entry.activatedAt = new Date(now).toISOString();
      if (!entry.expiresAt) {
        entry.expiresAt = toIsoDate(now + (entry.durationDays || 365) * 86400000);
      }
    }
  } else if (entry.deviceId !== deviceId) {
    // BLOCKED! Another device attempted to reuse this code (e.g. shared code or SHAREit APK!)
    entry.blockedAttempts = (entry.blockedAttempts || 0) + 1;
    recordAttempt({ code, deviceId, deviceName, platform, ip, reason: 'device_mismatch' });
    saveDb();
    pushAdminEvent('attempt', { code, reason: 'device_mismatch' });
    return sendJson(res, 403, {
      ok: false,
      reason: 'device_mismatch',
      error: 'This activation code is already used on another device. Each code works on 1 device only.',
    });
  }

  entry.lastSeenAt = new Date(now).toISOString();
  if (appVersion) entry.appVersion = appVersion;
  if (deviceName && deviceName !== 'Unknown Device') entry.deviceName = deviceName;
  if (platform) entry.platform = platform;
  saveDb();
  pushAdminEvent('license_active', { code: entry.code });

  return sendJson(res, 200, {
    ok: true,
    code: entry.code,
    activatedAt: entry.activatedAt,
    expiresAt: entry.expiresAt,
    durationDays: entry.durationDays,
    deviceId: entry.deviceId,
    plan: `${entry.durationDays || 365}-Day License`,
  });
}

function buildOverview() {
  const now = Date.now();
  const codes = Object.values(db.codes)
    .map((c) => {
      const status = codePublicStatus(c, now);
      const expMs = parseExpiryEnd(c.expiresAt);
      const daysLeft = expMs ? Math.ceil((expMs - now) / 86400000) : null;
      return { ...c, status, daysLeft, isOnline: isCodeOnline(c.code) };
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const expiringSoon = codes.filter((c) => c.status === 'active' && c.daysLeft !== null && c.daysLeft <= 15).length;
  const totalRevenue = db.orders
    .filter((o) => o.status === 'approved')
    .reduce((sum, o) => sum + (Number(o.amount) || 0), 0)
    + codes.filter((c) => !c.orderId && (Number(c.amountPaid) || 0) > 0).reduce((sum, c) => sum + Number(c.amountPaid), 0);
  const pendingAmount = db.orders
    .filter((o) => o.status === 'pending')
    .reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
  const accounts = Object.values(db.users || {})
    .map((u) => {
      const myOrders = db.orders.filter((o) => normalizePhone(o.userPhone || o.phone) === normalizePhone(u.phone) || o.userId === u.id);
      const latestApproved = myOrders.find((o) => o.status === 'approved' && o.code);
      return {
        id: u.id,
        name: u.name,
        phone: u.phone,
        email: u.email || '',
        createdAt: u.createdAt,
        orderCount: myOrders.length,
        pendingCount: myOrders.filter((o) => o.status === 'pending').length,
        activeCode: latestApproved?.code || null,
        hasResetPending: (db.resets || []).some((r) => r.phone === normalizePhone(u.phone) && r.status === 'pending'),
        resetCodeActive: !!(u.resetCode && u.resetExpiresAt && Date.now() < u.resetExpiresAt),
      };
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const stats = {
    totalCodes: codes.length,
    totalAccounts: accounts.length,
    active: codes.filter((c) => c.status === 'active').length,
    unused: codes.filter((c) => c.status === 'unused').length,
    expiringSoon,
    expired: codes.filter((c) => c.status === 'expired').length,
    disabled: codes.filter((c) => c.status === 'disabled').length,
    pendingOrders: db.orders.filter((o) => o.status === 'pending').length,
    totalOrders: db.orders.length,
    totalRevenue,
    pendingAmount,
    onlineNow: onlineDeviceCount(),
    blockedAttempts: db.attempts.filter((a) => a.reason === 'device_mismatch' || a.reason === 'disabled' || a.reason === 'expired').length,
  };
  return {
    stats,
    storage: getStorageStatus(),
    settings: { ...db.settings, adminCode: getAdminMasterCode() },
    accounts,
    resets: (db.resets || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    codes,
    orders: db.orders.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    attempts: db.attempts.slice(0, 300),
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  try {
    // ---------- Public Static Pages ----------
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html')) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'admin.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && pathname === '/styles.css') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'styles.css'), 'text/css; charset=utf-8');
    }

    // ---------- Public API ----------
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, time: new Date().toISOString(), storage: getStorageStatus() });
    }
    if (req.method === 'GET' && pathname === '/download/MeghSilo.apk') {
      const tok = String(parsedUrl.searchParams.get('t') || '').trim();
      const data = verifySignedToken(tok, 'dl');
      if (!data) {
        return sendJson(res, 403, { error: 'Download link expired or unauthorized. Please sign in to My Account.' });
      }
      const upstreamUrl = String(db.settings.apkUrl || '').trim();
      if (!/^https:\/\//i.test(upstreamUrl)) {
        return sendJson(res, 404, { error: 'APK download source is not configured.' });
      }
      try {
        const up = await fetch(upstreamUrl, { redirect: 'follow' });
        if (!up.ok || !up.body) {
          return sendJson(res, 502, { error: `APK download failed (HTTP ${up.status}).` });
        }
        const headers = {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="MeghSilo.apk"',
          'Cache-Control': 'no-store',
        };
        const len = up.headers.get('content-length');
        if (len) headers['Content-Length'] = len;
        res.writeHead(200, headers);
        Readable.fromWeb(up.body).pipe(res);
        return;
      } catch (e) {
        return sendJson(res, 502, { error: `Could not stream APK: ${e.message}` });
      }
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      // Never expose APK / PWA download URLs or admin routes publicly before payment approval!
      const bkashOn = db.settings.bkashEnabled !== false && !!String(db.settings.bkash || '').trim();
      const nagadOn = db.settings.nagadEnabled !== false && !!String(db.settings.nagad || '').trim();
      const rocketOn = !!db.settings.rocketEnabled && !!String(db.settings.rocket || '').trim();
      return sendJson(res, 200, {
        appName: db.settings.appName,
        priceBdt: db.settings.priceBdt,
        priceLabel: db.settings.priceLabel,
        durationDays: db.settings.durationDays,
        bkash: bkashOn ? db.settings.bkash : '',
        bkashEnabled: bkashOn,
        nagad: nagadOn ? db.settings.nagad : '',
        nagadEnabled: nagadOn,
        rocket: rocketOn ? db.settings.rocket : '',
        rocketEnabled: rocketOn,
        supportUrl: db.settings.supportUrl,
      });
    }
    // ---------- Customer Auth & My Account API ----------
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 80);
      const phone = normalizePhone(body.phone);
      const email = String(body.email || '').trim().slice(0, 120);
      const password = String(body.password || '');
      if (name.length < 2) return sendJson(res, 400, { error: 'Enter your full name (at least 2 characters).' });
      if (!isValidBdPhone(phone)) return sendJson(res, 400, { error: 'Enter a valid 11-digit BD phone number (01XXXXXXXXX).' });
      if (password.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
      if (db.users[phone]) return sendJson(res, 409, { error: 'An account with this phone number already exists. Please sign in.' });
      const { salt, hash } = hashUserPassword(password);
      const user = {
        id: `USR-${Date.now().toString(36).toUpperCase()}`,
        name,
        phone,
        email,
        salt,
        passHash: hash,
        createdAt: new Date().toISOString(),
      };
      db.users[phone] = user;
      saveDb();
      pushAdminEvent('user_registered', { phone });
      return sendJson(res, 201, { ok: true, token: createUserToken(user), ...buildUserAccountPayload(user) });
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const phone = normalizePhone(body.phone);
      const password = String(body.password || '');
      const user = db.users[phone];
      if (!user || !verifyUserPassword(user, password)) {
        return sendJson(res, 401, { error: 'Invalid phone number or password.' });
      }
      return sendJson(res, 200, { ok: true, token: createUserToken(user), ...buildUserAccountPayload(user) });
    }
    if (req.method === 'POST' && pathname === '/api/auth/request-reset') {
      const body = await readJsonBody(req);
      const phone = normalizePhone(body.phone);
      const note = String(body.note || '').trim().slice(0, 120);
      if (!isValidBdPhone(phone)) {
        return sendJson(res, 400, { error: 'Enter a valid 11-digit BD phone number (01XXXXXXXXX).' });
      }
      const user = db.users[phone];
      if (user) {
        if (!Array.isArray(db.resets)) db.resets = [];
        // Replace older pending request for same phone
        db.resets = db.resets.filter((r) => !(r.phone === phone && r.status === 'pending'));
        db.resets.unshift({
          id: `RST-${Date.now().toString(36).toUpperCase()}`,
          phone,
          name: user.name,
          note,
          status: 'pending',
          createdAt: new Date().toISOString(),
        });
        if (db.resets.length > 200) db.resets.length = 200;
        saveDb();
        pushAdminEvent('reset_requested', { phone, name: user.name });
        notifyAdminTelegram(
          `Password Reset Request\nUser: ${user.name} (${phone})${note ? `\nNote/TrxID: ${note}` : ''}\n\nOpen /admin → Accounts to generate a reset code.`
        ).catch(() => {});
      }
      // Generic message prevents revealing whether a phone number is registered
      return sendJson(res, 200, {
        ok: true,
        message: 'If an account exists for this number, your reset request has been sent to the admin. Contact the admin to receive your one-time Reset Code.',
      });
    }
    if (req.method === 'POST' && pathname === '/api/auth/reset-password') {
      const body = await readJsonBody(req);
      const phone = normalizePhone(body.phone);
      const resetCode = normalizeCode(body.resetCode);
      const newPassword = String(body.newPassword || '');
      if (!isValidBdPhone(phone)) return sendJson(res, 400, { error: 'Enter a valid 11-digit phone number.' });
      if (!resetCode) return sendJson(res, 400, { error: 'Enter the Reset Code from the admin.' });
      if (newPassword.length < 6) return sendJson(res, 400, { error: 'New password must be at least 6 characters.' });
      const user = db.users[phone];
      if (!user || !user.resetCode || !user.resetExpiresAt || Date.now() > user.resetExpiresAt) {
        return sendJson(res, 400, { error: 'Invalid or expired reset code. Ask admin for a new code.' });
      }
      const a = Buffer.from(resetCode);
      const b = Buffer.from(String(user.resetCode));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return sendJson(res, 400, { error: 'Invalid or expired reset code. Ask admin for a new code.' });
      }
      const { salt, hash } = hashUserPassword(newPassword);
      user.salt = salt;
      user.passHash = hash;
      delete user.resetCode;
      delete user.resetExpiresAt;
      if (Array.isArray(db.resets)) {
        for (const r of db.resets) {
          if (r.phone === phone && r.status === 'pending') r.status = 'completed';
        }
      }
      saveDb();
      pushAdminEvent('password_reset_done', { phone });
      return sendJson(res, 200, { ok: true, token: createUserToken(user), ...buildUserAccountPayload(user) });
    }
    if (req.method === 'GET' && pathname === '/api/me') {
      const user = requireUser(req, res);
      if (!user) return;
      return sendJson(res, 200, { ok: true, ...buildUserAccountPayload(user) });
    }
    if (req.method === 'GET' && pathname === '/api/me/stream') {
      const tok = String(parsedUrl.searchParams.get('token') || '').trim();
      const user = getUserFromReq(req, tok);
      if (!user) return sendJson(res, 401, { error: 'Sign in required.' });
      setCors(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const key = normalizePhone(user.phone);
      if (!userStreams.has(key)) userStreams.set(key, new Set());
      userStreams.get(key).add(res);
      writeSse(res, 'account', { type: 'connected' });
      req.on('close', () => {
        const set = userStreams.get(key);
        if (set) {
          set.delete(res);
          if (!set.size) userStreams.delete(key);
        }
      });
      return;
    }

    // ---------- Authenticated Order Submission (NEVER auto-approves!) ----------
    if (req.method === 'POST' && pathname === '/api/orders') {
      const user = requireUser(req, res);
      if (!user) return;
      const body = await readJsonBody(req);
      const method = String(body.method || 'bKash').trim();
      const senderPhone = normalizePhone(body.senderPhone || user.phone);
      const trxId = String(body.trxId || '').trim().toUpperCase();
      if (!['bKash', 'Nagad', 'Rocket'].includes(method)) {
        return sendJson(res, 400, { error: 'Select an active payment method.' });
      }
      const methodEnabled = method === 'bKash'
        ? db.settings.bkashEnabled !== false && !!String(db.settings.bkash || '').trim()
        : method === 'Nagad'
          ? db.settings.nagadEnabled !== false && !!String(db.settings.nagad || '').trim()
          : !!db.settings.rocketEnabled && !!String(db.settings.rocket || '').trim();
      if (!methodEnabled) {
        return sendJson(res, 400, { error: `${method} payment is currently turned off. Choose another active method.` });
      }
      if (!isValidBdPhone(senderPhone)) {
        return sendJson(res, 400, { error: 'Enter a valid 11-digit payment sender number (01XXXXXXXXX).' });
      }
      if (!isValidTrxId(trxId)) {
        return sendJson(res, 400, { error: 'Enter a valid Transaction ID (6–20 letters/numbers only, no spaces).' });
      }
      if (db.orders.some((o) => o.trxId === trxId)) {
        return sendJson(res, 409, { error: 'This Transaction ID has already been submitted.' });
      }
      const id = `ORD-${Date.now().toString(36).toUpperCase()}`;
      const order = {
        id,
        userId: user.id,
        userPhone: user.phone,
        name: user.name,
        phone: senderPhone,
        method,
        trxId,
        amount: db.settings.priceBdt || 500,
        status: 'pending', // ALWAYS pending until admin verifies bKash/Nagad SMS and clicks Approve!
        code: null,
        reason: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      db.orders.unshift(order);
      saveDb();
      pushAdminEvent('order_created', { orderId: order.id, name: order.name, amount: order.amount, trxId: order.trxId });
      notifyAdminTelegram(
        `New MeghSilo Order!\nOrder: ${order.id}\nUser: ${order.name} (${user.phone})\nSender: ${order.phone}\nMethod: ${order.method} — ৳${order.amount}\nTrxID: ${order.trxId}\n\nVerify your bKash/Nagad SMS and approve in /admin.`
      ).catch(() => {});
      return sendJson(res, 201, {
        ok: true,
        order: { id: order.id, status: 'pending', amount: order.amount, method: order.method, trxId: order.trxId },
      });
    }
    if (req.method === 'POST' && pathname === '/api/license/activate') {
      const body = await readJsonBody(req);
      return handleLicenseCheck('activate', body, req, res);
    }
    if (req.method === 'POST' && pathname === '/api/license/verify') {
      const body = await readJsonBody(req);
      return handleLicenseCheck('verify', body, req, res);
    }
    if (req.method === 'GET' && pathname === '/api/license/stream') {
      const code = normalizeCode(parsedUrl.searchParams.get('code'));
      const deviceId = String(parsedUrl.searchParams.get('deviceId') || '').trim().slice(0, 80);
      if (!code || !deviceId) return sendJson(res, 400, { error: 'code and deviceId required' });
      setCors(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (!licenseStreams.has(code)) licenseStreams.set(code, new Set());
      const client = { res, deviceId };
      licenseStreams.get(code).add(client);
      // Push immediate current license state & tell Admin this user is ONLINE NOW
      const entry = db.codes[code];
      if (entry && entry.deviceId === deviceId) {
        const lastMs = entry.lastSeenAt ? Date.parse(entry.lastSeenAt) : 0;
        const nowMs = Date.now();
        entry.lastSeenAt = new Date(nowMs).toISOString();
        // Throttle DB/Sheet writes for presence pings (live dot uses in-memory stream!)
        if (!Number.isFinite(lastMs) || nowMs - lastMs > 5 * 60 * 1000) {
          saveDb();
        }
      }
      pushLicenseState(code);
      pushAdminEvent('presence', { code, online: true });
      req.on('close', () => {
        const set = licenseStreams.get(code);
        if (set) {
          set.delete(client);
          if (!set.size) licenseStreams.delete(code);
        }
        pushAdminEvent('presence', { code, online: false });
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/admin/stream') {
      const tok = String(parsedUrl.searchParams.get('token') || '').trim();
      if (!verifyAdminToken(tok)) return sendJson(res, 401, { error: 'Admin login required.' });
      setCors(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      adminStreams.add(res);
      writeSse(res, 'connected', { ok: true, onlineNow: onlineDeviceCount() });
      req.on('close', () => adminStreams.delete(res));
      return;
    }

    // ---------- Admin Auth ----------
    if (req.method === 'POST' && pathname === '/api/admin/login') {
      const body = await readJsonBody(req);
      if (!verifyAdminPassword(body.username, body.password)) {
        return sendJson(res, 401, { error: 'Invalid admin username or password.' });
      }
      return sendJson(res, 200, { ok: true, token: createAdminToken(), username: ADMIN_USER });
    }
    if (req.method === 'POST' && pathname === '/api/admin/logout') {
      return sendJson(res, 200, { ok: true });
    }

    // ---------- Protected Admin API ----------
    if (pathname.startsWith('/api/admin/')) {
      if (!requireAdmin(req, res)) return;

      if (req.method === 'GET' && pathname === '/api/admin/overview') {
        return sendJson(res, 200, buildOverview());
      }

      if (req.method === 'POST' && pathname === '/api/admin/codes') {
        const body = await readJsonBody(req);
        const count = Math.min(50, Math.max(1, Number(body.count) || 1));
        const created = [];
        for (let i = 0; i < count; i++) {
          created.push(
            createCodeRecord({
              durationDays: body.durationDays || db.settings.durationDays || 365,
              customerName: body.customerName,
              customerPhone: body.customerPhone,
              customerEmail: body.customerEmail,
              paymentMethod: body.paymentMethod,
              trxId: body.trxId,
              amountPaid: body.amountPaid,
              note: body.note,
              expiresAt: body.expiresAt,
            })
          );
        }
        saveDb();
        return sendJson(res, 201, { ok: true, created });
      }

      const codeMatch = pathname.match(/^\/api\/admin\/codes\/([^/]+)$/);
      if (codeMatch) {
        const code = normalizeCode(decodeURIComponent(codeMatch[1]));
        const entry = db.codes[code];
        if (!entry) return sendJson(res, 404, { error: 'Code not found.' });

        if (req.method === 'DELETE') {
          delete db.codes[code];
          saveDb();
          pushLicenseState(code);
          pushAdminEvent('code_deleted', { code });
          return sendJson(res, 200, { ok: true });
        }

        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          if (typeof body.active === 'boolean') entry.active = body.active;
          if (typeof body.note === 'string') entry.note = body.note.trim().slice(0, 200);
          if (typeof body.customerName === 'string') entry.customerName = body.customerName.trim().slice(0, 80);
          if (typeof body.customerPhone === 'string') entry.customerPhone = body.customerPhone.trim().slice(0, 32);
          if (typeof body.customerEmail === 'string') entry.customerEmail = body.customerEmail.trim().slice(0, 120);
          if (body.amountPaid !== undefined) entry.amountPaid = Math.max(0, Number(body.amountPaid) || 0);
          if (body.resetDevice) {
            entry.deviceId = null;
            entry.deviceName = null;
            entry.platform = null;
            entry.appVersion = null;
            entry.activatedAt = null;
            entry.lastSeenAt = null;
          }
          if (body.expiresAt !== undefined) {
            if (!body.expiresAt) entry.expiresAt = null;
            else {
              const parsed = parseExpiryEnd(body.expiresAt);
              if (!parsed) return sendJson(res, 400, { error: 'Invalid expiry date.' });
              entry.expiresAt = toIsoDate(parsed);
            }
          }
          if (body.extendDays !== undefined && Number(body.extendDays) !== 0) {
            const delta = Number(body.extendDays);
            const baseMs = parseExpiryEnd(entry.expiresAt) || Date.now();
            entry.expiresAt = toIsoDate(baseMs + delta * 86400000);
          }
          saveDb();
          pushLicenseState(code);
          if (entry.customerPhone) pushUserUpdate(entry.customerPhone, 'code_updated');
          pushAdminEvent('code_updated', { code });
          return sendJson(res, 200, { ok: true, code: { ...entry, status: codePublicStatus(entry), isOnline: isCodeOnline(code) } });
        }
      }

      const approveMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)\/approve$/);
      if (req.method === 'POST' && approveMatch) {
        const id = decodeURIComponent(approveMatch[1]);
        const order = db.orders.find((o) => o.id === id);
        if (!order) return sendJson(res, 404, { error: 'Order not found.' });
        if (!order.code) {
          const rec = createCodeRecord({
            durationDays: db.settings.durationDays || 365,
            customerName: order.name,
            customerPhone: order.userPhone || order.phone,
            paymentMethod: order.method,
            trxId: order.trxId,
            amountPaid: order.amount,
            note: `${order.method} Sender: ${order.phone} | TrxID: ${order.trxId}`,
            orderId: order.id,
          });
          order.code = rec.code;
        }
        order.status = 'approved';
        order.reason = '';
        order.updatedAt = new Date().toISOString();
        saveDb();
        pushOrderUpdate(order);
        pushAdminEvent('order_approved', { orderId: order.id });
        return sendJson(res, 200, { ok: true, order });
      }

      const rejectMatch = pathname.match(/^\/api\/admin\/orders\/([^/]+)\/reject$/);
      if (req.method === 'POST' && rejectMatch) {
        const id = decodeURIComponent(rejectMatch[1]);
        const body = await readJsonBody(req);
        const order = db.orders.find((o) => o.id === id);
        if (!order) return sendJson(res, 404, { error: 'Order not found.' });
        order.status = 'rejected';
        order.reason = String(body.reason || 'Payment could not be verified.').slice(0, 160);
        order.updatedAt = new Date().toISOString();
        saveDb();
        pushOrderUpdate(order);
        pushAdminEvent('order_rejected', { orderId: order.id });
        return sendJson(res, 200, { ok: true, order });
      }

      if (req.method === 'POST' && pathname === '/api/admin/overview-ping') {
        return sendJson(res, 200, { ok: true });
      }

      const accResetMatch = pathname.match(/^\/api\/admin\/accounts\/([^/]+)\/reset-password$/);
      if (req.method === 'POST' && accResetMatch) {
        const phone = normalizePhone(decodeURIComponent(accResetMatch[1]));
        const user = db.users[phone];
        if (!user) return sendJson(res, 404, { error: 'Customer account not found.' });
        const body = await readJsonBody(req);
        if (body.newPassword) {
          const pw = String(body.newPassword);
          if (pw.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
          const { salt, hash } = hashUserPassword(pw);
          user.salt = salt;
          user.passHash = hash;
          delete user.resetCode;
          delete user.resetExpiresAt;
          if (Array.isArray(db.resets)) {
            for (const r of db.resets) {
              if (r.phone === phone && r.status === 'pending') r.status = 'completed';
            }
          }
          saveDb();
          pushAdminEvent('password_reset_done', { phone });
          return sendJson(res, 200, { ok: true, mode: 'direct' });
        }
        // Generate single-use 24h Reset Code (safe to share over call/WhatsApp)
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        const code = 'RST-' + [...crypto.randomBytes(6)].map((b) => chars[b % chars.length]).join('');
        user.resetCode = code;
        user.resetExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
        saveDb();
        return sendJson(res, 200, { ok: true, mode: 'code', resetCode: code, expiresAt: new Date(user.resetExpiresAt).toISOString() });
      }

      if (req.method === 'DELETE' && pathname === '/api/admin/attempts') {
        db.attempts = [];
        saveDb();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'PATCH' && pathname === '/api/admin/settings') {
        const body = await readJsonBody(req);
        const prevAdminCode = getAdminMasterCode();
        const allowed = ['priceBdt', 'priceLabel', 'durationDays', 'bkash', 'bkashEnabled', 'nagad', 'nagadEnabled', 'rocket', 'rocketEnabled', 'supportUrl', 'apkUrl', 'pwaUrl', 'sheetViewUrl'];
        for (const k of allowed) {
          if (body[k] === undefined) continue;
          if (k === 'priceBdt') {
            const n = Number(body[k]);
            db.settings[k] = Number.isFinite(n) && n > 0 ? Math.round(n) : 500;
          } else if (k === 'durationDays') {
            const n = Number(body[k]);
            db.settings[k] = Number.isFinite(n) && n >= 1 ? Math.round(n) : 365;
          } else if (k === 'bkashEnabled' || k === 'nagadEnabled' || k === 'rocketEnabled') {
            db.settings[k] = !!body[k];
          } else db.settings[k] = body[k];
        }
        if (body.adminCode !== undefined) {
          const next = normalizeCode(body.adminCode);
          if (next && next.length < 6) {
            return sendJson(res, 400, { error: 'Admin Master Code must be at least 6 characters.' });
          }
          db.settings.adminCode = next;
        }
        saveDb();
        const newAdminCode = getAdminMasterCode();
        if (prevAdminCode && prevAdminCode !== newAdminCode) {
          pushLicenseState(prevAdminCode);
        }
        return sendJson(res, 200, { ok: true, settings: db.settings });
      }

      if (req.method === 'POST' && pathname === '/api/admin/storage/sync') {
        if (!CLOUD_CONFIGURED) {
          return sendJson(res, 400, { error: 'Cloud DB is not configured yet. Add SHEET_DB_URL (or UPSTASH_REDIS_REST_URL + TOKEN) in Render Environment.' });
        }
        const result = await flushCloudDbNow();
        if (!result.ok) return sendJson(res, 502, { error: result.error || 'Cloud sync failed', storage: getStorageStatus() });
        return sendJson(res, 200, { ok: true, storage: getStorageStatus() });
      }

      if (req.method === 'POST' && pathname === '/api/admin/storage/pull') {
        if (!CLOUD_CONFIGURED) {
          return sendJson(res, 400, { error: 'Cloud DB is not configured yet.' });
        }
        const result = await pullFromCloud({ mergeLocal: false });
        return sendJson(res, 200, { ok: true, ...result, storage: getStorageStatus() });
      }

      if (req.method === 'GET' && pathname === '/api/admin/backup') {
        const fname = `meghsilo-backup-${new Date().toISOString().slice(0, 10)}.json`;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${fname}"`,
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(db, null, 2));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/restore') {
        const body = await readJsonBody(req);
        if (!body?.db || typeof body.db !== 'object') {
          return sendJson(res, 400, { error: 'Invalid backup JSON (missing db object).' });
        }
        db = body.mode === 'replace' ? normalizeDb(body.db) : mergeDbs(db, body.db);
        writeLocalDb(db);
        let cloud = { skipped: true };
        if (CLOUD_CONFIGURED) {
          cloudLoaded = true;
          cloud = await flushCloudDbNow();
        }
        return sendJson(res, 200, {
          ok: true,
          users: Object.keys(db.users).length,
          orders: db.orders.length,
          codes: Object.keys(db.codes).length,
          cloud,
          storage: getStorageStatus(),
        });
      }

      return sendJson(res, 404, { error: 'Admin endpoint not found.' });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, 400, { error: err.message || 'Bad request' });
  }
});

// Only auto-start when executed directly (allows unit testing via import if needed)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    if (CLOUD_CONFIGURED) {
      console.log(`Connecting to permanent Cloud DB (${getStorageStatus().providers.join(' + ')})...`);
      await loadCloudDbWithRetry(3);
    } else {
      console.warn('WARNING: No Cloud DB configured! On Render Free Tier, data/db.json resets on sleep/restart. Set SHEET_DB_URL (Google Sheets) or UPSTASH_REDIS_REST_URL + TOKEN.');
    }
    server.listen(PORT, () => {
      console.log(`MeghSilo License Server running on http://localhost:${PORT}`);
      console.log(`  Public Website:  http://localhost:${PORT}/`);
      console.log(`  Admin Dashboard: http://localhost:${PORT}/admin`);
    });
  })();

  const gracefulShutdown = async (sig) => {
    console.log(`Received ${sig}, flushing Cloud DB before exit...`);
    if (CLOUD_CONFIGURED && (cloudDirty || cloudInFlight || cloudFlushTimer)) {
      try { await Promise.race([flushCloudDbNow(), new Promise((r) => setTimeout(r, 8000))]); } catch {}
    }
    if (pgPool) {
      try { await pgPool.end(); } catch {}
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

export { server, db, generateCode, normalizeCode, verifyAdminPassword, codePublicStatus };
