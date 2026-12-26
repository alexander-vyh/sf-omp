/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Risk gate for OMP `eval` cells.
 *
 * Runs every command a cell can start through the same gates as `bash` and
 * returns one decision for the whole cell, since the cell runs or does not run
 * as a unit. An approval covers one run: kernel variables and the default org
 * can change what identical source does next time.
 */
import { leadDecision } from "./combined-decision.ts";
import { settingsIn } from "./command-wrappers.ts";
import { evalCellCommands } from "./eval-cell.ts";
import { fingerprintText } from "./fingerprint.ts";
import { resolveOrgContextWithLookup } from "./org-context.ts";
import { addTargets, targetsLastingAfterCell, targetsPassedInCell } from "./shell-targets.ts";
import { defaultsOf, targetsLoadedBy } from "./target-files.ts";
import type { ClassifiedDecision, EvalCellSafetySubject, GuardrailConfig } from "./types.ts";

/** A literal working directory, as in `cwd="other-project"` or `os.chdir("other-project")`. */
const DIRECTORY = /(?:\bcwd["']?\s*[=:]|\bchdir\()\s*(?:Path\()?["']([^"'\n]+)["']/g;

export async function evaluateEvalCellRisk(
  subject: EvalCellSafetySubject,
  cwd: string,
  config: GuardrailConfig,
  evaluateShell: (
    command: string,
    targets: readonly string[],
  ) => Promise<ClassifiedDecision | undefined>,
): Promise<ClassifiedDecision | undefined> {
  const { commands, opaque } = evalCellCommands(subject.code, subject.language);
  // The cell's commands share its environment, so a target set by one counts for all.
  const set = commands.flatMap((command) => [settingsIn(command), targetsLoadedBy(command, cwd)]);
  const directories = [...subject.code.matchAll(DIRECTORY)].map(([, directory]) => directory);
  const targets = addTargets(subject.targets ?? [], [
    ...defaultsOf(directories, cwd),
    ...targetsPassedInCell(subject.code).map(({ org }) => org),
    ...targetsLastingAfterCell(subject.code).map(({ org }) => org),
    ...set.flatMap(({ exported }) => exported.map(({ org }) => org)),
    ...set.flatMap(({ configured }) => configured),
  ]);
  const decisions: ClassifiedDecision[] = [];
  for (const command of commands) {
    const decision = await evaluateShell(command, targets);
    if (decision && decision.action !== "allow") decisions.push(decision);
  }
  for (const command of opaque) {
    const org = await resolveOrgContextWithLookup(command, cwd, config.productionAliases);
    if (org.type !== "production") continue;
    decisions.push({
      ruleId: "eval-sf-opaque-prod",
      feature: "orgAwareGate",
      action: "confirm",
      reason:
        "This eval cell runs the Salesforce CLI with a command built at run time, so sf-guardrail cannot tell a read from a write. Later cells can reuse a helper it defines without another prompt. Spell the command out, or call it through tool.bash.",
      promptTitle: "⚠ eval runs a Salesforce command that cannot be read",
      fingerprint: "",
      subject: command,
      orgAlias: org.alias,
      orgType: org.type,
      orgId: org.orgId,
      orgUsername: org.username,
      orgResolutionGuessed: org.guessed,
      orgResolutionSource: org.source,
      orgTargetExplicit: org.explicit,
      orgCommand: command,
    });
  }

  const decision = leadDecision(decisions);
  if (!decision) return undefined;

  const fingerprint = `eval=${fingerprintText(subject.code)}`;
  const others = [...new Set(decisions.map((item) => item.subject))].filter(
    (command) => command !== decision.subject,
  );
  return {
    ...decision,
    fingerprint,
    reason: others.length
      ? `${decision.reason}\n\nThe same eval cell also runs:\n${others.map((command) => `  ${command}`).join("\n")}`
      : decision.reason,
    approvalScope: {
      fingerprint,
      label: "this run of this eval cell",
      detail: others.length ? `Also runs: ${others.join(" | ")}` : undefined,
      riskTier: "eval_cell_exact",
      operationFamily: "eval cell",
      allowSession: false,
    },
  };
}
