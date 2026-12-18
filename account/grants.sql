-- 在 Supabase 中创建专用登录角色 bank_account_server 后执行。
grant usage on schema bank_auth to bank_account_server;
grant select on bank_auth.active_accounts, bank_auth.accounts to bank_account_server;
revoke update(id) on bank_auth.accounts from bank_account_server;
grant select, insert, delete on bank_auth.attempts, bank_auth.sessions to bank_account_server;
revoke insert, update on bank_auth.identities from bank_account_server;
revoke update(csrf) on bank_auth.sessions from bank_account_server;
revoke update(username) on bank_auth.identities from bank_account_server;
grant select on bank_auth.identities to bank_account_server;
grant execute on function bank_auth.resolve_atlasaio(text,text) to bank_account_server;
