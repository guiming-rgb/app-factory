import { RequestOptions, SupabaseConfig } from '../utils/SupabaseConfig'
import { EntityStore } from './EntityStore'
import { text } from './EntityFormat'

/**
 * 昵称：聊天里的发送人、动态和照片的署名都用它。
 * 云端存 nicknames 表（所有人可读、只能改自己的），本机模式存在这台设备上。
 */
const MAX_LENGTH: number = 20
const cache: Map<string, string> = new Map<string, string>()

export class Nicknames {
  static readonly maxLength: number = MAX_LENGTH

  static async mine(): Promise<string> {
    if (!EntityStore.isCloud()) return EntityStore.setting('nickname')
    await SupabaseConfig.ensureSession()
    const id = EntityStore.currentUserId()
    if (id.length === 0) return ''
    const cached = cache.get(id)
    if (cached !== undefined) return cached
    const rows = await SupabaseConfig.request(`nicknames?select=nickname&id=eq.${encodeURIComponent(id)}&limit=1`)
    let name = ''
    if (Array.isArray(rows) && (rows as Object[]).length > 0) {
      name = text((rows as Object[])[0] as Record<string, Object>, 'nickname')
    }
    cache.set(id, name)
    return name
  }

  static async save(nickname: string): Promise<void> {
    const name = nickname.trim()
    if (name.length === 0 || name.length > MAX_LENGTH) throw new Error(`昵称要 1 到 ${MAX_LENGTH} 个字`)
    if (!EntityStore.isCloud()) {
      await EntityStore.saveSetting('nickname', name)
      return
    }
    await SupabaseConfig.ensureSession()
    const id = EntityStore.currentUserId()
    if (id.length === 0) throw new Error('请先登录')
    const options = new RequestOptions()
    options.method = 'POST'
    options.upsert = true
    const body: Record<string, Object> = {}
    body['id'] = id
    body['nickname'] = name
    options.body = body
    await SupabaseConfig.request('nicknames', options)
    cache.set(id, name)
  }

  static display(id: string): string {
    const name = cache.get(id) ?? ''
    return name.length > 0 ? name : `用户 ${id.substring(0, 4)}`
  }

  /** 批量查别人的昵称；查不到的显示「用户」加账号前 4 位 */
  static async lookup(ids: string[]): Promise<Record<string, string>> {
    const all: string[] = []
    ids.forEach((id: string) => {
      if (id.length > 0 && !all.includes(id)) all.push(id)
    })
    const missing = all.filter((id: string) => !cache.has(id))
    if (missing.length > 0 && EntityStore.isCloud()) {
      const list = missing.map((id: string) => `%22${encodeURIComponent(id)}%22`).join(',')
      const rows = await SupabaseConfig.request(`nicknames?select=id,nickname&id=in.(${list})`)
      if (Array.isArray(rows)) {
        (rows as Object[]).forEach((item: Object) => {
          const row = item as Record<string, Object>
          cache.set(text(row, 'id'), text(row, 'nickname'))
        })
      }
    }
    const names: Record<string, string> = {}
    all.forEach((id: string) => {
      names[id] = Nicknames.display(id)
    })
    return names
  }
}
