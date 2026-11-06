import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-sans"
});

// CSP nonce 按请求生成；页面必须动态渲染，Next 才能为框架脚本注入 nonce。
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: {
    default: "App 生产工厂 · AI 应用创作工作台",
    template: "%s · App 生产工厂"
  },
  description: "通过 9 个 AI Agent 串行协作，生成 Flutter、微信小程序与鸿蒙应用方案和源码。",
  applicationName: "App 生产工厂",
  keywords: ["AI 应用开发", "Flutter", "微信小程序", "HarmonyOS"],
  robots: { index: true, follow: true }
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className={inter.variable}>
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
