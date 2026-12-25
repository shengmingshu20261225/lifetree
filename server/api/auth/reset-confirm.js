// POST /api/auth/reset-confirm  { email, token, password }
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { hashPassword, sha256, signToken } from '../_lib/auth.js';

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const token = String(body.token || '').trim();
    const password = String(body.password || '');
    if (!email || !token) return fail(res, 400, 'missing_fields', '邮箱和重置码都要填');
    if (password.length < 8) return fail(res, 400, 'weak_password', '新密码至少 8 位');

    const r = await dbQuery(
      "select id, reset_hash, reset_exp from users where lower(email) = $1",
      [email]
    );
    const u = r.rows[0];
    if (!u || !u.reset_hash || !u.reset_exp) return fail(res, 400, 'bad_token', '重置码无效或已用过');
    if (new Date(u.reset_exp).getTime() < Date.now()) return fail(res, 400, 'expired', '重置码过期了，请重新申请');
    if (sha256(token) !== u.reset_hash) return fail(res, 400, 'bad_token', '重置码无效或已用过');

    await dbQuery('update users set pw_hash = $2, reset_hash = null, reset_exp = null where id = $1', [
      u.id,
      hashPassword(password)
    ]);
    return ok(res, { reset: true, token: signToken(u.id) });
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
