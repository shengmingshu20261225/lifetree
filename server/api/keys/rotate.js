// POST /api/keys/rotate 换口令后重新包裹 DEK
// body: { key_blob, old_key_blob, recovery_salt?, recovery_blob? }
// 先用旧包裹体做一致性校验：库里已经被别人改过就拒绝，避免把账号锁死
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError } from '../_lib/http.js';
import { dbQuery } from '../_lib/db.js';
import { requireAuth, requireLiveUser } from '../_lib/auth.js';

const B64 = /^[A-Za-z0-9+/=\s]+$/;
const asB64 = (v, min = 28, max = 4096) => {
  if (typeof v !== 'string' || v.length > max || !B64.test(v)) return null;
  const b = Buffer.from(v, 'base64');
  return b.length >= min && b.length <= max ? b : null;
};

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const uid = await requireLiveUser(req, dbQuery);
    const body = await readJson(req);
    const next = asB64(body.key_blob);
    const prev = asB64(body.old_key_blob);
    if (!next || !prev) return fail(res, 400, 'bad_blob', '包裹文本不合法');

    const cur = await dbQuery('select key_blob from profiles where user_id = $1', [uid]);
    if (!cur.rows.length) return fail(res, 404, 'no_keys', '这个账号还没建立密钥');
    if (!Buffer.from(cur.rows[0].key_blob).equals(prev)) {
      return fail(res, 409, 'key_changed', '密钥已在别处更新，请重新登录再改');
    }

    const recSalt = body.recovery_salt ? asB64(body.recovery_salt, 8, 64) : null;
    const recBlob = body.recovery_blob ? asB64(body.recovery_blob) : null;

    await dbQuery(
      `update profiles set key_blob = $2,
         recovery_salt = coalesce($3, recovery_salt),
         recovery_blob = coalesce($4, recovery_blob)
       where user_id = $1`,
      [uid, next, recSalt, recBlob]
    );
    return ok(res, { rotated: true });
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
