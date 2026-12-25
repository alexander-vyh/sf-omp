/* SPDX-License-Identifier: Apache-2.0 */
/**
 * One decision for a shell call that runs several risky commands.
 *
 * The call runs or does not run as a unit, so approving one command must not
 * carry the others along. A block wins. Otherwise the approval covers exactly
 * this set of commands, and a production target leads so that auto-approval
 * settings judge the call by its riskiest part.
 */
import type { ClassifiedDecision } from "./types.ts";

export function combineDecisions(
  decisions: readonly ClassifiedDecision[],
): ClassifiedDecision | undefined {
  const lead =
    decisions.find((item) => item.action === "block") ??
    decisions.find((item) => item.orgType === "production") ??
    decisions[0];
  if (!lead || lead.action === "block") return lead;

  const scopes = new Map(decisions.map((item) => [`${item.ruleId}=${item.fingerprint}`, item]));
  if (scopes.size === 1) return lead;

  const fingerprint = [...scopes.keys()].sort().join(" + ");
  const others = [...scopes.values()].filter(
    (item) => item.ruleId !== lead.ruleId || item.fingerprint !== lead.fingerprint,
  );
  const listed = others.map((item) =>
    [item.promptTitle ?? item.ruleId, item.orgCommand].filter(Boolean).join(": "),
  );
  return {
    ...lead,
    fingerprint,
    reason: `${lead.reason}\n\nThe same call also runs:\n${listed.map((item) => `  ${item}`).join("\n")}`,
    approvalScope: {
      fingerprint,
      label: `these ${scopes.size} commands together`,
      riskTier: lead.approvalScope?.riskTier,
      operationFamily: lead.approvalScope?.operationFamily,
    },
  };
}
