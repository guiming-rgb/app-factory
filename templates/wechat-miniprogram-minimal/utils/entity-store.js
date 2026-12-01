const { isSupabaseConfigured } = require("./config");
const { request, currentUserId } = require("./supabase");
const nicknames = require("./nicknames");

/**
 * 小程序的唯一数据入口。配了 Supabase 走云端；
 * 没配走本机存储，打开就能完整使用，数据只留在这台设备。
 */
const PREFIX = "entity_table:";
const registry = { byTable: {}, seed: {} };

function register(entities, seed) {
  Object.keys(entities).forEach((key) => {
    registry.byTable[entities[key].table] = entities[key];
  });
  registry.seed = seed || {};
}

function byTable(table) {
  return registry.byTable[table];
}

function isCloud() {
  return isSupabaseConfigured();
}

function readTable(table) {
  const stored = wx.getStorageSync(PREFIX + table);
  if (Array.isArray(stored)) return stored.map((row) => Object.assign({}, row));
  return (registry.seed[table] || []).map((row) => Object.assign({}, row));
}

function writeTable(table, rows) {
  wx.setStorageSync(PREFIX + table, rows);
}

function newId() {
  return `local-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

function eq(value) {
  return `eq.${encodeURIComponent(String(value))}`;
}

async function list(entity, options) {
  const opts = options || {};
  const where = opts.where || {};
  /** 字段值在给定集合里，比如「关注的人发的动态」 */
  const whereIn = opts.whereIn || {};
  const search = (opts.search || "").trim();
  const orderBy = opts.orderBy || "created_at";
  const limit = opts.limit || 20;
  const offset = opts.offset || 0;
  if (isCloud()) {
    const parts = [
      "select=*",
      `order=${orderBy}.${opts.ascending ? "asc" : "desc"}`,
      `limit=${limit}`,
      `offset=${offset}`
    ];
    Object.keys(where).forEach((key) => parts.push(`${key}=${eq(where[key])}`));
    Object.keys(whereIn).forEach((key) => {
      const values = whereIn[key].map((value) => `%22${encodeURIComponent(String(value))}%22`);
      parts.push(`${key}=in.(${values.join(",")})`);
    });
    if (entity.catalog && !opts.includeInactive) {
      parts.push("is_active=eq.true");
    }
    if (search && entity.searchFields.length > 0) {
      const pattern = encodeURIComponent(search.replace(/,/g, " "));
      parts.push(`or=(${entity.searchFields.map((f) => `${f}.ilike.*${pattern}*`).join(",")})`);
    }
    return request(`${entity.table}?${parts.join("&")}`);
  }
  const term = search.toLowerCase();
  const rows = readTable(entity.table).filter((row) => {
    if (entity.catalog && !opts.includeInactive && row.is_active === false) return false;
    const hit = Object.keys(where).every((key) => String(row[key]) === String(where[key]))
      && Object.keys(whereIn).every((key) => row[key] !== null && row[key] !== undefined
        && whereIn[key].map(String).includes(String(row[key])));
    if (!hit) return false;
    if (!term) return true;
    return entity.searchFields.some((f) => String(row[f] || "").toLowerCase().includes(term));
  });
  rows.sort((a, b) => {
    const order = compareValues(a[orderBy], b[orderBy]);
    return opts.ascending ? order : -order;
  });
  return rows.slice(offset, offset + limit);
}

/** 数字按大小比，否则 100 会排在 9 前面 */
function compareValues(a, b) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a === undefined || a === null ? "" : a).localeCompare(String(b === undefined || b === null ? "" : b));
}

async function get(entity, id) {
  if (isCloud()) {
    const rows = await request(`${entity.table}?select=*&id=${eq(id)}&limit=1`);
    return rows && rows.length > 0 ? rows[0] : null;
  }
  return readTable(entity.table).find((row) => String(row.id) === String(id)) || null;
}

async function insert(entity, input) {
  // 署名由系统填：动态、照片的作者昵称不让用户每次自己写
  const values = Object.assign({}, input);
  if (!entity.readOnly && entity.fields.some((field) => field.name === "author_name") && !String(values.author_name || "").trim()) {
    values.author_name = await nicknames.signature();
  }
  if (isCloud()) {
    const rows = await request(entity.table, { method: "POST", data: values });
    return Array.isArray(rows) ? rows[0] : rows;
  }
  const now = new Date().toISOString();
  const row = Object.assign({ id: newId(), created_at: now, updated_at: now }, entity.catalog && values.is_active === undefined ? { is_active: true } : {}, values);
  const rows = readTable(entity.table);
  rows.push(row);
  writeTable(entity.table, rows);
  return row;
}

async function update(entity, id, values) {
  if (isCloud()) {
    await request(`${entity.table}?id=${eq(id)}`, { method: "PATCH", data: values });
    return;
  }
  const rows = readTable(entity.table).map((row) =>
    String(row.id) === String(id)
      ? Object.assign({}, row, values, { updated_at: new Date().toISOString() })
      : row
  );
  writeTable(entity.table, rows);
}

async function remove(entity, id) {
  if (isCloud()) {
    await request(`${entity.table}?id=${eq(id)}`, { method: "DELETE" });
    return;
  }
  writeTable(entity.table, readTable(entity.table).filter((row) => String(row.id) !== String(id)));
}

async function count(entity, where) {
  const rows = await list(entity, { where, limit: 100000 });
  return rows.length;
}

/** 删除当前用户在所有业务表里的数据 */
async function deleteAllMyData() {
  const tables = Object.keys(registry.byTable);
  for (const table of tables) {
    const entity = registry.byTable[table];
    if (entity.readOnly) continue;
    if (isCloud()) {
      await request(`${table}?${entity.ownerField}=not.is.null`, { method: "DELETE" });
    } else {
      writeTable(table, []);
    }
  }
}

/** 用邀请码加入聊天，成员表只能经这个函数写入 */
function joinChatRoom(code) {
  return request("rpc/join_chat_room", { method: "POST", data: { code } });
}

/** 是否具备运营管理后台权限；云端优先调用 is_app_admin() RPC（兼容 app_metadata 与 app_admins），本机模式默认可预览 */
async function isAppAdmin() {
  if (!isCloud()) return true;
  try {
    const allowed = await request("rpc/is_app_admin", { method: "POST", data: {} });
    if (typeof allowed === "boolean") return allowed;
  } catch (_error) {
    // 兼容尚未执行 is_app_admin() RPC 迁移的旧库，回退直查表
  }
  try {
    const me = currentUserId();
    if (!me) return false;
    const rows = await request(`app_admins?select=user_id&user_id=${eq(me)}&limit=1`);
    return Array.isArray(rows) && rows.length > 0;
  } catch (_error) {
    return false;
  }
}

module.exports = {
  register, byTable, isCloud, list, get, insert, update, remove, count, deleteAllMyData, joinChatRoom, currentUserId, isAppAdmin
};
