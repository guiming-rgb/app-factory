import { promptAction, router } from '@kit.ArkUI'
import {
  ChartConfig, DashboardMetric, EntityAction, EntityChild, EntityDef, EntityRegistry, FieldDef, MenuEntry
} from './EntitySchema'
import { ListQuery, EntityStore } from './EntityStore'
import { isVisible, openRoute, runAction } from './EntityActions'
import {
  formatValue, parseInput, rowImage, rowPrice, rowStatus, rowSubtitle, rowTimeRange, rowTitle, statusLabel, text
} from './EntityFormat'
import { EntityStatistics, StatisticsGroup, unavailableStatistics, validateStatisticsForm } from './EntityStatistics'
import { CouponConfig, centsText, eligibleCoupons, moneyCents } from './EntityCoupons'
import { Nicknames } from './Nicknames'

/** 筛选选项：字段、取值、显示文字 */
class FilterChip {
  field: string = ''
  value: string = ''
  label: string = ''
}

function shownField(entity: EntityDef, row: Record<string, Object>, name: string): string {
  if (entity.derivedField(name) !== undefined) return text(row, name)
  const field = entity.field(name)
  return field === undefined ? '' : formatValue(field, row)
}

function shownPrice(entity: EntityDef, row: Record<string, Object>): string {
  return entity.derivedField(entity.priceField) === undefined ? rowPrice(entity, row)
    : shownField(entity, row, entity.priceField)
}

function shownSubtitle(entity: EntityDef, row: Record<string, Object>): string {
  const parts: string[] = []
  const time = rowTimeRange(entity, row)
  if (time.length > 0) parts.push(time)
  if (entity.subtitleField.length > 0 && text(row, entity.subtitleField).length > 0) {
    parts.push(shownField(entity, row, entity.subtitleField))
  }
  if (entity.dateField.length > 0 && text(row, entity.dateField).length > 0) {
    parts.push(shownField(entity, row, entity.dateField))
  }
  return parts.join(' · ')
}

function shownLabel(entity: EntityDef, field: FieldDef): string {
  return entity.derivedField(field.name)?.label ?? field.label
}

function shownDerivedSummary(entity: EntityDef, row: Record<string, Object>): string {
  const parts: string[] = []
  for (const field of entity.derived) {
    if (field.field === entity.titleField || field.field === entity.subtitleField
      || field.field === entity.priceField || field.field === entity.dateField
      || field.field === entity.statusField) continue
    parts.push(`${field.label}：${text(row, field.field)}`)
  }
  return parts.join(' · ')
}

const PRIMARY: string = '#0d9488'
export const MUTED: string = '#6b7280'

export function requireEntity(table: string): EntityDef {
  const entity = EntityRegistry.byTable(table)
  if (entity === undefined) throw new Error(`未知的数据表：${table}`)
  return entity
}

export function detailRoute(entity: EntityDef, id: string): string {
  return entity.detailPage.length > 0
    ? `${entity.detailPage}?id=${id}`
    : `pages/EntityDetail?table=${entity.table}&id=${id}`
}

function formRoute(entity: EntityDef, prefill: string): string {
  const base = entity.formPage.length > 0 ? `${entity.formPage}?form=1` : `pages/EntityForm?table=${entity.table}`
  return prefill.length > 0 ? `${base}&${prefill}` : base
}

function listRoute(entity: EntityDef, key: string, value: string): string {
  const base = entity.listPage.length > 0 ? `${entity.listPage}?list=1` : `pages/EntityList?table=${entity.table}`
  return `${base}&whereField=${key}&whereValue=${value}`
}

@Component
export struct LocalModeBanner {
  build() {
    if (!EntityStore.isCloud()) {
      Text('本机模式：数据只保存在这台设备')
        .fontSize(12)
        .fontColor('#0f766e')
        .backgroundColor('#ccfbf1')
        .padding({ left: 16, right: 16, top: 6, bottom: 6 })
        .width('100%')
    }
  }
}

@Component
export struct EntityListView {
  table: string = ''
  title: string = ''
  whereField: string = ''
  whereValue: string = ''
  grid: boolean = false
  canCreate: boolean = true
  orderBy: string = 'created_at'
  ascending: boolean = false
  rowActions: EntityAction[] = []
  priceField: string = ''
  quantityField: string = ''
  checkoutRoute: string = ''
  /** 只看自己的记录：云端按这个字段过滤成当前用户。本机模式只有自己，不过滤 */
  mineField: string = ''
  /** 只看另一张表里列出的对象：本表 withinField 的值要出现在 withinTable 的 withinValue 字段里 */
  withinField: string = ''
  withinTable: string = ''
  withinValue: string = ''
  /** 可筛选的选项字段：点一个选项只看这类，再点一次取消 */
  filterFields: string[] = []
  @State filterValues: Record<string, string> = {}
  @Prop @Watch('load') refreshKey: number = 0
  @State rows: Array<Record<string, Object>> = []
  @State displayRows: Array<Record<string, Object>> = []
  @State statisticsError: string = ''
  @State search: string = ''
  @State loading: boolean = true
  @State errorText: string = ''
  private loadVersion: number = 0

  aboutToAppear(): void {
    this.load()
  }

  filterChips(): FilterChip[] {
    const chips: FilterChip[] = []
    const entity = requireEntity(this.table)
    this.filterFields.forEach((name: string) => {
      const field = entity.field(name)
      if (field === undefined) return
      field.options.forEach((option: string) => {
        const chip = new FilterChip()
        chip.field = name
        chip.value = option
        chip.label = statusLabel(option)
        chips.push(chip)
      })
    })
    return chips
  }

  toggleFilter(field: string, value: string): void {
    const next: Record<string, string> = {}
    Object.keys(this.filterValues).forEach((key: string) => {
      if (key !== field) next[key] = this.filterValues[key]
    })
    if (this.filterValues[field] !== value) next[field] = value
    this.filterValues = next
    this.load()
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion
    this.loading = true
    this.errorText = ''
    this.statisticsError = ''
    try {
      const query = new ListQuery()
      query.whereField = this.whereField
      query.whereValue = this.whereValue
      query.search = this.search
      query.orderBy = this.orderBy
      query.ascending = this.ascending
      query.limit = 50
      Object.keys(this.filterValues).forEach((key: string) => {
        query.filters[key] = this.filterValues[key]
      })
      const entity = requireEntity(this.table)
      // 范围过滤：没登录或还没关注任何人时列表为空
      let inScope = true
      if (this.mineField.length > 0 && EntityStore.isCloud()) {
        const me = EntityStore.currentUserId()
        if (me.length === 0) {
          inScope = false
        } else {
          query.ownerField = this.mineField
          query.ownerValue = me
        }
      }
      if (inScope && this.withinTable.length > 0) {
        const values: string[] = []
        for (const row of await new EntityStatistics().rows(this.withinTable)) {
          const value = text(row, this.withinValue)
          if (value.length > 0 && !values.includes(value)) values.push(value)
        }
        if (values.length === 0) {
          inScope = false
        } else {
          query.whereInField = this.withinField
          query.whereInValues = values
        }
      }
      const rows: Array<Record<string, Object>> = inScope ? await EntityStore.list(entity, query) : []
      let displayRows: Array<Record<string, Object>> = []
      let statisticsError = ''
      try {
        const statistics = new EntityStatistics()
        for (const row of rows) displayRows.push(await statistics.present(entity, row))
      } catch (error) {
        statisticsError = String(error)
        displayRows = rows.map((row: Record<string, Object>) => unavailableStatistics(entity, row))
      }
      if (version !== this.loadVersion) return
      this.rows = rows
      this.displayRows = displayRows
      this.statisticsError = statisticsError
    } catch (error) {
      if (version === this.loadVersion) this.errorText = String(error)
    } finally {
      if (version === this.loadVersion) this.loading = false
    }
  }

  displayRow(row: Record<string, Object>): Record<string, Object> {
    return this.displayRows.find((shown: Record<string, Object>) => text(shown, 'id') === text(row, 'id')) ?? row
  }

  total(): string {
    let sum = 0
    this.rows.forEach((row: Record<string, Object>) => {
      sum += Number(text(row, this.priceField)) * Number(text(row, this.quantityField))
    })
    return sum.toFixed(2)
  }

  async onRowAction(action: EntityAction, row: Record<string, Object>): Promise<void> {
    const changed = await runAction(action, requireEntity(this.table), row)
    if (changed) await this.load()
  }

  @Builder
  rowCard(row: Record<string, Object>) {
    Column() {
      Row() {
        if (rowImage(requireEntity(this.table), row).length > 0) {
          Image(rowImage(requireEntity(this.table), row))
            .width(56).height(56).borderRadius(8).margin({ right: 12 })
        }
        Column() {
          Text(rowTitle(requireEntity(this.table), this.displayRow(row))).fontSize(16).fontWeight(FontWeight.Medium).maxLines(1)
          Text(shownSubtitle(requireEntity(this.table), this.displayRow(row))).fontSize(12).fontColor(MUTED).margin({ top: 4 }).maxLines(1)
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        Column() {
          Text(shownPrice(requireEntity(this.table), this.displayRow(row))).fontSize(15).fontColor(PRIMARY).fontWeight(FontWeight.Bold)
          Text(rowStatus(requireEntity(this.table), row)).fontSize(12).fontColor('#0f766e')
        }.alignItems(HorizontalAlign.End)
      }
      .width('100%')
      .onClick(() => {
        openRoute(detailRoute(requireEntity(this.table), text(row, 'id')), row)
      })
      if (shownDerivedSummary(requireEntity(this.table), this.displayRow(row)).length > 0) {
        Text(shownDerivedSummary(requireEntity(this.table), this.displayRow(row)))
          .fontSize(13).fontColor(MUTED).width('100%').margin({ top: 8 })
          .onClick(() => {
            openRoute(detailRoute(requireEntity(this.table), text(row, 'id')), row)
          })
      }
      Row() {
        ForEach(this.rowActions, (action: EntityAction) => {
          if (isVisible(action, row)) {
            Button(action.label)
              .fontSize(12).height(28).margin({ right: 8, top: 8 })
              .onClick(() => {
                this.onRowAction(action, row)
              })
          }
        }, (action: EntityAction) => action.label)
      }.width('100%')
    }
    .padding(12).margin({ bottom: 8 }).backgroundColor(Color.White).borderRadius(12)
  }

  build() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      Column() {
        LocalModeBanner()
        Search({ value: this.search, placeholder: '搜索' })
          .margin(8)
          .onSubmit((value: string) => {
            this.search = value
            this.load()
          })
        if (this.filterFields.length > 0) {
          Scroll() {
            Row() {
              ForEach(this.filterChips(), (chip: FilterChip) => {
                Text(chip.label).fontSize(13).padding({ left: 12, right: 12, top: 5, bottom: 5 })
                  .margin({ right: 8 }).borderRadius(14)
                  .backgroundColor(this.filterValues[chip.field] === chip.value ? '#0d9488' : '#e5e7eb')
                  .fontColor(this.filterValues[chip.field] === chip.value ? Color.White : '#111827')
                  .onClick(() => {
                    this.toggleFilter(chip.field, chip.value)
                  })
              }, (chip: FilterChip) => `${chip.field}:${chip.value}:${this.filterValues[chip.field] ?? ''}`)
            }
          }.scrollable(ScrollDirection.Horizontal).width('100%').padding({ left: 8, right: 8, bottom: 4 })
        }
        if (this.statisticsError.length > 0) {
          Text(this.statisticsError).fontSize(14).fontColor(Color.Red).margin(8)
        }
        if (this.loading) {
          LoadingProgress().width(32).height(32).margin(24)
        } else if (this.errorText.length > 0) {
          Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(24)
        } else if (this.rows.length === 0) {
          Text('还没有内容').fontSize(14).fontColor(MUTED).margin(48)
        } else {
          List() {
            ForEach(this.rows, (row: Record<string, Object>) => {
              ListItem() {
                this.rowCard(row)
              }
            }, (row: Record<string, Object>) => text(row, 'id'))
          }.layoutWeight(1).padding({ left: 12, right: 12 })
        }
        if (this.checkoutRoute.length > 0 && !this.loading) {
          Row() {
            Text(`合计 ¥${this.total()}`).fontSize(16).fontWeight(FontWeight.Bold).layoutWeight(1)
            Button('去结算')
              .enabled(this.rows.length > 0)
              .onClick(() => {
                const row: Record<string, Object> = {}
                openRoute(this.checkoutRoute, row)
              })
          }.padding(12).backgroundColor(Color.White)
        }
      }.width('100%').height('100%').backgroundColor('#f5f5f5')
      if (this.canCreate && !requireEntity(this.table).readOnly) {
        Button('+')
          .width(56).height(56).fontSize(26).margin({ right: 20, bottom: 24 })
          .onClick(() => {
            const row: Record<string, Object> = {}
            const prefill = this.whereField.length > 0 ? `${this.whereField}=${this.whereValue}` : ''
            openRoute(formRoute(requireEntity(this.table), prefill), row)
          })
      }
    }
  }
}

@Component
export struct EntityDetailView {
  table: string = ''
  itemId: string = ''
  actions: EntityAction[] = []
  @Prop @Watch('load') refreshKey: number = 0
  @State row: Record<string, Object> = {}
  @State displayRow: Record<string, Object> = {}
  @State statisticsError: string = ''
  @State found: boolean = false
  @State loading: boolean = true
  @State errorText: string = ''
  private loadVersion: number = 0

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion
    this.loading = true
    this.errorText = ''
    this.statisticsError = ''
    try {
      const entity = requireEntity(this.table)
      const row = await EntityStore.get(entity, this.itemId)
      let shown: Record<string, Object> = {}
      let statisticsError = ''
      if (row !== null) {
        try {
          shown = await new EntityStatistics().present(entity, row)
        } catch (error) {
          statisticsError = String(error)
          shown = unavailableStatistics(entity, row)
        }
      }
      if (version !== this.loadVersion) return
      this.found = row !== null
      if (row !== null) this.row = row
      this.displayRow = shown
      this.statisticsError = statisticsError
    } catch (error) {
      if (version === this.loadVersion) this.errorText = String(error)
    } finally {
      if (version === this.loadVersion) this.loading = false
    }
  }

  bodyFields(): FieldDef[] {
    const entity = requireEntity(this.table)
    return entity.fields.filter((field: FieldDef) => (field.inForm || entity.derivedField(field.name) !== undefined)
      && field.kind !== 'image' && field.kind !== 'gallery'
      && field.name !== entity.titleField && field.name !== entity.priceField
      && field.name !== entity.statusField)
  }

  priceLabel(): string {
    const entity = requireEntity(this.table)
    return entity.derivedField(entity.priceField)?.label ?? ''
  }

  async onAction(action: EntityAction): Promise<void> {
    const changed = await runAction(action, requireEntity(this.table), this.row)
    if (changed) await this.load()
  }

  async onDelete(): Promise<void> {
    const result = await promptAction.showDialog({
      message: '删除后无法恢复',
      buttons: [{ text: '取消', color: MUTED }, { text: '删除', color: '#dc2626' }]
    })
    if (result.index !== 1) return
    await EntityStore.remove(requireEntity(this.table), this.itemId)
    router.back()
  }

  build() {
    Column() {
      LocalModeBanner()
      if (this.loading) {
        LoadingProgress().width(32).height(32).margin(24)
      } else if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(24)
      } else if (!this.found) {
        Text('这条记录不存在').fontSize(14).fontColor(MUTED).margin(48)
      } else {
        Scroll() {
          Column() {
            if (this.statisticsError.length > 0) {
              Text(this.statisticsError).fontSize(14).fontColor(Color.Red).margin({ bottom: 12 })
            }
            if (requireEntity(this.table).videoField.length > 0) {
              Video({ src: text(this.row, requireEntity(this.table).videoField) })
                .width('100%').height(220).controls(true)
            } else if (rowImage(requireEntity(this.table), this.row).length > 0) {
              Image(rowImage(requireEntity(this.table), this.row)).width('100%').height(220).objectFit(ImageFit.Cover)
            }
            Text(rowTitle(requireEntity(this.table), this.displayRow))
              .fontSize(22).fontWeight(FontWeight.Bold).width('100%').margin({ top: 12 })
            if (this.priceLabel().length > 0) {
              Text(this.priceLabel()).fontSize(14).fontColor(MUTED).width('100%').margin({ top: 8 })
            }
            Text(shownPrice(requireEntity(this.table), this.displayRow))
              .fontSize(22).fontColor(PRIMARY).fontWeight(FontWeight.Bold).width('100%').margin({ top: 8 })
            Text(rowStatus(requireEntity(this.table), this.row)).fontSize(13).fontColor('#0f766e').width('100%')
            ForEach(this.bodyFields(), (field: FieldDef) => {
              Row() {
                Text(shownLabel(requireEntity(this.table), field)).fontSize(14).fontColor(MUTED).layoutWeight(1)
                Text(shownField(requireEntity(this.table), this.displayRow, field.name)).fontSize(14).textAlign(TextAlign.End).layoutWeight(2)
              }.width('100%').padding({ top: 10, bottom: 10 })
            }, (field: FieldDef) => field.name)
            ForEach(requireEntity(this.table).children, (child: EntityChild) => {
              Text(`${child.label} 〉`)
                .fontSize(15).fontColor('#0f766e').width('100%').padding({ top: 12, bottom: 12 })
                .onClick(() => {
                  const target = requireEntity(child.table)
                  openRoute(listRoute(target, child.foreignKey, this.itemId), this.row)
                })
            }, (child: EntityChild) => child.table)
          }.padding(16)
        }.layoutWeight(1)
        Row() {
          if (!requireEntity(this.table).readOnly) {
            Button('编辑').margin({ right: 8 }).onClick(() => {
              openRoute(formRoute(requireEntity(this.table), `id=${this.itemId}`), this.row)
            })
            Button('删除').margin({ right: 8 }).onClick(() => {
              this.onDelete()
            })
          }
          ForEach(this.actions, (action: EntityAction) => {
            if (isVisible(action, this.row)) {
              Button(action.label).margin({ right: 8 }).onClick(() => {
                this.onAction(action)
              })
            }
          }, (action: EntityAction) => action.label)
        }.padding(12).width('100%')
      }
    }.width('100%').height('100%')
  }
}

@Component
export struct EntityFormView {
  table: string = ''
  itemId: string = ''
  initial: Record<string, Object> = {}
  nextRoute: string = ''
  private values: Record<string, string> = {}
  @State fields: FieldDef[] = []
  @State labels: Record<string, string[]> = {}
  @State ids: Record<string, string[]> = {}
  @State shown: Record<string, string> = {}
  @State saving: boolean = false
  @State errorText: string = ''

  aboutToAppear(): void {
    this.prepare()
  }

  setValue(name: string, value: string): void {
    this.values[name] = value
  }

  async prepare(): Promise<void> {
    const entity = requireEntity(this.table)
    const fields = entity.fields.filter((field: FieldDef) => entity.formField(field))
    const existing = this.itemId.length > 0 ? await EntityStore.get(entity, this.itemId) : null
    const labels: Record<string, string[]> = {}
    const ids: Record<string, string[]> = {}
    const shown: Record<string, string> = {}
    for (const field of fields) {
      const seed = existing !== null ? text(existing, field.name) : text(this.initial, field.name)
      this.values[field.name] = seed
      shown[field.name] = seed
      if (field.kind === 'choice') {
        ids[field.name] = field.options
        labels[field.name] = field.options.map((option: string) => statusLabel(option))
        if (seed.length === 0 && field.options.length > 0) this.values[field.name] = field.options[0]
      }
      if (field.kind === 'relation') {
        const target = requireEntity(field.target)
        const query = new ListQuery()
        query.limit = 200
        const rows = await EntityStore.list(target, query)
        ids[field.name] = rows.map((row: Record<string, Object>) => text(row, 'id'))
        labels[field.name] = rows.map((row: Record<string, Object>) => rowTitle(target, row))
      }
    }
    this.labels = labels
    this.ids = ids
    this.shown = shown
    this.fields = fields
  }

  collect(): Record<string, Object> {
    const out: Record<string, Object> = {}
    this.fields.forEach((field: FieldDef) => {
      const value = parseInput(field, this.values[field.name] ?? '')
      if (value !== undefined) out[field.name] = value
    })
    return out
  }

  missingField(): string {
    const missing = this.fields.find((field: FieldDef) =>
      field.required && (this.values[field.name] ?? '').trim().length === 0)
    return missing === undefined ? '' : `请填写${missing.label}`
  }

  async submit(): Promise<void> {
    const problem = this.missingField()
    if (problem.length > 0) {
      this.errorText = problem
      return
    }
    try {
      validateStatisticsForm(requireEntity(this.table), this.values)
    } catch (error) {
      this.errorText = String(error)
      return
    }
    this.saving = true
    this.errorText = ''
    try {
      const entity = requireEntity(this.table)
      if (this.itemId.length > 0) await EntityStore.update(entity, this.itemId, this.collect())
      else await EntityStore.insert(entity, this.collect())
      promptAction.showToast({ message: '已保存' })
      if (this.nextRoute.length > 0 && this.itemId.length === 0) {
        const row: Record<string, Object> = {}
        openRoute(this.nextRoute, row)
      } else {
        router.back()
      }
    } catch (error) {
      this.errorText = `保存失败：${String(error)}`
    } finally {
      this.saving = false
    }
  }

  selectOptions(field: FieldDef): SelectOption[] {
    return (this.labels[field.name] ?? []).map((label: string): SelectOption => {
      const option: SelectOption = { value: label }
      return option
    })
  }

  build() {
    Scroll() {
      Column() {
        LocalModeBanner()
        ForEach(this.fields, (field: FieldDef) => {
          Column() {
            Text(field.label).fontSize(13).fontColor(MUTED).margin({ bottom: 4 })
            if (field.kind === 'boolean') {
              Toggle({ type: ToggleType.Switch, isOn: this.values[field.name] === 'true' })
                .onChange((isOn: boolean) => {
                  this.setValue(field.name, isOn ? 'true' : 'false')
                })
            } else if (field.kind === 'choice' || field.kind === 'relation') {
              Select(this.selectOptions(field))
                .value('请选择')
                .onSelect((index: number) => {
                  this.setValue(field.name, (this.ids[field.name] ?? [])[index])
                })
            } else if (field.kind === 'date' || field.kind === 'dateTime') {
              Text((this.shown[field.name] ?? '').length > 0 ? this.shown[field.name] : '请选择')
                .fontSize(15).padding(10).width('100%').backgroundColor(Color.White).borderRadius(8)
                .onClick(() => {
                  DatePickerDialog.show({
                    onDateAccept: (value: Date) => {
                      const iso = value.toISOString()
                      this.setValue(field.name, iso)
                      const next: Record<string, string> = {}
                      Object.keys(this.shown).forEach((key: string) => {
                        next[key] = this.shown[key]
                      })
                      next[field.name] = iso.substring(0, 10)
                      this.shown = next
                    }
                  })
                })
            } else if (field.kind === 'longText') {
              TextArea({ text: this.shown[field.name] ?? '' })
                .height(100)
                .onChange((value: string) => {
                  this.setValue(field.name, value)
                })
            } else {
              TextInput({ text: this.shown[field.name] ?? '' })
                .type(field.kind === 'text' || field.kind === 'image' ? InputType.Normal : InputType.Number)
                .onChange((value: string) => {
                  this.setValue(field.name, value)
                })
            }
          }.alignItems(HorizontalAlign.Start).width('100%').margin({ bottom: 14 })
        }, (field: FieldDef) => field.name)
        if (this.errorText.length > 0) {
          Text(this.errorText).fontSize(13).fontColor(Color.Red).margin({ bottom: 12 })
        }
        Button(this.saving ? '保存中…' : '保存').width('100%').enabled(!this.saving)
          .onClick(() => {
            this.submit()
          })
      }.padding(16)
    }.width('100%').height('100%')
  }
}

@Component
export struct DashboardView {
  metrics: DashboardMetric[] = []
  entries: MenuEntry[] = []
  recentTable: string = ''
  @Prop @Watch('load') refreshKey: number = 0
  @State counts: string[] = []
  @State recent: Array<Record<string, Object>> = []
  @State loading: boolean = true
  @State errorText: string = ''
  private loadVersion: number = 0

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion
    this.loading = true
    this.errorText = ''
    try {
      const counts: string[] = []
      const statistics = new EntityStatistics()
      for (const metric of this.metrics) counts.push(await statistics.metric(metric))
      let recent: Array<Record<string, Object>> = []
      if (this.recentTable.length > 0) {
        const query = new ListQuery()
        query.limit = 5
        recent = await EntityStore.list(requireEntity(this.recentTable), query)
      }
      if (version !== this.loadVersion) return
      this.counts = counts
      this.recent = recent
    } catch (error) {
      if (version === this.loadVersion) {
        this.counts = []
        this.recent = []
        this.errorText = String(error)
      }
    } finally {
      if (version === this.loadVersion) this.loading = false
    }
  }

  build() {
    Scroll() {
      Column() {
        LocalModeBanner()
        if (this.loading) {
          LoadingProgress().width(32).height(32).margin(24)
        } else if (this.errorText.length > 0) {
          Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(12)
          Button('重试').onClick(() => { this.load() })
        } else {
          Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.SpaceBetween }) {
          ForEach(this.metrics, (metric: DashboardMetric, index: number) => {
            Column() {
              Text(this.counts[index] ?? '—').fontSize(24).fontWeight(FontWeight.Bold).fontColor(PRIMARY)
              Text(metric.label).fontSize(12).fontColor(MUTED)
            }
            .width('48%').padding(14).margin({ bottom: 10 }).backgroundColor(Color.White).borderRadius(12)
            .onClick(() => {
              if (metric.route.length > 0) {
                const row: Record<string, Object> = {}
                openRoute(metric.route, row)
              }
            })
          }, (metric: DashboardMetric, index: number) => String(index))
          }.padding(12)
        }
        ForEach(this.entries, (entry: MenuEntry) => {
          Text(`${entry.label} 〉`)
            .fontSize(15).fontColor('#0f766e').width('100%').padding(12)
            .onClick(() => {
              const row: Record<string, Object> = {}
              openRoute(entry.route, row)
            })
        }, (entry: MenuEntry) => entry.route)
        ForEach(this.recent, (row: Record<string, Object>) => {
          Text(rowTitle(requireEntity(this.recentTable), row))
            .fontSize(15).width('100%').padding(12)
            .onClick(() => {
              openRoute(detailRoute(requireEntity(this.recentTable), text(row, 'id')), row)
            })
        }, (row: Record<string, Object>) => text(row, 'id'))
      }
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}

/** 报表、日历、看板都按分组列表展示 */
@Component
export struct GroupedView {
  table: string = ''
  groupField: string = ''
  valueField: string = ''
  byDay: boolean = false
  chart: ChartConfig = new ChartConfig()
  /** 看板列按选项顺序（周一到周日），组内按 orderBy 排 */
  columns: string[] = []
  orderBy: string = ''
  ascending: boolean = false
  @Prop @Watch('load') refreshKey: number = 0
  @State groups: StatisticsGroup[] = []
  @State loading: boolean = true
  @State errorText: string = ''
  private loadVersion: number = 0

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion
    this.loading = true
    this.errorText = ''
    try {
      if (this.chart.groupBy.length > 0) {
        const groups = await new EntityStatistics().chart(requireEntity(this.table), this.chart)
        if (version === this.loadVersion) this.groups = groups
        return
      }
      const query = new ListQuery()
      query.limit = 500
      if (this.orderBy.length > 0) {
        query.orderBy = this.orderBy
        query.ascending = this.ascending
      }
      const rows = await EntityStore.list(requireEntity(this.table), query)
      const groups: Map<string, StatisticsGroup> = new Map<string, StatisticsGroup>()
      const sums: Map<string, number> = new Map<string, number>()
      rows.forEach((row: Record<string, Object>) => {
        const raw = text(row, this.groupField)
        const key = this.byDay ? raw.substring(0, 10) : statusLabel(raw.length > 0 ? raw : '未分类')
        const group = groups.get(key) ?? new StatisticsGroup()
        group.key = key
        group.label = key
        group.rows.push(row)
        groups.set(key, group)
        const amount = this.valueField.length > 0 ? Number(text(row, this.valueField)) : 1
        sums.set(key, (sums.get(key) ?? 0) + amount)
      })
      const list = Array.from(groups.values())
      list.forEach((group: StatisticsGroup) => {
        group.total = (sums.get(group.key) ?? 0).toFixed(this.valueField.length > 0 ? 2 : 0)
      })
      if (this.columns.length > 0) {
        const rank = (group: StatisticsGroup): number => {
          const index = this.columns.indexOf(text(group.rows[0], this.groupField))
          return index < 0 ? this.columns.length : index
        }
        list.sort((a: StatisticsGroup, b: StatisticsGroup) => rank(a) - rank(b))
      }
      if (version === this.loadVersion) this.groups = list
    } catch (error) {
      if (version === this.loadVersion) {
        this.groups = []
        this.errorText = String(error)
      }
    } finally {
      if (version === this.loadVersion) this.loading = false
    }
  }

  build() {
    Column() {
      LocalModeBanner()
      if (this.loading) {
        LoadingProgress().width(32).height(32).margin(24)
      } else if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(12)
        Button('重试').onClick(() => { this.load() })
      } else if (this.groups.length === 0) {
        Text('还没有可统计的数据').fontSize(14).fontColor(MUTED).margin(24)
      } else {
        List() {
      ForEach(this.groups, (group: StatisticsGroup) => {
        ListItem() {
          Column() {
            Row() {
              Text(group.label).fontSize(16).fontWeight(FontWeight.Bold).layoutWeight(1)
              Text(group.total).fontSize(15).fontColor(PRIMARY)
            }.width('100%').margin({ bottom: 6 })
            ForEach(group.rows, (row: Record<string, Object>) => {
              Column() {
                Text(rowTitle(requireEntity(this.table), row)).fontSize(14).width('100%')
                if (shownSubtitle(requireEntity(this.table), row).length > 0) {
                  Text(shownSubtitle(requireEntity(this.table), row))
                    .fontSize(12).fontColor(MUTED).margin({ top: 2 }).maxLines(1).width('100%')
                }
              }
              .width('100%').padding({ top: 6, bottom: 6 })
              .onClick(() => {
                openRoute(detailRoute(requireEntity(this.table), text(row, 'id')), row)
              })
            }, (row: Record<string, Object>) => text(row, 'id'))
          }.padding(12).margin({ bottom: 8 }).backgroundColor(Color.White).borderRadius(12)
        }
      }, (group: StatisticsGroup) => group.key)
        }.padding(12).layoutWeight(1)
      }
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}

/** 结算：购物车变订单，然后清空购物车。没有接入在线支付时订单保持待支付 */
@Component
export struct CheckoutView {
  cartTable: string = ''
  orderTable: string = ''
  priceField: string = ''
  quantityField: string = ''
  totalField: string = ''
  statusField: string = ''
  addressField: string = ''
  ordersRoute: string = ''
  /** 有优惠券时结算页可以选券抵扣；couponTable 为空表示没有优惠券 */
  couponTable: string = ''
  couponOwnerField: string = ''
  couponDiscountField: string = ''
  couponMinField: string = ''
  couponExpireField: string = ''
  orderCouponField: string = ''
  orderDiscountField: string = ''
  @State rows: Array<Record<string, Object>> = []
  @State coupons: Array<Record<string, Object>> = []
  /** 0 是不使用，其余是第几张可用券 */
  @State couponIndex: number = 0
  @State address: string = ''
  @State saving: boolean = false
  @State errorText: string = ''

  aboutToAppear(): void {
    this.load()
  }

  couponConfig(): CouponConfig {
    const config = new CouponConfig()
    config.table = this.couponTable
    config.ownerField = this.couponOwnerField
    config.discountField = this.couponDiscountField
    config.minField = this.couponMinField
    config.expireField = this.couponExpireField
    config.orderCouponField = this.orderCouponField
    config.orderDiscountField = this.orderDiscountField
    return config
  }

  async load(): Promise<void> {
    try {
      const query = new ListQuery()
      query.limit = 200
      this.rows = await EntityStore.list(requireEntity(this.cartTable), query)
      if (this.couponTable.length > 0) {
        // 券和订单都读全量，判断哪张已经用过
        const statistics = new EntityStatistics()
        this.coupons = eligibleCoupons(this.couponConfig(), await statistics.rows(this.couponTable),
          await statistics.rows(this.orderTable), this.subtotalCents(), this.statusField,
          EntityStore.isCloud() ? EntityStore.currentUserId() : '', new Date())
        // 默认用抵扣最多的那张
        this.couponIndex = this.coupons.length > 0 ? 1 : 0
      }
    } catch (error) {
      this.errorText = `加载失败：${String(error)}`
    }
  }

  /** 金额按分算，避免 19.9 × 2 这种浮点误差 */
  subtotalCents(): number {
    let total = 0
    this.rows.forEach((row: Record<string, Object>) => {
      const quantity = Number(text(row, this.quantityField) || '1')
      total += Math.round(moneyCents(row[this.priceField]) * (Number.isFinite(quantity) ? quantity : 1))
    })
    return total
  }

  discountCents(): number {
    if (this.couponIndex <= 0 || this.couponIndex > this.coupons.length) return 0
    return Math.min(moneyCents(this.coupons[this.couponIndex - 1][this.couponDiscountField]), this.subtotalCents())
  }

  couponLabel(row: Record<string, Object>): string {
    const title = rowTitle(requireEntity(this.couponTable), row)
    const min = this.couponMinField.length > 0 ? moneyCents(row[this.couponMinField]) : 0
    const rule = min > 0 ? ` · 满¥${centsText(min)}可用` : ''
    return `${title} 减¥${centsText(moneyCents(row[this.couponDiscountField]))}${rule}`
  }

  async submit(): Promise<void> {
    if (this.addressField.length > 0 && this.address.trim().length === 0) {
      this.errorText = '请填写收货地址'
      return
    }
    this.saving = true
    this.errorText = ''
    try {
      const discount = this.discountCents()
      const values: Record<string, Object> = {}
      values[this.totalField] = (this.subtotalCents() - discount) / 100
      if (this.statusField.length > 0) values[this.statusField] = 'unpaid'
      if (this.addressField.length > 0) values[this.addressField] = this.address.trim()
      if (this.couponIndex > 0 && this.couponIndex <= this.coupons.length) {
        values[this.orderCouponField] = text(this.coupons[this.couponIndex - 1], 'id')
        values[this.orderDiscountField] = discount / 100
      }
      await EntityStore.insert(requireEntity(this.orderTable), values)
      for (const row of this.rows) {
        await EntityStore.remove(requireEntity(this.cartTable), text(row, 'id'))
      }
      promptAction.showToast({ message: '订单已提交' })
      if (this.ordersRoute.length > 0) {
        const row: Record<string, Object> = {}
        openRoute(this.ordersRoute, row)
      } else {
        router.back()
      }
    } catch (error) {
      this.errorText = `提交失败：${String(error)}`
    } finally {
      this.saving = false
    }
  }

  build() {
    Column() {
      if (this.rows.length === 0) {
        Text('没有待结算的内容').fontSize(14).fontColor(MUTED).margin(48)
      } else {
        ForEach(this.rows, (row: Record<string, Object>) => {
          Row() {
            Text(`${rowTitle(requireEntity(this.cartTable), row)} × ${text(row, this.quantityField)}`)
              .fontSize(14).layoutWeight(1)
            Text(rowPrice(requireEntity(this.cartTable), row)).fontSize(14)
          }.width('100%').padding({ top: 8, bottom: 8 })
        }, (row: Record<string, Object>) => text(row, 'id'))
        if (this.addressField.length > 0) {
          TextInput({ placeholder: '收货地址', text: this.address })
            .margin({ top: 8, bottom: 8 })
            .onChange((value: string) => {
              this.address = value
            })
        }
        if (this.couponTable.length > 0) {
          Text('优惠券').fontSize(15).fontWeight(FontWeight.Medium).width('100%').margin({ top: 8 })
          if (this.coupons.length === 0) {
            Text('暂无可用优惠券').fontSize(13).fontColor(MUTED).width('100%').margin({ top: 4, bottom: 8 })
          } else {
            Text(`${this.couponIndex === 0 ? '●' : '○'} 不使用优惠券`)
              .fontSize(14).width('100%').padding({ top: 6, bottom: 6 })
              .onClick(() => {
                this.couponIndex = 0
              })
            ForEach(this.coupons, (row: Record<string, Object>, index: number) => {
              Text(`${this.couponIndex === index + 1 ? '●' : '○'} ${this.couponLabel(row)}`)
                .fontSize(14).width('100%').padding({ top: 6, bottom: 6 })
                .onClick(() => {
                  this.couponIndex = index + 1
                })
            }, (row: Record<string, Object>) => `${text(row, 'id')}-${this.couponIndex}`)
          }
        }
        if (this.discountCents() > 0) {
          Text(`商品金额 ¥${centsText(this.subtotalCents())} · 优惠 -¥${centsText(this.discountCents())}`)
            .fontSize(13).fontColor(MUTED).width('100%')
        }
        Text(`合计 ¥${centsText(this.subtotalCents() - this.discountCents())}`).fontSize(18).fontWeight(FontWeight.Bold).width('100%')
        Text('未接入在线支付，提交后订单状态为待支付').fontSize(12).fontColor(MUTED).width('100%').margin({ bottom: 12 })
        if (this.errorText.length > 0) {
          Text(this.errorText).fontSize(13).fontColor(Color.Red).margin({ bottom: 8 })
        }
        Button(this.saving ? '提交中…' : '提交订单').width('100%').enabled(!this.saving)
          .onClick(() => {
            this.submit()
          })
      }
    }.padding(16).width('100%').height('100%')
  }
}

@Component
export struct ProfileView {
  entries: MenuEntry[] = []
  adminRoute: string = ''
  /** 昵称：聊天、动态署名都用它 */
  @State nickname: string = ''
  @State editingNickname: boolean = false
  @State nicknameDraft: string = ''
  @State showCatalogAdmin: boolean = false

  aboutToAppear(): void {
    this.loadNickname()
    this.loadAdminAccess()
  }

  async loadAdminAccess(): Promise<void> {
    if (this.adminRoute.length === 0 || EntityRegistry.catalogEntities().length === 0) {
      this.showCatalogAdmin = false
      return
    }
    this.showCatalogAdmin = await EntityStore.isAppAdmin()
  }

  async loadNickname(): Promise<void> {
    try {
      this.nickname = await Nicknames.mine()
    } catch (error) {
      this.nickname = ''
    }
  }

  async saveNickname(): Promise<void> {
    try {
      await Nicknames.save(this.nicknameDraft)
      this.nickname = this.nicknameDraft.trim()
      this.editingNickname = false
      promptAction.showToast({ message: '昵称已保存' })
    } catch (error) {
      promptAction.showToast({ message: `保存失败：${String(error)}` })
    }
  }

  async deleteAll(): Promise<void> {
    const result = await promptAction.showDialog({
      title: '删除全部数据',
      message: '你在这个 App 里的全部数据都会被删除，无法恢复。',
      buttons: [{ text: '取消', color: MUTED }, { text: '确认删除', color: '#dc2626' }]
    })
    if (result.index !== 1) return
    try {
      await EntityStore.deleteAllMyData()
      promptAction.showToast({ message: '数据已删除' })
    } catch (error) {
      promptAction.showToast({ message: `删除失败：${String(error)}` })
    }
  }

  build() {
    Column() {
      Text(EntityStore.isCloud() ? '已连接云端' : '本机用户')
        .fontSize(20).fontWeight(FontWeight.Bold).width('100%').padding(20).backgroundColor('#ccfbf1')
      if (this.editingNickname) {
        Row() {
          TextInput({ placeholder: '别人看到的名字', text: this.nicknameDraft })
            .maxLength(Nicknames.maxLength).layoutWeight(1)
            .onChange((value: string) => {
              this.nicknameDraft = value
            })
          Button('保存').margin({ left: 8 }).onClick(() => {
            this.saveNickname()
          })
        }.width('100%').padding(14)
      } else {
        Text(`昵称：${this.nickname.length > 0 ? this.nickname : '还没设置'} 〉`)
          .fontSize(15).width('100%').padding(14)
          .onClick(() => {
            this.nicknameDraft = this.nickname
            this.editingNickname = true
          })
      }
      // 云端账号 ID：别人给你转账、找到你都要用它，长按可复制
      if (EntityStore.isCloud() && EntityStore.currentUserId().length > 0) {
        Text(`我的账号 ID：${EntityStore.currentUserId()}`)
          .fontSize(13).fontColor(MUTED).width('100%').padding({ left: 20, right: 20, bottom: 12 })
          .copyOption(CopyOptions.LocalDevice)
      }
      ForEach(this.entries, (entry: MenuEntry) => {
        Text(`${entry.label} 〉`)
          .fontSize(15).width('100%').padding(14)
          .onClick(() => {
            const row: Record<string, Object> = {}
            openRoute(entry.route, row)
          })
      }, (entry: MenuEntry) => entry.route)
      if (this.showCatalogAdmin && this.adminRoute.length > 0) {
        Text('运营管理后台 〉').fontSize(15).width('100%').padding(14).onClick(() => {
          router.pushUrl({ url: this.adminRoute })
        })
      }
      if (EntityStore.isCloud()) {
        Text('登录或注册 〉').fontSize(15).width('100%').padding(14).onClick(() => {
          router.pushUrl({ url: 'pages/Login' })
        })
      }
      Text('删除全部数据').fontSize(15).fontColor('#dc2626').width('100%').padding(14).onClick(() => {
        this.deleteAll()
      })
    }.width('100%').height('100%')
  }
}

/** 收银台：没有购物车的 App 用它记一笔待支付订单 */
@Component
export struct PaymentView {
  table: string = ''
  amountField: string = 'amount'
  statusField: string = ''
  ordersRoute: string = ''
  @State amount: string = ''
  @State paying: boolean = false
  @State paymentMessage: string = ''

  async pay(): Promise<void> {
    const value = parseFloat(this.amount)
    if (!Number.isFinite(value) || value <= 0) {
      this.paymentMessage = '请输入有效金额'
      return
    }
    this.paying = true
    this.paymentMessage = ''
    try {
      const entity = requireEntity(this.table)
      const record: Record<string, Object> = {}
      record[this.amountField] = value
      if (this.statusField.length > 0) record[this.statusField] = 'unpaid'
      await EntityStore.insert(entity, record)
      this.amount = ''
      this.paymentMessage = '订单已创建'
      if (this.ordersRoute.length > 0) {
        const row: Record<string, Object> = {}
        openRoute(this.ordersRoute, row)
      }
    } catch (error) {
      this.paymentMessage = `订单创建失败：${String(error)}`
    } finally {
      this.paying = false
    }
  }

  build() {
    Column() {
      Text('金额（元）').fontSize(14).fontColor(MUTED).width('100%')
      TextInput({ text: this.amount, placeholder: '0.00' })
        .type(InputType.Number)
        .margin({ top: 8, bottom: 24 })
        .onChange((value: string) => {
          this.amount = value
        })
      Button(this.paying ? '提交中…' : '创建订单').width('100%').enabled(!this.paying)
        .onClick(() => {
          this.pay()
        })
      Text('未接入在线支付，订单状态为待支付').fontSize(12).fontColor(MUTED).margin({ top: 12 })
      if (this.paymentMessage.length > 0) {
        Text(this.paymentMessage).fontSize(14).fontColor(MUTED).margin({ top: 12 })
      }
    }.padding(16).width('100%').height('100%')
  }
}

/** 点击挑战：10 秒内点中目标得分，成绩写入排行榜表 */
@Component
export struct GameView {
  scoreTable: string = ''
  @State score: number = 0
  @State playing: boolean = false
  @State timeLeft: number = 10
  @State targetX: number = 150
  @State targetY: number = 200
  private timer: number = -1

  aboutToDisappear(): void {
    clearInterval(this.timer)
  }

  start(): void {
    this.score = 0
    this.timeLeft = 10
    this.playing = true
    this.moveTarget()
    this.timer = setInterval(() => {
      if (this.timeLeft <= 1) {
        this.finish()
        return
      }
      this.timeLeft -= 1
    }, 1000)
  }

  async finish(): Promise<void> {
    clearInterval(this.timer)
    this.playing = false
    const entity = EntityRegistry.byTable(this.scoreTable)
    if (entity === undefined || this.score === 0) return
    const record: Record<string, Object> = {}
    record['score'] = this.score
    record['played_at'] = new Date().toISOString()
    await EntityStore.insert(entity, record)
    promptAction.showToast({ message: '成绩已保存' })
  }

  moveTarget(): void {
    this.targetX = Math.random() * 280
    this.targetY = Math.random() * 340
  }

  build() {
    Column() {
      Text(`得分 ${this.score}`).fontSize(36).fontWeight(FontWeight.Bold).fontColor(PRIMARY).margin(12)
      Text(`剩余 ${this.timeLeft} 秒`).fontSize(14).fontColor(MUTED)
      Stack() {
        Text('🎯').fontSize(44).position({ x: this.targetX, y: this.targetY })
          .onClick(() => {
            if (!this.playing) return
            this.score += 1
            this.moveTarget()
          })
      }.width('100%').height(400).backgroundColor('#f0fdfa').borderRadius(16).margin(12)
      if (!this.playing) {
        Button('开始游戏').onClick(() => {
          this.start()
        })
      }
    }.width('100%').height('100%')
  }
}

/** 内置轻量运营管理后台：受控管理 catalog 目录实体（增删改查与上下架） */
@Component
export struct CatalogAdminView {
  @Prop @Watch('load') refreshKey: number = 0
  @State checkingAdmin: boolean = true
  @State isAdmin: boolean = false
  @State selectedIndex: number = 0
  @State search: string = ''
  @State loading: boolean = false
  @State errorText: string = ''
  @State rows: Array<Record<string, Object>> = []

  aboutToAppear(): void {
    this.load()
  }

  private catalogList(): EntityDef[] {
    return EntityRegistry.catalogEntities()
  }

  private currentEntity(): EntityDef | undefined {
    const list = this.catalogList()
    if (list.length === 0) return undefined
    return list[this.selectedIndex] ?? list[0]
  }

  async load(): Promise<void> {
    this.checkingAdmin = true
    this.errorText = ''
    const ok = await EntityStore.isAppAdmin()
    this.isAdmin = ok
    this.checkingAdmin = false
    if (!ok) return
    const entity = this.currentEntity()
    if (entity === undefined) {
      this.rows = []
      return
    }
    this.loading = true
    try {
      const query = new ListQuery()
      query.search = this.search
      query.includeInactive = true
      query.limit = 100
      this.rows = await EntityStore.list(entity, query)
    } catch (error) {
      this.errorText = String(error)
    } finally {
      this.loading = false
    }
  }

  async toggleActive(row: Record<string, Object>): Promise<void> {
    const entity = this.currentEntity()
    if (entity === undefined) return
    const id = text(row, 'id')
    if (id.length === 0) return
    const nextActive = row['is_active'] !== false ? false : true
    try {
      const patch: Record<string, Object> = {}
      patch['is_active'] = nextActive
      await EntityStore.update(entity, id, patch)
      promptAction.showToast({ message: nextActive ? '已上架' : '已下架' })
      await this.load()
    } catch (error) {
      promptAction.showToast({ message: `操作失败：${String(error)}` })
    }
  }

  async removeRow(row: Record<string, Object>): Promise<void> {
    const entity = this.currentEntity()
    if (entity === undefined) return
    const id = text(row, 'id')
    if (id.length === 0) return
    const result = await promptAction.showDialog({
      title: `删除${entity.label}`,
      message: '删除后无法恢复，确认删除吗？',
      buttons: [{ text: '取消', color: MUTED }, { text: '删除', color: '#dc2626' }]
    })
    if (result.index !== 1) return
    try {
      await EntityStore.remove(entity, id)
      promptAction.showToast({ message: '已删除' })
      await this.load()
    } catch (error) {
      promptAction.showToast({ message: `删除失败：${String(error)}` })
    }
  }

  build() {
    Column() {
      if (!EntityStore.isCloud()) {
        Text('本机预览模式：连接 Supabase 后自动校验 app_admins 运营权限')
          .fontSize(12).fontColor('#0f766e').backgroundColor('#ccfbf1')
          .padding({ left: 16, right: 16, top: 6, bottom: 6 }).width('100%')
      }
      if (this.checkingAdmin) {
        Text('正在校验权限…').fontSize(14).fontColor(MUTED).padding(24)
      } else if (!this.isAdmin) {
        Column() {
          Text('仅运营管理员可访问').fontSize(18).fontWeight(FontWeight.Bold).margin({ bottom: 8 })
          Text("请在 Supabase SQL Editor 将当前账号加入 app_admins 表，或设置 app_metadata.role = 'admin'").fontSize(13).fontColor(MUTED)
          if (EntityStore.currentUserId().length > 0) {
            Text(`当前账号 ID：${EntityStore.currentUserId()}`).fontSize(12).fontColor(MUTED).margin({ top: 8 })
          }
        }.padding(24).width('100%')
      } else if (this.catalogList().length === 0) {
        Text('当前应用没有目录实体').fontSize(14).fontColor(MUTED).padding(24)
      } else {
        if (this.catalogList().length > 1) {
          Scroll() {
            Row() {
              ForEach(this.catalogList(), (item: EntityDef, index: number) => {
                Text(item.label)
                  .fontSize(13)
                  .fontColor(index === this.selectedIndex ? Color.White : PRIMARY)
                  .backgroundColor(index === this.selectedIndex ? PRIMARY : '#f0fdfa')
                  .padding({ left: 14, right: 14, top: 6, bottom: 6 })
                  .borderRadius(16)
                  .margin({ right: 8 })
                  .onClick(() => {
                    this.selectedIndex = index
                    this.search = ''
                    this.load()
                  })
              }, (item: EntityDef) => item.table)
            }.padding({ left: 16, right: 16, top: 10, bottom: 6 })
          }.scrollable(ScrollDirection.Horizontal).width('100%')
        }
        TextInput({ placeholder: '搜索目录…', text: this.search })
          .margin({ left: 16, right: 16, top: 8, bottom: 8 })
          .onChange((value: string) => {
            this.search = value
            this.load()
          })
        if (this.loading) {
          Text('加载中…').fontSize(14).fontColor(MUTED).padding(24)
        } else if (this.errorText.length > 0) {
          Text(this.errorText).fontSize(13).fontColor(Color.Red).padding(16)
        } else {
          List() {
            ForEach(this.rows, (row: Record<string, Object>) => {
              ListItem() {
                Row() {
                  Column() {
                    Text(text(row, this.currentEntity()!.titleField))
                      .fontSize(15).fontWeight(FontWeight.Medium).maxLines(1)
                    Text(row['is_active'] === false ? '已下架' : '已上架')
                      .fontSize(12).fontColor(row['is_active'] === false ? '#d97706' : '#0f766e').margin({ top: 4 })
                  }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                  Button(row['is_active'] === false ? '上架' : '下架').type(ButtonType.Normal).height(32).margin({ right: 6 })
                    .onClick(() => {
                      this.toggleActive(row)
                    })
                  Button('编辑').type(ButtonType.Normal).height(32).margin({ right: 6 })
                    .onClick(() => {
                      const entity = this.currentEntity()
                      if (entity === undefined) return
                      const id = text(row, 'id')
                      router.pushUrl({ url: formRoute(entity, `id=${encodeURIComponent(id)}`) })
                    })
                  Button('删除').type(ButtonType.Normal).height(32).backgroundColor('#dc2626')
                    .onClick(() => {
                      this.removeRow(row)
                    })
                }.width('100%').padding(12).backgroundColor(Color.White).borderRadius(12)
              }.margin({ left: 16, right: 16, bottom: 10 })
            }, (row: Record<string, Object>) => text(row, 'id'))
          }.layoutWeight(1).width('100%')
        }
        Button(`新增${this.currentEntity()!.label}`).width('92%').margin({ top: 8, bottom: 16 })
          .onClick(() => {
            const entity = this.currentEntity()
            if (entity === undefined) return
            router.pushUrl({ url: formRoute(entity, '') })
          })
      }
    }.width('100%').height('100%')
  }
}
