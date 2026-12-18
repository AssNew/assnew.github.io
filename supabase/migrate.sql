-- ============================================================
-- 增量迁移（针对已建好的库）：合同短号/分期字段 + 公告表 + 公开视图
-- 用法：Supabase -> SQL Editor -> 粘贴全文 -> Run（可重复执行）
-- ============================================================

-- 1) contract_status 新增列（游戏内短合同号 + 分期进度）
alter table public.contract_status add column if not exists local_id text;
alter table public.contract_status add column if not exists payout_status text;
alter table public.contract_status add column if not exists installments_total integer;
alter table public.contract_status add column if not exists installments_paid  integer;
alter table public.contract_status add column if not exists repaid_principal numeric(20,2);
alter table public.contract_status add column if not exists repaid_interest  numeric(20,2);
create index if not exists idx_contract_status_local_id on public.contract_status (local_id);

-- 1b) loan_requests 添加来源 IP + 限流索引
alter table public.loan_requests add column if not exists client_ip text;
alter table public.bank_state add column if not exists accepting_loans boolean not null default true;
create index if not exists idx_loan_requests_ip  on public.loan_requests (client_ip, created_at desc);
create index if not exists idx_loan_requests_app on public.loan_requests (lower(applicant), created_at desc);

-- 2) 公告表 + 触发器 + RLS
create table if not exists public.announcements (
  id          bigint generated always as identity primary key,
  title       text        not null,
  body        text        not null,
  pinned      boolean     not null default false,
  published   boolean     not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create or replace function public.touch_updated_at()
returns trigger as $$
begin new.updated_at = now(); return new; end;
$$ language plpgsql;

drop trigger if exists trg_ann_touch on public.announcements;
create trigger trg_ann_touch before update on public.announcements
  for each row execute function public.touch_updated_at();

alter table public.announcements enable row level security;
drop policy if exists announcements_public_read on public.announcements;
create policy announcements_public_read on public.announcements
  for select to anon, authenticated using (published = true);

-- 2b) 资金流水表
create table if not exists public.fund_flows (
  id             bigint generated always as identity primary key,
  kind           text not null check (kind in ('disburse','repay','inject','withdraw')),
  direction      text not null check (direction in ('in','out')),
  amount         numeric(20,2) not null default 0,
  principal_part numeric(20,2),
  counterparty   text,
  contract_no    text,
  contract_id    text,
  note           text,
  dedupe_key     text unique,
  occurred_at    timestamptz not null default now(),
  created_at     timestamptz not null default now()
);
create index if not exists idx_fund_flows_time on public.fund_flows (occurred_at desc);
alter table public.fund_flows enable row level security;

-- 2b2) 限流计数表（原子计数，防并发绕过；固定 10 分钟窗口桶）
create table if not exists public.submit_throttle (
  scope        text        not null,
  bucket_start timestamptz not null,
  cnt          integer     not null default 0,
  primary key (scope, bucket_start)
);
alter table public.submit_throttle enable row level security;

-- 2c) 提交申请 RPC（后端校验 + 限流 + 去重）
create or replace function public.submit_loan_request(
  p_applicant text,
  p_amount    numeric,
  p_currency  text default 'CIS',
  p_term_days integer default null,
  p_purpose   text default null
) returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
  v_cur text;
  v_bank_currency text;
  v_allowed text[] := array['CIS','ICA','NCC','AIC'];
  v_ip text := '';
  v_hdr json;
  v_bucket timestamptz;
  v_gbucket timestamptz;
  v_n int;
begin
  if not coalesce((select accepting_loans from public.bank_state where id = 1), true) then
    raise exception '暂时停止贷款申请';
  end if;

  p_applicant := btrim(coalesce(p_applicant, ''));
  if length(p_applicant) = 0 then raise exception '用户名不能为空'; end if;
  if length(p_applicant) > 20 then raise exception '用户名不能超过20个字符'; end if;
  if p_applicant !~ '^[A-Za-z0-9_\- \u4e00-\u9fa5]+$' then raise exception '用户名含非法字符'; end if;

  if p_amount is null or p_amount <= 0 then raise exception '金额必须大于0'; end if;
  if p_amount > 99999999 then raise exception '金额超出上限(最多8位)'; end if;

  if p_term_days is not null then
    if p_term_days < 1 then raise exception '期限必须≥1天'; end if;
    if p_term_days > 7000 then raise exception '期限超出上限'; end if;
  end if;

  p_purpose := nullif(btrim(coalesce(p_purpose, '')), '');
  if length(coalesce(p_purpose, '')) > 200 then raise exception '用途说明不能超过200个字符'; end if;

  v_cur := upper(btrim(coalesce(p_currency, 'CIS')));
  select upper(currency) into v_bank_currency from public.bank_state where id = 1;
  if v_cur <> coalesce(v_bank_currency, '') and not (v_cur = any(v_allowed)) then raise exception '币种非法'; end if;

  -- 去重（计数之前）
  select count(*) into v_n from public.loan_requests
    where lower(applicant) = lower(p_applicant)
      and amount = p_amount and status = 'pending'
      and created_at > now() - interval '24 hours';
  if v_n > 0 then raise exception '存在重复的待审申请'; end if;

  begin
    v_hdr := nullif(current_setting('request.headers', true), '')::json;
    v_ip := coalesce(
      nullif(btrim(v_hdr ->> 'cf-connecting-ip'), ''),
      nullif(btrim(v_hdr ->> 'x-real-ip'), ''),
      nullif(btrim(split_part(coalesce(v_hdr ->> 'x-forwarded-for', ''), ',', 1)), '')
    );
  exception when others then v_hdr := null;
  end;

  v_bucket := to_timestamp(floor(extract(epoch from now()) / 600) * 600);

  if v_ip is not null and v_ip <> '' then
    insert into public.submit_throttle (scope, bucket_start, cnt)
    values ('ip:' || v_ip, v_bucket, 1)
    on conflict (scope, bucket_start) do update set cnt = submit_throttle.cnt + 1
    returning cnt into v_n;
    if v_n > 5 then return -1; end if;
  end if;

  insert into public.submit_throttle (scope, bucket_start, cnt)
  values ('app:' || lower(p_applicant), v_bucket, 1)
  on conflict (scope, bucket_start) do update set cnt = submit_throttle.cnt + 1
  returning cnt into v_n;
  if v_n > 3 then return -1; end if;

  v_gbucket := to_timestamp(floor(extract(epoch from now()) / 1800) * 1800);
  insert into public.submit_throttle (scope, bucket_start, cnt)
  values ('global', v_gbucket, 1)
  on conflict (scope, bucket_start) do update set cnt = submit_throttle.cnt + 1
  returning cnt into v_n;
  if v_n > 5 then return -2; end if;

  insert into public.loan_requests (applicant, amount, currency, term_days, purpose, status, client_ip)
  values (p_applicant, p_amount, v_cur, p_term_days, p_purpose, 'pending', v_ip)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.submit_loan_request(text, numeric, text, integer, text) from public;
grant execute on function public.submit_loan_request(text, numeric, text, integer, text) to anon, authenticated, service_role;

-- 3) 刷新公开视图：展示游戏内短合同号 + 分期进度（用途/期限仍返回，供详情面板使用）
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

-- 3b) 资金公示视图（仅公开列：币种/总资金/未回收/可用/已收利息/更新时间）
drop view if exists public.public_bank;
create view public.public_bank as
select
  b.currency,
  c.outstanding,
  (b.total_capital - c.outstanding + c.interest_earned + coalesce(f.inject, 0) - coalesce(f.withdraw, 0)) as available,
  c.interest_earned,
  b.accepting_loans,
  b.updated_at
from public.bank_state b
cross join (
  select
    coalesce(sum(case when upper(payout_status) = 'FULFILLED' then greatest(amount - coalesce(repaid_principal, 0), 0) else 0 end), 0) as outstanding,
    coalesce(sum(coalesce(repaid_interest, 0)), 0) as interest_earned
  from public.contract_status c
  where exists (select 1 from public.loan_requests l where l.contract_id = c.contract_id)
) c
cross join (
  select
    sum(case when kind = 'inject'   then amount else 0 end) as inject,
    sum(case when kind = 'withdraw' then amount else 0 end) as withdraw
  from public.fund_flows
) f
where b.id = 1;

-- 3c) 公网可见的资金流向（隐藏内部字段）
drop view if exists public.public_fund_flows;
create view public.public_fund_flows as
select id, kind, direction, amount, counterparty, contract_no, note, occurred_at
from public.fund_flows
order by occurred_at desc, id desc;

-- 4) 权限
grant select on public.public_bank  to anon, authenticated;
grant select on public.public_loans to anon, authenticated;
grant select on public.public_fund_flows to anon, authenticated;
grant select on public.public_bank  to service_role;
grant select on public.announcements to anon, authenticated;
grant select, insert, update, delete on public.announcements to service_role;
grant select, insert, update, delete on public.fund_flows to service_role;
grant select on public.public_fund_flows to service_role;
grant usage, select on all sequences in schema public to service_role;

notify pgrst, 'reload schema';
