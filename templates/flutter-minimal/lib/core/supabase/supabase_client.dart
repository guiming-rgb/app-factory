import "package:supabase_flutter/supabase_flutter.dart";

import "../config/env.dart";

Future<void>? _anonymousSignInFlight;
String? supabaseAuthConfigurationError;

/// 初始化 Supabase 并在没有现有登录用户时建立匿名会话。
Future<void> initSupabaseIfConfigured() async {
  if (!Env.hasSupabase) {
    return;
  }
  await Supabase.initialize(
    url: Env.supabaseUrl,
    anonKey: Env.supabaseAnonKey,
  );
  try {
    await ensureAnonymousSession();
  } on AuthException catch (error) {
    supabaseAuthConfigurationError =
        "Supabase 匿名登录失败：请在 Authentication → Providers 开启 "
        "Anonymous Sign-Ins（${error.message}）";
  }
}

/// 已登录（含邮箱等正式账号）时直接复用，不覆盖现有用户。
Future<void> ensureAnonymousSession() async {
  if (!Env.hasSupabase) return;
  final client = Supabase.instance.client;
  if (client.auth.currentSession != null) return;
  final currentFlight = _anonymousSignInFlight;
  if (currentFlight != null) return currentFlight;

  final flight = client.auth.signInAnonymously().then<void>((_) {});
  _anonymousSignInFlight = flight;
  try {
    await flight;
    supabaseAuthConfigurationError = null;
  } finally {
    _anonymousSignInFlight = null;
  }
}

SupabaseClient? get supabaseOrNull {
  if (!Env.hasSupabase) return null;
  final authError = supabaseAuthConfigurationError;
  if (authError != null) throw StateError(authError);
  return Supabase.instance.client;
}

/// 新服务应在每次请求前使用此 helper，以便登出后自动恢复匿名会话。
Future<SupabaseClient?> supabaseClientWithSession() async {
  if (!Env.hasSupabase) return null;
  await ensureAnonymousSession();
  return supabaseOrNull;
}
