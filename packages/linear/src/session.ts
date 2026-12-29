import {
  type ExternalActor,
  type IntakeAdapter,
  type IntakeObservation,
  linearAdapter,
  type ParseResult,
  type VerifiedDelivery,
} from "@agentrail/intake";
import { type JsonObject, object, text, uuid } from "./client.ts";

export type LinearInstallation = { organizationId: string; appUserId: string };
export const LINEAR_SESSION_CREATED = "linear.agent_session_created";
export const LINEAR_SESSION_PROMPTED = "linear.agent_session_prompted";

export function timestamp(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

export function requester(
  actor: JsonObject | undefined,
  installation: LinearInstallation,
  fallbackId?: unknown,
): ExternalActor | undefined {
  const id = uuid(actor?.id ?? fallbackId);
  if (!id) return;
  const bot =
    id === installation.appUserId ||
    actor?.app === true ||
    (actor?.type !== undefined && actor.type !== "user");
  const organization = uuid(installation.organizationId);
  const name = text(actor?.name);
  return {
    externalId: id,
    bot,
    ...(!bot && organization ? { identity: { kind: "linear", organization, user: id } } : {}),
    ...(name ? { displayName: name } : {}),
  };
}

type SessionEvent = {
  source: IntakeObservation["source"];
  session: JsonObject;
  actor: ExternalActor | undefined;
  occurredAt: number;
  activityId?: string;
  body: string | undefined;
};

export function sessionObservation(event: SessionEvent): IntakeObservation | undefined {
  const { source, session, actor, occurredAt, activityId, body } = event;
  const id = uuid(session.id);
  if (!id) return;
  const appUserId = uuid(session.appUserId ?? object(session.appUser)?.id);
  const issue = object(session.issue);
  const issueId = uuid(issue?.id ?? session.issueId);
  const team = uuid(issue?.teamId ?? object(issue?.team)?.id);
  const url = text(session.url) ?? text(issue?.url);
  const key = activityId ? `prompt:${activityId}` : `session:${id}`;
  return {
    source,
    type: activityId ? LINEAR_SESSION_PROMPTED : LINEAR_SESSION_CREATED,
    deliveryId: `${source.id}:${key}`,
    externalId: id,
    title: text(issue?.title) ?? text(session.summary) ?? "Linear agent session",
    ...(body === undefined ? {} : { body }),
    ...(actor ? { actor } : {}),
    ...(url ? { url } : {}),
    fields: {
      action: activityId ? "prompted" : "created",
      sessionId: id,
      ...(activityId ? { activityId } : {}),
      ...(issueId ? { issueId } : {}),
      ...(team ? { team } : {}),
      ...(appUserId ? { assignee: appUserId } : {}),
    },
    occurredAt: new Date(occurredAt).toISOString(),
  };
}

export function sessionBody(session: JsonObject) {
  const description = text(object(session.issue)?.description);
  const comment = text(object(session.sourceComment)?.body ?? object(session.comment)?.body);
  return description && comment ? `${description}\n\n${comment}` : (comment ?? description);
}

const ignored = (): ParseResult => ({ ok: true, observations: [] });
const malformed = (message: string): ParseResult => ({ ok: false, code: "malformed", message });
const decoder = new TextDecoder("utf-8", { fatal: true });

function bodyOf(delivery: VerifiedDelivery): JsonObject | undefined {
  try {
    return object(JSON.parse(decoder.decode(delivery.body)));
  } catch {
    return undefined;
  }
}

export type LinearClockSkew = {
  code: "linear_clock_skew";
  sourceId: string;
  /** Signed webhook time minus local time, in milliseconds. */
  skewMs: number;
  toleranceMs: number;
};

export type LinearSessionAdapterOptions = LinearInstallation & {
  onClockSkew?: (diagnostic: LinearClockSkew) => void;
};

const CLOCK_SKEW_WARNING_MS = 5 * 60_000;
const SIGNATURE_TOLERANCE_MS = 60_000;

/** Extends P2-04's signed Linear transport for one installed app and both session events. */
export function createLinearSessionAdapter(installation: LinearSessionAdapterOptions) {
  if (!uuid(installation.organizationId) || !uuid(installation.appUserId))
    throw Error("Linear installation requires workspace and app user UUIDs");

  function parse(delivery: VerifiedDelivery): ParseResult {
    if (
      delivery.provider !== "linear" ||
      delivery.auth !== "signature" ||
      delivery.transport !== "webhook"
    )
      return { ok: false, code: "unsupported_event", message: "Expected a signed Linear webhook" };
    const payload = bodyOf(delivery);
    if (!payload) return malformed("Invalid Linear session payload");
    const { type, action } = payload;
    if (type !== "AgentSessionEvent" || (action !== "created" && action !== "prompted"))
      return ignored();
    const session = object(payload.agentSession);
    if (
      payload.organizationId !== installation.organizationId ||
      payload.appUserId !== installation.appUserId ||
      session?.organizationId !== installation.organizationId ||
      session?.appUserId !== installation.appUserId
    )
      return {
        ok: false,
        code: "unsupported_event",
        message: "Linear session is for a different installation",
      };
    const source = { id: delivery.sourceId, provider: "linear", auth: "signature" } as const;
    if (action === "created") {
      const occurredAt = timestamp(session.createdAt);
      if (occurredAt === undefined) return malformed("Invalid Linear session creation time");
      const observation = sessionObservation({
        source,
        session,
        occurredAt,
        actor: requester(object(session.creator), installation, session.creatorId),
        body: text(payload.promptContext) ?? sessionBody(session),
      });
      return observation
        ? { ok: true, observations: [observation] }
        : malformed("Invalid Linear session ID");
    }
    const activity = object(payload.agentActivity);
    const content = object(activity?.content);
    const activityId = uuid(activity?.id);
    const occurredAt = timestamp(activity?.createdAt);
    if (
      !activity ||
      !activityId ||
      occurredAt === undefined ||
      activity.agentSessionId !== session.id
    )
      return malformed("Invalid Linear prompt activity");
    if (activity.signal === "stop" || content?.type !== "prompt") return ignored();
    const body = text(content.body);
    if (!body) return malformed("Linear prompt has no body");
    const observation = sessionObservation({
      source,
      session,
      occurredAt,
      activityId,
      actor: requester(object(activity.user), installation, activity.userId),
      body,
    });
    return observation
      ? { ok: true, observations: [observation] }
      : malformed("Invalid Linear session ID");
  }

  const adapter: IntakeAdapter &
    Pick<typeof linearAdapter, "authenticate" | "freshness" | "signedWindowMs"> = {
    provider: "linear",
    types: [LINEAR_SESSION_CREATED, LINEAR_SESSION_PROMPTED],
    // The intake keeps completed admissions without a maximum age for a span based on this window.
    ...(linearAdapter.signedWindowMs !== undefined && {
      signedWindowMs: linearAdapter.signedWindowMs,
    }),
    authenticate(delivery, secrets) {
      const verified = linearAdapter.authenticate(delivery, secrets);
      if (!verified.ok) return verified;
      const parsed = parse(verified.delivery);
      if (!parsed.ok)
        return {
          ok: false,
          code: "unsupported",
          message: parsed.message,
          authenticated: true,
        };
      const event = parsed.observations[0];
      return event
        ? {
            ok: true,
            delivery: {
              ...verified.delivery,
              eventKey: event.deliveryId.slice(delivery.sourceId.length + 1),
              occurredAt: Date.parse(event.occurredAt ?? ""),
            },
          }
        : verified;
    },
    freshness(delivery, now, maxAgeMs) {
      const refusal = linearAdapter.freshness(delivery, now, maxAgeMs);
      if (!refusal || delivery.signedAt === undefined || !Number.isFinite(now)) return refusal;
      const skewMs = delivery.signedAt - now;
      if (Math.abs(skewMs) <= CLOCK_SKEW_WARNING_MS) return refusal;
      installation.onClockSkew?.({
        code: "linear_clock_skew",
        sourceId: delivery.sourceId,
        skewMs,
        toleranceMs: SIGNATURE_TOLERANCE_MS,
      });
      return {
        ...refusal,
        message: `Linear webhook clock skew ${skewMs} ms exceeds the ${SIGNATURE_TOLERANCE_MS} ms signature window`,
      };
    },
    verify(delivery, secrets, now) {
      const verified = adapter.authenticate(delivery, secrets);
      return verified.ok ? (adapter.freshness(verified.delivery, now) ?? verified) : verified;
    },
    parse,
  };
  return adapter;
}
