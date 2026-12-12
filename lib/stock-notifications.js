const normalizeCode = (value) => String(value ?? '').trim().toUpperCase();

function newCodes(previous, next) {
  if (!previous) return [];
  const old = new Set(previous.items.map((row) => normalizeCode(row.code)));
  return [...new Set(next.items.filter((row) => Number(row.available) > 0)
    .map((row) => normalizeCode(row.code)).filter((code) => code && !old.has(code)))];
}

async function setup(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_stock_subscriptions (
    phone VARCHAR(20) NOT NULL, code VARCHAR(100) NOT NULL, PRIMARY KEY (phone, code)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_stock_outbox (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, stock_version CHAR(36) NOT NULL,
    phone VARCHAR(20) NOT NULL, code VARCHAR(100) NOT NULL,
    UNIQUE KEY stock_recipient (stock_version, phone, code), KEY recipient_code (phone, code)
  )`);
}

async function subscription(pool, phone, code, cancel) {
  code = normalizeCode(code);
  if (!cancel) {
    await pool.query('INSERT IGNORE INTO whatsapp_stock_subscriptions (phone, code) VALUES (?, ?)', [phone, code]);
    return;
  }
  await pool.query('DELETE FROM whatsapp_stock_subscriptions WHERE phone=? AND code=?', [phone, code]);
  await pool.query('DELETE FROM whatsapp_stock_outbox WHERE phone=? AND code=?', [phone, code]);
}

async function enqueue(connection, previous, next) {
  const codes = newCodes(previous, next);
  if (!codes.length) return;
  await connection.query(
    `INSERT IGNORE INTO whatsapp_stock_outbox (stock_version, phone, code)
     SELECT ?, phone, code FROM whatsapp_stock_subscriptions WHERE code IN (?)`,
    [next.version, codes]
  );
}

async function deliver(pool) {
  const { WHATSAPP_STOCK_ALERT_TEMPLATE: template, WHATSAPP_ACCESS_TOKEN: token,
    WHATSAPP_PHONE_NUMBER_ID: phoneId, WHATSAPP_GRAPH_API_VERSION: version = 'v25.0',
    WHATSAPP_STOCK_ALERT_LANGUAGE: language = 'en_US' } = process.env;
  if (!template || !token || !phoneId) return;
  const connection = await pool.getConnection();
  try {
    const [[lock]] = await connection.query("SELECT GET_LOCK('radhika_whatsapp_stock_outbox', 0) AS acquired");
    if (!lock.acquired) return;
    try {
      const [rows] = await connection.query(
        `SELECT o.id, o.phone, o.code FROM whatsapp_stock_outbox o
         JOIN whatsapp_stock_subscriptions s ON s.phone=o.phone AND s.code=o.code
         ORDER BY o.id`
      );
      for (let offset = 0; offset < rows.length; offset += 10) {
        await Promise.all(rows.slice(offset, offset + 10).map(async ({ id, phone, code }) => {
          try {
            const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(5000),
              body: JSON.stringify({
                messaging_product: 'whatsapp', to: phone, type: 'template',
                template: { name: template, language: { code: language }, components: [
                  { type: 'body', parameters: [{ type: 'text', text: code }] }
                ] }
              })
            });
            if (!response.ok) {
              console.warn('[stock-alert] WhatsApp rejected notification', response.status);
              return;
            }
            await connection.query('DELETE FROM whatsapp_stock_outbox WHERE id=?', [id]);
          } catch (error) {
            console.warn('[stock-alert] notification pending retry', error.code || error.name);
          }
        }));
      }
    } finally {
      await connection.query("SELECT RELEASE_LOCK('radhika_whatsapp_stock_outbox')");
    }
  } finally {
    connection.release();
  }
}

module.exports = { setup, subscription, enqueue, deliver, newCodes };
