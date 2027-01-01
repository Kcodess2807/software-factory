import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createPiiRedactor, type GatewayPiiPolicy } from "@agentrail/mcp-gateway";
import type { McpGateway } from "@agentrail/sandbox/gateway";

const HOST = "127.0.0.1";
const SERVER_NAME = "gateway.factory.internal";

/** Agentgateway's pinned listener is HTTP. Terminate the sandbox gateway's TLS on the host. */
export async function openMcpTlsFront(
  directory: string,
  upstreamPort: number,
  admit?: (token: string, drain: () => Promise<void>) => Promise<(() => void) | undefined>,
  policy?: GatewayPiiPolicy,
): Promise<McpGateway & { close(): Promise<void> }> {
  const pii = createPiiRedactor(policy);
  const keyFile = join(directory, "tls-key.pem");
  const certFile = join(directory, "tls-cert.pem");
  let key: Buffer;
  let caPem: string;
  try {
    await promisify(execFile)(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "365",
        "-subj",
        `/CN=${SERVER_NAME}`,
        "-addext",
        `subjectAltName=DNS:${SERVER_NAME}`,
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { timeout: 15_000 },
    );
    [key, caPem] = await Promise.all([readFile(keyFile), readFile(certFile, "utf8")]);
  } catch {
    throw new Error("Could not create the MCP gateway TLS identity");
  } finally {
    await Promise.all([rm(keyFile, { force: true }), rm(certFile, { force: true })]);
  }

  const server = createServer({ key, cert: caPem, minVersion: "TLSv1.2" }, (incoming, outgoing) => {
    if (
      incoming.url !== "/mcp" ||
      !["GET", "POST", "DELETE"].includes(incoming.method ?? "") ||
      incoming.headers.upgrade !== undefined
    ) {
      outgoing.writeHead(404).end();
      return;
    }
    if ((incoming.headers["content-encoding"] ?? "identity") !== "identity") {
      outgoing.writeHead(415).end();
      return;
    }
    async function forward() {
      let cancel: (() => void) | undefined;
      let upstreamClosed: Promise<void> | undefined;
      let revoked = false;
      const done = Promise.withResolvers<void>();
      const closed = () => {
        done.resolve();
      };
      outgoing.once("close", closed);
      const token = /^Bearer (\S+)$/i.exec(incoming.headers.authorization ?? "")?.[1] ?? "";
      const leave =
        admit &&
        (await admit(token, async () => {
          revoked = true;
          cancel?.();
          outgoing.destroy();
          await Promise.all([done.promise, upstreamClosed]);
        }));
      if (revoked || outgoing.destroyed || (admit && !leave)) {
        leave?.();
        if (!outgoing.destroyed) outgoing.writeHead(403).end();
        return;
      }
      const upstream = request(
        {
          hostname: HOST,
          port: upstreamPort,
          path: "/mcp",
          method: incoming.method,
          agent: false,
          headers: { ...forwardHeaders(incoming.headers), "accept-encoding": "identity" },
        },
        (response) => {
          if ((response.headers["content-encoding"] ?? "identity") !== "identity") {
            response.destroy();
            outgoing.writeHead(502).end();
            return;
          }
          const type = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
          const filter = pii.stream(
            type === "text/event-stream"
              ? "sse"
              : type === "application/json" || type?.endsWith("+json")
                ? "json"
                : "text",
          );
          outgoing.writeHead(response.statusCode ?? 502, forwardHeaders(response.headers));
          response.on("error", () => outgoing.destroy());
          filter.on("error", () => {
            response.destroy();
            outgoing.destroy();
          });
          response.pipe(filter).pipe(outgoing);
        },
      );
      upstreamClosed = new Promise<void>((resolve) => upstream.once("close", resolve));
      cancel = () => upstream.destroy();
      upstream.once("close", () => leave?.());
      upstream.on("error", () => {
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      });
      outgoing.on("close", () => upstream.destroy());
      incoming.on("error", () => upstream.destroy());
      const args = pii.stream("json");
      args.on("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(400).end();
        upstream.destroy();
      });
      incoming.pipe(args).pipe(upstream);
    }
    void forward().catch(() => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(503).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP TLS listener has no port");
  return {
    port: address.port,
    serverName: SERVER_NAME,
    caPem,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const forwarded = { ...headers };
  for (const name of [
    // Payloads have been rewritten. Let HTTP frame them and never reuse stale digests.
    "content-length",
    "content-md5",
    "content-digest",
    "digest",
    "etag",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    ...(headers.connection
      ?.toLowerCase()
      .split(",")
      .map((value) => value.trim()) ?? []),
  ])
    delete forwarded[name];
  return forwarded;
}

/** The strict unauthenticated route returns 401 once the pinned listener is serving. */
export async function waitForMcpGateway(port: number, stop: AbortSignal): Promise<void> {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(30_000)]);
  while (!signal.aborted) {
    const response = await fetch(`http://${HOST}:${port}/mcp`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
    }).catch(() => undefined);
    await response?.body?.cancel().catch(() => undefined);
    if (response?.status === 401) return;
    await delay(250, undefined, { signal });
  }
  signal.throwIfAborted();
}
