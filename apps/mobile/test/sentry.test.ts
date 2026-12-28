import { describe, expect, it } from "vitest";
import { scrubBreadcrumb, scrubSpan, sentryOptions } from "../src/monitoring/options.ts";

const settings = {
  dsn: "https://test_token_public@o1.ingest.us.sentry.io/2",
  environment: "production",
  serverOrigin: "https://factory.example.com",
};

describe("mobile error reporting", () => {
  it("records replays only around errors and samples a tenth of production traces", () => {
    const production = sentryOptions(settings);
    expect(production.replaysSessionSampleRate).toBe(0);
    expect(production.replaysOnErrorSampleRate).toBe(1);
    expect(production.tracesSampleRate).toBe(0.1);
    expect(sentryOptions({ ...settings, environment: "preview" }).tracesSampleRate).toBe(1);
    expect(production.sendDefaultPii).toBe(false);
  });

  it("sends trace headers only to the configured server", () => {
    expect(sentryOptions(settings).tracePropagationTargets).toEqual([
      "https://factory.example.com/",
    ]);
    // An empty prefix would match every host, paired desktops included.
    expect(sentryOptions({ ...settings, serverOrigin: "" }).tracePropagationTargets).toEqual([]);
  });

  it("keeps component names but no labels from touches", () => {
    const crumb = scrubBreadcrumb({
      category: "touch",
      message: "Touch event within element: Private run title",
      data: {
        path: [
          { label: "Private run title" },
          { name: "RunRow", label: "Private" },
          { name: "List" },
        ],
      },
    });
    expect(crumb.message).toBe("Touch in RunRow");
    expect(crumb.data).toEqual({ path: [{ name: "RunRow" }, { name: "List" }] });
    const repeated = scrubBreadcrumb({
      category: "ui.multiClick",
      message: "Private",
      data: { clickCount: 3, label: "Private" },
    });
    expect(JSON.stringify(repeated)).not.toContain("Private");
  });

  it("drops query strings and fragments from requests", () => {
    const url = "https://factory.example.com/api/runs?search=private#private";
    const crumb = scrubBreadcrumb({
      category: "xhr",
      data: { url, method: "GET", status_code: 500 },
    });
    expect(crumb.data).toEqual({
      url: "https://factory.example.com/api/runs",
      method: "GET",
      status_code: 500,
    });
    const span = scrubSpan({
      span_id: "a",
      trace_id: "b",
      start_timestamp: 1,
      description: `GET ${url}`,
      data: { "http.url": url, "http.query": "?search=private", "url.fragment": "#private" },
    });
    expect(JSON.stringify(span)).not.toContain("private");
    expect(span.description).toBe("GET https://factory.example.com/api/runs");
  });
});
