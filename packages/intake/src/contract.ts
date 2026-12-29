/**
 * Intake from push sources (ADR-0016): webhooks, Slack Socket Mode and the webhook relay. Owned by
 * the lead (docs/phase-2/plan.md, P2-00, revised in P2-00b and P2-00c). Don't change it in a task
 * branch; ask in your report.
 *
 * Every push delivery takes one path, whatever carried it:
 *
 *   transport (webhook route | relay client) → `InboundDelivery`, addressed to one source
 *     → `IntakeAdapter.verify` with that source's secrets → `VerifiedDelivery`
 *   Socket Mode client → `VerifiedDelivery` with `auth: "connection"` (it never takes the
 *     signature path)
 *     → `IntakeAdapter.parse` → `IntakeObservation`s, each carrying the verified source
 *     → the shared matcher: only the source the delivery was verified for, then its `filter`,
 *       `when`, admission and dedupe key; the requester resolved through `DirectoryView`
 *     → the durable admission (P2-04): the matcher's decision for each observation, the record
 *       and, for a match, the exact `WorkItemRequest`, is persisted under its delivery id before
 *       anything is published. Then `Coordinator.recordIntake` and `Coordinator.submitWorkItem`
 *       run, both idempotent by key, and the admission is marked complete. At startup every
 *       admission not yet complete is finished, with no provider retry, directory lookup or
 *       clock check, so a crash after the record never loses the work.
 *     → only then does the transport acknowledge (the HTTP answer, the relay ack, the Socket Mode
 *       ack), so a crash before it is recovered by the provider's or the relay's retry.
 *
 * Freshness (the provider's signed time, the event's maximum age) applies only to new decisions.
 * A signed redelivery of an event whose admission is already persisted finishes that admission,
 * however late it arrives; one that would make a new decision outside the window is `stale`.
 *
 * Every push source has verification credentials of its own. Two sources of one provider whose
 * secrets match are a configuration error, and intake refuses to start: one delivery would verify
 * for both, and the route alone would pick the source (ADR-0016).
 *
 * A relay loss (ADR-0017: a range of relay sequence numbers evicted before the coordinator pulled
 * it, or acknowledged before a cursor reset) is recorded through `recordIntake` too: `outcome: "rejected"`, `reason: "relay_lost"`,
 * `deliveryId: "<source id>:relay-lost:<from>-<through>"`, before the relay client moves past it.
 *
 * Adapters are pure: no I/O, no clock (the caller passes `now`), no secrets kept. Polling sources
 * (GitHub issues, cron, Linear's poller) produce the same observations without the delivery step.
 */
import type { Identity } from "@agentrail/contracts";

/** One inbound delivery, exactly as it arrived. Signatures cover the raw bytes, so keep them. */
export type InboundDelivery = {
  /** How it arrived. Socket Mode deliveries never take this path (`VerifiedDelivery`). */
  transport: "webhook" | "relay";
  /**
   * The configured source it was addressed to: the webhook route's `:sourceId`, or the source the
   * relay endpoint was registered for. Verification uses only this source's secrets.
   */
  sourceId: string;
  /**
   * When it arrived (ms since the epoch): at the coordinator for `webhook`; the relay's own
   * record for `relay`, which is informational (ADR-0017): freshness comes only from times the
   * provider signed.
   */
  receivedAt: number;
  /** Header names lowercased. */
  headers: Record<string, string>;
  body: Uint8Array;
};

/** One source's HMAC secrets, kept by the coordinator and passed per call. Several while rotating. */
export type SourceSecrets = { sourceId: string; secrets: string[] };

/**
 * A delivery whose origin is proved, bound to the source it was proved for. Built only by
 * `IntakeAdapter.verify` (`auth: "signature"`) and by the Slack Socket Mode client
 * (`auth: "connection"`, P2-26). The matcher refuses a `connection` delivery for a source not
 * configured for Socket Mode, and a `signature` one for a source that is.
 */
export type VerifiedDelivery = {
  sourceId: string;
  provider: string;
  auth: "signature" | "connection";
  transport: "webhook" | "relay" | "socket_mode";
  /**
   * The authenticated material that names this event at the provider, from which the dedupe key
   * is built: a provider event id inside the signed body (PagerDuty's `event.id`), or
   * `sha256:<hex>` of the signed body when the provider signs no id. Never an unsigned header.
   */
  eventKey: string;
  /** A time the signature covers, ms since the epoch: Slack's timestamp, Linear's body time. */
  signedAt?: number;
  /** When the provider says the event happened, from the signed body (PagerDuty's `occurred_at`). */
  occurredAt?: number;
  receivedAt: number;
  headers: Record<string, string>;
  body: Uint8Array;
};

export type VerifyResult =
  | { ok: true; delivery: VerifiedDelivery }
  | {
      ok: false;
      code:
        | "missing_signature"
        | "bad_signature"
        /**
         * A signed time outside the provider's window, or an event older than its maximum age,
         * for a delivery that would make a new decision. A redelivery of an admission already
         * persisted is never stale.
         */
        | "stale"
        /** An unsigned header that contradicts the signed body (Sentry's resource header). */
        | "inconsistent"
        /** The adapter can't verify this transport or delivery kind. */
        | "unsupported";
      message: string;
    };

/** A person or app on the source's side, before the directory resolves it. */
export type ExternalActor = {
  /** Set when the source names a person the directory can bind (ADR-0015 identity kinds). */
  identity?: Identity;
  /** The source's own id for the actor, when `identity` can't express it. */
  externalId?: string;
  displayName?: string;
  /** A bot or integration, such as Sentry itself or another Linear app. */
  bot?: boolean;
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One thing that happened at a source, ready for matching. */
export type IntakeObservation = {
  /** The source the delivery was verified for, and how. The matcher considers no other source. */
  source: { id: string; provider: string; auth: "signature" | "connection" | "poll" };
  /**
   * The source type, a dotted name the factory's intake `type` matches: for example
   * `sentry.issue_alert`, `pagerduty.incident_triggered`, `linear.issue_assigned`,
   * `slack.command`. Taken from the signed body, never from an unsigned header.
   */
  type: string;
  /**
   * `<source id>:<event key>` (`VerifiedDelivery.eventKey`), plus `:<n>` when one delivery yields
   * several observations. So a redelivery of the same event to the same source is recognised,
   * and the same bytes addressed to another source never are.
   */
  deliveryId: string;
  /** The source's id for the subject: the Sentry issue, the PagerDuty incident, the Linear issue. */
  externalId: string;
  title: string;
  body?: string;
  url?: string;
  /**
   * Who caused it. Alert sources (Sentry, PagerDuty) have no person: the requester becomes the
   * source's system principal, as §5.6 says alerts act as the team bot.
   */
  actor?: ExternalActor;
  /** "owner/name", when the source names a repository or its configuration maps one. */
  repo?: string;
  labels?: string[];
  /** What a source's `filter` and `when` read, under `event.*` in CEL. Source-specific. */
  fields: Record<string, Json>;
  /** When it happened at the source (RFC 3339), when the source says. */
  occurredAt?: string;
};

/** An immediate answer some sources need before anything is matched. */
export type AdapterReply = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

export type ParseResult =
  | { ok: true; observations: IntakeObservation[]; reply?: AdapterReply }
  | { ok: false; code: "malformed" | "unsupported_event"; message: string };

/**
 * One provider's push intake. Verify first, then parse; never parse an unverified delivery.
 * Every verifying comparison is constant-time. ADR-0016 has each provider's signature, signed
 * time, maximum age and event key.
 */
export interface IntakeAdapter {
  /** The provider, such as `sentry`, `pagerduty`, `linear`, `slack`. */
  readonly provider: string;
  /** The source types it produces. */
  readonly types: readonly string[];
  /** Checks the signature with `secrets`, which must be for `delivery.sourceId`. */
  verify(delivery: InboundDelivery, secrets: SourceSecrets, now: number): VerifyResult;
  /**
   * Zero or more observations. An event the factory doesn't act on (a Sentry issue resolved) is
   * `ok` with none. `reply` carries a synchronous answer: Slack's URL verification challenge, a
   * slash command's acknowledgement.
   */
  parse(delivery: VerifiedDelivery): ParseResult;
}
