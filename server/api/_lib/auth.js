// 密码哈希（scrypt）、JWT（HS256）、Bearer 解析
// 只用 node:crypto，不引入第三方加密库
import crypto from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export function verifyPassword(pw, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expect = Buffer.from(parts[5], 'base64');
    const key = crypto.scryptSync(String(pw), salt, expect.length, { N, r, p });
    return key.length === expect.length && crypto.timingSafeEqual(key, expect);
  } catch {
    return false;
  }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function jwtSecret() {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 24) {
    throw Object.assign(new Error('缺少 JWT_SECRET（至少 24 字符）'), { status: 500, code: 'server_misconfig' });
  }
  return s;
}

export function signToken(userId, ttlSec = 7 * 24 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const pay = b64url(JSON.stringify({ sub: userId, iat: now, exp: now + ttlSec }));
  const sig = crypto.createHmac('sha256', jwtSecret()).update(head + '.' + pay).digest('base64url');
  return head + '.' + pay + '.' + sig;
}

export function verifyToken(token) {
  try {
    const [h, p, s] = String(token).split('.');
    if (!h || !p || !s) return null;
    const want = crypto.createHmac('sha256', jwtSecret()).update(h + '.' + p).digest('base64url');
    const a = Buffer.from(s), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const body = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (!body || typeof body.sub !== 'string') return null;
    if (body.exp && body.exp < Math.floor(Date.now() / 1000)) return null;
    return body;
  } catch {
    return null;
  }
}

export function requireAuth(req) {
  const h = (req.headers && req.headers.authorization) || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) throw Object.assign(new Error('还没登录'), { status: 401, code: 'unauthorized' });
  const body = verifyToken(m[1].trim());
  if (!body) throw Object.assign(new Error('登录已过期，请重新登录'), { status: 401, code: 'token_invalid' });
  return body.sub;
}

/**
 * 在 requireAuth 之上再确认账号还在。
 * JWT 是无状态的：账号注销后旧 token 在有效期内仍然“验签通过”，
 * 所以凡是要读写用户数据的接口都该走这个。
 */
export async function requireLiveUser(req, dbQuery) {
  const uid = requireAuth(req);
  const r = await dbQuery('select 1 from users where id = $1', [uid]);
  if (!r.rows.length) {
    throw Object.assign(new Error('这个账号已经不在了'), { status: 401, code: 'account_gone' });
  }
  return uid;
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

export function newId() {
  return crypto.randomUUID();
}
