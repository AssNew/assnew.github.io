const el = id => document.getElementById(id);
const notices = {
  cancel: '已取消授权。',
  expired: '授权已失效，请在同一浏览器重新发起。',
  provider: '社区验证失败，请重新授权。',
  denied: '银行账户已停用，请联系管理员核查。',
  disabled: 'Atlasaio 登录已暂停。',
  invalid: '请刷新页面后重试。'
};
const endpoint = window.APP_CONFIG.SUPABASE_URL + '/functions/v1/bank-auth';
const fragment = location.hash.slice(1);
history.replaceState(null, '', '/account/');
let csrf;

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

async function navigate(action) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  sessionStorage.setItem('bank_verifier', verifier);
  location.replace(endpoint + '/' + action + '?challenge=' + base64url(new Uint8Array(digest)));
}

async function post(path, data) {
  return fetch(endpoint + '/' + path, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}

function guest(message) {
  el('number').textContent = '';
  el('identity').textContent = '';
  el('message').textContent = message;
  el('member').hidden = true;
  el('guest').hidden = false;
  el('community').hidden = !window.APP_CONFIG.ATLASAIO_LOGIN || fragment === 'disabled';
}

el('community').onclick = () => navigate('start').catch(() => guest(notices.invalid));
el('logout').onclick = async () => {
  el('logout').disabled = true;
  try {
    const response = await post('logout', { csrf });
    if (!response.ok) throw new Error('logout');
    csrf = null;
    localStorage.removeItem('bankAuthToken');
    guest('已退出登录。');
  } catch {
    el('message').textContent = '退出失败，请重试。';
    el('logout').disabled = false;
  }
};

async function load() {
  if (!fragment) return navigate('resume');
  if (fragment === 'popup-login' && window.APP_CONFIG.ATLASAIO_LOGIN) {
    sessionStorage.setItem('bank_popup', '1');
    return navigate('start');
  }
  if (fragment === 'login' && window.APP_CONFIG.ATLASAIO_LOGIN) return navigate('start');
  if (fragment === 'guest') return guest('请使用 Atlasaio 登录。');
  if (!/^ticket=[\w-]{43}$/.test(fragment)) {
    return guest(Object.hasOwn(notices, fragment) ? notices[fragment] : notices.invalid);
  }
  const verifier = sessionStorage.getItem('bank_verifier');
  sessionStorage.removeItem('bank_verifier');
  if (!verifier) return guest(notices.expired);
  const response = await post('session', { ticket: fragment.slice(7), verifier });
  if (!response.ok) return guest(notices.expired);
  const current = await response.json();
  if (current.token) {
    try { localStorage.setItem('bankAuthToken', current.token); } catch (e) { /* ignore */ }
  }
  csrf = current.csrf;
  el('message').textContent = '登录成功。';
  el('number').textContent = current.id;
  el('identity').textContent = 'Atlasaio · ' + current.username;
  el('member').hidden = false;
  if (sessionStorage.getItem('bank_popup') === '1') {
    sessionStorage.removeItem('bank_popup');
    try { window.close(); } catch (e) { /* ignore */ }
    el('message').textContent = '登录成功，请返回主页。';
  }
}
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
load().catch(() => guest('账户服务暂不可用，请稍后刷新。'));
