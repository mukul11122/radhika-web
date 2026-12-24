const crypto = require('crypto');

// Track page only: 3 searches per device per India day.
// The network cap stops someone clearing cookies to search without limit. It is
// much higher because many mobile customers share one network address.
const DAILY_LIMIT = 3;
const NETWORK_LIMIT = 60;
const COOKIE = 'radhika_track';
const MESSAGE =
  'You have used your 3 docket searches for today. Please try again tomorrow, or call +91 75002 72292.';

const indiaDay = (now = new Date()) =>
  new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10);

function deviceId(req, res) {
  const found = String(req.headers.cookie || '').match(
    new RegExp('(?:^|;\\s*)' + COOKIE + '=([0-9a-f-]{36})(?:;|$)')
  );
  if (found) return found[1];
  const id = crypto.randomUUID();
  res.append(
    'Set-Cookie',
    `${COOKIE}=${id}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`
  );
  return id;
}

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 40);

let ready;
function setup(pool) {
  ready ||= pool
    .query(
      'CREATE TABLE IF NOT EXISTS track_search_limits (day_key DATE NOT NULL, user_key CHAR(42) NOT NULL, hits INT NOT NULL DEFAULT 1, PRIMARY KEY (day_key,user_key))'
    )
    .catch((error) => {
      ready = null;
      throw error;
    });
  return ready;
}

async function count(pool, day, key) {
  const [result] = await pool.query(
    'INSERT INTO track_search_limits (day_key,user_key,hits) VALUES (?,?,1) ON DUPLICATE KEY UPDATE hits=hits+1',
    [day, key]
  );
  const [rows] = await pool.query(
    'SELECT hits FROM track_search_limits WHERE day_key=? AND user_key=?',
    [day, key]
  );
  return { hits: Number(rows[0]?.hits || 1), isNew: result.affectedRows === 1 };
}

// Returns how many searches remain today, or null when this one is not allowed.
async function useSearch(pool, req, res, now = new Date()) {
  await setup(pool);
  const day = indiaDay(now);
  const device = await count(pool, day, 'd:' + hash(deviceId(req, res)));
  // Only today's counters are ever needed, so the table stays tiny.
  if (device.isNew) await pool.query('DELETE FROM track_search_limits WHERE day_key<?', [day]);
  if (device.hits > DAILY_LIMIT) return null;
  const address = String(
    req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || ''
  )
    .split(',')[0]
    .trim();
  if (address) {
    const secret = process.env.ADMIN_SECRET || '';
    const network = await count(pool, day, 'n:' + hash(secret + address));
    if (network.hits > NETWORK_LIMIT) return null;
  }
  return DAILY_LIMIT - device.hits;
}

module.exports = { useSearch, indiaDay, DAILY_LIMIT, NETWORK_LIMIT, MESSAGE };
