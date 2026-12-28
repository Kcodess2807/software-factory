import type { WorkItemCreated } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { type Fixture, fixture, model, repo, unthrottled } from "./fixture.ts";

type Client = ReturnType<Fixture["client"]>;
const workItems = "/api/v0/work-items";
const form = { title: "Update the report", body: "Add a column", params: { a: 1, b: 2 } };

async function submit(c: Client, key: string, body: unknown = form) {
  const response = await c.request("POST", workItems, body, { "idempotency-key": key });
  expect(response.status).toBe(202);
  return (await response.json()) as WorkItemCreated;
}

it("deduplicates concurrent submissions by requester and key and rejects conflicting retries", async () => {
  const f = await fixture({ executorMode: "simulated", limits: unthrottled });
  try {
    const owner = f.client();
    await owner.register();
    const { id } = await owner.workspace();
    const root = `/api/hosted/workspaces/${id}`;
    await owner.json("PUT", `${root}/model-keys`, model);
    await owner.json("POST", `${root}/repos`, repo, 201);

    const [first, second] = await Promise.all([submit(owner, "one"), submit(owner, "one")]);
    expect(second.runId).toBe(first.runId);
    expect(second.workItemId).toBe(first.workItemId);
    expect(second.duplicate).toBe(!first.duplicate);
    const retry = await submit(owner, "one", { ...form, params: { b: 2, a: 1 } });
    expect(retry).toEqual({ ...first, duplicate: true });
    for (const changed of [{ title: "Other" }, { body: "Different" }, { params: { a: 2 } }]) {
      const conflict = await owner.request(
        "POST",
        workItems,
        { ...form, ...changed },
        {
          "idempotency-key": "one",
        },
      );
      expect(conflict.status).toBe(400);
      expect(await conflict.text()).toContain("Idempotency key");
    }
    expect(await submit(owner, "one")).toEqual(retry);
    expect((await submit(owner, "two")).runId).not.toBe(first.runId);

    const other = f.client();
    const email = "maintainer@example.test";
    await other.register(email);
    await owner.json("POST", `${root}/members`, { email, role: "maintainer" }, 201);
    await other.json("POST", `${root}/select`, {});
    expect((await submit(other, "one")).runId).not.toBe(first.runId);

    const implicit = await owner.json<WorkItemCreated>("POST", workItems, form, 202);
    expect(implicit.runId).not.toBe(first.runId);
    expect(await owner.json("POST", workItems, { ...form, repo: repo.fullName }, 202)).toEqual({
      ...implicit,
      duplicate: true,
    });
  } finally {
    await f.close();
  }
});
