# Flutter 最小模板（app_factory_minimal）

> App 生产工厂 **MVP v2a** 固定骨架。配套：[v2a-Flutter-最小模板-目录结构.md](../../docs/v2a-Flutter-最小模板-目录结构.md)

## 本地运行

```bash
cd templates/flutter-minimal
flutter pub get
dart analyze
flutter test
```

### 桌面（Mac 笔记本 / iMac / Windows）

```bash
flutter run -d macos      # 苹果电脑
flutter run -d windows    # Windows 10/11
flutter build macos
flutter build windows
```

## Supabase（可选）

构建时传入（与工厂 `.env.local` 对齐）：

```bash
flutter run \
  --dart-define=SUPABASE_URL=https://YOUR_PROJECT.supabase.co \
  --dart-define=SUPABASE_ANON_KEY=your_anon_key
```

未配置时使用占位 UI，仍可 `dart analyze` 通过。

必须同时在 Supabase Dashboard 的 **Authentication → Providers** 开启
**Anonymous Sign-Ins**。应用启动时仅在没有现有登录用户时调用
`auth.signInAnonymously()`，不会覆盖邮箱等已有会话。生成 SQL 使用
`auth.uid()` 做逐用户 RLS 隔离；不要开放 anon 全表访问。生产环境建议配置
CAPTCHA、Auth rate limits 与用量告警。未开启匿名登录时页面会显示明确配置错误。

## Generator

复制本目录 → 按 App Spec 生成 `lib/features/*` 与 `lib/router/app_router.dart`。
