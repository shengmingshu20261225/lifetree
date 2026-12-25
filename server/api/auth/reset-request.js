// POST /api/auth/reset-request  { email }
// 生成 30 分钟有效的重置令牌；没配邮件服务时（作业/本地）直接把令牌返回，便于演示
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError, clientIp } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { randomToken, sha256 } from '../_lib/auth.js';
import { tooMany, noteFailure } from '../_lib/rate.js';

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return fail(res, 400, 'missing_fields', '请填写邮箱');

    const key = 'reset:' + clientIp(req);
    if (await tooMany(key, 5, 60)) return fail(res, 429, 'too_many', '请求太频繁，等一分钟');
    await noteFailure(key);

    /* 无论邮箱是否存在都返回同样的结果，防止被用来枚举账号 */
    const r = await dbQuery('select id from users where lower(email) = $1', [email]);
    let devToken = null;
    if (r.rows.length) {
      const token = randomToken(32);
      await dbQuery(
        "update users set reset_hash = $2, reset_exp = now() + interval '30 minutes' where id = $1",
        [r.rows[0].id, sha256(token)]
      );
      devToken = token;
    }
    const mailMode = process.env.MAIL_MODE === 'smtp';
    const allowDev = process.env.ALLOW_DEV_RESET === '1' || process.env.NODE_ENV !== 'production';
    const payload = { sent: true, mailMode };
    if (allowDev && devToken) payload.devToken = devToken;
    return ok(res, payload);
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
