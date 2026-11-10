import { EntityDef, FieldDef } from './EntitySchema'

const STATUS_LABELS: Map<string, string> = new Map<string, string>([
  ['pending', '待处理'], ['processing', '处理中'], ['in_progress', '进行中'], ['paid', '已支付'],
  ['unpaid', '待支付'], ['shipped', '已发货'], ['completed', '已完成'], ['done', '已完成'],
  ['todo', '待办'], ['cancelled', '已取消'], ['canceled', '已取消'], ['active', '进行中'],
  ['open', '开放中'], ['closed', '已关闭'], ['draft', '草稿'], ['published', '已发布'],
  ['upcoming', '未开始'], ['live', '进行中'], ['finished', '已结束'], ['success', '成功'],
  ['failed', '失败'], ['confirmed', '已确认'], ['lead', '线索'], ['qualified', '已验证'],
  ['proposal', '方案中'], ['won', '赢单'], ['lost', '输单'], ['submitted', '已投递'],
  ['reviewing', '筛选中'], ['interview', '面试中'], ['rejected', '未通过'], ['hired', '已录用'],
  ['income', '收入'], ['expense', '支出'], ['transfer', '转账'], ['normal', '普通'],
  ['urgent', '紧急'], ['liked', '已喜欢'], ['matched', '已匹配'], ['passed', '已跳过'],
  ['none', '不重复'], ['weekly', '每周'], ['monthly', '每月'],
  ['cash', '现金'], ['bank', '银行卡'], ['credit', '信用卡'], ['alipay', '支付宝'], ['wechat', '微信'],
  ['topup', '充值'], ['transfer_in', '转入'], ['female', '女'], ['male', '男'],
  ['economy', '经济型'], ['comfort', '舒适型'], ['premium', '高档型'], ['luxury', '豪华型'],
  ['mon', '周一'], ['tue', '周二'], ['wed', '周三'], ['thu', '周四'], ['fri', '周五'], ['sat', '周六'], ['sun', '周日']
])

export function statusLabel(raw: string): string {
  return STATUS_LABELS.get(raw) ?? raw
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : `${value}`
}

function formatDate(raw: string, withTime: boolean): string {
  // 只有日期的值不经 Date 解析：UTC 零点在西半球会显示成前一天
  if (!withTime && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw)) return raw
  const date = new Date(raw)
  if (isNaN(date.getTime())) return raw
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return withTime ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}` : day
}

export function text(row: Record<string, Object>, name: string): string {
  const value: Object | undefined = row[name]
  return value === undefined || value === null ? '' : String(value)
}

export function formatValue(field: FieldDef, row: Record<string, Object>): string {
  const raw = text(row, field.name)
  if (raw.length === 0) return '—'
  if (field.kind === 'money') return `¥${Number(raw).toFixed(2)}`
  if (field.kind === 'decimal') return Number(raw).toFixed(2)
  if (field.kind === 'rating') return `★ ${Number(raw).toFixed(1)}`
  if (field.kind === 'boolean') return raw === 'true' ? '是' : '否'
  if (field.kind === 'date') return formatDate(raw, false)
  if (field.kind === 'dateTime') return formatDate(raw, true)
  if (field.kind === 'choice') return statusLabel(raw)
  return raw
}

/** 表单输入都是字符串，写库前转成字段类型 */
export function parseInput(field: FieldDef, raw: string): Object | undefined {
  const value = raw.trim()
  if (value.length === 0) return undefined
  if (field.kind === 'integer') return parseInt(value)
  if (field.kind === 'decimal' || field.kind === 'money' || field.kind === 'rating') return parseFloat(value)
  if (field.kind === 'boolean') return value === 'true'
  return value
}

export function rowTitle(entity: EntityDef, row: Record<string, Object>): string {
  const title = text(row, entity.titleField)
  return title.length > 0 ? title : '未命名'
}

/** 起止时间（课表的上课时间），比如「08:00–09:40」；没填开始时间返回空串 */
export function rowTimeRange(entity: EntityDef, row: Record<string, Object>): string {
  const start = entity.timeStartField.length > 0 ? text(row, entity.timeStartField).trim() : ''
  if (start.length === 0) return ''
  const end = entity.timeEndField.length > 0 ? text(row, entity.timeEndField).trim() : ''
  return end.length > 0 ? `${start}–${end}` : start
}

export function rowSubtitle(entity: EntityDef, row: Record<string, Object>): string {
  const parts: string[] = []
  const time = rowTimeRange(entity, row)
  if (time.length > 0) parts.push(time)
  const subtitle = entity.field(entity.subtitleField)
  if (subtitle && text(row, subtitle.name).length > 0) parts.push(formatValue(subtitle, row))
  const date = entity.field(entity.dateField)
  if (date && text(row, date.name).length > 0) parts.push(formatValue(date, row))
  return parts.join(' · ')
}

export function rowPrice(entity: EntityDef, row: Record<string, Object>): string {
  const price = entity.field(entity.priceField)
  return price && text(row, price.name).length > 0 ? formatValue(price, row) : ''
}

export function rowStatus(entity: EntityDef, row: Record<string, Object>): string {
  const raw = text(row, entity.statusField)
  return raw.length > 0 ? statusLabel(raw) : ''
}

export function rowImage(entity: EntityDef, row: Record<string, Object>): string {
  if (entity.imageField.length === 0) return ''
  const value: Object | undefined = row[entity.imageField]
  if (Array.isArray(value)) {
    const list = value as Object[]
    return list.length > 0 ? String(list[0]) : ''
  }
  return value === undefined || value === null ? '' : String(value)
}
