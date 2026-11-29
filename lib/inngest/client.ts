import { Inngest } from "inngest";

export const inngest = new Inngest({
  id: "app-factory",
  name: "App 生产工厂",
  // 生产环境强制关闭 Inngest Dev 模式，防止误配 INNGEST_DEV=1 导致 /api/inngest 跳过签名校验
  isDev: process.env.NODE_ENV === "production" ? false : undefined,
});
