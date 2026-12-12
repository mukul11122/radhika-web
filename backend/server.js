const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const nodemailer = require('nodemailer');
const multer = require('multer');
const db = require('./db');

// Load .env if present
try { require('dotenv').config(); } catch (e) { /* dotenv optional */ }

const app = express();
const PORT = process.env.PORT || 3000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Multiple courier accounts. Set COURIER_ACCOUNTS="user1:pass1,user2:pass2,..." in env to override.
// Default accounts (CHANGE these before going live):
const DEFAULT_COURIER_ACCOUNTS = [
  { user: 'courier1', pass: 'roZBhIeStc' },
  { user: 'courier2', pass: 'Xvc0wT5pq18' },
  { user: 'courier3', pass: 'VYGh4wew' },
  { user: 'courier4', pass: 'nYTKJ5Vdej4' },
  { user: 'courier5', pass: 'hZKZCyG0vc8' }
];
function parseCourierAccounts() {
  const raw = process.env.COURIER_ACCOUNTS;
  if (raw && raw.trim()) {
    const parsed = raw.split(',').map(s => s.trim()).filter(Boolean).map(pair => {
      const idx = pair.indexOf(':');
      return { user: pair.slice(0, idx).trim(), pass: pair.slice(idx + 1).trim() };
    }).filter(a => a.user && a.pass);
    if (parsed.length) return parsed;
  }
  return DEFAULT_COURIER_ACCOUNTS;
}

const CONFIG = {
  notifyEmail: process.env.NOTIFY_EMAIL || 'info@radhikaagencies.com,radhikaagencies@ymail.com',
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPass: process.env.ADMIN_PASS || 'admin',
  adminSecret: process.env.ADMIN_SECRET || 'dev-secret-change-me',
  courierAccounts: parseCourierAccounts(),
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || 'radhikaagenciesddun@gmail.com',
    pass: process.env.SMTP_PASS || 'pxob dtoz nhfl olio'
  }
};

const VALID_TYPES = ['enquiry', 'order', 'contact'];

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// --- Security headers ---
app.use((req, res, next) => {
  // HSTS: force HTTPS for 1 year, include subdomains, allow preload list
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  // Prevent MIME type sniffing — browsers must respect Content-Type header
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Prevent clickjacking — page cannot be embedded in iframes
  res.setHeader('X-Frame-Options', 'DENY');
  // Legacy XSS protection (still useful for older browsers)
  res.setHeader('X-XSS-Protection', '1; mode=block');
  // Control referrer information sent to other sites
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Restrict browser features (camera, microphone, geolocation)
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// --- SEO: canonical redirects ---
// 1. Redirect non-www to www (301)
app.use((req, res, next) => {
  if (req.hostname === 'radhikaagencies.com' || req.hostname === 'radhikagencies.com') {
    return res.redirect(301, `https://www.radhikaagencies.com${req.url}`);
  }
  next();
});
// 2. Strip trailing slashes for clean canonical URLs (e.g. /about.html/ -> /about.html)
app.use((req, res, next) => {
  if (req.url.length > 1 && req.url.endsWith('/') && !req.url.startsWith('/api')) {
    return res.redirect(301, req.url.slice(0, -1));
  }
  next();
});

// Block access to backend internals (source, .env, data) over HTTP,
// but allow the two public backend HTML pages (admin + courier upload).
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p.startsWith('/backend')) {
    const allowed = ['/backend/admin.html', '/backend/courier-upload.html'];
    if (!allowed.includes(p)) return res.status(404).end();
  }
  next();
});

// Serve the website statically (deny dotfiles like .env)
app.use(express.static(path.join(__dirname, '..'), { dotfiles: 'deny' }));
// Serve backend assets (e.g. admin.html)
app.use(express.static(__dirname, { dotfiles: 'deny' }));

// ---------- Auth helpers ----------
function makeToken(user) {
  const payload = Buffer.from(JSON.stringify({ user, ts: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', CONFIG.adminSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', CONFIG.adminSecret).update(payload).digest('base64url');
  if (sig !== expected) return false;
  try { const data = JSON.parse(Buffer.from(payload, 'base64url').toString()); return data.user; }
  catch { return false; }
}
function auth(req, res, next) {
  const token = req.headers['authorization'] || req.query.token || '';
  const clean = token.replace(/^Bearer\s+/i, '');
  if (verifyToken(clean) !== CONFIG.adminUser) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  next();
}
function isCourier(user) {
  return Array.isArray(CONFIG.courierAccounts) && CONFIG.courierAccounts.some(a => a.user === user);
}
function authCourier(req, res, next) {
  const token = req.headers['authorization'] || req.query.token || '';
  const clean = token.replace(/^Bearer\s+/i, '');
  const user = verifyToken(clean);
  if (!user || !isCourier(user)) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  next();
}

// ---------- Excel columns (used for download) ----------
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
  { header: 'Details', key: 'details', width: 60 }
];

// ---------- Email notification ----------
async function sendEmail(data) {
  if (!CONFIG.smtp.user || !CONFIG.smtp.pass) {
    console.log('[email] SMTP not configured — skipping email notification.');
    return false;
  }
  const transporter = nodemailer.createTransport({
    host: CONFIG.smtp.host,
    port: CONFIG.smtp.port,
    secure: CONFIG.smtp.secure,
    auth: { user: CONFIG.smtp.user, pass: CONFIG.smtp.pass }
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
    ['Details', data.details]
  ].filter(([, v]) => v);
  const rows = fields
    .map(([k, v]) => `<b>${k}:</b> ${String(v).replace(/</g, '&lt;')}`)
    .join('<br>');
  await transporter.sendMail({
    from: CONFIG.smtp.user,
    to: CONFIG.notifyEmail,
    subject: `New ${data.type} submission from ${data.name}`,
    html: `<h3>New Radhika Agencies Submission (${data.type})</h3>${rows}<hr><small>Received ${new Date().toLocaleString('en-IN')}</small>`
  });
  return true;
}

// ---------- Endpoints ----------
// Health check also pings the database, so external monitors (GitHub Actions,
// UptimeRobot) keep the Aiven free MySQL service awake.
app.get('/api/health', async (req, res) => {
  try {
    await db.ping();
    res.json({ ok: true });
  } catch (err) {
    console.error('[health] db ping failed:', err.message);
    res.status(503).json({ ok: false });
  }
});

// Shared submission handler
async function handleSubmit(req, res) {
  try {
    const b = req.body || {};
    const type = String(b.type || '').trim().toLowerCase();
    if (!VALID_TYPES.includes(type)) {
      return res.status(400).json({ ok: false, message: 'Invalid submission type.' });
    }
    const name = String(b.name || '').trim();
    const phone = String(b.phone || '').trim();
    if (!name || !phone) {
      return res.status(400).json({ ok: false, message: 'Name and phone are required.' });
    }
    if (!/^[0-9+\-\s]{7,15}$/.test(phone)) {
      return res.status(400).json({ ok: false, message: 'Invalid contact number.' });
    }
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
      details: b.details ? String(b.details).trim() : ''
    };
    const id = await db.insertSubmission(clean);
    const emailed = await sendEmail(clean).catch(e => { console.error('[email] failed', e.message); return false; });
    res.json({ ok: true, id, emailed, message: 'Submission received. Our team will respond shortly.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, message: 'Server error. Please try again.' });
  }
}

// Unified submission endpoint for enquiry / order / contact forms
app.post('/api/submit', handleSubmit);

// Back-compat alias for the old enquiry schema (location -> organization, contact -> phone)
app.post('/api/enquiry', (req, res) => {
  const b = req.body || {};
  req.body = {
    type: 'enquiry',
    name: b.name,
    phone: b.contact,
    organization: b.location,
    kendraCode: b.storeCode,
    details: b.question
  };
  return handleSubmit(req, res);
});

// Admin login
app.post('/api/admin/login', (req, res) => {
  const { user, pass } = req.body || {};
  if (user === CONFIG.adminUser && pass === CONFIG.adminPass) {
    return res.json({ ok: true, token: makeToken(user) });
  }
  res.status(401).json({ ok: false, message: 'Invalid credentials' });
});

// Courier login (any of the configured courier accounts)
app.post('/api/courier/login', (req, res) => {
  const { user, pass } = req.body || {};
  const account = (CONFIG.courierAccounts || []).find(a => a.user === user && a.pass === pass);
  if (account) {
    return res.json({ ok: true, token: makeToken(account.user) });
  }
  res.status(401).json({ ok: false, message: 'Invalid credentials' });
});

// ---------- Docket column mapping (Excel headers -> fields) ----------
const DOCKET_FIELD_ALIASES = {
  mobile: ['mobile', 'mobile number', 'phone', 'contact', 'contact number', 'whatsapp', 'mob'],
  docket_no: ['docket no', 'docket', 'docket no.', 'invoice', 'invoice no', 'invoice no.', 'lr', 'lr no', 'lr no.', 'consignment', 'challan', 'challan no'],
  courier: ['courier', 'courier name', 'courier service', 'transporter', 'transport', 'carrier'],
  tracking: ['tracking', 'tracking no', 'tracking number', 'tracking id', 'awb', 'awb no', 'awb number'],
  status: ['status', 'dispatch status', 'current status', 'delivery status'],
  dispatch_date: ['date', 'dispatch date', 'dispatched on', 'ship date', 'dispatch dt'],
  organization: ['organization', 'org', 'storecode', 'store code', 'kendra', 'kendra name', 'customer', 'customer name', 'party', 'party name'],
  items: ['items', 'item details', 'description', 'contents', 'product', 'products', 'details', 'remarks'],
  boxes: ['boxes', 'no of box', 'no of boxes', 'no. of box', 'no. of boxes', 'box count', 'boxes count', 'packets', 'packet count', 'cartons'],
  store_owner: ['store owner', 'store owner name', 'owner', 'owner name', 'dealer', 'dealer name', 'consignee', 'consignee name', 'kendra owner', 'shop owner', 'proprietor', 'receiver', 'receiver name']
};

const KNOWN_HEADERS = Object.values(DOCKET_FIELD_ALIASES).flat();

function normHeader(c) {
  return String(c == null ? '' : c).replace(/[_\s]+/g, ' ').trim().toLowerCase();
}

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

function fmtExcelSerial(n) {
  const d = new Date(EXCEL_EPOCH_MS + Math.round(n) * 86400000);
  const dd = d.getUTCDate().toString().padStart(2, '0');
  const mm = (d.getUTCMonth() + 1).toString().padStart(2, '0');
  return dd + '/' + mm + '/' + d.getUTCFullYear();
}

// Format Excel dates to DD/MM/YYYY. Handles Date objects and Excel serial numbers
// (e.g. 46113) which are stored as plain numbers in many docket files.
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
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text || '').join('').trim();
    if (v.text != null) return String(v.text).trim();
    if (v.result != null) return String(v.result).trim();
    return '';
  }
  return String(v).trim();
}

function isEmptyCell(v) {
  return normalizeCell(v) === '';
}

const FALLBACK_HEADERS = ['date', 'storecode', 'docket no.', 'store owner', 'no of box', 'mobile number', 'courier name'];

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
    store_owner: normalizeCell(get('store_owner'))
  };
}

function docketHeaderScore(values) {
  const seen = new Set();
  let score = 0;
  for (const raw of values) {
    const h = normHeader(raw);
    if (!h || seen.has(h)) continue;
    seen.add(h);
    if (KNOWN_HEADERS.some(a => h === a || h.includes(a) || (a.length >= 3 && a.includes(h)))) score++;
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
    const byName = sheets.find(s => s.name.trim().toLowerCase() === lower);
    if (byName) return byName;
    const idx = Number(q);
    if (Number.isInteger(idx) && idx >= 1 && idx <= sheets.length) return sheets[idx - 1];
    const byPartial = sheets.find(s => s.name.toLowerCase().includes(lower));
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

// ---------- Courier official tracking URLs ----------
// The 'courier' column in the docket sheet can be typed many ways, so we match
// by any distinctive substring and return that courier's official tracking site.
// The customer opens it with their AWB number to see live progress.
const COURIER_TRACKING = [
  { keys: ['delhivery'], url: 'https://www.delhivery.com/tracking' },
  { keys: ['blue dart', 'bluedart', 'blue-dart', 'bluedart xpress'], url: 'https://www.bluedart.com/tracking' },
  { keys: ['dtdc', 'desk to desk'], url: 'https://www.dtdc.com/track-your-shipment/' },
  { keys: ['india post', 'speed post', 'speedpost', 'postal', 'ems'], url: 'https://www.indiapost.gov.in/VAS/Pages/TrackConsignment.aspx' },
  { keys: ['ekart', 'e-kart', 'flipkart'], url: 'https://www.ekartlogistics.in/track-order' },
  { keys: ['xpressbees', 'xpress bees', 'xpressbees xpress'], url: 'https://www.xpressbees.com/shipment/tracking' },
  { keys: ['trackon'], url: 'https://www.trackontrack.com/TrackParcel' },
  { keys: ['safexpress', 'safe express'], url: 'https://www.safexpress.com/Track-Your-Shipment' },
  { keys: ['gati'], url: 'https://www.gati.com/tracking' },
  { keys: ['shadowfax'], url: 'https://www.shadowfax.in/tracking' },
  { keys: ['ols'], url: 'https://www.olslogistics.in/tracking' },
  { keys: ['baluni'], url: 'https://trk.ecount.in/lr/baluni' },
  { keys: ['xp india', 'xpindia'], url: 'https://tracking.xpindia.in/track-order' }
];

// Return the courier's official tracking URL, or '' when there is no tracking number
// or the courier name is not one we recognise.
function courierTrackUrl(courier, tracking) {
  const trackingNo = String(tracking || '').trim();
  if (!trackingNo) return '';
  const name = String(courier || '').toLowerCase().trim();
  if (!name) return '';
  for (const c of COURIER_TRACKING) {
    if (c.keys.some(k => name.includes(k))) return c.url;
  }
  return '';
}

// Courier: upload dockets via Excel — protected.
// Accepts multipart/form-data (field: "file") and, for older clients, a base64 JSON body.
app.post('/api/courier/dockets/upload', authCourier, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ ok: false, message: 'File is too large. Maximum size is 10 MB.' });
    }
    return res.status(400).json({ ok: false, message: 'Could not read the uploaded file.' });
  });
}, async (req, res) => {
  try {
    let buf;
    if (req.file && req.file.buffer) {
      buf = req.file.buffer;
    } else {
      const { data } = req.body || {};
      if (!data || typeof data !== 'string') {
        return res.status(400).json({ ok: false, message: 'No file data provided.' });
      }
      buf = Buffer.from(data.replace(/^data:.*;base64,/, ''), 'base64');
    }
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buf);
    const sheet = pickWorksheet(workbook, req.body && req.body.sheet);
    if (!sheet) return res.status(400).json({ ok: false, message: 'Excel sheet is empty.' });
    const { rowNum: headerRowNum, headers: headerRow } = detectHeaderRow(sheet);
    let inserted = 0, skipped = 0, errors = 0;
    const seenKeys = new Set();
    const rowsToImport = [];
    for (let r = headerRowNum + 1; r <= sheet.rowCount; r++) {
      const cells = sheet.getRow(r).values.slice(1);
      if (!cells || cells.length === 0 || cells.every(isEmptyCell)) continue;
      const mapped = mapDocketRow(headerRow, cells);
      const mobile = db.normalizePhone(mapped.mobile);
      const docketNo = String(mapped.docket_no || '').trim();
      if (!mobile && !docketNo) { skipped++; continue; }
      // Mirror the upsert key: docket number, else the mobile number.
      const key = docketNo ? 'DKT|' + docketNo.toLowerCase() : 'MOB|' + mobile;
      if (seenKeys.has(key)) { skipped++; continue; }
      seenKeys.add(key);
      rowsToImport.push({ data: mapped, rowKey: r });
    }
    let created = 0, updated = 0;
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
    res.json({ ok: true, inserted, created, updated, skipped, errors, sheet: sheet.name, message: `Imported ${inserted} docket(s) from "${sheet.name}"${updated ? ` (${created} new, ${updated} updated)` : ''}, skipped ${skipped} row(s)${errors ? ', ' + errors + ' row(s) with errors' : ''}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, message: 'Failed to parse file. Ensure it is a valid .xlsx workbook.' });
  }
});

// Public: customer looks up dockets by mobile number
// Rate limit: max 5 lookups per (normalized) mobile number per minute.
const docketRateLimit = new Map(); // mobile -> [timestamps]
const DOCKET_RL_MAX = 5;
const DOCKET_RL_WINDOW = 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [mobile, hits] of docketRateLimit) {
    const fresh = hits.filter(t => now - t < DOCKET_RL_WINDOW);
    if (fresh.length) docketRateLimit.set(mobile, fresh);
    else docketRateLimit.delete(mobile);
  }
}, DOCKET_RL_WINDOW).unref();

function checkDocketRateLimit(mobile) {
  const now = Date.now();
  const hits = (docketRateLimit.get(mobile) || []).filter(t => now - t < DOCKET_RL_WINDOW);
  if (hits.length >= DOCKET_RL_MAX) {
    docketRateLimit.set(mobile, hits);
    return false;
  }
  hits.push(now);
  docketRateLimit.set(mobile, hits);
  return true;
}

app.get('/api/docket', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    const store = String(req.query.store || '').trim();
    if (!phone && !store) {
      return res.status(400).json({ ok: false, message: 'Please enter a mobile number or store code.' });
    }
    let dockets;
    if (phone) {
      const mobile = db.normalizePhone(phone);
      if (!mobile) {
        return res.status(400).json({ ok: false, message: 'Please enter a valid mobile number.' });
      }
      if (!checkDocketRateLimit('p:' + mobile)) {
        return res.status(429).json({ ok: false, message: 'Too many lookups. Please try again after an hour.' });
      }
      dockets = await db.getDocketsByPhone(mobile);
    } else {
      if (!checkDocketRateLimit('s:' + store.toLowerCase())) {
        return res.status(429).json({ ok: false, message: 'Too many lookups. Please try again after an hour.' });
      }
      dockets = await db.getDocketsByStore(store);
    }
    res.json({ ok: true, found: dockets.length > 0, dockets: dockets.map(d => ({
      ...d,
      trackUrl: courierTrackUrl(d.courier, d.tracking)
    })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, message: 'Server error. Please try again.' });
  }
});

// List submissions (protected)
app.get('/api/admin/enquiries', auth, async (req, res) => {
  try { res.json({ ok: true, enquiries: await db.getSubmissions() }); }
  catch (e) { res.status(500).json({ ok: false, message: e.message }); }
});

// Download Excel (generated from DB rows, protected)
app.get('/api/admin/download', auth, async (req, res) => {
  try {
    const rows = await db.getSubmissions();
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Submissions');
    worksheet.columns = COLUMNS;
    worksheet.getRow(1).font = { bold: true };
    rows.slice().reverse().forEach(r => worksheet.addRow(r)); // oldest first
    const buf = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Disposition', 'attachment; filename="submissions.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ ok: false, message: e.message });
  }
});

// Keep-alive: ping self every 5 minutes to prevent Render free-tier sleep
if (process.env.RENDER) {
  const KEEPALIVE_MS = 5 * 60 * 1000;
  setInterval(() => {
    const host = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
    fetch(`${host}/api/health`).catch(() => {});
  }, KEEPALIVE_MS);
}

// Find a free port starting from PORT (avoids clobbering an already-running server)
function listenOn(port) {
  const srv = app.listen(port, () => {
    console.log(`Radhika Agencies site+backend running on http://localhost:${port}`);
    if (!CONFIG.smtp.user) console.log('Note: set SMTP_USER/SMTP_PASS env vars to enable email notifications.');
  });
  srv.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < PORT + 10) {
      console.log(`Port ${port} in use — trying ${port + 1}…`);
      listenOn(port + 1);
    } else {
      console.error('Server failed to start:', err.message);
      process.exit(1);
    }
  });
}

db.initDB()
  .then(() => listenOn(Number(PORT)))
  .catch(err => { console.error('DB init failed:', err); process.exit(1); });
