import { describe, expect, it } from "vitest";

import type { AppSpec } from "@/lib/app-spec/types";
import { generateSpecPreviewHtml } from "@/lib/codegen/preview-html";

describe("Spec 预览 HTML 安全", () => {
  it("用户数据不应被拼入内联事件处理器", () => {
    const spec = {
      specVersion: "0.1.0",
      appName: "preview_security",
      displayName: "预览安全",
      entities: [
        {
          name: "product",
          fields: [
            { name: "id", type: "uuid", primary: true },
            { name: `title" onmouseover="alert(1)`, type: "string" },
          ],
        },
      ],
      screens: [
        { id: "product_list", title: `列表');alert(1);//`, type: "list", entity: "product" },
      ],
      navigation: { tabs: ["product_list"] },
    } as AppSpec;

    const html = generateSpecPreviewHtml(spec);

    expect(html).not.toContain("onclick=");
    expect(html).not.toContain('title" onmouseover="');
    expect(html).toContain("data-tab=");
    expect(html).toContain("addEventListener");
    expect(html).toContain("&quot; onmouseover=&quot;");
  });
});
