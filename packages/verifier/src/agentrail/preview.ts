import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { isGitSha } from "@agentrail/contracts";
import { type PreviewBinding, verifyPreviewGrant } from "@agentrail/sandbox/preview";
import { type AgentrailAccess, SimulationError } from "./client.ts";

export interface PreviewSource {
  secret: string | Uint8Array;
  /** Coordinator-owned lookup only. Never take an origin or credential from repository YAML. */
  resolve(
    request: Omit<PreviewBinding, "port"> & { port?: number; signal: AbortSignal },
  ): Promise<(PreviewBinding & { url: string; token: string }) | undefined>;
}

// Match the gateway's public address policy. Reject mapped/translated IPv6 entirely.
// The Cloud transport must independently enforce this when dialing and following redirects.
const reserved = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(ip, bits);
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function publicIp(ip: string) {
  if (isIP(ip) === 4) return !reserved.check(ip);
  return isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !reserved.check(ip, "ipv6");
}

export function previewOrigin(raw: unknown) {
  // Check the raw authority before URL parsing can erase empty userinfo, dot
  // segments or empty query/fragment delimiters. A single root slash is fine.
  if (typeof raw !== "string" || !/^https?:\/\/[^/?#@\\\s\p{Cc}]+\/?$/iu.test(raw)) return;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    return;
  return url;
}

async function safeOrigin(url: URL, fixture: boolean) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (fixture && (host === "127.0.0.1" || host === "::1"))
    return url.protocol === "http:" || url.protocol === "https:";
  if (url.protocol !== "https:") return false;
  if (isIP(host)) return publicIp(host);
  if (!host.includes(".") || /(?:^|\.)(localhost|local|internal)\.?$/.test(host)) return false;
  const addresses = await lookup(host, { all: true });
  return addresses.length > 0 && addresses.every(({ address }) => publicIp(address));
}

export async function resolvePreview(
  access: AgentrailAccess,
  runId: string | undefined,
  headSha: string,
  port: number | undefined,
  signal: AbortSignal,
) {
  const source = access.preview;
  if (!source || !runId || !isGitSha(headSha) || /^0+$/.test(headSha))
    throw new SimulationError(
      "Candidate evaluation requires an authenticated preview for this run.",
    );
  const row = await source.resolve({ runId, headSha, ...(port !== undefined && { port }), signal });
  if (
    !row ||
    row.runId !== runId ||
    row.headSha !== headSha ||
    (port !== undefined && row.port !== port)
  )
    throw new SimulationError("No candidate preview matches this run, head and port.");
  const { token, port: boundPort } = row;
  const check = () => {
    if (!verifyPreviewGrant(token, { runId, headSha, port: boundPort, secret: source.secret }))
      throw new SimulationError("Candidate preview authorization is invalid or expired.");
  };
  check();
  const url = previewOrigin(row.url);
  if (
    !url ||
    !(await safeOrigin(
      url,
      access.loopbackFixture === true && !!access.fetch && access.fetch !== fetch,
    ))
  )
    throw new SimulationError("Candidate preview requires a public HTTPS origin.");
  return { url: url.origin, headSha, port: boundPort, check, token };
}

export type Candidate = Awaited<ReturnType<typeof resolvePreview>>;
