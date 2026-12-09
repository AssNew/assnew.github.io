-- ============================================================
-- 权限修复：让 Secret key 对应的角色能读写基础表
-- 用法：Supabase -> SQL Editor -> 粘贴全文 -> Run
-- ============================================================

-- 给 service_role（新版 Secret key 对应的角色）授权
grant usage on schema public to service_role;

grant select, insert, update, delete on public.loan_requests   to service_role;
grant select, insert, update, delete on public.contract_status to service_role;
grant select, insert, update, delete on public.bank_state      to service_role;

grant usage, select on all sequences in schema public to service_role;

grant select on public.public_bank  to service_role;
grant select on public.public_loans to service_role;

grant execute on function public.submit_loan_request(text, numeric, text, integer, text) to service_role;

-- 诊断：返回当前请求实际使用的数据库角色（用于确认 Secret key 映射到哪个角色）
create or replace function public.whoami() returns text
language sql
security definer
as $$ select current_user $$;

grant execute on function public.whoami() to public;

notify pgrst, 'reload schema';
