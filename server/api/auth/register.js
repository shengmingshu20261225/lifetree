// POST /api/auth/register  { email, password }
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError, clientIp } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { hashPassword, signToken, newId } from '../_lib/auth.js';
import { tooMany, noteFailure } from '../_lib/rate.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!EMAIL_RE.test(email) || email.length > 160) return fail(res, 400, 'bad_email', '邮箱格式不太对');
    if (password.length < 8) return fail(res, 400, 'weak_password', '密码至少 8 位');
    if (password.length > 200) return fail(res, 400, 'long_password', '密码太长了');

    const ipKey = 'reg:' + clientIp(req);
    if (await tooMany(ipKey, 10, 60)) return fail(res, 429, 'too_many', '注册太频繁了，等一分钟再试');

    const dup = await dbQuery('select 1 from users where lower(email) = $1', [email]);
    if (dup.rows.length) return fail(res, 409, 'email_taken', '这个邮箱已经注册过了');

    const id = newId();
    await dbQuery('insert into users(id, email, pw_hash) values ($1,$2,$3)', [id, email, hashPassword(password)]);
    await dbQuery('insert into states(user_id) values ($1)', [id]);

    return ok(res, { token: signToken(id), user: { id, email }, needKeys: true });
  } catch (e) {
    if (e && e.code === '23505') return fail(res, 409, 'email_taken', '这个邮箱已经注册过了');
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    await noteFailure('reg:' + clientIp(req)).catch(() => {});
    return handleError(res, e);
  }
}
