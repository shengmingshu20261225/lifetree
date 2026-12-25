import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 极简 res：只收集 status / headers / body，够断言用 */
export function mockRes() {
  const state = { status: 200, headers: {}, body: '' };
  return {
    set statusCode(v) { state.status = v; },
    get statusCode() { return state.status; },
    get status() { return state.status; },
    get headers() { return state.headers; },
    get raw() { return state.body; },
    get json() { try { return JSON.parse(state.body); } catch { return null; } },
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    end(s) { if (s !== undefined) state.body = typeof s === 'string' ? s : String(s); }
  };
}

export function mockReq({ method = 'GET', url = '/', body, headers = {}, ip = '127.0.0.1' } = {}) {
  const req = { method, url, headers, body, socket: { remoteAddress: ip } };
  req[Symbol.asyncIterator] = async function* () { /* body 已直接给，不需要流 */ };
  return req;
}

/** 建一个内存 Postgres（PGlite）并执行 schema + rls */
export async function freshDb() {
  const db = new PGlite();
  await db.waitReady;
  await db.exec(fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8'));
  await db.exec(fs.readFileSync(path.join(root, 'db', 'rls.sql'), 'utf8'));
  return db;
}

export const TABLES = ['users', 'profiles', 'states', 'records', 'diaries', 'decos', 'trash'];
