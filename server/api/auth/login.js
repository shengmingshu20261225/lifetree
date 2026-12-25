// POST /api/auth/login  { email, password }
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError, clientIp } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { verifyPassword, signToken } from '../_lib/auth.js';
import { tooMany, noteFailure, clearFailures } from '../_lib/rate.js';

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!email || !password) return fail(res, 400, 'missing_fields', '邮箱和密码都要填');

    const key = clientIp(req) + '|' + email;
    if (await tooMany(key, 5, 60)) return fail(res, 429, 'too_many', '试太多次了，等一分钟再来');

    const r = await dbQuery('select id, email, pw_hash from users where lower(email) = $1', [email]);
    /* 邮箱不存在与密码错误返回同一句话，避免被用来探测账号 */
    if (!r.rows.length) {
      await noteFailure(key);
      return fail(res, 401, 'bad_credentials', '邮箱或密码不对');
    }
    const u = r.rows[0];
    if (!verifyPassword(password, u.pw_hash)) {
      await noteFailure(key);
      return fail(res, 401, 'bad_credentials', '邮箱或密码不对');
    }
    await clearFailures(key);

    const prof = await dbQuery('select 1 from profiles where user_id = $1', [u.id]);
    return ok(res, {
      token: signToken(u.id),
      user: { id: u.id, email: u.email },
      needKeys: prof.rows.length === 0
    });
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
