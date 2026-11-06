const { getConfig, isSupabaseConfigured } = require("./config");

/**
 * Supabase REST 封装（小程序无官方 SDK，走 HTTPS + 匿名 Auth + RLS）
 * 合法域名须在微信公众平台配置 request 白名单。
 */
const ACCESS_TOKEN_KEY = "supabase_access_token";
const REFRESH_TOKEN_KEY = "supabase_refresh_token";
const USER_ID_KEY = "supabase_user_id";
let sessionFlight = null;

function configurationError(detail) {
  const message = detail && (detail.msg || detail.message || detail.error_description);
  return new Error(
    `Supabase 匿名登录失败：请在 Dashboard → Authentication → Providers 中开启 Anonymous Sign-Ins${message ? `（${message}）` : ""}`
  );
}

function rawRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: options.method || "GET",
      header: options.header || {},
      data: options.data,
      success(res) {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data);
        } else {
          const error = new Error(
            `Supabase HTTP ${res.statusCode}: ${JSON.stringify(res.data)}`
          );
          error.statusCode = res.statusCode;
          error.responseData = res.data;
          reject(error);
        }
      },
      fail: reject
    });
  });
}

function saveSession(session) {
  if (!session || !session.access_token) return;
  wx.setStorageSync(ACCESS_TOKEN_KEY, session.access_token);
  // 兼容旧生成页面读取的 key。
  wx.setStorageSync("supabase_token", session.access_token);
  if (session.refresh_token) {
    wx.setStorageSync(REFRESH_TOKEN_KEY, session.refresh_token);
  }
  if (session.user && session.user.id) {
    wx.setStorageSync(USER_ID_KEY, session.user.id);
  }
}

function currentUserId() {
  return wx.getStorageSync(USER_ID_KEY) || "";
}

function clearSession() {
  wx.removeStorageSync(ACCESS_TOKEN_KEY);
  wx.removeStorageSync(REFRESH_TOKEN_KEY);
  wx.removeStorageSync(USER_ID_KEY);
  wx.removeStorageSync("supabase_token");
}

function authRequest(path, options = {}) {
  if (!isSupabaseConfigured()) {
    return Promise.reject(new Error("Supabase 未配置：请在 app.js globalData 填入 URL 与 anon key"));
  }
  const { url, anonKey } = getConfig();
  const cleanPath = String(path || "").replace(/^\//, "");
  return rawRequest(`${url}/${cleanPath}`, {
    method: options.method,
    header: {
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
      "Content-Type": "application/json",
      ...(options.header || {})
    },
    data: options.data !== undefined ? options.data : options.body
  });
}

async function createAnonymousSession() {
  try {
    const session = await authRequest("auth/v1/signup", {
      method: "POST",
      data: {}
    });
    if (!session || !session.access_token) throw configurationError(session);
    saveSession(session);
    return session.access_token;
  } catch (error) {
    if (error && error.message && error.message.startsWith("Supabase 匿名登录失败")) {
      throw error;
    }
    throw configurationError(error && error.responseData);
  }
}

async function refreshSession() {
  const refreshToken = wx.getStorageSync(REFRESH_TOKEN_KEY);
  if (!refreshToken) return "";
  try {
    const session = await authRequest("auth/v1/token?grant_type=refresh_token", {
      method: "POST",
      data: { refresh_token: refreshToken }
    });
    if (!session || !session.access_token) return "";
    saveSession(session);
    return session.access_token;
  } catch (_error) {
    clearSession();
    return "";
  }
}

function ensureSession(forceRenew = false) {
  if (!isSupabaseConfigured()) {
    return Promise.reject(new Error("Supabase 未配置：请在 app.js globalData 填入 URL 与 anon key"));
  }
  if (!forceRenew) {
    const cached = wx.getStorageSync(ACCESS_TOKEN_KEY) || wx.getStorageSync("supabase_token");
    if (cached) return Promise.resolve(cached);
  }
  if (sessionFlight) return sessionFlight;
  sessionFlight = (async () => {
    const refreshed = await refreshSession();
    return refreshed || createAnonymousSession();
  })().finally(() => {
    sessionFlight = null;
  });
  return sessionFlight;
}

async function request(path, options = {}) {
  const { url, anonKey } = getConfig();
  const cleanPath = String(path || "").replace(/^\//, "");
  const send = async (token) => rawRequest(`${url}/rest/v1/${cleanPath}`, {
    method: options.method,
    header: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...(options.header || {})
    },
    data: options.data !== undefined ? options.data : options.body
  });

  let token = await ensureSession();
  try {
    return await send(token);
  } catch (error) {
    if (!error || error.statusCode !== 401) throw error;
    token = await ensureSession(true);
    return send(token);
  }
}

module.exports = {
  request,
  authRequest,
  ensureSession,
  initializeAuth: ensureSession,
  saveSession,
  currentUserId,
  isSupabaseConfigured
};
