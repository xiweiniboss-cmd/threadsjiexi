import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { unstable_readConfig } from 'wrangler';
import { Miniflare } from 'miniflare';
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
    run() {
      return { success: true, results: db.prepare(sql).all(...params) };
    },
  });
  return {
    prepare(sql) { return wrap(sql); },
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const results = [];
        // D1 batches cannot interleave individual statements.
        for (const s of stmts) results.push(s.run());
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

  const r1 = await quota.reserve('client-a');
  assert.ok(r1.token);

  // Cooldown active immediately after reserve
  const r2 = await quota.reserve('client-a');
  assert.match(r2.error, /请在 \d+ 秒后再试/);

  // Release unspent refunds site counter and removes hold
  await quota.release('client-a', r1.token);
  assert.equal((await quota.status('client-a')).remaining, 30);

  // Advance 61s and complete a parse
  t.mock.timers.tick(61000);
  const r3 = await quota.reserve('client-a');
  assert.ok(r3.token);
  const done = await quota.success('client-a', r3.token);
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

test('independent quota clients on Miniflare D1 share the last site slot', async t => {
  const mf = new Miniflare({
    modules: true, script: 'export default {fetch() { return new Response(); }}',
    compatibilityDate: '2026-03-01', d1Databases: ['PARSE_DB'],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('PARSE_DB');
  const quotas = [0, 1].map(() => createD1Quota(db, { DAILY_SITE_LIMIT: '1' }));
  await quotas[0].status('initial');
  const slots = await Promise.all(Array.from({ length: 12 }, (_, i) => quotas[i % 2].reserve('client-' + i)));
  assert.equal(slots.filter(s => s.token).length, 1);
  assert.equal(slots.filter(s => s.error?.includes('本站今日额度')).length, 11);
  const i = slots.findIndex(s => s.token);
  const done = await Promise.allSettled(quotas.map(q => q.success('client-' + i, slots[i].token)));
  assert.equal(done.filter(s => s.status === 'fulfilled').length, 1);
  assert.equal((await quotas[1].status('test')).total, 1);
});

test('the same client cannot reserve twice in the cooldown or settle a hold twice', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-02T12:00:00+08:00') });
  const quota = createD1Quota(createMockD1(), { DAILY_SITE_LIMIT: '20' });
  const slots = await Promise.all(Array.from({ length: 8 }, () => quota.reserve('one')));
  assert.equal(slots.filter(s => s.token).length, 1);
  assert.equal(slots.filter(s => s.error?.includes('60 秒')).length, 7);
  const { token } = slots.find(s => s.token);
  await assert.rejects(quota.success('other', token), /Invalid or settled/);
  const settled = await Promise.allSettled([quota.success('one', token), quota.success('one', token)]);
  assert.equal(settled.filter(s => s.status === 'fulfilled').length, 1);
  assert.deepEqual(await quota.status('one'), { remaining: 29, total: 1 });
});

test('concurrent refunds are idempotent and do not refund another client', async () => {
  const quota = createD1Quota(createMockD1(), { DAILY_SITE_LIMIT: '2' });
  const { token } = await quota.reserve('one');
  const other = await quota.reserve('other');
  await quota.release('other', token);
  await Promise.all([quota.release('one', token), quota.release('one', token)]);
  assert.ok((await quota.reserve('three')).token);
  assert.match((await quota.reserve('four')).error, /本站今日额度/);
  assert.equal((await quota.success('other', other.token)).total, 1);
  await assert.rejects(quota.success('one', token), /Invalid or settled/);
});

test('late completion and late refund leave the next Beijing day intact', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T23:59:59+08:00') });
  const quota = createD1Quota(createMockD1(), { DAILY_SITE_LIMIT: '2' });
  assert.equal((await quota.status('a')).unlimited, true);
  const a = await quota.reserve('a'), b = await quota.reserve('b');
  t.mock.timers.tick(1000);
  assert.match((await quota.reserve('a')).error, /59 秒/);
  t.mock.timers.tick(59000);
  const next = await quota.reserve('a');
  assert.ok(next.token);
  assert.ok((await quota.reserve('b')).token);
  await quota.release('b', b.token);
  assert.match((await quota.reserve('c')).error, /本站今日额度/);
  await quota.success('a', a.token);
  assert.deepEqual(await quota.status('a'), { remaining: 29, total: 1 });
  await quota.success('a', next.token);
  assert.deepEqual(await quota.status('a'), { remaining: 29, total: 2 });
});

test('only the last free slot can be held and a failed parse does not count', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-02T00:00:00+08:00') });
  const quota = createD1Quota(createMockD1(), { DAILY_SITE_LIMIT: '500' });
  for (let i = 0; i < 29; i++) {
    const { token } = await quota.reserve('a');
    await quota.success('a', token);
    t.mock.timers.tick(60000);
  }
  const last = await quota.reserve('a');
  t.mock.timers.tick(60000);
  assert.match((await quota.reserve('a')).error, /处理中/);
  await quota.release('a', last.token);
  assert.deepEqual(await quota.status('a'), { remaining: 1, total: 29 });
  const retry = await quota.reserve('a');
  await quota.success('a', retry.token);
  assert.match((await quota.reserve('a')).error, /今日解析次数/);
});


test('an unconfigured quota cannot advertise readiness or accept reservations', async () => {
  const request = new Request('https://site.test/api/status', { headers: { 'CF-Connecting-IP': '192.0.2.3' } });
  const env = { THREADS_FILE_SECRET: 'test', TURNSTILE_SITE_KEY: 'test', TURNSTILE_SECRET_KEY: 'test' };
  const missing = await onRequest({ request, env });
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).ready, false);
  env.PARSE_DB = createMockD1();
  for (const cap of ['0', '1.5', '-1', '']) {
    env.DAILY_SITE_LIMIT = cap;
    const status = await onRequest({ request, env });
    assert.equal((await status.json()).ready, false);
    assert.ok((await createD1Quota(env.PARSE_DB, env).reserve('test')).error);
  }
});
