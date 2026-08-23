# App 生产工厂 (v6)

AI 原生软件生产平台：输入 App 想法 → 9 个 Agent 串行生成方案 → 提取 App Spec → 生成 Flutter、微信小程序与鸿蒙三栈源码。

## 当前产品契约

- **生产流程**：第 0 阶段机会/战略/一线比对（规则+行业模板）后接 9 个 Agent 串行。说明见 docs/2026-08-23_研究战略一线比对.md。
- **生成覆盖**：19 个行业配置；App Spec 真源支持 23 种 screen type。
- **交付形态**：可生成 Flutter、微信小程序、鸿蒙 ArkTS 三栈源码，供继续开发、配置和构建。
- **验证边界**：鸿蒙当前仅做结构验证；微信/Flutter 编译会依本机 SDK 与工具链条件执行，缺少环境时可标记为 `skipped`，不等于编译通过。
- **发行边界**：上架前仍需各平台 AppID/包名、签名证书、商店资料、隐私合规、支付与后端环境等配置；不承诺零改动一键上架。

## 能力矩阵

| 能力 | 当前范围 |
|------|----------|
| 代码生成 | Flutter + 微信小程序 + 鸿蒙源码；23 种 screen type |
| 行业配置 | 19 个行业模板与配置 |
| 后端 | DDL + RLS + API / Edge Function 生成能力 |
| Auth | 邮箱登录、社交登录与企业 SSO 代码路径；发行前需环境配置 |
| 质量 | 单元测试、结构门禁、可选编译门禁与生成质量记录 |
| CI/CD | 工厂自身 CI 与生成物验证脚本；平台签名/提审需外部凭证 |
| 计费 | Stripe Webhook 与订单状态机；真实支付仍需商户和后端配置 |

## 快速开始

```bash
npm install
cp .env.local.example .env.local  # 配置 Supabase + 模型服务
npm run dev                        # 终端 A
npm run inngest:dev               # 终端 B
open http://localhost:3000
```

## 测试

Phase 0 子集命令是 test:research；本地简报命令是 research:phase0。


```bash
npm test
npm run test:e2e
npm run test:coverage
npm run validate:spec
```

## 脚本速查

| 命令 | 用途 |
|------|------|
| `npm run docs:dev` | 文档站开发 |
| `npm run docs:api` | API 文档生成 |
| `npm run perf` | 性能压测 |
| `npm run verify:prod` | 生产环境验证（需要对应环境配置） |
| `npm run changelog` | Changelog 生成 |
| `npm run db:backup` | 数据库备份 |
| `npm run db:migration:status` | 迁移状态 |
