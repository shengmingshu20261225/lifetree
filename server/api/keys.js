// GET  /api/keys        取密钥材料（全是密文：kdf 参数 + 包裹体）
// POST /api/keys/rotate 重置口令后重新包裹 DEK（必须带上库里的旧 key_blob，防并发覆盖）
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError } from './_lib/http.js';
import { dbQuery } from './_lib/db.js';
import { requireAuth, requireLiveUser } from './_lib/auth.js';

const B64 = /^[A-Za-z0-9+/=\s]+$/;

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    const uid = await requireLiveUser(req, dbQuery);
    const r = await dbQuery(
      'select kdf_salt, kdf_params, key_blob, recovery_salt, recovery_blob, escrow_on from profiles where user_id = $1',
      [uid]
    );
    if (!r.rows.length) return fail(res, 404, 'no_keys', '这个账号还没建立密钥，先完成初始化');
    const p = r.rows[0];
    return ok(res, {
      kdf_salt: Buffer.from(p.kdf_salt).toString('base64'),
      kdf_params: p.kdf_params,
      key_blob: Buffer.from(p.key_blob).toString('base64'),
      recovery_salt: Buffer.from(p.recovery_salt).toString('base64'),
      recovery_blob: Buffer.from(p.recovery_blob).toString('base64'),
      escrow_on: p.escrow_on
    });
  } catch (e) {
    return handleError(res, e);
  }
}
