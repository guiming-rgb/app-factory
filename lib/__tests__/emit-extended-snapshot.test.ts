import { describe, it, expect } from "vitest";
import { emitFlutterOnboardingPage } from "@/lib/flutter-codegen/emit-extended/onboarding";
import { emitFlutterKYCVerification } from "@/lib/flutter-codegen/emit-fintech/kyc";
import { emitFlutterInsuranceClaims } from "@/lib/flutter-codegen/emit-fintech/insurance";

describe("emit extended/fintech Mustache (B2)", () => {
  const baseSpec = {
    specVersion: "0.1.0" as const,
    appName: "pilot_app",
    displayName: "试点应用",
    entities: [
      {
        name: "items",
        fields: [
          { name: "id", type: "uuid", primary: true },
          { name: "title", type: "string" },
          { name: "amount", type: "number" },
          { name: "created_at", type: "datetime" },
          { name: "status", type: "string" },
        ],
      },
    ],
    screens: [],
  };

  it("onboarding Mustache 应含 PageView", async () => {
    const dart = await emitFlutterOnboardingPage(
      { id: "intro", title: "引导", type: "onboarding" },
      baseSpec,
    );
    expect(dart).toContain("PageView");
    expect(dart).toContain("IntroOnboardingPage");
  });

  it("kyc Mustache 应含 KYCVerificationPage", async () => {
    const dart = await emitFlutterKYCVerification();
    expect(dart).toContain("KYCVerificationPage");
  });

  it("insurance Mustache 应含 InsurancePage", async () => {
    const dart = await emitFlutterInsuranceClaims();
    expect(dart).toContain("InsurancePage");
    expect(dart).toContain("_TabButton");
  });
});
