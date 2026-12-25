// Netlify Functions v2 适配层
// 把 /api/* 的 Web 标准请求，转成现有处理器使用的 Node(req, res) 形态
import routes from './_routes.mjs';

export const config = { path: '/api/*' };

function makeRes() {
  const headers = Object.create(null);
  let body = '';
  const res = {
    statusCode: 200,
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete headers[String(k).toLowerCase()]; },
    end(chunk) {
      if (chunk === undefined || chunk === null) return;
      body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    },
    write(chunk) { res.end(chunk); }
  };
  return { res, getBody: () => body, getHeaders: () => headers };
}

const jsonErr = (status, code, message) =>
  new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });

export default async function (request, context) {
  const url = new URL(request.url);
  const path = (url.pathname.replace(/\/+$/, '') || '/api').toLowerCase();
  const handler = routes[path];
  if (!handler) return jsonErr(404, 'not_found', '接口不存在');

  const text = await request.text();
  let parsed = {};
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }   // null → 交给 readJson 抛 400
  }

  const headers = Object.create(null);
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });

  const req = {
    method: request.method,
    url: path + url.search,
    headers,
    body: parsed,
    socket: { remoteAddress: headers['x-nf-client-connection-ip'] || headers['x-forwarded-for'] || 'unknown' },
    async *[Symbol.asyncIterator]() {
      if (text) yield Buffer.from(text, 'utf8');
    }
  };

  const { res, getBody, getHeaders } = makeRes();
  try {
    await handler(req, res);
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    const code = e && e.code ? e.code : 'server_error';
    return jsonErr(status, code, status === 500 ? '服务器开小差了' : (e && e.message) || '请求有问题');
  }

  const out = getBody();
  const h = getHeaders();
  if (!h['content-type']) h['content-type'] = 'application/json; charset=utf-8';
  return new Response(out, { status: res.statusCode || 200, headers: h });
}
