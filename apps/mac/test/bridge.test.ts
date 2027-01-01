import { describe, expect, it } from "vitest";
import {
  mayRequest,
  navigationPolicy,
  pageKind,
  parseStreamRequest,
  parseTearOff,
  REQUESTS,
} from "../src/bridge.ts";

const ours = {
  appOrigin: "http://127.0.0.1:7347",
  popoverUrl: "file:///Applications/AgentRail.app/popover.html",
  signInUrl: "file:///Applications/AgentRail.app/sign-in.html",
};

describe("who may ask for what", () => {
  it("recognizes our pages by exact origin or file, in the top frame only", () => {
    const kind = (url: string, topFrame = true) => pageKind({ url, topFrame }, ours);
    expect(kind("http://127.0.0.1:7347/workspace?session=s_1")).toBe("app");
    expect(kind(`${ours.popoverUrl}#x`)).toBe("popover");
    expect(kind(ours.signInUrl)).toBe("sign-in");
    expect(kind("http://127.0.0.1:7347/", false)).toBe("none");
    for (const url of [
      "http://127.0.0.1:7348/",
      "http://localhost:7347/",
      "http://127.0.0.1:7347.evil.example/",
      "file:///tmp/popover.html",
      "about:blank",
      "",
    ])
      expect(kind(url), url).toBe("none");
    expect(
      pageKind({ url: "about:blank", topFrame: true }, { ...ours, appOrigin: undefined }),
    ).toBe("none");
  });

  it("keeps this Mac's terminals and folders away from a page another machine serves", () => {
    for (const mode of ["hosted", "remote"] as const) {
      expect(mayRequest("app", "daemon.call", mode)).toBe(false);
      expect(mayRequest("app", "daemon.stream", mode)).toBe(false);
      expect(mayRequest("app", "repos.allowDirectLocal", mode)).toBe(false);
      expect(mayRequest("app", "tabs.tearOff", mode)).toBe(true);
    }
    expect(mayRequest("app", "daemon.call", "solo")).toBe(true);
  });

  it("gives the popover its own requests, the app the others, and strangers none", () => {
    for (const request of REQUESTS) {
      const popover = request.startsWith("popover.");
      expect(mayRequest("popover", request, "solo"), request).toBe(popover);
      expect(mayRequest("app", request, "solo"), request).toBe(!popover);
      expect(mayRequest("sign-in", request, "solo")).toBe(false);
      expect(mayRequest("none", request, "solo")).toBe(false);
    }
  });
});

describe("messages from a page", () => {
  it("are checked before they are used", () => {
    const tab = { id: "s_1", kind: "session", title: "t", route: "/workspace?session=s_1" };
    expect(parseTearOff({ tab, at: { x: 10, y: 20 } })).toEqual({ tab, at: { x: 10, y: 20 } });
    for (const bad of [
      null,
      {},
      { tab },
      { tab, at: { x: "1", y: 2 } },
      { tab, at: { x: 1e9, y: 2 } },
      { tab: { ...tab, route: "https://evil.example" }, at: { x: 1, y: 2 } },
    ])
      expect(parseTearOff(bad)).toBeUndefined();
    expect(parseStreamRequest({ streamId: "st1", sessionId: "s_1" })?.sinceSeq).toBe(0);
    expect(parseStreamRequest({ streamId: "st1", sessionId: "../x" })).toBeUndefined();
    expect(parseStreamRequest({ streamId: "st1", sessionId: "s_1", sinceSeq: -1 })).toBeUndefined();
  });
});

describe("navigationPolicy", () => {
  it("stays on our origin, sends web links to the browser and refuses the rest", () => {
    const go = (url: string) => navigationPolicy(url, ours.appOrigin);
    expect(go("http://127.0.0.1:7347/runs")).toBe("allow");
    expect(go("https://github.com/o/r/pull/1")).toBe("browser");
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "agentrail://runs/r_1", "x"])
      expect(go(url), url).toBe("deny");
    expect(navigationPolicy("http://127.0.0.1:7347/", undefined)).toBe("browser");
  });
});

it("only the local top-level workspace can use the Mac in remote mode", () => {
  const origins = { ...ours, appOrigin: "https://example.com", workspaceOrigin: ours.appOrigin };
  const kind = (url: string, topFrame = true) => pageKind({ url, topFrame }, origins);
  const workspace = origins.workspaceOrigin + "/workspace?session=s_1";
  expect(kind(workspace, false)).toBe("none");
  expect(kind(origins.workspaceOrigin + "/runs")).toBe("none");
  for (const name of ["repos.addRepoPath", "daemon.call", "daemon.stream", "repos.list"] as const) {
    expect(mayRequest(kind(workspace), name, "remote")).toBe(true);
    expect(mayRequest(kind(workspace), name, "hosted")).toBe(false);
    expect(mayRequest(kind(origins.appOrigin + "/workspace"), name, "remote")).toBe(false);
  }
});
