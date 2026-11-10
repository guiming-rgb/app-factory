import { promptAction, router } from '@kit.ArkUI'
import { EntityAction, EntityDef, EntityRegistry } from './EntitySchema'
import { ListQuery, EntityStore } from './EntityStore'
import { text } from './EntityFormat'

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`
}

/**
 * 周期提醒顺延：$nextWeek:字段 加 7 天，$nextMonth:字段 加一个月（月底按当月最后一天）。
 * 字段为空或不是日期时从今天起算。只有日期的值仍写回 YYYY-MM-DD。
 */
function shiftDate(unit: string, current: string): string {
  const day = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(current)
  const valid = day === null && current.length > 0 && Number.isFinite(Date.parse(current))
  let base: Date = new Date()
  if (day !== null) {
    base = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
  } else if (valid) {
    base = new Date(current)
  }
  let next: Date
  if (unit === 'nextWeek') {
    next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 7, base.getHours(), base.getMinutes())
  } else {
    const lastDay = new Date(base.getFullYear(), base.getMonth() + 2, 0).getDate()
    next = new Date(base.getFullYear(), base.getMonth() + 1, Math.min(base.getDate(), lastDay),
      base.getHours(), base.getMinutes())
  }
  if (valid) return next.toISOString()
  return `${next.getFullYear()}-${pad2(next.getMonth() + 1)}-${pad2(next.getDate())}`
}

function resolveValue(value: Object, row: Record<string, Object>): Object {
  if (typeof value !== 'string') return value
  const raw = value as string
  if (!raw.startsWith('$')) return raw
  const key = raw.substring(1)
  if (key === 'now') return new Date().toISOString()
  const shift = /^(nextWeek|nextMonth):(\w+)$/.exec(key)
  if (shift !== null) return shiftDate(shift[1], text(row, shift[2]))
  const found: Object | undefined = row[key]
  return found === undefined || found === null ? '' : found
}

function resolveValues(values: Record<string, Object>, row: Record<string, Object>): Record<string, Object> {
  const out: Record<string, Object> = {}
  Object.keys(values).forEach((key: string) => {
    out[key] = resolveValue(values[key], row)
  })
  return out
}

/** route 形如 pages/Foo?a=1&b=$id；Tab 页写成 pages/Index?tab=2 */
export function openRoute(route: string, row: Record<string, Object>): void {
  const index = route.indexOf('?')
  const url = index >= 0 ? route.substring(0, index) : route
  const params: Record<string, Object> = {}
  if (index >= 0) {
    route.substring(index + 1).split('&').forEach((pair: string) => {
      const parts = pair.split('=')
      params[parts[0]] = resolveValue(parts[1], row)
    })
  }
  const mode = url === 'pages/Index' ? router.RouterMode.Single : router.RouterMode.Standard
  router.pushUrl({ url: url, params: params }, mode)
}

export function isVisible(action: EntityAction, row: Record<string, Object>): boolean {
  return Object.keys(action.when).every((key: string) => text(row, key) === action.when[key])
}

async function confirmed(message: string): Promise<boolean> {
  const result = await promptAction.showDialog({
    message: message,
    buttons: [{ text: '取消', color: '#6b7280' }, { text: '确定', color: '#0d9488' }]
  })
  return result.index === 1
}

async function createRow(action: EntityAction, row: Record<string, Object>): Promise<void> {
  const target = EntityRegistry.byTable(action.target)
  if (target === undefined) throw new Error(`未知的数据表：${action.target}`)
  const values = resolveValues(action.values, row)
  if (action.mergeOn.length > 0 && String(values[action.mergeOn] ?? '').trim().length === 0) {
    // 比如没有作者的内容点「关注作者」：没有对象可记，不能都并成一条空记录
    throw new Error('这条内容缺少关联信息，无法操作')
  }
  if (action.mergeOn.length > 0) {
    const query = new ListQuery()
    query.whereField = action.mergeOn
    query.whereValue = String(values[action.mergeOn])
    query.limit = 1
    const existing = await EntityStore.list(target, query)
    if (existing.length > 0) {
      if (action.increment.length > 0) {
        const patch: Record<string, Object> = {}
        patch[action.increment] = Number(text(existing[0], action.increment)) + 1
        await EntityStore.update(target, text(existing[0], 'id'), patch)
      }
      return
    }
  }
  await EntityStore.insert(target, values)
}

/** 执行动作，返回 true 表示数据有变化 */
/** quiet 时成功不弹提示（滑动卡片自己在页面上显示），失败照样提示 */
export async function runAction(action: EntityAction, entity: EntityDef, row: Record<string, Object>,
  quiet: boolean = false): Promise<boolean> {
  if (action.confirm.length > 0 && !(await confirmed(action.confirm))) return false
  try {
    if (action.kind === 'create') {
      await createRow(action, row)
    } else if (action.kind === 'update') {
      const values = resolveValues(action.values, row)
      if (action.increment.length > 0) {
        values[action.increment] = Number(text(row, action.increment)) + 1
      }
      await EntityStore.update(entity, text(row, 'id'), values)
    } else if (action.kind === 'delete') {
      await EntityStore.remove(entity, text(row, 'id'))
    }
  } catch (error) {
    promptAction.showToast({ message: `操作失败：${String(error)}` })
    return false
  }
  if (action.message.length > 0 && !quiet) promptAction.showToast({ message: action.message })
  if (action.route.length > 0) openRoute(action.route, row)
  return action.kind !== 'navigate'
}
