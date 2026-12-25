// 一次性：把 db/schema.sql + db/rls.sql 灌进云端 Postgres（Supabase）
// 用法：$env:DATABASE_URL="postgresql://..."; node scripts/init-cloud.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbDir = path.join(here, '..', 'db');

const url = process.env.DATABASE_URL;
if (!url) { console.error('缺 DATABASE_URL'); process.exit(2); }

const files = ['schema.sql', 'rls.sql'];
const sql = files.map((f) => fs.readFileSync(path.join(dbDir, f), 'utf8')).join('\n\n');

const client = new Client({
  connectionString: url,
  ssl: process.env.PG_NO_SSL === '1' ? false : { rejectUnauthorized: false }
});

try {
  await client.connect();
  console.log('已连接数据库');
  await client.query(sql);
  console.log('schema.sql + rls.sql 执行完成');

  const t = await client.query(
    `select table_name from information_schema.tables
      where table_schema='public' order by table_name`
  );
  console.log('public 下的表：', t.rows.map((r) => r.table_name).join(', '));

  const p = await client.query(
    `select relname, relrowsecurity from pg_class
      where relnamespace='public'::regnamespace and relkind='r' order by relname`
  );
  console.log('RLS 状态：');
  for (const row of p.rows) console.log('  ', row.relname, row.relrowsecurity ? 'RLS 已开' : 'RLS 未开');

  const f = await client.query(`select proname from pg_proc where proname='app_uid'`);
  console.log('app_uid() 函数：', f.rows.length ? '存在' : '缺失');
  await client.end();
  process.exit(0);
} catch (e) {
  console.error('失败：', e.message);
  try { await client.end(); } catch (_) {}
  process.exit(1);
}
