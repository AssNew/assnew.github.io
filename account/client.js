const el = id => document.getElementById(id);
const notices = {
  cancel: '已取消授权。',
  expired: '授权已失效，请在同一浏览器重新发起。',
  provider: '社区验证失败，请重新授权。',
  conflict: '账户已有其他绑定，请联系银行核查。',
  unbound: '此社区身份尚未绑定。请先登录已有银行账户，新客户请联系银行开户。',
  denied: '无法登录，请检查银行账户或联系银行核查。',
  bound: '绑定成功。',
  signedin: '登录成功。',
  invalid: '请刷新页面后重试。'
};
const notice = location.hash.slice(1);
history.replaceState(null, '', '/account');
let csrf;

async function post(path, body) {
  const response = await fetch('/api/session/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
    body: JSON.stringify(body || {})
  });
  if (!response.ok) throw new Error(await response.text());
  return response;
}

async function action(button, operation) {
  button.disabled = true;
  try {
    await operation();
  } catch (error) {
    el('message').textContent = notices[error.message] || '请求失败，请刷新后重试。';
    button.disabled = false;
  }
}

el('password').onsubmit = event => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.target));
  event.target.elements.password.value = '';
  action(event.submitter || event.target.querySelector('button'), async () => {
    await post('password', fields);
    location.replace('/account');
  });
};
el('community').onclick = () => location.assign('/api/auth/fluxer');
el('bind').onclick = () => action(el('bind'), async () => {
  const response = await post('fluxer');
  location.assign((await response.json()).location);
});
el('logout').onclick = () => action(el('logout'), async () => {
  await post('logout');
  location.replace('/account');
});

async function load() {
  const response = await fetch('/api/session');
  if (!response.ok) throw new Error('session');
  const { current, enabled, login } = await response.json();
  el('message').textContent = Object.hasOwn(notices, notice) ? notices[notice] : '';
  if (current) {
    csrf = current.csrf;
    el('number').textContent = current.id;
    el('identity').textContent = current.username ? '已绑定 cnprun · ' + current.username : '尚未绑定 cnprun';
    el('bind').hidden = !enabled || Boolean(current.username);
    el('member').hidden = false;
  } else {
    el('guest').hidden = false;
    el('community').hidden = !login;
    el('hint').hidden = !enabled;
  }
}
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
load().catch(() => { el('message').textContent = '账户服务暂不可用，请稍后刷新。'; });
