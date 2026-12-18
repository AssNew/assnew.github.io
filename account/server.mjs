import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse, serialize } from 'cookie';
import { Pool } from 'pg';
import * as oauth from 'oauth4webapi';

const issuer = 'https://prun.atlasaio.com';
const api = issuer + '/api/v1';
const provider = { issuer, token_endpoint: api + '/oauth2/token' };
const callback = '/api/auth/fluxer/callback';
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const page = readFileSync(new URL('./index.html', import.meta.url));
const script = readFileSync(new URL('./client.js', import.meta.url));
const css = readFileSync(new URL('../styles.css', import.meta.url));
const home = readFileSync(new URL('../index.html', import.meta.url));
const bankScript = readFileSync(new URL('../app.js', import.meta.url));
const publicConfig = readFileSync(new URL('../config.js', import.meta.url), 'utf8');

function check(condition, reason = 'invalid') {
  if (!condition) throw new Error(reason);
}

async function transaction(pool, action) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const result = await action(conn);
    await conn.query('COMMIT');
    return result;
  } catch (error) {
    await conn.query('ROLLBACK');
    throw error;
  } finally {
    conn.release();
  }
}

async function session(db, digest) {
  const result = await db.query(
    `select a.id, s.csrf, i.username from bank_auth.sessions s
     join bank_auth.active_accounts a on a.id=s.account_id
     join bank_auth.identities i on i.account_id=a.id and i.subject=s.atlasaio_id
     where s.digest=$1 and s.expires>clock_timestamp() and i.issuer=$2 and i.approved`,
    [digest, issuer]);
  return result.rows[0];
}

async function signIn(db, identity) {
  const approved = await db.query(
    `select a.id from bank_auth.accounts a
     join bank_auth.active_accounts v using(id)
     join bank_auth.identities i on i.account_id=a.id
     where a.enabled and i.issuer=$1 and i.subject=$2 and i.approved
     for update of a, i`, [issuer, identity.id]);
  check(approved.rowCount === 1, 'denied');
  const accountId = approved.rows[0].id;
  await db.query('update bank_auth.identities set username=$1 where account_id=$2 and issuer=$3',
    [identity.username, accountId, issuer]);
  await db.query('delete from bank_auth.sessions where account_id=$1', [accountId]);
  const token = random();
  await db.query('insert into bank_auth.sessions(digest,account_id,csrf,atlasaio_id) values ($1,$2,$3,$4)',
    [hash(token), accountId, random(), identity.id]);
  return token;
}

export function accountServer(pool, env, request = fetch) {
  const origin = new URL(env.BANK_ORIGIN);
  check(origin.origin === env.BANK_ORIGIN && (origin.protocol === 'https:' ||
    (origin.protocol === 'http:' && origin.hostname === '127.0.0.1')));
  const auth = new URL(env.SUPABASE_URL);
  check(auth.protocol === 'https:' && env.SUPABASE_PUBLISHABLE_KEY?.startsWith('sb_publishable_'));
  // 同源首页和登录使用同一 Supabase 项目。仅把公开配置交给浏览器。
  const browserConfig = publicConfig + '\nObject.assign(window.APP_CONFIG, ' + JSON.stringify({
    SUPABASE_URL: auth.origin,
    SUPABASE_PUBLISHABLE_KEY: env.SUPABASE_PUBLISHABLE_KEY,
    ACCOUNT_URL: '/account'
  }) + ');';
  const client = { client_id: env.FLUXER_CLIENT_ID };
  const redirect = env.FLUXER_REDIRECT_URI;
  const enabled = Boolean(client.client_id && env.FLUXER_CLIENT_SECRET &&
    redirect === origin.origin + callback && env.FLUXER_ENABLED === 'true');
  const login = enabled && env.FLUXER_LOGIN !== 'false';
  const secure = origin.protocol === 'https:';
  const prefix = secure ? '__Host-' : '';
  const sid = prefix + 'bank';
  const upstream = (url, options) => request(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(8000)
  });

  async function identify(params, attempt) {
    const validated = oauth.validateAuthResponse(provider, client, params, attempt.state);
    const response = await oauth.authorizationCodeGrantRequest(provider, client,
      oauth.ClientSecretPost(env.FLUXER_CLIENT_SECRET), validated, redirect, attempt.verifier,
      { [oauth.customFetch]: upstream });
    check(response.status === 200, 'provider');
    const tokens = await oauth.processAuthorizationCodeResponse(provider, client, response);
    check(tokens.token_type === 'bearer' && /^[A-Za-z0-9._~+/-]+=*$/.test(tokens.access_token) &&
      (tokens.expires_in === undefined || tokens.expires_in > 0), 'provider');
    const user = await upstream(api + '/users/@me', {
      headers: { Authorization: 'Bearer ' + tokens.access_token }
    });
    check(user.ok, 'provider');
    const profile = await user.json();
    check(typeof profile.id === 'string' && /^[1-9][0-9]{0,19}$/.test(profile.id) &&
      BigInt(profile.id) <= 18446744073709551615n && !profile.bot && !profile.system &&
      typeof profile.username === 'string' && profile.username.trim() && profile.username.length <= 128, 'provider');
    return { id: profile.id, username: profile.username };
  }

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body = '', type = 'text/plain') => {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(body);
    };
    const go = location => {
      res.setHeader('Location', location);
      send(303);
    };
    const cookie = (name, value, maxAge) => res.appendHeader('Set-Cookie',
      serialize(name, value, { path: '/', secure, httpOnly: true, sameSite: 'lax', maxAge }));
    const result = code => go('/account#' + code);
    let stage = 'invalid';
    try {
      const { pathname, searchParams: params } = new URL(req.url, origin);
      const route = req.method + ' ' + pathname;
      if (route === 'GET /' || route === 'GET /index.html') {
        res.setHeader('Content-Security-Policy',
          `default-src 'self'; connect-src 'self' ${auth.origin}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
        return send(200, home, 'text/html');
      }
      if (route === 'GET /app.js') return send(200, bankScript, 'text/javascript');
      if (route === 'GET /config.js') return send(200, browserConfig, 'text/javascript');
      if (route === 'GET /styles.css') return send(200, css, 'text/css');
      if (route === 'GET /account') return send(200, page, 'text/html');
      if (route === 'GET /account.js') return send(200, script, 'text/javascript');
      if (!pathname.startsWith('/api/')) return send(404);
      const cookies = parse(req.headers.cookie || '');
      const previous = hash(cookies[sid] || '');
      const current = await session(pool, previous);
      if (route === 'GET /api/session') {
        return send(200, JSON.stringify({ current, login }), 'application/json');
      }
      if (route === 'POST /api/session/logout') {
        check(req.headers.origin === origin.origin);
        check(current && req.headers['x-csrf-token'] === current.csrf);
        await pool.query('delete from bank_auth.sessions where digest=$1', [previous]);
        cookie(sid, '', 0);
        return send(204);
      }
      if (route === 'GET /api/auth/fluxer') {
        if (current) return go('/account');
        if (!login) return result('invalid');
        const state = oauth.generateRandomState();
        const proof = random();
        const verifier = oauth.generateRandomCodeVerifier();
        await pool.query('delete from bank_auth.attempts where expires<=now()');
        await pool.query('delete from bank_auth.sessions where expires<=now()');
        await pool.query(`insert into bank_auth.attempts(state,proof,verifier,intent)
          values ($1,$2,$3,'login')`, [state, hash(proof), verifier]);
        cookie(prefix + 'flow-' + state, proof, 600);
        const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect,
          response_type: 'code', scope: 'identify', state, code_challenge_method: 'S256',
          code_challenge: await oauth.calculatePKCECodeChallenge(verifier) });
        const location = api + '/oauth2/authorize?' + query;
        return go(location);
      }
      if (route !== 'GET ' + callback) return send(404);
      stage = 'expired';
      const state = params.get('state');
      check(enabled && /^[\w-]{43}$/.test(state) && params.getAll('state').length === 1);
      const key = prefix + 'flow-' + state;
      const proof = cookies[key];
      check(proof);
      cookie(key, '', 0);
      const consumed = await pool.query(`delete from bank_auth.attempts where state=$1 and proof=$2
        and expires>now() returning *`, [state, hash(proof)]);
      const attempt = consumed.rows[0];
      check(attempt && new Set(params.keys()).size === params.size);
      check(attempt.intent === 'login' && login && !current);
      if (params.has('error')) return result(params.get('error') === 'access_denied' ? 'cancel' : 'provider');
      check(/^[!-~]{1,2048}$/.test(params.get('code') || ''));
      stage = 'provider';
      const identity = await identify(params, attempt);
      const token = await transaction(pool, db => signIn(db, identity));
      cookie(sid, token, 28800);
      console.info('account.login.success');
      return result('signedin');
    } catch (err) {
      const reason = err.message === 'denied' ? 'denied' : stage;
      console.warn('account.request.' + reason);
      if (req.method === 'GET' && stage !== 'invalid') return result(reason);
      if (req.method === 'GET') return send(503);
      return send(403, reason);
    }
  });
}

if (import.meta.main) {
  if (!process.env.DATABASE_URL) throw new Error('缺少 DATABASE_URL');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  pool.on('error', () => console.warn('account.database.unavailable'));
  const server = accountServer(pool, process.env);
  try {
    await session(pool, hash(''));
    await pool.query('select state from bank_auth.attempts limit 0');
  } catch {
    await pool.end();
    throw new Error('账户数据库不可用，请检查 DATABASE_URL、数据库迁移和 account/grants.sql');
  }
  server.listen(Number(process.env.PORT || 8790), '127.0.0.1', () => {
    console.info('银行首页 ' + process.env.BANK_ORIGIN);
  });
}
