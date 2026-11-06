import { promptAction, router } from '@kit.ArkUI'
import {
  DashboardMetric, EntityAction, EntityChild, EntityDef, EntityRegistry, FieldDef, MenuEntry
} from './EntitySchema'
import { ListQuery, EntityStore } from './EntityStore'
import { isVisible, openRoute, runAction } from './EntityActions'
import {
  formatValue, parseInput, rowImage, rowPrice, rowStatus, rowSubtitle, rowTitle, statusLabel, text
} from './EntityFormat'

const PRIMARY: string = '#0d9488'
const MUTED: string = '#6b7280'

function requireEntity(table: string): EntityDef {
  const entity = EntityRegistry.byTable(table)
  if (entity === undefined) throw new Error(`未知的数据表：${table}`)
  return entity
}

function detailRoute(entity: EntityDef, id: string): string {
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
  @Prop @Watch('load') refreshKey: number = 0
  @State rows: Array<Record<string, Object>> = []
  @State search: string = ''
  @State loading: boolean = true
  @State errorText: string = ''

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.errorText = ''
    try {
      const query = new ListQuery()
      query.whereField = this.whereField
      query.whereValue = this.whereValue
      query.search = this.search
      query.orderBy = this.orderBy
      query.ascending = this.ascending
      query.limit = 50
      this.rows = await EntityStore.list(requireEntity(this.table), query)
    } catch (error) {
      this.errorText = String(error)
    } finally {
      this.loading = false
    }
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
          Text(rowTitle(requireEntity(this.table), row)).fontSize(16).fontWeight(FontWeight.Medium).maxLines(1)
          Text(rowSubtitle(requireEntity(this.table), row)).fontSize(12).fontColor(MUTED).margin({ top: 4 }).maxLines(1)
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        Column() {
          Text(rowPrice(requireEntity(this.table), row)).fontSize(15).fontColor(PRIMARY).fontWeight(FontWeight.Bold)
          Text(rowStatus(requireEntity(this.table), row)).fontSize(12).fontColor('#0f766e')
        }.alignItems(HorizontalAlign.End)
      }
      .width('100%')
      .onClick(() => {
        openRoute(detailRoute(requireEntity(this.table), text(row, 'id')), row)
      })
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
  @State found: boolean = false
  @State loading: boolean = true
  @State errorText: string = ''

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.errorText = ''
    try {
      const row = await EntityStore.get(requireEntity(this.table), this.itemId)
      this.found = row !== null
      if (row !== null) this.row = row
    } catch (error) {
      this.errorText = String(error)
    } finally {
      this.loading = false
    }
  }

  bodyFields(): FieldDef[] {
    const entity = requireEntity(this.table)
    return entity.fields.filter((field: FieldDef) => field.inForm
      && field.kind !== 'image' && field.kind !== 'gallery'
      && field.name !== entity.titleField && field.name !== entity.priceField
      && field.name !== entity.statusField)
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
            if (requireEntity(this.table).videoField.length > 0) {
              Video({ src: text(this.row, requireEntity(this.table).videoField) })
                .width('100%').height(220).controls(true)
            } else if (rowImage(requireEntity(this.table), this.row).length > 0) {
              Image(rowImage(requireEntity(this.table), this.row)).width('100%').height(220).objectFit(ImageFit.Cover)
            }
            Text(rowTitle(requireEntity(this.table), this.row))
              .fontSize(22).fontWeight(FontWeight.Bold).width('100%').margin({ top: 12 })
            Text(rowPrice(requireEntity(this.table), this.row))
              .fontSize(22).fontColor(PRIMARY).fontWeight(FontWeight.Bold).width('100%').margin({ top: 8 })
            Text(rowStatus(requireEntity(this.table), this.row)).fontSize(13).fontColor('#0f766e').width('100%')
            ForEach(this.bodyFields(), (field: FieldDef) => {
              Row() {
                Text(field.label).fontSize(14).fontColor(MUTED).layoutWeight(1)
                Text(formatValue(field, this.row)).fontSize(14).textAlign(TextAlign.End).layoutWeight(2)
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
    const fields = entity.fields.filter((field: FieldDef) => field.inForm)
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

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    const counts: string[] = []
    for (const metric of this.metrics) {
      counts.push(`${await EntityStore.count(requireEntity(metric.table))}`)
    }
    this.counts = counts
    if (this.recentTable.length > 0) {
      const query = new ListQuery()
      query.limit = 5
      this.recent = await EntityStore.list(requireEntity(this.recentTable), query)
    }
  }

  build() {
    Scroll() {
      Column() {
        LocalModeBanner()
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
          }, (metric: DashboardMetric) => metric.table)
        }.padding(12)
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

class GroupView {
  key: string = ''
  total: string = ''
  rows: Array<Record<string, Object>> = []
}

/** 报表、日历、看板都按分组列表展示 */
@Component
export struct GroupedView {
  table: string = ''
  groupField: string = ''
  valueField: string = ''
  byDay: boolean = false
  @Prop @Watch('load') refreshKey: number = 0
  @State groups: GroupView[] = []

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    const query = new ListQuery()
    query.limit = 500
    const rows = await EntityStore.list(requireEntity(this.table), query)
    const groups: Map<string, GroupView> = new Map<string, GroupView>()
    const sums: Map<string, number> = new Map<string, number>()
    rows.forEach((row: Record<string, Object>) => {
      const raw = text(row, this.groupField)
      const key = this.byDay ? raw.substring(0, 10) : statusLabel(raw.length > 0 ? raw : '未分类')
      const group = groups.get(key) ?? new GroupView()
      group.key = key
      group.rows.push(row)
      groups.set(key, group)
      const amount = this.valueField.length > 0 ? Number(text(row, this.valueField)) : 1
      sums.set(key, (sums.get(key) ?? 0) + amount)
    })
    const list = Array.from(groups.values())
    list.forEach((group: GroupView) => {
      group.total = (sums.get(group.key) ?? 0).toFixed(this.valueField.length > 0 ? 2 : 0)
    })
    this.groups = list
  }

  build() {
    List() {
      ForEach(this.groups, (group: GroupView) => {
        ListItem() {
          Column() {
            Row() {
              Text(group.key).fontSize(16).fontWeight(FontWeight.Bold).layoutWeight(1)
              Text(group.total).fontSize(15).fontColor(PRIMARY)
            }.width('100%').margin({ bottom: 6 })
            ForEach(group.rows, (row: Record<string, Object>) => {
              Text(rowTitle(requireEntity(this.table), row))
                .fontSize(14).width('100%').padding({ top: 6, bottom: 6 })
                .onClick(() => {
                  openRoute(detailRoute(requireEntity(this.table), text(row, 'id')), row)
                })
            }, (row: Record<string, Object>) => text(row, 'id'))
          }.padding(12).margin({ bottom: 8 }).backgroundColor(Color.White).borderRadius(12)
        }
      }, (group: GroupView) => group.key)
    }.padding(12).width('100%').height('100%').backgroundColor('#f5f5f5')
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
  @State rows: Array<Record<string, Object>> = []
  @State address: string = ''
  @State saving: boolean = false
  @State errorText: string = ''

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    const query = new ListQuery()
    query.limit = 200
    this.rows = await EntityStore.list(requireEntity(this.cartTable), query)
  }

  sum(): number {
    let total = 0
    this.rows.forEach((row: Record<string, Object>) => {
      total += Number(text(row, this.priceField)) * Number(text(row, this.quantityField))
    })
    return total
  }

  async submit(): Promise<void> {
    if (this.addressField.length > 0 && this.address.trim().length === 0) {
      this.errorText = '请填写收货地址'
      return
    }
    this.saving = true
    this.errorText = ''
    try {
      const values: Record<string, Object> = {}
      values[this.totalField] = this.sum()
      if (this.statusField.length > 0) values[this.statusField] = 'unpaid'
      if (this.addressField.length > 0) values[this.addressField] = this.address.trim()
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
        Text(`合计 ¥${this.sum().toFixed(2)}`).fontSize(18).fontWeight(FontWeight.Bold).width('100%')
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
      ForEach(this.entries, (entry: MenuEntry) => {
        Text(`${entry.label} 〉`)
          .fontSize(15).width('100%').padding(14)
          .onClick(() => {
            const row: Record<string, Object> = {}
            openRoute(entry.route, row)
          })
      }, (entry: MenuEntry) => entry.route)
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
  @State amount: string = ''
  @State paying: boolean = false
  @State paymentMessage: string = ''

  async pay(): Promise<void> {
    const value = parseFloat(this.amount)
    if (isNaN(value) || value <= 0) {
      this.paymentMessage = '请输入有效金额'
      return
    }
    this.paying = true
    this.paymentMessage = ''
    try {
      const entity = requireEntity(this.table)
      const record: Record<string, Object> = {}
      record[entity.priceField.length > 0 ? entity.priceField : 'amount'] = value
      record['status'] = 'pending'
      await EntityStore.insert(entity, record)
      this.amount = ''
      this.paymentMessage = '订单已创建，待支付通道确认'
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

const CHAT_POLL_MS: number = 4000

@Component
export struct ChatRoomsView {
  @Prop @Watch('load') refreshKey: number = 0
  @State rows: Array<Record<string, Object>> = []
  @State draft: string = ''
  @State loading: boolean = true
  @State errorText: string = ''

  aboutToAppear(): void {
    this.load()
  }

  async load(): Promise<void> {
    this.loading = true
    this.errorText = ''
    try {
      const query = new ListQuery()
      query.orderBy = 'updated_at'
      query.limit = 50
      this.rows = await EntityStore.list(requireEntity('chat_rooms'), query)
    } catch (error) {
      this.errorText = String(error)
    } finally {
      this.loading = false
    }
  }

  async create(): Promise<void> {
    const name = this.draft.trim()
    if (name.length === 0) return
    const values: Record<string, Object> = {}
    values['name'] = name
    await EntityStore.insert(requireEntity('chat_rooms'), values)
    this.draft = ''
    await this.load()
  }

  async join(): Promise<void> {
    const code = this.draft.trim()
    if (code.length === 0) return
    try {
      await EntityStore.joinChatRoom(code)
      this.draft = ''
      await this.load()
    } catch (error) {
      promptAction.showToast({ message: '邀请码不对，或者网络有问题' })
    }
  }

  build() {
    Column() {
      LocalModeBanner()
      Row() {
        TextInput({ text: this.draft, placeholder: EntityStore.isCloud() ? '聊天名称或邀请码' : '聊天名称' })
          .layoutWeight(1)
          .onChange((value: string) => {
            this.draft = value
          })
        Button('新建').margin({ left: 8 }).onClick(() => {
          this.create()
        })
        if (EntityStore.isCloud()) {
          Button('加入').margin({ left: 8 }).onClick(() => {
            this.join()
          })
        }
      }.padding(12)
      if (this.loading) {
        LoadingProgress().width(32).height(32).margin(24)
      } else if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(24)
      } else if (this.rows.length === 0) {
        Text('还没有聊天').fontSize(14).fontColor(MUTED).margin(48)
      } else {
        List() {
          ForEach(this.rows, (row: Record<string, Object>) => {
            ListItem() {
              Column() {
                Text(text(row, 'name')).fontSize(16).fontWeight(FontWeight.Medium).maxLines(1)
                Text(text(row, 'last_message')).fontSize(12).fontColor(MUTED).margin({ top: 4 }).maxLines(1)
              }
              .width('100%').alignItems(HorizontalAlign.Start)
              .padding(12).margin({ bottom: 8 }).backgroundColor(Color.White).borderRadius(12)
              .onClick(() => {
                openRoute('pages/ChatRoom?id=$id', row)
              })
            }
          }, (row: Record<string, Object>) => text(row, 'id'))
        }.layoutWeight(1).padding({ left: 12, right: 12 })
      }
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}

/** 鸿蒙没有 Realtime SDK，云端用轮询取新消息 */
@Component
export struct ChatRoomView {
  roomId: string = ''
  @State messages: Array<Record<string, Object>> = []
  @State draft: string = ''
  @State inviteCode: string = ''
  @State sending: boolean = false
  @State errorText: string = ''
  private timer: number = -1
  private scroller: Scroller = new Scroller()

  aboutToAppear(): void {
    this.load()
    if (EntityStore.isCloud()) {
      this.loadInvite()
      this.timer = setInterval(() => {
        this.load()
      }, CHAT_POLL_MS)
    }
  }

  aboutToDisappear(): void {
    if (this.timer !== -1) clearInterval(this.timer)
  }

  async loadInvite(): Promise<void> {
    const room = await EntityStore.get(requireEntity('chat_rooms'), this.roomId)
    if (room !== null) this.inviteCode = text(room, 'invite_code')
  }

  async load(): Promise<void> {
    try {
      const query = new ListQuery()
      query.whereField = 'room_id'
      query.whereValue = this.roomId
      query.ascending = true
      query.limit = 200
      this.messages = await EntityStore.list(requireEntity('chat_messages'), query)
      this.errorText = ''
      this.scroller.scrollEdge(Edge.Bottom)
    } catch (error) {
      this.errorText = String(error)
    }
  }

  async send(): Promise<void> {
    const content = this.draft.trim()
    if (content.length === 0 || this.sending) return
    this.sending = true
    try {
      const values: Record<string, Object> = {}
      values['room_id'] = this.roomId
      values['content'] = content
      await EntityStore.insert(requireEntity('chat_messages'), values)
      // 云端由数据库触发器更新，普通成员没有改聊天室的权限
      if (!EntityStore.isCloud()) {
        const room: Record<string, Object> = {}
        room['last_message'] = content
        await EntityStore.update(requireEntity('chat_rooms'), this.roomId, room)
      }
      this.draft = ''
      await this.load()
    } catch (error) {
      promptAction.showToast({ message: '发送失败' })
    } finally {
      this.sending = false
    }
  }

  isMine(row: Record<string, Object>): boolean {
    return !EntityStore.isCloud() || text(row, 'user_id') === EntityStore.currentUserId()
  }

  build() {
    Column() {
      LocalModeBanner()
      if (this.inviteCode.length > 0) {
        Text(`邀请码 ${this.inviteCode}`).fontSize(12).fontColor('#0f766e')
          .width('100%').padding(8).backgroundColor('#ccfbf1').copyOption(CopyOptions.LocalDevice)
      }
      if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(24)
      } else if (this.messages.length === 0) {
        Text('发送第一条消息').fontSize(14).fontColor(MUTED).margin(48).layoutWeight(1)
      } else {
        List({ scroller: this.scroller }) {
          ForEach(this.messages, (row: Record<string, Object>) => {
            ListItem() {
              Column() {
                if (!this.isMine(row)) {
                  Text(`用户 ${text(row, 'user_id').substring(0, 4)}`).fontSize(11).fontColor(MUTED).margin({ bottom: 2 })
                }
                Text(text(row, 'content')).fontSize(15).padding(10).borderRadius(10)
                  .backgroundColor(this.isMine(row) ? '#ccfbf1' : Color.White)
              }
              .width('100%').padding({ left: 12, right: 12, top: 4, bottom: 4 })
              .alignItems(this.isMine(row) ? HorizontalAlign.End : HorizontalAlign.Start)
            }
          }, (row: Record<string, Object>) => text(row, 'id'))
        }.layoutWeight(1)
      }
      Row() {
        TextInput({ text: this.draft, placeholder: '输入消息' })
          .layoutWeight(1)
          .onChange((value: string) => {
            this.draft = value
          })
          .onSubmit(() => {
            this.send()
          })
        Button('发送').margin({ left: 8 }).enabled(!this.sending).onClick(() => {
          this.send()
        })
      }.padding(12)
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}
