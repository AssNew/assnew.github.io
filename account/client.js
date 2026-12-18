const el = id => document.getElementById(id);
const notices = {
  cancel: '已取消授权。',
  expired: '授权已失效，请在同一浏览器重新发起。',
  provider: '社区验证失败，请重新授权。',
  denied: '此 Atlasaio 账户未获银行授权或已停用，请联系管理员核查。',
  signedin: '登录成功。',
  invalid: '请刷新页面后重试。'
};
const notice = location.hash.slice(1);
history.replaceState(null, '', '/account');
let csrf;

el('community').onclick = () => location.assign('/api/auth/fluxer');
el('logout').onclick = async () => {
  el('logout').disabled = true;
  try {
    const response = await fetch('/api/session/logout', {
      method: 'POST', headers: { 'X-CSRF-Token': csrf }
    });
    if (!response.ok && response.status !== 403) throw new Error('logout');
    location.replace('/account');
  } catch {
    el('message').textContent = '退出失败，请重试。';
    el('logout').disabled = false;
  }
};

async function load() {
  const response = await fetch('/api/session');
  if (!response.ok) throw new Error('session');
  const { current, login } = await response.json();
  el('message').textContent = Object.hasOwn(notices, notice) ? notices[notice] : '';
  if (current) {
    csrf = current.csrf;
    el('number').textContent = current.id;
    el('identity').textContent = 'Atlasaio · ' + current.username;
    el('member').hidden = false;
  } else {
    el('guest').hidden = false;
    el('community').hidden = !login;
    if (!login) el('message').textContent = 'Atlasaio 登录服务未配置，请联系银行管理员。';
  }
}
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
load().catch(() => { el('message').textContent = '账户服务暂不可用，请稍后刷新。'; });
