# Harmony 最小模板（App Factory C6 PoC）

- **用途**：从 App Spec 生成可导入 DevEco Studio 的 ArkTS 工程骨架
- **验收**：`npm run verify:c6:harmony`
- **构建**：本地需 DevEco / hvigor（首版不做 CI 门禁）

## 导入

1. DevEco Studio → Open → 本目录
2. Sync → Run on 模拟器

## Supabase

填写 Project URL 与 anon/publishable key 后，还必须在 Supabase Dashboard 的
**Authentication → Providers** 开启 **Anonymous Sign-Ins**。所有 REST 请求由
`SupabaseConfig` 先建立匿名 session，并使用 access token；生成 SQL 通过
`auth.uid()` 做 owner RLS 隔离，不允许简单开放 anon。生产环境建议启用 CAPTCHA、
Auth rate limits 和用量告警。未开启匿名登录时服务会抛出明确配置错误。
