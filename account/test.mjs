import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { accountServer } from './server.mjs';

test('isolated bank account authentication', async t => {
  const database = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(database.hostname, '127.0.0.1');
  assert.equal(database.pathname, '/bank_auth_test');
  const pool = new Pool({ connectionString: database.href });
  t.after(() => pool.end());
  const sql = text => readFileSync(new URL('../supabase/' + text + '.sql', import.meta.url), 'utf8');
  const alice = randomUUID();
  await pool.query(`create schema auth;
    create table auth.users(id uuid primary key, banned_until timestamptz, deleted_at timestamptz);
    create role anon; create role authenticated; create role service_role bypassrls;`);
  await pool.query(sql('schema'));
  await pool.query(sql('migrate'));
  const origin = 'https://bank.example.com';
  await pool.query('update bank_state set account_origin=$1 where id=1', [origin]);
  await pool.query(sql('migrate'));
  const bank = (await pool.query('select * from public_bank')).rows[0];
  assert.equal(bank.account_origin, origin);
  const subject = '1234567890123456789';
  const browserSubject = '789012345678901234';
  await pool.query('insert into bank_auth.accounts(id) values ($1)', [alice]);
  await pool.query(`insert into bank_auth.identities(account_id,issuer,subject,username)
    values ($1,'https://prun.atlasaio.com',$2,'original')`, [alice, subject]);
  await pool.query("insert into loan_requests(applicant,amount) values ('original',42)");
  const expected = (await pool.query('select * from loan_requests')).rows;
  await pool.query('create role bank_account_server');
  await pool.query(readFileSync(new URL('./grants.sql', import.meta.url), 'utf8'));
  const limited = new Pool({ connectionString: database.href, options: '-c role=bank_account_server' });
  t.after(() => limited.end());
  await assert.rejects(limited.query('select * from auth.users'), /permission denied/);

  const env = {
    BANK_ORIGIN: origin, SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture',
    FLUXER_REDIRECT_URI: origin + '/api/auth/fluxer/callback', FLUXER_CLIENT_ID: '123',
    FLUXER_CLIENT_SECRET: 'fixture-secret', FLUXER_ENABLED: 'true', FLUXER_LOGIN: 'true'
  };
  const challenges = new Map();
  let expectedRedirect = env.FLUXER_REDIRECT_URI;
  let username = 'original';
  async function mock(url, options) {
    assert.equal(options.redirect, 'error');
    if (url === 'https://prun.atlasaio.com/api/v1/oauth2/token') {
      const form = new URLSearchParams(options.body);
      const code = form.get('code');
      assert.equal(form.get('client_secret'), env.FLUXER_CLIENT_SECRET);
      assert.equal(form.get('redirect_uri'), expectedRedirect);
      assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), challenges.get(code));
      if (code === 'fail') return new Response(null, { status: 401 });
      return Response.json({ token_type: 'Bearer', access_token: code });
    }
    assert.equal(url, 'https://prun.atlasaio.com/api/v1/users/@me');
    const code = options.headers.Authorization.slice(7);
    const id = code === 'secondGrant' ? '999' : code;
    return Response.json({ id: code === 'bad' ? 123 : id, bot: code === 'bot', username });
  }
  const server = accountServer(limited, env, mock);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  function browser() {
    const jar = new Map();
    let csrf;
    async function call(path, body, from = origin) {
      const headers = { cookie: [...jar.values()].join('; '), origin: from,
        'content-type': 'application/json', 'x-csrf-token': csrf || '' };
      const res = await fetch(base + path, { redirect: 'manual', headers,
        method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
      for (const cookie of res.headers.getSetCookie()) {
        assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/i);
        const pair = cookie.split(';')[0];
        jar.set(pair.split('=')[0], pair);
      }
      return res;
    }
    async function current() {
      const data = await (await call('/api/session')).json();
      csrf = data.current?.csrf;
      return data.current;
    }
    async function start() {
      const res = await call('/api/auth/fluxer');
      const url = new URL(res.headers.get('location'));
      assert.equal(url.origin + url.pathname, 'https://prun.atlasaio.com/api/v1/oauth2/authorize');
      assert.equal(url.searchParams.get('scope'), 'identify');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      return url.searchParams;
    }
    async function finish(params, code, extra = '') {
      challenges.set(code, params.get('code_challenge'));
      const path = '/api/auth/fluxer/callback?state=' + params.get('state') + '&code=' + code + extra;
      return (await call(path)).headers.get('location');
    }
    return { call, current, start, finish, logout: () => call('/api/session/logout', {}) };
  }
  const a = browser(), b = browser();
  const paused = accountServer(limited, { ...env, FLUXER_CLIENT_SECRET: '' }, mock);
  paused.listen(0, '127.0.0.1');
  await once(paused, 'listening');
  t.after(() => paused.close());
  const fallback = await fetch('http://127.0.0.1:' + paused.address().port + '/api/session');
  assert.deepEqual(await fallback.json(), { login: false });
  for (const path of ['/', '/app.js', '/config.js', '/account', '/account.js', '/styles.css']) {
    const response = await a.call(path);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, /fixture-secret|FLUXER_CLIENT_SECRET/);
    if (path === '/config.js') assert.match(text, /"ACCOUNT_URL":"\/account"/);
  }
  for (const path of ['/.env', '/admin/', '/account/server.mjs']) {
    assert.equal((await a.call(path)).status, 404);
  }
  for (const path of ['/api/session/password', '/api/session/fluxer', '/api/register']) {
    assert.equal((await a.call(path, {})).status, 404);
  }
  await assert.rejects(limited.query('insert into bank_auth.accounts default values'), /permission denied/);
  await assert.rejects(limited.query('update bank_auth.identities set username=null'), /permission denied/);
  await assert.rejects(limited.query('insert into bank_auth.identities default values'), /permission denied/);
  const expired = await a.start();
  await pool.query("update bank_auth.attempts set expires=now()-interval '1 minute'");
  assert.equal(await a.finish(expired, subject), '/account#expired');
  const first = await a.start(), second = await a.start();
  assert.equal(await b.finish(first, subject), '/account#expired');
  assert.equal(await a.finish(first, 'fail'), '/account#provider');
  assert.equal(await a.finish(second, 'bad'), '/account#provider');
  assert.equal(await a.finish(await a.start(), 'bot'), '/account#provider');
  assert.equal(await a.finish(await a.start(), subject, '&code=duplicate'), '/account#expired');
  const cancelled = await a.start();
  const cancel = await a.call('/api/auth/fluxer/callback?error=access_denied&state=' + cancelled.get('state'));
  assert.equal(cancel.headers.get('location'), '/account#cancel');
  assert.equal((await pool.query('select * from bank_auth.accounts')).rowCount, 1);
  // Two first logins with the same ID and an existing user's display name.
  const starts = await Promise.all([a.start(), b.start()]);
  const results = await Promise.all([a.finish(starts[0], '999'), b.finish(starts[1], 'secondGrant')]);
  assert.deepEqual(results, ['/account#signedin', '/account#signedin']);
  const sessions = (await Promise.all([a.current(), b.current()])).filter(Boolean);
  assert.equal(sessions.length, 1);
  assert.notEqual(sessions[0].id, alice);
  assert.equal((await pool.query('select * from bank_auth.accounts')).rowCount, 2);
  assert.equal((await pool.query('select * from bank_auth.identities')).rowCount, 2);
  await Promise.all([a.logout(), b.logout()]);
  username = 'renamed';
  const retry = await a.start();
  assert.equal(await a.finish(retry, subject), '/account#signedin');
  assert.equal(await a.finish(retry, subject), '/account#expired');
  assert.equal((await a.current()).username, username);
  assert.equal((await a.current()).id, alice);
  assert.equal((await a.call('/api/session/logout', {}, 'https://other.example')).status, 403);
  const fresh = browser();
  assert.equal(await fresh.finish(await fresh.start(), subject), '/account#signedin');
  assert.equal(await a.current(), undefined);
  await pool.query('update bank_auth.accounts set enabled=false where id=$1', [alice]);
  assert.equal(await fresh.current(), undefined);
  assert.equal(await fresh.finish(await fresh.start(), subject), '/account#denied');
  assert.deepEqual((await pool.query('select * from loan_requests')).rows, expected);

  if (process.env.TEST_BROWSER) {
    await t.test('bank → Atlasaio → logout → same account', async t => {
      const { chromium } = await import('playwright-core');
      const chrome = await chromium.launch({
        executablePath: process.env.TEST_BROWSER,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server']
      });
      t.after(() => chrome.close());
      const socket = createServer();
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
      const port = socket.address().port;
      const home = 'http://127.0.0.1:' + port;
      const redirect = home + '/api/auth/fluxer/callback';
      expectedRedirect = redirect;
      const local = accountServer(limited, { ...env, BANK_ORIGIN: home, FLUXER_REDIRECT_URI: redirect }, mock);
      await new Promise(resolve => socket.close(resolve));
      local.listen(port, '127.0.0.1');
      await once(local, 'listening');
      t.after(() => local.close());

      const page = await chrome.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const code = browserSubject;
      const pages = 'https://assnew.github.io';
      const staticFiles = new Map([
        ['/', 'index.html'], ['/styles.css', 'styles.css'], ['/app.js', 'app.js'], ['/config.js', 'config.js']
      ]);
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === home) return route.continue();
        if (url.origin === pages && staticFiles.has(url.pathname)) {
          const file = new URL('../' + staticFiles.get(url.pathname), import.meta.url);
          return route.fulfill({ path: fileURLToPath(file) });
        }
        if (url.hostname.endsWith('.supabase.co')) {
          return route.fulfill({
            headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'apikey, authorization' },
            json: url.pathname === '/rest/v1/public_bank' ? [bank] : []
          });
        }
        if (url.origin === origin && url.pathname === '/api/auth/fluxer') {
          return route.fulfill({ status: 302, headers: { location: home + '/api/auth/fluxer' } });
        }
        if (url.href.startsWith('https://prun.atlasaio.com/api/v1/oauth2/authorize?')) {
          assert.equal(url.searchParams.get('redirect_uri'), redirect);
          challenges.set(code, url.searchParams.get('code_challenge'));
          const target = redirect + '?state=' + url.searchParams.get('state') + '&code=' + code;
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<a href="' + target + '">同意授权</a>' });
        }
        return route.abort();
      });
      const click = name => page.getByText(name, { exact: true }).click();
      await page.goto(pages);
      await click('Atlasaio 登录');
      await click('同意授权');
      await page.getByText('登录成功。').waitFor();
      assert.equal(await page.locator('input, form, #bind').count(), 0);
      const browserUser = await page.locator('#number').textContent();
      assert.match(browserUser, /^[0-9a-f-]{36}$/);
      assert.equal((await pool.query('select account_id from bank_auth.identities where subject=$1',
        [browserSubject])).rows[0].account_id, browserUser);
      await click('返回银行公示页');
      await page.waitForURL(pages + '/');
      await click('Atlasaio 登录');
      await click('退出登录');
      await click('使用 Atlasaio 登录');
      await click('同意授权');
      await page.getByText('登录成功。').waitFor();
      assert.equal(await page.locator('#number').textContent(), browserUser);
      assert.equal(page.url(), home + '/account');
      assert.deepEqual(errors, []);
    });
  }
});
