"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { createSupabase } = require("./supabase");
const { createFio, normalizeLoan } = require("./fio");

// ---------- 加载 .env ----------
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(k in process.env)) process.env[k] = v;
  }
}
loadEnv(path.join(__dirname, ".env"));

const cfg = {
  port: Number(process.env.PORT || 8787),
  adminPassword: process.env.ADMIN_PASSWORD || "",
  sbUrl: process.env.SUPABASE_URL,
  sbKey: process.env.SUPABASE_SECRET_KEY,
  fioBase: process.env.FIO_BASE_URL || "https://rest.fnar.net",
  fioUser: process.env.FIO_USERNAME || "",
  fioPass: process.env.FIO_PASSWORD || "",
  fioToken: process.env.FIO_AUTH_TOKEN || "",
  currency: process.env.BANK_CURRENCY || "CIS",
  pollMin: Number(process.env.POLL_MINUTES || 3)
};

if (cfg.adminPassword.trim().length < 12 || cfg.adminPassword.trim() === "change-me-please") {
  throw new Error("请在 admin/.env 中设置至少 12 字符的 ADMIN_PASSWORD，不能使用示例口令");
}
function passwordDigest(password) {
  return crypto.createHash("sha256").update(password).digest();
}
const adminPasswordDigest = passwordDigest(cfg.adminPassword);

const sb = createSupabase({ url: cfg.sbUrl, key: cfg.sbKey });
const fio = createFio({
  baseUrl: cfg.fioBase,
  username: cfg.fioUser,
  password: cfg.fioPass,
  token: cfg.fioToken
});

const SESSION_TTL = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const LOGIN_WINDOW = 60 * 1000;
const MAX_LOGIN_FAILURES = 8;
const sessions = new Map();
let loginFailures = 0;
let loginWindowEnds = 0;
const logs = [];
function log(msg) {
  const line = "[" + new Date().toISOString() + "] " + msg;
  logs.push(line);
  if (logs.length > 300) logs.shift();
  console.log(line);
}

// ---------- 新申请邮件通知（SMTP，本地） ----------
const mailCfg = {
  enabled: String(process.env.EMAIL_ENABLED || "").toLowerCase() === "true",
  to: process.env.EMAIL_TO || "",
  from: process.env.EMAIL_FROM || process.env.SMTP_USER || "",
  host: process.env.SMTP_HOST || "",
  port: Number(process.env.SMTP_PORT || 465),
  secure: String(process.env.SMTP_SECURE || "true").toLowerCase() !== "false",
  user: process.env.SMTP_USER || "",
  pass: process.env.SMTP_PASS || "",
  pollSec: Math.max(10, Number(process.env.EMAIL_POLL_SECONDS || 30))
};
let nodemailer = null;
try { nodemailer = require("nodemailer"); } catch (e) { nodemailer = null; }
let mailer = null;
function ensureMailer() {
  if (!mailer && mailCfg.enabled && nodemailer && mailCfg.host && mailCfg.user && mailCfg.pass && mailCfg.to) {
    mailer = nodemailer.createTransport({
      host: mailCfg.host, port: mailCfg.port, secure: mailCfg.secure,
      auth: { user: mailCfg.user, pass: mailCfg.pass }
    });
  }
  return mailer;
}
function termText(td) {
  if (td == null || td === "") return "—";
  const d = Number(td);
  if (!isFinite(d)) return "—";
  return (d % 7 === 0) ? (d / 7) + " 期（" + d + " 天）" : d + " 天";
}
function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " +
    p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
async function notifyNewRequest(r) {
  const m = ensureMailer();
  if (!m) return false;
  const text = [
    "新申请 #" + r.id,
    "申请人: " + (r.applicant || ""),
    "金额: " + r.amount + " " + (r.currency || ""),
    "期限: " + termText(r.term_days),
    "用途: " + (r.purpose || "—"),
    "时间: " + fmtTime(r.created_at)
  ].join("\n");
  await m.sendMail({
    from: mailCfg.from,
    to: mailCfg.to,
    subject: "[KHN] 新贷款申请 #" + r.id + " - " + (r.applicant || ""),
    text
  });
  log("已发送新申请邮件 #" + r.id);
  return true;
}
let lastEmailId = null;
async function initEmailLastId() {
  try {
    const rows = await sb.get("/loan_requests?select=id&order=id.desc&limit=1");
    lastEmailId = rows && rows[0] ? Number(rows[0].id) : 0;
  } catch (e) {
    lastEmailId = 0;
  }
}
async function emailTick() {
  if (!mailCfg.enabled || lastEmailId == null) return;
  try {
    const rows = await sb.get("/loan_requests?select=id,applicant,amount,currency,term_days,purpose,created_at&id=gt." + lastEmailId + "&order=id.asc&limit=20");
    for (const r of (rows || [])) {
      try { await notifyNewRequest(r); } catch (e) { log("发送邮件失败 #" + r.id + "：" + e.message); }
      lastEmailId = Math.max(lastEmailId, Number(r.id));
    }
  } catch (e) {
    log("检查新申请失败：" + e.message);
  }
}
if (mailCfg.enabled) {
  if (!nodemailer) {
    log("邮件通知已开启，但缺少 nodemailer：请在 admin 目录执行 npm install");
  } else if (!mailCfg.host || !mailCfg.user || !mailCfg.pass || !mailCfg.to) {
    log("邮件通知已开启，但 SMTP 配置不完整（HOST/USER/PASS/TO）");
  } else {
    initEmailLastId().then(() => {
      log("邮件通知已启动：每 " + mailCfg.pollSec + " 秒检查新申请");
      setInterval(emailTick, mailCfg.pollSec * 1000);
    });
  }
} else {
  log("邮件通知未启用（EMAIL_ENABLED != true）");
}

// ---------- FIO 同步 ----------
let syncing = false;
async function syncNow() {
  if (!fio.configured) throw new Error("FIO 账号未配置（.env 里填 FIO_USERNAME + FIO_PASSWORD 或 FIO_AUTH_TOKEN）");
  if (syncing) throw new Error("同步正在进行中");
  syncing = true;
  try {
    const raw = await fio.loans();
    const arr = Array.isArray(raw) ? raw : [];
    const nowIso = new Date().toISOString();
    const rows = [];
    for (const c of arr) {
      const n = normalizeLoan(c);
      if (!n.contract_id) continue;
      rows.push({
        contract_id: n.contract_id,
        local_id: n.local_id,
        fio_status: n.fio_status,
        payout_status: n.payout_status,
        installments_total: n.installments_total,
        installments_paid: n.installments_paid,
        repaid_principal: n.repaid_principal,
        repaid_interest: n.repaid_interest,
        partner: n.partner,
        amount: n.amount,
        currency: n.currency,
        date_due: n.date_due,
        last_synced_at: nowIso,
        raw: n.raw
      });
    }

    let okCount = 0;
    if (rows.length) {
      try {
        await sb.upsert("contract_status", rows, "contract_id");
        okCount = rows.length;
      } catch (e) {
        if (/PGRST204|column/i.test(e.message || "")) {
          // 老库还没加 local_id / installments_* 列：去掉这些字段重试
          const strip = (r) => {
            const o = Object.assign({}, r);
            delete o.local_id;
            delete o.payout_status;
            delete o.installments_total;
            delete o.installments_paid;
            delete o.repaid_principal;
            delete o.repaid_interest;
            return o;
          };
          const stripped = rows.map(strip);
          try {
            await sb.upsert("contract_status", stripped, "contract_id");
            okCount = stripped.length;
            log("提示：contract_status 缺少新列(local_id/installments_*)，已跳过（请运行 supabase/migrate.sql）");
          } catch (e2) {
            log("去新列重试仍失败：" + e2.message);
          }
        } else {
          log("批量 upsert 失败，改为逐条：" + e.message);
          for (const r of rows) {
            try { await sb.upsert("contract_status", [r], "contract_id"); okCount++; }
            catch (e2) { log("跳过合同 " + r.contract_id + "：" + e2.message); }
          }
        }
      }
    }

    // 仅对「已记录在案(已关联到申请)」的合同生成流水，并清理未关联合同的历史自动流水
    let linkedIds = null;
    let linkedApplicant = {};
    try {
      const lr = await sb.get("/loan_requests?select=contract_id,applicant&contract_id=not.is.null");
      linkedApplicant = {};
      for (const x of (lr || [])) { if (x.contract_id) linkedApplicant[x.contract_id] = x.applicant || null; }
      linkedIds = Object.keys(linkedApplicant);
    } catch (e) {
      log("读取已关联合同失败，本轮跳过流水：" + e.message);
    }
    if (linkedIds) {
      const linkedSet = new Set(linkedIds);
      try {
        const disbFlows = [];
        const repayFlows = [];
        for (const c of arr) {
          const n = normalizeLoan(c);
          if (!n.contract_id || !linkedSet.has(n.contract_id)) continue;
          if (String(n.payout_status || "").toUpperCase() === "FULFILLED") {
            disbFlows.push({
              dedupe_key: "dis:" + n.contract_id,
              kind: "disburse",
              direction: "out",
              amount: n.amount || 0,
              principal_part: n.amount || 0,
              counterparty: linkedApplicant[n.contract_id] || n.partner,
              contract_no: n.local_id,
              contract_id: n.contract_id,
              occurred_at: n.payout_time || nowIso
            });
          }
          for (const rd of n.repayments_done || []) {
            repayFlows.push({
              dedupe_key: "rep:" + n.contract_id + ":" + rd.condition_id,
              kind: "repay",
              direction: "in",
              amount: rd.total || 0,
              principal_part: rd.principal || 0,
              counterparty: linkedApplicant[n.contract_id] || n.partner,
              contract_no: n.local_id,
              contract_id: n.contract_id,
              note: rd.interest ? "含利息 " + rd.interest : null
            });
          }
        }
        if (disbFlows.length) await sb.upsert("fund_flows", disbFlows, "dedupe_key");
        if (repayFlows.length) await sb.upsert("fund_flows", repayFlows, "dedupe_key");

        // 清理已不在「记录在案」集合里的自动流水（保留注资/提取）
        if (linkedIds.length) {
          const list = linkedIds.map((id) => encodeURIComponent(id)).join(",");
          await sb.del("fund_flows", "kind=in.(disburse,repay)&contract_id=not.in.(" + list + ")");
        } else {
          await sb.del("fund_flows", "kind=in.(disburse,repay)");
        }
      } catch (e) {
        log("资金流水生成跳过：" + e.message);
      }
    }

    let liquid = null;
    try {
      const lq = await fio.liquid();
      const list = Array.isArray(lq) ? lq : [];
      liquid = list
        .filter((x) => (x.Currency || "") === cfg.currency)
        .reduce((a, x) => a + (Number(x.Amount) || 0), 0);
    } catch (e) {
      log("拉取流动资金失败：" + e.message);
    }

    const patch = { last_fio_sync: nowIso };
    if (liquid !== null) patch.fio_liquid = liquid;
    await sb.patch("bank_state", "id=eq.1", patch);

    log("FIO 同步完成：合同 " + okCount + " 条，流动资金 " + (liquid === null ? "未取到" : liquid));
    return { loans: okCount, liquid, at: nowIso };
  } finally {
    syncing = false;
  }
}

// ---------- HTTP 工具 ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) { reject(new Error("payload too large")); req.destroy(); }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error("invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function authed(req) {
  const token = req.headers["x-admin-token"];
  const expires = sessions.get(token);
  if (expires > Date.now()) return true;
  sessions.delete(token);
  return false;
}

// ---------- 业务操作 ----------
async function getState() {
  const [bank, ledger, requests, contracts, announcements, flows] = await Promise.all([
    sb.get("/bank_state?select=*&id=eq.1"),
    sb.get("/public_bank?select=currency,available,outstanding"),
    sb.get("/loan_requests?select=*&order=created_at.desc&limit=500"),
    sb.get("/contract_status?select=*&order=last_synced_at.desc&limit=1000"),
    sb.get("/announcements?select=*&order=pinned.desc,created_at.desc&limit=200").catch(() => []),
    sb.get("/public_fund_flows?order=occurred_at.desc,id.desc&limit=300").catch(() => [])
  ]);
  return {
    bank: (bank && bank[0]) || null,
    ledger: (ledger && ledger[0]) || null,
    requests: requests || [],
    contracts: contracts || [],
    announcements: announcements || [],
    flows: flows || [],
    config: {
      currency: cfg.currency,
      pollMinutes: cfg.pollMin,
      fioUser: cfg.fioUser ? cfg.fioUser.replace(/.(?=.{2})/g, "•") : "",
      fioConfigured: fio.configured,
      syncing
    },
    logs: logs.slice(-80)
  };
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (p === "/api/login" && method === "POST") {
    const body = await readBody(req);
    const now = Date.now();
    if (now >= loginWindowEnds) {
      loginWindowEnds = now + LOGIN_WINDOW;
      loginFailures = 0;
    }
    if (loginFailures >= MAX_LOGIN_FAILURES) {
      res.setHeader("Retry-After", Math.ceil((loginWindowEnds - now) / 1000));
      return json(res, 429, { ok: false, error: "登录失败次数过多，请稍后重试" });
    }
    const password = typeof body?.password === "string" ? body.password : "";
    if (!crypto.timingSafeEqual(passwordDigest(password), adminPasswordDigest)) {
      loginFailures += 1;
      return json(res, 401, { ok: false, error: "口令错误" });
    }
    loginFailures = 0;
    const token = crypto.randomUUID();
    for (const [key, expires] of sessions) {
      if (expires <= now) sessions.delete(key);
    }
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    sessions.set(token, now + SESSION_TTL);
    log("管理员登录");
    return json(res, 200, { ok: true, token });
  }

  if (p === "/api/logout" && method === "POST") {
    const t = req.headers["x-admin-token"];
    if (t) sessions.delete(t);
    return json(res, 200, { ok: true });
  }

  // 其余接口需要登录
  if (!authed(req)) return json(res, 401, { ok: false, error: "未登录" });

  if (p === "/api/state" && method === "GET") {
    return json(res, 200, await getState());
  }

  if (p === "/api/bank" && method === "POST") {
    const b = await readBody(req);
    const patch = {};
    if (b.total_capital !== undefined) {
      const n = Number(b.total_capital);
      if (!isFinite(n) || n < 0) return json(res, 400, { ok: false, error: "总资金无效" });
      patch.total_capital = n;
    }
    if (b.currency) patch.currency = String(b.currency).slice(0, 8);
    if (!Object.keys(patch).length) return json(res, 400, { ok: false, error: "无更新字段" });
    await sb.patch("bank_state", "id=eq.1", patch);
    log("更新资金：" + JSON.stringify(patch));
    return json(res, 200, { ok: true });
  }

  if (p === "/api/reject" && method === "POST") {
    const b = await readBody(req);
    if (!b.id) return json(res, 400, { ok: false, error: "缺少 id" });
    await sb.patch("loan_requests", "id=eq." + Number(b.id), {
      status: "rejected",
      admin_note: b.note ? String(b.note).slice(0, 500) : null,
      decided_at: new Date().toISOString()
    });
    log("拒绝申请 #" + b.id);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/link" && method === "POST") {
    const b = await readBody(req);
    const id = Number(b.id);
    const input = String(b.contract_id || "").trim();
    if (!id || !input) return json(res, 400, { ok: false, error: "缺少 id 或合同号" });

    // 必须命中「已同步进库」的合同（短号或长号均可）；找不到就拒绝，绝不新建
    const enc = encodeURIComponent(input);
    const found = await sb.get(
      "/contract_status?select=contract_id,local_id,request_id&or=(contract_id.eq." + enc + ",local_id.eq." + enc + ")"
    );
    if (!found || !found.length) {
      return json(res, 404, { ok: false, error: "找不到该合同号（未同步或不存在），已拒绝关联" });
    }
    const row = found[0];
    const contractId = row.contract_id; // 自动用长合同号 xxx-USERNAME

    if (row.request_id != null && Number(row.request_id) !== id) {
      return json(res, 409, { ok: false, error: "该合同已关联到申请 #" + row.request_id });
    }
    const dup = await sb.get("/loan_requests?select=id&contract_id=eq." + encodeURIComponent(contractId) + "&id=neq." + id);
    if (dup && dup.length) return json(res, 409, { ok: false, error: "该合同号已关联到申请 #" + dup[0].id });

    await sb.patch("loan_requests", "id=eq." + id, {
      status: "approved",
      contract_id: contractId,
      admin_note: b.note ? String(b.note).slice(0, 500) : null,
      decided_at: new Date().toISOString()
    });
    // 合同已存在，仅更新其 request_id，不新建合同
    await sb.patch("contract_status", "contract_id=eq." + encodeURIComponent(contractId), { request_id: id });
    log("关联合同 " + contractId + " -> 申请 #" + id);
    // 关联后立即触发一次同步，让该合同的流水尽快出现
    syncNow().catch((e) => log("关联后同步失败：" + e.message));
    return json(res, 200, { ok: true, contract_id: contractId });
  }

  if (p === "/api/announcements" && method === "POST") {
    const b = await readBody(req);
    const title = String(b.title || "").trim();
    const bodyText = String(b.body || "").trim();
    if (!title || !bodyText) return json(res, 400, { ok: false, error: "标题和正文不能为空" });
    await sb.insert("announcements", [{
      title: title.slice(0, 200),
      body: bodyText.slice(0, 5000),
      pinned: !!b.pinned,
      published: b.published !== false
    }]);
    log("发布公告：" + title);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/announcements" && method === "PATCH") {
    const b = await readBody(req);
    if (!b.id) return json(res, 400, { ok: false, error: "缺少 id" });
    const patch = {};
    if (b.title !== undefined) patch.title = String(b.title).trim().slice(0, 200);
    if (b.body !== undefined) patch.body = String(b.body).trim().slice(0, 5000);
    if (b.pinned !== undefined) patch.pinned = !!b.pinned;
    if (b.published !== undefined) patch.published = !!b.published;
    if (!Object.keys(patch).length) return json(res, 400, { ok: false, error: "无更新字段" });
    await sb.patch("announcements", "id=eq." + Number(b.id), patch);
    log("更新公告 #" + b.id);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/announcements" && method === "DELETE") {
    const b = await readBody(req);
    if (!b.id) return json(res, 400, { ok: false, error: "缺少 id" });
    await sb.del("announcements", "id=eq." + Number(b.id));
    log("删除公告 #" + b.id);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/flows" && method === "POST") {
    const b = await readBody(req);
    const kind = String(b.kind || "").toLowerCase();
    if (kind !== "inject" && kind !== "withdraw") {
      return json(res, 400, { ok: false, error: "类型仅支持 inject(注资)/withdraw(提取)" });
    }
    const amount = Number(b.amount);
    if (!isFinite(amount) || amount <= 0) return json(res, 400, { ok: false, error: "金额无效" });
    await sb.insert("fund_flows", [{
      kind,
      direction: kind === "inject" ? "in" : "out",
      amount,
      counterparty: b.counterparty ? String(b.counterparty).slice(0, 120) : null,
      note: b.note ? String(b.note).slice(0, 300) : null
    }]);
    log("资金流水：" + (kind === "inject" ? "注资" : "提取") + " " + amount);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/flows" && method === "DELETE") {
    const b = await readBody(req);
    if (!b.id) return json(res, 400, { ok: false, error: "缺少 id" });
    const rows = await sb.get("/fund_flows?select=kind&id=eq." + Number(b.id));
    if (rows && rows.length && (rows[0].kind === "disburse" || rows[0].kind === "repay")) {
      return json(res, 400, { ok: false, error: "系统自动生成的放贷/还款流水不可删除" });
    }
    await sb.del("fund_flows", "id=eq." + Number(b.id));
    log("删除资金流水 #" + b.id);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/accepting" && method === "POST") {
    const b = await readBody(req);
    const accepting = !!b.accepting;
    await sb.patch("bank_state", "id=eq.1", { accepting_loans: accepting });
    log("贷款申请开关 -> " + (accepting ? "开放" : "停止"));
    return json(res, 200, { ok: true, accepting });
  }

  if (p === "/api/sync" && method === "POST") {
    try {
      const r = await syncNow();
      return json(res, 200, { ok: true, result: r });
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message });
    }
  }

  return json(res, 404, { ok: false, error: "not found" });
}

// ---------- 服务器 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) {
      return await handleApi(req, res, url);
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = fs.readFileSync(path.join(__dirname, "public", "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(cfg.port, "127.0.0.1", () => {
  log("管理端已启动：http://127.0.0.1:" + cfg.port);
  log("FIO 配置：" + (fio.configured ? "已配置 (" + (cfg.fioUser || "token") + ")" : "未配置"));
  log("Supabase：" + (cfg.sbUrl || "未配置"));
  if (fio.configured) {
    syncNow().catch((e) => log("首次同步失败：" + e.message));
    setInterval(() => syncNow().catch((e) => log("定时同步失败：" + e.message)), cfg.pollMin * 60 * 1000);
    log("后台轮询：每 " + cfg.pollMin + " 分钟同步一次");
  } else {
    log("未配置 FIO 账号，自动同步未启动（仍可手动维护申请与资金）");
  }
});
