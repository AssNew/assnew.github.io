-- ============================================================
-- FIO 透明基金会银行 — Supabase 表结构 / 视图 / 行级权限
-- 用法：Supabase Dashboard -> SQL Editor -> 粘贴全文 -> Run
-- ============================================================

-- ---------- 表 ----------

-- 用户提交的贷款申请
create table if not exists public.loan_requests (
  id           bigint generated always as identity primary key,
  applicant    text        not null,                     -- 申请人 / 公司名
  amount       numeric(20,2) not null check (amount > 0),-- 申请金额
  currency     text        not null default 'CIS',       -- 币种（PRUN 货币代码）
  term_days    integer,                                  -- 期限（天，可空）
  purpose      text,                                     -- 用途说明
  status       text        not null default 'pending'
                 check (status in ('pending','approved','rejected')),
  contract_id  text,                                     -- 管理员关联的 FIO 合同号
  admin_note   text,                                     -- 管理员备注
  client_ip    text,                                     -- 提交来源 IP（内部限流用，不对外）
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  decided_at   timestamptz
);
create index if not exists idx_loan_requests_ip  on public.loan_requests (client_ip, created_at desc);
create index if not exists idx_loan_requests_app on public.loan_requests (lower(applicant), created_at desc);

-- FIO 操作端同步回来的合同状态（含未关联的，供管理员挑选合同号）
create table if not exists public.contract_status (
  contract_id    text primary key,
  local_id       text,                                   -- FIO 短合同号 ContractLocalId（游戏内合同号）
  request_id     bigint references public.loan_requests(id) on delete set null,
  fio_status     text,                                   -- FIO 原始 Status
  payout_status  text,                                   -- LOAN_PAYOUT 状态（FULFILLED=银行已放款）
  installments_total integer,                            -- 分期总数 Y
  installments_paid  integer,                            -- 已付期数 X
  repaid_principal numeric(20,2),                        -- 已回收本金
  repaid_interest  numeric(20,2),                        -- 已收利息
  partner        text,
  amount         numeric(20,2),
  currency       text,
  date_due       timestamptz,
  last_synced_at timestamptz not null default now(),
  raw            jsonb                                   -- 原始合同 JSON，防止丢字段
);

-- 银行资金账本（单行，id 恒为 1；资金由管理员自行维护）
create table if not exists public.bank_state (
  id            integer primary key default 1 check (id = 1),
  currency      text          not null default 'CIS',
  total_capital numeric(20,2) not null default 0,        -- 总资金（管理员手填）
  accepting_loans boolean     not null default true,     -- 是否接受前端贷款申请
  fio_liquid    numeric(20,2),                           -- 从 FIO API 拉到的流动资金（可选）
  last_fio_sync timestamptz,
  updated_at    timestamptz   not null default now()
);
insert into public.bank_state (id) values (1) on conflict (id) do nothing;

-- 公告
create table if not exists public.announcements (
  id          bigint generated always as identity primary key,
  title       text        not null,
  body        text        not null,
  pinned      boolean     not null default false,
  published   boolean     not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- 资金流水（放贷/还款由同步自动生成；注资/提取由管理端录入）
create table if not exists public.fund_flows (
  id             bigint generated always as identity primary key,
  kind           text not null check (kind in ('disburse','repay','inject','withdraw')),
  direction      text not null check (direction in ('in','out')),
  amount         numeric(20,2) not null default 0,
  principal_part numeric(20,2),                          -- 其中本金部分（用于算未回收）
  counterparty   text,                                   -- 给谁/从谁
  contract_no    text,                                   -- 游戏内短合同号
  contract_id    text,                                   -- FIO 完整合同号（内部用）
  note           text,
  dedupe_key     text unique,                            -- 去重键（自动生成用）
  currency       text,                                   -- 手工资金流水的币种
  occurred_at    timestamptz not null default now(),
  created_at     timestamptz not null default now()
);
create index if not exists idx_fund_flows_time on public.fund_flows (occurred_at desc);

-- 注资/提取在录入时使用当时的银行币种。
create or replace function public.set_manual_flow_currency()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if new.kind in ('inject', 'withdraw') and new.currency is null then
    select upper(btrim(currency)) into strict new.currency from public.bank_state where id = 1;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_manual_flow_currency on public.fund_flows;
create trigger trg_manual_flow_currency before insert on public.fund_flows
  for each row execute function public.set_manual_flow_currency();

-- 限流计数表（原子计数，防并发绕过；固定 10 分钟窗口桶）
create table if not exists public.submit_throttle (
  scope        text        not null,   -- 'ip:<ip>' 或 'app:<小写用户名>'
  bucket_start timestamptz not null,   -- 10 分钟窗口起点
  cnt          integer     not null default 0,
  primary key (scope, bucket_start)
);
alter table public.submit_throttle enable row level security;
create index if not exists idx_submit_throttle_bucket on public.submit_throttle (bucket_start);

-- ---------- updated_at 触发器 ----------
create or replace function public.touch_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_loan_touch on public.loan_requests;
create trigger trg_loan_touch before update on public.loan_requests
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_bank_touch on public.bank_state;
create trigger trg_bank_touch before update on public.bank_state
  for each row execute function public.touch_updated_at();

drop trigger if exists trg_ann_touch on public.announcements;
create trigger trg_ann_touch before update on public.announcements
  for each row execute function public.touch_updated_at();

-- ---------- 提交申请的 RPC（security definer）----------
-- 匿名用户只能"插入一条 pending 申请"；此处做后端校验 + 限流 + 去重
create or replace function public.submit_loan_request(
  p_applicant text,
  p_amount    numeric,
  p_currency  text default 'CIS',
  p_term_days integer default null,
  p_purpose   text default null
) returns bigint
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_id bigint;
  v_cur text;
  v_bank_currency text;
  v_app text;
  v_amount numeric;
  v_bucket timestamptz;
  v_count integer;
begin
  if not coalesce((select accepting_loans from public.bank_state where id = 1), true) then
    raise exception '暂时停止贷款申请';
  end if;

  p_applicant := btrim(coalesce(p_applicant, ''));
  if length(p_applicant) = 0 then raise exception '用户名不能为空'; end if;
  if length(p_applicant) > 20 then raise exception '用户名不能超过20个字符'; end if;
  if p_applicant collate "C" !~ U&'^[A-Za-z0-9_ \4E00-\9FA5-]+$' then
    raise exception '用户名含非法字符';
  end if;
  v_app := lower(p_applicant);

  if p_amount is null or p_amount <= 0 then raise exception '金额必须大于0'; end if;
  if p_amount > 99999999 then raise exception '金额超出上限(最多8位)'; end if;
  v_amount := round(p_amount, 2);
  if v_amount <= 0 then raise exception '金额必须至少为 0.01'; end if;

  if p_term_days is not null then
    if p_term_days < 1 then raise exception '期限必须≥1天'; end if;
    if p_term_days > 7000 then raise exception '期限超出上限'; end if;
  end if;

  p_purpose := nullif(btrim(coalesce(p_purpose, '')), '');
  if length(coalesce(p_purpose, '')) > 200 then raise exception '用途说明不能超过200个字符'; end if;

  v_cur := upper(btrim(coalesce(p_currency, 'CIS')));
  select upper(btrim(currency)) into v_bank_currency from public.bank_state where id = 1;
  if v_cur <> coalesce(v_bank_currency, '') and v_cur not in ('CIS', 'ICA', 'NCC', 'AIC') then
    raise exception '币种非法';
  end if;

  -- 串行处理同一申请人的提交，避免并发请求同时通过 24 小时去重。
  perform pg_advisory_xact_lock(hashtextextended('submit_loan_request:' || v_app, 0));
  if exists (
    select 1 from public.loan_requests
    where lower(applicant) = v_app
      and amount = v_amount and currency = v_cur and status = 'pending'
      and created_at > now() - interval '24 hours'
  ) then
    raise exception '存在重复的待审申请';
  end if;

  -- 公开 RPC 无法验证申请人身份。只按申请名限制，避免一个额度影响全站。
  v_bucket := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  insert into public.submit_throttle (scope, bucket_start, cnt)
  values ('app:' || v_app, v_bucket, 1)
  on conflict (scope, bucket_start) do update set cnt = least(submit_throttle.cnt, 3) + 1
  returning cnt into v_count;
  if v_count > 3 then return -1; end if;

  -- 每次处理少量过期计数，跳过其他事务正在清理的行。
  with expired as (
    select scope, bucket_start from public.submit_throttle
    where bucket_start < v_bucket - interval '1 day'
    order by bucket_start
    limit 100 for update skip locked
  )
  delete from public.submit_throttle t
  using expired e
  where t.scope = e.scope and t.bucket_start = e.bucket_start;

  insert into public.loan_requests (applicant, amount, currency, term_days, purpose, status)
  values (p_applicant, v_amount, v_cur, p_term_days, p_purpose, 'pending')
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.submit_loan_request(text, numeric, text, integer, text) from public, anon, authenticated;

-- ---------- 公开视图（脱敏）----------
-- 资金公示
-- 资金公示（仅公开列：币种/总资金/未回收/可用/已收利息/更新时间）
drop view if exists public.public_bank;
create view public.public_bank as
select
  b.currency,
  c.outstanding,
  (b.total_capital - c.outstanding + c.interest_earned + f.net) as available,
  c.interest_earned,
  b.accepting_loans,
  b.updated_at
from public.bank_state b
cross join lateral (
  select
    coalesce(sum(greatest(c.amount - coalesce(c.repaid_principal, 0), 0)), 0) as outstanding,
    coalesce(sum(c.repaid_interest), 0) as interest_earned
  from public.contract_status c
  where upper(btrim(c.currency)) = upper(btrim(b.currency))
    and upper(c.payout_status) = 'FULFILLED'
    and exists (select 1 from public.loan_requests l where l.contract_id = c.contract_id)
) c
cross join lateral (
  select coalesce(sum(case when f.kind = 'inject' then f.amount else -f.amount end), 0) as net
  from public.fund_flows f
  where f.kind in ('inject', 'withdraw') and upper(btrim(f.currency)) = upper(btrim(b.currency))
) f
where b.id = 1;

-- 公网可见的资金流向（隐藏内部字段）
drop view if exists public.public_fund_flows;
create view public.public_fund_flows as
select f.id, f.kind, f.direction, f.amount, f.counterparty, f.contract_no, f.note, f.occurred_at,
       case when f.kind in ('inject', 'withdraw') then f.currency else c.currency end as currency
from public.fund_flows f
left join public.contract_status c on c.contract_id = f.contract_id
order by f.occurred_at desc, f.id desc;

-- 贷款/合同公示（展示游戏内短合同号 + 分期进度；用途/期限供详情面板使用）
drop view if exists public.public_loans;
create view public.public_loans as
select
  l.id,
  l.applicant,
  l.amount,
  l.currency,
  l.term_days,
  l.purpose,
  l.status,
  l.admin_note,
  c.local_id            as contract_no,
  c.fio_status,
  c.payout_status,
  c.installments_total,
  c.installments_paid,
  c.repaid_principal,
  c.repaid_interest,
  c.date_due,
  l.created_at,
  l.decided_at
from public.loan_requests l
left join public.contract_status c on c.contract_id = l.contract_id;

-- ---------- 行级安全 ----------
alter table public.loan_requests   enable row level security;
alter table public.contract_status enable row level security;
alter table public.bank_state      enable row level security;
alter table public.announcements   enable row level security;
alter table public.fund_flows      enable row level security;

-- 公告：匿名可读已发布的
drop policy if exists announcements_public_read on public.announcements;
create policy announcements_public_read on public.announcements
  for select to anon, authenticated using (published = true);

-- 基础表不开任何 anon 策略 = anon 直连一律拒绝；
-- 管理员用 service key（绕过 RLS）读写。

-- ---------- 授权 ----------
grant usage on schema public to anon, authenticated;
grant select on public.public_bank  to anon, authenticated;
grant select on public.public_loans to anon, authenticated;
grant select on public.announcements to anon, authenticated;
grant select on public.public_fund_flows to anon, authenticated;

-- 明确收回 anon 对基础表的直接权限
revoke all on public.loan_requests   from anon;
revoke all on public.contract_status from anon;
revoke all on public.bank_state      from anon;

-- 管理端（Secret key -> service_role）需要读写基础表
grant usage on schema public to service_role;
grant select, insert, update, delete on public.loan_requests   to service_role;
grant select, insert, update, delete on public.contract_status to service_role;
grant select, insert, update, delete on public.bank_state      to service_role;
grant select, insert, update, delete on public.announcements   to service_role;
grant select, insert, update, delete on public.fund_flows      to service_role;
grant usage, select on all sequences in schema public to service_role;
grant select on public.public_bank  to service_role;
grant select on public.public_loans to service_role;
grant select on public.public_fund_flows to service_role;
grant execute on function public.submit_loan_request(text, numeric, text, integer, text) to service_role;

-- 提示 PostgREST 重新加载 schema
-- 客户账户独立于本机管理员，首次通过 Atlasaio 鉴权时自动创建。
create schema if not exists bank_auth;
revoke all on schema bank_auth from public, anon, authenticated;
create table if not exists bank_auth.accounts (
  id uuid primary key default gen_random_uuid(),
  enabled boolean not null default true
);
-- 旧版账户保留原 UUID 和停用检查。新账户由登录服务创建，无需邮箱。
alter table bank_auth.accounts add column if not exists legacy_user_id uuid references auth.users(id) on delete restrict;
do $$
begin
  if exists (select 1 from pg_constraint where conrelid='bank_auth.accounts'::regclass
             and conname='accounts_id_fkey') then
    update bank_auth.accounts set legacy_user_id=id;
    alter table bank_auth.accounts drop constraint accounts_id_fkey;
    alter table bank_auth.accounts alter column id set default gen_random_uuid();
  end if;
end $$;
create or replace view bank_auth.active_accounts as
  select a.id from bank_auth.accounts a left join auth.users u on u.id = a.legacy_user_id
  where a.enabled and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now());

create table if not exists bank_auth.identities (
  account_id uuid not null references bank_auth.accounts(id),
  issuer text not null check (issuer = 'https://prun.atlasaio.com'),
  subject text not null check (subject ~ '^[1-9][0-9]{0,19}$'),
  username text not null
);
do $$
begin
  if exists (select 1 from bank_auth.identities group by issuer, subject having count(*) > 1)
     or exists (select 1 from bank_auth.identities group by issuer, account_id having count(*) > 1)
  then raise exception 'Atlasaio 绑定重复，请人工核查原记录'; end if;
end $$;
create unique index if not exists identity_owner on bank_auth.identities(issuer, subject);
create unique index if not exists account_identity on bank_auth.identities(issuer, account_id);

-- 只允许客户服务在验证 Atlasaio 身份后调用。与会话轮换共用事务。
create or replace function bank_auth.resolve_atlasaio(p_subject text, p_username text)
returns uuid language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_issuer constant text := 'https://prun.atlasaio.com';
  v_account uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(v_issuer || ':' || p_subject, 0));
  select account_id into v_account from bank_auth.identities
    where issuer=v_issuer and subject=p_subject for update;
  if not found then
    insert into bank_auth.accounts default values returning id into v_account;
    insert into bank_auth.identities(account_id, issuer, subject, username)
      values (v_account, v_issuer, p_subject, p_username);
  else
    -- 必须先查完整关联，再检查停用状态，防止给停用客户另建账户。
    perform 1 from bank_auth.accounts a join bank_auth.active_accounts v using(id)
      where a.id=v_account and a.enabled for update of a;
    if not found then return null; end if;
    update bank_auth.identities set username=p_username
      where issuer=v_issuer and subject=p_subject and username is distinct from p_username;
  end if;
  return v_account;
end $$;
revoke all on function bank_auth.resolve_atlasaio(text,text) from public, anon, authenticated;

create table if not exists bank_auth.sessions (
  digest text primary key,
  account_id uuid not null references bank_auth.accounts(id),
  csrf text not null,
  expires timestamptz not null default now() + interval '8 hours'
);
-- 旧会话没有经过 Atlasaio 独立验证，不能用于新版登录。
alter table bank_auth.sessions add column if not exists atlasaio_id text;
create table if not exists bank_auth.attempts (
  state text primary key,
  proof text not null,
  verifier text not null,
  intent text not null check (intent = 'login'),
  expires timestamptz not null default now() + interval '10 minutes'
);
-- 页面与云函数跨站。一次性票据只可由发起登录的标签页兑换。
alter table bank_auth.attempts add column if not exists challenge text;
create table if not exists bank_auth.receipts (
  ticket text primary key,
  session_digest text not null references bank_auth.sessions(digest) on delete cascade,
  challenge text not null,
  expires timestamptz not null default now() + interval '60 seconds'
);
create index if not exists receipts_expiry on bank_auth.receipts(expires);
create index if not exists sessions_account on bank_auth.sessions(account_id);
create index if not exists attempts_expiry on bank_auth.attempts(expires);
create index if not exists sessions_expiry on bank_auth.sessions(expires);
create or replace function bank_auth.invalidate_sessions() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if not new.enabled then delete from bank_auth.sessions where account_id = new.id; end if;
  return new;
end $$;
drop trigger if exists disable_sessions on bank_auth.accounts;
create trigger disable_sessions after update of enabled on bank_auth.accounts
  for each row execute function bank_auth.invalidate_sessions();
-- 会话的页面凭证摘要（首页/提交接口用 Bearer 令牌，区别于 HttpOnly Cookie 的 digest）
alter table bank_auth.sessions add column if not exists page_digest text;
create unique index if not exists sessions_page_digest on bank_auth.sessions(page_digest) where page_digest is not null;

-- 贷款申请绑定客户账户（历史记录保留 NULL）
alter table public.loan_requests add column if not exists account_id uuid;
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid='public.loan_requests'::regclass
                 and conname='loan_requests_account_id_fkey') then
    alter table public.loan_requests add constraint loan_requests_account_id_fkey
      foreign key (account_id) references bank_auth.accounts(id) on delete set null;
  end if;
end $$;
create index if not exists loan_requests_account on public.loan_requests(account_id, created_at desc);

-- 已登录客户（Edge Function 验证会话后）提交贷款申请。
create or replace function bank_auth.submit_loan_request(
  p_account   uuid,
  p_applicant text,
  p_amount    numeric,
  p_currency  text default null,
  p_term_days integer default null,
  p_purpose   text default null
) returns bigint
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_id bigint;
  v_cur text;
  v_bank_currency text;
  v_app text;
  v_amount numeric;
  v_bucket timestamptz;
  v_count integer;
begin
  if not exists (select 1 from bank_auth.active_accounts where id = p_account) then
    raise exception '账户不可用';
  end if;

  if not coalesce((select accepting_loans from public.bank_state where id = 1), true) then
    raise exception '暂时停止贷款申请';
  end if;

  p_applicant := btrim(coalesce(p_applicant, ''));
  if length(p_applicant) = 0 then raise exception '用户名不能为空'; end if;
  if length(p_applicant) > 128 then raise exception '用户名过长'; end if;
  v_app := lower(p_applicant);

  if p_amount is null or p_amount <= 0 then raise exception '金额必须大于0'; end if;
  if p_amount > 99999999 then raise exception '金额超出上限(最多8位)'; end if;
  v_amount := round(p_amount, 2);
  if v_amount <= 0 then raise exception '金额必须至少为 0.01'; end if;

  if p_term_days is not null then
    if p_term_days < 1 then raise exception '期限必须≥1天'; end if;
    if p_term_days > 7000 then raise exception '期限超出上限'; end if;
  end if;

  p_purpose := nullif(btrim(coalesce(p_purpose, '')), '');
  if length(coalesce(p_purpose, '')) > 200 then raise exception '用途说明不能超过200个字符'; end if;

  v_cur := upper(btrim(coalesce(p_currency, '')));
  select upper(btrim(currency)) into v_bank_currency from public.bank_state where id = 1;
  if v_cur = '' then v_cur := coalesce(v_bank_currency, 'CIS'); end if;
  if v_cur <> coalesce(v_bank_currency, '') and v_cur not in ('CIS', 'ICA', 'NCC', 'AIC') then
    raise exception '币种非法';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('bank_loan:' || p_account::text, 0));
  if exists (
    select 1 from public.loan_requests
    where account_id = p_account
      and amount = v_amount and currency = v_cur and status = 'pending'
      and created_at > now() - interval '24 hours'
  ) then
    raise exception '存在重复的待审申请';
  end if;

  v_bucket := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  insert into public.submit_throttle (scope, bucket_start, cnt)
  values ('acct:' || p_account::text, v_bucket, 1)
  on conflict (scope, bucket_start) do update set cnt = least(submit_throttle.cnt, 3) + 1
  returning cnt into v_count;
  if v_count > 3 then return -1; end if;

  with expired as (
    select scope, bucket_start from public.submit_throttle
    where bucket_start < v_bucket - interval '1 day'
    order by bucket_start
    limit 100 for update skip locked
  )
  delete from public.submit_throttle t
  using expired e
  where t.scope = e.scope and t.bucket_start = e.bucket_start;

  insert into public.loan_requests (account_id, applicant, amount, currency, term_days, purpose, status)
  values (p_account, p_applicant, v_amount, v_cur, p_term_days, p_purpose, 'pending')
  returning id into v_id;

  return v_id;
end;
$$;
revoke all on function bank_auth.submit_loan_request(uuid, text, numeric, text, integer, text) from public, anon, authenticated;

revoke all on all tables in schema bank_auth from public, anon, authenticated;

notify pgrst, 'reload schema';
