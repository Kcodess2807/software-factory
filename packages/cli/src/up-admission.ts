/**
 * Team policy floors and budget admission in `factory up` (P2-40a, ADR-0019).
 *
 * - **Compile under the team policy.** The coordinator compiles `.factory/` again whenever the
 *   engine's team policy changed (`CoordinatorOptions.compile`), so a `team_policy.set` reaches
 *   the next run, and a run started between a set and its compile is refused `stale_policy` and
 *   compiled again. `wireAdmission` gives it the compile, the same one `factory up` ran at start
 *   with the policy added: the same documents, agents and effectors.
 * - **One compile under a policy** (P2-R1 M1): `compileUnderPolicy` is that compile, and
 *   `factory validate --team-policy` compiles with it too, so the two agree by construction: the
 *   same template selection (the built-in workflows are compiled whether or not anything uses
 *   them, as on the coordinator), the same effectors (`effectorNames`), and the harness registry.
 * - **A built-in the policy refuses is left out** (P2-F82): the repository can't change it, so
 *   instead of failing every compile it is left out of the compiled factory (`leftOut`), with a
 *   warning naming it and the policy's rules (`warn`), and a submit or intake source naming it is
 *   refused with that reason. A repository workflow that `extends` it compiles on its own merits.
 * - **Admission** needs no wiring: `budgetPolicy()` from @agentrail/budgets admits, and the
 *   engine's budget book is part of its run domain. In team mode the engine reads the team policy
 *   through its `teamPolicy` option, the view of P2-47's policy domain (`wirePolicy`).
 *
 * The lead calls it in `up-agents.ts` where the coordinator is created:
 *
 * ```ts
 * const admission = wireAdmission({
 *   documents, loadAgent: agentLoader(factoryDir), effectors,
 *   warn: (message) => log.warn(message), // each built-in left out under a policy
 * });
 * const coordinator = createCoordinator({ engine, factory, estimator, history, scheduler, ...admission });
 * ```
 */
import { defaultHarnessModel } from "@agentrail/agent-stage";
import type { TeamPolicyImpact } from "@agentrail/contracts";
import { LINEAR_EFFECTOR_SHAPES } from "@agentrail/linear";
import {
  type CompiledFactory,
  type CompileError,
  type CompileOptions,
  type CoordinatorOptions,
  compileFactory,
  type FactoryDocument,
  type LeftOutBuiltin,
  type LoadAgent,
  type Result,
  type TeamPolicyView,
} from "@agentrail/workflow";
import { EFFECTOR_SHAPES } from "./up-agents.ts";

export type AdmissionWiring = Required<Pick<CoordinatorOptions, "compile">>;

export type AdmissionInput = {
  /** `.factory/`'s documents, as `factory up` read them at start. */
  documents: readonly FactoryDocument[];
  /** The agent loader `factory up` compiles with (`agentLoader(factoryDir)`). */
  loadAgent: LoadAgent;
  /** The effector names `factory up` compiles with (`effectorNames`). */
  effectors: readonly string[];
  /** Whether to compile the built-in templates too, as `factory up` did at start. Default: true. */
  builtins?: boolean;
  /**
   * Told once per compile of each built-in workflow the team policy refuses and so leaves out
   * (P2-F82), with a sentence naming the built-in and the policy's rules.
   */
  warn?: (message: string) => void;
};

/**
 * The effector names `factory up` compiles with: GitHub's, and Linear's where factory.yaml
 * configures Linear (P2-34), as `up-agents.ts` chooses them.
 */
export function effectorNames(documents: readonly FactoryDocument[]): string[] {
  const factory = documents.find((d) => (d.data as { kind?: unknown } | null)?.kind === "Factory")
    ?.data as { spec?: { integrations?: { linear?: unknown } } } | undefined;
  const extra = factory?.spec?.integrations?.linear ? LINEAR_EFFECTOR_SHAPES : [];
  return [...EFFECTOR_SHAPES, ...extra].map((e) => e.name);
}

/**
 * The coordinator's compile under a team policy (P2-R1 M1): `factory up`'s documents, agents and
 * effectors, the built-in templates as compile includes them by default, and the harness registry
 * the executor picks a stage's model from when no layer names one (P2-R1 H4). A built-in the
 * policy refuses is left out, not an error (P2-F82): `input.warn` and `report.onLeftOut` hear
 * each. `report` only names the policy in messages and hears each raise and each built-in left
 * out, for `factory validate`; it changes nothing compile decides.
 */
export function compileUnderPolicy(
  input: AdmissionInput,
  policy: TeamPolicyView,
  report: Pick<CompileOptions, "onFloor" | "onLeftOut" | "onWorkflow" | "policyLabel"> = {},
): Promise<Result<CompiledFactory, CompileError[]>> {
  const onLeftOut =
    input.warn === undefined && report.onLeftOut === undefined
      ? undefined
      : (left: LeftOutBuiltin) => {
          // The caller's sink names the command (`factory up: …`); the message is the sentence.
          input.warn?.(left.message);
          report.onLeftOut?.(left);
        };
  return compileFactory(input.documents, {
    loadAgent: input.loadAgent,
    effectors: input.effectors,
    ...(input.builtins === undefined ? {} : { builtins: input.builtins }),
    teamPolicy: policy,
    harnessModel: defaultHarnessModel,
    ...(report.onFloor === undefined ? {} : { onFloor: report.onFloor }),
    ...(report.onWorkflow === undefined ? {} : { onWorkflow: report.onWorkflow }),
    ...(onLeftOut === undefined ? {} : { onLeftOut }),
    ...(report.policyLabel === undefined ? {} : { policyLabel: report.policyLabel }),
  });
}

/** The configured repositories share this coordinator's workflow and overlay catalog. */
export async function previewPolicy(
  input: AdmissionInput,
  repos: readonly string[],
  policy: TeamPolicyView,
): Promise<TeamPolicyImpact[]> {
  const impacts: TeamPolicyImpact[] = [];
  const location = (file: string, path: string) => `${file}${path ? `#${path}` : ""}`;
  await compileUnderPolicy(input, policy, {
    onWorkflow({ workflow, errors, raises }) {
      const reasons = errors.map((e) => `${location(e.file, e.path)} (${e.code}) ${e.message}`);
      const raised = raises.map(
        (r) =>
          `${location(r.file, r.path)} (${r.floor}) ${r.subject}: ` +
          `${JSON.stringify(r.from) ?? "unset"} → ${JSON.stringify(r.to) ?? "unset"}`,
      );
      for (const repo of repos) {
        if (reasons.length) impacts.push({ repo, workflow, status: "refused", reasons });
        else if (raised.length) impacts.push({ repo, workflow, status: "raised", raised });
        else impacts.push({ repo, workflow, status: "ok" });
      }
    },
  });
  return impacts;
}

export function wireAdmission(input: AdmissionInput): AdmissionWiring {
  return { compile: (policy: TeamPolicyView) => compileUnderPolicy(input, policy) };
}
