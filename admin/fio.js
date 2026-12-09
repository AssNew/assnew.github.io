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

function pickLoanMoney(c) {
  const conds = Array.isArray(c.Conditions) ? c.Conditions : [];
  const payout = conds.find((x) => x && x.Type === "LOAN_PAYOUT");
  if (payout && num(payout.Amount) != null) {
    return { amount: num(payout.Amount), currency: payout.Currency || null };
  }
  const inst = conds.find((x) => x && x.Type === "LOAN_INSTALLMENT");
  if (inst) {
    const a = num(inst.TotalAmount) != null ? num(inst.TotalAmount) : num(inst.RepaymentAmount);
    if (a != null) {
      return { amount: a, currency: inst.TotalCurrency || inst.RepaymentCurrency || null };
    }
  }
  return {
    amount: num(c.Price != null ? c.Price : c.Amount != null ? c.Amount : c.LoanAmount),
    currency: c.Currency || null
  };
}

function normalizeLoan(c) {
  const id = c.ContractId || c.ContractID || c.Id || c.ID || null;
  const money = pickLoanMoney(c);
  const conds = Array.isArray(c.Conditions) ? c.Conditions : [];
  const insts = conds.filter((x) => x && x.Type === "LOAN_INSTALLMENT");
  const installmentsTotal = insts.length;
  let installmentsPaid = 0;
  let repaidPrincipal = 0;
  let repaidInterest = 0;
  const repaymentsDone = [];
  for (const x of insts) {
    if (String(x.Status || "").toUpperCase() === "FULFILLED") {
      installmentsPaid += 1;
      const pr = Number(x.RepaymentAmount) || 0;
      const it = Number(x.InterestAmount) || 0;
      const tot = Number(x.TotalAmount);
      repaidPrincipal += pr;
      repaidInterest += it;
      repaymentsDone.push({
        condition_id: x.ConditionId || "idx" + (x.ConditionIndex != null ? x.ConditionIndex : repaymentsDone.length),
        principal: pr,
        interest: it,
        total: isFinite(tot) && tot > 0 ? tot : pr + it
      });
    }
  }
  const payoutCond = conds.find((x) => x && x.Type === "LOAN_PAYOUT");
  const payoutTime = c.DateEpochMs != null ? c.DateEpochMs : c.Timestamp || null;
  const due = c.DueDateEpochMs != null ? c.DueDateEpochMs
    : c.DateEpochMs != null ? c.DateEpochMs
    : c.ExtensionDeadlineEpochMs != null ? c.ExtensionDeadlineEpochMs
    : c.DateDue || c.DueDate || null;
  return {
    contract_id: id != null ? String(id) : null,
    local_id: c.ContractLocalId || null,
    partner: c.PartnerName || c.Partner || c.PartnerCompanyCode || c.PartnerId || null,
    amount: money.amount,
    currency: money.currency,
    fio_status: c.Status || c.ContractStatus || null,
    payout_status: payoutCond ? payoutCond.Status || null : null,
    installments_total: installmentsTotal,
    installments_paid: installmentsPaid,
    repaid_principal: repaidPrincipal,
    repaid_interest: repaidInterest,
    repayments_done: repaymentsDone,
    payout_time: toIso(payoutTime),
    date_due: toIso(due),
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
