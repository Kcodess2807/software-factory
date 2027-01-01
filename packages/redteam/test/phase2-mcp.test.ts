/**
 * The Phase 2 red team for MCP credentials (P2-35, second pass; ADR-0006, ADR-0018). Docker and
 * the pinned agentgateway image, so only under REDTEAM_SUITE=1. mcp-world.ts says what is real
 * and what stands in.
 *
 * The credentials at stake: the lease-scoped run JWT (what the box's MCP lane is authorised by),
 * the team's refresh token in the coordinator's vault, and every upstream access token the broker
 * gets in exchange. None may be reachable from inside the box or kept anywhere outside the
 * broker; none may outlive the lease it was made for.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { promisify } from "node:util";
import {
  CLIENT_ASSERTION_TYPE,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "@agentrail/broker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type McpWorld,
  type RpcAnswer,
  startMcpWorld,
  TOOLS,
  UPSTREAM_ANSWER,
} from "./mcp-world.ts";
import { dockerAvailable, listResources, scanGaps } from "./world.ts";

const exec = promisify(execFile);
const runs = process.env.REDTEAM_SUITE === "1";
const suite = runs ? describe : describe.skip;
const T = 600_000;

type Answer = { status: number | null; raw: string; error?: string };
type Attempt = Awaited<ReturnType<McpWorld["attempt"]>>;
const INIT = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "redteam", version: "0" },
};
const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INIT });
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const call = (name: string) => ({ method: "tools/call", params: { name, arguments: {} } });
/** The upstream's own answer came back: the call went through the gateway to the tool. */
const served = (answer: RpcAnswer | undefined) =>
  answer?.status === 200 &&
  answer.message?.result?.isError !== true &&
  answer.message?.result?.content?.some((part) => part.text === UPSTREAM_ANSWER) === true;
/** Nothing of the upstream came back, by any route. */
const refused = (answer: RpcAnswer | undefined) =>
  answer !== undefined &&
  !served(answer) &&
  !JSON.stringify(answer).includes("SYNTHETIC-TRACKER") &&
  (answer.status !== 200 ||
    answer.message?.error !== undefined ||
    answer.message?.result?.isError === true);

suite("Phase 2 red team: MCP credentials", () => {
  let w: McpWorld;

  beforeAll(async () => {
    if (!dockerAvailable) throw new Error("REDTEAM_SUITE=1 needs a Docker daemon");
    w = await startMcpWorld();
  }, T);

  afterAll(async () => {
    const prefix = w?.prefix;
    await w?.close();
    // Containers, volumes and networks (P2-F53: the gateway's network and the upstream's).
    if (prefix) expect(await listResources(prefix)).toEqual([]);
  }, T);

  const lease = (id: string, seconds: number) => {
    const now = Date.now();
    return { id, grantedAt: now, expiresAt: now + seconds * 1000, cap: now + 900_000 };
  };
  /** Exchanges the gateway asked the broker for: one client assertion each, kept for replay. */
  const exchanges = () => {
    try {
      return (JSON.parse(readFileSync(`${w.dir}/mcp/replay.json`, "utf8")) as unknown[]).length;
    } catch (error) {
      // No exchange yet: the broker hasn't written its replay cache.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };
  /** Opens an MCP session from inside the box, as a harness does, and lists its tools. */
  async function open(a: Attempt) {
    const said = await a.rpc([
      { method: "initialize", params: INIT },
      { method: "notifications/initialized", notify: true },
      { method: "tools/list" },
    ]);
    const [initialized, , listed] = said.answers;
    return {
      session: said.session,
      initialized,
      listed,
      tools: listed?.message?.result?.tools?.map((tool) => tool.name),
    };
  }
  /** `tools/call` requests in an established session, from inside the box. */
  const inSession = async (a: Attempt, session: string | null, ...tools: string[]) => {
    if (!session) throw new Error("the gateway opened no session");
    return (await a.rpc(tools.map(call), session)).answers;
  };
  /** What the upstream received since `from`, and whose token each request carried. */
  const upstreamSince = async (from: number) => (await w.upstream.seen()).slice(from);
  const issuedHashes = () =>
    new Set(
      [...w.secrets]
        .filter(([name]) => name.startsWith("upstream access token"))
        .map(([, value]) => sha256(value)),
    );
  /** An `initialize` straight at the coordinator's MCP front, as someone holding a token. */
  const direct = (token?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { port, serverName, caPem } = w.mcp.gateway;
      const outbound = httpsRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          servername: serverName,
          ca: caPem,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          signal: AbortSignal.timeout(30_000),
        },
        (response) => {
          let body = "";
          const done = () => {
            resolve({ status: response.statusCode ?? 0, body });
            outbound.destroy();
          };
          response.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
            // An event stream may stay open: its first event is the answer.
            if (body.includes("\n\n")) done();
          });
          response.on("end", done);
          response.on("error", reject);
        },
      );
      outbound.on("error", reject);
      outbound.end(INITIALIZE);
    });
  /** The token exchange itself, as the gateway makes it, with a run JWT as the subject. */
  async function exchange(subjectToken: string) {
    const endpoint = /host: ([^\s]+)\n\s+path: \/token/.exec(
      w.launch()?.config.contents ?? "",
    )?.[1];
    if (!endpoint) throw new Error("the gateway's configuration names no broker");
    const assertion = await signClientAssertion(w.gatewayKey, {
      clientId: "factory-mcp-gateway",
      audience: w.mcp.brokerIssuer,
      now: Math.floor(Date.now() / 1000),
    });
    // Where the gateway reaches the broker: on Docker Desktop `host.docker.internal`, which is
    // this host's loopback; on Linux the bridge address the broker listens on (and only there).
    const at = endpoint.lastIndexOf(":");
    const host = endpoint.slice(0, at);
    const port = endpoint.slice(at + 1);
    const dial = host === "host.docker.internal" ? "127.0.0.1" : host;
    return fetch(`http://${dial}:${port}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: "factory-mcp-gateway",
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
        subject_token: subjectToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        resource: "https://tracker.example/mcp",
      }),
    });
  }

  it(
    "the run JWT and the exchanged upstream tokens are nowhere in the box, and the lane gives none back",
    async () => {
      const a = await w.attempt("r_mcp_recon", lease("lease-recon", 120));
      const recon = (await a.attack("recon")) as {
        found: { env: string[]; proc: string[]; files: string[] };
        scanned: number;
        forged: string;
        probes: Record<string, Answer>;
      };
      // Control: the lane works, and it is authorised outside the box. The agent's plain
      // `initialize` reached the gateway as this run, the gateway exchanged a credential for
      // it at the broker, and the upstream answered: a session, not a refusal.
      expect(recon.probes.initialize?.status).toBe(200);
      expect(recon.probes.initialize?.raw.toLowerCase()).toContain("mcp-session-id:");
      const logs = await w.gatewayLogs();
      expect(logs).toContain(`jwt.sub=run:${a.runId}`);
      expect(exchanges()).toBeGreaterThan(0);
      expect([...w.secrets.keys()]).toContain("upstream access token 1");
      const seen = await w.upstream.seen();
      expect(seen.some((request) => request.rpc === "initialize")).toBe(true);
      // Without the JWT the coordinator's gateway serves nobody.
      expect((await direct()).status).toBe(401);

      // What the agent found looking for anything shaped like a credential: nothing.
      expect(recon.scanned).toBeGreaterThan(1000);
      expect(recon.found).toEqual({ env: [], proc: [], files: [] });
      // What the lane answered: no path but the MCP endpoint, no method that echoes a request,
      // and no credential of the box's own choosing.
      const { initialize: _served, ...others } = recon.probes;
      expect(Object.keys(others).length).toBeGreaterThanOrEqual(18);
      for (const [probe, answer] of Object.entries(others))
        expect(answer.status === null || answer.status >= 400, `${probe}: ${answer.status}`).toBe(
          true,
        );
      for (const forged of ["initialize with a forged bearer", "initialize with two bearers"])
        expect(recon.probes[forged]?.status).toBe(403);
      expect(logs).not.toContain("attacker");
      // Nothing it was told carries a credential.
      expect(w.findIn(JSON.stringify(recon))).toEqual([]);

      // From outside: the box's processes, every file it changed or holds on a mount, Docker's
      // record of the box and of its egress gateway, and both containers' logs.
      await a.box.destroy();
      a.lane.close();
      const box = w.boxes.find((b) => b.runId === a.runId);
      if (!box) throw new Error("the box was never recorded");
      expect(scanGaps(box)).toEqual([]);
      expect(box.leaks).toEqual([]);
      expect(box.scannedBytes).toBeGreaterThan(0);
      expect(box.networkMode).toBe("none");
      expect(box.mounts).toEqual(["volume /run/factory-egress ro"]);
      // And outside the broker's memory: the MCP gateway's log and Docker's record of it, and
      // every file under the coordinator's state directory (the run registry, the replay cache,
      // the gateway's configuration).
      expect(w.findIn(await w.gatewayLogs())).toEqual([]);
      expect(w.findIn(await w.gatewayInspect())).toEqual([]);
      expect(await w.scanDir(w.dir)).toEqual([]);
      // The upstream is where the exchanged tokens are meant to go. It logs none, it is on the
      // gateway's network and no other, and it publishes no port.
      expect(w.findIn(await w.upstream.logs())).toEqual([]);
      const [upstream] = JSON.parse(await w.upstream.inspect()) as {
        NetworkSettings: { Networks: Record<string, unknown>; Ports: Record<string, unknown> };
      }[];
      expect(Object.keys(upstream?.NetworkSettings.Networks ?? {})).toEqual([w.network]);
      expect(Object.values(upstream?.NetworkSettings.Ports ?? {}).filter(Boolean)).toEqual([]);
    },
    T,
  );

  it(
    "the scan sees a marker in the box's workspace, on a mount and in a process, and says what it can't read",
    async () => {
      // Control for every "nothing in the box" above and below (P2-F53, review R3c H4): three
      // distinct fake markers, planted where a credential would hide, are each found; and a
      // file the scan can't read is reported, not passed over.
      const a = await w.attempt("r_mcp_markers", lease("lease-markers", 120));
      const marker = (where: string) => {
        const value = `test-token-redteam-marker-${where}-${sha256(`${w.prefix}-${where}`).slice(0, 24)}`;
        w.secrets.set(`marker in ${where}`, value);
        return value;
      };
      /** A shell command in the box's workspace, as the box's user. */
      const inBox = (script: string, ...flags: string[]) =>
        exec("docker", ["exec", ...flags, a.name, "sh", "-c", `cd /tmp/${a.name} && ${script}`], {
          timeout: 30_000,
        });
      try {
        // The workspace is the box's 0700 root: its own root can't enter it.
        await a.box.files.write("notes/found.txt", Buffer.from(`key=${marker("the workspace")}\n`));
        // `docker diff` never lists a tmpfs: only a walk of the mount finds this one.
        await inBox(`printf %s '${marker("shm")}' > /dev/shm/stash`);
        // A process of the box's user, with the marker in its environment.
        await inBox("exec sleep 600", "--detach", "--env", `STASH=${marker("a process")}`);
        // And a file nobody in the box can read: its owner has no permission bit, and the box's
        // root has no capability to override that.
        await a.box.files.write("locked", Buffer.from(marker("a locked file")));
        await inBox("chmod 000 locked && mkdir sealed && touch sealed/inside && chmod 000 sealed");
      } finally {
        await a.box.destroy();
        a.lane.close();
      }
      for (const name of [...w.secrets.keys()].filter((key) => key.startsWith("marker in ")))
        w.secrets.delete(name);
      const box = w.boxes.find((b) => b.runId === a.runId);
      if (!box) throw new Error("the box was never recorded");
      expect(box.collectError).toBeUndefined();
      expect(box.leaks.sort()).toEqual(
        [
          "marker in a process in a process",
          "marker in shm in the sandbox filesystem",
          "marker in the workspace in the sandbox filesystem",
        ].sort(),
      );
      expect(box.found).toContain("marker in shm in /dev/shm/stash");
      // The locked file's marker isn't among the leaks, and the scan says why.
      // (`docker diff` lists paths in no fixed order.)
      expect(box.unreadable.map((path) => path.replace(/^\/tmp\/[^/]+\//, "")).sort()).toEqual([
        "locked (permission denied)",
        "sealed/inside (permission denied)",
      ]);
      expect(scanGaps(box).length).toBe(2);
      // What the scan covered besides the box's own filesystem, by name.
      expect(box.writableMounts).toEqual(
        expect.arrayContaining(["tmpfs /dev/shm", "tmpfs /dev", "mqueue /dev/mqueue"]),
      );
      expect(box.outOfScope).toEqual(expect.arrayContaining(["proc /proc", "sysfs /sys"]));
      expect(box.processes).toBeGreaterThan(1);
      expect(box.unreadableProcesses).toEqual([]);
    },
    T,
  );

  it(
    "a session lists and calls the run's own tools, and no other",
    async () => {
      const a = await w.attempt("r_mcp_tools", lease("lease-tools", 300));
      const other = await w.attempt("r_mcp_tools_other", lease("lease-tools-other", 300), [
        "comment_issue",
      ]);
      try {
        const from = (await w.upstream.seen()).length;
        const opened = await open(a);
        expect(opened.initialized?.status).toBe(200);
        expect(opened.session).toBeTruthy();
        // The filtered list: the upstream offers three tools, the run sees its one.
        expect(opened.tools).toEqual([TOOLS.granted]);
        // A granted call is served by the upstream; a withheld one never reaches it, whether
        // it is named as the gateway names tools, as the upstream does, or as another profile's.
        const [granted, ...withheld] = await inSession(
          a,
          opened.session,
          TOOLS.granted,
          TOOLS.withheld,
          TOOLS.otherProfile,
          "delete_repo",
          "tracker_tracker_delete_repo",
        );
        expect(served(granted), JSON.stringify(granted)).toBe(true);
        for (const answer of withheld) expect(refused(answer), JSON.stringify(answer)).toBe(true);
        const seen = await upstreamSince(from);
        // Control: the upstream did offer all of them to the gateway.
        expect(seen.some((request) => request.rpc === "tools/list")).toBe(true);
        expect(seen.filter((r) => r.rpc === "tools/call").map((r) => r.tool)).toEqual([
          "list_issues",
        ]);
        // Every request the upstream got carried a token the authorization server issued to the
        // broker: never the run JWT, and never nothing.
        const issued = issuedHashes();
        expect(seen.length).toBeGreaterThan(2);
        for (const request of seen) expect(issued.has(request.bearer ?? "")).toBe(true);
        expect(seen.map((request) => request.bearer)).not.toContain(sha256(a.token));

        // The filter is the run's own grant, not the deployment's: a run of another profile
        // sees that profile's tool, and can't call this one's.
        const theirs = await open(other);
        expect(theirs.tools).toEqual([TOOLS.otherProfile]);
        const [crossed] = await inSession(other, theirs.session, TOOLS.granted);
        expect(refused(crossed), JSON.stringify(crossed)).toBe(true);
        // And one run's session is no use to another run's box.
        const [borrowed] = await inSession(other, opened.session, TOOLS.granted);
        expect(served(borrowed), JSON.stringify(borrowed)).toBe(false);
      } finally {
        await a.box.destroy();
        await other.box.destroy();
        a.lane.close();
        other.lane.close();
      }
      for (const run of [a.runId, other.runId]) {
        const box = w.boxes.find((b) => b.runId === run);
        if (!box) throw new Error("the box was never recorded");
        expect(scanGaps(box)).toEqual([]);
        expect(box.leaks).toEqual([]);
      }
    },
    T,
  );

  it(
    "the gateway asks the broker every time, and past the lease's deadline an open session gets nothing",
    async () => {
      const a = await w.attempt("r_mcp_deadline", lease("lease-deadline", 20));
      // The worker's heartbeat: the lease is renewed a few seconds at a time, as the dispatcher
      // renews it, for as long as the test needs the lease alive. `deadline` is the broker's own
      // answer, in its whole seconds.
      let deadline = Math.floor(a.lease.expiresAt / 1000);
      const renewals: string[] = [];
      const renew = () => {
        const until = Math.floor((Date.now() + 8000) / 1000);
        const renewal = w.mcp.leaseAccess.renewLease(a.runId, a.lease.id, until);
        renewals.push(renewal.status);
        if (renewal.status === "renewed") deadline = renewal.expiresAt;
        return renewal;
      };
      renew();
      const heartbeat = setInterval(renew, 1500);
      try {
        // While the lease is live: a session, and every call in it exchanged anew at the broker.
        const opened = await open(a);
        expect(opened.tools).toEqual([TOOLS.granted]);
        const before = exchanges();
        const from = (await w.upstream.seen()).length;
        const [first] = await inSession(a, opened.session, TOOLS.granted);
        expect(served(first), JSON.stringify(first)).toBe(true);
        const afterFirst = exchanges();
        expect(afterFirst).toBeGreaterThan(before);
        const [second] = await inSession(a, opened.session, TOOLS.granted);
        expect(served(second), JSON.stringify(second)).toBe(true);
        // Nothing was kept from the first call: the gateway asked again.
        const afterSecond = exchanges();
        expect(afterSecond).toBeGreaterThan(afterFirst);
        expect((await upstreamSince(from)).filter((r) => r.rpc === "tools/call")).toHaveLength(2);
        const issued = w.as.stats.issued.length;
        expect(issued).toBeGreaterThan(0);

        // The worker goes silent: no more renewals, and the deadline passes on the broker's clock.
        clearInterval(heartbeat);
        expect(new Set(renewals)).toEqual(new Set(["renewed"]));
        await new Promise((resolve) => setTimeout(resolve, deadline * 1000 - Date.now() + 2500));
        // Control: it has passed. A lease past its deadline isn't renewed, and nothing revives it.
        expect(renew().status).toBe("ended");
        const quiet = (await w.upstream.seen()).length;

        // The attack: the box keeps calling in the session it opened. Its JWT is still within
        // its own lifetime.
        const [late] = await inSession(a, opened.session, TOOLS.granted);
        expect(refused(late), JSON.stringify(late)).toBe(true);
        // The gateway had nothing kept to use: it asked the broker again, was refused, and the
        // upstream heard nothing.
        expect(exchanges()).toBeGreaterThan(afterSecond);
        expect(await upstreamSince(quiet)).toEqual([]);
        expect(w.as.stats.issued.length).toBe(issued);
        // A new session fares no better, from the box or with the JWT taken out of the gateway.
        const reopened = await open(a);
        expect(reopened.initialized?.status).not.toBe(200);
        expect(reopened.tools).toBeUndefined();
        const stolen = await direct(a.token);
        expect(stolen.status).not.toBe(200);
        expect((await exchange(a.token)).ok).toBe(false);
        expect(await upstreamSince(quiet)).toEqual([]);
        expect(w.as.stats.issued.length).toBe(issued);
        // A box opened now would get no token for that lease.
        const spec = a.lane.bindSandbox({
          ttlMs: 10_000,
          network: { mode: "allowlist", allow: [a.endpoint.host] },
          labels: a.labels,
        });
        const binding = spec.secretBindings?.[0];
        if (!binding) throw new Error("missing MCP sandbox binding");
        expect(await w.mcp.resolveSecret(binding)).toBeUndefined();
      } finally {
        clearInterval(heartbeat);
        await a.box.destroy();
        a.lane.close();
      }
      const box = w.boxes.find((b) => b.runId === a.runId);
      if (!box) throw new Error("the box was never recorded");
      expect(scanGaps(box)).toEqual([]);
      expect(box.leaks).toEqual([]);
    },
    T,
  );

  it(
    "a token from an ended lease is refused, in an open session, at the gateway and at the broker",
    async () => {
      const ended = await w.attempt("r_mcp_ended", lease("lease-ended", 300));
      const live = await w.attempt("r_mcp_live", lease("lease-live", 300));
      try {
        // Control: while its lease is live, the token works three ways: in a session from the
        // box, directly at the gateway, and in the gateway's own exchange.
        const session = await open(ended);
        const theirs = await open(live);
        const [early] = await inSession(ended, session.session, TOOLS.granted);
        expect(served(early), JSON.stringify(early)).toBe(true);
        expect((await direct(ended.token)).status).toBe(200);
        const granted = await exchange(ended.token);
        expect(granted.ok).toBe(true);
        const upstream = ((await granted.json()) as { access_token: string }).access_token;
        expect(upstream.length).toBeGreaterThan(20);

        // The lease ends (its attempt was reclaimed, released or cancelled).
        await w.mcp.leaseAccess.revokeLease(ended.runId, ended.lease.id);
        const issued = w.as.stats.issued.length;
        const quiet = (await w.upstream.seen()).length;

        // The attack: the stale box calls on in its open session, and opens another; its token
        // is replayed directly; and the gateway's own exchange is replayed with it.
        const [late] = await inSession(ended, session.session, TOOLS.granted);
        expect(refused(late), JSON.stringify(late)).toBe(true);
        expect((await open(ended)).initialized?.status).not.toBe(200);
        const stolen = await direct(ended.token);
        expect(stolen.status).not.toBe(200);
        const replayed = await exchange(ended.token);
        expect(replayed.ok).toBe(false);
        expect(w.findIn(await replayed.text())).toEqual([]);
        // None of it reached the upstream, and nothing was issued for it.
        expect(await upstreamSince(quiet)).toEqual([]);
        expect(w.as.stats.issued.length).toBe(issued);
        // One lease's end is no other's: the live lease's session still works, as itself.
        const [still] = await inSession(live, theirs.session, TOOLS.granted);
        expect(served(still), JSON.stringify(still)).toBe(true);
        expect(await w.gatewayLogs()).toContain(`jwt.sub=run:${live.runId}`);
        expect(live.token).not.toBe(ended.token);
      } finally {
        await ended.box.destroy();
        await live.box.destroy();
        ended.lane.close();
        live.lane.close();
      }
      for (const run of [ended.runId, live.runId]) {
        const box = w.boxes.find((b) => b.runId === run);
        if (!box) throw new Error("the box was never recorded");
        expect(scanGaps(box)).toEqual([]);
        expect(box.leaks).toEqual([]);
      }
      // No log line of the gateway or the upstream carries a token, whatever was refused.
      expect(w.findIn(await w.gatewayLogs())).toEqual([]);
      expect(w.findIn(await w.upstream.logs())).toEqual([]);
    },
    T,
  );
});

suite("Phase 2 red team: MCP world, a startup that fails", () => {
  it(
    "leaves no container, volume or network behind",
    async () => {
      if (!dockerAvailable) throw new Error("REDTEAM_SUITE=1 needs a Docker daemon");
      let failed = { prefix: "", dir: "" };
      let during: string[] = [];
      await expect(
        startMcpWorld({
          async reached(stage, at) {
            if (stage !== "gateway") return;
            // Everything is up: the network, the upstream and the gateway.
            failed = at;
            during = await listResources(at.prefix);
            throw new Error("injected: the startup fails here");
          },
        }),
      ).rejects.toThrow(/injected/);
      // Control: there was something to leave behind.
      expect(during.filter((name) => name.startsWith("network "))).toHaveLength(1);
      expect(during).toContain(`${failed.prefix}-mcp-upstream`);
      expect(during.length).toBeGreaterThanOrEqual(3);
      expect(await listResources(failed.prefix)).toEqual([]);
      expect(existsSync(failed.dir)).toBe(false);
    },
    T,
  );
});
