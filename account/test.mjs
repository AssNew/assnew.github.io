import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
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
  const bob = randomUUID();
  await pool.query(`create schema auth;
    create table auth.users(id uuid primary key, banned_until timestamptz, deleted_at timestamptz);
    create role anon; create role authenticated; create role service_role bypassrls;`);
  await pool.query(sql('schema'));
  await pool.query(sql('migrate'));
  await pool.query(sql('migrate'));
  await pool.query('insert into auth.users(id) values ($1), ($2)', [alice, bob]);
  await pool.query('insert into bank_auth.accounts select id from auth.users');
  await pool.query("insert into loan_requests(applicant,amount) values ('original',42)");
  const expected = (await pool.query('select * from loan_requests')).rows;
  await pool.query('create role bank_account_server');
  await pool.query(readFileSync(new URL('./grants.sql', import.meta.url), 'utf8'));
  const limited = new Pool({ connectionString: database.href, options: '-c role=bank_account_server' });
  t.after(() => limited.end());
  await assert.rejects(limited.query('select * from auth.users'), /permission denied/);

  const origin = 'https://bank.example.com';
  const env = {
    BANK_ORIGIN: origin, SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'public',
    FLUXER_REDIRECT_URI: origin + '/api/auth/fluxer/callback', FLUXER_CLIENT_ID: '123',
    FLUXER_CLIENT_SECRET: 'fixture-secret', FLUXER_ENABLED: 'true', FLUXER_LOGIN: 'true'
  };
  const challenges = new Map();
  let username = 'original';
  const subject = '1234567890123456789';
  async function mock(url, options) {
    assert.equal(options.redirect, 'error');
    if (url.startsWith(env.SUPABASE_URL)) {
      const { email, password } = JSON.parse(options.body);
      if (password !== 'password') return new Response(null, { status: 400 });
      return Response.json({ user: { id: email === 'alice' ? alice : bob }, access_token: 'fixture' });
    }
    if (url.endsWith('/oauth2/token')) {
      const form = new URLSearchParams(options.body);
      const code = form.get('code');
      assert.equal(form.get('client_secret'), env.FLUXER_CLIENT_SECRET);
      assert.equal(form.get('redirect_uri'), env.FLUXER_REDIRECT_URI);
      assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), challenges.get(code));
      if (code === 'fail') return new Response(null, { status: 401 });
      return Response.json({ token_type: 'Bearer', access_token: code });
    }
    assert.equal(url, 'https://prun.atlasaio.com/api/v1/users/@me');
    const code = options.headers.Authorization.slice(7);
    const id = code === 'secondGrant' ? subject : code;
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
    async function password(email) {
      assert.equal((await call('/api/session/password', { email, password: 'password' })).status, 204);
      return current();
    }
    async function start(bind = false) {
      const res = bind ? await call('/api/session/fluxer', {}) : await call('/api/auth/fluxer');
      const url = new URL(bind ? (await res.json()).location : res.headers.get('location'));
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
    return { call, current, password, start, finish, logout: () => call('/api/session/logout', {}) };
  }
  const a = browser(), b = browser();
  const paused = accountServer(limited, { ...env, FLUXER_CLIENT_SECRET: '' }, mock);
  paused.listen(0, '127.0.0.1');
  await once(paused, 'listening');
  t.after(() => paused.close());
  const fallback = await fetch('http://127.0.0.1:' + paused.address().port + '/api/session');
  assert.deepEqual(await fallback.json(), { enabled: false, login: false });
  for (const path of ['/account', '/account.js', '/account.css']) {
    const response = await a.call(path);
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /fixture-secret|FLUXER_CLIENT_SECRET/);
  }
  assert.equal((await a.call('/api/session/password', { email: 'alice', password: 'wrong' })).status, 403);
  assert.equal((await a.password('alice')).id, alice);
  assert.equal((await a.call('/api/session/fluxer', {}, 'https://other.example')).status, 403);
  const expired = await a.start(true);
  await pool.query("update bank_auth.attempts set expires=now()-interval '1 minute'");
  assert.equal(await a.finish(expired, subject), '/account#expired');
  const first = await a.start(true), second = await a.start(true);
  assert.equal(await b.finish(first, subject), '/account#expired');
  assert.equal(await a.finish(first, 'fail'), '/account#provider');
  assert.equal(await a.finish(second, 'bad'), '/account#provider');
  assert.equal(await a.finish(await a.start(true), 'bot'), '/account#provider');
  assert.equal(await a.finish(await a.start(true), subject, '&code=duplicate'), '/account#expired');
  const cancelled = await a.start(true);
  const cancel = await a.call('/api/auth/fluxer/callback?error=access_denied&state=' + cancelled.get('state'));
  assert.equal(cancel.headers.get('location'), '/account#cancel');
  const abandoned = await a.start(true);
  await a.logout();
  assert.equal(await a.finish(abandoned, subject), '/account#expired');
  await a.password('alice');
  const switched = await a.start(true);
  await a.password('bob');
  assert.equal(await a.finish(switched, subject), '/account#expired');
  await a.password('alice');
  await b.password('bob');
  const attempts = await Promise.all([a.start(true), b.start(true)]);
  const outcomes = await Promise.all([a.finish(attempts[0], subject), b.finish(attempts[1], 'secondGrant')]);
  assert.deepEqual(outcomes.sort(), ['/account#bound', '/account#conflict']);
  const owner = (await a.current()).username ? a : b;
  const other = owner === a ? b : a;
  const id = (await owner.current()).id;
  const two = await Promise.all([other.start(true), other.start(true)]);
  const race = await Promise.all(two.map((params, i) => other.finish(params, String(i + 100))));
  assert.deepEqual(race.sort(), ['/account#bound', '/account#conflict']);
  await owner.logout();
  assert.equal(await owner.finish(await owner.start(), '999'), '/account#unbound');
  username = 'renamed';
  const retry = await owner.start();
  assert.equal(await owner.finish(retry, subject), '/account#signedin');
  assert.equal(await owner.finish(retry, subject), '/account#expired');
  assert.equal((await owner.current()).username, username);
  assert.equal((await owner.current()).id, id);
  const fresh = browser();
  assert.equal(await fresh.finish(await fresh.start(), subject), '/account#signedin');
  assert.equal(await owner.current(), undefined);
  await pool.query('update bank_auth.accounts set enabled=false where id=$1', [id]);
  assert.equal(await fresh.current(), undefined);
  assert.equal(await fresh.finish(await fresh.start(), subject), '/account#denied');
  assert.deepEqual((await pool.query('select * from loan_requests')).rows, expected);
});
