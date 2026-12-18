import { randomBytes, createHash } from 'node:crypto';
import { parse, serialize } from 'cookie';
import * as oauth from 'oauth4webapi';

const issuer = 'https://prun.atlasaio.com';
const api = issuer + '/api/v1';
const provider = { issuer, token_endpoint: api + '/oauth2/token' };
const bank = 'https://assnew.github.io';
const account = bank + '/account/?v=20261219c';
const random = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
const valid = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const cookie = (name, value, maxAge) => serialize('__Host-' + name, value,
  { httpOnly: true, secure: true, path: '/', sameSite: 'lax', maxAge });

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


async function signIn(db, identity) {
  const result = await db.query('select bank_auth.resolve_atlasaio($1,$2) as id',
    [identity.id, identity.username]);
  const accountId = result.rows[0].id;
  check(accountId, 'denied');
  await db.query('delete from bank_auth.sessions where account_id=$1', [accountId]);
  const token = random();
  await db.query('insert into bank_auth.sessions(digest,account_id,csrf,atlasaio_id) values ($1,$2,$3,$4)',
    [hash(token), accountId, random(), identity.id]);
  return token;
}

// Only the top-level Edge navigation receives the HttpOnly session cookie.
// The Pages tab redeems a short-lived ticket using its own random verifier.
async function receipt(db, digest, challenge) {
  const ticket = random();
  const saved = await db.query(
    `insert into bank_auth.receipts(ticket, session_digest, challenge)
     select $1, s.digest, $2 from bank_auth.sessions s
     join bank_auth.active_accounts a on a.id=s.account_id
     where s.digest=$3 and s.expires>now()`, [hash(ticket), challenge, digest]);
  return saved.rowCount ? ticket : null;
}

export function createHandler(pool, env, request = fetch) {
  const client = { client_id: env.FLUXER_CLIENT_ID };
  const redirect = env.SUPABASE_URL + '/functions/v1/bank-auth/callback';
  const enabled = Boolean(client.client_id && env.FLUXER_CLIENT_SECRET && env.FLUXER_ENABLED === 'true');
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


  return async function handle(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/(?:functions\/v1\/)?bank-auth(?=\/)/, '');
    const params = url.searchParams;
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Origin': bank, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'content-type', 'X-Content-Type-Options': 'nosniff' });
    const go = location => {
      headers.set('Location', location);
      return new Response(null, { status: 303, headers });
    };
    const json = (data, status = 200) => Response.json(data, { status, headers });
    const cookies = parse(req.headers.get('cookie') || '');
    let stage = 'invalid';
    try {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      if (req.method === 'POST') {
        if (req.headers.get('origin') !== bank || !req.headers.get('content-type')?.startsWith('application/json')) {
          return json({}, 403);
        }
        const body = await req.json();
        if (path === '/logout') {
          check(valid(body.csrf));
          await pool.query('delete from bank_auth.sessions where csrf=$1', [body.csrf]);
          return json({ ok: true });
        }
        if (path === '/session') {
          check(valid(body.ticket) && valid(body.verifier));
          const pageToken = random();
          const result = await transaction(pool, async db => {
            const r = await db.query(
              `with consumed as (
                 delete from bank_auth.receipts where ticket=$1 and challenge=$2 and expires>now()
                 returning session_digest
               ), updated as (
                 update bank_auth.sessions s set page_digest=$4 from consumed c
                 where s.digest=c.session_digest and s.expires>now()
                 returning s.account_id, s.csrf, s.atlasaio_id
               )
               select u.account_id as id, i.username, u.csrf from updated u
               join bank_auth.active_accounts a on a.id=u.account_id
               join bank_auth.identities i on i.account_id=u.account_id and i.subject=u.atlasaio_id
               where i.issuer=$3`, [hash(body.ticket), hash(body.verifier), issuer, hash(pageToken)]);
            return r.rowCount ? r.rows[0] : null;
          });
          return result ? json({ ...result, token: pageToken }) : json({}, 401);
        }
        if (path === '/me') {
          check(valid(body.token));
          const result = await pool.query(
            `select a.id, i.username from bank_auth.sessions s
             join bank_auth.active_accounts a on a.id=s.account_id
             join bank_auth.identities i on i.account_id=a.id and i.subject=s.atlasaio_id
             where s.page_digest=$1 and i.issuer=$2 and s.expires>now()`,
            [hash(body.token), issuer]);
          return result.rowCount ? json(result.rows[0]) : json({}, 401);
        }
        if (path === '/loan') {
          check(valid(body.token));
          const who = await pool.query(
            `select a.id, i.username from bank_auth.sessions s
             join bank_auth.active_accounts a on a.id=s.account_id
             join bank_auth.identities i on i.account_id=a.id and i.subject=s.atlasaio_id
             where s.page_digest=$1 and i.issuer=$2 and s.expires>now()`,
            [hash(body.token), issuer]);
          if (!who.rowCount) return json({ error: '未登录或登录已过期，请重新登录' }, 401);
          const acct = who.rows[0];
          const amount = Number(body.amount);
          if (!isFinite(amount) || amount <= 0) return json({ error: '金额必须大于0' }, 400);
          try {
            const res = await pool.query(
              'select bank_auth.submit_loan_request($1,$2,$3,$4,$5,$6) as id',
              [acct.id, acct.username, amount, body.currency || null,
               body.termDays == null ? null : Number(body.termDays),
               body.purpose == null ? null : String(body.purpose)]);
            const id = res.rows[0] && res.rows[0].id;
            if (id == null) return json({ error: '提交失败' }, 400);
            if (Number(id) < 0) return json({ error: '提交过于频繁，请稍后再试' }, 429);
            return json({ id: Number(id) });
          } catch (dbErr) {
            return json({ error: dbErr && dbErr.message ? dbErr.message : '提交失败' }, 400);
          }
        }
        return json({}, 404);
      }
      if (req.method !== 'GET') return json({}, 404);
      if (path === '/start' || path === '/resume') {
        const challenge = params.get('challenge');
        check(valid(challenge));
        await pool.query('delete from bank_auth.receipts where expires<=now()');
        await pool.query('delete from bank_auth.sessions where expires<=now()');
        const sid = cookies['__Host-bank'];
        if (valid(sid)) {
          const ticket = await receipt(pool, hash(sid), challenge);
          if (ticket) return go(account + '#ticket=' + ticket);
        }
        if (path === '/resume') return go(account + '#guest');
        if (!enabled) return go(account + '#disabled');
        const state = oauth.generateRandomState();
        const proof = random();
        const verifier = oauth.generateRandomCodeVerifier();
        await pool.query('delete from bank_auth.attempts where expires<=now()');
        await pool.query(`insert into bank_auth.attempts(state,proof,verifier,intent,challenge)
          values ($1,$2,$3,'login',$4)`, [state, hash(proof), verifier, challenge]);
        headers.append('Set-Cookie', cookie('flow-' + state, proof, 600));
        const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect,
          response_type: 'code', scope: 'identify', state, code_challenge_method: 'S256',
          code_challenge: await oauth.calculatePKCECodeChallenge(verifier) });
        return go(api + '/oauth2/authorize?' + query);
      }
      if (path !== '/callback') return json({}, 404);
      stage = 'expired';
      const state = params.get('state');
      check(enabled && valid(state) && params.getAll('state').length === 1);
      const proof = cookies['__Host-flow-' + state];
      check(valid(proof));
      headers.append('Set-Cookie', cookie('flow-' + state, '', 0));
      const consumed = await pool.query(`delete from bank_auth.attempts where state=$1 and proof=$2
        and expires>now() returning *`, [state, hash(proof)]);
      const attempt = consumed.rows[0];
      check(attempt && valid(attempt.challenge) && attempt.intent === 'login');
      check(new Set(params.keys()).size === params.size);
      if (params.has('error')) return go(account + (params.get('error') === 'access_denied' ? '#cancel' : '#provider'));
      check(/^[!-~]{1,2048}$/.test(params.get('code') || ''));
      stage = 'provider';
      const identity = await identify(params, attempt);
      stage = 'invalid';
      const { token, ticket } = await transaction(pool, async db => {
        const token = await signIn(db, identity);
        const ticket = await receipt(db, hash(token), attempt.challenge);
        check(ticket, 'denied');
        return { token, ticket };
      });
      headers.append('Set-Cookie', cookie('bank', token, 28800));
      console.info('account.login.success');
      return go(account + '#ticket=' + ticket);
    } catch (err) {
      const reason = err.message === 'denied' ? 'denied' : stage;
      console.warn('account.request.' + reason);
      return req.method === 'GET' ? go(account + '#' + reason) : json({}, 400);
    }
  };
}
