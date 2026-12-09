function createSupabase({ url, key }) {
  if (!url || !key) throw new Error("缺少 Supabase 配置（SUPABASE_URL / SUPABASE_SECRET_KEY）");
  const base = url.replace(/\/+$/, "") + "/rest/v1";

  async function req(path, opts) {
    opts = opts || {};
    const headers = Object.assign(
      {
        apikey: key,
        Authorization: "Bearer " + key,
        "Content-Type": "application/json"
      },
      opts.prefer ? { Prefer: opts.prefer } : {},
      opts.headers || {}
    );
    const res = await fetch(base + path, {
      method: opts.method || "GET",
      headers,
      body: opts.body != null ? JSON.stringify(opts.body) : undefined
    });
    const text = await res.text();
    if (!res.ok) throw new Error("Supabase " + res.status + " " + text);
    return text ? JSON.parse(text) : null;
  }

  return {
    get: (path, headers) => req(path, { headers }),
    insert: (table, rows, prefer) =>
      req("/" + table, { method: "POST", body: rows, prefer: prefer || "return=representation" }),
    patch: (table, where, patch) =>
      req("/" + table + "?" + where, { method: "PATCH", body: patch, prefer: "return=representation" }),
    del: (table, where) =>
      req("/" + table + "?" + where, { method: "DELETE", prefer: "return=representation" }),
    upsert: (table, rows, onConflict) =>
      req("/" + table + "?on_conflict=" + encodeURIComponent(onConflict), {
        method: "POST",
        body: rows,
        prefer: "resolution=merge-duplicates,return=representation"
      })
  };
}

module.exports = { createSupabase };
