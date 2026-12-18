# KHN 圣猫基金会银行

[银行公示页](https://assnew.github.io/)由 GitHub Pages 托管。客户通过 [Atlasaio](https://prun.atlasaio.com/) 授权，首次验证成功自动开户，后续按 Atlasaio 用户 ID 登录。无需客户注册或管理员预审。贷款审批仍由本地管理端处理。

- [上线 Atlasaio 登录](account/配置清单.md) 包含回调地址、数据库迁移、Supabase Edge Function 部署、验收与停用步骤。
- [整站部署说明](部署说明.md) 包含公示页、本地管理端和 FIO 同步。

合并到 main 仅更新 Pages 代码。请先配置 Supabase 和 Atlasaio，再发布登录入口。
