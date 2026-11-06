import { promptAction, router } from '@kit.ArkUI'
import { EntityAction, EntityDef, EntityRegistry } from './EntitySchema'
import { ListQuery, EntityStore } from './EntityStore'
import { text } from './EntityFormat'

function resolveValue(value: Object, row: Record<string, Object>): Object {
  if (typeof value !== 'string') return value
  const raw = value as string
  if (!raw.startsWith('$')) return raw
  const key = raw.substring(1)
  if (key === 'now') return new Date().toISOString()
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
  return action.whenField.length === 0 || text(row, action.whenField) === action.whenValue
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
export async function runAction(action: EntityAction, entity: EntityDef, row: Record<string, Object>): Promise<boolean> {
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
    }
  } catch (error) {
    promptAction.showToast({ message: `操作失败：${String(error)}` })
    return false
  }
  if (action.message.length > 0) promptAction.showToast({ message: action.message })
  if (action.route.length > 0) openRoute(action.route, row)
  return action.kind !== 'navigate'
}
