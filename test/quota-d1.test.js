import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { unstable_readConfig } from 'wrangler';
import { DatabaseSync } from 'node:sqlite';
import { createD1Quota } from '../src/quota-d1.js';
import { onRequest } from '../functions/api/[[path]].js';

function createMockD1() {
  const db = new DatabaseSync(':memory:');
  const wrap = (sql, params = []) => ({
    bind(...args) { return wrap(sql, args); },
    async first() {
      return db.prepare(sql).get(...params) ?? null;
    },
    async run() {
      db.prepare(sql).run(...params);
      return { success: true };
    },
  });
  return {
    prepare(sql) { return wrap(sql); },
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const s of stmts) results.push(await s.run());
        db.exec('COMMIT');
        return results;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('createD1Quota: status, reserve, release, success and cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00+08:00') });
  const db = createMockD1();
  const quota = createD1Quota(db, { DAILY_SITE_LIMIT: '500' });

  const s0 = await quota.status('client-a');
  assert.deepEqual(s0, { remaining: 30, total: 0 });

  const r1 = await quota.reserve('client-a', false);
  assert.ok(r1.token);

  // Cooldown active immediately after reserve
  const r2 = await quota.reserve('client-a', false);
  assert.match(r2.error, /请在 \d+ 秒后再试/);

  // Release unspent refunds site counter and removes hold
  await quota.release('client-a', r1.token, true);
  assert.equal((await quota.status('client-a')).remaining, 30);

  // Advance 61s and complete a parse
  t.mock.timers.tick(61000);
  const r3 = await quota.reserve('client-a', false);
  assert.ok(r3.token);
  const done = await quota.success('client-a', r3.token, [], false);
  assert.equal(done.remaining, 29);
  assert.equal(done.total, 1);
});

test('Pages Function onRequest routes /api/status, /api/turnstile-key, and /api/parse fail-closed', async () => {
  const db = createMockD1();
  // The deployment must carry the public widget ID for the UI to become ready.
  const { vars } = unstable_readConfig({ config: fileURLToPath(new URL('../wrangler.toml', import.meta.url)) });
  const env = {
    PARSE_DB: db,
    DAILY_SITE_LIMIT: '500',
    TURNSTILE_SITE_KEY: vars.TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET_KEY: 'test-secret',
    THREADS_FILE_SECRET: 'test-file-secret',
  };
  const ctx = (url, init) => ({
    request: new Request(url, init),
    env,
    waitUntil() {},
    passThroughOnException() {},
  });

  const keyRes = await onRequest(ctx('https://threadsjiexi.pages.dev/api/turnstile-key'));
  assert.equal(keyRes.status, 200);
  assert.deepEqual(await keyRes.json(), { ok: true, siteKey: '0x4AAAAAAHH507rFjKmu5uQ6' });

  const statusRes = await onRequest(ctx('https://threadsjiexi.pages.dev/api/status', {
    headers: { 'CF-Connecting-IP': '1.2.3.4' },
  }));
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ready, true);
  assert.equal(statusJson.siteKey, '0x4AAAAAAHH507rFjKmu5uQ6');

  const parseRes = await onRequest(ctx('https://threadsjiexi.pages.dev/api/parse', {
    method: 'POST',
    headers: {
      'CF-Connecting-IP': '1.2.3.4',
      'Origin': 'https://threadsjiexi.pages.dev',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url: 'https://www.threads.com/@mosseri/post/DDupwppSjcp' }),
  }));
  assert.equal(parseRes.status, 403);
  assert.deepEqual(await parseRes.json(), { error: '请先完成人机验证。' });
});
