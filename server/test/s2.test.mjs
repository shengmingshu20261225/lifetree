// S2 验收：注册 / 登录 / 限流 / 密钥材料 / 邮箱重置
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, mockReq, mockRes } from './helpers.mjs';
import { setDb } from '../api/_lib/db.js';

process.env.JWT_SECRET = 'test-secret-please-change-0123456789';
process.env.ALLOW_DEV_RESET = '1';

const db = await freshDb();
setDb({ kind: 'pglite', query: (t, p) => db.query(t, p) });

const register = (await import('../api/auth/register.js')).default;
const login = (await import('../api/auth/login.js')).default;
const me = (await import('../api/auth/me.js')).default;
const bootstrap = (await import('../api/auth/bootstrap.js')).default;
const resetReq = (await import('../api/auth/reset-request.js')).default;
const resetOk = (await import('../api/auth/reset-confirm.js')).default;

const b64 = (n, byte = 7) => Buffer.alloc(n, byte).toString('base64');
const KEY_BODY = () => ({
  kdf_salt: b64(16, 1),
  kdf_params: { m: 65536, t: 3, p: 1, alg: 'argon2id' },
  key_blob: b64(60, 2),
  recovery_salt: b64(16, 3),
  recovery_blob: b64(60, 4)
});

async function call(handler, { method = 'POST', body, token, ip = '10.0.0.1' } = {}) {
  const res = mockRes();
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  await handler(mockReq({ method, body, headers, ip }), res);
  return res;
}

const uniq = () => 'u' + Math.random().toString(36).slice(2, 10) + '@test.local';
const PW = 'goodpass123';

test('S2-1 注册成功：返回 token 与用户，密码只存哈希', async () => {
  const email = uniq();
  const res = await call(register, { body: { email, password: PW }, ip: '10.0.1.1' });
  assert.equal(res.status, 200);
  const b = res.json;
  assert.ok(b.token && b.token.split('.').length === 3, '应返回三段式 JWT');
  assert.equal(b.user.email, email);
  assert.equal(b.needKeys, true);

  const row = await db.query('select pw_hash from users where lower(email)=$1', [email]);
  assert.ok(row.rows[0].pw_hash.startsWith('scrypt$'), '密码没走 scrypt 哈希');
  assert.ok(!row.rows[0].pw_hash.includes(PW), '数据库里出现了明文密码');
});

test('S2-2 注册校验：坏邮箱 400、弱密码 400、重复邮箱 409、大小写视为同一账号', async () => {
  const email = uniq();
  assert.equal((await call(register, { body: { email: 'not-an-email', password: PW }, ip: '10.0.2.1' })).status, 400);
  assert.equal((await call(register, { body: { email, password: '123' }, ip: '10.0.2.2' })).status, 400);
  assert.equal((await call(register, { body: { email, password: PW }, ip: '10.0.2.3' })).status, 200);
  const dup = await call(register, { body: { email, password: PW }, ip: '10.0.2.4' });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, 'email_taken');

  const dupCase = await call(register, { body: { email: email.toUpperCase(), password: PW }, ip: '10.0.2.5' });
  assert.equal(dupCase.status, 409, '大小写不同应算同一邮箱');
});

test('S2-3 登录：正确放行；密码错与邮箱不存在返回同一句话', async () => {
  const email = uniq();
  await call(register, { body: { email, password: PW }, ip: '10.0.3.1' });

  const good = await call(login, { body: { email, password: PW }, ip: '10.0.3.2' });
  assert.equal(good.status, 200);
  assert.equal(good.json.needKeys, true);

  const bad1 = await call(login, { body: { email, password: 'wrongpass' }, ip: '10.0.3.3' });
  const bad2 = await call(login, { body: { email: uniq(), password: PW }, ip: '10.0.3.4' });
  assert.equal(bad1.status, 401);
  assert.equal(bad2.status, 401);
  assert.equal(bad1.json.error.message, bad2.json.error.message, '两种失败必须同一文案，防止枚举');
});

test('S2-4 同一邮箱连续 5 次失败后会被限流（429）', async () => {
  const email = uniq();
  await call(register, { body: { email, password: PW }, ip: '10.0.4.1' });
  const ip = '10.0.4.9';
  for (let i = 0; i < 5; i++) {
    const r = await call(login, { body: { email, password: 'nope-nope' }, ip });
    assert.equal(r.status, 401, '第 ' + (i + 1) + ' 次应为密码错');
  }
  const sixth = await call(login, { body: { email, password: PW }, ip });
  assert.equal(sixth.status, 429, '第 6 次应被限流');
  assert.equal(sixth.json.error.code, 'too_many');
});

test('S2-5 密钥材料：首次可写入，二次被拒，字段不合法被拒', async () => {
  const email = uniq();
  const reg = await call(register, { body: { email, password: PW }, ip: '10.0.5.1' });
  const token = reg.json.token;

  const first = await call(bootstrap, { body: KEY_BODY(), token });
  assert.equal(first.status, 200);
  assert.equal(first.json.bootstrapped, true);

  const again = await call(bootstrap, { body: KEY_BODY(), token });
  assert.equal(again.status, 409, '不能覆盖已有密钥');

  const email2 = uniq();
  const reg2 = await call(register, { body: { email: email2, password: PW }, ip: '10.0.5.2' });
  const missing = await call(bootstrap, { body: { kdf_salt: b64(16) }, token: reg2.json.token });
  assert.equal(missing.status, 400);
  const wrongB64 = await call(bootstrap, { body: { ...KEY_BODY(), key_blob: '不是base64!!' }, token: reg2.json.token });
  assert.equal(wrongB64.status, 400);
  const shortBlob = await call(bootstrap, { body: { ...KEY_BODY(), key_blob: b64(4) }, token: reg2.json.token });
  assert.equal(shortBlob.status, 400, '过短的 key_blob 必须拒绝');
});

test('S2-6 /api/auth/me：无 token 401；有 token 返回本人与 hasKeys', async () => {
  const email = uniq();
  const reg = await call(register, { body: { email, password: PW }, ip: '10.0.6.1' });
  const token = reg.json.token;

  const noAuth = await call(me, { method: 'GET', ip: '10.0.6.2' });
  assert.equal(noAuth.status, 401);

  const before = await call(me, { method: 'GET', token, ip: '10.0.6.3' });
  assert.equal(before.status, 200);
  assert.equal(before.json.hasKeys, false);
  assert.equal(before.json.user.email, email);

  await call(bootstrap, { body: KEY_BODY(), token });
  const after = await call(me, { method: 'GET', token, ip: '10.0.6.4' });
  assert.equal(after.json.hasKeys, true);
  assert.equal(after.json.escrowOn, false, '托管默认必须关闭');
});

test('S2-7 过期与篡改的 JWT 都被拒绝', async () => {
  const email = uniq();
  const reg = await call(register, { body: { email, password: PW }, ip: '10.0.7.1' });
  const token = reg.json.token;

  const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA');
  const r1 = await call(me, { method: 'GET', token: tampered, ip: '10.0.7.2' });
  assert.equal(r1.status, 401);

  const { signToken } = await import('../api/_lib/auth.js');
  const uid = (await db.query('select id from users where lower(email)=$1', [email])).rows[0].id;
  const expired = signToken(uid, -10);
  const r2 = await call(me, { method: 'GET', token: expired, ip: '10.0.7.3' });
  assert.equal(r2.status, 401);
  assert.equal(r2.json.error.code, 'token_invalid');
});

test('S2-8 邮箱重置：拿到令牌改密码，旧密码失效、新密码可登录', async () => {
  const email = uniq();
  await call(register, { body: { email, password: PW }, ip: '10.0.8.1' });

  const req1 = await call(resetReq, { body: { email }, ip: '10.0.8.2' });
  assert.equal(req1.status, 200);
  assert.ok(req1.json.devToken, '开发模式应返回重置令牌便于演示');

  const bad = await call(resetOk, { body: { email, token: 'wrong-token', password: 'newpass456' }, ip: '10.0.8.3' });
  assert.equal(bad.status, 400);

  const done = await call(resetOk, { body: { email, token: req1.json.devToken, password: 'newpass456' }, ip: '10.0.8.4' });
  assert.equal(done.status, 200);
  assert.ok(done.json.token);

  const reuse = await call(resetOk, { body: { email, token: req1.json.devToken, password: 'another789' }, ip: '10.0.8.5' });
  assert.equal(reuse.status, 400, '令牌不能重复使用');

  const oldPw = await call(login, { body: { email, password: PW }, ip: '10.0.8.6' });
  assert.equal(oldPw.status, 401, '旧密码必须失效');
  const newPw = await call(login, { body: { email, password: 'newpass456' }, ip: '10.0.8.7' });
  assert.equal(newPw.status, 200, '新密码应可登录');
});

test('S2-9 不存在的邮箱申请重置也返回 sent，且不给令牌（防枚举）', async () => {
  const r = await call(resetReq, { body: { email: 'ghost-' + uniq() }, ip: '10.0.9.1' });
  assert.equal(r.status, 200);
  assert.equal(r.json.sent, true);
  assert.equal(r.json.devToken, undefined);
});
