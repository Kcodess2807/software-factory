import { createOutboundTransport } from "@agentrail/net/outbound-transport";
import type { ForgeBinding, ForgeChange } from "../contract.ts";
import { array, bind, ForgeHttpError, type JsonObject, object, str } from "../http.ts";

export type AzureDevOpsScope = {
  /** Configured organization (Services) or collection (Server) URL segment. */
  organization: string;
  organizationId: string;
  projectId: string;
  /** Server virtual directory, for example "/tfs". */
  serverPath?: string;
  apiVersion?: "7.1" | "7.0";
};

type Credential = (signal?: AbortSignal) => string | Promise<string>;

export type AzureDevOpsRelay = {
  /** HTTPS endpoint for an enrolled worker connection. It owns and scopes upstream credentials. */
  endpoint: string;
  connectionId: string;
  credential: Credential;
};

/**
 * Execute completion under a durable, provider-enforced fence for both refs and this PR's
 * completion settings. The fence must remain in effect across an ambiguous reply until the
 * provider settles the operation, including across restarts.
 */
export type AzureDevOpsMergeFence = (
  change: ForgeChange,
  complete: () => Promise<ForgeChange>,
  signal?: AbortSignal,
) => Promise<ForgeChange>;

export type AzureDevOpsConnection = {
  binding: ForgeBinding;
  scope: AzureDevOpsScope;
  /** Attests that the protected target resets all reviewer votes when the source changes. */
  reviewVotesReset?: (change: ForgeChange, signal?: AbortSignal) => Promise<boolean>;
  mergeFence?: AzureDevOpsMergeFence;
  requiredStatuses?: readonly { genre: string; name: string; publisherId: string }[];
} & (
  | { relay: AzureDevOpsRelay; credential?: never; auth?: never; fetch?: never }
  | {
      relay?: never;
      credential: Credential;
      auth?: "pat" | "bearer";
      /** Replaces the outbound transport, as `ForgeConnection.fetch` does. */
      fetch?: (url: URL, init: RequestInit) => Promise<Response>;
    }
);

export function azureId(value: unknown): string {
  const id = str(value).toLowerCase();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
    throw Error("Invalid Azure DevOps ID");
  return id;
}

export function azureHttp(
  options: AzureDevOpsConnection,
  transportOptions?: Parameters<typeof createOutboundTransport>[0],
) {
  const binding = bind({ ...options.binding, repoId: azureId(options.binding.repoId) });
  const { organization, serverPath = "", apiVersion = "7.1" } = options.scope;
  if (
    !/^[a-z0-9_-][a-z0-9_.-]*$/i.test(organization) ||
    !/^(?:\/[a-z0-9_-]+)*$/i.test(serverPath) ||
    !["7.0", "7.1"].includes(apiVersion)
  )
    throw Error("Invalid Azure DevOps collection");
  const scope = Object.freeze({
    organizationId: azureId(options.scope.organizationId),
    projectId: azureId(options.scope.projectId),
    organization,
    serverPath,
    apiVersion,
  });
  const root = new URL(`${serverPath}/${organization}/`, binding.origin);
  const relay = options.relay && { ...options.relay, endpoint: new URL(options.relay.endpoint) };
  if (relay) str(relay.connectionId);
  const send = options.fetch ?? createOutboundTransport(transportOptions);

  async function request(
    path: string,
    signal?: AbortSignal,
    query: Record<string, string | number> = {},
    method = "GET",
    body?: JsonObject,
  ) {
    const upstream = new URL(path, root);
    if (
      upstream.origin !== root.origin ||
      !upstream.pathname.startsWith(root.pathname) ||
      upstream.hash
    )
      throw Error("Azure DevOps request escaped its collection");
    upstream.searchParams.set("api-version", apiVersion);
    for (const [key, value] of Object.entries(query)) upstream.searchParams.set(key, String(value));
    const token = str(await (relay?.credential ?? options.credential)?.(signal));
    const payload = relay
      ? {
          connectionId: relay.connectionId,
          method,
          path: upstream.pathname + upstream.search,
          organizationId: scope.organizationId,
          projectId: scope.projectId,
          repositoryId: binding.repoId,
          ...(body && { body }),
        }
      : body;
    const url = relay?.endpoint ?? upstream;
    const authorization =
      relay || options.auth === "bearer"
        ? `Bearer ${token}`
        : `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
    const response = await send(url, {
      method: relay ? "POST" : method,
      redirect: "error",
      ...(signal && { signal }),
      headers: {
        accept: "application/json",
        authorization,
        ...(payload && { "content-type": "application/json" }),
      },
      ...(payload && { body: JSON.stringify(payload) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ForgeHttpError(response.status);
    }
    return {
      body: (await response.json()) as unknown,
      continuation: response.headers.get("x-ms-continuationtoken") ?? undefined,
    };
  }
  const data = async (...args: Parameters<typeof request>) => object((await request(...args)).body);
  async function page(...args: Parameters<typeof request>) {
    const result = await request(...args);
    return {
      items: array(Array.isArray(result.body) ? result.body : object(result.body).value).map(
        object,
      ),
      continuation: result.continuation,
    };
  }
  async function pages(
    path: string,
    signal?: AbortSignal,
    query: Record<string, string | number> = {},
  ) {
    const seen = new Set<string>();
    const all: JsonObject[] = [];
    let continuation: string | undefined;
    do {
      const result = await page(path, signal, {
        ...query,
        ...(continuation && { continuationToken: continuation }),
      });
      all.push(...result.items);
      continuation = result.continuation;
      if (continuation) {
        if (seen.has(continuation) || seen.size >= 999)
          throw Error("Incomplete Azure DevOps pagination");
        seen.add(continuation);
      }
    } while (continuation);
    return all;
  }
  return { binding, scope, root, data, page, pages };
}
