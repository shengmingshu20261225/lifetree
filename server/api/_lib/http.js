// 统一 HTTP 帮助函数：JSON 响应、错误、body 读取、CORS
// 同时兼容 Vercel Functions（Node req/res）与本地 dev server

export const VERSION = '1.0.0';

export function json(res, status, body, extraHeaders) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) for (const k of Object.keys(extraHeaders)) res.setHeader(k, extraHeaders[k]);
  res.end(payload);
}

export function ok(res, body) {
  json(res, 200, { ok: true, ...body });
}

export function fail(res, status, code, message) {
  json(res, status, { ok: false, error: { code, message } });
}

export function methodNotAllowed(res, allow) {
  json(res, 405, { ok: false, error: { code: 'method_not_allowed', message: '只支持 ' + allow.join(', ') } }, { Allow: allow.join(', ') });
}

export async function readJson(req, limit = 128 * 1024) {
  if (req.body && typeof req.body === 'object') return req.body;   // Vercel 已解析
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('body_too_large'), { status: 413, code: 'body_too_large' });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('bad_json'), { status: 400, code: 'bad_json' });
  }
}

// 统一错误出口：不把内部细节与任何正文写进响应或日志
export function handleError(res, err) {
  const status = err && err.status ? err.status : 500;
  const code = err && err.code ? err.code : 'server_error';
  const message = status === 500 ? '服务器开小差了' : (err && err.message) || '请求有问题';
  json(res, status, { ok: false, error: { code, message } });
}

export function clientIp(req) {
  const h = req.headers || {};
  const fwd = h['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

// 允许同源与本地调试；生产由同域部署，不需要跨域
export function applyCors(req, res) {
  const origin = (req.headers && req.headers.origin) || '';
  if (!origin) return;
  const allow = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    || process.env.ALLOWED_ORIGIN === origin
    /* 直接用 file:// 打开 生命树.html 时 Origin 是字符串 "null"，本地联调需显式打开开关 */
    || (origin === 'null' && process.env.ALLOW_FILE_ORIGIN === '1');
  if (allow) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}
