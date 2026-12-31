import type { ConfigTreeResponse } from "@agentrail/contracts";
import { API_PREFIX } from "@agentrail/contracts/api";

/** `POST` — rehearse a sample work item against the unsaved draft. */
export const CONFIG_REHEARSE_ROUTE = `${API_PREFIX}/config/rehearse`;

export type {
  ConfigRehearsal,
  ConfigRehearsalApproval,
  ConfigRehearsalGatePass,
  ConfigRehearsalRetry,
  ConfigRehearsalStage,
  ConfigRehearseRequest,
  ConfigRehearseResponse,
} from "@agentrail/contracts";

/** `.factory/` as the running coordinator loaded it against what is saved on disk now. */
export interface ConfigRevisionStatus {
  running: string;
  saved: string;
  inSync: boolean;
  changedPaths: string[];
  loadedAt: string;
}

export type ConfigTreeWithRevision = ConfigTreeResponse & { revision?: ConfigRevisionStatus };
