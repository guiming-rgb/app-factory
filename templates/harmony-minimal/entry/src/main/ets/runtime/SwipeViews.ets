import { EntityAction, EntityRegistry } from './EntitySchema'
import { EntityStore, ListQuery } from './EntityStore'
import { openRoute, runAction } from './EntityActions'
import { formatValue, rowImage, rowTitle, statusLabel, text } from './EntityFormat'
import { EntityStatistics } from './EntityStatistics'
import { detailRoute, LocalModeBanner, MUTED, requireEntity } from './EntityViews'

class SwipeChip {
  field: string = ''
  value: string = ''
  label: string = ''
}

const DECK_SIZE: number = 20
const PAGE_SIZE: number = 50
/** 滑过这个距离（vp）就算做了决定 */
const THRESHOLD: number = 100

/**
 * 滑动卡片：一次看一张，右滑或点 ♥ 执行右滑动作，左滑或点 ✕ 执行左滑动作；
 * 当前用户在 without 里记下过的对象和自己不再出现，比如交友发现页不再出现喜欢过、跳过的人
 */
@Component
export struct SwipeView {
  table: string = ''
  ownerField: string = ''
  actions: EntityAction[] = []
  /** 不再出现：本表 withoutFields[i] 的值出现在 withoutTables[i] 的 withoutValues[i] 里（只看自己的记录） */
  withoutFields: string[] = []
  withoutTables: string[] = []
  withoutValues: string[] = []
  withoutOwners: string[] = []
  filterFields: string[] = []
  /** 卡片上的小标签，比如年龄、所在地、已认证 */
  facts: string[] = []
  @Prop @Watch('load') refreshKey: number = 0
  @State cards: Array<Record<string, Object>> = []
  @State filterValues: Record<string, string> = {}
  @State offsetX: number = 0
  @State loading: boolean = true
  @State busy: boolean = false
  @State errorText: string = ''
  @State hint: string = ''
  private loadVersion: number = 0

  aboutToAppear(): void {
    this.hint = `右滑${this.label('right', '喜欢')}，左滑${this.label('left', '跳过')}`
    this.load()
  }

  action(side: string): EntityAction | undefined {
    return this.actions.find((item: EntityAction) => item.swipe === side)
  }

  label(side: string, fallback: string): string {
    const action = this.action(side)
    return action === undefined ? fallback : action.label
  }

  filterChips(): SwipeChip[] {
    const chips: SwipeChip[] = []
    const entity = requireEntity(this.table)
    this.filterFields.forEach((name: string) => {
      const field = entity.field(name)
      if (field === undefined) return
      field.options.forEach((option: string) => {
        const chip = new SwipeChip()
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

  /** 当前用户在 without 每张表里记下的取值：本表字段 → 不再出现的值 */
  async excluded(me: string): Promise<Map<string, Set<string>>> {
    const excluded: Map<string, Set<string>> = new Map<string, Set<string>>()
    const statistics = new EntityStatistics()
    for (let i = 0; i < this.withoutTables.length; i++) {
      if (EntityRegistry.byTable(this.withoutTables[i]) === undefined) continue
      const values = excluded.get(this.withoutFields[i]) ?? new Set<string>()
      const owner = i < this.withoutOwners.length ? this.withoutOwners[i] : ''
      const rows = await statistics.rows(this.withoutTables[i])
      rows.forEach((row: Record<string, Object>) => {
        if (me.length > 0 && owner.length > 0 && text(row, owner) !== me) return
        const value = text(row, this.withoutValues[i])
        if (value.length > 0) values.add(value)
      })
      excluded.set(this.withoutFields[i], values)
    }
    return excluded
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion
    this.loading = true
    this.errorText = ''
    try {
      const me = EntityStore.isCloud() ? EntityStore.currentUserId() : ''
      const excluded = await this.excluded(me)
      const entity = requireEntity(this.table)
      const cards: Array<Record<string, Object>> = []
      // 一页页往下取，攒够一叠或者取完为止
      let offset = 0
      while (cards.length < DECK_SIZE) {
        const query = new ListQuery()
        query.limit = PAGE_SIZE
        query.offset = offset
        Object.keys(this.filterValues).forEach((key: string) => {
          query.filters[key] = this.filterValues[key]
        })
        const page = await EntityStore.list(entity, query)
        page.forEach((row: Record<string, Object>) => {
          if (me.length > 0 && this.ownerField.length > 0 && text(row, this.ownerField) === me) return
          let seen = false
          excluded.forEach((values: Set<string>, field: string) => {
            if (values.has(text(row, field))) seen = true
          })
          if (!seen) cards.push(row)
        })
        if (page.length < PAGE_SIZE) break
        offset += PAGE_SIZE
      }
      if (version === this.loadVersion) {
        this.cards = cards
        this.offsetX = 0
      }
    } catch (error) {
      if (version === this.loadVersion) this.errorText = String(error)
    } finally {
      if (version === this.loadVersion) this.loading = false
    }
  }

  /** right 为 true 是右滑动作；动作失败时卡片回到原位 */
  async decide(right: boolean): Promise<void> {
    if (this.busy || this.cards.length === 0) return
    this.busy = true
    const row = this.cards[0]
    animateTo({ duration: 200, curve: Curve.EaseOut }, () => {
      this.offsetX = right ? 600 : -600
    })
    const action = this.action(right ? 'right' : 'left')
    let done = true
    if (action !== undefined) done = await runAction(action, requireEntity(this.table), row, true)
    this.busy = false
    this.offsetX = 0
    if (done) {
      this.cards = this.cards.slice(1)
      if (action !== undefined && action.message.length > 0) this.hint = action.message
    }
    if (this.cards.length === 0) await this.load()
  }

  factsOf(row: Record<string, Object>): string[] {
    const entity = requireEntity(this.table)
    const list: string[] = []
    this.facts.forEach((name: string) => {
      const field = entity.field(name)
      const value = text(row, name)
      if (field === undefined || value.length === 0) return
      if (field.kind === 'boolean') {
        if (value === 'true') list.push(field.label)
      } else if (name === 'age') {
        list.push(`${value}岁`)
      } else {
        list.push(formatValue(field, row))
      }
    })
    return list
  }

  subtitleOf(row: Record<string, Object>): string {
    const entity = requireEntity(this.table)
    return entity.subtitleField.length > 0 ? text(row, entity.subtitleField) : ''
  }

  @Builder
  card(row: Record<string, Object>, top: boolean) {
    Column() {
      if (rowImage(requireEntity(this.table), row).length > 0) {
        Image(rowImage(requireEntity(this.table), row)).width('100%').layoutWeight(1).objectFit(ImageFit.Cover)
      } else {
        Column().width('100%').layoutWeight(1).backgroundColor('#e5e7eb')
      }
      Column() {
        Text(rowTitle(requireEntity(this.table), row)).fontSize(22).fontWeight(FontWeight.Bold).maxLines(1)
        if (top && this.factsOf(row).length > 0) {
          Flex({ wrap: FlexWrap.Wrap }) {
            ForEach(this.factsOf(row), (fact: string) => {
              Text(fact).fontSize(12).fontColor('#0f766e').backgroundColor('#ccfbf1')
                .padding({ left: 8, right: 8, top: 2, bottom: 2 }).borderRadius(10).margin({ right: 6, top: 6 })
            }, (fact: string) => fact)
          }
        }
        if (top && this.subtitleOf(row).length > 0) {
          Text(this.subtitleOf(row)).fontSize(14).fontColor('#374151').maxLines(3).margin({ top: 8 })
        }
      }.alignItems(HorizontalAlign.Start).width('100%').padding(16)
    }
    .width('100%').height('100%').backgroundColor(Color.White).borderRadius(20).clip(true)
    .shadow({ radius: top ? 12 : 4, color: '#22000000' })
  }

  build() {
    Column() {
      LocalModeBanner()
      if (this.filterFields.length > 0) {
        Scroll() {
          Row() {
            ForEach(this.filterChips(), (chip: SwipeChip) => {
              Text(chip.label).fontSize(13).padding({ left: 12, right: 12, top: 5, bottom: 5 })
                .margin({ right: 8 }).borderRadius(14)
                .backgroundColor(this.filterValues[chip.field] === chip.value ? '#0d9488' : '#e5e7eb')
                .fontColor(this.filterValues[chip.field] === chip.value ? Color.White : '#111827')
                .onClick(() => {
                  this.toggleFilter(chip.field, chip.value)
                })
            }, (chip: SwipeChip) => `${chip.field}:${chip.value}:${this.filterValues[chip.field] ?? ''}`)
          }
        }.scrollable(ScrollDirection.Horizontal).width('100%').padding({ left: 8, right: 8, top: 8 })
      }
      if (this.loading) {
        LoadingProgress().width(32).height(32).margin(24)
      } else if (this.errorText.length > 0) {
        Text(this.errorText).fontSize(14).fontColor(Color.Red).margin(12)
        Button('重试').onClick(() => {
          this.load()
        })
      } else if (this.cards.length === 0) {
        Text(`暂时没有新的${requireEntity(this.table).label}了，${this.filterFields.length > 0 ? '换个筛选条件试试' : '过一会儿再来看看'}`)
          .fontSize(14).fontColor(MUTED).margin(24)
      } else {
        Stack() {
          if (this.cards.length > 1) {
            Column() {
              this.card(this.cards[1], false)
            }.width('100%').height('100%').scale({ x: 0.95, y: 0.95 })
          }
          Stack({ alignContent: Alignment.TopStart }) {
            this.card(this.cards[0], true)
            if (this.offsetX > 24) {
              Text(this.label('right', '喜欢')).fontSize(24).fontWeight(FontWeight.Bold).fontColor('#16a34a')
                .border({ width: 3, color: '#16a34a', radius: 8 }).padding({ left: 12, right: 12 }).margin(24)
            }
            if (this.offsetX < -24) {
              Text(this.label('left', '跳过')).fontSize(24).fontWeight(FontWeight.Bold).fontColor('#ef4444')
                .border({ width: 3, color: '#ef4444', radius: 8 }).padding({ left: 12, right: 12 }).margin(24)
            }
          }
          .width('100%').height('100%')
          .translate({ x: this.offsetX })
          .rotate({ angle: this.offsetX / 20 })
          .gesture(
            PanGesture({ direction: PanDirection.Horizontal })
              .onActionUpdate((event: GestureEvent) => {
                if (!this.busy) this.offsetX = event.offsetX
              })
              .onActionEnd(() => {
                if (this.offsetX > THRESHOLD) {
                  this.decide(true)
                } else if (this.offsetX < -THRESHOLD) {
                  this.decide(false)
                } else {
                  animateTo({ duration: 200, curve: Curve.EaseOut }, () => {
                    this.offsetX = 0
                  })
                }
              })
          )
          .onClick(() => {
            if (this.cards.length > 0) {
              openRoute(detailRoute(requireEntity(this.table), text(this.cards[0], 'id')), this.cards[0])
            }
          })
        }.layoutWeight(1).width('100%').padding({ left: 16, right: 16, top: 12, bottom: 8 })
        Row() {
          Button('✕').type(ButtonType.Circle).width(64).height(64).fontSize(28)
            .fontColor('#ef4444').backgroundColor(Color.White)
            .accessibilityText(this.label('left', '跳过'))
            .onClick(() => {
              this.decide(false)
            })
          Button('♥').type(ButtonType.Circle).width(64).height(64).fontSize(28)
            .fontColor(Color.White).backgroundColor('#0f766e')
            .accessibilityText(this.label('right', '喜欢'))
            .onClick(() => {
              this.decide(true)
            })
        }.width('100%').justifyContent(FlexAlign.SpaceEvenly).padding({ top: 4, bottom: 4 })
        Text(this.hint).fontSize(12).fontColor(MUTED).margin({ bottom: 12 })
      }
    }.width('100%').height('100%').backgroundColor('#f5f5f5')
  }
}
