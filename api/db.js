const TABLE = 'submissions';
const DOCKET_TABLE = 'dockets';
const DOCKET_COLS = [
  'mobile',
  'docket_no',
  'courier',
  'tracking',
  'status',
  'dispatch_date',
  'organization',
  'items',
  'boxes',
  'store_owner',
];
const COLS = [
  'date',
  'type',
  'name',
  'email',
  'phone',
  'organization',
  'city',
  'state',
  'kendraCode',
  'orderType',
  'subject',
  'details',
];

let mysqlPool = null,
  mysqlReady = null,
  stockReady = null;

function normalizePhone(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits.slice(-10);
}

async function getPool() {
  if (!mysqlReady) {
    mysqlReady = initializePool(getQueryPool()).catch((error) => {
      mysqlReady = null;
      throw error;
    });
  }
  return mysqlReady;
}
function getQueryPool() {
  if (mysqlPool) return mysqlPool;
  const mysql = require('mysql2/promise');
  mysqlPool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME || 'defaultdb',
    waitForConnections: true,
    connectionLimit: 5,
    ssl: { rejectUnauthorized: false },
  });
  return mysqlPool;
}
async function initializePool(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    id INT PRIMARY KEY AUTO_INCREMENT,
    date TEXT, type TEXT, name TEXT, email TEXT, phone TEXT,
    organization TEXT, city TEXT, state TEXT, kendraCode TEXT,
    orderType TEXT, subject TEXT, details TEXT
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS ${DOCKET_TABLE} (
    id INT PRIMARY KEY AUTO_INCREMENT,
    mobile TEXT, docket_no TEXT, courier TEXT, tracking TEXT,
    status TEXT, dispatch_date TEXT, organization TEXT, items TEXT, boxes TEXT, store_owner TEXT
  )`);
  for (const col of ['boxes', 'store_owner']) {
    try {
      await pool.query(`ALTER TABLE ${DOCKET_TABLE} ADD COLUMN ${col} TEXT`);
    } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e;
    }
  }
  try {
    await pool.query(
      `CREATE INDEX idx_dockets_mobile_docket ON ${DOCKET_TABLE} (mobile(64), docket_no(191))`
    );
  } catch (e) {
    if (!/duplicate key name|already exists/i.test(e.message)) {
      console.warn('[db] docket index not created:', e.message);
    }
  }
  await require('../lib/performance-store').setup(pool);
  await require('../lib/operations').setup(pool);
  await require('../lib/kendra').setup(pool);
  await require('../lib/stock-notifications').setup(pool);
  return pool;
}

async function ping() {
  const pool = await getPool();
  await pool.query('SELECT 1');
  return true;
}

async function insertSubmission(data) {
  const pool = await getPool();
  const values = COLS.map((c) => (data[c] !== undefined ? data[c] : ''));
  const [res] = await pool.query(
    `INSERT INTO ${TABLE} (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`,
    values
  );
  return res.insertId;
}

async function getSubmissions() {
  const pool = await getPool();
  const [rows] = await pool.query(`SELECT * FROM ${TABLE} ORDER BY id DESC`);
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    type: r.type,
    name: r.name,
    email: r.email,
    phone: r.phone,
    organization: r.organization,
    city: r.city,
    state: r.state,
    kendraCode: r.kendraCode,
    orderType: r.orderType,
    subject: r.subject,
    details: r.details,
  }));
}

function docketValues(data, rowKey) {
  const mobile = normalizePhone(data.mobile);
  const docketNo = String(data.docket_no || '').trim();
  const storeCode = String(data.organization || '').trim();
  const key =
    docketNo ||
    (mobile
      ? 'MOB-' + mobile
      : storeCode
        ? 'STORE-' + storeCode.toLowerCase() + (rowKey ? '-' + rowKey : '')
        : '');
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
    store_owner: String(data.store_owner || '').trim(),
  };
}

async function upsertDocket(data, rowKey) {
  const pool = await getPool();
  const values = docketValues(data, rowKey);
  if (!values) return null;
  const [rows] = await pool.query(`SELECT id FROM ${DOCKET_TABLE} WHERE mobile=? AND docket_no=?`, [
    values.mobile,
    values.docket_no,
  ]);
  if (rows.length) {
    await pool.query(
      `UPDATE ${DOCKET_TABLE} SET courier=?, tracking=?, status=?, dispatch_date=?, organization=?, items=?, boxes=?, store_owner=? WHERE id=?`,
      [
        values.courier,
        values.tracking,
        values.status,
        values.dispatch_date,
        values.organization,
        values.items,
        values.boxes,
        values.store_owner,
        rows[0].id,
      ]
    );
    return rows[0].id;
  }
  const [res] = await pool.query(
    `INSERT INTO ${DOCKET_TABLE} (${DOCKET_COLS.join(',')}) VALUES (${DOCKET_COLS.map(() => '?').join(',')})`,
    DOCKET_COLS.map((c) => values[c])
  );
  return res.insertId;
}

// Import many dockets quickly: load them into a temporary table, update matches,
// then insert the rest in one statement. Avoids two round-trips per row.
async function bulkUpsertDockets(entries) {
  const pool = await getPool();
  const byKey = new Map();
  for (const entry of entries || []) {
    const values = docketValues(entry.data || entry.mapped, entry.rowKey || entry.rowNum);
    if (values) byKey.set(values.mobile + '\u0000' + values.docket_no, values);
  }
  const values = Array.from(byKey.values());
  if (!values.length) return { inserted: 0, updated: 0 };
  const conn = await pool.getConnection();
  try {
    await conn.query('DROP TEMPORARY TABLE IF EXISTS dockets_import');
    await conn.query(`CREATE TEMPORARY TABLE dockets_import LIKE ${DOCKET_TABLE}`);
    const CHUNK = 400;
    for (let i = 0; i < values.length; i += CHUNK) {
      const chunk = values.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => `(${DOCKET_COLS.map(() => '?').join(',')})`).join(',');
      await conn.query(
        `INSERT INTO dockets_import (${DOCKET_COLS.join(',')}) VALUES ${placeholders}`,
        chunk.flatMap((v) => DOCKET_COLS.map((c) => v[c]))
      );
    }
    const updateCols = DOCKET_COLS.filter((c) => c !== 'mobile' && c !== 'docket_no');
    await conn.query(
      `UPDATE ${DOCKET_TABLE} d
         JOIN dockets_import t ON d.mobile = t.mobile AND d.docket_no = t.docket_no
         SET ${updateCols.map((c) => `d.${c} = t.${c}`).join(', ')}`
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
       SELECT ${DOCKET_COLS.map((c) => `t.${c}`).join(', ')} FROM dockets_import t`
    );
    await conn.query('DROP TEMPORARY TABLE IF EXISTS dockets_import');
    return { inserted: ins.affectedRows || 0, updated: Number(matched && matched.c) || 0 };
  } catch (e) {
    try {
      await conn.query('DROP TEMPORARY TABLE IF EXISTS dockets_import');
    } catch (ignored) {
      /* ignore cleanup failure */
    }
    throw e;
  } finally {
    conn.release();
  }
}

function toDocket(r) {
  return {
    mobile: r.mobile,
    docketNo: r.docket_no,
    courier: r.courier,
    tracking: r.tracking,
    status: r.status,
    dispatchDate: r.dispatch_date,
    organization: r.organization,
    items: r.items,
    boxes: r.boxes,
    storeOwner: r.store_owner,
  };
}

async function getDocketsByPhone(rawPhone) {
  const pool = await getPool();
  const mobile = normalizePhone(rawPhone);
  if (!mobile) return [];
  const [rows] = await pool.query(
    `SELECT ${DOCKET_COLS.join(',')} FROM ${DOCKET_TABLE} WHERE mobile=? ORDER BY id DESC`,
    [mobile]
  );
  return rows.map(toDocket);
}

async function getDocketsByStore(rawStore) {
  const pool = await getPool();
  const store = String(rawStore || '')
    .trim()
    .toLowerCase();
  if (!store) return [];
  const [rows] = await pool.query(
    `SELECT ${DOCKET_COLS.join(',')} FROM ${DOCKET_TABLE} WHERE LOWER(organization)=? ORDER BY id DESC`,
    [store]
  );
  return rows.map(toDocket);
}

async function getStoreDispatches(storeCode) {
  if (!/^\d{1,12}$/.test(storeCode)) return [];
  const pool = getQueryPool();
  const [rows] = await pool.query(
    `SELECT docket_no, courier, tracking, status, dispatch_date, boxes, items
     FROM ${DOCKET_TABLE}
     WHERE LOWER(TRIM(organization)) REGEXP ?
     ORDER BY id DESC`,
    [`^((pmbjk|pmjbk|pmbi)[[:space:]_-]*)?${storeCode}$`]
  );
  return rows;
}

async function stockTable() {
  const pool = await getPool();
  if (!stockReady)
    stockReady = pool
      .query(
        'CREATE TABLE IF NOT EXISTS stock_snapshot (id INT PRIMARY KEY, payload LONGTEXT NOT NULL)'
      )
      .catch((error) => {
        stockReady = null;
        throw error;
      });
  await stockReady;
  return pool;
}
async function getStock() {
  const pool = await stockTable();
  const [rows] = await pool.query('SELECT payload FROM stock_snapshot WHERE id=1');
  return rows.length ? JSON.parse(rows[0].payload) : { items: [], updatedAt: null, version: null };
}
async function lockStockSnapshot(connection) {
  const [rows] = await connection.query('SELECT payload FROM stock_snapshot WHERE id=1 FOR UPDATE');
  return rows.length ? JSON.parse(rows[0].payload) : null;
}
async function replaceStock(items) {
  const pool = await stockTable();
  const snapshot = {
    items,
    updatedAt: new Date().toISOString(),
    version: require('crypto').randomUUID(),
  };
  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const previous = await lockStockSnapshot(c);
    await c.query(
      'INSERT INTO stock_snapshot (id,payload) VALUES (1,?) ON DUPLICATE KEY UPDATE payload=VALUES(payload)',
      [JSON.stringify(snapshot)]
    );
    await syncStockRows(c, snapshot, previous);
    await c.commit();
  } catch (e) {
    await c.rollback();
    throw e;
  } finally {
    c.release();
  }
  await deliverStockNotifications();
  return snapshot;
}
async function syncStockRows(connection, snapshot, previous) {
  await require('../lib/performance-store').sync(connection, snapshot, previous);
  await require('../lib/stock-shortages').record(connection, snapshot, Date.now(), previous);
  await require('../lib/stock-notifications').enqueue(connection, previous, snapshot);
}
async function deliverStockNotifications() {
  try {
    await require('../lib/stock-notifications').deliver(await getPool());
  } catch (error) {
    console.warn('[stock-alert] delivery pending retry', error.code || error.name);
  }
}
async function getStockAlerts(query) {
  const pool = await stockTable();
  return require('../lib/performance-store').alerts(pool, query);
}
async function getLowStockCount(threshold) {
  return require('../lib/performance-store').lowStockCount(await stockTable(), threshold);
}
async function dashboardCached(compute) {
  return require('../lib/performance-store').cachedDashboard(await getPool(), compute);
}
async function recordAudit(connection, actor, details) {
  await connection.query(
    'INSERT INTO order_event_details (event_id,actor,details) SELECT LAST_INSERT_ID(),?,?',
    [actor, JSON.stringify(details)]
  );
}
module.exports = {
  recordAudit,
  optimizedOrders: true,
  syncStockRows,
  deliverStockNotifications,
  getStockAlerts,
  getLowStockCount,
  dashboardCached,
  getPool,
  getQueryPool,
  ping,
  insertSubmission,
  getSubmissions,
  normalizePhone,
  upsertDocket,
  bulkUpsertDockets,
  getDocketsByPhone,
  getDocketsByStore,
  getStoreDispatches,
  getStock,
  lockStockSnapshot,
  replaceStock,
};
