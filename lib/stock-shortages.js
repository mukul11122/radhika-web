const catalogue = new Map(require('../assets/top-400.json').map(row => [String(row.code), row.name]));

async function setup(pool) {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS stock_shortage_products (code VARCHAR(100) PRIMARY KEY, name TEXT NOT NULL, available TINYINT NOT NULL, top400 TINYINT NOT NULL, first_seen_ms BIGINT NOT NULL)'
  );
  await pool.query(
    'CREATE TABLE IF NOT EXISTS stock_shortage_periods (id BIGINT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(100) NOT NULL, started_ms BIGINT NOT NULL, ended_ms BIGINT NULL, observed_only TINYINT NOT NULL, INDEX shortage_product (code, ended_ms, started_ms))'
  );
}

function availability(items) {
  const products = new Map([...catalogue].map(([code, name]) => [code, { name, available: false }]));
  for (const row of items) {
    const code = String(row.code ?? '').trim();
    if (!code) continue;
    const saved = products.get(code);
    products.set(code, {
      name: row.name || saved?.name || code,
      available: saved?.available || Number(row.available) > 0,
    });
  }
  return products;
}

// The caller holds the live stock row lock until both inventory and history commit.
async function record(connection, snapshot, now = Date.now(), previousSnapshot) {
  const [saved] = await connection.query('SELECT code, name, available, top400 FROM stock_shortage_products FOR UPDATE');
  if (!saved.length && previousSnapshot) {
    await record(connection, previousSnapshot, now);
    return record(connection, snapshot, now);
  }
  const current = availability(snapshot.items);
  const upserts = [], opened = [], closed = [];
  for (const previous of saved) {
    const next = current.get(previous.code) || { name: previous.name, available: false };
    current.delete(previous.code);
    const top400 = Number(catalogue.has(previous.code));
    const changed = next.available !== Boolean(Number(previous.available));
    if (changed) {
      if (next.available) closed.push(previous.code);
      else opened.push([previous.code, now, 0]);
    }
    if (next.name !== previous.name || changed || top400 !== Number(previous.top400))
      upserts.push([previous.code, next.name, Number(next.available), top400, now]);
  }
  for (const [code, row] of current) {
    upserts.push([code, row.name, Number(row.available), Number(catalogue.has(code)), now]);
    if (!row.available) opened.push([code, now, 1]);
  }
  for (let i = 0; i < upserts.length; i += 250)
    await connection.query(
      'INSERT INTO stock_shortage_products (code,name,available,top400,first_seen_ms) VALUES ? ON DUPLICATE KEY UPDATE name=VALUES(name),available=VALUES(available),top400=VALUES(top400)',
      [upserts.slice(i, i + 250)]
    );
  for (let i = 0; i < opened.length; i += 250)
    await connection.query(
      'INSERT INTO stock_shortage_periods (code,started_ms,observed_only) VALUES ?',
      [opened.slice(i, i + 250)]
    );
  for (let i = 0; i < closed.length; i += 250)
    await connection.query(
      'UPDATE stock_shortage_periods SET ended_ms=GREATEST(started_ms,?) WHERE ended_ms IS NULL AND code IN (?)',
      [now, closed.slice(i, i + 250)]
    );
}

async function baseline(pool, lockSnapshot) {
  const read = async db => {
    const [[row]] = await db.query('SELECT MIN(first_seen_ms) AS since FROM stock_shortage_products');
    return row.since;
  };
  const started = await read(pool);
  if (started != null) return Number(started);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const stock = await lockSnapshot(connection);
    const since = await read(connection);
    if (since == null && stock) await record(connection, stock);
    await connection.commit();
    const current = await read(connection);
    return current == null ? null : Number(current);
  } catch (error) {
    await connection.rollback();
    if (error.code === 'ER_NO_SUCH_TABLE') return null;
    throw error;
  } finally {
    connection.release();
  }
}

function register(app, { db, stockAuth }) {
  const report = (read) => [stockAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.employee) return res.sendStatus(403);
    try {
      res.json({ ok: true, ...await read(await db.getPool(), req) });
    } catch (error) {
      console.error('[stock-shortages]', error.code || error.name);
      res.status(503).json({ ok: false, message: 'Shortage history could not be loaded. Try again.' });
    }
  }];
  const pageNumber = raw => Math.min(10000, Math.max(1, Math.floor(Number(raw)) || 1));
  app.get('/api/admin/stock-shortages', ...report(async (pool, req) => {
    const since = await baseline(pool, db.lockStockSnapshot);
    if (since == null) return { items: [], since, more: false };
    const page = pageNumber(req.query.page);
    const q = String(req.query.q || '').trim().slice(0, 100).toLowerCase();
    const [rows] = await pool.query(
      `SELECT p.code,p.name,p.available,p.top400,
              SUM(s.observed_only=0) AS episodes,
              SUM(GREATEST(0,COALESCE(s.ended_ms,?) - s.started_ms)) AS duration,
              MAX(CASE WHEN s.ended_ms IS NULL THEN s.started_ms END) AS current_since
       FROM stock_shortage_products p JOIN stock_shortage_periods s ON s.code=p.code
       WHERE (?=0 OR p.top400=1) AND LOCATE(?,LOWER(CONCAT(p.code,' ',p.name)))>0
       GROUP BY p.code,p.name,p.available,p.top400
       HAVING episodes >= ?
       ORDER BY episodes DESC, p.available ASC, duration DESC, p.code ASC
       LIMIT 26 OFFSET ?`,
      [Date.now(), Number(req.query.top400 === '1'), q, req.query.repeated === '1' ? 2 : 0, (page - 1) * 25]
    );
    return { items: rows.slice(0, 25), since, more: rows.length > 25 };
  }));
  app.get('/api/admin/stock-shortages/periods', ...report(async (pool, req) => {
    const page = pageNumber(req.query.page);
    const code = String(req.query.code || '').trim().slice(0, 100);
    const [rows] = await pool.query(
      'SELECT started_ms,ended_ms,observed_only FROM stock_shortage_periods WHERE code=? ORDER BY started_ms DESC,id DESC LIMIT 26 OFFSET ?',
      [code, (page - 1) * 25]
    );
    return { periods: rows.slice(0, 25), more: rows.length > 25 };
  }));
}

module.exports = { setup, record, register };
