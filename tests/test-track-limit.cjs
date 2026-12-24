const assert = require('node:assert/strict');
const limit = require('../lib/track-limit');
const rows = new Map();
const pool = {
  async query(sql, args = []) {
    if (/^CREATE/.test(sql)) return [{}];
    const key = args.join('|');
    if (/^INSERT/.test(sql)) {
      rows.set(key, (rows.get(key) || 0) + 1);
      return [{ affectedRows: rows.get(key) === 1 ? 1 : 2 }];
    }
    if (/^SELECT/.test(sql)) return [[{ hits: rows.get(key) }]];
    for (const k of rows.keys()) if (k.split('|')[0] < args[0]) rows.delete(k);
    return [{}];
  },
};
function device(ip) {
  let cookie = '';
  return (now) =>
    limit.useSearch(
      pool,
      { headers: { cookie, 'x-real-ip': ip } },
      { append: (name, value) => (cookie = 'other=1; ' + value.split(';')[0]) },
      now
    );
}
(async () => {
  const day1 = new Date('2026-12-24T10:00:00Z');
  const a = device('1.1.1.1');
  assert.deepEqual([await a(day1), await a(day1), await a(day1), await a(day1)], [2, 1, 0, null]);
  assert.equal(await device('1.1.1.1')(day1), 2); // another customer on the same network
  assert.equal(limit.indiaDay(new Date('2026-12-24T18:29:00Z')), '2026-12-24');
  assert.equal(await a(new Date('2026-12-24T18:31:00Z')), 2); // resets at midnight in India
  assert([...rows.keys()].every((k) => k.startsWith('2026-12-25'))); // old counters removed
  let blocked = false;
  for (let i = 0; i < limit.NETWORK_LIMIT + 1; i++)
    blocked = (await device('9.9.9.9')(day1)) === null;
  assert(blocked); // clearing cookies does not give unlimited searches
  assert([...rows.keys()].every((k) => !k.includes('1.1.1.1') && !k.includes('9.9.9.9')));
  console.log('Track page daily limit, reset, cleanup and network cap passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
