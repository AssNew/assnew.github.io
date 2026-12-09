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
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  decided_at   timestamptz
);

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
  occurred_at    timestamptz not null default now(),
  created_at     timestamptz not null default now()
);
create index if not exists idx_fund_flows_time on public.fund_flows (occurred_at desc);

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
-- 让匿名用户只能"插入一条 pending 申请"，无法篡改状态 / 合同号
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
begin
  if p_applicant is null or length(btrim(p_applicant)) = 0 then
    raise exception '申请人不能为空';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 1000000000000 then
    raise exception '金额无效';
  end if;

  insert into public.loan_requests (applicant, amount, currency, term_days, purpose, status)
  values (
    left(btrim(p_applicant), 120),
    p_amount,
    coalesce(nullif(btrim(p_currency), ''), 'CIS'),
    p_term_days,
    left(p_purpose, 500),
    'pending'
  )
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.submit_loan_request(text, numeric, text, integer, text) from public;
grant execute on function public.submit_loan_request(text, numeric, text, integer, text) to anon, authenticated;

-- ---------- 公开视图（脱敏）----------
-- 资金公示
-- 资金公示（流入口径：总资金 - 未回收 + 利息 + 注资 - 提取）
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

-- 公网可见的资金流向（隐藏内部字段）
drop view if exists public.public_fund_flows;
create view public.public_fund_flows as
select id, kind, direction, amount, counterparty, contract_no, note, occurred_at
from public.fund_flows
order by occurred_at desc, id desc;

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
notify pgrst, 'reload schema';
