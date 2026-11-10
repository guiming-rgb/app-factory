const { isSupabaseConfigured } = require("./config");
const { request, currentUserId, ensureSession } = require("./supabase");

/**
 * 昵称：聊天里的发送人、动态和照片的署名都用它。
 * 云端存 nicknames 表（所有人可读、只能改自己的），本机模式存在这台设备上。
 */
const LOCAL_KEY = "my_nickname";
const MAX_LENGTH = 20;
const cache = {};

async function myId() {
  await ensureSession();
  return currentUserId();
}

async function mine() {
  if (!isSupabaseConfigured()) return wx.getStorageSync(LOCAL_KEY) || "";
  const id = await myId();
  if (!id) return "";
  if (cache[id] !== undefined) return cache[id];
  const rows = await request(`nicknames?select=nickname&id=eq.${encodeURIComponent(id)}&limit=1`);
  cache[id] = Array.isArray(rows) && rows[0] ? String(rows[0].nickname || "") : "";
  return cache[id];
}

async function save(nickname) {
  const name = String(nickname || "").trim();
  if (!name || name.length > MAX_LENGTH) throw new Error(`昵称要 1 到 ${MAX_LENGTH} 个字`);
  if (!isSupabaseConfigured()) {
    wx.setStorageSync(LOCAL_KEY, name);
    return;
  }
  const id = await myId();
  if (!id) throw new Error("请先登录");
  await request("nicknames", {
    method: "POST",
    data: { id, nickname: name },
    prefer: "resolution=merge-duplicates,return=representation"
  });
  cache[id] = name;
}

function display(id) {
  const value = String(id || "");
  if (cache[value]) return cache[value];
  return `用户 ${value.slice(0, 4)}`;
}

/** 批量查别人的昵称；查不到的显示「用户」加账号前 4 位 */
async function lookup(ids) {
  const all = [...new Set((ids || []).map(String).filter(Boolean))];
  const missing = all.filter((id) => cache[id] === undefined);
  if (missing.length > 0 && isSupabaseConfigured()) {
    const list = missing.map((id) => `%22${encodeURIComponent(id)}%22`).join(",");
    const rows = await request(`nicknames?select=id,nickname&id=in.(${list})`);
    (Array.isArray(rows) ? rows : []).forEach((row) => { cache[String(row.id)] = String(row.nickname || ""); });
  }
  const names = {};
  all.forEach((id) => { names[id] = display(id); });
  return names;
}

/** 发布署名：有昵称用昵称；云端没设时用「用户 + 账号前 4 位」；本机模式用「我」 */
async function signature() {
  const name = await mine();
  if (name) return name;
  if (!isSupabaseConfigured()) return "我";
  return display(await myId());
}

module.exports = { mine, save, lookup, display, signature, MAX_LENGTH };
