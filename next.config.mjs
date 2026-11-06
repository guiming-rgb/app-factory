/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Next 14.2 使用实验字段；Next 15 起更名为顶层 serverExternalPackages。
    // miniprogram-compiler 依赖 __dirname 定位 bin/mac/wcc，不可打进 .next/server。
    serverComponentsExternalPackages: ["miniprogram-compiler"],
    serverActions: { bodySizeLimit: "2mb" },
    optimizePackageImports: ["@supabase/supabase-js", "@supabase/ssr"],
  }
};

export default nextConfig;
