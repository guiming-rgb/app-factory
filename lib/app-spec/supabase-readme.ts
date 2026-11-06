export function renderGeneratedSupabaseReadme(
  tableNames: string[],
  options: { includeCli?: boolean } = {}
): string {
  const cliStep = options.includeCli
    ? "\n5. 或在本地使用 Supabase CLI：`supabase db push`\n"
    : "\n";
  const tables = tableNames.length
    ? tableNames.map((table) => `- **${table}**`).join("\n")
    : "（无）";

  return `# Supabase 后端配置

本目录包含 App 生产工厂自动生成的数据库迁移脚本。

## 必做配置

1. 在 Supabase Dashboard 打开 **Authentication → Providers**
2. 开启 **Anonymous Sign-Ins**
3. 只向 App 配置 Project URL 与 anon/publishable key，禁止放入 service_role key
4. 在 SQL Editor 执行 \`migrations/001_create_tables.sql\`${cliStep}
未开启 Anonymous Sign-Ins 时，生成 App 会显示明确的“Supabase 匿名登录失败”配置错误，不会把假数据当作成功结果。

## 安全模型

- App 首次访问会创建匿名 Auth 用户，PostgREST 使用该用户的 access token，而不是把 anon key 当作 Bearer 会话。
- 每张业务表都包含 \`owner_id\` 或 \`user_id\`，默认值为 \`auth.uid()\`；RLS 的 CRUD 策略只允许当前用户访问自己的行。
- Supabase 匿名用户属于 \`authenticated\` 角色，不要用“允许所有 authenticated 用户”的策略替代 owner 隔离。
- 匿名账号可能被自动化滥用；生产环境建议启用 CAPTCHA，并配合 Auth rate limits、用量告警与定期清理匿名用户。
- 清除本地会话后会创建新的匿名用户，旧匿名用户的数据不会自动迁移；需要跨设备/长期保留时应提供账号绑定升级流程。

## 表结构

${tables}
`;
}
