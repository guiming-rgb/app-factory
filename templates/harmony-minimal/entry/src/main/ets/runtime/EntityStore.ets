import preferences from '@ohos.data.preferences'
import common from '@ohos.app.ability.common'
import { RequestOptions, SupabaseConfig } from '../utils/SupabaseConfig'
import { EntityDef, EntityRegistry, FieldDef } from './EntitySchema'
import { text } from './EntityFormat'

export class ListQuery {
  whereField: string = ''
  whereValue: string = ''
  /** 只看某个用户的记录 */
  ownerField: string = ''
  ownerValue: string = ''
  /** 字段值在给定集合里，比如「关注的人发的动态」 */
  whereInField: string = ''
  whereInValues: string[] = []
  /** 筛选：字段等于选中的选项 */
  filters: Record<string, string> = {}
  search: string = ''
  orderBy: string = 'created_at'
  ascending: boolean = false
  limit: number = 20
  offset: number = 0
  includeInactive: boolean = false
}

function queryOf(limit: number): ListQuery {
  const query = new ListQuery()
  query.limit = limit
  return query
}

/** 数字按大小比，否则 100 会排在 9 前面 */
function compareField(a: Record<string, Object>, b: Record<string, Object>, field: string): number {
  const left = a[field]
  const right = b[field]
  if (typeof left === 'number' && typeof right === 'number') {
    return (left as number) - (right as number)
  }
  return text(a, field).localeCompare(text(b, field))
}

function copyRow(row: Record<string, Object>): Record<string, Object> {
  const copy: Record<string, Object> = {}
  Object.keys(row).forEach((key: string) => {
    copy[key] = row[key]
  })
  return copy
}

/**
 * App 的唯一数据入口。配了 Supabase 走云端；
 * 没配走本机存储，装上就能完整使用，数据只留在这台设备。
 */
export class EntityStore {
  private static prefs: preferences.Preferences | null = null

  static async init(context: common.Context): Promise<void> {
    EntityStore.prefs = await preferences.getPreferences(context, 'entity_store')
  }

  static isCloud(): boolean {
    return SupabaseConfig.isConfigured()
  }

  /** 本机设置（比如自己的昵称），和业务表分开存 */
  static async setting(key: string): Promise<string> {
    const prefs = EntityStore.prefs
    if (prefs === null) return ''
    return await prefs.get(`setting:${key}`, '') as string
  }

  static async saveSetting(key: string, value: string): Promise<void> {
    const prefs = EntityStore.prefs
    if (prefs === null) throw new Error('本机存储尚未初始化')
    await prefs.put(`setting:${key}`, value)
    await prefs.flush()
  }

  /** 发布署名：有昵称用昵称；云端没设时用「用户 + 账号前 4 位」；本机模式用「我」 */
  static async signature(): Promise<string> {
    if (!EntityStore.isCloud()) {
      const local = await EntityStore.setting('nickname')
      return local.length > 0 ? local : '我'
    }
    await SupabaseConfig.ensureSession()
    const id = EntityStore.currentUserId()
    const rows = await SupabaseConfig.request(`nicknames?select=nickname&id=eq.${encodeURIComponent(id)}&limit=1`)
    if (Array.isArray(rows) && (rows as Object[]).length > 0) {
      const row = (rows as Object[])[0] as Record<string, Object>
      const name = text(row, 'nickname')
      if (name.length > 0) return name
    }
    return `用户 ${id.substring(0, 4)}`
  }

  private static async readTable(table: string): Promise<Array<Record<string, Object>>> {
    const prefs = EntityStore.prefs
    if (prefs === null) throw new Error('本机存储尚未初始化')
    const raw = await prefs.get(`table:${table}`, '') as string
    if (raw.length === 0) return EntityRegistry.seedFor(table).map(copyRow)
    return JSON.parse(raw) as Array<Record<string, Object>>
  }

  private static async writeTable(table: string, rows: Array<Record<string, Object>>): Promise<void> {
    const prefs = EntityStore.prefs
    if (prefs === null) throw new Error('本机存储尚未初始化')
    await prefs.put(`table:${table}`, JSON.stringify(rows))
    await prefs.flush()
  }

  private static newId(): string {
    return `local-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000000000).toString(36)}`
  }

  private static eq(value: string): string {
    return `eq.${encodeURIComponent(value)}`
  }

  private static async cloudRows(path: string, options?: RequestOptions): Promise<Array<Record<string, Object>>> {
    const result = await SupabaseConfig.request(path, options)
    return result === null ? [] : result as Array<Record<string, Object>>
  }

  static async list(entity: EntityDef, query: ListQuery): Promise<Array<Record<string, Object>>> {
    const term = query.search.trim().toLowerCase()
    if (EntityStore.isCloud()) {
      const parts: string[] = [
        'select=*',
        `order=${query.orderBy}.${query.ascending ? 'asc' : 'desc'}`,
        `limit=${query.limit}`,
        `offset=${query.offset}`
      ]
      if (query.whereField.length > 0) parts.push(`${query.whereField}=${EntityStore.eq(query.whereValue)}`)
      if (query.ownerField.length > 0) parts.push(`${query.ownerField}=${EntityStore.eq(query.ownerValue)}`)
      if (entity.catalog && !query.includeInactive) parts.push('is_active=eq.true')
      Object.keys(query.filters).forEach((key: string) => {
        parts.push(`${key}=${EntityStore.eq(query.filters[key])}`)
      })
      if (query.whereInField.length > 0) {
        const values = query.whereInValues.map((value: string) => `%22${encodeURIComponent(value)}%22`)
        parts.push(`${query.whereInField}=in.(${values.join(',')})`)
      }
      if (term.length > 0 && entity.searchFields.length > 0) {
        const pattern = encodeURIComponent(term.replace(/,/g, ' '))
        const clauses = entity.searchFields.map((name: string) => `${name}.ilike.*${pattern}*`)
        parts.push(`or=(${clauses.join(',')})`)
      }
      return EntityStore.cloudRows(`${entity.table}?${parts.join('&')}`)
    }
    const rows = await EntityStore.readTable(entity.table)
    const matched = rows.filter((row: Record<string, Object>) => {
      if (entity.catalog && !query.includeInactive && row['is_active'] === false) return false
      if (query.whereField.length > 0 && text(row, query.whereField) !== query.whereValue) return false
      if (query.ownerField.length > 0 && text(row, query.ownerField) !== query.ownerValue) return false
      if (!Object.keys(query.filters).every((key: string) => text(row, key) === query.filters[key])) return false
      if (query.whereInField.length > 0 && !query.whereInValues.includes(text(row, query.whereInField))) return false
      if (term.length === 0) return true
      return entity.searchFields.some((name: string) => text(row, name).toLowerCase().includes(term))
    })
    matched.sort((a: Record<string, Object>, b: Record<string, Object>) => {
      const order = compareField(a, b, query.orderBy)
      return query.ascending ? order : -order
    })
    return matched.slice(query.offset, query.offset + query.limit)
  }

  static async get(entity: EntityDef, id: string): Promise<Record<string, Object> | null> {
    if (EntityStore.isCloud()) {
      const rows = await EntityStore.cloudRows(`${entity.table}?select=*&id=${EntityStore.eq(id)}&limit=1`)
      return rows.length > 0 ? rows[0] : null
    }
    const rows = await EntityStore.readTable(entity.table)
    const row = rows.find((item: Record<string, Object>) => text(item, 'id') === id)
    return row === undefined ? null : row
  }

  static async insert(entity: EntityDef, input: Record<string, Object>): Promise<Record<string, Object>> {
    // 署名由系统填：动态、照片的作者昵称不让用户每次自己写
    const values = copyRow(input)
    if (!entity.readOnly && entity.field('author_name') !== undefined && text(values, 'author_name').trim().length === 0) {
      values['author_name'] = await EntityStore.signature()
    }
    if (EntityStore.isCloud()) {
      const options = new RequestOptions()
      options.method = 'POST'
      options.body = values
      const rows = await EntityStore.cloudRows(entity.table, options)
      return rows.length > 0 ? rows[0] : values
    }
    const now = new Date().toISOString()
    const row = copyRow(values)
    row['id'] = EntityStore.newId()
    row['created_at'] = now
    row['updated_at'] = now
    if (entity.catalog && row['is_active'] === undefined) row['is_active'] = true
    const rows = await EntityStore.readTable(entity.table)
    rows.push(row)
    await EntityStore.writeTable(entity.table, rows)
    return row
  }

  static async update(entity: EntityDef, id: string, values: Record<string, Object>): Promise<void> {
    if (EntityStore.isCloud()) {
      const body: Record<string, Object> = {}
      const missingRequired = entity.fields.some(
        (field: FieldDef) => field.required && values[field.name] === undefined
      )
      if (missingRequired) {
        const existing = await EntityStore.get(entity, id)
        if (existing === null) throw new Error('记录不存在或无权限修改')
        entity.fields.forEach((field: FieldDef) => {
          const current = existing[field.name]
          if (current !== undefined && current !== null) {
            body[field.name] = current
          }
        })
      }
      Object.keys(values).forEach((key: string) => {
        body[key] = values[key]
      })
      body['id'] = id
      const options = new RequestOptions()
      options.method = 'POST'
      options.upsert = true
      options.body = body
      await EntityStore.cloudRows(`${entity.table}?on_conflict=id`, options)
      return
    }
    const rows = await EntityStore.readTable(entity.table)
    rows.forEach((row: Record<string, Object>) => {
      if (text(row, 'id') !== id) return
      Object.keys(values).forEach((key: string) => {
        row[key] = values[key]
      })
      row['updated_at'] = new Date().toISOString()
    })
    await EntityStore.writeTable(entity.table, rows)
  }

  static async remove(entity: EntityDef, id: string): Promise<void> {
    if (EntityStore.isCloud()) {
      const options = new RequestOptions()
      options.method = 'DELETE'
      await EntityStore.cloudRows(`${entity.table}?id=${EntityStore.eq(id)}`, options)
      return
    }
    const rows = await EntityStore.readTable(entity.table)
    await EntityStore.writeTable(entity.table, rows.filter((row: Record<string, Object>) => text(row, 'id') !== id))
  }

  static async count(entity: EntityDef): Promise<number> {
    const rows = await EntityStore.list(entity, queryOf(100000))
    return rows.length
  }

  /** 用邀请码加入聊天，成员表只能经这个函数写入 */
  static async joinChatRoom(code: string): Promise<void> {
    const body: Record<string, Object> = {}
    body['code'] = code
    const options = new RequestOptions()
    options.method = 'POST'
    options.body = body
    await SupabaseConfig.request('rpc/join_chat_room', options)
  }

  static currentUserId(): string {
    return SupabaseConfig.userId()
  }

  /** 是否具备运营管理后台权限；云端优先调用 is_app_admin() RPC（兼容 app_metadata 与 app_admins），本机模式默认可预览 */
  static async isAppAdmin(): Promise<boolean> {
    if (!EntityStore.isCloud()) return true
    try {
      const options = new RequestOptions()
      options.method = 'POST'
      const empty: Record<string, Object> = {}
      options.body = empty
      const allowed = await SupabaseConfig.request('rpc/is_app_admin', options)
      if (typeof allowed === 'boolean') return allowed as boolean
    } catch (_error) {
      // 兼容仅建 app_admins 表的旧实例，回退直查表
    }
    try {
      await SupabaseConfig.ensureSession()
      const me = EntityStore.currentUserId()
      if (me.length === 0) return false
      const rows = await EntityStore.cloudRows(`app_admins?select=user_id&user_id=${EntityStore.eq(me)}&limit=1`)
      return rows.length > 0
    } catch (_error) {
      return false
    }
  }

  /** 删除当前用户在所有业务表里的数据 */
  static async deleteAllMyData(): Promise<void> {
    for (const entity of EntityRegistry.all()) {
      if (entity.readOnly) {
        continue
      }
      if (EntityStore.isCloud()) {
        const options = new RequestOptions()
        options.method = 'DELETE'
        await EntityStore.cloudRows(`${entity.table}?id=not.is.null`, options)
      } else {
        await EntityStore.writeTable(entity.table, [])
      }
    }
  }
}
