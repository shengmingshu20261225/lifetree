// POST /api/auth/bootstrap
// 首次登录后写入密钥材料：服务端只存"用口令/恢复码包裹过的 DEK"，拿不到明文密钥
// { kdf_salt, kdf_params?, key_blob, recovery_salt, recovery_blob }
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { requireAuth } from '../_lib/auth.js';

const B64 = /^[A-Za-z0-9+/=\s]+$/;

function decodeField(v, name, min, max) {
  if (typeof v !== 'string' || !v.length) return { err: name + ' 缺失' };
  if (!B64.test(v)) return { err: name + ' 不是合法 base64' };
  const buf = Buffer.from(v, 'base64');
  if (buf.length < min) return { err: name + ' 太短' };
  if (buf.length > max) return { err: name + ' 太长' };
  return { buf };
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const uid = requireAuth(req);
    const body = await readJson(req);

    const salt = decodeField(body.kdf_salt, 'kdf_salt', 8, 64);
    if (salt.err) return fail(res, 400, 'bad_field', salt.err);
    const rSalt = decodeField(body.recovery_salt, 'recovery_salt', 8, 64);
    if (rSalt.err) return fail(res, 400, 'bad_field', rSalt.err);
    const key = decodeField(body.key_blob, 'key_blob', 28, 4096);
    if (key.err) return fail(res, 400, 'bad_field', key.err);
    const rec = decodeField(body.recovery_blob, 'recovery_blob', 28, 4096);
    if (rec.err) return fail(res, 400, 'bad_field', rec.err);

    const dup = await dbQuery('select 1 from profiles where user_id = $1', [uid]);
    if (dup.rows.length) return fail(res, 409, 'already_bootstrapped', '这台账号已经有密钥了，不能覆盖');
    const exists = await dbQuery('select 1 from users where id = $1', [uid]);
    if (!exists.rows.length) return fail(res, 401, 'unauthorized', '账号不存在');

    const params = JSON.stringify(body.kdf_params && typeof body.kdf_params === 'object'
      ? { m: Math.min(1 << 20, Number(body.kdf_params.m) || 65536), t: Math.min(10, Number(body.kdf_params.t) || 3), p: Math.min(4, Number(body.kdf_params.p) || 1), alg: 'argon2id' }
      : { m: 65536, t: 3, p: 1, alg: 'argon2id' });

    await dbQuery(
      `insert into profiles(user_id, kdf_salt, kdf_params, key_blob, recovery_salt, recovery_blob)
       values ($1,$2,$3::jsonb,$4,$5,$6)`,
      [uid, salt.buf, params, key.buf, rSalt.buf, rec.buf]
    );
    await dbQuery(
      'insert into states(user_id) values ($1) on conflict (user_id) do nothing',
      [uid]
    );
    return ok(res, { bootstrapped: true });
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
