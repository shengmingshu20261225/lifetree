// 登录限流：基于 login_attempts 表，默认 5 次 / 60 秒
import { dbQuery } from './db.js';

export async function tooMany(key, limit = 5, windowSec = 60) {
  const r = await dbQuery(
    "select count(*)::int as n from login_attempts where key = $1 and at > now() - ($2 || ' seconds')::interval",
    [key, String(windowSec)]
  );
  return r.rows[0].n >= limit;
}

export async function noteFailure(key) {
  await dbQuery('insert into login_attempts(key) values ($1)', [key]);
}

export async function clearFailures(key) {
  await dbQuery('delete from login_attempts where key = $1', [key]);
}

/** 顺手清掉一天前的旧记录，避免表无限增长 */
export async function sweep() {
  await dbQuery("delete from login_attempts where at < now() - interval '1 day'");
}
