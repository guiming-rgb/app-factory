/**
 * 实体声明。generated/AppSchema.ets 在启动时写入，页面和动作都从这里取。
 */
export class FieldDef {
  name: string
  label: string
  kind: string
  required: boolean
  target: string
  options: string[]
  inForm: boolean

  constructor(name: string, label: string, kind: string, required: boolean, target: string,
    options: string[], inForm: boolean) {
    this.name = name
    this.label = label
    this.kind = kind
    this.required = required
    this.target = target
    this.options = options
    this.inForm = inForm
  }
}

export class EntityChild {
  table: string
  foreignKey: string
  label: string

  constructor(table: string, foreignKey: string, label: string) {
    this.table = table
    this.foreignKey = foreignKey
    this.label = label
  }
}

/** from 为空时统计本机时间的本月 */
export class AggregateMonth {
  field: string = ''
  from: string = ''
}

/** 只统计日期不晚于今天之后 days 天的记录（含已过期） */
export class AggregateDue {
  field: string = ''
  days: number = 0
}

export class AggregateTerm {
  table: string = ''
  sum: string = ''
  sign: number = 1
  where: Record<string, string> = {}
  match: Record<string, string> = {}
  month: AggregateMonth | null = null
  due: AggregateDue | null = null

  constructor(table: string = '') {
    this.table = table
  }
}

export class DerivedField {
  field: string = ''
  label: string = ''
  initial: string = ''
  terms: AggregateTerm[] = []
  money: boolean = false
}

export class ChartConfig {
  groupBy: string = ''
  sum: string = ''
  splitBy: string = ''
  money: boolean = false
}

export class EntityDef {
  table: string = ''
  label: string = ''
  titleField: string = ''
  subtitleField: string = ''
  imageField: string = ''
  priceField: string = ''
  statusField: string = ''
  dateField: string = ''
  /** 起止时间（课表的上课时间），卡片上显示「08:00–09:40」 */
  timeStartField: string = ''
  timeEndField: string = ''
  videoField: string = ''
  readOnly: boolean = false
  catalog: boolean = false
  fields: FieldDef[] = []
  children: EntityChild[] = []
  derived: DerivedField[] = []
  searchFields: string[] = []
  detailPage: string = ''
  formPage: string = ''
  listPage: string = ''

  field(name: string): FieldDef | undefined {
    return this.fields.find((item: FieldDef) => item.name === name)
  }

  derivedField(name: string): DerivedField | undefined {
    return this.derived.find((item: DerivedField) => item.field === name)
  }

  formField(field: FieldDef): boolean {
    return field.inForm && (this.derivedField(field.name) === undefined
      || this.derived.some((item: DerivedField) => item.initial === field.name))
  }
}

/** 业务动作，来自 App Spec。values 里以 $ 开头的字符串取当前记录的字段，$now 是当前时间 */
export class EntityAction {
  label: string = ''
  kind: string = 'navigate'
  target: string = ''
  values: Record<string, Object> = {}
  mergeOn: string = ''
  increment: string = ''
  route: string = ''
  message: string = ''
  confirm: string = ''
  /** 当前记录这些字段都等于给定值时才显示 */
  when: Record<string, string> = {}
  /** 滑动卡片：right 是右滑或点 ♥，left 是左滑或点 ✕ */
  swipe: string = ''
}

export class DashboardMetric {
  label: string
  route: string
  terms: AggregateTerm[] = []
  money: boolean = false

  constructor(label: string = '', table: string = '', route: string = '') {
    this.label = label
    this.route = route
    if (table.length > 0) this.terms.push(new AggregateTerm(table))
  }
}

export class MenuEntry {
  label: string
  route: string

  constructor(label: string, route: string) {
    this.label = label
    this.route = route
  }
}

export class EntityRegistry {
  private static tables: Map<string, EntityDef> = new Map<string, EntityDef>()
  private static seeds: Map<string, Array<Record<string, Object>>> = new Map<string, Array<Record<string, Object>>>()

  static register(entity: EntityDef, seed: Array<Record<string, Object>>): void {
    EntityRegistry.tables.set(entity.table, entity)
    EntityRegistry.seeds.set(entity.table, seed)
  }

  static byTable(table: string): EntityDef | undefined {
    return EntityRegistry.tables.get(table)
  }

  static all(): EntityDef[] {
    return Array.from(EntityRegistry.tables.values())
  }

  static catalogEntities(): EntityDef[] {
    return EntityRegistry.all().filter((e: EntityDef) => e.catalog)
  }

  static seedFor(table: string): Array<Record<string, Object>> {
    return EntityRegistry.seeds.get(table) ?? []
  }
}
