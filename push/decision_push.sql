-- 事后诸葛亮 · 推送通知：在事后诸葛亮那个 Supabase 项目的 SQL Editor 整段贴上，按 Run。
-- 推送钥匙跟钱簿共用，已经有的话不会动到。

-- 0. 推送钥匙（跟钱簿共用，只有服务器看得到）
create table if not exists public.moneybook_push_keys (
  id int primary key default 1,
  public_key text,
  private_key text,
  cron_secret text not null default (gen_random_uuid()::text || gen_random_uuid()::text)
);
alter table public.moneybook_push_keys enable row level security;
insert into public.moneybook_push_keys (id) values (1) on conflict (id) do nothing;
grant select, insert, update, delete on public.moneybook_push_keys to service_role;

-- 1. 每部设备的通知订阅
create table if not exists public.decision_push (
  endpoint text primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  tz int not null default 480,
  created_at timestamptz not null default now()
);
alter table public.decision_push enable row level security;
grant select, insert, update, delete on public.decision_push to authenticated;
grant select, insert, update, delete on public.decision_push to service_role;
drop policy if exists "dpush: read own" on public.decision_push;
drop policy if exists "dpush: add own" on public.decision_push;
drop policy if exists "dpush: change own" on public.decision_push;
drop policy if exists "dpush: delete own" on public.decision_push;
create policy "dpush: read own"   on public.decision_push for select to authenticated using (user_id = auth.uid());
create policy "dpush: add own"    on public.decision_push for insert to authenticated with check (user_id = auth.uid());
create policy "dpush: change own" on public.decision_push for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "dpush: delete own" on public.decision_push for delete to authenticated using (user_id = auth.uid());

-- 2. 发过的通知（同一件事不会重复叫）
create table if not exists public.decision_push_log (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, key)
);
alter table public.decision_push_log enable row level security;
grant select, insert, update, delete on public.decision_push_log to service_role;

-- 3. 推送程序要读你的决定，才知道什么时候该叫
grant select on public.decisions to service_role;

-- 4. 每小时叫一次推送程序
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
do $$ begin perform cron.unschedule('decision-push'); exception when others then null; end $$;
select cron.schedule('decision-push', '5 * * * *', $job$
  select net.http_post(
    url := '__FNURL__',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select cron_secret from public.moneybook_push_keys where id = 1)),
    body := '{"action":"cron"}'::jsonb
  );
$job$);
