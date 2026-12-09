'use strict';

const feed = 'https://www.radhikaagencies.com/api/stock';
const compact = value => String(value ?? '').toLowerCase().replace(/[\s-]+/g, '');

function parseExpiry(value) {
  let raw = String(value ?? '').trim();
  const local = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/);
  if (local) {
    const [, day, month, year] = local;
    raw = (year.length === 2 ? '20' + year : year) + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(raw + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(raw) ? date : null;
}

function readSnapshot(snapshot) {
  if (snapshot?.ok !== true || !snapshot.updatedAt || !Array.isArray(snapshot.items) || snapshot.nextOffset != null) {
    throw new Error('Website inventory has no complete upload');
  }
  const batches = new Map();
  for (const item of snapshot.items) {
    if (!item?.code || !item.name) continue;
    const expiryDate = parseExpiry(item.expiry);
    const key = [item.code, item.batch, expiryDate?.toISOString() ?? item.expiry]
      .map(value => String(value ?? '').trim().toUpperCase()).join('|');
    const qty = Number(item.available);
    if (!Number.isFinite(qty)) throw new Error('Invalid website stock quantity');
    if (!batches.has(key)) batches.set(key, {
      code: String(item.code).trim(), name: String(item.name).trim(),
      packSize: item.uom, batchNo: item.batch, expiryDate,
      mrp: item.mrp, availableQty: 0
    });
    batches.get(key).availableQty += Math.max(0, qty);
  }
  return [...batches.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function websiteInventory(fetchFeed = fetch) {
  let cache, expires = 0, pending;
  async function rows() {
    if (Date.now() < expires) return cache;
    if (!pending) pending = (async () => {
      async function load(url) {
        const response = await fetchFeed(url, { signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('Website stock unavailable');
        return response.json();
      }
      const snapshot = await load(feed);
      while (snapshot.nextOffset != null) {
        if (!snapshot.snapshotToken || !Array.isArray(snapshot.items) || snapshot.nextOffset !== snapshot.items.length || !snapshot.nextOffset) {
          throw new Error('Invalid website stock page');
        }
        const query = new URLSearchParams({ offset: snapshot.nextOffset, snapshot: snapshot.snapshotToken });
        const page = await load(feed + '?' + query);
        if (!page.ok || page.snapshotToken !== snapshot.snapshotToken || !Array.isArray(page.items) || !page.items.length) {
          throw new Error('Incomplete website stock page');
        }
        snapshot.items = snapshot.items.concat(page.items);
        snapshot.nextOffset = page.nextOffset;
      }
      cache = readSnapshot(snapshot);
      expires = Date.now() + 30000;
      return cache;
    })().finally(() => { pending = undefined; });
    return pending;
  }
  return {
    rows,
    async search(term, codeOnly) {
      const query = compact(term);
      const stock = await rows();
      if (codeOnly) return stock.filter(row => compact(row.code) === query);
      const matched = new Set(stock.filter(row => compact(row.code) === query ||
        compact(row.name).includes(query) || compact(row.batchNo) === query).map(row => row.code));
      return stock.filter(row => matched.has(row.code));
    },
    async expiring(days, months, now = new Date()) {
      const indianDate = new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10);
      const today = new Date(indianDate + 'T00:00:00Z');
      const end = new Date(today);
      if (months) {
        end.setUTCDate(1);
        end.setUTCMonth(end.getUTCMonth() + months);
        const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth()+1, 0)).getUTCDate();
        end.setUTCDate(Math.min(today.getUTCDate(), lastDay));
      } else end.setUTCDate(end.getUTCDate() + days);
      return (await rows()).filter(row => row.availableQty > 0 && row.expiryDate &&
        row.expiryDate >= today && row.expiryDate <= end)
        .map(row => ({...row, daysToExpiry: (row.expiryDate - today) / 86400000}))
        .sort((a, b) => a.expiryDate - b.expiryDate);
    },
    async watched(list) {
      const stock = await rows();
      return list.map(({code}) => {
        const matches = stock.filter(row => compact(row.code) === compact(code));
        return {code, name: matches[0]?.name || code,
          availableQty: matches.reduce((sum, row) => sum + row.availableQty, 0)};
      });
    }
  };
}

module.exports = { websiteInventory };
