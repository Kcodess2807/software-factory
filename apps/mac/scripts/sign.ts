import { spawnSync } from "node:child_process";

/** Avoid accidental identity discovery on developer machines and unsigned release builds. */
export function signingOptions(env: NodeJS.ProcessEnv) {
  if (env.ELECTROBUN_DEVELOPER_ID !== undefined || env.MAC_NOTARY_PROFILE !== undefined)
    throw new Error(
      "Legacy Mac signing variables are unsupported. Use CSC_NAME and APPLE_KEYCHAIN_PROFILE.",
    );
  const identity = env.CSC_NAME?.trim();
  const profile = env.APPLE_KEYCHAIN_PROFILE?.trim();
  const release = Object.keys(env).some((key) =>
    /^(?:CSC_|APPLE_(?:ID|API_|APP_SPECIFIC_|TEAM_|KEYCHAIN_)|AGENTRAIL_UPDATE_)/.test(key),
  );
  if (release && (!identity || !profile))
    throw new Error(
      "Set both CSC_NAME and APPLE_KEYCHAIN_PROFILE, or neither for an ad-hoc build.",
    );
  if (identity && profile) {
    if (identity === "-" || identity.startsWith("Developer ID Application:"))
      throw new Error(
        "Set CSC_NAME to the Developer ID name and team without the certificate prefix.",
      );
    return { args: ["-c.forceCodeSigning=true"], profile };
  }
  return { args: ["-c.mac.identity=-", "-c.mac.notarize=false"], profile: undefined };
}

/**
 * Has Apple notarize it, and staples the ticket, which covers the app inside.
 * `profile` is a Keychain item made by `xcrun notarytool store-credentials`.
 */
export function notarizeDmg(dmg: string, profile: string) {
  const auth = ["--keychain-profile", profile];
  const submit = spawnSync(
    "xcrun",
    ["notarytool", "submit", dmg, ...auth, "--wait", "--output-format", "json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  const result = parseSubmission(submit.stdout);
  if (submit.status !== 0 || result?.status !== "Accepted") {
    if (result?.id) {
      spawnSync("xcrun", ["notarytool", "log", result.id, ...auth], { stdio: "inherit" });
    }
    throw new Error(`notarization: ${result?.status ?? `notarytool exited ${submit.status}`}`);
  }
  const staple = spawnSync("xcrun", ["stapler", "staple", dmg], { stdio: "inherit" });
  if (staple.status !== 0) throw new Error("stapler staple failed");
}

/** notarytool's JSON answer. Only the status "Accepted" means the ticket exists. */
export function parseSubmission(stdout: string): { id?: string; status?: string } | undefined {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}
