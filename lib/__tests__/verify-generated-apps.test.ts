import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { afterEach, describe, expect, it } from "vitest";

import {
  checkHarmony,
  findMissingWxmlHandlers,
  findPlaceholders,
  findWxmlMethodCalls,
  // @ts-expect-error 门禁脚本是无类型的 .mjs
} from "../../scripts/verify-generated-apps.mjs";

/** 门禁本身也要能证明它抓得到问题，否则又会退化成空转 */
const dirs: string[] = [];

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "gate-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("findWxmlMethodCalls", () => {
  it("放行 wxs 模块调用", () => {
    const root = project({
      "pages/a/a.wxml": `<wxs src="../../utils/format.wxs" module="fmt" />
<text>{{fmt.head(item.name, 1) || '客'}}</text>`,
    });
    expect(findWxmlMethodCalls(root)).toEqual([]);
  });

  it.each([
    "{{item.tags.slice(0, 3)}}",
    "{{(item.price * 2).toFixed(2)}}",
    "{{'⭐'.repeat(item.stars)}}",
    "{{item.fmt.head(a)}}",
  ])("抓到运行时不生效的绑定 %s", (expr) => {
    const root = project({
      "pages/a/a.wxml": `<wxs src="../../utils/format.wxs" module="fmt" />
<text>${expr}</text>`,
    });
    expect(findWxmlMethodCalls(root)).toHaveLength(1);
  });
});

describe("findMissingWxmlHandlers", () => {
  it("抓到绑定了不存在函数的事件", () => {
    const root = project({
      "pages/a/a.wxml": '<button bindtap="onSave">保存</button><view bindtap="onMissing" />',
      "pages/a/a.js": "Page({ onSave() {} });",
    });
    const errors = findMissingWxmlHandlers(root);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("onMissing");
  });

  it("处理函数在 require 的共享模块里也算", () => {
    const root = project({
      "pages/a/a.wxml": '<button bindtap="onSave">保存</button>',
      "pages/a/a.js": 'const shared = require("../../utils/shared"); Page(shared());',
      "utils/shared.js": "module.exports = () => ({ onSave() {} });",
    });
    expect(findMissingWxmlHandlers(root)).toEqual([]);
  });
});

describe("findPlaceholders", () => {
  it("只抓用户看得见的文案，不抓注释", () => {
    const root = project({
      "lib/a.dart": '// 占位说明\nfinal text = Text("个人页占位");',
    });
    const errors = findPlaceholders(join(root, "lib"), ".dart", (line: string) => line.startsWith("//"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("a.dart:2");
  });
});

describe("checkHarmony", () => {
  const manifest = "entry/src/main/resources/base/profile/main_pages.json";
  const page = (name: string) => `entry/src/main/ets/pages/${name}.ets`;
  const services = `export const crmService = {
  list: (): Promise<null> => restFetch("contacts"),
  get: (id: string): Promise<null> => restFetch("contacts"),
};
`;

  it("页面闭合时通过", () => {
    const root = project({
      "app_spec.json": "{}",
      [manifest]: JSON.stringify({ src: ["pages/Index", "pages/Next"] }),
      [page("Index")]: `import { crmService } from '../services/IndustryServices';
@Entry
@Component
struct Index {
  load() { crmService.list(); router.pushUrl({ url: 'pages/Next' }) }
}`,
      [page("Next")]: "@Entry\n@Component\nstruct Next {}",
      "entry/src/main/ets/services/IndustryServices.ets": services,
    });
    expect(checkHarmony(root)).toEqual({ status: "passed", errors: [] });
  });

  it("抓到悬空跳转、缺 @Entry、未 import、不存在的方法", () => {
    const root = project({
      "app_spec.json": "{}",
      [manifest]: JSON.stringify({ src: ["pages/Index", "pages/Next"] }),
      [page("Index")]: `@Entry
@Component
struct Index {
  load() { crmService.missing(); router.pushUrl({ url: 'pages/Gone' }) }
}`,
      [page("Next")]: "@Component\nstruct Next {}",
      "entry/src/main/ets/services/IndustryServices.ets": services,
    });
    const result = checkHarmony(root);
    expect(result.status).toBe("failed");
    const text = result.errors.join("\n");
    expect(text).toContain("跳转到未注册页面：pages/Gone");
    expect(text).toContain("pages/Next 有 0 个 @Entry");
    expect(text).toContain("用了 crmService 但没有 import");
    expect(text).toContain("调用不存在的方法：crmService.missing");
  });
});
