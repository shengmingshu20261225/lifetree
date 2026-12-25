-- ============================================================
-- 生命树 · 行级安全（RLS）
-- 设计：不用 Supabase 的 auth.uid()，改用会话变量 app.uid
--       API 层每个事务开始 set local app.uid = '<jwt.sub>'
--       这样本地 PGlite / 云端 Supabase 行为一致
-- 注意：表 owner / superuser / bypassrls 角色会绕过 RLS，
--       所以生产连接必须使用普通角色（见部署文档）。
-- ============================================================

create or replace function app_uid() returns uuid
  language sql stable as $$
    select nullif(current_setting('app.uid', true), '')::uuid
  $$;

alter table profiles       enable row level security;
alter table states         enable row level security;
alter table records        enable row level security;
alter table diaries        enable row level security;
alter table decos          enable row level security;
alter table trash          enable row level security;
alter table login_attempts enable row level security;

-- users 表只允许通过认证中间件读写，策略同样按 app.uid 限定自己那一行
alter table users enable row level security;

drop policy if exists users_self on users;
create policy users_self on users
  for all using (id = app_uid()) with check (id = app_uid());

drop policy if exists profiles_own on profiles;
create policy profiles_own on profiles
  for all using (user_id = app_uid()) with check (user_id = app_uid());

drop policy if exists states_own on states;
create policy states_own on states
  for all using (user_id = app_uid()) with check (user_id = app_uid());

drop policy if exists records_own on records;
create policy records_own on records
  for all using (user_id = app_uid()) with check (user_id = app_uid());

drop policy if exists diaries_own on diaries;
create policy diaries_own on diaries
  for all using (user_id = app_uid()) with check (user_id = app_uid());

drop policy if exists decos_own on decos;
create policy decos_own on decos
  for all using (user_id = app_uid()) with check (user_id = app_uid());

drop policy if exists trash_own on trash;
create policy trash_own on trash
  for all using (user_id = app_uid()) with check (user_id = app_uid());

-- 限流表只给服务端自己用（应用角色），不开放给任何登录用户
drop policy if exists login_attempts_none on login_attempts;
create policy login_attempts_none on login_attempts
  for all using (false) with check (false);
