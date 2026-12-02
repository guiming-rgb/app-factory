/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Next 14.2 使用实验字段；Next 15 起更名为顶层 serverExternalPackages。
    // miniprogram-compiler 依赖 __dirname 定位 bin/mac/wcc，不可打进 .next/server。
    serverComponentsExternalPackages: ["miniprogram-compiler"],
    // 生成器通过 path.join(process.cwd(), "templates", ...) 动态加载三栈与行业模板，
    // 必须显式纳入 Serverless 文件追踪，同时排除本地缓存/构建目录避免超出函数体积限制。
    outputFileTracingIncludes: {
      "/api/inngest": ["./templates/**/*"],
      "/api/projects/**": ["./templates/**/*"],
      "/api/webhook/codegen": ["./templates/**/*"],
    },
    outputFileTracingExcludes: {
      "/api/**": [
        "templates/**/.dart_tool/**",
        "templates/**/build/**",
        "templates/**/.git/**",
        "templates/**/Pods/**",
        "templates/**/.gradle/**",
      ],
    },
    serverActions: { bodySizeLimit: "2mb" },
    optimizePackageImports: ["@supabase/supabase-js", "@supabase/ssr"],
  }
};

export default nextConfig;
