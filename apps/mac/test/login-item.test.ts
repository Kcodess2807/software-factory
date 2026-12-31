import { describe, expect, it } from "vitest";
import { type LoginItemApi, type LoginItemStatus, reconcileLoginItem } from "../src/login-item.ts";

function fakeApi(initial: LoginItemStatus, fail?: string) {
  let status = initial;
  const calls: string[] = [];
  const api: LoginItemApi = {
    status: () => status,
    register: () => {
      calls.push("register");
      if (fail) return fail;
      status = "enabled";
      return undefined;
    },
    unregister: () => {
      calls.push("unregister");
      if (fail) return fail;
      status = "not-registered";
      return undefined;
    },
  };
  return { api, calls };
}

describe("reconcileLoginItem", () => {
  it("registers when wanted and not registered, and unregisters when not wanted", () => {
    const on = fakeApi("not-registered");
    expect(reconcileLoginItem(true, on.api)).toEqual({ action: "registered", status: "enabled" });
    const off = fakeApi("enabled");
    expect(reconcileLoginItem(false, off.api)).toEqual({
      action: "unregistered",
      status: "not-registered",
    });
  });

  it("does nothing when macOS already agrees, including an item waiting for approval", () => {
    for (const [wanted, status] of [
      [true, "enabled"],
      [true, "requires-approval"],
      [false, "not-registered"],
      [false, "not-found"],
    ] as const) {
      const f = fakeApi(status);
      expect(reconcileLoginItem(wanted, f.api)).toEqual({ action: "none", status });
      expect(f.calls).toEqual([]);
    }
  });

  it("reports a refusal as a value", () => {
    const f = fakeApi("not-registered", "Operation not permitted");
    expect(reconcileLoginItem(true, f.api)).toEqual({
      action: "failed",
      status: "not-registered",
      error: "Operation not permitted",
    });
  });
});
