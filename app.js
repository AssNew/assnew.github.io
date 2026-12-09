(function () {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const API = (cfg.SUPABASE_URL || "").replace(/\/+$/, "") + "/rest/v1";
  const KEY = cfg.SUPABASE_PUBLISHABLE_KEY || "";
  const POLL = cfg.POLL_INTERVAL_MS || 15000;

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

  async function loadBank() {
    const rows = await getJSON("/public_bank?select=*");
    const b = Array.isArray(rows) ? rows[0] : rows;
    if (!b) return;
    $("totalCapital").textContent = fmtNum(b.total_capital);
    $("disbursed").textContent = fmtNum(b.disbursed);
    $("available").textContent = fmtNum(b.available);
    $("bankCurrency").textContent = b.currency || "";
    $("fioLiquid").textContent = b.fio_liquid === null || b.fio_liquid === undefined ? "未同步" : fmtNum(b.fio_liquid);
    $("fioSyncAt").textContent = b.last_fio_sync ? "FIO 同步：" + fmtTime(b.last_fio_sync) : "（以 FIO 链上为准）";
    if (b.updated_at) $("lastUpdate").textContent = "更新于 " + fmtTime(b.updated_at);
  }

  function badge(status) {
    const s = (status || "").toLowerCase();
    const cls = ["pending", "approved", "rejected"].includes(s) ? s : "";
    return '<span class="badge ' + cls + '">' + (STATUS_LABEL[s] || status || "—") + "</span>";
  }

  async function loadLoans() {
    const rows = await getJSON("/public_loans?select=*&order=created_at.desc&limit=200");
    const body = $("loansBody");
    if (!Array.isArray(rows) || rows.length === 0) {
      body.innerHTML = '<tr><td colspan="7" class="empty">暂无申请</td></tr>';
      return;
    }
    body.innerHTML = rows.map(function (r) {
      const fio = r.fio_status
        ? '<span class="badge fio">' + escapeHtml(r.fio_status) + "</span>"
        : '<span class="muted">—</span>';
      const contract = r.contract_masked
        ? '<span class="mono">' + escapeHtml(r.contract_masked) + "</span>"
        : '<span class="muted">—</span>';
      return "<tr>" +
        "<td>" + fmtTime(r.created_at) + "</td>" +
        "<td>" + escapeHtml(r.applicant || "") + "</td>" +
        '<td class="num">' + fmtNum(r.amount) + " " + escapeHtml(r.currency || "") + "</td>" +
        "<td>" + escapeHtml(r.purpose || "—") + "</td>" +
        "<td>" + badge(r.status) + "</td>" +
        "<td>" + contract + "</td>" +
        "<td>" + fio + "</td>" +
        "</tr>";
    }).join("");
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  async function refresh() {
    try {
      await Promise.all([loadBank(), loadLoans()]);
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

    const payload = {
      p_applicant: form.applicant.value.trim(),
      p_amount: Number(form.amount.value),
      p_currency: form.currency.value,
      p_term_days: form.term_days.value ? Number(form.term_days.value) : null,
      p_purpose: form.purpose.value.trim() || null
    };

    if (!payload.p_applicant) { msg.className = "form-msg err"; msg.textContent = "请填写申请人"; return; }
    if (!(payload.p_amount > 0)) { msg.className = "form-msg err"; msg.textContent = "请填写有效金额"; return; }

    btn.disabled = true;
    try {
      const r = await fetch(API + "/rpc/submit_loan_request", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, H),
        body: JSON.stringify(payload)
      });
      if (!r.ok) throw new Error(await r.text());
      msg.className = "form-msg ok";
      msg.textContent = "提交成功！申请编号 #" + (await r.text()).replace(/"/g, "");
      form.reset();
      refresh();
    } catch (err) {
      console.error(err);
      msg.className = "form-msg err";
      msg.textContent = "提交失败：" + err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $("refreshBtn").addEventListener("click", refresh);
  $("pollSec").textContent = Math.round(POLL / 1000);

  refresh();
  setInterval(refresh, POLL);
})();
