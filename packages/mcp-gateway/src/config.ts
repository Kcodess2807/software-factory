import { X509Certificate } from "node:crypto";
import { type McpGrant, validateRef } from "@agentrail/contracts";
import { parseDocument, stringify } from "yaml";
import { safeRepoIdentifier } from "./pii-redact.ts";

export const GATEWAY_CONFIG_PATH = "/etc/agentgateway/config.yaml";
export const GATEWAY_SIGNING_KEY_PATH = "/run/sf/gateway-client.pem";

const ALLOW_TOOLS =
  "mcp.tool.target in jwt.allowed && mcp.tool.name in jwt.allowed[mcp.tool.target].tools";
const SERVER_NAME = /^[a-z][a-z0-9-]{0,62}$/;

export interface GatewayUpstream {
  readonly server: string;
  /** The same canonical resource URI used by the broker and the run token. */
  readonly resource: string;
  /** The reachable MCP endpoint, when it differs from the resource URI. */
  readonly endpoint?: string;
  /** PEM-encoded CA certificates for this HTTPS endpoint. */
  readonly caBundlePem?: string;
}

/** Enforced at the coordinator TLS boundary, outside the container's YAML. */
export interface GatewayPiiPolicy {
  readonly safeRepoIdentifiers?: readonly string[];
}

/** Trusted deployment input. The coordinator supplies validated profile grants. */
export interface GatewayDeployment {
  readonly pii?: GatewayPiiPolicy;
  readonly port: number;
  readonly grants: readonly (Readonly<Omit<McpGrant, "tools">> & {
    readonly tools: readonly string[];
  })[];
  readonly upstreams: readonly GatewayUpstream[];
  readonly coordinator: {
    readonly issuer: string;
    readonly audience: string;
    readonly jwksUrl: string;
  };
  readonly broker: {
    /** The broker's token URL on the gateway network, as in the spike. */
    readonly tokenEndpoint: string;
    readonly clientId: string;
    readonly assertionAudience: string;
  };
}

export type GatewayResult<T, Code extends string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: Code; readonly path?: string } };

function httpUrl(value: string): URL | undefined {
  if (typeof value !== "string" || !/^https?:\/\/[^\s\\?#]+$/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url;
  } catch {
    // Invalid URL.
  }
}

function secureEndpoint(value: string) {
  const url = httpUrl(value);
  return (
    url &&
    (url.protocol === "https:" ||
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
  );
}

export function gatewayCaPath(server: string): string {
  return `/run/sf/mcp-ca-${server}.pem`;
}

function validCaBundle(pem: string): boolean {
  if (typeof pem !== "string" || pem.length > 1024 * 1024) return false;
  const certificate =
    /-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const certificates = pem.match(certificate);
  if (!certificates || pem.replace(certificate, "").trim() !== "") return false;
  try {
    return certificates.every((cert) => new X509Certificate(cert).ca);
  } catch {
    return false;
  }
}

function configFor(input: GatewayDeployment): GatewayResult<unknown, "invalid_deployment"> {
  const { port, grants, upstreams, coordinator, broker } = input;
  const safe = input.pii?.safeRepoIdentifiers;
  if (safe !== undefined && (!Array.isArray(safe) || !safe.every(safeRepoIdentifier)))
    return { ok: false, error: { code: "invalid_deployment", path: "pii.safeRepoIdentifiers" } };
  const tokenEndpoint = httpUrl(broker.tokenEndpoint);
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    grants.length === 0 ||
    !httpUrl(coordinator.issuer) ||
    !httpUrl(coordinator.audience) ||
    !httpUrl(coordinator.jwksUrl) ||
    !httpUrl(broker.assertionAudience) ||
    typeof broker.clientId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(broker.clientId) ||
    // This pinned config uses an HTTP authority for the exchange, as in the spike.
    tokenEndpoint?.protocol !== "http:" ||
    tokenEndpoint.pathname === "/"
  ) {
    return { ok: false, error: { code: "invalid_deployment" } };
  }

  const byServer = new Map(upstreams.map((upstream) => [upstream.server, upstream]));
  const selected = new Map<string, GatewayUpstream>();
  if (byServer.size !== upstreams.length) {
    return { ok: false, error: { code: "invalid_deployment", path: "upstreams" } };
  }
  for (const [index, grant] of grants.entries()) {
    if (
      !validateRef("task-profile.schema.json#/$defs/McpGrant", grant).ok ||
      !SERVER_NAME.test(grant.server) ||
      grant.tools.some((tool) => tool.length > 128) ||
      selected.has(grant.server)
    ) {
      return { ok: false, error: { code: "invalid_deployment", path: `grants[${index}]` } };
    }
    const upstream = byServer.get(grant.server);
    if (
      !upstream ||
      !httpUrl(upstream.resource) ||
      !secureEndpoint(upstream.endpoint ?? upstream.resource)
    ) {
      return { ok: false, error: { code: "invalid_deployment", path: `grants[${index}].server` } };
    }
    if (
      upstream.caBundlePem !== undefined &&
      (new URL(upstream.endpoint ?? upstream.resource).protocol !== "https:" ||
        !validCaBundle(upstream.caBundlePem))
    ) {
      return {
        ok: false,
        error: { code: "invalid_deployment", path: `upstreams.${grant.server}.caBundlePem` },
      };
    }
    selected.set(grant.server, upstream);
  }

  const targets = [...selected.values()]
    .sort((a, b) => (a.server < b.server ? -1 : 1))
    .map(({ server: name, resource, endpoint, caBundlePem }) => {
      return {
        name,
        condition: `${JSON.stringify(name)} in jwt.allowed`,
        mcp: { host: endpoint ?? resource },
        policies: {
          ...(caBundlePem === undefined ? {} : { backendTLS: { root: gatewayCaPath(name) } }),
          backendAuth: {
            oauthTokenExchange: {
              host: tokenEndpoint.host,
              path: tokenEndpoint.pathname,
              resources: [resource],
              subjectToken: { source: { expression: "jwt.rawToken.unredacted()" } },
              requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
              clientAuth: {
                clientId: broker.clientId,
                method: "privateKeyJwt",
                signingKey: { file: GATEWAY_SIGNING_KEY_PATH },
                alg: "ES256",
                assertionAudience: broker.assertionAudience,
              },
              cache: { maxEntries: 0 },
            },
          },
        },
      };
    });

  return {
    ok: true,
    value: {
      config: {
        adminAddr: "off",
        statsAddr: "off",
        logging: { fields: { remove: ["http.path"], add: { "http.path": "request.path" } } },
      },
      binds: [
        {
          port,
          listeners: [
            {
              name: "agents",
              protocol: "HTTP",
              routes: [
                {
                  name: "mcp",
                  matches: [{ path: { exact: "/mcp" } }],
                  policies: {
                    jwtAuth: {
                      mode: "strict",
                      issuer: coordinator.issuer,
                      audiences: [coordinator.audience],
                      jwks: { url: coordinator.jwksUrl },
                      jwtValidationOptions: { requiredClaims: ["exp", "nbf", "aud", "iss", "sub"] },
                    },
                    mcpAuthorization: { rules: [{ allow: ALLOW_TOOLS }] },
                  },
                  backends: [{ mcp: { prefixMode: "always", failureMode: "failClosed", targets } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/** Profile grants choose the targets. Only the signed run token supplies per-tool rights. */
export function generateGatewayConfig(
  input: GatewayDeployment,
): GatewayResult<string, "invalid_deployment"> {
  const config = configFor(input);
  return config.ok ? { ok: true, value: stringify(config.value, { lineWidth: 0 }) } : config;
}

type LintCode = "invalid_deployment" | "invalid_yaml" | "unsafe_config";

/** Compare the whole YAML document to the one allowed for this deployment. */
export function lintGatewayConfig(
  yaml: string,
  input: GatewayDeployment,
): GatewayResult<undefined, LintCode> {
  const expected = configFor(input);
  if (!expected.ok) return expected;
  let actual: unknown;
  try {
    const document = parseDocument(yaml, { version: "1.2", schema: "core" });
    if (document.errors.length || document.warnings.length) {
      return { ok: false, error: { code: "invalid_yaml" } };
    }
    actual = document.toJS({ maxAliasCount: 0 });
  } catch {
    return { ok: false, error: { code: "invalid_yaml" } };
  }
  const path = firstDifference(expected.value, actual, "$");
  return path === undefined
    ? { ok: true, value: undefined }
    : { ok: false, error: { code: "unsafe_config", path } };
}

/** Report only paths from the expected document, never candidate values or keys. */
function firstDifference(expected: unknown, actual: unknown, path: string): string | undefined {
  if (expected === actual) return;
  if (
    expected === null ||
    actual === null ||
    typeof expected !== "object" ||
    typeof actual !== "object" ||
    Array.isArray(expected) !== Array.isArray(actual)
  ) {
    return path;
  }
  const keys = Object.keys(expected);
  const values = actual as Record<string, unknown>;
  for (const key of keys) {
    const childPath = Array.isArray(expected) ? `${path}[${key}]` : `${path}.${key}`;
    if (!Object.hasOwn(actual, key)) return childPath;
    const diff = firstDifference(
      (expected as Record<string, unknown>)[key],
      values[key],
      childPath,
    );
    if (diff !== undefined) return diff;
  }
  if (Object.keys(actual).length !== keys.length) return path;
}
