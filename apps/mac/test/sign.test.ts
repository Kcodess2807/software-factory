import { describe, expect, it } from "vitest";
import { parseSubmission, signingOptions } from "../scripts/sign.ts";

describe("Electron signing", () => {
  it("never discovers a signing identity for a local build", () => {
    expect(signingOptions({}).args).toEqual(["-c.mac.identity=-", "-c.mac.notarize=false"]);
  });

  it("requires a complete identity and notarization profile for release", () => {
    const CSC_NAME = "Example (TESTTEAM00)";
    const APPLE_KEYCHAIN_PROFILE = "test-profile";
    expect(() => signingOptions({ CSC_NAME })).toThrow();
    expect(() => signingOptions({ APPLE_KEYCHAIN_PROFILE })).toThrow();
    expect(() => signingOptions({ CSC_NAME: "-", APPLE_KEYCHAIN_PROFILE })).toThrow();
    expect(signingOptions({ CSC_NAME, APPLE_KEYCHAIN_PROFILE })).toEqual({
      args: ["-c.forceCodeSigning=true"],
      profile: APPLE_KEYCHAIN_PROFILE,
    });
  });

  it("never treats blank, partial, or legacy release settings as an ad-hoc build", () => {
    for (const key of [
      "CSC_NAME",
      "APPLE_KEYCHAIN_PROFILE",
      "APPLE_TEAM_ID",
      "APPLE_API_KEY",
      "APPLE_ID",
      "APPLE_APP_SPECIFIC_PASSWORD",
      "CSC_LINK",
      "CSC_KEY_PASSWORD",
      "AGENTRAIL_UPDATE_MANIFEST_URL",
      "AGENTRAIL_UPDATE_PUBLIC_KEY",
      "ELECTROBUN_DEVELOPER_ID",
      "MAC_NOTARY_PROFILE",
    ]) {
      expect(() => signingOptions({ [key]: "test-value" })).toThrow();
      expect(() => signingOptions({ [key]: "" })).toThrow();
    }
    expect(() => signingOptions({ CSC_NAME: "  ", APPLE_KEYCHAIN_PROFILE: "" })).toThrow();
    expect(() =>
      signingOptions({
        CSC_NAME: "Example",
        APPLE_KEYCHAIN_PROFILE: "profile",
        MAC_NOTARY_PROFILE: "old",
      }),
    ).toThrow();
  });
});

describe("parseSubmission", () => {
  it("reads notarytool's answer, and treats anything else as no answer", () => {
    expect(parseSubmission('{"id":"test-id","status":"Invalid"}')).toEqual({
      id: "test-id",
      status: "Invalid",
    });
    expect(parseSubmission("Error: HTTP status code: 403")).toBeUndefined();
  });
});
