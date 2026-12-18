import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { createHandler } from '../supabase/functions/bank-auth/handler.mjs';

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
  const origin = 'https://assnew.github.io';
  await pool.query(sql('migrate'));
  const bank = (await pool.query('select * from public_bank')).rows[0];
  const subject = '1234567890123456789';
  const browserSubject = '789012345678901234';
  await pool.query('insert into bank_auth.accounts(id) values ($1)', [alice]);
  await pool.query(`insert into bank_auth.identities(account_id,issuer,subject,username)
    values ($1,'https://prun.atlasaio.com',$2,'original')`, [alice, subject]);
  await pool.query("insert into loan_requests(applicant,amount) values ('original',42)");
  const expected = (await pool.query('select * from loan_requests')).rows;
  const limited = new Pool({ connectionString: database.href, options: '-c role=anon' });
  t.after(() => limited.end());
  await assert.rejects(limited.query("select bank_auth.resolve_atlasaio('123','test')"), /permission denied/);

  const env = {
    SUPABASE_URL: 'https://ovsqprbaurtbsxhhevwh.supabase.co',
    FLUXER_CLIENT_ID: '123', FLUXER_CLIENT_SECRET: 'fixture-secret', FLUXER_ENABLED: 'true'
  };
  const endpoint = env.SUPABASE_URL + '/functions/v1/bank-auth';
  const expectedRedirect = endpoint + '/callback';
  const challenges = new Map();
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
  const handle = createHandler(pool, env, mock);
  const digest = value => createHash('sha256').update(value).digest('base64url');
  function browser() {
    const jar = new Map();
    const verifier = digest(randomUUID());
    const challenge = digest(verifier);
    let csrf;
    async function get(path) {
      const res = await handle(new Request(endpoint + path, {
        headers: { cookie: [...jar.values()].join('; ') }
      }));
      for (const cookie of res.headers.getSetCookie()) {
        assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/i);
        const pair = cookie.split(';')[0];
        jar.set(pair.split('=')[0], pair);
      }
      return res.headers.get('location');
    }
    async function post(path, body, from = origin) {
      return handle(new Request(endpoint + path, {
        method: 'POST', headers: { origin: from, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }));
    }
    async function current() {
      const location = await get('/resume?challenge=' + challenge);
      if (location.endsWith('#guest')) return;
      const ticket = new URL(location).hash.slice(8);
      assert.equal((await post('/session', { ticket, verifier: digest('wrong') })).status, 401);
      const res = await post('/session', { ticket, verifier });
      assert.equal(res.status, 200);
      assert.equal((await post('/session', { ticket, verifier })).status, 401);
      const data = await res.json();
      csrf = data.csrf;
      return data;
    }
    async function start() {
      const url = new URL(await get('/start?challenge=' + challenge));
      assert.equal(url.origin + url.pathname, 'https://prun.atlasaio.com/api/v1/oauth2/authorize');
      assert.equal(url.searchParams.get('scope'), 'identify');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      return url.searchParams;
    }
    async function finish(params, code, extra = '') {
      challenges.set(code, params.get('code_challenge'));
      const location = await get('/callback?state=' + params.get('state') + '&code=' + code + extra);
      assert.equal(new URL(location).origin, origin);
      return new URL(location).hash.split('=')[0];
    }
    return { get, post, current, start, finish, logout: from => post('/logout', { csrf }, from) };
  }
  const a = browser(), b = browser();
  const paused = createHandler(pool, { ...env, FLUXER_CLIENT_SECRET: '' }, mock);
  const fallback = await paused(new Request(endpoint + '/start?challenge=' + digest('test')));
  assert.equal(fallback.headers.get('location'), origin + '/account/#disabled');
  for (const path of ['/password', '/register', '/bind']) {
    assert.equal((await a.post(path, {})).status, 404);
  }
  const expired = await a.start();
  await pool.query("update bank_auth.attempts set expires=now()-interval '1 minute'");
  assert.equal(await a.finish(expired, subject), '#expired');
  const first = await a.start(), second = await a.start();
  assert.equal(await b.finish(first, subject), '#expired');
  assert.equal(await a.finish(first, 'fail'), '#provider');
  assert.equal(await a.finish(second, 'bad'), '#provider');
  assert.equal(await a.finish(await a.start(), 'bot'), '#provider');
  assert.equal(await a.finish(await a.start(), subject, '&code=duplicate'), '#expired');
  const cancelled = await a.start();
  const cancel = await a.get('/callback?error=access_denied&state=' + cancelled.get('state'));
  assert.equal(cancel, origin + '/account/#cancel');
  assert.equal((await pool.query('select * from bank_auth.accounts')).rowCount, 1);
  // Two first logins with the same ID and an existing user's display name.
  const starts = await Promise.all([a.start(), b.start()]);
  const results = await Promise.all([a.finish(starts[0], '999'), b.finish(starts[1], 'secondGrant')]);
  assert.deepEqual(results, ['#ticket', '#ticket']);
  const sessions = (await Promise.all([a.current(), b.current()])).filter(Boolean);
  assert.equal(sessions.length, 1);
  assert.notEqual(sessions[0].id, alice);
  assert.equal((await pool.query('select * from bank_auth.accounts')).rowCount, 2);
  assert.equal((await pool.query('select * from bank_auth.identities')).rowCount, 2);
  await Promise.all([a.logout(), b.logout()]);
  username = 'renamed';
  const retry = await a.start();
  assert.equal(await a.finish(retry, subject), '#ticket');
  assert.equal(await a.finish(retry, subject), '#expired');
  assert.equal((await a.current()).username, username);
  assert.equal((await a.current()).id, alice);
  assert.equal((await a.logout('https://other.example')).status, 403);
  const fresh = browser();
  assert.equal(await fresh.finish(await fresh.start(), subject), '#ticket');
  assert.equal(await a.current(), undefined);
  await pool.query('update bank_auth.accounts set enabled=false where id=$1', [alice]);
  assert.equal(await fresh.current(), undefined);
  assert.equal(await fresh.finish(await fresh.start(), subject), '#denied');
  assert.deepEqual((await pool.query('select * from loan_requests')).rows, expected);

  if (process.env.TEST_BROWSER) {
    await t.test('bank → Atlasaio → logout → same account', async t => {
      const { chromium } = await import('playwright-core');
      const chrome = await chromium.launch({
        executablePath: process.env.TEST_BROWSER,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server']
      });
      t.after(() => chrome.close());
      const page = await chrome.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const code = browserSubject;
      const pages = origin;
      const redirect = expectedRedirect;
      const staticFiles = new Map([
        ['/account/', 'account/index.html'], ['/account/client.js', 'account/client.js'],
        ['/', 'index.html'], ['/styles.css', 'styles.css'], ['/app.js', 'app.js'], ['/config.js', 'config.js']
      ]);
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.href.startsWith(endpoint + '/')) {
          const req = route.request();
          const response = await handle(new Request(url, {
            method: req.method(), headers: await req.allHeaders(), body: req.postData() || undefined
          }));
          const headers = Object.fromEntries(response.headers);
          const cookies = response.headers.getSetCookie();
          if (cookies.length) headers['set-cookie'] = cookies.join('\n');
          return route.fulfill({ status: response.status, headers, body: await response.text() });
        }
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
      await page.reload({ waitUntil: 'commit' });
      await page.getByText('登录成功。').waitFor();
      assert.equal(await page.locator('#number').textContent(), browserUser);
      await click('返回银行公示页');
      await page.waitForURL(pages + '/');
      await click('Atlasaio 登录');
      await click('退出登录');
      await page.getByText('已退出登录。').waitFor();
      assert.equal(await page.locator('#number').textContent(), '');
      await page.reload({ waitUntil: 'commit' });
      await page.getByText('请使用 Atlasaio 登录。').waitFor();
      await click('使用 Atlasaio 登录');
      await click('同意授权');
      await page.getByText('登录成功。').waitFor();
      assert.equal(await page.locator('#number').textContent(), browserUser);
      assert.equal(page.url(), origin + '/account/');
      assert.deepEqual(errors, []);
    });
  }
});
