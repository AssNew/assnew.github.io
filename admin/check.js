"use strict";
// 本地自检：验证 admin/.env 中的 Supabase 密钥与 FIO 账号是否可用
// 用法： node admin/check.js
const fs = require("fs");
const path = require("path");

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}
loadEnv(path.join(__dirname, ".env"));

const URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SECRET = process.env.SUPABASE_SECRET_KEY || "";
const PUB = (process.env.SUPABASE_PUBLISHABLE_KEY || "") || "sb_publishable_wC31hi0b0zsdKtxLnvVF-g_nsZLhlsX";

const ok = (m) => console.log("  \x1b[32m✔\x1b[0m " + m);
const bad = (m) => console.log("  \x1b[31m✘\x1b[0m " + m);
const info = (m) => console.log("  · " + m);

async function hit(pathname, headers) {
  const res = await fetch(URL + "/rest/v1" + pathname, { headers });
  const text = await res.text();
  return { status: res.status, text };
}

async function testSupabase() {
  console.log("\n[1] Supabase");
  info("URL: " + (URL || "(未设置)"));

  // 项目连通性（publishable 读公开视图）
  try {
    const r = await hit("/public_bank?select=*", { apikey: PUB, Authorization: "Bearer " + PUB });
    if (r.status === 200) ok("项目可达，Publishable key 正常（public_bank 可读）");
    else if (r.status === 401) bad("Publishable key 无效或未建视图（HTTP 401）");
    else if (r.status === 404) bad("视图 public_bank 不存在，请先跑 supabase/schema.sql（HTTP 404）");
    else info("public_bank -> HTTP " + r.status);
  } catch (e) {
    bad("无法连接 Supabase：" + e.message);
    return false;
  }

  // Secret key（需能直接读基础表 bank_state，绕过 RLS）
  if (!SECRET) {
    bad("未设置 SUPABASE_SECRET_KEY");
    return false;
  }
  try {
    const r = await hit("/bank_state?select=*", { apikey: SECRET, Authorization: "Bearer " + SECRET });
    if (r.status === 200) {
      ok("Secret key 有效（可直接读基础表 bank_state）");
    } else if (r.status === 401) {
      bad("Secret key 被拒绝（HTTP 401）：值错误 / 已禁用 / 非本项目。请到 Settings → API Keys 重新复制或 Regenerate");
    } else {
      bad("Secret key 读取 bank_state -> HTTP " + r.status + "：" + r.text.slice(0, 120));
    }
  } catch (e) {
    bad("Secret key 测试失败：" + e.message);
  }
  return true;
}

async function testFio() {
  console.log("\n[2] FIO");
  const base = (process.env.FIO_BASE_URL || "https://rest.fnar.net").replace(/\/+$/, "");
  const user = process.env.FIO_USERNAME || "";
  const pass = process.env.FIO_PASSWORD || "";
  let token = process.env.FIO_AUTH_TOKEN || "";

  if (!user) { bad("未设置 FIO_USERNAME"); return; }
  info("账号: " + user);

  if (!token && pass) {
    try {
      const res = await fetch(base + "/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ UserName: user, Password: pass })
      });
      if (!res.ok) { bad("FIO 登录失败 HTTP " + res.status + "：" + (await res.text()).slice(0, 120)); return; }
      const j = await res.json();
      token = j.AuthToken;
      ok("FIO 登录成功（AuthToken 已获取）");
    } catch (e) { bad("FIO 登录异常：" + e.message); return; }
  } else if (token) {
    ok("使用 .env 中的 FIO_AUTH_TOKEN");
  } else {
    bad("既没有 FIO_PASSWORD 也没有 FIO_AUTH_TOKEN");
    return;
  }

  try {
    const res = await fetch(base + "/contract/loans/" + encodeURIComponent(user), { headers: { Authorization: token } });
    if (res.status === 401) { bad("查合同 401：token 与其账号不符或过期"); return; }
    if (res.status === 204) { ok("查合同成功（该账号暂无贷款合同，204）"); return; }
    if (!res.ok) { bad("查合同失败 HTTP " + res.status); return; }
    const arr = await res.json();
    ok("查合同成功，贷款合同 " + (Array.isArray(arr) ? arr.length : 0) + " 条");
  } catch (e) { bad("查合同异常：" + e.message); }

  try {
    const res = await fetch(base + "/rain/userliquid/" + encodeURIComponent(user), { headers: { Authorization: token } });
    if (res.ok || res.status === 204) ok("流动资金接口可用");
    else bad("流动资金接口 HTTP " + res.status);
  } catch (e) { bad("流动资金异常：" + e.message); }
}

(async () => {
  console.log("=== FIO 银行 本地配置自检 ===");
  const reachable = await testSupabase();
  if (reachable) await testFio();
  console.log("\n完成。\n");
})();
