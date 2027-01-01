import { setTimeout as delay } from "node:timers/promises";
import { MAX_TIMER_MS } from "@agentrail/gates";
import type { ValidateFunction } from "ajv";
import type { PreviewSource } from "./preview.ts";

export interface AgentrailAccess {
  preview?: PreviewSource;
  /** Explicit opt-in for an injected, local Customer API fixture only. */
  loopbackFixture?: true;
  apiKey: string | undefined;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  pollMs?: number;
  /** Durable launch records for coordinators with a state directory. */
  launchDir?: string;
}

// Only our fixed messages can cross into gate events. Vendor bodies and network errors
// may contain credentials, prompts, or product data.
export class SimulationError extends Error {}

const errors: Record<number, string> = {
  401: "Check the Agentrail workspace key.",
  402: "The Agentrail workspace has exhausted its execution allowance.",
  403: "Check the Agentrail key permissions and workspace allowance.",
  404: "Check that the configured resource exists in this workspace.",
  409: "Check Brand Vault setup, workflow readiness and launch parameters.",
  422: "No runnable scenario. Check the workflow and model.",
  429: "Agentrail rate limit reached.",
};

export function pollingBudgetMs(timeoutMs: number) {
  const budget = Math.min(timeoutMs, MAX_TIMER_MS);
  return Math.max(1, budget - Math.min(1000, Math.floor(budget / 10)));
}

export function retryDelayMs(header: string | null, now = Date.now()) {
  const value = header?.trim();
  if (!value) return 5000;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_TIMER_MS);
  // HTTP dates include a time. Date.parse also accepts invalid delays like "-1" as dates.
  const date = value.includes(":") ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.min(MAX_TIMER_MS, Math.max(0, date - now)) : 5000;
}

export function customerApi(
  access: AgentrailAccess,
  signal: AbortSignal,
  checkPreview?: () => void,
) {
  const wait = (ms = access.pollMs ?? 3000) => delay(ms, undefined, { signal });
  async function request<T>(
    path: string,
    validate: ValidateFunction<T>,
    body?: object,
    key?: string,
  ): Promise<T> {
    const url = new URL(`https://api.agentrail.co/v1/${path}`);
    const init: RequestInit = {
      signal,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${access.apiKey}`,
        ...(body && { "Content-Type": "application/json" }),
        ...(key && { "Idempotency-Key": key }),
      },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    };
    for (let retries = 0; ; retries++) {
      signal.throwIfAborted();
      checkPreview?.();
      const response = await (access.fetch ?? fetch)(url, init);
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429 && retries < 2) {
          await wait(retryDelayMs(response.headers.get("retry-after")));
          continue;
        }
        throw new SimulationError(
          `Agentrail HTTP ${response.status}. ${errors[response.status] ?? "The request could not be completed."}`,
        );
      }
      const result: unknown = await response.json();
      if (!validate(result)) throw new SimulationError("Agentrail returned an invalid response.");
      return result;
    }
  }
  return { request, wait };
}
export type CustomerApi = ReturnType<typeof customerApi>;
