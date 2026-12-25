-- ============================================================
-- 生命树 · 数据库结构（S1）
-- 目标：Postgres 14+ / Supabase / PGlite 均可执行；重复执行安全（幂等）
-- 说明：正文一律存 bytea 密文；明文只放排序与布局必需的字段
-- ============================================================

-- ---------- 用户（自建认证，密码只存 scrypt 哈希） ----------
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  pw_hash text not null,
  created_at timestamptz not null default now(),
  reset_hash text,
  reset_exp timestamptz
);
create unique index if not exists users_email_uniq on users (lower(email));

-- ---------- 密钥材料（服务端只存包裹体，永远拿不到 DEK） ----------
create table if not exists profiles (
  user_id uuid primary key references users(id) on delete cascade,
  kdf_salt bytea not null,
  kdf_params jsonb not null default '{"m":65536,"t":3,"p":1,"alg":"argon2id"}'::jsonb,
  key_blob bytea not null,
  recovery_salt bytea not null,
  recovery_blob bytea not null,
  escrow_blob bytea,
  escrow_on boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------- 全局状态（分数、音效、天色、每日装扮上限、自定义下拉项密文） ----------
create table if not exists states (
  user_id uuid primary key references users(id) on delete cascade,
  points integer not null default 0 check (points >= 0),
  sound boolean not null default true,
  scene text not null default 'day' check (scene in ('day','sunrise','sunset')),
  deco_log jsonb not null default '{"date":"","pts":0}'::jsonb,
  opts_enc bytea,
  sync_on boolean not null default true,
  updated_at timestamptz not null default now()
);

-- ---------- 身心记录（卡片） ----------
create table if not exists records (
  id text not null,
  user_id uuid not null references users(id) on delete cascade,
  ts bigint not null,
  enc bytea not null,
  cx numeric, cy numeric, cr numeric, cs numeric,
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists records_user_ts on records (user_id, ts desc);

-- ---------- 树洞日记 ----------
create table if not exists diaries (
  id text not null,
  user_id uuid not null references users(id) on delete cascade,
  ts bigint not null,
  state text not null default 'open' check (state in ('open','folded','buried')),
  enc bytea not null,
  lx numeric, ly numeric,
  deleted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists diaries_user_ts on diaries (user_id, ts desc);

-- ---------- 装扮（无文字，不加密） ----------
create table if not exists decos (
  id text not null,
  user_id uuid not null references users(id) on delete cascade,
  type text not null,
  x numeric not null,
  y numeric not null,
  s numeric not null default 1,
  r numeric not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

-- ---------- 回收站（30 天后物理删除） ----------
create table if not exists trash (
  id text not null,
  user_id uuid not null references users(id) on delete cascade,
  kind text not null check (kind in ('record','diary')),
  from_table text not null,
  deleted_at bigint not null,
  moved_at bigint not null,
  data_enc bytea not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id, kind)
);
create index if not exists trash_moved_at on trash (moved_at);

-- ---------- 登录限流（同邮箱/同 IP 的失败计数来源） ----------
create table if not exists login_attempts (
  id bigserial primary key,
  key text not null,
  at timestamptz not null default now()
);
create index if not exists login_attempts_key_at on login_attempts (key, at);
