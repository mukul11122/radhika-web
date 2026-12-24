const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const multer = require('multer');
const db = require('./db');
const trackLimit = require('../lib/track-limit');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
app.use(cors());
app.use(require('../lib/operations').monitor(db));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const CONFIG = {
  notifyEmail: process.env.NOTIFY_EMAIL || 'info@radhikaagencies.com,radhikaagencies@ymail.com',
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPass: process.env.ADMIN_PASS || 'admin',
  adminSecret: process.env.ADMIN_SECRET || 'dev-secret-change-me',
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    from: process.env.SMTP_FROM || process.env.SMTP_USER || '',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
  },
};

const VALID_TYPES = ['enquiry', 'order', 'contact'];

function makeToken(user) {
  const payload = Buffer.from(JSON.stringify({ user, ts: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', CONFIG.adminSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = crypto
    .createHmac('sha256', CONFIG.adminSecret)
    .update(payload)
    .digest('base64url');
  if (sig !== expected) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.user;
  } catch {
    return false;
  }
}
function auth(req, res, next) {
  const token = req.headers['authorization'] || req.query.token || '';
  const clean = token.replace(/^Bearer\s+/i, '');
  if (verifyToken(clean) !== CONFIG.adminUser)
    return res.status(401).json({ ok: false, message: 'Unauthorized' });
  next();
}

const DEFAULT_COURIER_ACCOUNTS = [
  { user: 'courier1', pass: 'roZBhIeStc' },
  { user: 'courier2', pass: 'Xvc0wT5pq18' },
  { user: 'courier3', pass: 'VYGh4wew' },
  { user: 'courier4', pass: 'nYTKJ5Vdej4' },
  { user: 'courier5', pass: 'hZKZCyG0vc8' },
];
function parseCourierAccounts() {
  const raw = process.env.COURIER_ACCOUNTS;
  if (raw && raw.trim()) {
    const parsed = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const idx = pair.indexOf(':');
        return { user: pair.slice(0, idx).trim(), pass: pair.slice(idx + 1).trim() };
      })
      .filter((a) => a.user && a.pass);
    if (parsed.length) return parsed;
  }
  return DEFAULT_COURIER_ACCOUNTS;
}
CONFIG.courierAccounts = parseCourierAccounts();

function isCourier(user) {
  return (
    Array.isArray(CONFIG.courierAccounts) && CONFIG.courierAccounts.some((a) => a.user === user)
  );
}
function authCourier(req, res, next) {
  const token = req.headers['authorization'] || req.query.token || '';
  const clean = token.replace(/^Bearer\s+/i, '');
  const user = verifyToken(clean);
  if (!user || !isCourier(user))
    return res.status(401).json({ ok: false, message: 'Unauthorized' });
  next();
}

const DOCKET_FIELD_ALIASES = {
  mobile: ['mobile', 'mobile number', 'phone', 'contact', 'contact number', 'whatsapp', 'mob'],
  docket_no: [
    'docket no',
    'docket',
    'docket no.',
    'invoice',
    'invoice no',
    'invoice no.',
    'lr',
    'lr no',
    'lr no.',
    'consignment',
    'challan',
    'challan no',
  ],
  courier: ['courier', 'courier name', 'courier service', 'transporter', 'transport', 'carrier'],
  tracking: [
    'tracking',
    'tracking no',
    'tracking number',
    'tracking id',
    'awb',
    'awb no',
    'awb number',
  ],
  status: ['status', 'dispatch status', 'current status', 'delivery status'],
  dispatch_date: ['date', 'dispatch date', 'dispatched on', 'ship date', 'dispatch dt'],
  organization: [
    'organization',
    'org',
    'storecode',
    'store code',
    'kendra',
    'kendra name',
    'customer',
    'customer name',
    'party',
    'party name',
  ],
  items: [
    'items',
    'item details',
    'description',
    'contents',
    'product',
    'products',
    'details',
    'remarks',
  ],
  boxes: [
    'boxes',
    'no of box',
    'no of boxes',
    'no. of box',
    'no. of boxes',
    'box count',
    'boxes count',
    'packets',
    'packet count',
    'cartons',
  ],
  store_owner: [
    'store owner',
    'store owner name',
    'owner',
    'owner name',
    'dealer',
    'dealer name',
    'consignee',
    'consignee name',
    'kendra owner',
    'shop owner',
    'proprietor',
    'receiver',
    'receiver name',
  ],
};

const KNOWN_HEADERS = Object.values(DOCKET_FIELD_ALIASES).flat();

function normHeader(c) {
  return String(c == null ? '' : c)
    .replace(/[_\s]+/g, ' ')
    .trim()
    .toLowerCase();
}

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

function fmtExcelSerial(n) {
  const d = new Date(EXCEL_EPOCH_MS + Math.round(n) * 86400000);
  const dd = d.getUTCDate().toString().padStart(2, '0');
  const mm = (d.getUTCMonth() + 1).toString().padStart(2, '0');
  return dd + '/' + mm + '/' + d.getUTCFullYear();
}

function fmtDate(v) {
  if (v instanceof Date && !isNaN(v)) {
    const d = v.getDate().toString().padStart(2, '0');
    const m = (v.getMonth() + 1).toString().padStart(2, '0');
    const y = v.getFullYear();
    return d + '/' + m + '/' + y;
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 100000) {
    return fmtExcelSerial(v);
  }
  const s = String(v == null ? '' : v).trim();
  if (/^\d{4,6}$/.test(s)) {
    const n = Number(s);
    if (n > 20000 && n < 80000) return fmtExcelSerial(n);
  }
  return s;
}

function normalizeCell(v) {
  if (v == null) return '';
  if (v instanceof Date) return fmtDate(v);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text || '').join('').trim();
    if (v.text != null) return String(v.text).trim();
    if (v.result != null) return String(v.result).trim();
    return '';
  }
  return String(v).trim();
}

function isEmptyCell(v) {
  return normalizeCell(v) === '';
}

const FALLBACK_HEADERS = [
  'date',
  'storecode',
  'docket no.',
  'store owner',
  'no of box',
  'mobile number',
  'courier name',
];

function mapDocketRow(headers, row) {
  const norm = headers.map(normHeader);
  const used = new Set();
  const get = (field) => {
    for (const alias of DOCKET_FIELD_ALIASES[field]) {
      for (let i = 0; i < norm.length; i++) {
        if (used.has(i)) continue;
        const h = norm[i];
        if (!h) continue;
        if (h === alias || h.includes(alias) || (alias.length >= 3 && alias.includes(h))) {
          used.add(i);
          const v = row[i];
          // If this column is blank, keep looking for another alias that has a value.
          if (isEmptyCell(v)) break;
          return v;
        }
      }
    }
    return '';
  };
  return {
    mobile: normalizeCell(get('mobile')),
    docket_no: normalizeCell(get('docket_no')),
    courier: normalizeCell(get('courier')),
    tracking: normalizeCell(get('tracking')),
    status: normalizeCell(get('status')),
    dispatch_date: fmtDate(get('dispatch_date')),
    organization: normalizeCell(get('organization')),
    items: normalizeCell(get('items')),
    boxes: normalizeCell(get('boxes')),
    store_owner: normalizeCell(get('store_owner')),
  };
}

function docketHeaderScore(values) {
  const seen = new Set();
  let score = 0;
  for (const raw of values) {
    const h = normHeader(raw);
    if (!h || seen.has(h)) continue;
    seen.add(h);
    if (KNOWN_HEADERS.some((a) => h === a || h.includes(a) || (a.length >= 3 && a.includes(h)))) {
      score++;
    }
  }
  return score;
}

// Find the most likely header row. Rows that repeat a single title (banner rows)
// are ignored so a title like "TRACK DOCKET LIST" cannot outscore the real header.
function detectHeaderRow(sheet) {
  let best = { rowNum: 0, headers: FALLBACK_HEADERS, score: 0 };
  const scanLimit = Math.min(15, sheet.rowCount);
  for (let r = 1; r <= scanLimit; r++) {
    const raw = sheet.getRow(r).values.slice(1);
    const distinct = new Set(raw.map(normHeader).filter(Boolean));
    if (distinct.size < 2) continue;
    const score = docketHeaderScore(raw);
    if (score > best.score) best = { rowNum: r, headers: raw.map(normHeader), score };
  }
  if (best.score < 2) return { rowNum: 0, headers: FALLBACK_HEADERS.slice(), score: 0 };
  return best;
}

// Default to the last worksheet that has a recognizable header (newest data),
// unless the caller asks for a specific sheet by name or 1-based index.
function pickWorksheet(workbook, requested) {
  const sheets = workbook.worksheets || [];
  if (!sheets.length) return null;
  const q = String(requested == null ? '' : requested).trim();
  if (q) {
    const lower = q.toLowerCase();
    const byName = sheets.find((s) => s.name.trim().toLowerCase() === lower);
    if (byName) return byName;
    const idx = Number(q);
    if (Number.isInteger(idx) && idx >= 1 && idx <= sheets.length) return sheets[idx - 1];
    const byPartial = sheets.find((s) => s.name.toLowerCase().includes(lower));
    if (byPartial) return byPartial;
  }
  for (let i = sheets.length - 1; i >= 0; i--) {
    if (detectHeaderRow(sheets[i]).rowNum > 0) return sheets[i];
  }
  return sheets[0];
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: size }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) break;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

const { courierTrackUrl } = require('../lib/courier-tracking');

const COLUMNS = [
  { header: 'ID', key: 'id', width: 8 },
  { header: 'Date', key: 'date', width: 22 },
  { header: 'Type', key: 'type', width: 12 },
  { header: 'Name', key: 'name', width: 24 },
  { header: 'Email', key: 'email', width: 26 },
  { header: 'Phone', key: 'phone', width: 16 },
  { header: 'Organization', key: 'organization', width: 26 },
  { header: 'City', key: 'city', width: 16 },
  { header: 'State', key: 'state', width: 16 },
  { header: 'Kendra Code', key: 'kendraCode', width: 14 },
  { header: 'Order Type', key: 'orderType', width: 18 },
  { header: 'Subject', key: 'subject', width: 24 },
  { header: 'Details', key: 'details', width: 60 },
];

async function sendEmail(data) {
  if (!CONFIG.smtp.user || !CONFIG.smtp.pass) return false;
  const transporter = nodemailer.createTransport({
    host: CONFIG.smtp.host,
    port: CONFIG.smtp.port,
    secure: CONFIG.smtp.secure,
    auth: { user: CONFIG.smtp.user, pass: CONFIG.smtp.pass },
  });
  const fields = [
    ['Type', data.type],
    ['Name', data.name],
    ['Email', data.email],
    ['Phone', data.phone],
    ['Organization', data.organization],
    ['City', data.city],
    ['State', data.state],
    ['Kendra Code', data.kendraCode],
    ['Order Type', data.orderType],
    ['Subject', data.subject],
    ['Details', data.details],
  ].filter(([, v]) => v);
  const rows = fields
    .map(([k, v]) => `<b>${k}:</b> ${String(v).replace(/</g, '&lt;')}`)
    .join('<br>');
  await transporter.sendMail({
    from: CONFIG.smtp.from,
    to: CONFIG.notifyEmail,
    subject: `New ${data.type} submission from ${data.name}`,
    html: `<h3>New Radhika Agencies Submission (${data.type})</h3>${rows}<hr><small>Received ${new Date().toLocaleString('en-IN')}</small>`,
  });
  return true;
}

app.get('/api/health', async (req, res) => {
  try {
    await db.ping();
    res.json({ ok: true });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

async function handleSubmit(req, res) {
  try {
    const b = req.body || {};
    const type = String(b.type || '')
      .trim()
      .toLowerCase();
    if (!VALID_TYPES.includes(type))
      return res.status(400).json({ ok: false, message: 'Invalid submission type.' });
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').trim();
    if (!name || !phone)
      return res.status(400).json({ ok: false, message: 'Name and phone are required.' });
    if (!/^[0-9+\-\s]{7,15}$/.test(phone))
      return res.status(400).json({ ok: false, message: 'Invalid contact number.' });
    const clean = {
      type,
      name,
      email: b.email ? String(b.email).trim() : '',
      phone,
      organization: b.organization ? String(b.organization).trim() : '',
      city: b.city ? String(b.city).trim() : '',
      state: b.state ? String(b.state).trim() : '',
      kendraCode: b.kendraCode ? String(b.kendraCode).trim() : '',
      orderType: b.orderType ? String(b.orderType).trim() : '',
      subject: b.subject ? String(b.subject).trim() : '',
      details: b.details ? String(b.details).trim() : '',
    };
    const id = await db.insertSubmission(clean);
    const emailed = await sendEmail(clean).catch(() => false);
    res.json({
      ok: true,
      id,
      emailed,
      message: 'Submission received. Our team will respond shortly.',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, message: 'Server error. Please try again.' });
  }
}

app.post('/api/submit', handleSubmit);
app.post('/api/enquiry', (req, res) => {
  const b = req.body || {};
  req.body = {
    type: 'enquiry',
    name: b.name,
    phone: b.contact,
    organization: b.location,
    kendraCode: b.storeCode,
    details: b.question,
  };
  return handleSubmit(req, res);
});
app.post('/api/admin/login', (req, res) => {
  const { user, pass } = req.body || {};
  if (user === CONFIG.adminUser && pass === CONFIG.adminPass)
    return res.json({ ok: true, token: makeToken(user) });
  res.status(401).json({ ok: false, message: 'Invalid credentials' });
});
app.post('/api/courier/login', (req, res) => {
  const { user, pass } = req.body || {};
  const account = (CONFIG.courierAccounts || []).find((a) => a.user === user && a.pass === pass);
  if (account) return res.json({ ok: true, token: makeToken(account.user) });
  res.status(401).json({ ok: false, message: 'Invalid credentials' });
});

app.post('/api/courier/dockets/upload', authCourier, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, message: 'No file data provided.' });
    const buf = req.file.buffer;
    const workbook = new (require('exceljs').Workbook)();
    await workbook.xlsx.load(buf);
    const sheet = pickWorksheet(workbook, req.body && req.body.sheet);
    if (!sheet) return res.status(400).json({ ok: false, message: 'Excel sheet is empty.' });
    const { rowNum: headerRowNum, headers: headerRow } = detectHeaderRow(sheet);
    let inserted = 0,
      skipped = 0,
      errors = 0;
    const seenKeys = new Set();
    const rowsToImport = [];
    for (let r = headerRowNum + 1; r <= sheet.rowCount; r++) {
      const cells = sheet.getRow(r).values.slice(1);
      if (!cells || cells.length === 0 || cells.every(isEmptyCell)) continue;
      const mapped = mapDocketRow(headerRow, cells);
      const mobile = db.normalizePhone(mapped.mobile);
      const docketNo = String(mapped.docket_no || '').trim();
      if (!mobile && !docketNo) {
        skipped++;
        continue;
      }
      // Mirror the upsert key: docket number, else the mobile number.
      const key = docketNo ? 'DKT|' + docketNo.toLowerCase() : 'MOB|' + mobile;
      if (seenKeys.has(key)) {
        skipped++;
        continue;
      }
      seenKeys.add(key);
      rowsToImport.push({ data: mapped, rowKey: r });
    }
    let created = 0,
      updated = 0;
    try {
      const result = await db.bulkUpsertDockets(rowsToImport);
      created = result.inserted;
      updated = result.updated;
      inserted = created + updated;
    } catch (bulkErr) {
      console.error('Bulk docket import failed, falling back to row-by-row:', bulkErr);
      await mapLimit(rowsToImport, 6, async ({ data, rowKey }) => {
        try {
          await db.upsertDocket(data, rowKey);
          inserted++;
          created++;
        } catch (rowErr) {
          errors++;
        }
      });
    }
    res.json({
      ok: true,
      inserted,
      created,
      updated,
      skipped,
      errors,
      sheet: sheet.name,
      message: `Imported ${inserted} docket(s) from "${sheet.name}"${updated ? ` (${created} new, ${updated} updated)` : ''}, skipped ${skipped} row(s)${errors ? ', ' + errors + ' row(s) with errors' : ''}.`,
    });
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ ok: false, message: 'Failed to parse file. Ensure it is a valid .xlsx workbook.' });
  }
});

const docketRateLimit = new Map();
const DOCKET_RL_MAX = 5;
const DOCKET_RL_WINDOW = 60 * 60 * 1000;
function checkDocketRateLimit(mobile) {
  const now = Date.now();
  const hits = (docketRateLimit.get(mobile) || []).filter((t) => now - t < DOCKET_RL_WINDOW);
  if (hits.length >= DOCKET_RL_MAX) {
    docketRateLimit.set(mobile, hits);
    return false;
  }
  hits.push(now);
  docketRateLimit.set(mobile, hits);
  return true;
}

app.get('/api/docket', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    // The Track page sends track=1. Admin and My Orders lookups are not counted.
    let searchesLeft;
    const overDailyLimit = async () => {
      if (req.query.track !== '1') return false;
      searchesLeft = await trackLimit.useSearch(await db.getPool(), req, res);
      return searchesLeft === null;
    };
    const phone = String(req.query.phone || '').trim();
    const store = String(req.query.store || '').trim();
    if (!phone && !store)
      return res
        .status(400)
        .json({ ok: false, message: 'Please enter a mobile number or store code.' });
    let dockets;
    if (phone) {
      const mobile = db.normalizePhone(phone);
      if (!mobile)
        return res.status(400).json({ ok: false, message: 'Please enter a valid mobile number.' });
      if (!checkDocketRateLimit('p:' + mobile))
        return res
          .status(429)
          .json({ ok: false, message: 'Too many lookups. Please try again after an hour.' });
      if (await overDailyLimit())
        return res.status(429).json({ ok: false, message: trackLimit.MESSAGE });
      dockets = await db.getDocketsByPhone(mobile);
    } else {
      if (!checkDocketRateLimit('s:' + store.toLowerCase()))
        return res
          .status(429)
          .json({ ok: false, message: 'Too many lookups. Please try again after an hour.' });
      if (await overDailyLimit())
        return res.status(429).json({ ok: false, message: trackLimit.MESSAGE });
      dockets = await db.getDocketsByStore(store);
    }
    res.json({
      ok: true,
      searchesLeft,
      found: dockets.length > 0,
      dockets: dockets.map((d) => ({ ...d, trackUrl: courierTrackUrl(d.courier, d.tracking || d.docketNo) })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, message: 'Server error. Please try again.' });
  }
});

app.get('/api/admin/enquiries', auth, async (req, res) => {
  try {
    res.json({ ok: true, enquiries: await db.getSubmissions() });
  } catch (e) {
    res.status(500).json({ ok: false, message: e.message });
  }
});

app.get('/api/admin/download', auth, async (req, res) => {
  try {
    const rows = await db.getSubmissions();
    const workbook = new (require('exceljs').Workbook)();
    const worksheet = workbook.addWorksheet('Submissions');
    worksheet.columns = COLUMNS;
    worksheet.getRow(1).font = { bold: true };
    rows
      .slice()
      .reverse()
      .forEach((r) => worksheet.addRow(r));
    const buf = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Disposition', 'attachment; filename="submissions.xlsx"');
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.send(buf);
  } catch (e) {
    res.status(500).json({ ok: false, message: e.message });
  }
});

app.get('/api/stock', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const snapshot = await db.getStock();
    const offset = Number(req.query.offset || 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      return res.status(400).json({ ok: false, message: 'Invalid stock page.' });
    const snapshotToken = snapshot.revision || snapshot.version;
    if (!offset && snapshotToken && req.query.ifSnapshot === snapshotToken)
      return res.json({ ok: true, unchanged: true, snapshotToken });
    if (req.query.snapshot && req.query.snapshot !== snapshotToken)
      return res
        .status(409)
        .json({ ok: false, message: 'Stock changed while loading. Please refresh.' });
    const items = [];
    let bytes = 0;
    for (let i = offset; i < snapshot.items.length; i++) {
      const row = snapshot.items[i],
        size = Buffer.byteLength(JSON.stringify(row));
      if (items.length && (bytes + size > 1024 * 1024 || items.length >= 5000)) break;
      items.push(row);
      bytes += size;
    }
    const nextOffset = offset + items.length < snapshot.items.length ? offset + items.length : null;
    if (req.query.compact === '1') {
      const fields = [...new Set(items.flatMap(row => Object.keys(row)))];
      return res.json({ ok: true, ...snapshot, fields, items: items.map(row => fields.map(key => row[key] ?? null)), snapshotToken, nextOffset });
    }
    res.json({ ok: true, ...snapshot, items, snapshotToken, nextOffset });
  } catch (e) {
    console.error('[stock]', e.message);
    res
      .status(503)
      .json({ ok: false, message: 'Stock is temporarily unavailable. Please try again.' });
  }
});
function stockSecret() {
  return process.env.STOCK_UPLOAD_PASSWORD;
}
function stockSign(payload) {
  return crypto.createHmac('sha256', stockSecret()).update(payload).digest('base64url');
}
async function verifyAdditionalAdmin(username, password) {
  let accounts;
  try { accounts = JSON.parse(process.env.ADDITIONAL_ADMIN_ACCOUNTS || '[]'); }
  catch { return false; }
  if (!Array.isArray(accounts) || password.length > 128) return false;
  const account = accounts.find(item => item && item.username === username);
  if (!account || !/^[0-9a-f]{32}$/i.test(account.salt || '') || !/^[0-9a-f]{128}$/i.test(account.hash || '')) return false;
  const actual = await new Promise((resolve, reject) => crypto.scrypt(password, Buffer.from(account.salt, 'hex'), 64, (error, key) => error ? reject(error) : resolve(key)));
  const expected = Buffer.from(account.hash, 'hex');
  return crypto.timingSafeEqual(actual, expected);
}
async function stockAuth(req, res, next) {
  const secret = stockSecret();
  if (!secret)
    return res.status(503).json({ ok: false, message: 'Stock upload password is not configured.' });
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const parts = token.split('.');
    if (parts.length !== 2) throw new Error();
    const [payload, sig] = parts;
    const expected = stockSign(payload);
    if (
      sig.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
    )
      throw new Error();
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (data.scope === 'employee-report') {
      const access = require('../lib/employee-access');
      const employee = await access.authenticate(db, req.headers.authorization);
      const section = access.requiredSection(req.method, req.path);
      if (!section || !employee.sections.includes(section)) return res.status(403).json({ok:false,message:'You do not have access to this section.'});
      req.employee = employee;
      req.adminUser = 'Employee: ' + employee.username;
      return next();
    }
    if (data.scope !== 'stock-upload-login' || !Number.isFinite(data.exp) || Date.now() > data.exp) throw new Error();
    req.adminUser = typeof data.user === 'string' && /^[a-z0-9._-]{1,40}$/i.test(data.user) ? data.user : 'mukul';
    return next();
  } catch {
    res.status(401).json({ ok: false, message: 'Enter the stock upload password to continue.' });
  }
}
app.post('/api/stock/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = stockSecret();
  if (!secret)
    return res.status(503).json({ ok: false, message: 'Stock upload password is not configured.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const actual = crypto
    .createHash('sha256')
    .update(password)
    .digest();
  const expected = crypto.createHash('sha256').update(secret).digest();
  let allowed = username === 'mukul' && crypto.timingSafeEqual(actual, expected);
  if (!allowed && username !== 'mukul') {
    try { allowed = await verifyAdditionalAdmin(username, password); }
    catch { return res.status(503).json({ok:false,message:'Admin login is temporarily unavailable.'}); }
  }
  if (!allowed)
    return res
      .status(401)
      .json({ ok: false, message: 'Incorrect username or password. Please try again.' });
  const payload = Buffer.from(
    JSON.stringify({ scope: 'stock-upload-login', user: username, exp: Date.now() + 30 * 60 * 1000 })
  ).toString('base64url');
  res.json({ ok: true, token: payload + '.' + stockSign(payload) });
});
require('../lib/stock-large-upload').register(app, { db, stockAuth });
require('../lib/new-stock').register(app, { db, stockAuth });
require('../lib/stock-shortages').register(app, { db, stockAuth });
require('../lib/order-admin').register(app, { db, stockAuth });
require('../lib/stock-management').register(app, { db, stockAuth });
require('../lib/order-insights').register(app, { db, stockAuth });
require('../lib/operations').register(app, { db, stockAuth });
require('../lib/admin-dockets').register(app, { db, stockAuth, courierTrackUrl });
require('../lib/kendra').register(app, { db, stockAuth });
require('../lib/employees').register(app, { db, stockAuth });
require('../lib/employee-access').register(app, { db, stockAuth });
const emailTransport = () =>
  nodemailer.createTransport({
    host: CONFIG.smtp.host,
    port: CONFIG.smtp.port,
    secure: CONFIG.smtp.secure,
    auth: { user: CONFIG.smtp.user, pass: CONFIG.smtp.pass },
    connectionTimeout: 10000,
    socketTimeout: 15000,
  });
app.get('/api/admin/email-health', stockAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const configured = CONFIG.smtp.host === 'smtp.resend.com' && CONFIG.smtp.user === 'resend' && CONFIG.smtp.pass.startsWith('re_') && !!CONFIG.smtp.from;
  if (!configured) return res.status(503).json({ok:false, message:'Resend configuration is incomplete.', resendConfigured:false});
  const transport = emailTransport();
  try { await transport.verify(); res.json({ok:true, resendConfigured:true, authenticated:true, message:'Resend SMTP authentication verified. No email sent.'}); }
  catch(error) {res.status(503).json({ok:false,resendConfigured:true,authenticated:false,code:error.code || 'CONNECTION_FAILED'});}
  finally {transport.close();}
});
require('../lib/email-delivery').register(app, {
  db,
  stockAuth,
  transport: emailTransport,
  from: CONFIG.smtp.from,
});
require('../lib/pin-recovery').register(app, {
  db,
  transport: emailTransport,
  from: CONFIG.smtp.from,
});
app.get('/api/admin/performance', stockAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const pool = await db.getPool();
    await require('../lib/performance-store').ensureRows(pool);
    const [version] = await pool.query('SELECT VERSION() AS version');
    const [counts] = await pool.query('SELECT COUNT(*) AS stockRows FROM stock_records');
    const [plan] = await pool.query(
      'EXPLAIN SELECT id FROM stock_requests WHERE store_code=? AND BINARY store_code=BINARY ? ORDER BY created_at DESC,id DESC LIMIT 21',
      ['22167', '22167']
    );
    let diagnosticPlans;
    if (req.query.details === '1') {
      const queries = {
        orders: "EXPLAIN SELECT r.id,COALESCE(m.status,'New') AS status FROM stock_requests r LEFT JOIN order_management m ON m.request_id=r.id WHERE COALESCE(m.status,'New') NOT IN ('Cancelled','Delivered') ORDER BY r.created_at DESC,r.id DESC LIMIT 10",
        overdue: "EXPLAIN SELECT COUNT(*) FROM stock_requests r LEFT JOIN order_management m ON m.request_id=r.id WHERE COALESCE(m.status,'New') IN ('New','Accepted','Challan Ready','Under Packing','Packed') AND COALESCE((SELECT MAX(e.created_at) FROM order_events e WHERE e.request_id=r.id AND e.status=COALESCE(m.status,'New')),r.created_at) <= CURRENT_TIMESTAMP - INTERVAL 24 HOUR",
        workload: "EXPLAIN SELECT w.employee_id,COALESCE(m.status,'New') AS status,COUNT(*) FROM stock_requests r LEFT JOIN order_management m ON m.request_id=r.id LEFT JOIN order_workflow w ON w.request_id=r.id GROUP BY w.employee_id,COALESCE(m.status,'New')",
        dispatch: "EXPLAIN SELECT r.id,(SELECT MIN(e.created_at) FROM order_events e WHERE e.request_id=r.id AND e.status='Dispatched') FROM stock_requests r LEFT JOIN order_management m ON m.request_id=r.id WHERE COALESCE(m.status,'New') IN ('Dispatched','Delivered')",
      };
      const entries = await Promise.all(Object.entries(queries).map(async ([name, sql]) => {
        const [rows] = await pool.query(sql);
        return [name, rows.map(row => ({ table: row.table, access: row.type, key: row.key, estimatedRows: row.rows, extra: row.Extra }))];
      }));
      diagnosticPlans = Object.fromEntries(entries);
    }
    const hint = (process.env.DB_HOST || '').match(
      /(?:ap|eu|us|sa|ca|me|af)-(?:south|southeast|northeast|north|central|west|east)-?\d|(?:mum|bom|sin|sgp|fra|lon|nyc|blr|ams|sfo)\d/gi
    );
    res.json({
      ok: true,
      databaseVersion: version[0].version,
      stockRows: counts[0].stockRows,
      orderHistoryIndex: plan[0]?.key || null,
      databaseRegionHint: hint,
      functionRegion: process.env.VERCEL_REGION || null,
      ...(diagnosticPlans ? { diagnosticPlans } : {}),
    });
  } catch (e) {
    console.error('[performance]', e.message);
    res.status(503).json({ ok: false, message: 'Database optimization could not be verified.' });
  }
});
app.post('/api/admin/stock/upload', stockAuth, (req, res) => {
  const stockUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  }).single('file');
  stockUpload(req, res, async (err) => {
    if (err)
      return res
        .status(400)
        .json({ ok: false, message: 'Choose one .xlsx or CSV file up to 20 MB.' });
    if (!req.file) return res.status(400).json({ ok: false, message: 'Choose a stock file.' });
    let items;
    try {
      items = await require('../lib/stock').parseStock(req.file.buffer, req.file.originalname);
    } catch (e) {
      return res.status(400).json({ ok: false, message: e.message });
    }
    try {
      const result = await db.replaceStock(items);
      res.json({ ok: true, count: items.length, updatedAt: result.updatedAt });
    } catch (e) {
      console.error('[stock-upload]', e.message);
      res.status(503).json({ ok: false, message: 'Stock could not be saved. Please try again.' });
    }
  });
});

app.post('/api/stock/submit', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const {
    RECIPIENTS,
    orderItems,
    unavailableItems,
    mailContent,
    payloadHash,
  } = require('../lib/stock-order');
  const storeCode = String(req.body?.storeCode || '').trim(),
    mobile = String(req.body?.mobile || '').trim();
  if (!/^[A-Za-z0-9-]{1,40}$/.test(storeCode) || !/^\d{10}$/.test(mobile))
    return res
      .status(400)
      .json({ ok: false, message: 'Store Code and a valid 10-digit Mobile No. are required.' });
  const id = String(req.body?.requestId || '');
  if (!/^[a-f0-9-]{36}$/i.test(id))
    return res
      .status(400)
      .json({ ok: false, message: 'Invalid request. Please reopen your list.' });
  if (!CONFIG.smtp.user || !CONFIG.smtp.pass)
    return res
      .status(503)
      .json({ ok: false, message: 'Email service is unavailable. Please try again later.' });
  let items, missingItems;
  try {
    missingItems = unavailableItems(req.body?.unavailableItems);
    items = orderItems(
      req.body?.items,
      req.body.items.map((r) => ({ code: r.code, available: Number.MAX_SAFE_INTEGER }))
    );
  } catch (e) {
    return res.status(400).json({ ok: false, message: e.message });
  }
  const allocations = req.body.items.map((r) => ({
    code: String(r.code),
    quantity: r.quantity,
    stockIds: r.stockIds,
  }));
  const order = {
    items,
    unavailableItems: missingItems,
    storeCode,
    mobile,
    allocations,
    stockVersion: req.body.stockVersion,
  };
  let pool, connection;
  try {
    pool = await db.getPool();
    if (req.body.profileToken) {
      try {
        order.contactProfile = await require('../lib/kendra').forOrder(
          db,
          req.body.profileToken,
          storeCode,
          mobile
        );
      } catch (error) {
        return res.status(400).json({ ok: false, message: error.message });
      }
    }
    await pool.query(
      'CREATE TABLE IF NOT EXISTS stock_requests (id VARCHAR(36) PRIMARY KEY, payload LONGTEXT NOT NULL, sent LONGTEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)'
    );
    await pool.query(
      'CREATE TABLE IF NOT EXISTS stock_allocations (request_id VARCHAR(36) PRIMARY KEY, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)'
    );
    await require('../lib/order-admin').schema(pool);
    connection = await pool.getConnection();
    await connection.beginTransaction();
    await connection.query('INSERT IGNORE INTO stock_requests (id,payload,sent) VALUES (?,?,?)', [
      id,
      JSON.stringify(order),
      '[]',
    ]);
    const [rows] = await connection.query(
      'SELECT payload,sent FROM stock_requests WHERE id=? FOR UPDATE',
      [id]
    );
    if (payloadHash(JSON.parse(rows[0].payload)) !== payloadHash(order)) {
      await connection.rollback();
      return res
        .status(409)
        .json({ ok: false, message: 'Your list changed. Please submit it again.' });
    }
    const sent = JSON.parse(rows[0].sent);
    const [reserved] = await connection.query(
      'SELECT request_id FROM stock_allocations WHERE request_id=?',
      [id]
    );
    if (!reserved.length && !sent.length) {
      const [snapshots] = await connection.query(
        'SELECT payload FROM stock_snapshot WHERE id=1 FOR UPDATE'
      );
      try {
        if (!snapshots.length) throw new Error('No stock is available.');
        const receipt = [];
        const previousSnapshot = JSON.parse(snapshots[0].payload);
        const next = require('../lib/stock-allocation').deductStock(
          previousSnapshot,
          allocations,
          order.stockVersion,
          receipt
        );
        await connection.query('UPDATE stock_snapshot SET payload=? WHERE id=1', [
          JSON.stringify(next),
        ]);
        if (db.syncStockRows)
          await db.syncStockRows(connection, next, previousSnapshot);
        await connection.query('INSERT INTO stock_allocations (request_id) VALUES (?)', [id]);
        await require('../lib/order-admin').recordReservation(
          connection,
          id,
          receipt,
          order.stockVersion
        );
        if (db.recordAudit)
          await db.recordAudit(connection, 'Customer', {
            from: null,
            to: 'New',
            storeCode,
            reservedQuantity: receipt.reduce((sum, row) => sum + row.quantity, 0),
          });
      } catch (e) {
        await connection.rollback();
        return res.status(409).json({ ok: false, message: e.message });
      }
    }
    await require('../lib/email-delivery').setup(pool);
    // Commit the reservation before email so unrelated orders never wait on SMTP.
    await connection.commit();
    await connection.beginTransaction();
    const [deliveryRows] = await connection.query(
      'SELECT payload,sent FROM stock_requests WHERE id=? FOR UPDATE',
      [id]
    );
    sent.splice(0, sent.length, ...JSON.parse(deliveryRows[0].sent));
    if (!(await require('../lib/order-admin').deliveryAllowed(connection, id))) {
      await connection.rollback();
      return res
        .status(409)
        .json({ ok: false, message: 'This order was cancelled. Please create a new order.' });
    }
    const transport = nodemailer.createTransport({
      host: CONFIG.smtp.host,
      port: CONFIG.smtp.port,
      secure: CONFIG.smtp.secure,
      auth: { user: CONFIG.smtp.user, pass: CONFIG.smtp.pass },
      connectionTimeout: 10000,
      socketTimeout: 15000,
    });
    for (const recipient of RECIPIENTS) {
      if (sent.includes(recipient)) continue;
      try {
        const out = await transport.sendMail({
          from: CONFIG.smtp.from,
          to: recipient,
          ...mailContent(id, items, { storeCode, mobile }),
        });
        if (!out.accepted?.length) throw new Error('Email was not accepted');
        sent.push(recipient);
        await connection.query('UPDATE stock_requests SET sent=? WHERE id=?', [
          JSON.stringify(sent),
          id,
        ]);
      } catch (e) {
        await require('../lib/email-delivery').record(connection, id, e);
        await connection.commit();
        console.error('[stock-email]', e.message);
        return res.status(503).json({
          ok: false,
          message:
            'Your order has been received and stock reserved. Email delivery is pending. Please do not place this order again.',
          orderReceived: true,
          emailPending: true,
          requestId: id,
        });
      }
    }
    await require('../lib/email-delivery').record(connection, id, null);
    await connection.commit();
    res.json({
      ok: true,
      requestId: id,
      message: 'Your list has been submitted and emailed to Radhika Agencies.',
    });
  } catch (e) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('[stock-submit]', e.message);
    res
      .status(503)
      .json({ ok: false, message: 'Submission could not be completed. Please try again.' });
  } finally {
    if (connection) connection.release();
  }
});

require('../lib/admin-features').register(app, { db, stockAuth });

module.exports = app;
