import { AggregateTerm, ChartConfig, DashboardMetric, DerivedField, EntityDef, EntityRegistry } from './EntitySchema'
import { EntityStore, ListQuery } from './EntityStore'
import { statusLabel, text } from './EntityFormat'

const MAX_SAFE_INTEGER: number = 9007199254740991
const STATISTICS_PAGE_SIZE: number = 200

export function validStatisticsMonth(value: string): boolean {
  return /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(value)
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** 记录日期按本机时区换成 YYYY-MM-DD；只有日期的值原样使用。空值返回空串 */
export function statisticsDateKey(raw: string): string {
  if (raw.length === 0) return ''
  if (!/^[0-9]{4}-(0[1-9]|1[0-2])-[0-9]{2}(T|$)/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new Error('统计日期无效')
  }
  if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw)) return raw
  return dayKey(new Date(raw))
}

/** 本机时间的本月 */
export function statisticsCurrentMonth(): string {
  return dayKey(new Date()).substring(0, 7)
}

/** 今天之后第 days 天 */
export function statisticsDueLimit(days: number): string {
  const now = new Date()
  return dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days))
}

export function statisticsNumber(value: Object | undefined): number {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error('统计金额必须是数字')
  const raw = String(value).trim()
  if (raw.length === 0) return 0
  const result = Number(raw)
  if (!Number.isFinite(result) || Math.abs(result) > MAX_SAFE_INTEGER) throw new Error('统计金额无效或超出安全范围')
  return result
}

function units(value: Object | undefined, money: boolean): number {
  const amount = statisticsNumber(value)
  const result = money ? Math.round(Math.abs(amount) * 100) * (amount < 0 ? -1 : 1) : amount
  if (!Number.isFinite(result) || Math.abs(result) > MAX_SAFE_INTEGER
    || (money && Math.floor(result) !== result)) throw new Error('统计金额超出安全范围')
  return result
}

function addUnits(total: number, value: number): number {
  const result = total + value
  if (!Number.isFinite(result) || Math.abs(result) > MAX_SAFE_INTEGER) throw new Error('统计合计超出安全范围')
  return result
}

function formatted(value: number, money: boolean): string {
  if (!money) return String(value)
  const absolute = Math.abs(value)
  const cents = absolute % 100
  return `¥${value < 0 ? '-' : ''}${Math.floor(absolute / 100)}.${cents < 10 ? '0' : ''}${cents}`
}

function copyRow(row: Record<string, Object>): Record<string, Object> {
  const result: Record<string, Object> = {}
  Object.keys(row).forEach((key: string) => { result[key] = row[key] })
  return result
}

export function unavailableStatistics(entity: EntityDef, row: Record<string, Object>): Record<string, Object> {
  const result = copyRow(row)
  entity.derived.forEach((field: DerivedField) => { result[field.field] = '—' })
  return result
}

export function validateStatisticsForm(entity: EntityDef, values: Record<string, string>): void {
  for (const field of entity.fields) {
    if (!entity.formField(field)) continue
    const raw = values[field.name] ?? ''
    if (['integer', 'decimal', 'money', 'rating'].includes(field.kind) && raw.trim().length > 0) {
      const money = field.kind === 'money'
        || entity.derived.some((derived: DerivedField) => derived.money && derived.initial === field.name)
      units(raw, money)
    }
  }
  for (const field of entity.derived) {
    for (const term of field.terms) {
      const month = term.month
      if (month !== null && month.from.length > 0 && !validStatisticsMonth(values[month.from] ?? '')) {
        throw new Error('预算月份必须为 YYYY-MM')
      }
    }
  }
}

export class StatisticsGroup {
  key: string = ''
  label: string = ''
  total: string = ''
  rows: Array<Record<string, Object>> = []
}

/** One instance per view load: reuse raw rows, never retain data across edits. */
export class EntityStatistics {
  private tables: Map<string, Array<Record<string, Object>>> = new Map<string, Array<Record<string, Object>>>()

  async rows(table: string): Promise<Array<Record<string, Object>>> {
    const cached = this.tables.get(table)
    if (cached !== undefined) return cached
    const entity = EntityRegistry.byTable(table)
    if (entity === undefined) throw new Error(`找不到统计数据：${table}`)
    const result: Array<Record<string, Object>> = []
    const ids: Set<string> = new Set<string>()
    const query = new ListQuery()
    query.orderBy = 'id'
    query.ascending = true
    query.limit = STATISTICS_PAGE_SIZE
    while (true) {
      const page = await EntityStore.list(entity, query)
      if (page.length === 0) break
      for (const row of page) {
        const id = text(row, 'id')
        if (id.length === 0 || ids.has(id)) throw new Error('统计分页未前进，请刷新重试')
        ids.add(id)
        result.push(row)
      }
      query.offset += page.length
    }
    this.tables.set(table, result)
    return result
  }

  private matches(term: AggregateTerm, row: Record<string, Object>, source: Record<string, Object>): boolean {
    for (const key of Object.keys(term.where)) {
      if (text(row, key) !== term.where[key]) return false
    }
    for (const key of Object.keys(term.match)) {
      const value = source[term.match[key]]
      if (value === undefined || value === null || text(row, key) !== String(value)) return false
    }
    const month = term.month
    if (month !== null) {
      const key = statisticsDateKey(text(row, month.field))
      if (key.length === 0) return false
      const expected = month.from.length > 0 ? text(source, month.from) : statisticsCurrentMonth()
      if (key.substring(0, 7) !== expected) return false
    }
    const due = term.due
    if (due !== null) {
      const key = statisticsDateKey(text(row, due.field))
      if (key.length === 0 || key > statisticsDueLimit(due.days)) return false
    }
    return true
  }

  private async evaluate(terms: AggregateTerm[], money: boolean, source: Record<string, Object>, initial?: Object): Promise<number> {
    let total = units(initial, money)
    for (const term of terms) {
      if (term.sign !== 1 && term.sign !== -1) throw new Error('统计正负号无效')
      const month = term.month
      if (month !== null && month.from.length > 0 && !validStatisticsMonth(text(source, month.from))) {
        throw new Error('预算月份必须为 YYYY-MM')
      }
      const rows = await this.rows(term.table)
      for (const row of rows) {
        if (!this.matches(term, row, source)) continue
        const value = term.sum.length > 0 ? row[term.sum] : 1
        total = addUnits(total, units(value, money) * term.sign)
      }
    }
    return total
  }

  async metric(metric: DashboardMetric): Promise<string> {
    const source: Record<string, Object> = {}
    return formatted(await this.evaluate(metric.terms, metric.money, source), metric.money)
  }

  async present(entity: EntityDef, row: Record<string, Object>): Promise<Record<string, Object>> {
    const result = copyRow(row)
    for (const field of entity.derived) {
      const initial = field.initial.length > 0 ? row[field.initial] : undefined
      result[field.field] = formatted(await this.evaluate(field.terms, field.money, row, initial), field.money)
    }
    return result
  }

  async chart(entity: EntityDef, config: ChartConfig): Promise<StatisticsGroup[]> {
    const groups: Map<string, StatisticsGroup> = new Map<string, StatisticsGroup>()
    const sums: Map<string, number> = new Map<string, number>()
    const rows = await this.rows(entity.table)
    for (const row of rows) {
      const category = text(row, config.groupBy) || '未分类'
      const split = config.splitBy.length > 0 ? text(row, config.splitBy) || '未分类' : ''
      const key = JSON.stringify([category, split])
      const group = groups.get(key) ?? new StatisticsGroup()
      group.key = key
      group.label = statusLabel(category) + (config.splitBy.length > 0 ? ` · ${statusLabel(split)}` : '')
      group.rows.push(row)
      groups.set(key, group)
      const value = config.sum.length > 0 ? row[config.sum] : 1
      sums.set(key, addUnits(sums.get(key) ?? 0, units(value, config.money)))
    }
    const result = Array.from(groups.values())
    result.forEach((group: StatisticsGroup) => { group.total = formatted(sums.get(group.key) ?? 0, config.money) })
    return result
  }
}
