import { expect, it } from "vitest";
import { scrubSpan, sentryConfig } from "../src/hosted/sentry.ts";

const dsn = "https://test_token_public@o1.ingest.us.sentry.io/2";

it("samples a tenth of production traces and collects no request or identity data", () => {
  const production = sentryConfig({ dsn, environment: "production", release: "abc123" });
  expect(production.tracesSampleRate).toBe(0.1);
  expect(production.release).toBe("abc123");
  expect(sentryConfig({ dsn, environment: "preview" }).tracesSampleRate).toBe(1);
  const { frameContextLines: _, ...collected } = production.dataCollection;
  expect(JSON.stringify(collected)).not.toContain("true");
  expect(production.dataCollection.httpBodies).toEqual([]);
});

it("drops page text and route parameters from spans", () => {
  const vital = scrubSpan({
    name: 'main > button.sf-tab[aria-label="Private > run"]',
    attributes: {
      "sentry.op": "ui.interaction.click",
      "browser.web_vital.lcp.element": 'h1.sf-title[title="Private"] > span',
      "url.path.parameter.runId": "private",
    },
  });
  expect(JSON.stringify(vital)).not.toMatch(/private/i);
  expect(vital.name).toBe("main > button.sf-tab");
  const page = { name: "/runs/$runId", attributes: { "sentry.op": "navigation" } };
  expect(scrubSpan(page)).toEqual(page);
});
