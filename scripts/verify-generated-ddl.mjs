#!/usr/bin/env node
/**
 * 生成物迁移门禁：在真实 Postgres 引擎（PGlite）上执行工厂生成的 SQL。
 *
 * 字符串断言看不出语法错、依赖顺序错和 RLS 写反，这里全部实际跑一遍：
 *   1. 每个规格的迁移首次执行成功，重跑也成功
 *   2. 用多个用户身份验证目录表、公开表、私有表和聊天的访问规则
 *
 * 用法：npx tsx scripts/verify-generated-ddl.mjs [--filter=a,b]
 * 本地用 Supabase 的 auth.uid() 和 authenticated 角色的替身，不连任何线上库。
 */
import { PGlite } from "@electric-sql/pglite";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { loadAllFixtures } from "./lib/app-fixtures.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const SUPABASE_STUB = `
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
create role authenticated nologin;
create role anon nologin;
grant usage on schema public, auth to authenticated, anon;
alter default privileges in schema public grant all on tables to authenticated, anon;
create publication supabase_realtime;
`;

const USER_A = "00000000-0000-4000-8000-00000000000a";
const USER_B = "00000000-0000-4000-8000-00000000000b";
const USER_C = "00000000-0000-4000-8000-00000000000c";

async function openDatabase(sql) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  await db.exec(sql);
  await db.exec(`insert into auth.users (id) values ('${USER_A}'), ('${USER_B}'), ('${USER_C}');`);
  return db;
}

async function asUser(db, user, work) {
  await db.exec("set role authenticated");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
  try {
    return await work();
  } finally {
    await db.exec("reset role");
  }
}

/** 表里没有默认值的必填列，给测试行补上 */
async function requiredValues(db, table) {
  const { rows } = await db.query(
    `select column_name, data_type from information_schema.columns
     where table_schema = 'public' and table_name = $1 and is_nullable = 'NO' and column_default is null`,
    [table],
  );
  const sample = { uuid: USER_A, boolean: true, integer: 1, numeric: 1, "double precision": 1 };
  return Object.fromEntries(rows.map((r) => [r.column_name, sample[r.data_type] ?? "测试"]));
}

async function insertRow(db, table, required, values = {}) {
  const row = { ...required, ...values };
  const names = Object.keys(row);
  const params = names.map((_, index) => `$${index + 1}`).join(", ");
  const columns = names.length > 0 ? `(${names.join(", ")}) values (${params})` : "default values";
  const { rows } = await db.query(`insert into ${table} ${columns} returning *`, Object.values(row));
  return rows[0];
}

const countRows = async (db, table) =>
  (await db.query(`select count(*)::int as n from ${table}`)).rows[0].n;

const denied = async (work) => {
  try {
    await work();
    return false;
  } catch (error) {
    return /row-level security|permission denied/.test(error.message);
  }
};

function checker(label, errors) {
  return (ok, message) => {
    if (!ok) errors.push(`${label}：${message}`);
  };
}

/** 商城：商品是目录，评价是公开内容，订单是私有数据 */
async function checkAccessRules(fixture, ddl, errors) {
  const expect = checker(fixture.id, errors);
  const db = await openDatabase(ddl.fullSql);
  try {
    const product = await insertRow(db, "products", await requiredValues(db, "products"));
    expect(product.owner_id === null, "目录行应该能由后台录入，owner 为空");

    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "products")) === 1, "用户看不到目录");
      // 攻击者会把 owner 填成自己，不填的话写入策略有没有都会被拒
      expect(
        await denied(() => insertRow(db, "products", { name: "伪造商品", owner_id: USER_A })),
        "用户能新增目录",
      );
      const updated = await db.query("update products set name = '改价' where true");
      expect((updated.affectedRows ?? 0) === 0, "用户能修改目录");
      const removed = await db.query("delete from products where true");
      expect((removed.affectedRows ?? 0) === 0, "用户能删除目录");
      expect(
        await denied(() => insertRow(db, "app_admins", { user_id: USER_A })),
        "普通用户能把自己加入 app_admins",
      );
    });

    // 运营管理员写入 app_admins 后，可通过内置后台完成目录增删改与上下架
    await db.query("insert into app_admins (user_id) values ($1)", [USER_B]);
    await asUser(db, USER_B, async () => {
      const created = await insertRow(db, "products", await requiredValues(db, "products"), { name: "运营新品" });
      expect(created.is_active === true, "目录新增默认值应为上架");
      await db.query("update products set is_active = false where id = $1", [created.id]);
      const { rows } = await db.query("select is_active from products where id = $1", [created.id]);
      expect(rows[0]?.is_active === false, "运营管理员无法下架目录商品");
      await db.query("delete from products where id = $1", [created.id]);
    });

    const reviewRequired = await requiredValues(db, "reviews");
    const orderRequired = await requiredValues(db, "orders");
    delete reviewRequired.owner_id;
    delete reviewRequired.user_id;
    delete orderRequired.owner_id;
    delete orderRequired.user_id;
    await asUser(db, USER_A, async () => {
      await insertRow(db, "reviews", reviewRequired);
      await insertRow(db, "orders", orderRequired);
    });
    await asUser(db, USER_B, async () => {
      expect((await countRows(db, "reviews")) === 1, "别人看不到公开评价");
      const updated = await db.query("update reviews set created_at = now() where true");
      expect((updated.affectedRows ?? 0) === 0, "别人能改公开评价");
      expect((await countRows(db, "orders")) === 0, "别人能看到私有订单");
      const removed = await db.query("delete from orders where true");
      expect((removed.affectedRows ?? 0) === 0, "别人能删私有订单");
    });
    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "orders")) === 1, "本人看不到自己的订单");
    });
  } finally {
    await db.close();
  }
}

/** 聊天：两个人用邀请码互通，第三个人看不到 */
async function checkChat(fixture, ddl, errors) {
  const expect = checker(fixture.id, errors);
  const db = await openDatabase(ddl.fullSql);
  try {
    const room = await asUser(db, USER_A, async () => {
      const created = await insertRow(db, "chat_rooms", {}, { name: "周末约饭" });
      expect(Boolean(created?.invite_code), "新建聊天没有邀请码");
      await insertRow(db, "chat_messages", {}, { room_id: created.id, content: "第一条" });
      return created;
    });

    await asUser(db, USER_B, async () => {
      expect((await countRows(db, "chat_rooms")) === 0, "未加入时能看到别人的聊天");
      expect((await countRows(db, "chat_messages")) === 0, "未加入时能看到别人的消息");
      expect(
        await denied(() => insertRow(db, "chat_messages", {}, { room_id: room.id, content: "硬闯" })),
        "未加入时能发消息",
      );
      expect(
        await denied(() => insertRow(db, "chat_room_members", {}, { room_id: room.id })),
        "能绕过邀请码直接写成员表",
      );
      let rejected = false;
      try {
        await db.query("select join_chat_room($1)", ["wrong-code"]);
      } catch (error) {
        rejected = /邀请码不存在/.test(error.message);
      }
      expect(rejected, "错误邀请码没有被拒绝");

      await db.query("select join_chat_room($1)", [room.invite_code]);
      await db.query("select join_chat_room($1)", [room.invite_code]);
      expect((await countRows(db, "chat_room_members")) === 2, "加入后成员数不对");
      expect((await countRows(db, "chat_rooms")) === 1, "加入后看不到聊天");
      expect((await countRows(db, "chat_messages")) === 1, "加入后看不到历史消息");
      await insertRow(db, "chat_messages", {}, { room_id: room.id, content: "来了" });
    });

    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "chat_messages")) === 2, "房主看不到对方的消息");
      const { rows } = await db.query("select last_message from chat_rooms where id = $1", [room.id]);
      expect(rows[0]?.last_message === "来了", "最新消息没有更新");
    });

    await asUser(db, USER_C, async () => {
      expect((await countRows(db, "chat_messages")) === 0, "第三人能看到消息");
      expect((await countRows(db, "chat_room_members")) === 0, "第三人能看到成员");
    });

    await asUser(db, USER_B, async () => {
      await db.query("delete from chat_room_members where user_id = $1", [USER_B]);
      expect((await countRows(db, "chat_messages")) === 0, "退出后还能看到消息");
    });

    // 昵称：所有人可读，只能改自己的
    await asUser(db, USER_A, () => insertRow(db, "nicknames", {}, { nickname: "小明" }));
    await asUser(db, USER_B, async () => {
      const { rows } = await db.query("select nickname from nicknames where id = $1", [USER_A]);
      expect(rows[0]?.nickname === "小明", "别人看不到昵称");
      const updated = await db.query("update nicknames set nickname = '冒充' where id = $1", [USER_A]);
      expect((updated.affectedRows ?? 0) === 0, "能改别人的昵称");
      expect(await denied(() => insertRow(db, "nicknames", {}, { id: USER_C, nickname: "冒充" })), "能替别人设昵称");
    });
  } finally {
    await db.close();
  }
}

/**
 * 交友：单方喜欢不算匹配，互相喜欢后两条都变成已匹配并建两人聊天室，第三人看不到。
 * B 先喜欢了 C，A 再喜欢 B 时不能因为「B 有喜欢记录」就算 A 和 B 匹配。
 */
async function checkMutualMatch(fixture, ddl, errors) {
  const expect = checker(fixture.id, errors);
  const db = await openDatabase(ddl.fullSql);
  const like = (user, target, name) =>
    asUser(db, user, () => insertRow(db, "matches", {}, { matched_user_id: target, name, status: "liked" }));
  const rowsOf = (user) => asUser(db, user, async () =>
    (await db.query("select matched_user_id, status, room_id, matched_at from matches order by created_at")).rows);
  const roomsOf = (user) => asUser(db, user, async () =>
    (await db.query("select id, name from chat_rooms order by created_at")).rows);
  try {
    await like(USER_B, USER_C, "小红");
    await like(USER_A, USER_B, "小美");
    const pending = await rowsOf(USER_A);
    expect(pending.length === 1 && pending[0].status === "liked" && pending[0].room_id === null,
      "对方还没喜欢自己（只喜欢了别人）就算匹配了");
    expect((await roomsOf(USER_A)).length === 0, "单方喜欢就建了聊天室");
    expect(
      await denied(() => asUser(db, USER_B, () =>
        insertRow(db, "matches", {}, { user_id: USER_A, matched_user_id: USER_B, name: "伪造", status: "liked" }))),
      "能冒充别人点喜欢",
    );

    await like(USER_B, USER_A, "小明");
    const a = await rowsOf(USER_A);
    const b = await rowsOf(USER_B);
    const roomsA = await roomsOf(USER_A);
    expect(a.length === 1 && a[0].status === "matched" && a[0].room_id && a[0].matched_at, "互相喜欢后 A 的记录没有变成已匹配");
    const bToA = b.find((row) => row.matched_user_id === USER_A);
    const bToC = b.find((row) => row.matched_user_id === USER_C);
    expect(bToA?.status === "matched" && bToA.room_id === a[0].room_id, "互相喜欢后 B 的记录没有变成已匹配");
    expect(bToC?.status === "liked" && bToC.room_id === null, "B 对 C 的单方喜欢被错误匹配");
    expect(roomsA.length === 1 && roomsA[0].name === "小美 和 小明" && roomsA[0].id === a[0].room_id, "A 看不到两人聊天室");
    expect((await roomsOf(USER_B)).length === 1, "B 看不到两人聊天室");
    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "chat_room_members")) === 2, "聊天室成员不是两个人");
    });
    await asUser(db, USER_B, () => insertRow(db, "chat_messages", {}, { room_id: a[0].room_id, content: "你好" }));
    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "chat_messages")) === 1, "匹配双方不能互发消息");
    });
    await asUser(db, USER_C, async () => {
      expect((await countRows(db, "chat_rooms")) === 0, "第三人能看到别人的匹配聊天");
      expect((await countRows(db, "chat_messages")) === 0, "第三人能看到别人的匹配消息");
    });

    // C 回喜欢 B：B 有两个匹配、两个聊天室，A 看不到 B 和 C 的
    await like(USER_C, USER_B, "小美");
    const c = await rowsOf(USER_C);
    expect(c.length === 1 && c[0].status === "matched" && c[0].room_id, "C 回喜欢后没有匹配");
    expect((await roomsOf(USER_B)).length === 2, "B 的第二个匹配没有聊天室");
    expect((await roomsOf(USER_A)).length === 1, "A 能看到 B 和 C 的聊天室");

    await like(USER_A, USER_B, "小美");
    expect((await roomsOf(USER_A)).length === 1, "重复喜欢又建了一个聊天室");

    // 再点一次喜欢走的是合并更新：A 的记录被改回「喜欢」，触发器要恢复成已匹配，不另建聊天室
    await asUser(db, USER_A, () => db.query("update matches set status = 'liked' where matched_user_id = $1", [USER_B]));
    const relike = (await rowsOf(USER_A)).filter((row) => row.matched_user_id === USER_B);
    expect(relike.length > 0 && relike.every((row) => row.status === "matched" && row.room_id === a[0].room_id),
      "再点喜欢后匹配丢了（合并更新没有恢复成已匹配）");
    expect((await roomsOf(USER_A)).length === 1, "再点喜欢又建了一个聊天室");

    // 跳过了谁是隐私：只有自己看得到
    const dislikes = (await db.query("select to_regclass('public.dislikes') as name")).rows[0].name !== null;
    if (dislikes) {
      await asUser(db, USER_A, () => insertRow(db, "dislikes", {}, { disliked_user_id: USER_C, name: "小红" }));
      await asUser(db, USER_A, async () => {
        expect((await countRows(db, "dislikes")) === 1, "看不到自己跳过的人");
      });
      for (const other of [USER_B, USER_C]) {
        await asUser(db, other, async () => {
          expect((await countRows(db, "dislikes")) === 0, "别人能看到我跳过了谁");
        });
      }
      const matchedAfterSkip = (await rowsOf(USER_C)).every((row) => row.matched_user_id !== USER_A || row.status !== "matched");
      expect(matchedAfterSkip, "跳过的人被算成了匹配");
    }
  } finally {
    await db.close();
  }
}

/**
 * 支付：流水只能由系统写，用户自己记不了收入、改不了流水；
 * 转账校验对方存在、金额为正、余额够，成功后双方各一笔流水，失败时什么都不留下。
 */
async function checkTransfer(fixture, ddl, errors) {
  const expect = checker(fixture.id, errors);
  const db = await openDatabase(ddl.fullSql);
  // 充值由支付机构回调用服务端身份写入；这里用不带用户身份的超级用户模拟
  const topUp = async (user, amount) => {
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
    await insertRow(db, "transactions", {}, { user_id: user, type: "topup", amount, status: "completed" });
  };
  const ledgerOf = (user) => asUser(db, user, async () =>
    (await db.query("select type, amount, status, counterparty from transactions order by created_at, type")).rows);
  const balanceOf = async (user) => (await ledgerOf(user)).reduce((sum, row) =>
    sum + (["topup", "transfer_in"].includes(row.type) ? row.amount : -row.amount), 0);
  const transfer = (user, to, amount) =>
    asUser(db, user, () => insertRow(db, "transfer_orders", {}, { counterparty: to, amount, note: "测试转账" }));
  const rejected = async (work, pattern) => {
    try {
      await work();
      return false;
    } catch (error) {
      return pattern.test(error.message);
    }
  };
  try {
    await topUp(USER_A, 100);
    expect(await denied(() => asUser(db, USER_A, () =>
      insertRow(db, "transactions", {}, { type: "topup", amount: 1000, status: "completed" }))), "用户能自己给自己记充值");
    await asUser(db, USER_A, async () => {
      const updated = await db.query("update transactions set amount = 99999 where true");
      expect((updated.affectedRows ?? 0) === 0, "用户能改流水金额");
      const removed = await db.query("delete from transactions where true");
      expect((removed.affectedRows ?? 0) === 0, "用户能删流水");
    });
    expect((await balanceOf(USER_A)) === 100, "充值后余额不对");

    await transfer(USER_A, USER_B, 30);
    expect((await balanceOf(USER_A)) === 70, "转出后 A 的余额不对");
    expect((await balanceOf(USER_B)) === 30, "转入后 B 的余额不对");
    const b = await ledgerOf(USER_B);
    expect(b.length === 1 && b[0].type === "transfer_in" && b[0].counterparty === USER_A, "B 的转入流水不对");
    const titles = await asUser(db, USER_B, async () => (await db.query("select category from transactions")).rows);
    expect(titles[0]?.category === `来自 ${USER_A.slice(0, 8)}`, "转入流水没有写明来自谁");

    expect(await rejected(() => transfer(USER_A, USER_B, 80), /余额不足/), "余额不够也能转账");
    expect(await rejected(() => transfer(USER_A, USER_A, 1), /收款账号/), "能转给自己");
    expect(await rejected(() => transfer(USER_A, "00000000-0000-4000-8000-0000000000ff", 1), /收款账号不存在/), "能转给不存在的账号");
    expect(await rejected(() => transfer(USER_A, USER_B, 0), /大于 0/), "能转 0 元");
    expect((await balanceOf(USER_A)) === 70 && (await ledgerOf(USER_A)).length === 2, "失败的转账留下了流水");
    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "transfer_orders")) === 1, "失败的转账留下了转账单");
    });

    await transfer(USER_B, USER_C, 10);
    expect((await balanceOf(USER_B)) === 20 && (await balanceOf(USER_C)) === 10, "B 转给 C 后余额不对");
    await asUser(db, USER_C, async () => {
      expect((await countRows(db, "transactions")) === 1, "C 能看到别人的流水");
    });
  } catch (error) {
    expect(false, `转账流程中途失败：${String(error.message).slice(0, 120)}`);
  } finally {
    await db.close();
  }
}

/** 私信：用双方昵称建两人聊天室，回私信复用同一个，第三人看不到 */
async function checkDirect(fixture, ddl, errors) {
  const expect = checker(fixture.id, errors);
  const db = await openDatabase(ddl.fullSql);
  const open = (user, peer) => asUser(db, user, () => insertRow(db, "direct_chats", {}, { peer_id: peer, name: "对方" }));
  const rooms = (user) => asUser(db, user, async () => (await db.query("select id, name from chat_rooms")).rows);
  const rejected = async (work, pattern) => {
    try {
      await work();
      return false;
    } catch (error) {
      return pattern.test(error.message);
    }
  };
  try {
    await asUser(db, USER_A, () => insertRow(db, "nicknames", {}, { nickname: "小明" }));
    await asUser(db, USER_B, () => insertRow(db, "nicknames", {}, { nickname: "小美" }));
    const first = await open(USER_A, USER_B);
    expect(Boolean(first?.room_id), "私信没有建聊天室");
    const a = await rooms(USER_A);
    const b = await rooms(USER_B);
    expect(a.length === 1 && a[0].name === "小明 和 小美", "私信聊天室没有用双方昵称命名");
    expect(b.length === 1 && b[0].id === first.room_id, "对方看不到私信聊天室");
    const reply = await open(USER_B, USER_A);
    expect(reply?.room_id === first.room_id, "回私信又建了一个聊天室");
    expect((await rooms(USER_A)).length === 1, "回私信后多出聊天室");
    await asUser(db, USER_B, () => insertRow(db, "chat_messages", {}, { room_id: first.room_id, content: "你好" }));
    await asUser(db, USER_A, async () => {
      expect((await countRows(db, "chat_messages")) === 1, "私信双方不能互发消息");
    });
    expect((await rooms(USER_C)).length === 0, "第三人能看到私信");
    expect(await rejected(() => open(USER_A, USER_A), /私信的人/), "能私信自己");
    expect(await rejected(() => open(USER_A, "00000000-0000-4000-8000-0000000000ff"), /不存在/), "能私信不存在的账号");
    // 没设昵称的人用账号前 4 位命名
    const third = await open(USER_C, USER_A);
    const named = await rooms(USER_C);
    expect(third?.room_id && named.length === 1 && named[0].name === `用户 ${USER_C.slice(0, 4)} 和 小明`, "没设昵称时聊天室名字不对");
  } catch (error) {
    expect(false, `私信流程中途失败：${String(error.message).slice(0, 120)}`);
  } finally {
    await db.close();
  }
}

async function main() {
  const { generateCreateTableDDL } = await import("../lib/app-spec/generate-ddl.ts");
  const { normalizeSpecForCodegen } = await import("../lib/app-spec/entity-presentation.ts");
  const filter = process.argv.find((a) => a.startsWith("--filter="))?.slice(9).split(",") ?? null;
  const fixtures = await loadAllFixtures(ROOT, filter);
  const errors = [];

  for (const fixture of fixtures) {
    const spec = normalizeSpecForCodegen(fixture.spec);
    const ddl = generateCreateTableDDL(spec);
    const db = new PGlite();
    try {
      await db.exec(SUPABASE_STUB);
      await db.exec(ddl.fullSql);
      await db.exec(ddl.fullSql);
    } catch (error) {
      errors.push(`${fixture.id}：迁移执行失败：${error.message}`);
      await db.close();
      continue;
    }
    await db.close();
    if (fixture.id === "template:ecommerce") await checkAccessRules(fixture, ddl, errors);
    if (fixture.id === "template:social") await checkChat(fixture, ddl, errors);
    if (fixture.id === "template:dating") await checkMutualMatch(fixture, ddl, errors);
    if (fixture.id === "template:payment") await checkTransfer(fixture, ddl, errors);
    if (fixture.id === "template:photo_share") await checkDirect(fixture, ddl, errors);
  }

  console.log(`迁移门禁：${fixtures.length} 个规格，${errors.length} 个问题`);
  for (const error of errors) console.log(`  ✗ ${error.slice(0, 300)}`);
  process.exit(errors.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
