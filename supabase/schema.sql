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
  request_id     bigint references public.loan_requests(id) on delete set null,
  fio_status     text,                                   -- FIO 原始 Status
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
create or replace view public.public_bank as
select
  b.currency,
  b.total_capital,
  coalesce((select sum(l.amount) from public.loan_requests l where l.status = 'approved'), 0) as disbursed,
  b.total_capital - coalesce((select sum(l.amount) from public.loan_requests l where l.status = 'approved'), 0) as available,
  b.fio_liquid,
  b.last_fio_sync,
  b.updated_at
from public.bank_state b
where b.id = 1;

-- 贷款/合同公示（合同号打码，不暴露联系方式）
create or replace view public.public_loans as
select
  l.id,
  l.applicant,
  l.amount,
  l.currency,
  l.term_days,
  l.purpose,
  l.status,
  case
    when l.contract_id is null then null
    else left(l.contract_id, 4) || '****' || right(l.contract_id, 4)
  end as contract_masked,
  c.fio_status,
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

-- 基础表不开任何 anon 策略 = anon 直连一律拒绝；
-- 管理员用 service key（绕过 RLS）读写。

-- ---------- 授权 ----------
grant usage on schema public to anon, authenticated;
grant select on public.public_bank  to anon, authenticated;
grant select on public.public_loans to anon, authenticated;

-- 明确收回 anon 对基础表的直接权限
revoke all on public.loan_requests   from anon;
revoke all on public.contract_status from anon;
revoke all on public.bank_state      from anon;

-- 提示 PostgREST 重新加载 schema
notify pgrst, 'reload schema';
