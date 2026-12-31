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
