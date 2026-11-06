import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import {
  buildEntityListRows,
  entityTableName,
  listTitleField,
  primaryKeyField,
  resolveEntityForScreen,
  supabaseSelectColumns
} from "@/lib/app-spec/entity-scaffold";

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function emitHarmonyEntityListEts(
  spec: AppSpec,
  screen: AppSpecScreen,
  options: { entry: boolean; componentName?: string }
): string {
  const entity = resolveEntityForScreen(spec, screen);
  if (!entity) return "";
  const rows = buildEntityListRows(entity, screen, spec);
  const entry = options.entry ? "@Entry\n" : "";
  const items = rows
    .map(
      (r) =>
        `    { id: '${esc(r.id)}', title: '${esc(r.title)}', subtitle: '${esc(r.subtitle)}' }`
    )
    .join(",\n");
  const table = esc(entityTableName(entity));
  const titleField = esc(listTitleField(entity));
  const pk = esc(primaryKeyField(entity));
  const select = esc(supabaseSelectColumns(entity));
  const entityLabel = esc(entity.name);
  const componentName = options.componentName ?? "Index";
  return `import { SupabaseConfig } from '../utils/SupabaseConfig';
import router from '@ohos.router';

${entry}@Component
struct ${componentName} {
  @State pageTitle: string = '${esc(screen.title)}'
  @State items: Array<{ id: string; title: string; subtitle: string }> = [
${items}
  ]
  @State loading: boolean = false
  @State loadError: string = ''
  private readonly fallback: Array<{ id: string; title: string; subtitle: string }> = [
${items}
  ]
  private readonly tableName: string = '${table}'
  private readonly titleField: string = '${titleField}'
  private readonly pkField: string = '${pk}'
  private readonly selectCols: string = '${select}'
  private readonly entityLabel: string = '${entityLabel}'

  aboutToAppear(): void {
    void this.loadItems()
  }

  private supabaseReady(): boolean {
    return SupabaseConfig.isConfigured()
  }

  async loadItems(): Promise<void> {
    if (!this.supabaseReady()) {
      this.items = this.fallback
      return
    }
    this.loading = true
    this.loadError = ''
    const path =
      this.tableName +
      '?select=' +
      encodeURIComponent(this.selectCols) +
      '&limit=20'
    try {
      const result = await SupabaseConfig.request(path)
      const rows = result as Array<Record<string, Object>>
      if (Array.isArray(rows)) {
        if (Array.isArray(rows) && rows.length > 0) {
          const mapped: Array<{ id: string; title: string; subtitle: string }> = []
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]
            const idVal = row[this.pkField] != null ? String(row[this.pkField]) : String(i + 1)
            const titleVal =
              row[this.titleField] != null
                ? String(row[this.titleField])
                : row['title'] != null
                  ? String(row['title'])
                  : '—'
            mapped.push({
              id: idVal,
              title: titleVal,
              subtitle: this.entityLabel + ' · ' + idVal
            })
          }
          this.items = mapped
        } else {
          this.items = []
        }
      } else {
        this.items = []
        this.loadError = 'Supabase 返回格式错误'
      }
    } catch (e) {
      this.items = []
      this.loadError = String(e)
    } finally {
      this.loading = false
    }
  }

  build() {
    Column() {
      Text(this.pageTitle)
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
        .margin({ bottom: 8 })
      Text(this.entityLabel + ' · ${esc(spec.displayName)}')
        .fontSize(14)
        .opacity(0.7)
        .margin({ bottom: 8 })
      if (this.loading) {
        Text('加载中…').fontSize(12).opacity(0.6).margin({ bottom: 8 })
      }
      if (this.loadError.length > 0) {
        Text(this.loadError).fontSize(12).fontColor('#b45309').margin({ bottom: 8 })
      }
      List() {
        ForEach(this.items, (item: { id: string; title: string; subtitle: string }) => {
          ListItem() {
            Column() {
              Text(item.title).fontSize(16).fontWeight(FontWeight.Medium)
              Text(item.subtitle).fontSize(12).opacity(0.65).margin({ top: 4 })
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
            .padding(12)
          }
          .onClick(() => {
            router.pushUrl({
              url: 'pages/EntityDetail',
              params: { id: item.id, entity: this.entityLabel }
            })
          })
        }, (item: { id: string }) => item.id)
      }
      .layoutWeight(1)
      .width('100%')
    }
    .width('100%')
    .height('100%')
    .padding(16)
  }
}
`;
}
