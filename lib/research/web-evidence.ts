import type { EvidenceRef, WebEvidenceInput } from "./types";

export function isResearchWebEnabled(env?: { RESEARCH_WEB_ENABLED?: string }): boolean {
  return (env ?? process.env).RESEARCH_WEB_ENABLED === "1";
}

/**
 * 可选网络证据。默认关闭。
 * 数字若无 URL 来源，必须标「未核实」。禁止编造下载量。
 */
export function annotateWebEvidence(items: EvidenceRef[]): EvidenceRef[] {
  return items.map((item) => {
    const hasDigit = /\d/.test(item.value);
    if (!hasDigit) return { ...item, verified: Boolean(item.source) && item.verified };
    if (!item.source) {
      return {
        ...item,
        verified: false,
        value: item.value.includes("未核实") ? item.value : `${item.value}（未核实）`,
      };
    }
    return { ...item, verified: item.verified === true };
  });
}

export type PublicFetch = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const ALLOWLIST_HOSTS = new Set([
  "en.wikipedia.org",
  "zh.wikipedia.org",
  "developer.apple.com",
  "developer.android.com",
]);

function hostAllowed(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return ALLOWLIST_HOSTS.has(host);
  } catch {
    return false;
  }
}

/** 只拉取白名单公开页，不爬商店、不读密钥。失败则诚实返回。 */
export async function collectWebEvidence(input: {
  query: string;
  enabled?: boolean;
  urls?: string[];
  fetchImpl?: PublicFetch;
}): Promise<WebEvidenceInput> {
  const enabled = input.enabled ?? isResearchWebEnabled();
  if (!enabled) {
    return { enabled: false, items: [] };
  }

  const fetchImpl = input.fetchImpl;
  if (!fetchImpl) {
    return {
      enabled: true,
      items: [],
      error: "已启用网络检索但未注入 fetch，跳过以免编造数字",
    };
  }

  const urls = (input.urls ?? []).filter(hostAllowed).slice(0, 2);
  if (urls.length === 0) {
    return {
      enabled: true,
      items: [],
      error: "无白名单公开 URL，不检索应用商店，避免未核实下载量",
    };
  }

  const items: EvidenceRef[] = [];
  try {
    for (const url of urls) {
      const res = await fetchImpl(url, {
        headers: { Accept: "text/html,application/xhtml+xml" },
      });
      if (!res.ok) {
        items.push({
          label: "公开页",
          value: `HTTP ${res.status}`,
          source: url,
          verified: false,
        });
        continue;
      }
      const text = (await res.text()).replace(/\s+/g, " ").slice(0, 400);
      items.push({
        label: `公开页摘录（查询：${input.query.slice(0, 40)}）`,
        value: text.slice(0, 180) || "页面无可用摘录（未核实）",
        source: url,
        verified: false,
      });
    }
    return { enabled: true, items: annotateWebEvidence(items) };
  } catch (err) {
    return {
      enabled: true,
      items: [],
      error: err instanceof Error ? err.message : "网络检索失败",
    };
  }
}
