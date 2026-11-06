// App 生产工厂 · 微信原生小程序最小模板（v2b）
const i18n = require('./utils/i18n');
const crashReporter = require('./utils/crash-reporter');
const { initializeAuth, isSupabaseConfigured } = require('./utils/supabase');

App({
  globalData: {
    supabaseUrl: "",
    supabaseAnonKey: "",
    privacyAccepted: false,
    locale: 'zh'
  },

  onLaunch() {
    const accepted = wx.getStorageSync("privacy_accepted");
    this.globalData.privacyAccepted = accepted === true || accepted === "true";

    // Initialize internationalization
    const locale = i18n.initLocale();
    this.globalData.locale = locale;

    // Initialize crash reporter
    crashReporter.init();

    // 预热匿名会话；请求层仍会 single-flight 自愈，避免启动竞态。
    if (isSupabaseConfigured()) {
      initializeAuth().catch((error) => {
        this.globalData.supabaseAuthError =
          error && error.message ? error.message : "Supabase 匿名登录配置错误";
        console.error("[Supabase Auth]", this.globalData.supabaseAuthError);
      });
    }
  }
});
