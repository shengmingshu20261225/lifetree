// GET /api/auth/me —— 当前登录用户与密钥材料状态
import { ok, methodNotAllowed, applyCors, handleError } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { requireAuth } from '../_lib/auth.js';

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    const uid = requireAuth(req);
    const r = await dbQuery('select id, email, created_at from users where id = $1', [uid]);
    if (!r.rows.length) return ok(res, { user: null });
    const p = await dbQuery('select escrow_on, updated_at from profiles where user_id = $1', [uid]);
    const s = await dbQuery('select points, sync_on from states where user_id = $1', [uid]);
    return ok(res, {
      user: { id: r.rows[0].id, email: r.rows[0].email },
      hasKeys: p.rows.length > 0,
      escrowOn: p.rows.length ? p.rows[0].escrow_on : false,
      points: s.rows.length ? s.rows[0].points : 0,
      syncOn: s.rows.length ? s.rows[0].sync_on : true
    });
  } catch (e) {
    return handleError(res, e);
  }
}
