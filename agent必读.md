# Agent 必读

> 给后续接手/协作的 Agent 的须知。会不定期追加内容。动手前先扫一眼这里。

## 项目一句话
「KHN 圣猫基金会银行」：公网静态站（GitHub Pages，`D:\g1thup` 根目录）+ Supabase（Postgres/视图/RLS/RPC）+ 本地 Node 管理端（`admin/`，仅 `127.0.0.1`）。核心业务：用户提交贷款申请 → 管理员在本地管理端审批并关联 FIO 游戏合同号 → 定时用 FIO API 同步合同/资金 → 公网透明展示。

## 客户登录
- GitHub Pages 的 `account/` 调用托管在 Supabase 的 `supabase/functions/bank-auth/`。仅支持 Atlasaio，按稳定用户 ID 自动开户。客户登录与管理员登录、贷款审批相互独立。
- OAuth 密钥保存在 Edge Functions Secrets，保持 `bank_auth` 私有。修改登录时同步更新 [配置清单](account/配置清单.md) 和受影响页面的资源版本。
- 仓库根目录的 npm 依赖用于隔离测试。合并前端不会自动迁移数据库或发布函数。

## 硬约束 / 约定
- **公网前端**（`index.html` / `app.js` / `config.js` / `styles.css`）只能放 Publishable key，永远不放 Secret key / FIO Token / 管理员口令。
- **`admin/.env`**（已被 `.gitignore` 忽略）保存敏感项：`SUPABASE_SECRET_KEY`、`FIO_USERNAME/PASSWORD/AUTH_TOKEN`、`ADMIN_PASSWORD`、SMTP 凭据。不要把它提交、不要外传。
- 数据库改动写进 `supabase/migrate.sql`（幂等增量，用户自己到 Supabase SQL Editor 跑）；全新安装用 `supabase/schema.sql`。
- 管理端是零依赖 Node（仅 `nodemailer` 一个依赖）；运行 `cd admin && node server.js`，从磁盘读 `admin/public/index.html`。
- 前端改版后推送时要**升 `index.html` 里的 `?v=` 版本号**破缓存。
- **未经用户明确说"推送/推流"不要 `git push`**。
- 前端对可能缺失的视图列要带回退（先按新列查、失败再去掉该列），避免数据库未迁移时页面崩。
- 公开视图只暴露必要列；内部列（如 `disbursed/injected/withdrawn/fio_liquid/last_fio_sync/last_synced_at`、`contract_id`、`dedupe_key`）不对外。

## 安全重点（当前结论）
**本地管理端的口令/会话加固不是安全重点**（PR #2 加的 "ADMIN_PASSWORD ≥12 位、SHA-256+timingSafeEqual、会话 TTL/上限、登录失败限流" 属于防御纵深，可保留但别当成主防线）。

理由：管理端只监听 `127.0.0.1`；**一旦本机被攻破，`admin/.env` 里的口令、Supabase Secret key、FIO 凭据都已泄露**，这时口令强度/时序比较/会话过期/登录限流全部失效。它只在"攻击者够得到 HTTP 接口但读不到 `.env`"的弱场景（同机其他用户、端口被转发/穿透、恶意网页打 localhost）才有意义。

真正的优先级：
1. **不要把 8787 暴露到公网/局域网**（保持 `127.0.0.1`）；
2. **护好 `admin/.env`**（已 gitignore、勿外传）——这才是命门；
3. 若在意浏览器侧攻击：补 `Host` / `Origin` / `Sec-Fetch-Site` 校验（比本地口令更对症）；
4. **云端侧才是真正不可妥协的**（公网匿名可达）：RLS、anon 与 service key 分离、输入校验/限流、最小权限；
5. 怀疑主机已沦陷时：正确动作是**轮换所有密钥**，而不是加长口令。

结论：别在本地管理端安全上过度投入。（可另补的：Host/Origin 校验、登录限流改为按来源/可配置。）
