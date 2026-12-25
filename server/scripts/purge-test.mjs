// 清理冒烟测试留下的账号（邮箱以 @lifetree.test 结尾）
// 用法：$env:DATABASE_URL="..."; node scripts/purge-test.mjs
import { Client } from 'pg';

const url = process.env.DATABASE_URL;
if (!url) { console.error('缺 DATABASE_URL'); process.exit(2); }

const client = new Client({
  connectionString: url,
  ssl: process.env.PG_NO_SSL === '1' ? false : { rejectUnauthorized: false }
});

try {
  await client.connect();
  const r = await client.query("delete from users where email like '%@lifetree.test'");
  console.log('清理测试账号: ' + r.rowCount + ' 个');
  const t = await client.query('select count(*)::int as n from users');
  console.log('users 表剩余行数: ' + t.rows[0].n);
  await client.end();
} catch (e) {
  console.error('失败: ' + e.message);
  process.exit(1);
}
