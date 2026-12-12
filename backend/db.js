const path = require('path');

const TABLE = 'submissions';
const DOCKET_TABLE = 'dockets';
const DOCKET_COLS = ['mobile', 'docket_no', 'courier', 'tracking', 'status', 'dispatch_date', 'organization', 'items', 'boxes', 'store_owner'];

// Normalize a phone number to its last 10 digits (handles +91, 0 prefix, spaces, dashes)
function normalizePhone(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits.slice(-10);
}
const COLS = ['date', 'type', 'name', 'email', 'phone', 'organization', 'city', 'state', 'kendraCode', 'orderType', 'subject', 'details'];

let mode = null;        // 'mysql' | 'sqlite'
let mysqlPool = null;
let sqliteDb = null;

function getMode() {
  if (mode) return mode;
  mode = (process.env.DB_TYPE === 'mysql' || process.env.DB_HOST) ? 'mysql' : 'sqlite';
  return mode;
}

async function initDB() {
  const m = getMode();
  if (m === 'mysql') {
    const mysql = require('mysql2/promise');
    const ssl = process.env.DB_SSL === 'true'
      ? { ssl: { rejectUnauthorized: false } }
      : {};
    mysqlPool = mysql.createPool({
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASS || '',
      database: process.env.DB_NAME || 'radhika',
      waitForConnections: true,
      connectionLimit: 5,
      ...ssl
    });
    await mysqlPool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      id INT PRIMARY KEY AUTO_INCREMENT,
      date TEXT, type TEXT, name TEXT, email TEXT, phone TEXT,
      organization TEXT, city TEXT, state TEXT, kendraCode TEXT,
      orderType TEXT, subject TEXT, details TEXT
    )`);
    console.log('[db] MySQL connected');
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = process.env.DB_FILE || path.join(__dirname, 'submissions.db');
    sqliteDb = new DatabaseSync(dbPath);
    // WAL + NORMAL keeps bulk imports fast (avoids an fsync per row).
    try {
      sqliteDb.exec('PRAGMA journal_mode = WAL');
      sqliteDb.exec('PRAGMA synchronous = NORMAL');
    } catch (e) { /* pragmas optional */ }
    sqliteDb.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT, type TEXT, name TEXT, email TEXT, phone TEXT,
      organization TEXT, city TEXT, state TEXT, kendraCode TEXT,
      orderType TEXT, subject TEXT, details TEXT
    )`);
    console.log('[db] SQLite connected at', dbPath);
  }
  await initDockets();
}

async function initDockets() {
  if (mode === 'mysql') {
    await mysqlPool.query(`CREATE TABLE IF NOT EXISTS ${DOCKET_TABLE} (
      id INT PRIMARY KEY AUTO_INCREMENT,
      mobile TEXT, docket_no TEXT, courier TEXT, tracking TEXT,
      status TEXT, dispatch_date TEXT, organization TEXT, items TEXT, boxes TEXT, store_owner TEXT
    )`);
  } else {
    sqliteDb.exec(`CREATE TABLE IF NOT EXISTS ${DOCKET_TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mobile TEXT, docket_no TEXT, courier TEXT, tracking TEXT,
      status TEXT, dispatch_date TEXT, organization TEXT, items TEXT, boxes TEXT, store_owner TEXT
    )`);
  }
  // Migrate pre-existing tables that lack newer columns
  for (const col of ['boxes', 'store_owner']) {
    try {
      if (mode === 'mysql') {
        await mysqlPool.query(`ALTER TABLE ${DOCKET_TABLE} ADD COLUMN ${col} TEXT`);
      } else {
        sqliteDb.exec(`ALTER TABLE ${DOCKET_TABLE} ADD COLUMN ${col} TEXT`);
      }
    } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e;
    }
  }
  try {
    if (mode === 'mysql') {
      await mysqlPool.query(`CREATE INDEX idx_dockets_mobile_docket ON ${DOCKET_TABLE} (mobile(64), docket_no(191))`);
    } else {
      sqliteDb.exec(`CREATE INDEX IF NOT EXISTS idx_dockets_mobile_docket ON ${DOCKET_TABLE} (mobile, docket_no)`);
    }
  } catch (e) {
    if (!/duplicate key name|already exists/i.test(e.message)) {
      console.warn('[db] docket index not created:', e.message);
    }
  }
}

async function insertSubmission(data) {
  const values = COLS.map(c => (data[c] !== undefined ? data[c] : ''));
  if (mode === 'mysql') {
    const [res] = await mysqlPool.query(
      `INSERT INTO ${TABLE} (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`,
      values
    );
    return res.insertId;
  }
  const stmt = sqliteDb.prepare(`INSERT INTO ${TABLE} (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`);
  const info = stmt.run(...values);
  return Number(info.lastInsertRowid);
}

async function getSubmissions() {
  let rows;
  if (mode === 'mysql') {
    const [r] = await mysqlPool.query(`SELECT * FROM ${TABLE} ORDER BY id DESC`);
    rows = r;
  } else {
    const stmt = sqliteDb.prepare(`SELECT * FROM ${TABLE} ORDER BY id DESC`);
    rows = stmt.all();
  }
  return rows.map(r => ({
    id: r.id, date: r.date, type: r.type, name: r.name, email: r.email,
    phone: r.phone, organization: r.organization, city: r.city, state: r.state,
    kendraCode: r.kendraCode, orderType: r.orderType, subject: r.subject, details: r.details
  }));
}

// Lightweight health check against the active database
async function ping() {
  if (mode === 'mysql') {
    await mysqlPool.query('SELECT 1');
  } else {
    sqliteDb.prepare('SELECT 1').get();
  }
  return true;
}

module.exports = { initDB, insertSubmission, getSubmissions, normalizePhone, upsertDocket, bulkUpsertDockets, getDocketsByPhone, getDocketsByStore, ping };

// Insert or update a docket keyed by (mobile, docket_no).
// Re-uploading the same mobile+docket row updates it instead of duplicating.
// Falls back to store code + row number when mobile and docket are both absent.
function docketValues(data, rowKey) {
  const mobile = normalizePhone(data.mobile);
  const docketNo = String(data.docket_no || '').trim();
  const storeCode = String(data.organization || '').trim();
  const key = docketNo || (mobile ? ('MOB-' + mobile) : (storeCode ? ('STORE-' + storeCode.toLowerCase() + (rowKey ? '-' + rowKey : '')) : ''));
  if (!mobile && !docketNo && !storeCode) return null;
  return {
    mobile,
    docket_no: key,
    courier: String(data.courier || '').trim(),
    tracking: String(data.tracking || '').trim(),
    status: String(data.status || '').trim(),
    dispatch_date: String(data.dispatch_date || '').trim(),
    organization: String(data.organization || '').trim(),
    items: String(data.items || '').trim(),
    boxes: String(data.boxes || '').trim(),
    store_owner: String(data.store_owner || '').trim()
  };
}

async function upsertDocket(data, rowKey) {
  const values = docketValues(data, rowKey);
  if (!values) return null;
  const { mobile, docket_no: key } = values;
  if (mode === 'mysql') {
    const [rows] = await mysqlPool.query(
      `SELECT id FROM ${DOCKET_TABLE} WHERE mobile=? AND docket_no=?`,
      [mobile, key]
    );
    if (rows.length) {
      await mysqlPool.query(
        `UPDATE ${DOCKET_TABLE} SET courier=?, tracking=?, status=?, dispatch_date=?, organization=?, items=?, boxes=?, store_owner=? WHERE id=?`,
        [values.courier, values.tracking, values.status, values.dispatch_date, values.organization, values.items, values.boxes, values.store_owner, rows[0].id]
      );
      return rows[0].id;
    }
    const [res] = await mysqlPool.query(
      `INSERT INTO ${DOCKET_TABLE} (${DOCKET_COLS.join(',')}) VALUES (${DOCKET_COLS.map(() => '?').join(',')})`,
      DOCKET_COLS.map(c => values[c])
    );
    return res.insertId;
  }
  const find = sqliteDb.prepare(`SELECT id FROM ${DOCKET_TABLE} WHERE mobile=? AND docket_no=?`);
  const existing = find.get(mobile, key);
  if (existing) {
    const stmt = sqliteDb.prepare(
      `UPDATE ${DOCKET_TABLE} SET courier=?, tracking=?, status=?, dispatch_date=?, organization=?, items=?, boxes=?, store_owner=? WHERE id=?`
    );
    stmt.run(values.courier, values.tracking, values.status, values.dispatch_date, values.organization, values.items, values.boxes, values.store_owner, existing.id);
    return existing.id;
  }
  const stmt = sqliteDb.prepare(`INSERT INTO ${DOCKET_TABLE} (${DOCKET_COLS.join(',')}) VALUES (${DOCKET_COLS.map(() => '?').join(',')})`);
  const info = stmt.run(...DOCKET_COLS.map(c => values[c]));
  return Number(info.lastInsertRowid);
}

// Import many dockets quickly. MySQL uses a temporary staging table (bulk
// insert + update join); SQLite wraps the writes in one transaction.
async function bulkUpsertDockets(entries) {
  const byKey = new Map();
  for (const entry of entries || []) {
    const values = docketValues(entry.data || entry.mapped, entry.rowKey || entry.rowNum);
    if (values) byKey.set(values.mobile + '\u0000' + values.docket_no, values);
  }
  const values = Array.from(byKey.values());
  if (!values.length) return { inserted: 0, updated: 0, total: 0 };

  if (mode === 'mysql') {
    const conn = await mysqlPool.getConnection();
    try {
      await conn.query('DROP TEMPORARY TABLE IF EXISTS dockets_import');
      await conn.query(`CREATE TEMPORARY TABLE dockets_import LIKE ${DOCKET_TABLE}`);
      const CHUNK = 400;
      for (let i = 0; i < values.length; i += CHUNK) {
        const chunk = values.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => `(${DOCKET_COLS.map(() => '?').join(',')})`).join(',');
        await conn.query(
          `INSERT INTO dockets_import (${DOCKET_COLS.join(',')}) VALUES ${placeholders}`,
          chunk.flatMap(v => DOCKET_COLS.map(c => v[c]))
        );
      }
      const updateCols = DOCKET_COLS.filter(c => c !== 'mobile' && c !== 'docket_no');
      await conn.query(
        `UPDATE ${DOCKET_TABLE} d
           JOIN dockets_import t ON d.mobile = t.mobile AND d.docket_no = t.docket_no
           SET ${updateCols.map(c => `d.${c} = t.${c}`).join(', ')}`
      );
      const [[matched]] = await conn.query(
        `SELECT COUNT(*) AS c FROM dockets_import t
           JOIN ${DOCKET_TABLE} d ON d.mobile = t.mobile AND d.docket_no = t.docket_no`
      );
      await conn.query(
        `DELETE t FROM dockets_import t
           JOIN ${DOCKET_TABLE} d ON d.mobile = t.mobile AND d.docket_no = t.docket_no`
      );
      const [ins] = await conn.query(
        `INSERT INTO ${DOCKET_TABLE} (${DOCKET_COLS.join(',')})
         SELECT ${DOCKET_COLS.map(c => `t.${c}`).join(', ')} FROM dockets_import t`
      );
      await conn.query('DROP TEMPORARY TABLE IF EXISTS dockets_import');
      return { inserted: ins.affectedRows || 0, updated: Number(matched && matched.c) || 0, total: values.length };
    } catch (e) {
      try { await conn.query('DROP TEMPORARY TABLE IF EXISTS dockets_import'); } catch (ignored) { /* ignore */ }
      throw e;
    } finally {
      conn.release();
    }
  }

  const find = sqliteDb.prepare(`SELECT id FROM ${DOCKET_TABLE} WHERE mobile=? AND docket_no=?`);
  const update = sqliteDb.prepare(
    `UPDATE ${DOCKET_TABLE} SET courier=?, tracking=?, status=?, dispatch_date=?, organization=?, items=?, boxes=?, store_owner=? WHERE id=?`
  );
  const insert = sqliteDb.prepare(
    `INSERT INTO ${DOCKET_TABLE} (${DOCKET_COLS.join(',')}) VALUES (${DOCKET_COLS.map(() => '?').join(',')})`
  );
  let created = 0, updated = 0;
  sqliteDb.exec('BEGIN IMMEDIATE');
  try {
    for (const v of values) {
      const existing = find.get(v.mobile, v.docket_no);
      if (existing) {
        update.run(v.courier, v.tracking, v.status, v.dispatch_date, v.organization, v.items, v.boxes, v.store_owner, existing.id);
        updated++;
      } else {
        insert.run(...DOCKET_COLS.map(c => v[c]));
        created++;
      }
    }
    sqliteDb.exec('COMMIT');
  } catch (e) {
    try { sqliteDb.exec('ROLLBACK'); } catch (ignored) { /* ignore */ }
    throw e;
  }
  return { inserted: created, updated, total: values.length };
}

// Map a dockets row to the API shape
function toDocket(r) {
  return {
    mobile: r.mobile, docketNo: r.docket_no, courier: r.courier, tracking: r.tracking,
    status: r.status, dispatchDate: r.dispatch_date, organization: r.organization, items: r.items,
    boxes: r.boxes, storeOwner: r.store_owner
  };
}

// Return all dockets for a (normalized) mobile number
async function getDocketsByPhone(rawPhone) {
  const mobile = normalizePhone(rawPhone);
  if (!mobile) return [];
  let rows;
  if (mode === 'mysql') {
    const [r] = await mysqlPool.query(
      `SELECT ${DOCKET_COLS.join(',')} FROM ${DOCKET_TABLE} WHERE mobile=? ORDER BY id DESC`,
      [mobile]
    );
    rows = r;
  } else {
    const stmt = sqliteDb.prepare(`SELECT ${DOCKET_COLS.join(',')} FROM ${DOCKET_TABLE} WHERE mobile=? ORDER BY id DESC`);
    rows = stmt.all(mobile);
  }
  return rows.map(toDocket);
}

// Return all dockets for a store code (case-insensitive match on the organization/STORE CODE column)
async function getDocketsByStore(rawStore) {
  const store = String(rawStore || '').trim().toLowerCase();
  if (!store) return [];
  let rows;
  if (mode === 'mysql') {
    const [r] = await mysqlPool.query(
      `SELECT ${DOCKET_COLS.join(',')} FROM ${DOCKET_TABLE} WHERE LOWER(organization)=? ORDER BY id DESC`,
      [store]
    );
    rows = r;
  } else {
    const stmt = sqliteDb.prepare(`SELECT ${DOCKET_COLS.join(',')} FROM ${DOCKET_TABLE} WHERE lower(organization)=? ORDER BY id DESC`);
    rows = stmt.all(store);
  }
  return rows.map(toDocket);
}
