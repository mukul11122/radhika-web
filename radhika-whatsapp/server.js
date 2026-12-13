'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { websiteInventory } = require('./website-stock');
const top400Catalog = require('../assets/top-400.json');
const { getStoreDispatches, getPool, getQueryPool } = require('../api/db');
const { courierTrackUrl } = require('../lib/courier-tracking');
const { readLatest: readNewStock } = require('../lib/new-stock');
const { subscription: stockSubscription } = require('../lib/stock-notifications');
const { dateKey: dispatchDateKey } = require('../lib/admin-dockets');
const ExcelJS = require('exceljs');

const CONFIG_PATH = process.env.BOT_CONFIG || path.join(__dirname, '..', 'config.json');

const config = !process.env.VERCEL && fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {};
config.whatsapp = { ...config.whatsapp };
config.business ??= { name: 'Radhika Agencies', supportPhone: '+919997778628' };
for (const [key, variable] of Object.entries({
  verifyToken: 'WHATSAPP_VERIFY_TOKEN', appSecret: 'WHATSAPP_APP_SECRET',
  accessToken: 'WHATSAPP_ACCESS_TOKEN', phoneNumberId: 'WHATSAPP_PHONE_NUMBER_ID',
  graphApiVersion: 'WHATSAPP_GRAPH_API_VERSION'
})) {
  if (process.env[variable]) config.whatsapp[key] = process.env[variable];
}
const { AsyncLocalStorage } = require('node:async_hooks');
const inboundPhone = new AsyncLocalStorage();
const botPhoneNumbers = new Set(config.business.botPhoneNumbers || ["919997778628","919411382194","917906333973","917579450335","917037244958","919410513629","15558698438"]);

function senderPhoneId() {
  return inboundPhone.getStore() || config.whatsapp.phoneNumberId;
}

const website = websiteInventory();
const required = ['verifyToken', 'appSecret', 'accessToken', 'phoneNumberId']
  .map(key => ['whatsapp.' + key, config.whatsapp[key]]);
const missing = required.filter(([, value]) => !value).map(([name]) => name);
if (missing.length) {
  throw new Error(`Missing configuration: ${missing.join(', ')}`);
}

function cleanSearchTerm(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function compactSearchTerm(value) {
  // Customers often send values such as "DC  316" or "Dolo-650". Keep the
  // original value for the message, but use this compact version for matching.
  return cleanSearchTerm(value).toLowerCase().replace(/[\s-]+/g, '');
}

function menu() {
  return [
    `Welcome to *${config.business?.name || 'Radhika Agencies'}*!`,
    '',
    'Send a medicine name or drug code to check availability.',
    'Medicine name example: Paracetamol',
    'Drug code example: 23 or DC 23',
    '',
    'Type *stock list* to download the latest stock spreadsheet.',
    '',
    `For help, call ${config.business?.supportPhone || '+919997778628'}.`
  ].join('\n');
}

async function findAvailability(value, searchByCode = false) {
  return website.search(value, searchByCode);
}

function formatQuantity(value) {
  const quantity = Number(value || 0);
  return quantity.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(quantity) ? 0 : 2, maximumFractionDigits: 2 });
}

function formatMrp(value) {
  const amount = Number(value || 0);
  return amount > 0
    ? `INR ${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
    : 'MRP unavailable';
}

function formatExpiry(value) {
  if (!value) return 'not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'not recorded';
  return date.toLocaleDateString('en-IN', {
    timeZone: 'UTC', month: 'short', year: 'numeric'
  });
}

function medicineGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = String(row.code || row.name);
    if (!groups.has(key)) groups.set(key, { ...row, total: 0, batches: [] });
    const group = groups.get(key);
    const qty = Number(row.availableQty) || 0;
    if (qty > 0) {
      group.total += qty;
      group.batches.push(row);
    }
  }
  return [...groups.values()];
}

function stockReply(term, rows) {
  if (!rows.length) return 'Not Available yet.';
  const sections = [];
  const groups = medicineGroups(rows);
  for (const group of groups.slice(0, 5)) {
    sections.push('*' + group.name + '*\nDrug code: ' + group.code +
      (group.packSize ? ' · Pack: ' + group.packSize : '') +
      '\n*Total available: ' + formatQuantity(group.total) + '* | ' + group.batches.length + (group.batches.length === 1 ? ' batch' : ' batches'));
    group.batches.sort((a,b) => (a.expiryDate ? +new Date(a.expiryDate) : Infinity) -
      (b.expiryDate ? +new Date(b.expiryDate) : Infinity) || String(a.batchNo).localeCompare(String(b.batchNo)));
    group.batches.forEach(row => {
      sections.push('*' + (row.batchNo ? 'Batch No. ' + row.batchNo : 'Batch number unavailable') + '*\n' +
        'Quantity: ' + formatQuantity(row.availableQty) + ' | Expiry: ' + formatExpiry(row.expiryDate) +
        ' · MRP: ' + formatMrp(row.mrp).replace('INR ', '₹'));
    });
  }
  if (groups.length > 5) sections.push('Showing the first 5 matches. Send a drug code for a specific medicine.');
  sections.push('Please confirm availability and billing at the store.');
  return sections.join('\n\n');
}

function verifyMetaSignature(rawBody, signature) {
  if (!signature || !signature.startsWith('sha256=')) return false;
  const expected = crypto
    .createHmac('sha256', config.whatsapp.appSecret)
    .update(rawBody)
    .digest('hex');
  const received = signature.slice('sha256='.length);
  return received.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

async function sendStockText(to, body) {
  while (body.length > 4096) {
    const boundary = body.lastIndexOf('\n\n', 4096);
    const cut = boundary > 0 ? boundary : 4096;
    await sendText(to, body.slice(0, cut));
    body = body.slice(cut).trimStart();
  }
  if (body) await sendText(to, body);
}

class WhatsAppDeliveryError extends Error {}

async function requestWhatsApp(endpoint, options) {
  try {
    const response = await fetch(endpoint, options);
    if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + await response.text());
    return response;
  } catch (error) {
    throw new WhatsAppDeliveryError('WhatsApp request failed: ' + error.message);
  }
}

async function sendText(to, body) {
  const version = config.whatsapp.graphApiVersion || 'v25.0';
  const endpoint = `https://graph.facebook.com/${version}/${senderPhoneId()}/messages`;
  console.log(`Sending WhatsApp reply to ${to.slice(-4).padStart(to.length, '*')} via ${version}.`);
  const response = await requestWhatsApp(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { preview_url: false, body: body.slice(0, 4096) }
    })
  });
  console.log('WhatsApp reply accepted by Meta.');
}

const MAIN_MENU_SERVICES = [
  { id: 'menu_stock_list', title: 'Stock List', description: 'Download the latest stock spreadsheet' },
  { id: 'menu_top_400', title: 'Top 400 Product List', description: 'Download the Top 400 products in Excel' },
  { id: 'menu_new_stock', title: 'Upcoming Or New Stock', description: 'Upcoming Or New Stock Added List with Excel' },
  { id: 'menu_short_expiry', title: 'Short Expiry', description: 'Choose expiry period from 1 to 12 months' },
  { id: 'menu_search_medicine', title: 'Search Medicine', description: 'Search by medicine name or drug code' },
  { id: 'menu_track_dispatch', title: 'Track Dispatch', description: 'Find the latest dispatch by store code' },
  { id: 'menu_website', title: 'Website Link', description: 'Open the online Stock Directory' },
  { id: 'menu_help', title: 'Help', description: 'Learn how to use this bot' }
];

async function sendInteractiveMenu(to, batchList) {
  const version = config.whatsapp.graphApiVersion || 'v25.0';
  const endpoint = `https://graph.facebook.com/${version}/${senderPhoneId()}/messages`;
  const response = await requestWhatsApp(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: batchList || {
        type: 'list',
        body: {
          text: [
            `Welcome to ${config.business?.name || 'Radhika Agencies'}! How can we help?`,
            '',
            ...MAIN_MENU_SERVICES.map(({ id, title }, index) => `${index + 1}. ${id === 'menu_new_stock' ? 'Upcoming Or New Stock Added List' : title}`),
            '',
            'Tap View Options or reply with a number. Example: Press 1'
          ].join('\n')
        },
        action: {
          button: 'View Options',
          sections: [{
            title: 'Services',
            rows: MAIN_MENU_SERVICES
          }]
        }
      }
    })
  });

  console.log('WhatsApp interactive menu accepted by Meta.');
}

async function sendShortExpiryMonthMenu(to, startMonth = 1) {
  const firstMonth = startMonth === 7 ? 7 : 1;
  const lastMonth = firstMonth === 7 ? 12 : 6;
  const rows = [];

  for (let month = firstMonth; month <= lastMonth; month += 1) {
    rows.push({
      id: `menu_short_expiry_${month}`,
      title: `Within ${month} Month${month === 1 ? '' : 's'}`,
      description: `Positive stock expiring within ${month} month${month === 1 ? '' : 's'}`
    });
  }
  if (firstMonth === 1) {
    rows.push({
      id: 'menu_short_expiry_more',
      title: 'More Months',
      description: 'Choose from 7 to 12 months'
    });
  }

  const version = config.whatsapp.graphApiVersion || 'v25.0';
  const endpoint = `https://graph.facebook.com/${version}/${senderPhoneId()}/messages`;
  const response = await requestWhatsApp(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: 'Select a period to see which batches expire within it.' },
        action: {
          button: 'Select Months',
          sections: [{ title: 'Expiry Period', rows }]
        }
      }
    })
  });

}

const ALERT_STATE_PATH = path.join(__dirname, '..', 'logs', 'alert-state.json');
const alertState = { lowStock: {}, expiry: {}, dailyStockList: {} };
let lowStockCheckRunning = false;
let expiryCheckRunning = false;
let dailyStockListCheckRunning = false;

function alertConfig() {
  return config.alerts || {};
}

function normalizeWhatsAppNumber(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function alertRecipients(type) {
  const settings = alertConfig();
  const configured = settings[type]?.recipients || settings.staffRecipients || [];
  return [...new Set(configured.map(normalizeWhatsAppNumber).filter(Boolean))];
}

function watchedLowStockMedicines() {
  const settings = alertConfig().lowStock || {};
  const fallbackThreshold = Number(settings.defaultThreshold ?? 5);
  return (settings.watchMedicineCodes || [])
    .map((item) => {
      const source = typeof item === 'object' && item !== null ? item : { code: item };
      const code = compactSearchTerm(source.code);
      const threshold = Number(source.threshold ?? fallbackThreshold);
      return {
        code,
        threshold: Number.isFinite(threshold) && threshold >= 0 ? threshold : fallbackThreshold
      };
    })
    .filter((item) => item.code);
}

function activeAlertsEnabled() {
  if (process.env.BOT_DISABLE_ALERTS === '1') return false;
  const settings = alertConfig();
  return Boolean(
    settings.lowStock?.enabled || settings.expiry?.enabled || settings.dailyStockList?.enabled
  );
}

async function loadAlertState() {
  try {
    const saved = JSON.parse(await fs.promises.readFile(ALERT_STATE_PATH, 'utf8'));
    Object.assign(alertState.lowStock, saved.lowStock || {});
    Object.assign(alertState.expiry, saved.expiry || {});
    Object.assign(alertState.dailyStockList, saved.dailyStockList || {});
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Alert state could not be read:', error.message);
  }
}

async function saveAlertState() {
  await fs.promises.mkdir(path.dirname(ALERT_STATE_PATH), { recursive: true });
  const temporaryPath = `${ALERT_STATE_PATH}.tmp`;
  await fs.promises.writeFile(temporaryPath, `${JSON.stringify(alertState, null, 2)}\n`, 'utf8');
  await fs.promises.rename(temporaryPath, ALERT_STATE_PATH);
}

async function sendAlertTemplate(to, message) {
  const template = alertConfig().whatsappTemplate || {};
  if (!template.name) {
    throw new Error('alerts.whatsappTemplate.name is required for staff alerts.');
  }

  const version = config.whatsapp.graphApiVersion || 'v25.0';
  const endpoint = `https://graph.facebook.com/${version}/${senderPhoneId()}/messages`;
  const response = await requestWhatsApp(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.languageCode || 'en_US' },
        components: [{
          type: 'body',
          parameters: [{ type: 'text', text: String(message).slice(0, 1024) }]
        }]
      }
    })
  });

}

async function sendPlainTextToRecipients(type, message) {
  const recipients = alertRecipients(type);
  if (!recipients.length) {
    throw new Error(`No ${type} alert recipient is configured.`);
  }
  for (const recipient of recipients) {
    await sendText(recipient, message);
  }
}

async function findWatchedMedicineStock(watchList) {
  if (!watchList.length) return [];
  return website.watched(watchList);
}

function lowStockMessage(row, threshold) {
  return [
    'LOW STOCK ALERT',
    `Medicine: ${row.name || 'Not recorded'}`,
    `Code: ${row.code || 'Not recorded'}`,
    `Available quantity: ${formatQuantity(row.availableQty)}`,
    `Alert threshold: ${formatQuantity(threshold)}`
  ].join('\n');
}

async function runLowStockCheck() {
  const settings = alertConfig().lowStock || {};
  const watchList = watchedLowStockMedicines();
  if (!settings.enabled || !watchList.length || lowStockCheckRunning) return;

  lowStockCheckRunning = true;
  try {
    const thresholds = new Map(watchList.map((item) => [item.code, item.threshold]));
    const rows = await findWatchedMedicineStock(watchList);
    let stateChanged = false;

    for (const row of rows) {
      const code = compactSearchTerm(row.code);
      const threshold = thresholds.get(code);
      if (threshold === undefined) continue;

      if (Number(row.availableQty || 0) <= threshold) {
        if (!alertState.lowStock[code]) {
          await sendPlainTextToRecipients('lowStock', lowStockMessage(row, threshold));
          alertState.lowStock[code] = {
            sentAt: new Date().toISOString(),
            quantity: Number(row.availableQty || 0),
            threshold
          };
          stateChanged = true;
          console.log(`Low-stock alert sent for medicine code ${row.code}.`);
        }
      } else if (alertState.lowStock[code]) {
        delete alertState.lowStock[code];
        stateChanged = true;
        console.log(`Low-stock alert reset for medicine code ${row.code}.`);
      }
    }

    if (stateChanged) await saveAlertState();
  } catch (error) {
    console.error('Low-stock alert check failed:', error.message);
  } finally {
    lowStockCheckRunning = false;
  }
}

async function findExpiringStock(maxDays, maxMonths = 0) {
  return website.expiring(maxDays, maxMonths);
}

function buildExpirySummary(rows, days, maxItems) {
  const windows = [...new Set(days.map(Number).filter((day) => Number.isInteger(day) && day > 0))]
    .sort((left, right) => left - right);
  const totals = new Map(windows.map((day) => [day, 0]));
  const listed = [];

  for (const row of rows) {
    const window = windows.find((day) => Number(row.daysToExpiry) <= day);
    if (!window) continue;
    totals.set(window, totals.get(window) + 1);
    if (listed.length < maxItems) listed.push(row);
  }

  const date = new Date().toLocaleDateString('en-IN', {
    timeZone: alertConfig().timeZone || 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric'
  });
  const lines = [`EXPIRY SUMMARY - ${date}`];
  windows.forEach((day, index) => {
    const lowerBound = index === 0 ? 0 : windows[index - 1] + 1;
    lines.push(`${lowerBound}-${day} days: ${totals.get(day)} batch(es)`);
  });

  if (!rows.length) {
    lines.push('', 'No positive-stock batch expires within the next 90 days.');
    return lines.join('\n');
  }

  lines.push('', 'Earliest-expiry batches:');
  for (const row of listed) {
    lines.push(
      `${row.code || '-'} | ${row.name || '-'} | Batch ${row.batchNo || '-'} | ` +
      `Exp ${formatExpiry(row.expiryDate)} (${row.daysToExpiry}d) | Qty ${formatQuantity(row.availableQty)}`
    );
  }
  if (rows.length > listed.length) lines.push(`+ ${rows.length - listed.length} more batch(es)`);
  return lines.join('\n');
}

function indianDateKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: alertConfig().timeZone || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function indianMinutesSinceMidnight() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: alertConfig().timeZone || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const value = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
  return value('hour') * 60 + value('minute');
}

async function runExpirySummaryIfDue() {
  const settings = alertConfig().expiry || {};
  if (!settings.enabled || expiryCheckRunning) return;

  const hour = Math.min(23, Math.max(0, Number(settings.hour ?? 9)));
  const minute = Math.min(59, Math.max(0, Number(settings.minute ?? 0)));
  const today = indianDateKey();
  if (indianMinutesSinceMidnight() < hour * 60 + minute || alertState.expiry.lastSentDate === today) return;

  expiryCheckRunning = true;
  try {
    const days = settings.days || [30, 60, 90];
    const validDays = days.map(Number).filter((day) => Number.isInteger(day) && day > 0);
    const maxDays = Math.max(...validDays, 90);
    const rows = await findExpiringStock(maxDays);
    const message = buildExpirySummary(rows, validDays, Math.max(1, Number(settings.maxItems || 15)));
    await sendPlainTextToRecipients('expiry', message);
    alertState.expiry.lastSentDate = today;
    await saveAlertState();
    console.log(`Expiry summary sent for ${today}.`);
  } catch (error) {
    console.error('Expiry summary failed:', error.message);
  } finally {
    expiryCheckRunning = false;
  }
}

async function runDailyStockListIfDue() {
  const settings = alertConfig().dailyStockList || {};
  if (!settings.enabled || dailyStockListCheckRunning) return;

  const hour = Math.min(23, Math.max(0, Number(settings.hour ?? 9)));
  const minute = Math.min(59, Math.max(0, Number(settings.minute ?? 0)));
  const today = indianDateKey();
  if (
    indianMinutesSinceMidnight() < hour * 60 + minute
    || alertState.dailyStockList.lastSentDate === today
  ) return;

  const recipients = alertRecipients('dailyStockList');
  if (!recipients.length) {
    console.error('Daily stock-list send skipped: no dailyStockList recipient is configured.');
    return;
  }

  dailyStockListCheckRunning = true;
  let stockFile;
  try {
    stockFile = await createStockListWorkbook();
    const caption = `Daily stock list - ${stockFile.rowCount} positive-stock item-batch row(s).`;

    for (const recipient of recipients) {
      // A template opens an outbound business conversation before the Excel
      // document is sent, so the scheduled send also works outside 24 hours.
      await sendAlertTemplate(recipient, caption);
      await sendDocument(recipient, stockFile.filePath, stockFile.filename, caption);
    }

    alertState.dailyStockList.lastSentDate = today;
    await saveAlertState();
    console.log(`Daily stock-list Excel sent for ${today} to ${recipients.length} recipient(s).`);
  } catch (error) {
    console.error('Daily stock-list send failed:', error.message);
  } finally {
    if (stockFile?.filePath) {
      await fs.promises.unlink(stockFile.filePath).catch((error) => {
        console.warn('Temporary daily stock Excel delete nahi hui:', error.message);
      });
    }
    dailyStockListCheckRunning = false;
  }
}

async function startAlertSchedulers() {
  if (!activeAlertsEnabled()) return;
  await loadAlertState();
  const lowStockMinutes = Math.max(1, Number(alertConfig().lowStock?.checkEveryMinutes || 10));
  void runLowStockCheck();
  void runExpirySummaryIfDue();
  void runDailyStockListIfDue();
  setInterval(() => void runLowStockCheck(), lowStockMinutes * 60 * 1000).unref();
  setInterval(() => void runExpirySummaryIfDue(), 60 * 1000).unref();
  setInterval(() => void runDailyStockListIfDue(), 60 * 1000).unref();
  console.log('Alert schedulers are enabled.');
}

function isStockListCommand(value) {
  return ['stock list', 'stocklist', 'stock-list'].includes(
    cleanSearchTerm(value).toLowerCase()
  );
}

function isTop400Command(value) {
  return /^top[\s-]*400(?:[\s-]+(?:products?(?:[\s-]+list)?|list))?$/i.test(cleanSearchTerm(value));
}

function isNewStockCommand(value) {
  return /^new stock(?: available)?$/i.test(value);
}

const serviceKeywords = new Map([
  ['upcoming or new stock added list', 'menu_new_stock'],
  ['upcoming or new stock', 'menu_new_stock'],
  ['short expiry', 'menu_short_expiry'],
  ['search medicine', 'menu_search_medicine'],
  ['track dispatch', 'menu_track_dispatch'],
  ['website link', 'menu_website'],
  ['website', 'menu_website'],
  ['help', 'menu_help'],
  ['menu', 'menu'],
  ['view options', 'menu']
]);

function typedService(value) {
  const keyword = cleanSearchTerm(value).toLowerCase().replace(/\s+/g, ' ');
  const numberedChoice = /^(?:press )?([1-9])\.?$/.exec(keyword);
  if (numberedChoice) {
    return MAIN_MENU_SERVICES[Number(numberedChoice[1]) - 1]?.id;
  }
  if (isStockListCommand(keyword)) return 'menu_stock_list';
  if (isTop400Command(keyword)) return 'menu_top_400';
  if (isNewStockCommand(keyword)) return 'menu_new_stock';
  return serviceKeywords.get(keyword);
}

function isMenuCommand(value) {
  return isSessionActivationCommand(value) || ['namaste', 'menu', 'help', 'start'].includes(
    cleanSearchTerm(value).toLowerCase()
  );
}

function interactiveReplyId(message) {
  if (message.type !== 'interactive') return '';
  return cleanSearchTerm(
    message.interactive?.button_reply?.id || message.interactive?.list_reply?.id
  );
}

function shortExpiryMonths(value) {
  const command = cleanSearchTerm(value)
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');

  if (['short expiry', 'near expiry', 'jaldi expiry'].includes(command)) return 3;

  const match = command.match(
    /^(?:short\s+)?expiry(?:\s+within)?\s+([1-9]|1[0-2])\s+months?$/
  ) || command.match(
    /^([1-9]|1[0-2])\s+months?\s+(?:short\s+)?expiry$/
  );
  return match ? Number(match[1]) : null;
}

function shortExpiryMenuMonths(value) {
  const match = /^menu_short_expiry_([1-9]|1[0-2])$/.exec(cleanSearchTerm(value));
  return match ? Number(match[1]) : null;
}

function isShortExpiryCommand(value) {
  return shortExpiryMonths(value) !== null;
}

function shortExpiryMessages(rows, months = 3, maxItems = 20) {
  const asOfDate = new Date().toLocaleDateString('en-IN', {
    timeZone: alertConfig().timeZone || 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });

  if (!rows.length) {
    return [`*Short Expiry (within ${months} month${months === 1 ? '' : 's'})*\nAs of ${asOfDate}\n\nNo in-stock batches expire within this period.`];
  }

  const listed = rows.slice(0, Math.max(1, maxItems));
  const messages = [];
  for (let start = 0; start < listed.length; start += 4) {
    const end = Math.min(start + 4, listed.length);
    const blocks = [
      `*Short Expiry (within ${months} month${months === 1 ? '' : 's'})*\n` +
      `${asOfDate} | Batches ${start + 1}-${end} of ${rows.length}`
    ];
    for (let i = start; i < end; i++) {
      const row = listed[i];
      blocks.push([
        `*Drug Code: ${row.code || '-'}* — *${row.name || 'Medicine not recorded'}*`,
        `Batch No. ${row.batchNo || '-'}`,
        `Quantity: ${formatQuantity(row.availableQty)} | Expiry: ${formatExpiry(row.expiryDate)} (${row.daysToExpiry} days)`
      ].join('\n'));
    }
    if (end === listed.length) {
      if (rows.length > end) blocks.push(`Full list: ${rows.length} batches in the Excel attachment.`);
      blocks.push('Please confirm stock and expiry at the store.');
    }
    messages.push(blocks.join('\n\n'));
  }
  return messages;
}

const SESSION_TIMEOUT_MS = 1 * 60 * 1000;
const activeUserSessions = new Map();
const sessionExpiryTimers = new Map();

function isSessionActivationCommand(value) {
  const greeting = cleanSearchTerm(value).toLowerCase()
    .replace(/[\s\p{P}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+$/u, '');
  return [
    'hi', 'hii', 'hiii', 'hiiiii', 'hy', 'hye', 'hyy', 'hey', 'heyy', 'hello', 'helloo', 'hlo',
    'namaste', 'namaskar', 'नमस्ते', 'नमस्कार', 'good morning', 'good afternoon', 'good evening', 'gm',
    'hello ji', 'namaste ji', 'नमस्ते जी', 'नमस्कार जी', 'हेलो', 'हाय', 'ram ram', 'राम राम',
    'hello sir', 'hi sir', "hello ma'am", 'hello ma’am',
    'jai shri ram', 'जय श्री राम', 'radhe radhe', 'राधे राधे',
    'sat sri akal', 'सत श्री अकाल', 'pranam', 'प्रणाम',
    'start', 'main menu', 'options', 'open menu', 'show menu', 'मेनू', 'menu dikhao', 'मेनू दिखाओ'
  ].includes(greeting);
}

function clearSessionExpiryTimer(from) {
  const sessionKey = senderPhoneId() + ':' + from;
  const timer = sessionExpiryTimers.get(sessionKey);
  if (timer) clearTimeout(timer);
  sessionExpiryTimers.delete(sessionKey);
}

function scheduleSessionExpiry(from, session) {
  const sessionKey = senderPhoneId() + ':' + from;
  if (activeUserSessions.get(sessionKey) !== session) return;
  clearSessionExpiryTimer(from);

  const timer = setTimeout(() => {
    if (activeUserSessions.get(sessionKey) === session) activeUserSessions.delete(sessionKey);
    sessionExpiryTimers.delete(sessionKey);
  }, SESSION_TIMEOUT_MS);

  sessionExpiryTimers.set(sessionKey, timer);
  timer.unref();
}

function openOrTouchSession(from, text, explicitService) {
  const sessionKey = senderPhoneId() + ':' + from;
  const now = Date.now();
  const lastActivity = activeUserSessions.get(sessionKey);
  const isActive = lastActivity !== undefined
    && now - lastActivity.time < SESSION_TIMEOUT_MS;

  if (!isActive && !explicitService && !isSessionActivationCommand(text)
      && !isShortExpiryCommand(text)) {
    activeUserSessions.delete(sessionKey);
    clearSessionExpiryTimer(from);
    return false;
  }

  clearSessionExpiryTimer(from);
  const session = { time: now };
  activeUserSessions.set(sessionKey, session);
  return session;
}
async function findCurrentStockRows() {
  return (await website.rows()).filter(row => row.availableQty > 0);
}

async function createStockListWorkbook() {
  return createInventoryWorkbook(await findCurrentStockRows(), 'Stock List');
}

async function createTop400Workbook() {
  const batchesByCode = new Map();
  for (const row of await findCurrentStockRows()) {
    if (!batchesByCode.has(row.code)) batchesByCode.set(row.code, []);
    batchesByCode.get(row.code).push(row);
  }
  const catalog = [...top400Catalog].sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }));
  const expiryTime = row => row.expiryDate?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const rows = catalog.flatMap(({ code, name }) => {
    const batches = batchesByCode.get(code);
    if (!batches) return [{ code, name, availableQty: 0 }];
    return batches.sort((a, b) => expiryTime(a) - expiryTime(b));
  });
  return createInventoryWorkbook(rows, 'Top 400 Product List');
}

async function createInventoryWorkbook(rows, title, newStock = false) {
  const createdAt = new Date();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = config.business?.name || 'POS WhatsApp Bot';
  workbook.created = createdAt;

  const sheet = workbook.addWorksheet(title, {
    views: [{ state: 'frozen', ySplit: 1 }]
  });

  sheet.columns = newStock ? [
    { header: 'Drug Code', key: 'code', width: 18 },
    { header: 'HSN', key: 'hsn', width: 16 },
    { header: 'Medicine Name', key: 'name', width: 56 },
    { header: 'Pack Size', key: 'uom', width: 16 },
    { header: 'Batch No', key: 'batch', width: 20 },
    { header: 'Expiry Date', key: 'expiry', width: 18 }
  ] : [
    { header: 'Medicine Code', key: 'code', width: 18 },
    { header: 'Medicine Name', key: 'name', width: 42 },
    { header: 'Pack Size', key: 'packSize', width: 16 },
    { header: 'Batch No', key: 'batchNo', width: 18 },
    { header: 'Expiry Date', key: 'expiryDate', width: 15 },
    { header: 'Available Qty', key: 'availableQty', width: 16 },
    { header: 'MRP', key: 'mrp', width: 12 }
  ];

  for (const row of rows) {
    sheet.addRow(newStock ? row : {
      code: row.code || '',
      name: row.name || '',
      packSize: row.packSize || '',
      batchNo: row.batchNo || '',
      expiryDate: row.expiryDate || null,
      availableQty: Number(row.availableQty || 0),
      mrp: Number(row.mrp || 0)
    });
  }

  const header = sheet.getRow(1);
  header.height = 21;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    cell.alignment = { vertical: 'middle' };
  });

  if (!newStock) {
    sheet.getColumn('expiryDate').numFmt = 'dd-mmm-yyyy';
    sheet.getColumn('availableQty').numFmt = '#,##0.00';
    sheet.getColumn('mrp').numFmt = '#,##0.00';
  }
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: sheet.rowCount, column: sheet.columnCount } };

  const exportDirectory = process.env.VERCEL ? require('node:os').tmpdir() : path.join(__dirname, '..', 'exports');
  await fs.promises.mkdir(exportDirectory, { recursive: true });

  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric'
  }).format(createdAt).replace(/\//g, '-');
  const filename = `Radhika_Agency_${title.replace(/ /g, '_')}_${date}.xlsx`;
  const filePath = path.join(exportDirectory, `${crypto.randomUUID()}.xlsx`);

  await workbook.xlsx.writeFile(filePath);

  return { filePath, filename, rowCount: rows.length };
}

async function sendDocument(to, filePath, filename, caption) {
  const version = config.whatsapp.graphApiVersion || 'v25.0';
  const mediaEndpoint =
    `https://graph.facebook.com/${version}/${senderPhoneId()}/media`;
  const messagesEndpoint =
    `https://graph.facebook.com/${version}/${senderPhoneId()}/messages`;
  const mimeType =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  const fileBuffer = await fs.promises.readFile(filePath);
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([fileBuffer], { type: mimeType }), filename);

  const uploadResponse = await requestWhatsApp(mediaEndpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.whatsapp.accessToken}` },
    body: form
  });


  const media = await uploadResponse.json();
  if (!media.id) throw new Error('Meta did not return a media ID for the Excel file.');

  const sendResponse = await requestWhatsApp(messagesEndpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'document',
      document: {
        id: media.id,
        filename,
        caption
      }
    })
  });


  console.log('Stock-list Excel accepted by Meta.');
}
async function sendMultiStock(to, terms) {
  if (terms.length > 4) return sendText(to, 'Send up to 4 medicine names or drug codes per message.');
  if (terms.some(term => term.length > 80)) return sendText(to, 'Use up to 80 characters per medicine name or code.');
  const lines = ['*Live stock*'];
  const choices = new Map();
  for (const term of terms) {
    const code = /^(?:drug\s*code|code|dc)\s*[:#-]?\s*(.+)$/i.exec(term);
    let rows = await findAvailability(code ? code[1] : term, true);
    if (!code && !rows.length) rows = await findAvailability(term);
    const groups = medicineGroups(rows);
    if (!groups.length) lines.push(term + ' | Not Available yet.');
    for (const g of groups.slice(0, 2)) {
      if (choices.has(String(g.code))) continue;
      lines.push('*DC ' + g.code + '  |  Available: ' + formatQuantity(g.total) + '*\n' + g.name);
      choices.set(String(g.code), { id: 'batch_dc_' + g.code, title: ('DC ' + g.code).slice(0, 24),
        description: String(g.name).slice(0, 72) });
    }
    if (groups.length > 2) lines.push(term.slice(0, 30) + ' | Showing the first 2 matches. Send a drug code for a specific medicine.');
  }
  let text = lines.join('\n\n');
  if (!choices.size) return sendText(to, text);
  if (text.length > 1024) {
    await sendStockText(to, text);
    text = 'Select a medicine to view its batch details.';
  }
  return sendInteractiveMenu(to, {type: 'list', body: {text},
    action: {button: 'View batch details', sections: [{title: 'Select a medicine', rows: [...choices.values()]}]}});
}

async function latestDispatchReply(storeCode, optional = false) {
  let records;
  try {
    records = await getStoreDispatches(storeCode);
  } catch (error) {
    if (!optional) throw error;
    console.warn('Dispatch lookup unavailable:', error.message);
    return null;
  }
  let latestDate = '';
  let latestRecords = [];
  for (const record of records) {
    const date = dispatchDateKey(record.dispatch_date);
    const parsed = new Date(date + 'T00:00:00Z');
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) continue;
    if (date > latestDate) {
      latestDate = date;
      latestRecords = [];
    }
    if (date === latestDate) latestRecords.push(record);
  }
  if (!latestRecords.length) return null;

  const displayDate = latestDate.split('-').reverse().join('/');
  const dispatches = latestRecords.map((record, index) => {
    const trackingNumber = String(record.tracking ?? '').trim();
    const trackingLink = trackingNumber ? courierTrackUrl(record.courier) : '';
    return [
      `*${index + 1}. Docket / Invoice: ${record.docket_no || 'Not recorded'}*`,
      record.courier && `Courier: ${record.courier}`,
      trackingNumber && `Tracking / AWB: ${trackingNumber}`,
      trackingLink && `Track Parcel: ${trackingLink}`,
      record.status && `Status: ${record.status}`,
      record.boxes && `Boxes: ${record.boxes}`,
      record.items && `Items: ${record.items}`
    ].filter(Boolean).join('\n');
  });
  return [
    `*Latest Dispatch | Store ${storeCode}*`,
    `Dispatch date: ${displayDate} | Records: ${dispatches.length}`,
    '',
    dispatches.join('\n\n')
  ].join('\n');
}

async function handleTextMessage(incomingText, from) {
  const text = cleanSearchTerm(incomingText);
  const normalized = text.toLowerCase();
  if (!text || isMenuCommand(normalized)) {
    return menu();
  }

  const match = text.match(/^(stock|availability|available)\s+(.+)$/i);
  const codeMatch = text.match(/^(?:code|drug\s*code|dc)\s*[:#-]?\s*(.+)$/i);
  if (codeMatch) {
    const code = cleanSearchTerm(codeMatch[1]);
    const rows = await findAvailability(code, true);
    return stockReply(`Drug code: ${code}`, rows);
  }
  const medicine = cleanSearchTerm(match ? match[2] : text);
  const exactCodeRows = await findAvailability(medicine, true);
  if (exactCodeRows.length) return stockReply(`Drug code: ${medicine}`, exactCodeRows);
  if (!match && /^\d{1,12}$/.test(medicine)) {
    const dispatch = await latestDispatchReply(medicine, true);
    if (dispatch) return dispatch;
  }
  if (['agent', 'support', 'human'].includes(normalized)) {
    return config.business?.supportPhone ? `Call the store at ${config.business.supportPhone}.` : 'Please contact the store for help.';
  }
  const rows = await findAvailability(medicine);
  return stockReply(medicine, rows);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('Payload too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function reply(response, statusCode, body = '') {
  response.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end(body);
}

function privacyPolicy() {
  const businessName = String(config.business?.name || 'Our Store').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
  const supportPhone = String(config.business?.supportPhone || 'our store').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Privacy Policy | ${businessName}</title><style>body{font-family:Arial,sans-serif;line-height:1.6;max-width:780px;margin:40px auto;padding:0 20px;color:#1f2937}h1{color:#111827}</style></head><body><h1>Privacy Policy</h1><p>Last updated: ${new Date().toISOString().slice(0, 10)}</p><p>${businessName} uses WhatsApp Business to answer customer enquiries and provide medicine availability information.</p><h2>Information we process</h2><p>We process the WhatsApp phone number, messages and medicine-search terms you send to us, only to respond to your request and provide customer support.</p><h2>How we use information</h2><p>Your information is used to answer queries, check availability in our POS system and improve support. We do not sell personal information.</p><h2>Data retention and security</h2><p>We retain information only as needed for support, legal and operational purposes, and use reasonable safeguards to protect it.</p><h2>Your choices</h2><p>You may stop messages at any time or contact us to request information about your data.</p><h2>Contact</h2><p>For privacy questions, contact ${businessName}: ${supportPhone}.</p></body></html>`;
}

async function handleIncomingMessages(change) {
  for (const message of change.value?.messages || []) {
    if (!message.from) continue;
    const sessionKey = senderPhoneId() + ':' + message.from;
    const typedCommand = message.type === 'text'
      ? typedService(message.text?.body)
      : undefined;
    const incomingText = message.type === 'text'
      ? typedCommand || cleanSearchTerm(message.text?.body)
      : interactiveReplyId(message);
    if (!incomingText) continue;

    console.log(`Incoming WhatsApp ${message.type} received from ${message.from.slice(-4).padStart(message.from.length, '*')}.`);
    const session = openOrTouchSession(message.from, incomingText, Boolean(typedCommand) || message.type === 'interactive');
    try {
      const alert = message.type === 'text' && incomingText.match(/^(STOP )?ALERT ([A-Z0-9][A-Z0-9._-]{0,63})$/i);
      if (alert) {
        const [, cancel, rawCode] = alert;
        const code = rawCode.toUpperCase();
        await stockSubscription(await getPool(), message.from, code, Boolean(cancel));
        await sendText(message.from, cancel
          ? `Stock alert cancelled for drug code ${code}.`
          : `Stock alert enabled for drug code ${code}. We will notify you when this code is newly added to the stock list. To cancel, send STOP ALERT ${code}.`);
        if (session) scheduleSessionExpiry(message.from, session);
        continue;
      }
      const storeCommand = message.type === 'text'
        ? incomingText.match(/^(?:(?:store|dispatch)(?: code)?\s*[:#-]?\s*|pmbjk[\s_-]*)(\d{1,12})$/i)
        : null;
      if (storeCommand) {
        const code = storeCommand[1];
        const dispatch = await latestDispatchReply(code);
        await sendStockText(message.from, dispatch || `No dispatch records found for store ${code}.`);
        if (session) scheduleSessionExpiry(message.from, session);
        continue;
      }
      if (!session) {
        if (message.type === 'text' && /^\d{5,12}$/.test(incomingText)) {
          const dispatch = await latestDispatchReply(incomingText, true);
          if (dispatch) {
            await sendStockText(message.from, dispatch);
            continue;
          }
        }
        console.log(`Inactive session ignored for ${message.from.slice(-4).padStart(message.from.length, '*')}.`);
        continue;
      }
      const selectedExpiryMonths = shortExpiryMenuMonths(incomingText)
        ?? shortExpiryMonths(incomingText);
      const terms = message.type === 'text' && !typedCommand
        ? String(message.text?.body || '').split(/[,;\r\n]+/).map(term => term.trim()).filter(Boolean)
            .flatMap(term => /^\d+(?:\s+\d+)+$/.test(term) ? term.split(/\s+/) : [term])
        : [];
      if (terms.length > 1) {
        await sendMultiStock(message.from, terms);
      } else if (message.type === 'interactive' && incomingText.startsWith('batch_dc_')) {
        const code = incomingText.slice('batch_dc_'.length);
        await sendStockText(message.from, stockReply(code, await findAvailability(code, true)));
      } else if (isMenuCommand(incomingText)) {
        await sendInteractiveMenu(message.from);
      } else if (incomingText === 'menu_help') {
        await sendText(message.from, [
          `*${config.business?.name || 'Radhika Agencies'} Bot Help*`,
          '',
          '• Stock List: latest positive-stock Excel file',
          '- Short Expiry: check which batches expire within 1 to 12 months',
          '- Top 400 Product List: download the website catalogue with current stock',
          '- Search Medicine: send a medicine name, barcode or drug code',
          '- Track Dispatch: send Store 24737 with your store code',
          '- Stock alerts: send ALERT 2261 to subscribe or STOP ALERT 2261 to cancel',
          '',
          'Type *menu* to see the options again.'
        ].join('\n'));
      } else if (incomingText === 'menu_search_medicine') {
        await sendText(message.from, [
          'Send up to 4 medicine names or drug codes, separated by commas or line breaks.',
          'For numeric codes, spaces work too.',
          '',
          'Example 1: 465',
          'Example 2: 465 472',
          'Example 3:',
          '465',
          '472',
          'Example 4: 465 472 1960 2261'
        ].join('\n'));
      } else if (incomingText === 'menu_website') {
        await sendText(message.from, 'Browse live stock and order online:\nhttps://www.radhikaagencies.com/stock.html');
      } else if (incomingText === 'menu_track_dispatch') {
        await sendText(message.from, [
          'Send Store followed by your store code.',
          'Example 1: Store 12555',
          'Example 2: 12555'
        ].join('\n'));
      } else if (incomingText === 'menu_short_expiry') {
        await sendShortExpiryMonthMenu(message.from);
      } else if (incomingText === 'menu_short_expiry_more') {
        await sendShortExpiryMonthMenu(message.from, 7);
      } else if (selectedExpiryMonths !== null) {
        const rows = await findExpiringStock(0, selectedExpiryMonths);
        if (rows.length > 4) {
          const report = await createInventoryWorkbook(rows, `Short Expiry ${selectedExpiryMonths}M`);
          try {
            await sendDocument(message.from, report.filePath, report.filename,
              `Short Expiry within ${selectedExpiryMonths} month(s): all ${rows.length} matching batches.`);
          } finally {
            await fs.promises.unlink(report.filePath).catch(error => console.warn('Temporary file cleanup failed:', error.message));
          }
        }
        for (const page of shortExpiryMessages(rows, selectedExpiryMonths, 4)) {
          await sendStockText(message.from, page);
        }
      } else if (incomingText === 'menu_new_stock') {
        const saved = await readNewStock(getQueryPool());
        const snapshot = saved ? JSON.parse(saved.payload) : null;
        if (!snapshot?.items?.length) {
          await sendText(message.from, 'No New Stock list has been published yet.');
        } else {
          const rows = snapshot.items;
          const preview = rows.slice(0, 5).map(row =>
            `• DC ${String(row.code).slice(0, 20)} — ${String(row.name).slice(0, 100)}`
          );
          const report = await createInventoryWorkbook(rows, 'New Stock Available', true);
          try {
            await sendDocument(message.from, report.filePath, report.filename, [
              '*New Stock Available*',
              `${rows.length} batch rows. Full list attached.`,
              '',
              ...preview
            ].join('\n'));
          } finally {
            await fs.promises.unlink(report.filePath).catch(error => console.warn('Temporary file cleanup failed:', error.message));
          }
        }
      } else if (incomingText === 'menu_stock_list' || incomingText === 'menu_top_400') {
        const top400 = incomingText === 'menu_top_400';
        const stockFile = await (top400 ? createTop400Workbook() : createStockListWorkbook());
        try {
          if (!stockFile.rowCount) {
            await sendText(message.from, 'There are currently no items in stock.');
          } else {
            await sendDocument(
              message.from,
              stockFile.filePath,
              stockFile.filename,
              top400
                ? `Top 400 Product List: ${top400Catalog.length} products. Unavailable products show Qty 0.`
                : `Latest stock list: ${stockFile.rowCount} item-batch rows.`
            );
          }
        } finally {
          await fs.promises.unlink(stockFile.filePath).catch((error) => {
            console.warn('Temporary stock Excel delete nahi hui:', error.message);
          });
        }
      } else {
        const answer = await handleTextMessage(incomingText, message.from);
        await sendStockText(message.from, answer);
      }
      if (activeUserSessions.get(sessionKey) === session) {
        session.time = Date.now();
        scheduleSessionExpiry(message.from, session);
      }
    } catch (error) {
      if (activeUserSessions.get(sessionKey) === session) activeUserSessions.delete(sessionKey);
      console.error('Message handling failed:', error.message);
      if (error instanceof WhatsAppDeliveryError) continue;
      await sendText(message.from, 'We could not complete your request. Please try again later or check stock at https://www.radhikaagencies.com/stock.html').catch(() => {});
    }
  }
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);

  if (request.method === 'GET' && url.pathname === '/health') {
    return reply(response, 200, 'ok');
  }

  if (request.method === 'GET' && url.pathname === '/ready') {
    try {
      await website.rows();
      return reply(response, 200, 'ready');
    } catch {
      return reply(response, 503, 'Website stock unavailable');
    }
  }

  if (request.method === 'GET' && url.pathname === '/privacy') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(privacyPolicy());
    return;
  }

  if (request.method === 'GET' && url.pathname === '/webhook') {
    const isValid = url.searchParams.get('hub.mode') === 'subscribe'
      && url.searchParams.get('hub.verify_token') === config.whatsapp.verifyToken;
    return isValid
      ? reply(response, 200, url.searchParams.get('hub.challenge') || '')
      : reply(response, 403, 'Invalid verification token');
  }

  if (request.method === 'POST' && url.pathname === '/webhook') {
    try {
      const rawBody = await readBody(request);
      if (!verifyMetaSignature(rawBody, request.headers['x-hub-signature-256'])) {
        return reply(response, 401, 'Invalid signature');
      }

      const event = JSON.parse(rawBody.toString('utf8'));
      if (!process.env.VERCEL) reply(response, 200, 'EVENT_RECEIVED');

      for (const entry of event.entry || []) {
        for (const change of entry.changes || []) {
          const metadata = change.value?.metadata;
          const id = metadata?.phone_number_id;
          const number = String(metadata?.display_phone_number || '').replace(/\D/g, '');
          if (!/^\d+$/.test(id || '')) continue;
          if (id !== config.whatsapp.phoneNumberId && !botPhoneNumbers.has(number)) continue;
          await inboundPhone.run(id, () => handleIncomingMessages(change));
        }
      }
    } catch (error) {
      console.error('Webhook error:', error.message);
      if (!response.writableEnded) reply(response, 400, 'Bad request');
    }
    if (!response.writableEnded) reply(response, 200, 'EVENT_RECEIVED');
    return;
  }

  reply(response, 404, 'Not found');
}

const server = http.createServer(handleRequest);

const port = Number(process.env.PORT || config.port || 3000);
function start() {
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE'
      ? `Port ${port} is already in use. Check the existing listener before starting another bot, or set PORT.`
      : `HTTP startup failed (${error.code || 'UNKNOWN'}).`);
    process.exitCode = 1;
  });
  server.listen(port, () => {
    console.log(`POS WhatsApp chatbot listening on port ${port}`);
    startAlertSchedulers().catch((error) => {
      console.error('Alert schedulers could not be started:', error.message);
    });
  });

  const shutdown = () => {
    for (const timer of sessionExpiryTimers.values()) clearTimeout(timer);
    server.close(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return server;
}

if (require.main === module) start();

module.exports = {
  handleRequest,
  start,
  server,
  cleanSearchTerm,
  compactSearchTerm,
  formatExpiry,
  formatMrp,
  formatQuantity,
  stockReply,
  buildExpirySummary,
  isShortExpiryCommand,
  shortExpiryMessages,
  shortExpiryReply: (...args) => shortExpiryMessages(...args).join('\n\n'),
  watchedLowStockMedicines
};
