/**
 * MeghSilo License Server — Permanent Google Sheets Cloud Database (100% FREE!)
 *
 * Setup (takes ~2 minutes):
 *   1. Go to https://sheets.new and name the sheet "MeghSilo-DB".
 *   2. Click Extensions -> Apps Script.
 *   3. Delete the sample code and paste THIS ENTIRE file.
 *   4. (Optional) Put a secret password inside SECRET below, and set the same
 *      SHEET_DB_SECRET value in Render Environment Variables.
 *   5. Click Deploy -> New deployment -> Select type: Web app
 *      - Execute as: Me
 *      - Who has access: Anyone
 *   6. Authorize when prompted, then copy the Web App URL (ends with /exec).
 *   7. In Render Dashboard -> Environment -> add:
 *        SHEET_DB_URL = <paste your /exec URL>
 *        SHEET_DB_SECRET = <same secret if you set one>
 *   8. Click "Save, rebuild, and deploy" in Render!
 *
 * Sheets auto-created:
 *   - _DB_JSON  : Exact full JSON backup (chunked safely under 50k chars/cell). DO NOT EDIT.
 *   - Accounts  : Human-readable customer accounts table.
 *   - Orders    : Human-readable payment orders table.
 *   - Codes     : Human-readable activation codes table.
 */

const SECRET = ''; // Optional: set a strong string and match SHEET_DB_SECRET in Render
const CHUNK_SIZE = 40000;

function getAuthorizedSecret() {
  return PropertiesService.getScriptProperties().getProperty('SHEET_DB_SECRET') || SECRET || '';
}

function checkAuth(provided) {
  const expected = getAuthorizedSecret();
  if (!expected) return true;
  return String(provided || '') === String(expected);
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet(ss, name) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  return sh;
}

function readDbJson(ss) {
  const sh = ss.getSheetByName('_DB_JSON');
  if (!sh) return null;
  const lastRow = sh.getLastRow();
  if (lastRow < 1) return null;
  const values = sh.getRange(1, 1, lastRow, 1).getValues();
  let joined = '';
  for (let i = 0; i < values.length; i++) {
    joined += String(values[i][0] || '');
  }
  if (!joined.trim()) return null;
  return JSON.parse(joined);
}

function writeDbJson(ss, db) {
  const sh = getOrCreateSheet(ss, '_DB_JSON');
  const raw = JSON.stringify(db);
  const rows = [];
  for (let i = 0; i < raw.length; i += CHUNK_SIZE) {
    rows.push([raw.slice(i, i + CHUNK_SIZE)]);
  }
  if (!rows.length) rows.push(['{}']);
  sh.clearContents();
  sh.getRange(1, 1, rows.length, 1).setValues(rows);
}

function safeCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  // Prefix formula-leading chars to avoid Google Sheets formula injection
  if (/^[=+\-@\t\r]/.test(s)) return "'" + s;
  return s;
}

function writeTable(ss, name, headers, dataRows) {
  const sh = getOrCreateSheet(ss, name);
  sh.clearContents();
  const rows = [headers].concat(dataRows);
  sh.getRange(1, 1, rows.length, headers.length).setValues(rows);
  sh.setFrozenRows(1);
}

function syncReadableTabs(ss, db) {
  const usersObj = db.users || {};
  const orders = Array.isArray(db.orders) ? db.orders : [];
  const codesObj = db.codes || {};

  const accountRows = Object.keys(usersObj)
    .map(function (k) { return usersObj[k]; })
    .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); })
    .map(function (u) {
      const myOrders = orders.filter(function (o) { return o.userPhone === u.phone || o.phone === u.phone || o.userId === u.id; });
      const approved = myOrders.find(function (o) { return o.status === 'approved' && o.code; });
      return [
        safeCell(u.name),
        safeCell(u.phone),
        safeCell(u.email || ''),
        myOrders.length,
        safeCell(approved ? approved.code : ''),
        safeCell(u.createdAt || ''),
      ];
    });
  writeTable(ss, 'Accounts', ['Name', 'Phone', 'Email', 'Orders', 'Active Code', 'Joined'], accountRows);

  const orderRows = orders
    .slice()
    .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); })
    .map(function (o) {
      return [
        safeCell(o.id),
        safeCell(o.name),
        safeCell(o.phone),
        safeCell(o.method),
        safeCell(o.trxId),
        Number(o.amount) || 0,
        safeCell(o.status),
        safeCell(o.code || ''),
        safeCell(o.createdAt || ''),
      ];
    });
  writeTable(ss, 'Orders', ['Order ID', 'Name', 'Phone', 'Method', 'TrxID', 'Amount (BDT)', 'Status', 'Code', 'Date'], orderRows);

  const codeRows = Object.keys(codesObj)
    .map(function (k) { return codesObj[k]; })
    .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); })
    .map(function (c) {
      var st = c.active === false ? 'disabled' : (c.deviceId ? 'active' : 'unused');
      if (st !== 'disabled' && c.expiresAt) {
        var expMs = /^\d{4}-\d{2}-\d{2}$/.test(String(c.expiresAt))
          ? Date.parse(c.expiresAt + 'T23:59:59.999Z')
          : Date.parse(String(c.expiresAt));
        if (isFinite(expMs) && Date.now() > expMs) st = 'expired';
      }
      return [
        safeCell(c.code),
        safeCell(c.customerName || ''),
        safeCell(c.customerPhone || ''),
        safeCell(st),
        safeCell(c.expiresAt || ('+' + (c.durationDays || 365) + 'd on activate')),
        safeCell(c.deviceName || ''),
        safeCell(c.platform || ''),
        Number(c.amountPaid) || 0,
        safeCell(c.lastSeenAt || ''),
      ];
    });
  writeTable(ss, 'Codes', ['Code', 'Name', 'Phone', 'Status', 'Expiry', 'Device', 'Platform', 'Amount Paid', 'Last Seen'], codeRows);
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!checkAuth(params.secret)) {
      return jsonOut({ ok: false, error: 'Unauthorized' });
    }
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const db = readDbJson(ss);
    return jsonOut({ ok: true, empty: !db, db: db || null, sheetUrl: ss.getUrl() });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!checkAuth(body.secret)) {
      return jsonOut({ ok: false, error: 'Unauthorized' });
    }
    if (body.action === 'get') {
      const ss = SpreadsheetApp.getActiveSpreadsheet();
      const db = readDbJson(ss);
      return jsonOut({ ok: true, empty: !db, db: db || null, sheetUrl: ss.getUrl() });
    }
    if (!body.db || typeof body.db !== 'object') {
      return jsonOut({ ok: false, error: 'Missing db object' });
    }
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    writeDbJson(ss, body.db);
    syncReadableTabs(ss, body.db);
    return jsonOut({
      ok: true,
      sheetUrl: ss.getUrl(),
      updatedAt: new Date().toISOString(),
      users: Object.keys(body.db.users || {}).length,
      orders: Array.isArray(body.db.orders) ? body.db.orders.length : 0,
      codes: Object.keys(body.db.codes || {}).length,
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}
