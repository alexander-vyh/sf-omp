/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Safety Kernel bridge for sf-guardrail.
 *
 * This is the new caller-facing seam for risky-action evaluation. In this
 * first slice it delegates to the existing classifier unchanged so runtime
 * behavior stays stable while tests and future refactors move to the kernel
 * vocabulary from extensions/sf-guardrail/CONTEXT.md.
 *
 * Keep this module pure: no Pi Runtime UI, session, notification, or
 * persistence side effects belong here.
 */
import { combineDecisions } from "./combined-decision.ts";
import { evaluateCommandRiskWithOrgLookup } from "./command-risk-gate.ts";
import { evaluateEvalCellRisk } from "./eval-cell-risk-gate.ts";
import { evaluateFilePolicy } from "./file-policy-gate.ts";
import { evaluateOrgAwareRiskWithOrgLookup } from "./org-aware-risk-gate.ts";
import { evaluateNativeToolRiskWithOrgLookup } from "./native-tool-risk-gate.ts";
import { normalizeSafetySubject } from "./safety-subject.ts";
import { addTargets } from "./shell-targets.ts";
import { targetsAround } from "./target-files.ts";
import type { ClassifiedDecision, GuardrailConfig, ShellCommandSafetySubject } from "./types.ts";

export interface SafetyKernelInput {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  config: GuardrailConfig;
  sessionId?: string;
  projectTrusted?: boolean;
  /** Target orgs that earlier calls may have left in this tool's shell. */
  shellTargets?: readonly string[];
}
export type GuardrailDecision = ClassifiedDecision;

export async function evaluateSafety(
  input: SafetyKernelInput,
): Promise<GuardrailDecision | undefined> {
  const subject = normalizeSafetySubject(input.toolName, input.input, {
    sessionId: input.sessionId,
    cwd: input.cwd,
    projectTrusted: input.projectTrusted,
  });
  if (!subject) return undefined;

  if (subject.kind === "file") {
    return evaluateFilePolicy(subject, input.cwd, input.config);
  }

  if (subject.kind === "nativeTool") {
    return evaluateNativeToolRiskWithOrgLookup(subject, input.cwd, input.config);
  }

  if (subject.kind === "evalCell") {
    return evaluateEvalCellRisk(
      { ...subject, targets: input.shellTargets },
      input.cwd,
      input.config,
      (command, targets) =>
        evaluateShellCommand({ kind: "shellCommand", toolName: "eval", command, targets }, input),
    );
  }

  return evaluateShellCommand({ ...subject, targets: input.shellTargets }, input);
}

async function evaluateShellCommand(
  { targets = [], ...call }: ShellCommandSafetySubject,
  input: SafetyKernelInput,
): Promise<GuardrailDecision | undefined> {
  const subject = {
    ...call,
    targets: addTargets(targets, targetsAround(call.command, input.cwd)),
  };
  const commandRisk = await evaluateCommandRiskWithOrgLookup(
    subject,
    input.cwd,
    input.config,
    input.sessionId,
  );
  if (commandRisk?.kind === "allowListed") return undefined;
  // Only a dangerous-command confirmation leaves the org-aware rules to check.
  if (commandRisk && commandRisk.decision.action !== "confirm") return commandRisk.decision;

  const orgRisks = await evaluateOrgAwareRiskWithOrgLookup(subject, input.cwd, input.config);
  return combineDecisions(commandRisk ? [commandRisk.decision, ...orgRisks] : orgRisks);
}
