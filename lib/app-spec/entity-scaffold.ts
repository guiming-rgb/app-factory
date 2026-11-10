import type { AppSpec, AppSpecDerivedField, AppSpecScreen } from "./types";
import { normalizeDerivedFields } from "./statistics";
import { normalizeMutual, type AppSpecMutual } from "./mutual";
import { normalizeTransfer, type AppSpecTransfer } from "./transfer";
import { normalizeDirect, type AppSpecDirect } from "./direct-chat";

export type AppSpecEntityField = {
  name: string;
  type: string;
  primary?: boolean;
  required?: boolean;
  label?: string;
  options?: string[];
};

export type AppSpecEntity = {
  name: string;
  label?: string;
  /** 所有登录用户可读，比如动态 */
  public?: boolean;
  /** 目录型数据：用户只读，由运营方在后台维护，比如商品 */
  catalog?: boolean;
  fields: AppSpecEntityField[];
  derived?: AppSpecDerivedField[];
  /** 互相喜欢才算匹配，见 mutual.ts */
  mutual?: AppSpecMutual;
  /** 流水：只能由系统写（触发器、服务端回调），用户只能看自己的，见 transfer.ts */
  ledger?: boolean;
  /** 转账单：插入时由触发器校验并给双方记流水，见 transfer.ts */
  transfer?: AppSpecTransfer;
  /** 私信：插入时由触发器找到或建两人聊天室，见 direct-chat.ts */
  direct?: AppSpecDirect;
  relations?: Array<{ target: string; type: string }>;
};

export type EntityListRow = {
  id: string;
  title: string;
  subtitle: string;
};

function asEntity(raw: unknown): AppSpecEntity | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) return null;
  const fields: AppSpecEntityField[] = [];
  if (Array.isArray(rec.fields)) {
    for (const f of rec.fields) {
      if (typeof f !== "object" || f === null) continue;
      const fr = f as Record<string, unknown>;
      const fn = typeof fr.name === "string" ? fr.name.trim() : "";
      const ft = typeof fr.type === "string" ? fr.type : "string";
      if (!fn) continue;
      fields.push({
        name: fn,
        type: ft,
        primary: fr.primary === true,
        ...(fr.required === true ? { required: true } : {}),
        ...(typeof fr.label === "string" ? { label: fr.label } : {}),
        ...(Array.isArray(fr.options) ? { options: fr.options.map(String) } : {})
      });
    }
  }
  if (fields.length === 0) {
    fields.push(
      { name: "id", type: "uuid", primary: true },
      { name: "title", type: "string" }
    );
  }
  const relations: Array<{ target: string; type: string }> = [];
  if (Array.isArray(rec.relations)) {
    for (const r of rec.relations) {
      if (typeof r !== "object" || r === null) continue;
      const rr = r as Record<string, unknown>;
      const target = typeof rr.target === "string" ? rr.target.trim() : "";
      const type = typeof rr.type === "string" ? rr.type.trim() : "belongs_to";
      if (target) relations.push({ target, type });
    }
  }

  return {
    name,
    fields,
    ...(relations.length ? { relations } : {}),
    ...(typeof rec.label === "string" ? { label: rec.label } : {}),
    ...(rec.public === true ? { public: true } : {}),
    ...(rec.catalog === true ? { catalog: true } : {}),
    // 全部实体收齐后再校验跨实体引用；parseEntities 不向调用方暴露未校验配置。
    ...(Array.isArray(rec.derived) ? { derived: rec.derived as AppSpecDerivedField[] } : {}),
    ...(rec.mutual !== undefined ? { mutual: rec.mutual as AppSpecMutual } : {}),
    ...(rec.ledger === true ? { ledger: true } : {}),
    ...(rec.transfer !== undefined ? { transfer: rec.transfer as AppSpecTransfer } : {}),
    ...(rec.direct !== undefined ? { direct: rec.direct as AppSpecDirect } : {})
  };
}

export function parseEntities(spec: AppSpec): AppSpecEntity[] {
  const out: AppSpecEntity[] = [];
  for (const raw of spec.entities ?? []) {
    const e = asEntity(raw);
    if (e) out.push(e);
  }
  return out.map((raw) => {
    const entity = raw.derived === undefined ? raw : {
      ...raw,
      derived: normalizeDerivedFields(raw.derived, raw, out)
    };
    // 字段对不上的匹配、转账规则整条丢掉，不生成半截触发器
    const { mutual: rawMutual, transfer: rawTransfer, direct: rawDirect, ...rest } = entity;
    const mutual = rawMutual === undefined ? undefined : normalizeMutual(rawMutual, entity);
    const transfer = rawTransfer === undefined ? undefined : normalizeTransfer(rawTransfer, entity, out);
    const direct = rawDirect === undefined ? undefined : normalizeDirect(rawDirect, entity);
    return {
      ...rest,
      ...(mutual ? { mutual } : {}),
      ...(transfer ? { transfer } : {}),
      ...(direct ? { direct } : {})
    };
  });
}

/** 列表页关联实体；无 entities 时按 screen.entity / 屏 id 合成最小 schema */
export function resolveEntityForScreen(
  spec: AppSpec,
  screen: AppSpecScreen
): AppSpecEntity | undefined {
  const entities = parseEntities(spec);
  const ref =
    typeof screen.entity === "string" && screen.entity.trim()
      ? screen.entity.trim()
      : screen.type === "list"
        ? screen.id
        : undefined;
  if (!ref) return undefined;

  const found = entities.find(
    (e) => e.name.toLowerCase() === ref.toLowerCase()
  );
  if (found) return found;

  if (screen.type !== "list" && screen.type !== "detail") return undefined;

  const label = screen.title || ref;
  return {
    name: ref,
    fields: [
      { name: "id", type: "uuid", primary: true },
      { name: "title", type: "string" },
      { name: "note", type: "string" }
    ]
  };
}

/** PostgREST 表名推断（Match → matches） */
export function entityTableName(entity: AppSpecEntity): string {
  const raw = entity.name.trim();
  if (!raw) return "items";
  const snake = raw
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .toLowerCase();
  if (snake.endsWith("s")) return snake;
  if (/[^aeiou]y$/.test(snake)) return `${snake.slice(0, -1)}ies`;
  if (/(ch|sh|x|z)$/.test(snake)) return `${snake}es`;
  return `${snake}s`;
}

export function supabaseSelectColumns(entity: AppSpecEntity): string {
  const names = entity.fields
    .map((f) => f.name)
    .filter((n) => /^[a-z_][a-z0-9_]*$/i.test(n))
    .slice(0, 8);
  const set = new Set(names);
  set.add(listTitleField(entity));
  const pk = entity.fields.find((f) => f.primary)?.name ?? "id";
  set.add(pk);
  return [...set].join(",");
}

export function primaryKeyField(entity: AppSpecEntity): string {
  return entity.fields.find((f) => f.primary)?.name ?? "id";
}

export function listTitleField(entity: AppSpecEntity): string {
  const preferred = ["title", "name", "label", "display_name", "caption", "content"];
  for (const name of preferred) {
    const field = entity.fields.find((f) => f.name.toLowerCase() === name);
    if (field) return field.name;
  }
  const readable = entity.fields.find(
    (f) => !f.primary && !f.name.endsWith("_id") && f.type === "string"
  );
  if (readable) return readable.name;
  const nonId = entity.fields.find((f) => f.name !== "id" && !f.primary);
  return nonId?.name ?? "id";
}

export function buildEntityListRows(
  entity: AppSpecEntity,
  screen: AppSpecScreen,
  spec: AppSpec
): EntityListRow[] {
  const label = listTitleField(entity);
  const base = screen.title || entity.name;
  const app = spec.displayName || spec.appName;
  const samples = [
    { suffix: "一", note: "离线示例（拉取失败时显示）" },
    { suffix: "二", note: "由 App Spec 生成" },
    { suffix: "三", note: app.slice(0, 24) }
  ];
  return samples.map((s, i) => ({
    id: String(i + 1),
    title: `${base}${s.suffix}`,
    subtitle: `${entity.name}.${label} — ${s.note}`
  }));
}

export function screenUsesEntityScaffold(
  spec: AppSpec,
  screen: AppSpecScreen
): boolean {
  if (screen.type === "list") return !!resolveEntityForScreen(spec, screen);
  if (screen.type === "detail") return !!resolveEntityForScreen(spec, screen);
  return false;
}
