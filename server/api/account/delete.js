// 注销账号（真删，S7）
// POST /api/account/delete  body: { password, confirm: 'DELETE' }
// 需要口令复核，避免拿着 token 的人一键清空；删除走 FK 级联，一次清干净
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError } from '../_lib/http.js';
import { dbQuery, withUser } from '../_lib/db.js';
import { requireAuth, verifyPassword } from '../_lib/auth.js';

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const uid = requireAuth(req);
    const body = await readJson(req);
    if (String(body.confirm || '') !== 'DELETE') {
      return fail(res, 400, 'need_confirm', '请在 confirm 字段里写 DELETE 表示确认');
    }
    if (!body.password) return fail(res, 400, 'need_password', '请输入口令再注销');

    const r = await dbQuery('select pw_hash from users where id = $1', [uid]);
    if (!r.rows.length) return fail(res, 404, 'no_user', '这个账号已经不在了');
    if (!verifyPassword(String(body.password), r.rows[0].pw_hash)) {
      return fail(res, 401, 'bad_credentials', '口令不对');
    }

    await withUser(uid, async ({ query }) => {
      await query('delete from users where id = $1', [uid]);
    });

    const left = await dbQuery('select count(*)::int as n from records where user_id = $1', [uid]);
    return ok(res, { deleted: true, recordsLeft: left.rows[0].n });
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
