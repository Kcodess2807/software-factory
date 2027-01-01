/**
 * Launch at login: what to do given the `launchAtLogin` setting and what macOS reports.
 */

/** SMAppServiceStatus. */
export type LoginItemStatus = "not-registered" | "enabled" | "requires-approval" | "not-found";

export interface LoginItemApi {
  status(): LoginItemStatus;
  /** `undefined` on success, else why not. */
  register(): string | undefined;
  unregister(): string | undefined;
}

export type LoginItemOutcome =
  | { action: "none"; status: LoginItemStatus }
  | { action: "registered" | "unregistered"; status: LoginItemStatus }
  | { action: "failed"; status: LoginItemStatus; error: string };

/**
 * Brings the login item in line with the setting. "requires-approval" counts as registered:
 * the owner has to allow it in System Settings → General → Login Items, which the app can't do.
 */
export function reconcileLoginItem(wanted: boolean, api: LoginItemApi): LoginItemOutcome {
  const status = api.status();
  const registered = status === "enabled" || status === "requires-approval";
  if (wanted === registered) return { action: "none", status };
  const error = wanted ? api.register() : api.unregister();
  if (error !== undefined) return { action: "failed", status: api.status(), error };
  return { action: wanted ? "registered" : "unregistered", status: api.status() };
}
