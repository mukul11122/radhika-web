const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const express = require('express');
const ExcelJS = require('exceljs');
const { chromium } = require('@playwright/test');
const { register } = require('../lib/new-stock');

async function main() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Purchase invoice');
  sheet.addRow(['Sr No', 'Drug Code', 'Hsn Code', 'Drug Name', 'Uom Name', 'Uom Name', 'Uom Name', 'Batch No', 'Exp']);
  for (let i = 1; i <= 32; i++) {
    const expiry = i === 31 ? '12-2027' : i === 32 ? '2028-01-04' : '07-2028';
    sheet.addRow([i, '00' + i, '300490', 'Example medicine', '10 pack', '10 pack', '10 pack', 'Batch-' + i, expiry]);
  }
  const buffer = await workbook.xlsx.writeBuffer();
  const replacementWorkbook = new ExcelJS.Workbook();
  const replacementSheet = replacementWorkbook.addWorksheet('Latest batches');
  replacementSheet.addRow(['Drug Code', 'Drug Name', 'Batch No', 'Exp']);
  replacementSheet.addRow(['901', 'Latest medicine', 'Latest batch', '09-2029']);
  const replacement = await replacementWorkbook.xlsx.writeBuffer();
  let saved = null;
  let tableExists = false, setupQueries = 0;
  const pool = {
    async query(sql, params) {
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS new_stock_snapshot')) {
        tableExists = true;
        setupQueries++;
        return [];
      }
      if (!tableExists) throw Object.assign(new Error('Table does not exist'), { code: 'ER_NO_SUCH_TABLE' });
      if (sql.startsWith('SELECT filename,payload FROM new_stock_snapshot')) return [saved ? [saved] : []];
      if (sql.startsWith('UPDATE new_stock_snapshot')) {
        if (!saved || createHash('sha256').update(saved.payload).digest('hex') !== params[2])
          return [{ affectedRows: 0 }];
        saved = { filename: params[0], payload: params[1] };
        return [{ affectedRows: 1 }];
      }
      assert.match(sql, /^INSERT INTO new_stock_snapshot /);
      saved = { filename: params[0], payload: params[1] };
      return [];
    },
  };
  const app = express();
  const stockAuth = (req, res, next) => {
    if (!req.headers.authorization) return res.sendStatus(401);
    if (req.headers.authorization === 'Bearer employee') req.employee = { id: 'test' };
    next();
  };
  register(app, { db: { getQueryPool: () => pool }, stockAuth });
  app.use(express.static('.'));
  const server = app.listen(0);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const method of ['GET', 'POST']) {
      assert.equal((await fetch(base + '/api/admin/new-stock', { method })).status, 401);
      assert.equal((await fetch(base + '/api/admin/new-stock', {
        method, headers: { Authorization: 'Bearer employee' },
      })).status, 403);
    }
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => localStorage.setItem(
      'radhika-admin-session',
      btoa(JSON.stringify({ scope: 'stock-upload-login', exp: Date.now() + 300000 })) + '.test'
    ));
    await page.route('**/api/**', route => new URL(route.request().url()).pathname.startsWith('/api/admin/new-stock')
      ? route.continue()
      : route.fulfill({ json: { ok: true, orders: [], stats: [], total: 0, employees: [] } }));
    const open = async () => {
      await page.goto(base + '/admin-orders.html');
      await page.getByRole('button', { name: 'New Stock', exact: true }).click();
    };
    await open();
    const message = page.locator('#new-stock-message');
    await message.getByText('No list uploaded yet.', { exact: true }).waitFor();
    assert.equal(setupQueries, 0);
    const file = page.locator('#new-stock-file');
    const submit = page.getByRole('button', { name: 'Confirm replacement' });
    const changes = page.locator('#new-stock-changes');
    await file.setInputFiles({
      name: 'new stock.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(buffer),
    });
    await changes.getByText(/32 added.*0 removed/).waitFor();
    assert.equal(saved, null);
    await submit.click();
    await message.getByText(/Upload complete.*32 batch rows/).waitFor();
    assert.equal(setupQueries, 1);
    const rows = page.locator('#new-stock-results tbody tr');
    assert.equal(await rows.count(), 25);
    assert.equal(await rows.first().locator('td').first().textContent(), '001');
    assert.match(await rows.first().textContent(), /07-2028/);
    await page.locator('#new-stock-next').click();
    assert.equal(await rows.count(), 7);
    assert.match(await rows.last().textContent(), /Batch-32/);
    const size = page.locator('#new-stock-size');
    const jump = page.locator('#new-stock-jump-input');
    await size.selectOption('10');
    assert.equal(await rows.count(), 10);
    assert.match(await page.locator('#new-stock-page').textContent(), /Page 1 of 4/);
    await jump.fill('4');
    await page.locator('#new-stock-jump button').click();
    assert.equal(await rows.count(), 2);
    assert.match(await rows.last().textContent(), /Batch-32/);
    await jump.fill('5');
    await page.locator('#new-stock-jump button').click();
    assert.match(await page.locator('#new-stock-page').textContent(), /Page 4 of 4/);

    const header = key => page.locator('#new-stock-results thead [data-priority-sort="' + key + '"]');
    await header('code').click();
    assert.match(await page.locator('#new-stock-page').textContent(), /Page 1 of 4/);
    assert.equal(await rows.nth(1).locator('td').first().textContent(), '002');
    await header('code').press('Enter');
    assert.equal(await rows.first().locator('td').first().textContent(), '0032');
    assert.equal(await page.locator('#new-stock-results th[aria-sort]').getAttribute('aria-sort'), 'descending');
    await header('expiry').click();
    assert.match(await rows.first().textContent(), /Batch-31.*12-2027/);
    assert.match(await rows.nth(1).textContent(), /Batch-32.*2028-01-04/);
    await header('expiry').click();
    assert.match(await rows.first().textContent(), /07-2028/);

    const search = page.getByLabel('Search New Stock');
    await search.fill('  bAtCh-29 ');
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().textContent(), /Batch-29/);
    assert.match(await page.locator('#new-stock-page').textContent(), /Page 1 of 1/);
    assert(await jump.isDisabled());
    await search.fill('No such medicine');
    await page.getByText('No matching batch rows.', { exact: true }).waitFor();
    await search.fill('');
    await size.selectOption('50');
    assert.equal(await rows.count(), 32);
    assert(await size.isEnabled());
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await file.setInputFiles({ name: 'invalid.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('invalid') });
    await changes.getByText(/could not be read as Excel/).waitFor();
    assert(await submit.isHidden());
    assert.equal(saved.filename, 'new stock.xlsx');
    assert.equal(await rows.count(), 32);

    const replacementFile = {
      name: 'new stock.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(replacement),
    };
    await file.setInputFiles(replacementFile);
    await changes.getByText(/1 added.*32 removed/).waitFor();
    const concurrent = JSON.parse(saved.payload);
    concurrent.updatedAt = '2026-11-30T00:00:00.000Z';
    saved.payload = JSON.stringify(concurrent);
    await submit.click();
    await message.getByText(/saved list changed/).waitFor();
    assert.equal(JSON.parse(saved.payload).items.length, 32);
    await page.locator('#new-stock-preview').click();
    await changes.getByText(/1 added.*32 removed/).waitFor();

    // Reusing a filename must still replace every row in the prior list.
    let finishUpload;
    const pendingUpload = new Promise(resolve => { finishUpload = resolve; });
    await page.route('**/api/admin/new-stock', async route => {
      if (route.request().method() === 'POST') await pendingUpload;
      await route.fallback();
    });
    assert.equal(await rows.count(), 32);
    await submit.click();
    await page.locator('#new-stock-results').waitFor({state: 'hidden'});
    finishUpload();
    await message.getByText(/List replaced.*1 batch rows/).waitFor();
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().textContent(), /Latest batch/);
    assert.equal(setupQueries, 1);
    await open();
    await message.getByText(/new stock.xlsx.*1 batch rows/).waitFor();
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().textContent(), /Latest batch/);
    console.log('New Stock loading, first upload, replacement, invalid file and reload passed.');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
