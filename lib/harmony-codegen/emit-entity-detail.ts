import type { AppSpecEntity } from "@/lib/app-spec/entity-scaffold";
import {
  entityTableName,
  listTitleField,
  primaryKeyField,
  supabaseSelectColumns
} from "@/lib/app-spec/entity-scaffold";

export const HARMONY_ENTITY_DETAIL_ROUTE = "pages/EntityDetail";
export const HARMONY_ENTITY_DETAIL_COMPONENT = "EntityDetail";

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function emitHarmonyEntityDetailEts(
  entity: AppSpecEntity,
  componentName: string = HARMONY_ENTITY_DETAIL_COMPONENT
): string {
  const table = esc(entityTableName(entity));
  const titleField = esc(listTitleField(entity));
  const pk = esc(primaryKeyField(entity));
  const select = esc(supabaseSelectColumns(entity));
  const entityName = esc(entity.name);
  const fieldLines = entity.fields
    .map(
      (f) =>
        `    { key: '${esc(f.name)}', prop: '${esc(f.name)}' }`
    )
    .join(",\n");

  return `import { SupabaseConfig } from '../utils/SupabaseConfig';
import router from '@ohos.router';

@Entry
@Component
struct ${componentName} {
  @State recordId: string = ''
  @State entityName: string = '${entityName}'
  @State displayTitle: string = '详情'
  @State loading: boolean = false
  @State loadError: string = ''
  @State fieldRows: Array<{ key: string; value: string }> = []
  private readonly tableName: string = '${table}'
  private readonly titleField: string = '${titleField}'
  private readonly pkField: string = '${pk}'
  private readonly selectCols: string = '${select}'
  private readonly fieldDefs: Array<{ key: string; prop: string }> = [
${fieldLines}
  ]

  aboutToAppear(): void {
    const params = router.getParams() as Record<string, Object>
    const id = params['id'] != null ? String(params['id']) : ''
    const ent = params['entity'] != null ? String(params['entity']) : this.entityName
    this.recordId = id
    this.entityName = ent
    if (id.length > 0) {
      void this.loadRecord(id)
    } else {
      this.loadError = '缺少记录 id'
    }
  }

  private supabaseReady(): boolean {
    return SupabaseConfig.isConfigured()
  }

  async loadRecord(recordId: string): Promise<void> {
    if (!this.supabaseReady()) {
      this.loadError = 'Supabase 未配置'
      return
    }
    this.loading = true
    this.loadError = ''
    const filter = encodeURIComponent(this.pkField + '=eq.' + recordId)
    const path =
      this.tableName +
      '?select=' +
      encodeURIComponent(this.selectCols) +
      '&' +
      filter
    try {
      const result = await SupabaseConfig.request(path)
      const rows = result as Array<Record<string, Object>>
      if (Array.isArray(rows)) {
        const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null
        if (row) {
          const titleVal =
            row[this.titleField] != null
              ? String(row[this.titleField])
              : row['title'] != null
                ? String(row['title'])
                : '—'
          this.displayTitle = titleVal
          const mapped: Array<{ key: string; value: string }> = []
          for (let i = 0; i < this.fieldDefs.length; i++) {
            const f = this.fieldDefs[i]
            const v = row[f.prop] != null ? String(row[f.prop]) : '—'
            mapped.push({ key: f.key, value: v })
          }
          this.fieldRows = mapped
        } else {
          this.loadError = '未找到记录'
        }
      } else {
        this.loadError = 'Supabase 返回格式错误'
      }
    } catch (e) {
      this.loadError = String(e)
    } finally {
      this.loading = false
    }
  }

  build() {
    Column() {
      Text(this.displayTitle)
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
        .margin({ bottom: 8 })
      Text(this.entityName + ' · ' + this.recordId)
        .fontSize(14)
        .opacity(0.7)
        .margin({ bottom: 12 })
      if (this.loading) {
        Text('加载中…').fontSize(12).opacity(0.6).margin({ bottom: 8 })
      }
      if (this.loadError.length > 0) {
        Text(this.loadError).fontSize(12).fontColor('#b45309').margin({ bottom: 8 })
      }
      ForEach(this.fieldRows, (row: { key: string; value: string }) => {
        Column() {
          Text(row.key).fontSize(12).opacity(0.6)
          Text(row.value).fontSize(16).margin({ top: 4 })
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ top: 8, bottom: 8 })
      }, (row: { key: string }) => row.key)
    }
    .width('100%')
    .height('100%')
    .padding(16)
  }
}
`;
}
