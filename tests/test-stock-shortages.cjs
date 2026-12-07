const assert = require('node:assert/strict');
const express = require('express');
const { chromium } = require('@playwright/test');
const { record, register } = require('../lib/stock-shortages');
const [top] = require('../assets/top-400.json');

async function main() {
  const products = new Map();
  const periods = [];
  const first = Date.UTC(2026, 10, 20);
  const day = 86400000;
  const pool = {
    async query(sql, args = []) {
      if (sql.startsWith('SELECT code, name')) return [[...products.values()]];
      if (sql.startsWith('INSERT INTO stock_shortage_products')) {
        for (const [code, name, available, top400, since] of args[0])
          products.set(code, { code, name, available, top400, since: products.get(code)?.since ?? since });
        return [];
      }
      if (sql.startsWith('INSERT INTO stock_shortage_periods')) {
        for (const [code, started_ms, observed_only] of args[0])
          periods.push({ code, started_ms, observed_only, ended_ms: null });
        return [];
      }
      if (sql.startsWith('UPDATE stock_shortage_periods')) {
        for (const period of periods)
          if (period.ended_ms == null && args[1].includes(period.code)) period.ended_ms = args[0];
        return [];
      }
      if (sql.startsWith('SELECT MIN')) return [[{ since: first }]];
      if (sql.startsWith('SELECT p.code')) {
        const [now, top400, query, minimum, offset] = args;
        const result = [];
        for (const product of products.values()) {
          if ((top400 && !product.top400) || !(product.code + ' ' + product.name).toLowerCase().includes(query)) continue;
          const history = periods.filter(period => period.code === product.code);
          const episodes = history.filter(period => !period.observed_only).length;
          if (!history.length || episodes < minimum) continue;
          result.push({
            ...product, episodes,
            duration: history.reduce((ms, period) => ms + (period.ended_ms ?? now) - period.started_ms, 0),
            current_since: history.find(period => period.ended_ms == null)?.started_ms,
          });
        }
        return [result.sort((a, b) => b.episodes - a.episodes).slice(offset, offset + 26)];
      }
      if (sql.startsWith('SELECT started_ms'))
        return [periods.filter(period => period.code === args[0]).reverse().slice(args[1], args[1] + 26)];
      throw Error('Unexpected query: ' + sql);
    },
  };
  const outside = 'SHORTAGE-OUTSIDE';
  const row = (code, available, name) => ({ code, available, name });
  const snapshot = (a, b, c) => ({
    items: [row(top.code, a, top.name), row(top.code, b, top.name), row(outside, c, 'Outside catalogue')],
  });
  await record(pool, snapshot(0, 2, 1), first);
  assert.equal(periods.some(period => period.code === top.code), false);
  assert.ok(periods.some(period => period.observed_only));
  await record(pool, snapshot(0, 0, 0), first + day);
  await record(pool, snapshot(0, 0, 0), first + 2 * day);
  await record(pool, snapshot(1, 0, 1), first + 3 * day);
  await record(pool, { items: [] }, first + 4 * day);
  assert.deepEqual(periods.filter(period => period.code === top.code), [
    { code: top.code, started_ms: first + day, ended_ms: first + 3 * day, observed_only: 0 },
    { code: top.code, started_ms: first + 4 * day, ended_ms: null, observed_only: 0 },
  ]);

  const app = express();
  function stockAuth(req, res, next) {
    if (!req.headers.authorization) return res.sendStatus(401);
    if (req.headers.authorization === 'Bearer employee') req.employee = {};
    next();
  }
  register(app, { db: { getPool: async () => pool }, stockAuth });
  app.use('/api', (req, res) => res.json({ ok: true, orders: [], stats: [], employees: [] }));
  app.use(express.static('.'));
  const server = app.listen(0);
  let browser;
  try {
    const base = 'http://localhost:' + server.address().port;
    assert.equal((await fetch(base + '/api/admin/stock-shortages')).status, 401);
    assert.equal((await fetch(base + '/api/admin/stock-shortages/periods', {
      headers: { authorization: 'Bearer employee' },
    })).status, 403);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem('radhika-admin-session',
      btoa(JSON.stringify({ scope: 'stock-upload-login', exp: Date.now() + 300000 })) + '.test'));
    await page.goto(base + '/admin-orders.html');
    await page.getByRole('button', { name: 'Recurring Shortages' }).click();
    const results = page.locator('#shortage-results');
    await results.getByText('Outside catalogue').waitFor();
    await page.getByLabel('Medicine list').selectOption('1');
    await page.locator('#shortage-filter [name=repeated]').selectOption('1');
    await page.locator('#shortage-filter button').click();
    await results.getByText(top.name, { exact: false }).waitFor();
    assert.equal(await results.locator('tbody tr').count(), 1);
    await results.getByRole('button', { name: 'History' }).click();
    const history = page.locator('#shortage-periods');
    await history.getByText('Ongoing', { exact: true }).waitFor();
    await history.getByText('2 days', { exact: true }).waitFor();
    assert.equal(await history.locator('tbody tr').count(), 2);
  } finally {
    if (browser) await browser.close();
    server.close();
  }
  console.log('Shortage transitions, baseline, multi-batch availability, filters, history and admin access passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
