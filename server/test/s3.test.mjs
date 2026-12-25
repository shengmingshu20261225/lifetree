// S3 验收：同步接口（增量拉取 / 批量提交 / 冲突 LWW / 用户隔离 / 密钥材料）
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, mockReq, mockRes } from './helpers.mjs';
import { setDb } from '../api/_lib/db.js';

process.env.JWT_SECRET = 'test-secret-please-change-0123456789';
process.env.ALLOW_DEV_RESET = '1';

const db = await freshDb();
setDb({ kind: 'pglite', query: (t, p) => db.query(t, p) });

const register = (await import('../api/auth/register.js')).default;
const bootstrap = (await import('../api/auth/bootstrap.js')).default;
const sync = (await import('../api/sync.js')).default;
const keys = (await import('../api/keys.js')).default;
const rotate = (await import('../api/keys/rotate.js')).default;

const b64 = (n, byte = 7) => Buffer.alloc(n, byte).toString('base64');
const PW = 'goodpass123';
const uniq = () => 's3' + Math.random().toString(36).slice(2, 10) + '@test.local';

async function call(handler, { method = 'POST', body, token, ip = '10.1.0.1', url } = {}) {
  const res = mockRes();
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  await handler(mockReq({ method, body, headers, ip, url }), res);
  return res;
}

async function newUser(ip = '10.1.1.1') {
  const r = await call(register, { body: { email: uniq(), password: PW }, ip });
  assert.equal(r.status, 200);
  return { token: r.json.token, id: r.json.user.id, email: r.json.user.email };
}

const encOf = (s) => Buffer.from(s, 'utf8').toString('base64');

test('S3-0 未登录访问同步与密钥接口都是 401', async () => {
  assert.equal((await call(sync, { method: 'GET', url: '/api/sync' })).status, 401);
  assert.equal((await call(sync, { method: 'POST', body: {} })).status, 401);
  assert.equal((await call(keys, { method: 'GET' })).status, 401);
});

test('S3-1 提交记录后能原样拉回：密文往返一致，坐标不丢', async () => {
  const u = await newUser('10.1.2.1');
  const now = Date.now();
  const body = {
    records: [
      { id: 'r1', ts: now, enc: encOf('今天有点累'), cx: 0.25, cy: 0.5, cr: 12, cs: 1, updated_at: now },
      { id: 'r2', ts: now + 1, enc: encOf('睡得很好'), cx: null, cy: null, cr: null, cs: null, updated_at: now }
    ]
  };
  const w = await call(sync, { body, token: u.token });
  assert.equal(w.status, 200);
  assert.equal(w.json.applied.records, 2);
  assert.equal(w.json.conflicts.length, 0);

  const r = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.records.length, 2);
  const r1 = r.json.records.find((x) => x.id === 'r1');
  assert.equal(Buffer.from(r1.enc, 'base64').toString('utf8'), '今天有点累', '密文往返后明文不还原');
  assert.equal(r1.cx, 0.25);
  assert.equal(r1.cr, 12);

  const raw = await db.query('select user_id, octet_length(enc) as n from records where id = $1', ['r1']);
  assert.equal(raw.rows[0].user_id, u.id, '写入归属不是本用户');
  assert.ok(raw.rows[0].n > 0, 'enc 落库为空');
});

test('S3-2 增量拉取：since 之后新增的才回来', async () => {
  const u = await newUser('10.1.3.1');
  const t0 = Date.now();
  await call(sync, { body: { records: [{ id: 'a', ts: t0, enc: encOf('早'), updated_at: t0 }] }, token: u.token });
  const mid = Date.now() + 5;
  await new Promise((r) => setTimeout(r, 20));
  await call(sync, { body: { records: [{ id: 'b', ts: t0 + 1, enc: encOf('晚'), updated_at: Date.now() + 1000 }] }, token: u.token });

  const all = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  assert.equal(all.json.records.length, 2, '全量应两条');

  const inc = await call(sync, { method: 'GET', url: '/api/sync?since=' + (mid + 500), token: u.token });
  assert.equal(inc.json.records.length, 1, '增量只应回一条');
  assert.equal(inc.json.records[0].id, 'b');
});

test('S3-3 用户隔离：另一个账号拉不到别人的数据', async () => {
  const a = await newUser('10.1.4.1');
  const b = await newUser('10.1.4.2');
  const now = Date.now();
  await call(sync, { body: { records: [{ id: 'secret', ts: now, enc: encOf('A 的私密'), updated_at: now }] }, token: a.token });

  const rb = await call(sync, { method: 'GET', url: '/api/sync', token: b.token });
  assert.equal(rb.status, 200);
  assert.equal(rb.json.records.length, 0, 'B 看到了 A 的记录');

  // B 用同一个 id 写入，也不能覆盖 A 的行
  await call(sync, { body: { records: [{ id: 'secret', ts: now, enc: encOf('B 的假货'), updated_at: now + 10000 }] }, token: b.token });
  const rows = await db.query('select user_id from records where id = $1', ['secret']);
  assert.equal(rows.rows.length, 2, '同 id 不同用户应各自成行');
  const aRow = await db.query('select enc from records where id = $1 and user_id = $2', ['secret', a.id]);
  assert.equal(Buffer.from(aRow.rows[0].enc).toString('utf8'), 'A 的私密', 'A 的数据被 B 覆盖了');
});

test('S3-4 冲突：旧时间戳的提交不覆盖服务端，回报 conflicts', async () => {
  const u = await newUser('10.1.5.1');
  const t1 = Date.now();
  await call(sync, { body: { records: [{ id: 'c1', ts: t1, enc: encOf('新版本'), updated_at: t1 }] }, token: u.token });

  const stale = await call(sync, {
    body: { records: [{ id: 'c1', ts: t1, enc: encOf('旧版本'), updated_at: t1 - 5000 }] },
    token: u.token
  });
  assert.equal(stale.status, 200);
  assert.equal(stale.json.applied.records, 0);
  assert.equal(stale.json.conflicts.length, 1);
  assert.equal(stale.json.conflicts[0].table, 'records');
  assert.equal(stale.json.conflicts[0].winner, 'server');

  const r = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  assert.equal(Buffer.from(r.json.records[0].enc, 'base64').toString('utf8'), '新版本', '旧提交把新版本冲掉了');
});

test('S3-5 批量上限与坏数据：51 条记录 413、坏密文 400', async () => {
  const u = await newUser('10.1.6.1');
  const many = Array.from({ length: 51 }, (_, i) => ({ id: 'm' + i, ts: Date.now(), enc: encOf('x'), updated_at: Date.now() }));
  const too = await call(sync, { body: { records: many }, token: u.token });
  assert.equal(too.status, 413);
  assert.equal(too.json.error.code, 'too_many_items');

  const bad = await call(sync, { body: { records: [{ id: 'bad', ts: Date.now(), enc: '不是base64', updated_at: Date.now() }] }, token: u.token });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'bad_record');

  const noId = await call(sync, { body: { records: [{ ts: Date.now(), enc: encOf('x') }] }, token: u.token });
  assert.equal(noId.status, 400);
});

test('S3-6 日记 / 装扮 / 回收站 / 状态都能同步，state 也走 LWW', async () => {
  const u = await newUser('10.1.7.1');
  const now = Date.now();
  const body = {
    diaries: [{ id: 'd1', ts: now, state: 'buried', enc: encOf('埋起来的话'), lx: 0.3, ly: 0.7, updated_at: now }],
    decos: [{ id: 'k1', type: 'butterfly', x: 0.4, y: 0.6, s: 1.2, r: 45, updated_at: now }],
    trash: [{ id: 't1', kind: 'diary', from_table: 'diaries', deleted_at: now - 1000, moved_at: now, data_enc: encOf('删掉的日记'), updated_at: now }],
    state: { points: 88, scene: 'sunset', sound: false, deco_log: { date: '2026-12-25', pts: 6 }, sync_on: true, updated_at: now }
  };
  const w = await call(sync, { body, token: u.token });
  assert.equal(w.status, 200, JSON.stringify(w.json));
  assert.deepEqual(w.json.applied, { records: 0, diaries: 1, decos: 1, trash: 1, state: 1 });

  const r = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  assert.equal(r.json.diaries[0].state, 'buried');
  assert.equal(r.json.diaries[0].lx, 0.3);
  assert.equal(r.json.decos[0].r, 45, '旋转角没存住');
  assert.equal(r.json.trash[0].kind, 'diary');
  assert.equal(Buffer.from(r.json.trash[0].data_enc, 'base64').toString('utf8'), '删掉的日记');
  assert.equal(r.json.state.points, 88);
  assert.equal(r.json.state.scene, 'sunset');
  assert.equal(r.json.state.sound, false);

  // 更旧的 state 不覆盖
  const old = await call(sync, { body: { state: { points: 5, scene: 'day', updated_at: now - 60000 } }, token: u.token });
  assert.equal(old.json.applied.state, 0);
  const r2 = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  assert.equal(r2.json.state.points, 88, '旧 state 覆盖了新 state');
});

test('S3-7 密钥材料：GET 返回包裹体；rotate 换包裹且旧包裹对不上时 409', async () => {
  const u = await newUser('10.1.8.1');
  const KEY = {
    kdf_salt: b64(16, 1), kdf_params: { m: 65536, t: 3, p: 1, alg: 'argon2id' },
    key_blob: b64(60, 2), recovery_salt: b64(16, 3), recovery_blob: b64(60, 4)
  };
  const boot = await call(bootstrap, { body: KEY, token: u.token });
  assert.equal(boot.status, 200);

  const k = await call(keys, { method: 'GET', token: u.token });
  assert.equal(k.status, 200);
  assert.equal(k.json.key_blob, KEY.key_blob);
  assert.equal(k.json.recovery_blob, KEY.recovery_blob);
  assert.equal(k.json.escrow_on, false);

  const next = b64(60, 9);
  const rot = await call(rotate, { body: { key_blob: next, old_key_blob: KEY.key_blob }, token: u.token });
  assert.equal(rot.status, 200, JSON.stringify(rot.json));
  const k2 = await call(keys, { method: 'GET', token: u.token });
  assert.equal(k2.json.key_blob, next, '换包裹没生效');

  const again = await call(rotate, { body: { key_blob: b64(60, 8), old_key_blob: KEY.key_blob }, token: u.token });
  assert.equal(again.status, 409, '用过期包裹体也能改，会把账号锁死');
  assert.equal(again.json.error.code, 'key_changed');
});
