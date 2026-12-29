import { allowedOutboundUrl } from "@agentrail/net/outbound";
import { createOutboundTransport } from "@agentrail/net/outbound-transport";
import { object, string } from "../push/signature.ts";
import { isJiraId, type JiraBinding, jiraId, jiraOrigin } from "./auth.ts";

const markerProperty = "agentrail.transition";

type TransitionBody = {
  transition: { id: string };
  properties: { key: string; value: string }[];
};

export type JiraRelayRequest = {
  binding: Readonly<JiraBinding>;
  path: string;
  method: "GET" | "POST";
  redirect: "error";
  headers: Record<string, string>;
  body?: TransitionBody;
};

export type JiraTransport =
  | {
      kind: "direct";
      authorization: (
        request: { url: string; method: "GET" | "POST" },
        signal?: AbortSignal,
      ) => string | Promise<string>;
      lookup?: NonNullable<Parameters<typeof createOutboundTransport>[0]>["lookup"];
    }
  | {
      kind: "byo_worker_relay";
      /** The enrolled worker owns the credential and must enforce this binding and redirect policy. */
      send: (request: JiraRelayRequest, signal: AbortSignal) => Promise<Response>;
    };

export type JiraIssue = {
  issueId: string;
  updatedAt: number;
  statusId: string;
  title: string;
  url: string;
  labels: string[];
  marker?: string;
};

export class JiraScopeError extends Error {}
export class JiraHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Unexpected Jira response (${status})`);
    this.status = status;
  }
}

export function createJiraClient(config: JiraBinding, transport: JiraTransport) {
  const origin = jiraOrigin(config);
  if (transport.kind === "direct" && !allowedOutboundUrl(origin))
    throw Error("Jira outbound destination refused");
  const binding = Object.freeze({ ...config, origin: origin.origin });
  const direct =
    transport.kind === "direct"
      ? createOutboundTransport({ ...(transport.lookup && { lookup: transport.lookup }) })
      : undefined;

  function issuePath(issueId: string) {
    if (!isJiraId(issueId)) throw Error("Invalid Jira issue ID");
    return `/rest/api/3/issue/${issueId}`;
  }

  async function send(
    path: string,
    signal?: AbortSignal,
    write?: { transitionId: string; marker: string },
  ) {
    const target = new URL(path, origin);
    if (target.origin !== origin.origin || target.hash)
      throw Error("Jira request escaped its origin");
    const timeout = AbortSignal.timeout(15_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadline.throwIfAborted();
    const method = write ? "POST" : "GET";
    const headers = { accept: "application/json" };
    const body = write && {
      transition: { id: write.transitionId },
      properties: [{ key: markerProperty, value: write.marker }],
    };
    if (write)
      Object.assign(headers, {
        "content-type": "application/json",
        "x-atlassian-webhook-trace": write.marker,
      });
    let response: Response;
    if (transport.kind === "byo_worker_relay") {
      response = await transport.send(
        { binding, path, method, redirect: "error", headers, ...(body && { body }) },
        deadline,
      );
    } else {
      if (!direct) throw Error("Missing Jira outbound transport");
      const authorization = await transport.authorization({ url: target.href, method }, deadline);
      if (!authorization) throw Error("Missing Jira outbound credentials");
      response = await direct(target, {
        method,
        headers: { ...headers, authorization },
        redirect: "error",
        signal: deadline,
        ...(body && { body: JSON.stringify(body) }),
      });
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw Error("Jira outbound redirect refused");
    }
    if (response.status !== (write ? 204 : 200)) {
      await response.body?.cancel();
      throw new JiraHttpError(response.status);
    }
    return response;
  }

  return {
    async readIssue(issueId: string, signal?: AbortSignal): Promise<JiraIssue> {
      const path = `${issuePath(issueId)}?fields=project,status,summary,updated,labels&properties=${markerProperty}`;
      const data = object(await (await send(path, signal)).json());
      const fields = object(data?.fields);
      if (jiraId(data?.id) !== issueId || jiraId(object(fields?.project)?.id) !== binding.projectId)
        throw new JiraScopeError("Canonical Jira issue is outside the binding");
      const statusId = jiraId(object(fields?.status)?.id);
      const title = string(fields?.summary);
      const key = string(data?.key);
      const updatedAt = Date.parse(string(fields?.updated) ?? "");
      const labels = fields?.labels;
      if (
        !statusId ||
        !title ||
        !key ||
        !/^[a-zA-Z][a-zA-Z0-9_]*-\d+$/.test(key) ||
        !Number.isFinite(updatedAt) ||
        !Array.isArray(labels) ||
        !labels.every((label) => typeof label === "string")
      )
        throw Error("Invalid canonical Jira issue");
      const marker = string(object(data?.properties)?.[markerProperty]);
      return {
        issueId,
        statusId,
        title,
        updatedAt,
        labels: [...labels],
        url: new URL(`/browse/${key}`, origin).href,
        ...(marker && { marker }),
      };
    },

    async permits(
      issueId: string,
      transitionId: string,
      targetStatusId: string,
      signal?: AbortSignal,
    ) {
      const body = object(await (await send(`${issuePath(issueId)}/transitions`, signal)).json());
      if (!Array.isArray(body?.transitions)) throw Error("Invalid Jira transitions");
      return body.transitions.some((entry) => {
        const transition = object(entry);
        return (
          jiraId(transition?.id) === transitionId &&
          jiraId(object(transition?.to)?.id) === targetStatusId &&
          transition?.isAvailable !== false &&
          transition?.isGlobal !== true
        );
      });
    },

    async apply(issueId: string, transitionId: string, marker: string, signal?: AbortSignal) {
      await send(`${issuePath(issueId)}/transitions`, signal, { transitionId, marker });
    },
  };
}
