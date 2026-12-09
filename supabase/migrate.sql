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
  c.local_id            as contract_no,
  c.fio_status,
  c.payout_status,
  c.installments_total,
  c.installments_paid,
  c.repaid_principal,
  c.repaid_interest,
  c.date_due,
  c.last_synced_at,
  l.created_at,
  l.decided_at
from public.loan_requests l
left join public.contract_status c on c.contract_id = l.contract_id;

-- 3b) 资金公示视图（流入口径：总资金 - 未回收 + 利息 + 注资 - 提取）
drop view if exists public.public_bank;
create view public.public_bank as
select
  b.currency,
  b.total_capital,
  c.outstanding,
  (b.total_capital - c.outstanding + c.interest_earned + coalesce(f.inject, 0) - coalesce(f.withdraw, 0)) as available,
  c.disbursed,
  c.repaid_principal,
  c.interest_earned,
  coalesce(f.inject, 0) as injected,
  coalesce(f.withdraw, 0) as withdrawn,
  b.fio_liquid,
  b.last_fio_sync,
  b.updated_at
from public.bank_state b
cross join (
  select
    coalesce(sum(case when upper(payout_status) = 'FULFILLED' then amount else 0 end), 0) as disbursed,
    coalesce(sum(case when upper(payout_status) = 'FULFILLED' then greatest(amount - coalesce(repaid_principal, 0), 0) else 0 end), 0) as outstanding,
    coalesce(sum(coalesce(repaid_principal, 0)), 0) as repaid_principal,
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
