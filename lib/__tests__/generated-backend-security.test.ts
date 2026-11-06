import { describe, expect, it } from "vitest";

import { generateBackendApi } from "@/lib/app-spec/generate-backend-api";
import { generateEdgeFunctions } from "@/lib/app-spec/generate-edge-functions";
import type { AppSpec } from "@/lib/app-spec/types";

const secureSpec = {
  specVersion: "0.1.0",
  appName: "secure_backend",
  displayName: "安全后端",
  entities: [
    {
      name: "Product",
      fields: [
        { name: "id", type: "uuid", primary: true },
        { name: "title", type: "string" },
      ],
    },
  ],
  screens: [{ id: "list", title: "列表", type: "list", entity: "Product" }],
} as AppSpec;

describe("生成后端安全基线", () => {
  it("Express API 使用用户 JWT、Anon Key 和受限 CORS", () => {
    const api = generateBackendApi(secureSpec);

    expect(api.apiRoutes).toContain("requireBearerToken");
    expect(api.apiRoutes).toContain("SUPABASE_ANON_KEY");
    expect(api.apiRoutes).toContain("ALLOWED_ORIGINS");
    expect(api.apiRoutes).toContain("pickAllowedFields");
    expect(api.apiRoutes).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
    expect(api.envTemplate).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
  });

  it("Edge Functions 使用用户 JWT 与 RLS，而不是 service role", () => {
    const [edgeFunction] = generateEdgeFunctions(secureSpec);

    expect(edgeFunction).toContain("Missing bearer token");
    expect(edgeFunction).toContain("SUPABASE_ANON_KEY");
    expect(edgeFunction).toContain("Authorization: authorization");
    expect(edgeFunction).toContain("pickAllowedFields");
    expect(edgeFunction).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
  });
});
