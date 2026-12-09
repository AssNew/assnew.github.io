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
  adminPassword: process.env.ADMIN_PASSWORD || "admin",
  sbUrl: process.env.SUPABASE_URL,
  sbKey: process.env.SUPABASE_SECRET_KEY,
  fioBase: process.env.FIO_BASE_URL || "https://rest.fnar.net",
  fioUser: process.env.FIO_USERNAME || "",
  fioPass: process.env.FIO_PASSWORD || "",
  fioToken: process.env.FIO_AUTH_TOKEN || "",
  currency: process.env.BANK_CURRENCY || "CIS",
  pollMin: Number(process.env.POLL_MINUTES || 3)
};

const sb = createSupabase({ url: cfg.sbUrl, key: cfg.sbKey });
const fio = createFio({
  baseUrl: cfg.fioBase,
  username: cfg.fioUser,
  password: cfg.fioPass,
  token: cfg.fioToken
});

const sessions = new Set();
const logs = [];
function log(msg) {
  const line = "[" + new Date().toISOString() + "] " + msg;
  logs.push(line);
  if (logs.length > 300) logs.shift();
  console.log(line);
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
        fio_status: n.fio_status,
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
        log("批量 upsert 失败，改为逐条：" + e.message);
        for (const r of rows) {
          try { await sb.upsert("contract_status", [r], "contract_id"); okCount++; }
          catch (e2) { log("跳过合同 " + r.contract_id + "：" + e2.message); }
        }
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
  const t = req.headers["x-admin-token"];
  return t && sessions.has(t);
}

// ---------- 业务操作 ----------
async function getState() {
  const [bank, requests, contracts] = await Promise.all([
    sb.get("/bank_state?select=*&id=eq.1"),
    sb.get("/loan_requests?select=*&order=created_at.desc&limit=500"),
    sb.get("/contract_status?select=*&order=last_synced_at.desc&limit=1000")
  ]);
  const reqMap = {};
  for (const r of requests || []) reqMap[r.id] = r;
  return {
    bank: (bank && bank[0]) || null,
    requests: requests || [],
    contracts: contracts || [],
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
    if (String(body.password || "") !== cfg.adminPassword) {
      return json(res, 401, { ok: false, error: "口令错误" });
    }
    const token = crypto.randomUUID();
    sessions.add(token);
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
    const contractId = String(b.contract_id || "").trim();
    if (!id || !contractId) return json(res, 400, { ok: false, error: "缺少 id 或合同号" });
    // 一个合同号只能关联一个申请
    const dup = await sb.get("/loan_requests?select=id&contract_id=eq." + encodeURIComponent(contractId) + "&id=neq." + id);
    if (dup && dup.length) return json(res, 409, { ok: false, error: "该合同号已关联到申请 #" + dup[0].id });

    await sb.patch("loan_requests", "id=eq." + id, {
      status: "approved",
      contract_id: contractId,
      admin_note: b.note ? String(b.note).slice(0, 500) : null,
      decided_at: new Date().toISOString()
    });
    await sb.upsert("contract_status", [{ contract_id: contractId, request_id: id }], "contract_id");
    log("关联合同 " + contractId + " -> 申请 #" + id);
    return json(res, 200, { ok: true });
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
