// 本地服务器：把 server/api/**/*.js 当作 Vercel Functions 路由，同时托管 public/ 下的页面
// 用法：node scripts/dev.mjs
//   电脑上：http://localhost:8787      （localhost 是安全上下文，加密/账号全都能用）
//   手机上：http://<局域网IP>:8787     （同一 Wi-Fi；http 非安全上下文，加密按钮会给出说明）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.join(here, '..', 'api');
const publicDir = path.join(here, '..', 'public');

/* 自动读取 server/.env（Node 22+），有 .env 就按里面的配置走，特别是 DATABASE_URL */
try {
  const envPath = path.join(here, '..', '.env');
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
    console.log('已读取 server/.env');
  }
} catch (e) {
  console.log('读取 .env 失败，忽略：' + (e && e.message));
}

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '0.0.0.0';

/* 本地开发没配 JWT_SECRET 时自动生成一个，省得注册登录莫名 500；
   生产环境（Vercel）必须由环境变量提供，这里不兜底 */
if (!process.env.JWT_SECRET && process.env.NODE_ENV !== 'production') {
  const { randomBytes } = await import('node:crypto');
  process.env.JWT_SECRET = randomBytes(32).toString('base64url');
  console.log('本地开发：已临时生成 JWT_SECRET（重启服务后需要重新登录，数据不受影响）');
}

/* 没有 DATABASE_URL 时用本地 PGlite 文件库，保证 npm run dev 就能跑通 */
if (!process.env.DATABASE_URL) {
  const { PGlite } = await import('@electric-sql/pglite');
  const { setDb } = await import(pathToFileURL(path.join(apiDir, '_lib', 'db.js')).href);
  const dataDir = path.join(here, '..', '.localdb');
  const db = await new PGlite(dataDir);
  await db.waitReady;
  await db.exec(fs.readFileSync(path.join(here, '..', 'db', 'schema.sql'), 'utf8'));
  await db.exec(fs.readFileSync(path.join(here, '..', 'db', 'rls.sql'), 'utf8'));
  setDb({ kind: 'pglite-file', query: (t, p) => db.query(t, p) });
  console.log('本地数据库: ' + dataDir);
}

const routes = new Map();
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '_lib') continue;
      walk(full);
    } else if (e.name.endsWith('.js')) {
      const rel = path.relative(apiDir, full).replace(/\\/g, '/').replace(/\.js$/, '');
      routes.set('/api/' + rel, full);
    }
  }
})(apiDir);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

function serveStatic(url, res) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  } catch {
    return false;
  }
  const full = path.normalize(path.join(publicDir, rel));
  if (!full.startsWith(publicDir)) return false;   // 防目录穿越
  let st;
  try { st = fs.statSync(full); } catch { return false; }
  if (!st.isFile()) return false;
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Length', st.size);
  fs.createReadStream(full).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (!url.pathname.startsWith('/api/')) {
    if (serveStatic(url, res)) return;
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end('<meta charset="utf-8"><p>没有这个页面。把 <code>生命树.html</code> 复制成 <code>server/public/index.html</code> 就能在 / 打开。');
  }

  const file = routes.get(url.pathname);
  if (!file) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: '没有这个接口：' + url.pathname } }));
  }
  try {
    const mod = await import(pathToFileURL(file).href);
    await mod.default(req, res);
  } catch (e) {
    const { handleError } = await import(pathToFileURL(path.join(apiDir, '_lib', 'http.js')).href);
    handleError(res, e);
  }
});

function lanIps() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) out.push(n.address);
    }
  }
  return out;
}

server.listen(port, host, () => {
  console.log('');
  console.log('生命树本地服务已启动');
  console.log('  电脑（加密 / 账号都能用）: http://localhost:' + port);
  for (const ip of lanIps()) {
    console.log('  手机同一 Wi-Fi 可打开      : http://' + ip + ':' + port + '   （http 非安全环境，加密按钮不可用）');
  }
  console.log('');
  console.log('接口清单:');
  for (const k of routes.keys()) console.log('  ' + k);
});
