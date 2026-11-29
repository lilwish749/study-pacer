-- 学情反馈助手 · 登录白名单
-- 用法：在 Supabase 控制台 → SQL Editor 中整段执行一次。
-- 执行后，注册的新用户会自动进入 jhpy_users 表，is_allowed 默认 false（不可使用）。
-- 管理员把需要放行的人改为 true 即可。

-- 1. 白名单表
create table if not exists public.jhpy_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null default '',
  is_allowed boolean not null default false,
  note text not null default '',
  created_at timestamptz not null default now()
);

-- 2. 开启行级安全：用户只能读取自己那一行
alter table public.jhpy_users enable row level security;

drop policy if exists "jhpy read self" on public.jhpy_users;
create policy "jhpy read self" on public.jhpy_users
  for select to authenticated
  using (auth.uid() = user_id);

grant select on public.jhpy_users to authenticated;

-- 3. 注册后自动建一条待授权记录
create or replace function public.jhpy_on_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.jhpy_users (user_id, email)
  values (new.id, coalesce(new.email, ''))
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists jhpy_auth_user_created on auth.users;
create trigger jhpy_auth_user_created
  after insert on auth.users
  for each row execute function public.jhpy_on_new_user();

-- 4. 把已经存在的账号补进白名单表（默认不可用）
insert into public.jhpy_users (user_id, email)
select id, coalesce(email, '') from auth.users
on conflict (user_id) do nothing;

-- 5. 放行某个账号（把邮箱换成实际邮箱）
-- update public.jhpy_users set is_allowed = true where email = 'someone@example.com';

-- 6. 查看当前白名单
-- select email, is_allowed, created_at from public.jhpy_users order by created_at desc;

-- 7. 版本闸门：扩展启动时读取这里，低于 min_version 的版本会被锁住
create table if not exists public.jhpy_release (
  id int primary key default 1,
  min_version text not null default '0.0.0',
  latest_version text not null default '0.0.0',
  update_url text not null default '',
  notice text not null default '',
  updated_at timestamptz not null default now(),
  constraint jhpy_release_one_row check (id = 1)
);

alter table public.jhpy_release enable row level security;

drop policy if exists "jhpy release read" on public.jhpy_release;
create policy "jhpy release read" on public.jhpy_release
  for select to anon, authenticated using (true);

grant select on public.jhpy_release to anon, authenticated;

insert into public.jhpy_release (id, min_version, latest_version, update_url)
values (1, '1.3.0', '1.3.0', '')
on conflict (id) do nothing;

-- 发新版后这样强制所有人更新（把版本号和商店链接换成实际值）：
-- update public.jhpy_release
-- set min_version = '1.4.0', latest_version = '1.4.0',
--     update_url = 'https://chromewebstore.google.com/detail/xxxx',
--     notice = '本次更新修复了提交顺序问题，请更新后使用。',
--     updated_at = now()
-- where id = 1;
