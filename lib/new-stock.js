const multer = require('multer');
const { createHash } = require('node:crypto');
const { expiryDate } = require('./order-insights');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5000;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1, fields: 0, parts: 2 },
}).single('file');

const headers = {
  code: ['drugcode', 'dc', 'itemcode'],
  hsn: ['hsncode', 'hsn'],
  name: ['drugname', 'medicinename', 'itemname', 'genericname'],
  uom: ['uomname', 'uom', 'packsize'],
  batch: ['batchno', 'batchnumber', 'batch'],
  expiry: ['exp', 'expiry', 'expdate', 'expirydate'],
};

function batchKey(item) {
  return JSON.stringify([item.code, item.batch, item.expiry, item.uom].map(value => String(value ?? '').trim().toLowerCase()));
}

function revision(payload) {
  return createHash('sha256').update(payload).digest('hex');
}

function compareBatches(previous, incoming) {
  const old = new Map(previous.map(item => [batchKey(item), item]));
  let added = 0, updated = 0, unchanged = 0;
  for (const item of incoming) {
    const key = batchKey(item);
    const match = old.get(key);
    if (!match) added++;
    else if (Object.keys(headers).some(field => item[field] !== match[field])) updated++;
    else unchanged++;
    old.delete(key);
  }
  return { added, updated, unchanged, removed: previous.length - updated - unchanged };
}

async function parseNewStock(buffer) {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new Error('This file could not be read as Excel. Choose a valid .xlsx file.');
  }

  for (const sheet of workbook.worksheets) {
    for (let index = 1; index <= Math.min(sheet.rowCount, 20); index++) {
      const columns = {};
      sheet.getRow(index).eachCell((cell, column) => {
        const title = cell.text.toLowerCase().replace(/[^a-z0-9]/g, '');
        const field = Object.keys(headers).find(key => headers[key].includes(title));
        if (field && !columns[field]) columns[field] = column;
      });
      if (!columns.code || !columns.name || !columns.batch || !columns.expiry) continue;
      const items = [];
      const seen = new Map();
      sheet.eachRow((row, number) => {
        if (number <= index) return;
        const item = Object.fromEntries(Object.keys(headers).map(field => {
          const cell = columns[field] ? row.getCell(columns[field]) : null;
          const value = cell?.value instanceof Date ? cell.value.toISOString().slice(0, 10) : cell?.text.trim() || '';
          return [field, value];
        }));
        if (Object.values(item).every(value => !value)) return;
        if (!item.code || !item.name || !item.batch || !item.expiry)
          throw new Error(`Row ${number} needs a drug code, drug name, batch number and expiry.`);
        if (Object.values(item).some(value => value.length > 500))
          throw new Error(`Row ${number} contains a value longer than 500 characters.`);
        const month = item.expiry.match(/^(0?[1-9]|1[0-2])[-/](\d{4})$/);
        if (month) item.expiry = month[1].padStart(2, '0') + '-' + month[2];
        else {
          const date = expiryDate(item.expiry);
          if (!date) throw new Error(`Row ${number} has an invalid expiry. Use MM-YYYY or a full date.`);
          item.expiry = date;
        }
        const key = batchKey(item);
        if (seen.has(key)) throw new Error(`Row ${number} duplicates the batch on row ${seen.get(key)}.`);
        seen.set(key, number);
        items.push(item);
        if (items.length > MAX_ROWS) throw new Error('Choose a file with up to 5,000 batch rows.');
      });
      if (!items.length) throw new Error('The worksheet contains no batch rows.');
      return items;
    }
  }
  throw new Error('Required columns: Drug Code, Drug Name, Batch No and Exp.');
}

async function readLatest(pool) {
  try {
    const [rows] = await pool.query('SELECT filename,payload FROM new_stock_snapshot WHERE id=1');
    return rows[0];
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }
}

function register(app, { db, stockAuth }) {
  const tables = new WeakMap();
  async function createTable(pool) {
    if (!tables.has(pool)) {
      tables.set(pool, pool.query(
        'CREATE TABLE IF NOT EXISTS new_stock_snapshot (id TINYINT PRIMARY KEY, filename VARCHAR(255) NOT NULL, payload LONGTEXT NOT NULL)'
      ).catch(error => {
        tables.delete(pool);
        throw error;
      }));
    }
    await tables.get(pool);
  }

  function adminOnly(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (req.employee) return res.status(403).json({ ok: false, message: 'New Stock is available to administrators.' });
    next();
  }

  app.get('/api/admin/new-stock', stockAuth, adminOnly, async (req, res) => {
    try {
      const latest = await readLatest(db.getQueryPool());
      res.json({ ok: true, snapshot: latest ? { ...JSON.parse(latest.payload), filename: latest.filename } : null });
    } catch (error) {
      console.error('[new-stock-read]', error.code || error.name);
      res.status(503).json({ ok: false, message: 'The New Stock list could not be loaded. Try again.' });
    }
  });

  app.post(['/api/admin/new-stock', '/api/admin/new-stock/preview'], stockAuth, adminOnly, (req, res) => {
    upload(req, res, async error => {
      const filename = req.file?.originalname || '';
      if (error || filename.length > 255 || !/\.xlsx$/i.test(filename))
        return res.status(400).json({ ok: false, message: 'Choose one Excel .xlsx file up to 2 MB.' });
      const preview = req.path.endsWith('/preview');
      const version = req.get('X-New-Stock-Version');
      if (!preview && version !== 'empty' && !/^[a-f0-9]{64}$/.test(version || ''))
        return res.status(400).json({ ok: false, message: 'Preview the file before confirming the replacement.' });
      let items;
      try {
        items = await parseNewStock(req.file.buffer);
      } catch (parseError) {
        return res.status(400).json({ ok: false, message: parseError.message });
      }
      try {
        const snapshot = { items, updatedAt: new Date().toISOString() };
        const payload = JSON.stringify(snapshot);
        if (Buffer.byteLength(payload) > MAX_BYTES)
          return res.status(400).json({ ok: false, message: 'The batch data exceeds 2 MB. Choose a smaller list.' });
        const pool = db.getQueryPool();
        if (preview) {
          const latest = await readLatest(pool);
          const changes = compareBatches(latest ? JSON.parse(latest.payload).items : [], items);
          return res.json({ ok: true, changes, version: latest ? revision(latest.payload) : 'empty' });
        }
        const changed = () => res.status(409).json({ ok: false, message: 'The saved list changed. Preview the file again before replacing it.' });
        if (version !== 'empty') {
          const [result] = await pool.query(
            'UPDATE new_stock_snapshot SET filename=?,payload=? WHERE id=1 AND SHA2(payload,256)=?',
            [filename, payload, version]
          );
          if (!result.affectedRows) return changed();
          return res.json({ ok: true, snapshot: { ...snapshot, filename } });
        }
        const replace = () => pool.query(
          'INSERT INTO new_stock_snapshot (id,filename,payload) VALUES (1,?,?)',
          [filename, payload]
        );
        try {
          await replace();
        } catch (error) {
          if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
          await createTable(pool);
          await replace();
        }
        res.json({ ok: true, snapshot: { ...snapshot, filename } });
      } catch (saveError) {
        if (saveError.code === 'ER_DUP_ENTRY')
          return res.status(409).json({ ok: false, message: 'The saved list changed. Preview the file again before replacing it.' });
        console.error('[new-stock-save]', saveError.code || saveError.name);
        res.status(503).json({ ok: false, message: 'The New Stock list could not be saved. Try again.' });
      }
    });
  });
}

module.exports = { parseNewStock, readLatest, register };
