import type { AppSpec, AppSpecScreen } from "@/lib/app-spec/types";
import {
  entityTableName,
  resolveEntityForScreen,
  type AppSpecEntity
} from "@/lib/app-spec/entity-scaffold";

/**
 * 鸿蒙 Form 页面生成
 */
export function emitHarmonyFormPage(
  screen: AppSpecScreen,
  spec: AppSpec,
  componentName: string = "FormPage"
): string {
  return emitHarmonyEntityFormEts(
    resolveEntityForScreen(spec, screen),
    screen.title,
    componentName
  );
}

export function emitHarmonyEntityFormEts(
  entity: AppSpecEntity | undefined,
  screenTitle: string,
  componentName: string
): string {
  const fields = entity?.fields?.filter((f) => !f.primary || f.name !== "id") ?? [
    { name: "title", type: "string" },
    { name: "note", type: "string" }
  ];

  const title = screenTitle.replace(/\\/g, "\\\\").replace(/'/g, '"');
  const table = entity ? entityTableName(entity) : "items";
  const inputs = fields.map((f) => {
    const t = f.type.toLowerCase();
    const name = f.name;
    if (t === "bool" || t === "boolean") {
      return `      Row() {
        Text('${name}').fontSize(15).fontWeight(500).margin({ right: 12 })
        Toggle({ type: ToggleType.Switch, isOn: false })
          .onChange((isOn: boolean) => { this.values['${name}'] = isOn })
      }.margin({ bottom: 16 })`;
    }
    return `      Text('${name}').fontSize(13).opacity(0.6)
      TextInput({ placeholder: '请输入${name}' })
        .onChange((value: string) => { this.values['${name}'] = value })
        .margin({ top: 4, bottom: 16 })`;
  }).join("\n\n");

  return `import { promptAction, router } from '@kit.ArkUI';
import { SupabaseConfig } from '../utils/SupabaseConfig';

@Entry
@Component
struct ${componentName} {
  @State submitting: boolean = false
  @State errorText: string = ''
  private values: Record<string, Object> = {}

  async submit(): Promise<void> {
    this.submitting = true
    this.errorText = ''
    try {
      await SupabaseConfig.request('${table}', {
        method: 'POST',
        body: this.values
      })
      promptAction.showToast({ message: '提交成功' })
      router.back()
    } catch (e) {
      this.errorText = String(e)
    } finally {
      this.submitting = false
    }
  }

  build() {
    Column() {
      Text('${title}')
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
        .margin({ top: 24, bottom: 20 })

${inputs}

      if (this.errorText) {
        Text(this.errorText).fontSize(13).fontColor(Color.Red).margin({ bottom: 12 })
      }

      Button(this.submitting ? '提交中…' : '提交')
        .width('100%')
        .enabled(!this.submitting)
        .onClick(() => {
          void this.submit()
        })
    }
    .width('100%')
    .height('100%')
    .padding(20)
  }
}
`;
}
