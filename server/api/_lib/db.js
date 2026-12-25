// 数据库访问层：生产用 pg（Supabase / 任意 Postgres），测试与本地用 PGlite
// 对外统一 { rows, rowCount }，并支持在事务里设置 RLS 会话变量 app.uid

let adapter = null;
let pool = null;

/** 测试或插件可注入自定义适配器：需实现 query(text, params) → { rows } */
export function setDb(a) {
  adapter = a;
}

export function resetDb() {
  adapter = null;
  pool = null;
}

export function dbKind() {
  if (adapter) return adapter.kind || 'custom';
  return process.env.DATABASE_URL ? 'postgres' : 'none';
}

async function getPool() {
  if (!process.env.DATABASE_URL) {
    throw Object.assign(new Error('database_not_configured'), { status: 503, code: 'database_not_configured' });
  }
  if (!pool) {
    const mod = await import('pg');
    const Pg = mod.default || mod;
    pool = new Pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.PG_POOL_MAX || 3),
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 8000,
      ssl: process.env.PG_NO_SSL === '1' ? false : { rejectUnauthorized: false }
    });
    pool.on('error', () => { /* 连接断了不刷日志，下一次请求会自动重连 */ });
  }
  return pool;
}

export async function dbQuery(text, params) {
  if (adapter) return adapter.query(text, params);
  const p = await getPool();
  return p.query(text, params);
}

/**
 * 在带 RLS 会话变量的连接上执行一组操作。
 * 应用层（第一道防线）与 RLS（第二道防线）用同一个 user id，双校验。
 */
export async function withUser(userId, fn) {
  if (adapter) {
    if (adapter.withUser) return adapter.withUser(userId, fn);
    await adapter.query("select set_config('app.uid', $1, false)", [userId]);
    return fn({ query: (t, p) => adapter.query(t, p) });
  }
  const p = await getPool();
  const client = await p.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.uid', $1, true)", [userId]);
    const out = await fn({ query: (t, params) => client.query(t, params) });
    await client.query('commit');
    return out;
  } catch (e) {
    try { await client.query('rollback'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

export const toBytea = (buf) => Buffer.from(buf);
