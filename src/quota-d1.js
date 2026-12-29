const day = t => Math.floor((t + 8 * 3600000) / 86400000);
const LIMIT = 30;

export function christmasUnlimited(d) {
  return d >= day(Date.parse('2026-12-25T00:00:00+08:00')) &&
         d < day(Date.parse('2027-01-02T00:00:00+08:00'));
}

const schemaReady = new WeakMap();

async function ensureSchema(db) {
  let job = schemaReady.get(db);
  if (!job) {
    job = db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS threads_quota_counters(id TEXT PRIMARY KEY, d INTEGER NOT NULL, n INTEGER NOT NULL, last INTEGER NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS threads_quota_holds(token TEXT PRIMARY KEY, ip TEXT NOT NULL, d INTEGER NOT NULL)'),
      db.prepare('CREATE INDEX IF NOT EXISTS threads_quota_holds_day_ip ON threads_quota_holds(d, ip)'),
    ]).catch(err => {
      schemaReady.delete(db);
      throw err;
    });
    schemaReady.set(db, job);
  }
  await job;
}

export function createD1Quota(db, env) {
  async function getCounter(id, d) {
    const row = await db.prepare('SELECT d, n, last FROM threads_quota_counters WHERE id = ?').bind(id).first();
    return { n: row?.d === d ? row.n : 0, last: row?.last || 0 };
  }

  async function getPending(ip, d) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM threads_quota_holds WHERE d = ? AND ip = ?').bind(d, ip).first();
    return Number(row?.n || 0);
  }

  async function status(ip) {
    await ensureSchema(db);
    const d = day(Date.now());
    const [user, total, pending] = await Promise.all([
      getCounter(ip, d),
      getCounter('total', 0),
      getPending(ip, d),
    ]);
    const available = LIMIT - user.n - pending;
    return {
      ...(christmasUnlimited(d) ? { unlimited: true } : {}),
      remaining: Math.max(0, available),
      total: total.n,
    };
  }

  async function reserve(ip, refresh = false) {
    await ensureSchema(db);
    const now = Date.now(), d = day(now);
    const [site, user, pending] = await Promise.all([
      getCounter('site', d),
      getCounter(ip, d),
      getPending(ip, d),
    ]);
    const cap = Number(env.DAILY_SITE_LIMIT);
    if (!Number.isSafeInteger(cap) || site.n >= cap) return { error: '本站今日额度已用完，请明天再来。' };
    if (!refresh && !christmasUnlimited(d) && user.n >= LIMIT) return { error: '今日解析次数已用完，请明天再来。' };
    const wait = Math.ceil((user.last + 60000 - now) / 1000);
    if (!refresh && wait > 0) return { error: '请在 ' + wait + ' 秒后再试。' };
    if (!refresh && !christmasUnlimited(d) && user.n + pending >= LIMIT) return { error: '解析处理中，请稍后再试。' };

    const token = crypto.randomUUID();
    await db.batch([
      db.prepare('INSERT INTO threads_quota_holds(token, ip, d) VALUES(?, ?, ?)').bind(token, ip, d),
      db.prepare('INSERT OR REPLACE INTO threads_quota_counters(id, d, n, last) VALUES(?, ?, ?, ?)').bind('site', d, site.n + 1, now),
      db.prepare('INSERT OR REPLACE INTO threads_quota_counters(id, d, n, last) VALUES(?, ?, ?, ?)').bind(ip, d, user.n, refresh ? user.last : now),
      db.prepare('DELETE FROM threads_quota_holds WHERE d < ?').bind(d - 1),
      db.prepare("DELETE FROM threads_quota_counters WHERE id != 'total' AND d < ?").bind(d - 1),
    ]);
    return { token };
  }

  async function release(ip, token, unspent = false) {
    await ensureSchema(db);
    const hold = await db.prepare('SELECT d FROM threads_quota_holds WHERE token = ? AND ip = ?').bind(token, ip).first();
    if (!hold) return;
    const stmts = [
      db.prepare('DELETE FROM threads_quota_holds WHERE token = ? AND ip = ?').bind(token, ip),
    ];
    if (unspent) {
      stmts.push(
        db.prepare("UPDATE threads_quota_counters SET n = n - 1 WHERE id = 'site' AND d = ? AND n > 0").bind(hold.d)
      );
    }
    await db.batch(stmts);
  }

  async function success(ip, token, items = [], refresh = false) {
    await ensureSchema(db);
    const minDay = day(Date.now()) - 1;
    const hold = await db.prepare('SELECT d FROM threads_quota_holds WHERE token = ? AND ip = ? AND d >= ?')
      .bind(token, ip, minDay).first();
    if (!hold) throw new Error('Invalid or settled reservation');

    const stmts = [
      db.prepare('DELETE FROM threads_quota_holds WHERE token = ? AND ip = ?').bind(token, ip),
    ];
    if (!refresh) {
      stmts.push(
        db.prepare('UPDATE threads_quota_counters SET n = n + 1 WHERE id = ? AND d = ?').bind(ip, hold.d),
        db.prepare("INSERT INTO threads_quota_counters(id, d, n, last) VALUES('total', 0, 1, 0) ON CONFLICT(id) DO UPDATE SET n = n + 1")
      );
    }
    await db.batch(stmts);
    return { items, ...(await status(ip)) };
  }

  return { status, reserve, release, success };
}
