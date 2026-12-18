const assert = require('node:assert/strict');
const express = require('express');
const ExcelJS = require('exceljs');
const { chromium } = require('@playwright/test');
const catalog = require('../assets/top-400.json');

async function main() {
  assert.equal(catalog.length, 400);
  assert.equal(new Set(catalog.map(item => item.code)).size, 400);
  const [available, unavailable] = catalog;
  const stockOnly = { code: '123456789', name: 'Outside the Top 400 catalogue' };
  const lot = (item, id, expiry) => ({
    ...item, id, expiry, batch: id, uom: '10', available: 12, salesRate: 5, mrp: 6,
  });
  const app = express();
  app.get('/api/stock', (req, res) => res.json({
    ok: true,
    version: 'test',
    items: [
      lot(available, 'lot-a', '2028-01-01'), lot(available, 'lot-b', '2028-02-01'),
      lot(stockOnly, 'lot-c', '2028-01-01'),
    ],
  }));
  let catalogRequests = 0;
  app.get('/assets/top-400.json', (req, res) => {
    catalogRequests++;
    res.json(catalog);
  });
  app.use(express.static('.'));
  const server = app.listen(0);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto('http://127.0.0.1:' + server.address().port + '/stock.html');
    const stockRows = page.locator('#stock-rows tr');
    await stockRows.getByText(stockOnly.name, { exact: true }).waitFor();
    assert.equal(catalogRequests, 0);
    assert.equal(await stockRows.getByText(/Low stock.*Total QTY 24/).count(), 2);
    assert.equal(await stockRows.filter({ hasText: stockOnly.name }).getByText(/Low stock.*Total QTY 12/).count(), 1);
    await page.locator('#stock-search').fill('lot-b');
    await stockRows.getByText('lot-a', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await stockRows.getByText(/Low stock.*Total QTY 24/).count(), 1);
    await page.locator('#clear-search').click();

    await page.getByRole('button', { name: 'Stock menu' }).click();
    await page.getByRole('button', { name: 'Top 400 List' }).click();
    const availableRows = stockRows.filter({ hasText: available.name });
    await page.locator('#result-summary').getByText(/of 401 stock records/).waitFor();
    assert.equal(await availableRows.count(), 2);
    assert.equal(await availableRows.getByText(/Low stock.*Total QTY 24/).count(), 2);
    assert.equal(await stockRows.getByText(stockOnly.name, { exact: true }).count(), 0);
    await availableRows.first().locator('[data-qty]').fill('3');
    assert.equal(await page.locator('#cart-count').innerText(), '1');
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.locator('#stock-search').fill(unavailable.name);
    const unavailableRow = stockRows.filter({ hasText: unavailable.name });
    await unavailableRow.getByText('Unavailable', { exact: true }).waitFor();
    assert.equal(await unavailableRow.getByText(/Out of stock.*Total QTY 0/).count(), 1);
    assert.equal(await unavailableRow.locator('[data-qty]').count(), 0);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#stock-excel').click(),
    ]);
    assert(download.suggestedFilename().startsWith('Radhika-Top-400-'));
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(await download.path());
    const sheet = workbook.worksheets[0];
    assert.equal(sheet.getCell('A7').value, available.code);
    assert.equal(sheet.getCell('A8').value, available.code);
    assert.equal(sheet.rowCount, 8);

    await page.locator('#clear-search').click();
    await page.getByRole('button', { name: 'All Stock', exact: true }).click();
    await stockRows.getByText(stockOnly.name, { exact: true }).waitFor();
    assert.equal(await availableRows.first().locator('[data-qty]').inputValue(), '3');
    await page.getByRole('button', { name: 'Top 400 List' }).click();
    assert.equal(catalogRequests, 1);
    console.log('Top 400 catalogue, live lots, unavailable items, cart, Excel and mobile layout passed.');
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
