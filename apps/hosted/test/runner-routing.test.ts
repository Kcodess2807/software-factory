import type { RunDetailResponse } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { runRunner } from "../src/runner-cli.ts";
import { fixture, repo } from "./fixture.ts";

const caps = { claude: true, codex: false, docker: true };

it("leases only compatible work even when a teammate's runner polls first", async () => {
  const f = await fixture();
  try {
    const owner = f.client(),
      teammate = f.client();
    await owner.register();
    const { id } = await owner.workspace();
    const root = `/api/hosted/workspaces/${id}`;
    const email = "teammate@example.test";
    await teammate.register(email);
    await owner.addMember(id, teammate, { email, role: "maintainer" });
    await teammate.json("POST", root + "/select", {});
    for (const fullName of [repo.fullName, "acme/web"])
      await owner.json("POST", root + "/repos", { ...repo, fullName }, 201);
    const enroll = async (c: typeof owner, name: string) =>
      (await c.json<{ token: string }>("POST", root + "/runners", { name }, 201)).token;
    const service = await enroll(owner, "Service"),
      web = await enroll(teammate, "Web");
    function call(token: string, endpoint: string, body: unknown) {
      return fetch(f.origin + "/api/hosted/runner/" + endpoint, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }
    expect((await call(service, "heartbeat", { capabilities: caps })).status).toBe(200);
    const create = async (c: typeof owner, repo: string) =>
      (
        await c.json<{ runId: string }>(
          "POST",
          "/api/v0/work-items",
          { title: "Update " + repo, repo },
          202,
        )
      ).runId;
    const first = await create(owner, repo.fullName);
    const detail = (runId: string) => owner.json<RunDetailResponse>("GET", "/api/v0/runs/" + runId);
    // A legacy runner that omits its checkout can't safely choose among several repositories.
    for (const body of [{}, { repos: [] }, { repos: ["acme/other"] }])
      expect(await (await call(web, "claim", body)).json()).toEqual({ job: null });
    for (const repos of [null, "acme/web", [{}], ["https://example.test/acme/web"]])
      expect((await call(web, "claim", { repos })).status).toBe(400);
    const pollWeb = async () => {
      let claimed: unknown;
      await runRunner(
        { url: f.origin, token: web, repoDir: f.dir, once: true },
        {
          capabilities: caps,
          log: () => {},
          exec: async () => "git@example.test:Acme/Web.git",
          fetch: async (url, init) => {
            const response = await fetch(url, init);
            if (String(url).endsWith("/claim")) {
              const body = JSON.parse(String(init?.body));
              expect(body.repos).toEqual(["acme/web"]);
              claimed = await response.json();
              // Keep the lease for inspection without starting a real agent.
              return Response.json({ job: null });
            }
            return response;
          },
        },
      );
      return claimed;
    };
    expect(await pollWeb()).toEqual({ job: null });
    const second = await create(teammate, "acme/web");
    expect(await pollWeb()).toMatchObject({ job: { runId: second, repo: "acme/web" } });
    const pending = await detail(first);
    expect(pending.run.status).toBe("running");
    expect(pending.events.some((e) => e.type === "lease.granted")).toBe(false);
    const claimed = await call(service, "claim", { repos: ["ACME/SERVICE"] });
    expect(await claimed.json()).toMatchObject({ job: { runId: first, repo: repo.fullName } });
    for (const runId of [first, second])
      expect((await detail(runId)).events.filter((e) => e.type === "lease.granted")).toHaveLength(
        1,
      );
  } finally {
    await f.close();
  }
});

it("avoids ambiguous claims against older coordinators", async () => {
  const paths: string[] = [];
  await runRunner(
    { url: "http://localhost", token: "test-token-runner", repoDir: "/tmp/fake", once: true },
    {
      capabilities: caps,
      log: () => {},
      exec: async () => "git@example.test:acme/web.git",
      fetch: async (url) => {
        paths.push(new URL(String(url)).pathname);
        return Response.json({
          workspaceName: "Example",
          repos: ["acme/service", "acme/web"],
          job: null,
        });
      },
    },
  );
  expect(paths).toEqual(["/api/hosted/runner/heartbeat"]);
});
