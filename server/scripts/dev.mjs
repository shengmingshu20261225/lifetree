// 本地开发服务器：把 server/api/**/*.js 当作 Vercel Functions 路由
// 用法：node scripts/dev.mjs  → http://127.0.0.1:8787/api/health
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.join(here, '..', 'api');
const port = Number(process.env.PORT || 8787);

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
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

server.listen(port, '127.0.0.1', () => {
  console.log('lifetree dev server: http://127.0.0.1:' + port);
  for (const k of routes.keys()) console.log('  ' + k);
});
