(function () {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const API = (cfg.SUPABASE_URL || "").replace(/\/+$/, "") + "/rest/v1";
  const KEY = cfg.SUPABASE_PUBLISHABLE_KEY || "";
  const POLL = cfg.POLL_INTERVAL_MS || 15000;
  const EDGE = (cfg.SUPABASE_URL || "").replace(/\/+$/, "") + "/functions/v1/bank-auth";
  const TOKEN_KEY = "bankAuthToken";

  let currentBankCurrency = "ICA";
  let acceptingLoans = true;
  let authAccount = null;
  let loginWin = null;
  let loginWatch = null;

  const H = {
    apikey: KEY,
    Authorization: "Bearer " + KEY
  };

  const $ = (id) => document.getElementById(id);

  const STATUS_LABEL = {
    pending: "待审核",
    approved: "已批准",
    rejected: "已拒绝"
  };

  function setConn(state) {
    const el = $("conn");
    el.className = "dot " + (state === "ok" ? "dot-ok" : state === "err" ? "dot-err" : "dot-wait");
  }

  function fmtNum(v) {
    if (v === null || v === undefined) return "—";
    const n = Number(v);
    if (!isFinite(n)) return "—";
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString();
  }

  async function getJSON(path) {
    const r = await fetch(API + path, { headers: H });
    if (!r.ok) throw new Error("HTTP " + r.status + " " + (await r.text()));
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }

  function readToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; }
  }

  async function edgePost(path, data) {
    return fetch(EDGE + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data || {})
    });
  }

  async function refreshAuth() {
    if (!cfg.ATLASAIO_LOGIN) { authAccount = null; applyAuthUI(); return; }
    const token = readToken();
    if (!token) { authAccount = null; applyAuthUI(); return; }
    try {
      const r = await edgePost("/me", { token: token });
      if (r.ok) {
        const who = await r.json();
        if (who && who.id) authAccount = { id: who.id, username: who.username || "", token: token };
        else authAccount = null;
      } else if (r.status >= 400 && r.status < 500) {
        try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
        authAccount = null;
      }
    } catch (e) { /* keep current state on network error */ }
    applyAuthUI();
  }

  function applyAuthUI() {
    const logged = !!authAccount;
    const status = $("loginStatus");
    if (status) {
      if (cfg.ATLASAIO_LOGIN) {
        status.hidden = false;
        status.textContent = logged ? ("已登录 · " + (authAccount.username || "")) : "未登录";
        status.classList.toggle("on", logged);
      } else {
        status.hidden = true;
      }
    }
    if (cfg.ATLASAIO_LOGIN) {
      const link = $("accountLink");
      if (link) {
        link.href = logged ? "./account/?v=20261219c" : "./account/?v=20261219c#login";
        link.textContent = logged ? "账号设置" : "Atlasaio 登录";
        link.hidden = false;
      }
    }
    const applicant = document.querySelector('#loanForm input[name="applicant"]');
    if (applicant) {
      applicant.value = logged ? (authAccount.username || "") : "";
      applicant.placeholder = logged ? "" : "请先登录 Atlasaio";
    }
    if (authAccount && ((loginWin && !loginWin.closed) || ($("loginModal") && !$("loginModal").classList.contains("hidden")))) {
      hideLoginModal(true);
    }
    updateAcceptUI();
  }

  function hideLoginModal(closePopup) {
    const m = $("loginModal");
    if (m) m.classList.add("hidden");
    if (loginWatch) { clearInterval(loginWatch); loginWatch = null; }
    if (closePopup !== false && loginWin && !loginWin.closed) {
      try { loginWin.close(); } catch (e) { /* ignore */ }
    }
    loginWin = null;
  }

  function watchLoginPopup() {
    if (loginWatch) clearInterval(loginWatch);
    loginWatch = setInterval(function () {
      const m = $("loginModal");
      if (!m || m.classList.contains("hidden")) { clearInterval(loginWatch); loginWatch = null; return; }
      if (!loginWin || loginWin.closed) {
        clearInterval(loginWatch); loginWatch = null;
        if ($("loginModalMsg") && !authAccount) {
          $("loginModalMsg").textContent = "授权窗口已关闭；如未完成登录，请点「重新打开授权窗口」。";
        }
      }
    }, 800);
  }

  function openLoginPopup() {
    if (loginWin && !loginWin.closed) { try { loginWin.focus(); return; } catch (e) { /* ignore */ } }
    let win = null;
    try { win = window.open("./account/?v=20261219c#popup-login", "bankAuthPopup", "width=520,height=700"); } catch (e) { win = null; }
    loginWin = win;
    if (!win) {
      if ($("loginModalMsg")) $("loginModalMsg").textContent = "浏览器拦截了授权弹窗，请允许本站弹出窗口后点下方按钮重试，或直接前往账户页登录。";
      return;
    }
    if ($("loginModalMsg")) $("loginModalMsg").textContent = "请在弹出的 Atlasaio 授权窗口中完成登录；完成后本页面会自动更新登录状态。";
    watchLoginPopup();
  }

  function openLoginModal() {
    const m = $("loginModal");
    if (!m) return;
    m.classList.remove("hidden");
    openLoginPopup();
  }

  function updateAcceptUI() {
    const panel = $("sec-apply");
    if (panel) panel.classList.toggle("locked", !acceptingLoans);
    const logged = !!authAccount;
    if ($("authNotice")) $("authNotice").hidden = !(acceptingLoans && !logged);
    const btn = $("submitBtn");
    if (!btn) return;
    if (!acceptingLoans) {
      btn.disabled = true;
      btn.textContent = "暂时停止贷款申请";
    } else if (!logged) {
      btn.disabled = true;
      btn.textContent = "请先登录后再提交";
    } else {
      btn.disabled = false;
      btn.textContent = "提交贷款申请";
    }
  }

  async function loadBank() {
    const rows = await getJSON("/public_bank?limit=1");
    const b = Array.isArray(rows) ? rows[0] : rows;
    if (!b) return;
    currentBankCurrency = b.currency || currentBankCurrency;
    acceptingLoans = (b.accepting_loans !== false);
    updateAcceptUI();
    $("outstanding").textContent = fmtNum(b.outstanding);
    $("available").textContent = fmtNum(b.available);
    $("interestEarned").textContent = fmtNum(b.interest_earned);
    $("bankCurrency").textContent = b.currency || "";
    if (b.updated_at) $("lastUpdate").textContent = "更新于 " + fmtTime(b.updated_at);
  }

  function badge(status) {
    const s = (status || "").toLowerCase();
    const cls = ["pending", "approved", "rejected"].includes(s) ? s : "";
    return '<span class="badge ' + cls + '">' + (STATUS_LABEL[s] || status || "—") + "</span>";
  }

  let loanRows = [];

  function contractStatus(r) {
    if (r.status === "rejected") return { label: "已拒绝", cls: "rejected" };
    if (!r.contract_no) {
      if (r.status === "pending") return { label: "待审核", cls: "pending" };
      return { label: "已批准（待关联合同）", cls: "pending" };
    }
    const total = Number(r.installments_total) || 0;
    const paid = Number(r.installments_paid) || 0;
    const top = (r.fio_status || "").toUpperCase();
    const payout = (r.payout_status || "").toUpperCase();
    const done = (total > 0 && paid >= total) || top === "FULFILLED";
    const bad = top === "DEAD" || top === "CANCELLED" || top === "BREACHED" || top === "DEFAULTED";
    const payoutPending = payout === "PENDING" || payout === "ACTIVE" || payout === "OPEN";

    // 合同已发起、对手方尚未接受（FIO 合同状态 OPEN）→ 已发送
    if (top === "OPEN" && payout !== "FULFILLED") {
      return { label: "已发送", cls: "fio" };
    }

    // 银行尚未放款（LOAN_PAYOUT 未完成）
    if (payoutPending || (!done && top === "PENDING")) {
      if (bad) return { label: "已取消", cls: "rejected" };
      return { label: "未付款", cls: "pending" };
    }
    // 已放款：全部还清
    if (done) return { label: "已结束", cls: "approved" };
    // 已放款但未还清：违约判定（终态不良 或 已过到期日）
    const overdue = r.date_due ? new Date(r.date_due).getTime() < Date.now() : false;
    if (bad || overdue) return { label: "已违约", cls: "rejected" };
    if (total > 0) return { label: paid + "/" + total + "期", cls: "fio" };
    return { label: r.fio_status || "进行中", cls: "fio" };
  }

  function termText(r) {
    if (r.term_days == null || r.term_days === "") return "—";
    const d = Number(r.term_days);
    if (!isFinite(d)) return "—";
    if (d % 7 === 0) return d / 7 + " 期（" + d + " 天）";
    return d + " 天";
  }

  const LOANS_PAGE = 20;
  let loansShown = LOANS_PAGE;
  let showRejected = false;

  const LOAN_COLS = "id,applicant,amount,currency,term_days,purpose,status,contract_no,fio_status,payout_status,installments_total,installments_paid,repaid_principal,repaid_interest,date_due,created_at,decided_at";
  const LOAN_COLS_WITH_NOTE = LOAN_COLS + ",admin_note";

  async function fetchLoans(cols) {
    const filter = showRejected ? "" : "&status=neq.rejected";
    return await getJSON("/public_loans?select=" + cols + filter + "&order=id.desc&limit=" + loansShown);
  }

  async function loadLoans(reset) {
    if (reset) loansShown = LOANS_PAGE;
    let rows = [];
    try {
      rows = await fetchLoans(LOAN_COLS_WITH_NOTE);
    } catch (e) {
      try { rows = await fetchLoans(LOAN_COLS); }
      catch (e2) { rows = []; }
    }
    loanRows = Array.isArray(rows) ? rows : [];
    const body = $("loansBody");
    if (!loanRows.length) {
      body.innerHTML = '<tr><td colspan="5" class="empty">' +
        (showRejected ? "暂无申请" : "暂无申请（已隐藏已拒绝）") + "</td></tr>";
      if ($("loadMoreBtn")) $("loadMoreBtn").hidden = true;
      return;
    }
    body.innerHTML = loanRows.map(function (r) {
      const cs = contractStatus(r);
      const contract = r.contract_no
        ? '<span class="mono">' + escapeHtml(r.contract_no) + "</span>"
        : '<span class="muted">—</span>';
      const reasonMark = (r.status === "rejected" && r.admin_note)
        ? ' <span class="muted" style="font-size:.72rem">（有理由）</span>'
        : "";
      return '<tr class="row-click" data-id="' + r.id + '" tabindex="0">' +
        "<td>" + fmtTime(r.created_at) + "</td>" +
        "<td>" + escapeHtml(r.applicant || "") + "</td>" +
        '<td class="num">' + fmtNum(r.amount) + " " + escapeHtml(r.currency || "") + "</td>" +
        "<td>" + contract + "</td>" +
        '<td><span class="badge ' + cs.cls + '">' + escapeHtml(cs.label) + "</span>" + reasonMark + "</td>" +
        "</tr>";
    }).join("");
    if ($("loadMoreBtn")) $("loadMoreBtn").hidden = !(loanRows.length >= loansShown);
  }

  function showDetail(r) {
    const cs = contractStatus(r);
    const items = [
      ["提交时间", fmtTime(r.created_at)],
      ["申请人", r.applicant || "—"],
      ["金额", fmtNum(r.amount) + " " + (r.currency || "")],
      ["用途说明", r.purpose || "—"],
      ["期限", termText(r)],
      ["合同号（游戏内）", r.contract_no || "—"],
      ["合同状态", cs.label],
      ["FIO 合同状态", r.fio_status || "—"],
      ["放款状态", r.payout_status || "—"],
      ["已还本金", r.repaid_principal != null ? fmtNum(r.repaid_principal) + " " + (r.currency || "") : "—"],
      ["已付利息", r.repaid_interest != null ? fmtNum(r.repaid_interest) + " " + (r.currency || "") : "—"],
      ["到期时间", r.date_due ? fmtTime(r.date_due) : "—"],
      ["审批时间", r.decided_at ? fmtTime(r.decided_at) : "—"],
      ["申请状态", STATUS_LABEL[(r.status || "").toLowerCase()] || r.status || "—"]
    ];
    if (r.admin_note) items.push(["备注 / 拒绝理由", r.admin_note]);
    $("modalBody").innerHTML =
      '<h3 class="modal-title">申请详情 #' + r.id + "</h3>" +
      '<dl class="detail-list">' +
      items.map(function (x) {
        return "<dt>" + escapeHtml(x[0]) + "</dt><dd>" + escapeHtml(String(x[1])) + "</dd>";
      }).join("") +
      "</dl>";
    $("modal").classList.remove("hidden");
  }

  function hideDetail() {
    $("modal").classList.add("hidden");
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  async function loadAnnouncements() {
    const box = $("annList");
    try {
      const rows = await getJSON("/announcements?select=id,title,body,pinned,created_at&order=pinned.desc,created_at.desc&limit=30");
      if (!Array.isArray(rows) || rows.length === 0) {
        box.innerHTML = '<p class="empty">暂无公告</p>';
        return;
      }
      box.innerHTML = rows.map(function (a) {
        const pin = a.pinned ? '<span class="badge pin">置顶</span>' : "";
        const bodyHtml = escapeHtml(a.body || "").replace(/\n/g, "<br>");
        return '<article class="ann-item' + (a.pinned ? " pinned" : "") + '">' +
          '<div class="ann-head">' + pin +
          "<h3>" + escapeHtml(a.title || "") + "</h3>" +
          "<time>" + fmtTime(a.created_at) + "</time></div>" +
          '<div class="ann-body">' + bodyHtml + "</div>" +
          "</article>";
      }).join("");
    } catch (e) {
      box.innerHTML = '<p class="empty">公告暂不可用</p>';
    }
  }

  function partyHtml(name) {
    if (!name) return "—";
    const list = (window.APP_CONFIG && window.APP_CONFIG.HIGHLIGHT_PARTIES) || [];
    const key = String(name).trim();
    for (let i = 0; i < list.length; i++) {
      if (String(list[i]).trim() === key) {
        return '<span class="party-highlight" title="特别致谢">' + escapeHtml(name) + "</span>";
      }
    }
    return escapeHtml(name);
  }

  async function loadFundFlows() {
    const body = $("flowsBody");
    try {
      const rows = await getJSON("/public_fund_flows?limit=200");
      if (!Array.isArray(rows) || rows.length === 0) {
        body.innerHTML = '<tr><td colspan="6" class="empty">暂无资金流水</td></tr>';
        return;
      }
      const KIND = { disburse: "放贷", repay: "偿还", inject: "注资", withdraw: "提取" };
      body.innerHTML = rows.map(function (f) {
        const isIn = f.direction === "in";
        const kind = Object.hasOwn(KIND, f.kind) ? f.kind : "";
        return "<tr>" +
          "<td>" + fmtTime(f.occurred_at) + "</td>" +
          '<td><span class="flow-kind ' + kind + '">' + (kind ? KIND[kind] : escapeHtml(f.kind)) + "</span></td>" +
          '<td class="num flow-amt ' + (isIn ? "in" : "out") + '">' + (isIn ? "+" : "−") + fmtNum(f.amount) + (f.currency ? " " + escapeHtml(f.currency) : "") + "</td>" +
          "<td>" + partyHtml(f.counterparty) + "</td>" +
          '<td class="mono">' + escapeHtml(f.contract_no || "—") + "</td>" +
          "<td>" + escapeHtml(f.note || "") + "</td>" +
          "</tr>";
      }).join("");
    } catch (e) {
      body.innerHTML = '<tr><td colspan="6" class="empty">资金流水暂不可用</td></tr>';
    }
  }

  async function refresh() {
    try {
      await Promise.all([loadBank(), loadLoans(), loadAnnouncements(), loadFundFlows(), refreshAuth()]);
      setConn("ok");
    } catch (e) {
      console.error(e);
      setConn("err");
      $("lastUpdate").textContent = "连接失败，稍后重试";
    }
  }

  // ---- 提交表单 ----
  $("loanForm").addEventListener("submit", async function (e) {
    e.preventDefault();
    const form = e.target;
    const msg = $("formMsg");
    const btn = $("submitBtn");
    msg.className = "form-msg";
    msg.textContent = "";
    if (!acceptingLoans) { msg.className = "form-msg err"; msg.textContent = "暂时停止贷款申请"; return; }
    if (!authAccount || !(authAccount.token || readToken())) {
      msg.className = "form-msg err";
      msg.textContent = "请先使用 Atlasaio 登录后再提交申请";
      return;
    }
    const token = authAccount.token || readToken();

    const amountStr = String(form.amount.value).trim();
    const periodsStr = String(form.periods.value).trim();
    const purpose = form.purpose.value.trim();
    const amount = Number(amountStr);
    const periods = Number(periodsStr);

    if (amountStr.length > 8) { msg.className = "form-msg err"; msg.textContent = "申请金额最多 8 位数字"; return; }
    if (!(amount > 0)) { msg.className = "form-msg err"; msg.textContent = "请填写有效金额"; return; }
    if ([5, 7, 9, 10].indexOf(periods) === -1) { msg.className = "form-msg err"; msg.textContent = "期限仅支持 5 / 7 / 9 / 10 期"; return; }
    if (purpose.length > 200) { msg.className = "form-msg err"; msg.textContent = "用途说明不能超过 200 个字符"; return; }

    btn.disabled = true;
    try {
      const r = await edgePost("/loan", {
        token: token,
        amount: amount,
        currency: currentBankCurrency,
        termDays: periods * 7,
        purpose: purpose || null
      });
      const bodyText = await r.text();
      let data = {};
      try { data = bodyText ? JSON.parse(bodyText) : {}; } catch (err) { data = {}; }
      if (!r.ok) throw new Error(data.error || bodyText || ("HTTP " + r.status));
      const newId = Number(data.id);
      if (!(newId > 0)) {
        msg.className = "form-msg err";
        msg.textContent = data.error || "提交失败";
        return;
      }
      msg.className = "form-msg ok";
      msg.textContent = "提交成功！申请编号 #" + newId;
      form.reset();
      applyAuthUI();
      refresh();
    } catch (err) {
      console.error(err);
      msg.className = "form-msg err";
      msg.textContent = "提交失败：" + (err && err.message ? err.message : err);
    } finally {
      updateAcceptUI();
    }
  });

  $("refreshBtn").addEventListener("click", refresh);
  if ($("showRejectedChk")) {
    $("showRejectedChk").addEventListener("change", function (e) {
      showRejected = e.target.checked;
      loadLoans(true);
    });
  }
  if ($("loadMoreBtn")) {
    $("loadMoreBtn").addEventListener("click", function () {
      loansShown += LOANS_PAGE;
      loadLoans(false);
    });
  }
  $("pollSec").textContent = Math.round(POLL / 1000);

  // 行点击 / 详情弹窗
  $("loansBody").addEventListener("click", function (e) {
    const tr = e.target.closest("tr.row-click");
    if (!tr) return;
    const id = tr.getAttribute("data-id");
    const r = loanRows.find(function (x) { return String(x.id) === String(id); });
    if (r) showDetail(r);
  });
  $("loansBody").addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    const tr = e.target.closest("tr.row-click");
    if (!tr) return;
    e.preventDefault();
    tr.click();
  });
  $("modalClose").addEventListener("click", hideDetail);
  $("modal").addEventListener("click", function (e) { if (e.target === $("modal")) hideDetail(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") hideDetail(); });
  window.addEventListener("storage", function (e) { if (e.key === TOKEN_KEY) refreshAuth(); });
  window.addEventListener("pageshow", function (e) { if (e.persisted) refreshAuth(); });

  if ($("accountLink")) {
    $("accountLink").addEventListener("click", function (e) {
      if (!cfg.ATLASAIO_LOGIN) return;
      if (authAccount) return;
      e.preventDefault();
      openLoginModal();
    });
  }
  if ($("authLoginLink")) {
    $("authLoginLink").addEventListener("click", function (e) {
      if (!cfg.ATLASAIO_LOGIN) return;
      e.preventDefault();
      openLoginModal();
    });
  }
  if ($("loginModalClose")) $("loginModalClose").addEventListener("click", function () { hideLoginModal(true); });
  if ($("loginModal")) $("loginModal").addEventListener("click", function (e) { if (e.target === $("loginModal")) hideLoginModal(true); });
  if ($("loginPopupBtn")) $("loginPopupBtn").addEventListener("click", function () { openLoginPopup(); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && $("loginModal") && !$("loginModal").classList.contains("hidden")) hideLoginModal(true);
  });

  refresh();
  setInterval(refresh, POLL);
})();
