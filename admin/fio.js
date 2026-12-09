function toIso(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") {
    const d = new Date(v > 1e12 ? v : v * 1000);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function normalizeLoan(c) {
  const id = c.ContractId || c.ContractID || c.Id || c.ID || c.Contract || null;
  return {
    contract_id: id != null ? String(id) : null,
    partner: c.PartnerName || c.Partner || c.PartnerCompanyCode || c.PartnerId || null,
    amount: num(c.Price != null ? c.Price : c.Amount != null ? c.Amount : c.LoanAmount != null ? c.LoanAmount : c.RepaymentAmount),
    currency: c.Currency || null,
    fio_status: c.Status || c.ContractStatus || null,
    date_due: toIso(c.DateDue || c.DueDate || c.ExpirationTime),
    raw: c
  };
}

function createFio({ baseUrl, username, password, token }) {
  const base = (baseUrl || "https://rest.fnar.net").replace(/\/+$/, "");
  let cached = token || null;
  let expiry = null;

  async function login() {
    if (!username || !password) {
      throw new Error("未配置 FIO_USERNAME / FIO_PASSWORD，也没有 FIO_AUTH_TOKEN");
    }
    const res = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ UserName: username, Password: password })
    });
    if (!res.ok) throw new Error("FIO 登录失败 " + res.status + " " + (await res.text()));
    const j = await res.json();
    cached = j.AuthToken;
    expiry = j.Expiry ? new Date(j.Expiry) : null;
    return cached;
  }

  async function tokenValue() {
    if (!cached) await login();
    else if (expiry && expiry.getTime() - Date.now() < 60 * 1000) await login();
    return cached;
  }

  async function apiGet(path) {
    let t = await tokenValue();
    let res = await fetch(base + path, { headers: { Authorization: t } });
    if (res.status === 401) {
      cached = null;
      t = await tokenValue();
      res = await fetch(base + path, { headers: { Authorization: t } });
    }
    if (res.status === 204) return [];
    if (!res.ok) throw new Error("FIO " + res.status + " " + (await res.text()));
    return res.json();
  }

  return {
    configured: !!(token || (username && password)),
    login,
    apiGet,
    loans: () => apiGet("/contract/loans/" + encodeURIComponent(username)),
    liquid: () => apiGet("/rain/userliquid/" + encodeURIComponent(username))
  };
}

module.exports = { createFio, normalizeLoan };
