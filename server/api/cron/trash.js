// 回收站到期物理删除（S7）
// Vercel Cron 每天调用一次；本地可用 npm run cron 手动跑
// 保护：配置了 CRON_SECRET 就要求 Authorization: Bearer <secret>
import { ok, fail, methodNotAllowed, applyCors, handleError } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';

export const TRASH_DAYS = 30;

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST']);
  try {
    const secret = process.env.CRON_SECRET;
    if (secret) {
      const auth = (req.headers && req.headers.authorization) || '';
      if (auth !== 'Bearer ' + secret) return fail(res, 401, 'unauthorized', '这个接口需要正确的密钥');
    } else if (process.env.NODE_ENV === 'production') {
      return fail(res, 503, 'cron_not_configured', '生产环境必须配置 CRON_SECRET 才能跑清理');
    }

    const cutoff = Date.now() - TRASH_DAYS * 86400000;
    const r = await dbQuery('delete from trash where moved_at < $1 returning id', [cutoff]);
    return ok(res, { removed: r.rows ? r.rows.length : 0, days: TRASH_DAYS, cutoff });
  } catch (e) {
    return handleError(res, e);
  }
}
