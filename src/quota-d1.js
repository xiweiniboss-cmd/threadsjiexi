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

// A single statement sees a consistent view of settled and pending work.
// The day is the Beijing day at admission, including when a result arrives late.
const usage = `SELECT
  COALESCE((SELECT n FROM threads_quota_counters WHERE id=?1 AND d=?2),0) AS used,
  (SELECT COUNT(*) FROM threads_quota_holds WHERE ip=?1 AND d=?2) AS pending,
  COALESCE((SELECT last FROM threads_quota_counters WHERE id=?1),0) AS last,
  COALESCE((SELECT n FROM threads_quota_counters WHERE id='site' AND d=?2),0) AS site,
  COALESCE((SELECT n FROM threads_quota_counters WHERE id='total' AND d=0),0) AS total`;

function summary(d, { used, pending, total }) {
  return {
    ...(christmasUnlimited(d) ? { unlimited: true } : {}),
    remaining: Math.max(0, LIMIT - used - pending),
    total,
  };
}

export function createD1Quota(db, env) {
  const cap = Number(env.DAILY_SITE_LIMIT);
  const configured = Number.isSafeInteger(cap) && cap > 0;
  const read = (ip, d) => db.prepare(usage).bind(ip, d);
  async function status(ip) {
    await ensureSchema(db);
    const d = day(Date.now());
    return summary(d, await read(ip, d).first());
  }

  async function reserve(ip) {
    const full = { error: '本站今日额度已用完，请明天再来。' };
    if (!configured) return full;
    await ensureSchema(db);
    const now = Date.now(), d = day(now);
    const limit = christmasUnlimited(d) ? Number.MAX_SAFE_INTEGER : LIMIT;
    const token = crypto.randomUUID();
    // D1 executes this batch as a transaction. Only the winning INSERT creates
    // a token, so rejected requests cannot change counters or extend cooldowns.
    // A delayed request must never replace a counter already on a newer day.
    const [admission] = await db.batch([
      db.prepare(`INSERT INTO threads_quota_holds(token,ip,d)
        SELECT ?3,?1,?2 FROM (` + usage + `)
        WHERE site < ?4 AND last <= ?5 AND used + pending < ?6
          AND NOT EXISTS (SELECT 1 FROM threads_quota_counters WHERE id IN ('site',?1) AND d > ?2)
        RETURNING token`).bind(ip, d, token, cap, now - 60000, limit),
      db.prepare(`INSERT INTO threads_quota_counters(id,d,n,last)
        SELECT 'site',d,1,?1 FROM threads_quota_holds WHERE token=?2
        ON CONFLICT(id) DO UPDATE SET
          n=CASE WHEN d=excluded.d THEN n+1 ELSE 1 END, d=excluded.d, last=excluded.last`).bind(now, token),
      db.prepare(`INSERT INTO threads_quota_counters(id,d,n,last)
        SELECT ip,d,0,?1 FROM threads_quota_holds WHERE token=?2
        ON CONFLICT(id) DO UPDATE SET
          n=CASE WHEN d=excluded.d THEN n ELSE 0 END, d=excluded.d, last=excluded.last`).bind(now, token),
      db.prepare('DELETE FROM threads_quota_holds WHERE d < ?').bind(d - 1),
      db.prepare("DELETE FROM threads_quota_counters WHERE id != 'total' AND d < ?").bind(d - 1),
    ]);
    if (admission.results[0]?.token === token) return { token };

    // This read is only for a helpful denial message. It cannot grant a slot.
    const state = await read(ip, d).first();
    if (state.site >= cap) return full;
    if (state.used >= limit) return { error: '今日解析次数已用完，请明天再来。' };
    const wait = Math.ceil((state.last + 60000 - now) / 1000);
    if (wait > 0) return { error: '请在 ' + wait + ' 秒后再试。' };
    return { error: '解析处理中，请稍后再试。' };
  }

  async function release(ip, token) {
    await ensureSchema(db);
    // Only an existing hold for this client and day may refund the site.
    await db.batch([
      db.prepare(`UPDATE threads_quota_counters SET n=n-1
        WHERE id='site' AND n>0 AND d=(SELECT d FROM threads_quota_holds WHERE token=? AND ip=?)`).bind(token, ip),
      db.prepare('DELETE FROM threads_quota_holds WHERE token=? AND ip=?').bind(token, ip),
    ]);
  }

  async function success(ip, token) {
    await ensureSchema(db);
    const d = day(Date.now());
    // Check token ownership inside the same transaction as both increments.
    // Yesterday's completion still counts towards the lifetime total.
    const hold = 'SELECT d FROM threads_quota_holds WHERE token=?1 AND ip=?2 AND d>=?3';
    const guarded = sql => db.prepare(sql).bind(token, ip, d - 1);
    const [, , settled, state] = await db.batch([
      guarded('UPDATE threads_quota_counters SET n=n+1 WHERE id=?2 AND d=(' + hold + ')'),
      guarded(`INSERT INTO threads_quota_counters(id,d,n,last)
        SELECT 'total',0,1,0 WHERE EXISTS (` + hold + `)
        ON CONFLICT(id) DO UPDATE SET n=n+1`),
      guarded('DELETE FROM threads_quota_holds WHERE token=?1 AND ip=?2 AND d>=?3 RETURNING token'),
      read(ip, d),
    ]);
    if (!settled.results.length) throw new Error('Invalid or settled reservation');
    return summary(d, state.results[0]);
  }

  return { configured, status, reserve, release, success };
}
