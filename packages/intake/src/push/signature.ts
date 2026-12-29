import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  InboundDelivery,
  IntakeAdapter,
  IntakeObservation,
  ParseResult,
  SourceSecrets,
  VerifiedDelivery,
  VerifyResult,
} from "../contract.ts";

export type Payload = Record<string, unknown>;
type Timing = { signedAt?: number; occurredAt?: number };
type EventProof = Timing & { eventKey?: string; resource?: string };
type Verified = Extract<VerifyResult, { ok: true }>;
type Refusal = Extract<VerifyResult, { ok: false }>;
export type AuthenticationResult = Verified | (Refusal & { authenticated?: true });
const utf8 = new TextDecoder("utf-8", { fatal: true });
export const DAY_MS = 86_400_000;

export function object(value: unknown): Payload | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Payload;
}

export function string(value: unknown): string | undefined {
  if (typeof value === "string" && value.length) return value;
}

export function textBody(bytes: Uint8Array): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

export function jsonObject(text: string): Payload | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function jsonBody(bytes: Uint8Array): Payload | undefined {
  const text = textBody(bytes);
  return text === undefined ? undefined : jsonObject(text);
}

export function date(value: unknown): number | undefined {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  )
    return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function epochSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || value <= 0) return undefined;
  const ms = Math.round(value * 1000);
  return Number.isFinite(ms) && ms <= 8.64e15 ? ms : undefined;
}

export function digest(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function refuse(code: Refusal["code"], message: string): Refusal {
  return { ok: false, code, message };
}

export const malformed = (message: string): ParseResult => ({
  ok: false,
  code: "malformed",
  message,
});
export const ignored = (): ParseResult => ({ ok: true, observations: [] });

export function observe(
  verified: VerifiedDelivery,
  details: Omit<IntakeObservation, "source" | "deliveryId" | "occurredAt">,
): IntakeObservation {
  const { sourceId, provider, auth, eventKey, occurredAt } = verified;
  // Keep the full event key on VerifiedDelivery. The ledger Id is capped at 128 characters.
  const fits =
    /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(eventKey) && sourceId.length + eventKey.length + 1 <= 128;
  const id = fits ? eventKey : `.${digest(eventKey).slice(7, 133 - sourceId.length)}`;
  return {
    ...details,
    source: { id: sourceId, provider, auth },
    deliveryId: `${sourceId}:${id}`,
    ...(occurredAt === undefined ? {} : { occurredAt: new Date(occurredAt).toISOString() }),
  };
}

type AdapterOptions = {
  provider: string;
  types: readonly string[];
  signatureHeader: string;
  mode?: "slack" | "pagerduty";
  signaturePrefix?: string;
  maxBodyBytes?: number;
  relay?: boolean;
  signedWindowMs?: number;
  maxAgeMs?: number;
  decode?: (bytes: Uint8Array) => Payload | undefined;
  eventHeader?: string;
  inspect(body: Payload): EventProof | Refusal;
  parse(body: Payload, delivery: VerifiedDelivery): ParseResult;
};

export type PushAdapter = Omit<IntakeAdapter, "verify"> & {
  verify(delivery: InboundDelivery, secrets: SourceSecrets, now: number): VerifyResult;
  authenticate(delivery: InboundDelivery, secrets: SourceSecrets): AuthenticationResult;
  readonly defaultMaxAgeMs?: number;
  readonly signedWindowMs?: number;
  freshness(delivery: VerifiedDelivery, now: number, maxAgeMs?: number): Refusal | undefined;
};

export function signedAdapter(options: AdapterOptions): PushAdapter {
  const decode = options.decode ?? jsonBody;
  function authenticate(inbound: InboundDelivery, source: SourceSecrets): AuthenticationResult {
    if (inbound.sourceId !== source.sourceId || (inbound.transport === "relay" && !options.relay))
      return refuse(
        "unsupported",
        "Delivery or signing secrets are for a different source or transport",
      );
    const header = inbound.headers[options.signatureHeader];
    if (!header) return refuse("missing_signature", "Missing provider signature");
    if (options.maxBodyBytes !== undefined && inbound.body.byteLength > options.maxBodyBytes)
      return refuse("unsupported", "Provider payload is too large");
    const timestamp = inbound.headers["x-slack-request-timestamp"];
    if (options.mode === "slack" && !timestamp)
      return refuse("missing_signature", "Missing Slack signature timestamp");

    const candidates = (options.mode === "pagerduty" ? header.split(",") : [header])
      .map((part) => part.trim())
      .flatMap((part) => {
        const prefix =
          options.signaturePrefix ??
          (options.mode === "pagerduty" ? "v1=" : options.mode === "slack" ? "v0=" : "");
        const hex = part.startsWith(prefix) ? part.slice(prefix.length) : "";
        return /^[0-9a-f]{64}$/i.test(hex) ? [Buffer.from(hex, "hex")] : [];
      });

    // Snapshot what was authenticated so a caller reusing its buffer cannot change parse input.
    const body = new Uint8Array(inbound.body);
    let valid = false;
    for (const secret of source.secrets) {
      if (secret.length === 0) continue;
      const hmac = createHmac("sha256", secret);
      if (options.mode === "slack") hmac.update(`v0:${timestamp}:`);
      const expected = hmac.update(body).digest();
      for (const candidate of candidates) valid = timingSafeEqual(expected, candidate) || valid;
    }
    if (!valid) return refuse("bad_signature", "Provider signature did not match");

    const payload = decode(body);
    if (!payload)
      return {
        ...refuse("unsupported", "Signed payload has an unsupported format"),
        authenticated: true,
      };
    const proof = options.inspect(payload);
    if ("code" in proof) return { ...proof, authenticated: true };
    const { eventKey, occurredAt, resource } = proof;
    const signedAt =
      options.mode === "slack" && timestamp && /^\d+$/.test(timestamp)
        ? epochSeconds(Number(timestamp))
        : proof.signedAt;
    const eventHeader =
      options.eventHeader ?? (options.provider === "sentry" ? "sentry-hook-resource" : undefined);
    const claimed = eventHeader === undefined ? undefined : inbound.headers[eventHeader];
    if (resource !== undefined && claimed !== undefined && claimed !== resource)
      return {
        ...refuse("inconsistent", "Provider event header disagrees with the signed payload"),
        authenticated: true,
      };

    return {
      ok: true,
      delivery: {
        ...inbound,
        body,
        headers: { ...inbound.headers },
        provider: options.provider,
        auth: "signature",
        eventKey: eventKey ?? digest(body),
        ...(signedAt === undefined ? {} : { signedAt }),
        ...(occurredAt === undefined ? {} : { occurredAt }),
      },
    } satisfies Verified;
  }

  function freshness(
    delivery: VerifiedDelivery,
    now: number,
    maxAgeMs = options.maxAgeMs,
  ): Refusal | undefined {
    const { signedAt, occurredAt } = delivery;
    if (
      options.signedWindowMs !== undefined &&
      (signedAt === undefined ||
        !Number.isFinite(now) ||
        Math.abs(now - signedAt) > options.signedWindowMs)
    )
      return refuse("stale", "Signed timestamp is outside the provider window");
    const eventTime = occurredAt ?? signedAt;
    if (
      eventTime !== undefined &&
      maxAgeMs !== undefined &&
      (!Number.isFinite(now) || now - eventTime > maxAgeMs)
    )
      return refuse("stale", "Signed event is older than the source maximum age");
  }

  return {
    provider: options.provider,
    types: options.types,
    ...(options.maxAgeMs !== undefined && { defaultMaxAgeMs: options.maxAgeMs }),
    ...(options.signedWindowMs !== undefined && { signedWindowMs: options.signedWindowMs }),
    authenticate,
    freshness,
    verify(delivery, secrets, now) {
      const verified = authenticate(delivery, secrets);
      return verified.ok ? (freshness(verified.delivery, now) ?? verified) : verified;
    },
    parse(delivery) {
      const webhook =
        delivery.auth === "signature" &&
        (delivery.transport === "webhook" || (options.relay && delivery.transport === "relay"));
      const socket =
        options.mode === "slack" &&
        delivery.auth === "connection" &&
        delivery.transport === "socket_mode";
      if (delivery.provider !== options.provider || !(webhook || socket))
        return {
          ok: false,
          code: "unsupported_event",
          message: "Delivery is for a different provider or transport",
        };
      // Socket Mode provides the extracted JSON payload after authenticating its connection.
      const payload = socket ? jsonBody(delivery.body) : decode(delivery.body);
      return payload ? options.parse(payload, delivery) : malformed("Invalid provider payload");
    },
  };
}
