// S1 验收：数据库结构与健康检查
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { freshDb, mockReq, mockRes, root, TABLES } from './helpers.mjs';
import { setDb, resetDb } from '../api/_lib/db.js';
import health from '../api/health.js';

const db = await freshDb();
setDb({ kind: 'pglite', query: (t, p) => db.query(t, p) });

test('S1-1 /api/health 返回 200、ok、数据库 up、schema ready', async () => {
  const res = mockRes();
  await health(mockReq({ method: 'GET', url: '/api/health' }), res);
  assert.equal(res.status, 200);
  const b = res.json;
  assert.equal(b.ok, true);
  assert.equal(b.name, 'lifetree');
  assert.equal(b.db, 'up');
  assert.equal(b.schema, 'ready');
  assert.ok(typeof b.time === 'string' && b.time.includes('T'));
});

test('S1-2 七张业务表都已建立，列与类型符合方案', async () => {
  const r = await db.query(
    "select table_name from information_schema.tables where table_schema='public' order by table_name"
  );
  const names = r.rows.map((x) => x.table_name);
  for (const t of TABLES) assert.ok(names.includes(t), '缺少表 ' + t);

  const cols = await db.query(
    "select column_name, data_type from information_schema.columns where table_name='records'"
  );
  const map = Object.fromEntries(cols.rows.map((c) => [c.column_name, c.data_type]));
  assert.equal(map.enc, 'bytea', '记录正文必须是密文列');
  assert.equal(map.ts, 'bigint', '时间戳必须是明文 bigint');
  assert.ok('cx' in map && 'cy' in map && 'cr' in map && 'cs' in map, '卡片布局字段缺失');

  const prof = await db.query(
    "select column_name from information_schema.columns where table_name='profiles'"
  );
  const pn = prof.rows.map((c) => c.column_name);
  for (const c of ['key_blob', 'kdf_salt', 'recovery_blob', 'escrow_on']) {
    assert.ok(pn.includes(c), 'profiles 缺少 ' + c);
  }
});

test('S1-3 结构与策略可重复执行（幂等），不会报错', async () => {
  const schema = fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8');
  const rls = fs.readFileSync(path.join(root, 'db', 'rls.sql'), 'utf8');
  await db.exec(schema);
  await db.exec(schema);
  await db.exec(rls);
  await db.exec(rls);
  const r = await db.query("select count(*)::int n from information_schema.tables where table_schema='public'");
  assert.ok(r.rows[0].n >= TABLES.length);
});

test('S1-4 六张用户数据表都开了 RLS 策略，且条件绑定 app_uid()', async () => {
  const r = await db.query(
    "select tablename, policyname, qual from pg_policies where schemaname='public'"
  );
  const byTable = {};
  for (const row of r.rows) (byTable[row.tablename] ||= []).push(row);
  for (const t of ['profiles', 'states', 'records', 'diaries', 'decos', 'trash']) {
    assert.ok(byTable[t] && byTable[t].length > 0, t + ' 没有 RLS 策略');
    const qual = byTable[t].map((x) => x.qual || '').join(' ');
    assert.ok(qual.includes('app_uid'), t + ' 的策略没绑定 app_uid(): ' + qual);
  }
  // 限流表对登录用户一律关闭
  const la = byTable.login_attempts || [];
  assert.ok(la.length > 0 && la.every((x) => (x.qual || '').includes('false')), '限流表策略应为拒绝');
});

test('S1-5 数据库没配置时 /api/health 返回 503，不谎报健康', async () => {
  resetDb();
  const keep = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const res = mockRes();
    await health(mockReq({ method: 'GET', url: '/api/health' }), res);
    assert.equal(res.status, 503);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error.code, 'db_down');
  } finally {
    if (keep !== undefined) process.env.DATABASE_URL = keep;
    setDb({ kind: 'pglite', query: (t, p) => db.query(t, p) });
  }
});

test('S1-6 非法方法与跨域预检', async () => {
  const res = mockRes();
  await health(mockReq({ method: 'POST', url: '/api/health' }), res);
  assert.equal(res.status, 405);
  assert.equal(res.json.error.code, 'method_not_allowed');

  const res2 = mockRes();
  await health(mockReq({ method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:8787' } }), res2);
  assert.equal(res2.status, 204);
  assert.equal(res2.headers['access-control-allow-origin'], 'http://127.0.0.1:8787');
});

test('S1-7 内容安全：响应头禁止嗅探与缓存', async () => {
  const res = mockRes();
  await health(mockReq({ method: 'GET' }), res);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.ok(String(res.headers['content-type']).includes('application/json'));
});
