// S7 验收：回收站到期清理、账号真删
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, mockReq, mockRes } from './helpers.mjs';
import { setDb } from '../api/_lib/db.js';

process.env.JWT_SECRET = 'test-secret-please-change-0123456789';
delete process.env.CRON_SECRET;
delete process.env.NODE_ENV;

const db = await freshDb();
setDb({ kind: 'pglite', query: (t, p) => db.query(t, p) });

const register = (await import('../api/auth/register.js')).default;
const me = (await import('../api/auth/me.js')).default;
const sync = (await import('../api/sync.js')).default;
const cron = (await import('../api/cron/trash.js')).default;
const del = (await import('../api/account/delete.js')).default;

const PW = 'goodpass123';
const uniq = () => 's7' + Math.random().toString(36).slice(2, 10) + '@test.local';
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const DAY = 86400000;

async function call(handler, { method = 'POST', body, token, ip = '10.2.0.1', headers = {} } = {}) {
  const res = mockRes();
  const h = Object.assign({}, headers);
  if (token) h.authorization = 'Bearer ' + token;
  await handler(mockReq({ method, body, headers: h, ip }), res);
  return res;
}

async function newUser(ip = '10.2.1.1') {
  const r = await call(register, { body: { email: uniq(), password: PW }, ip });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { token: r.json.token, id: r.json.user.id };
}

test('S7-1 回收站清理：超过 30 天才删，没到期的一个不动', async () => {
  const u = await newUser('10.2.2.1');
  const now = Date.now();
  const old = now - 40 * DAY;
  const fresh = now - 3 * DAY;

  const w = await call(sync, {
    body: {
      trash: [
        { id: 't-old', kind: 'record', from_table: 'records', deleted_at: old, moved_at: old, data_enc: b64('老的'), updated_at: old },
        { id: 't-new', kind: 'diary', from_table: 'diaries', deleted_at: fresh, moved_at: fresh, data_enc: b64('新的'), updated_at: fresh }
      ]
    },
    token: u.token
  });
  assert.equal(w.status, 200, JSON.stringify(w.json));

  const c = await call(cron, { method: 'GET' });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.removed, 1, '应该只删掉过期那一条: ' + JSON.stringify(c.json));

  const left = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  const ids = left.json.trash.map((t) => t.id);
  assert.deepEqual(ids, ['t-new'], '剩下的条目不对: ' + JSON.stringify(ids));

  const again = await call(cron, { method: 'GET' });
  assert.equal(again.json.removed, 0, '重复跑不该再有东西可删');
});

test('S7-2 加了 CRON_SECRET 之后，没有密钥调用被拒', async () => {
  process.env.CRON_SECRET = 'cron-secret-123';
  try {
    const no = await call(cron, { method: 'GET' });
    assert.equal(no.status, 401, '没有密钥也能跑清理');
    const bad = await call(cron, { method: 'GET', headers: { authorization: 'Bearer wrong' } });
    assert.equal(bad.status, 401);
    const good = await call(cron, { method: 'GET', headers: { authorization: 'Bearer cron-secret-123' } });
    assert.equal(good.status, 200, '带正确密钥应该放行');
  } finally {
    delete process.env.CRON_SECRET;
  }
});

test('S7-3 注销要求口令与显式确认，缺一个都不行', async () => {
  const u = await newUser('10.2.3.1');
  const noConfirm = await call(del, { body: { password: PW }, token: u.token });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.error.code, 'need_confirm');

  const noPw = await call(del, { body: { confirm: 'DELETE' }, token: u.token });
  assert.equal(noPw.status, 400);
  assert.equal(noPw.json.error.code, 'need_password');

  const badPw = await call(del, { body: { password: 'wrongpass', confirm: 'DELETE' }, token: u.token });
  assert.equal(badPw.status, 401);

  const still = await call(me, { method: 'GET', token: u.token });
  assert.equal(still.status, 200, '口令错了账号不该被删');
});

test('S7-4 注销后数据真的没了：users 与各表一并清空，登录也进不来', async () => {
  const u = await newUser('10.2.4.1');
  const now = Date.now();
  await call(sync, {
    body: {
      records: [{ id: 'r1', ts: now, enc: b64('要一起删掉的记录'), updated_at: now }],
      trash: [{ id: 'x1', kind: 'record', from_table: 'records', deleted_at: now, moved_at: now, data_enc: b64('回收站'), updated_at: now }],
      state: { points: 33, updated_at: now }
    },
    token: u.token
  });

  const r = await call(del, { body: { password: PW, confirm: 'DELETE' }, token: u.token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.deleted, true);
  assert.equal(r.json.recordsLeft, 0, '记录没被删干净: ' + r.json.recordsLeft);

  for (const t of ['users', 'profiles', 'states', 'records', 'diaries', 'decos', 'trash']) {
    const q = await db.query(`select count(*)::int as n from ${t} where ${t === 'users' ? 'id' : 'user_id'} = $1`, [u.id]);
    assert.equal(q.rows[0].n, 0, t + ' 里还留着这个人的数据');
  }

  const after = await call(me, { method: 'GET', token: u.token });
  assert.notEqual(after.status, 200, '注销后旧 token 还能用');
  const relogin = await call(sync, { method: 'GET', url: '/api/sync', token: u.token });
  assert.equal(relogin.status, 401, '注销后还能读数据');
});

test('S7-6 跨域放行规则：本机来源默认通过，file:// 需要显式开关', async () => {
  const { applyCors } = await import('../api/_lib/http.js');
  const mk = (origin) => {
    const res = mockRes();
    applyCors(mockReq({ headers: { origin } }), res);
    return res.headers['access-control-allow-origin'];
  };
  assert.equal(mk('http://127.0.0.1:8787'), 'http://127.0.0.1:8787', '本机来源应放行');
  assert.equal(mk('https://evil.example'), undefined, '陌生来源不该放行');
  assert.equal(mk('null'), undefined, 'file:// 默认不该放行');
  process.env.ALLOW_FILE_ORIGIN = '1';
  try {
    assert.equal(mk('null'), 'null', '打开开关后 file:// 才放行');
  } finally {
    delete process.env.ALLOW_FILE_ORIGIN;
  }
});

test('S7-5 注销只删自己：另一个账号的数据完好', async () => {
  const a = await newUser('10.2.5.1');
  const b = await newUser('10.2.5.2');
  const now = Date.now();
  await call(sync, { body: { records: [{ id: 'keep', ts: now, enc: b64('别人的'), updated_at: now }] }, token: b.token });

  const r = await call(del, { body: { password: PW, confirm: 'DELETE' }, token: a.token });
  assert.equal(r.status, 200);

  const q = await db.query('select count(*)::int as n from records where user_id = $1', [b.id]);
  assert.equal(q.rows[0].n, 1, '删 A 的时候把 B 的数据也删了');
});
