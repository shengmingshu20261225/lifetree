// GET /api/health —— 服务与数据库健康检查
import { ok, fail, methodNotAllowed, applyCors, VERSION } from './_lib/http.js';
import { dbQuery } from './_lib/db.js';

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

  let db = 'down';
  let schema = 'unknown';
  try {
    await dbQuery('select 1');
    db = 'up';
    const t = await dbQuery(
      "select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name in ('users','profiles','states','records','diaries','decos','trash')"
    );
    schema = t.rows[0].n === 7 ? 'ready' : 'partial';
  } catch {
    db = 'down';
  }

  const body = {
    ok: db === 'up',
    name: 'lifetree',
    version: VERSION,
    time: new Date().toISOString(),
    db,
    schema
  };
  if (db !== 'up') return fail(res, 503, 'db_down', '数据库连不上');
  return ok(res, body);
}
