import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { digest } from "../push/signature.ts";
import type { JiraBinding } from "./auth.ts";

export type JiraIssueIdentity = JiraBinding & { issueId: string };
export type JiraWorkItem = {
  issue: JiraIssueIdentity;
  source: { type: "jira.issue"; externalId: string; deliveryId: string; url: string };
  title: string;
  labels: string[];
  /** Hex SHA-256 of the webhook body that admitted this issue, for resume audit. */
  bodyDigest: string;
  dedupeKey: string;
  /** This admission can only start work. Jira supplies no decision or approver. */
  approvalAuthority: "none";
};

export type JiraTransitionRule = {
  jiraTransitionId: string;
  fromStatusId: string;
  targetStatusId: string;
};
export type TransitionReceipt = JiraTransitionRule & {
  runId: string;
  transitionId: string;
  beforeUpdatedAt: number;
  marker?: string;
  state: "uncertain" | "retryable" | "applied" | "already_at_target" | "rejected";
};

type IssueState = {
  version: 1;
  origin: string;
  updatedAt?: number;
  deliveries: Record<string, { deliveryId?: string }>;
  admission?: { item: JiraWorkItem; completed: boolean };
  receipts: Record<string, TransitionReceipt>;
};

function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function write(path: string, state: IssueState) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally {
    rmSync(temp, { force: true });
  }
}

// The coordinator's exclusive writer lease fences separate processes. This queue also
// serializes concurrent invocations from separate bridge instances in that coordinator.
const tails = new Map<string, Promise<unknown>>();

export function openJiraStore(directory: string, binding: Readonly<JiraBinding>) {
  const scope = digest(JSON.stringify([binding.siteId, binding.projectId])).slice(7);
  const root = realpathSync(directory);
  const folder = join(root, `jira-${scope}`);
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  syncDirectory(root);

  function read(path: string): IssueState {
    try {
      const state = JSON.parse(readFileSync(path, "utf8")) as IssueState;
      if (state.version !== 1 || state.origin !== binding.origin)
        throw Error("Jira journal does not match the site binding");
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { version: 1, origin: binding.origin, deliveries: {}, receipts: {} };
    }
  }

  return {
    issueIds() {
      return readdirSync(folder).flatMap(
        (name) => /^([1-9][0-9]{0,29})\.json$/.exec(name)?.[1] ?? [],
      );
    },
    async run<T>(
      issueId: string,
      task: (state: IssueState, save: () => void) => Promise<T>,
    ): Promise<T> {
      const path = join(folder, `${issueId}.json`);
      const tail = (tails.get(path) ?? Promise.resolve()).catch(() => undefined);
      const result = tail.then(() => {
        // A prior save may have renamed the write before directory sync failed.
        const state = read(path);
        syncDirectory(folder);
        return task(state, () => write(path, state));
      });
      tails.set(path, result);
      try {
        return await result;
      } finally {
        if (tails.get(path) === result) tails.delete(path);
      }
    },
  };
}
