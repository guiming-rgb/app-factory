# App 生产工厂 — 一页简报

> **用途**：开工第一眼；细节见 [执行计划.md](./执行计划.md)、[HANDOFF.md](./HANDOFF.md)。

## 当前事实（截至 2026-07-11）

- **流程**：9 个 Agent 串行协作，产出项目方案与 App Spec。
- **覆盖**：19 个行业配置；代码真源支持 23 种 screen type。
- **生成**：Flutter、微信小程序、鸿蒙 ArkTS 三栈源码均可生成。
- **验证**：鸿蒙仅结构验证；微信/Flutter 编译依赖本机 SDK/CLI，环境不足时允许 `skipped`，不得记作编译通过。
- **发行**：需要各平台账号、AppID/包名、签名证书、商店资料、隐私合规及支付/后端配置；不承诺零改动一键上架。
- **代码真源**：[CLAUDE.md](../CLAUDE.md) · `lib/app-spec/` · 三栈 codegen 目录。

## 当前开放边界

1. 真实支付仍需 Stripe/微信商户配置、客户端 SDK 与后端/Webhook 的真实确认；仅创建 `pending` 订单不代表支付成功。
2. 鸿蒙 `hvigor`/DevEco 编译链尚未纳入通用自动门禁，当前结果只代表结构校验。
3. 微信/Flutter 编译是否执行取决于当前环境；`skipped` 不是 `passed`。

## 入口

| 用途 | URL / 命令 |
|------|------------|
| 生产 Web | https://app-factory-five.vercel.app |
| 本地 Web | http://localhost:3001 |
| 本地双进程 | `npm run dev:codegen:3001` |
| 相关门禁 | `npm test` · `verify:industry:templates` · `verify:industry:parity` · `verify:industry:e2e` |

## 历史快照（2026-06-17，不代表当前发行状态）

当时记录了安全合规 Agent migration、Vercel redeploy 与 Apple/Windows Secrets 等维护事项。后续状态以本页“当前事实”和 [HANDOFF.md](./HANDOFF.md) 为准。
