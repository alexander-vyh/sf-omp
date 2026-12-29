/* SPDX-License-Identifier: Apache-2.0 */
/**
 * One decision for a shell call that runs several risky commands.
 *
 * The call runs or does not run as a unit, so approving one command must not
 * carry the others along. The approval covers exactly this set of commands.
 */
import { fingerprintText } from "./fingerprint.ts";
import type { ClassifiedDecision } from "./types.ts";

const MAX_LISTED = 20;

/**
 * The decision that speaks for the call: a block, else a production target, so
 * auto-approval settings judge the call by its riskiest part.
 */
export function leadDecision(
  decisions: readonly ClassifiedDecision[],
): ClassifiedDecision | undefined {
  return (
    decisions.find((item) => item.action === "block") ??
    decisions.find((item) => item.orgType === "production") ??
    decisions[0]
  );
}

export function combineDecisions(
  decisions: readonly ClassifiedDecision[],
): ClassifiedDecision | undefined {
  const lead = leadDecision(decisions);
  if (!lead || lead.action === "block") return lead;

  const scopes = new Map(decisions.map((item) => [scopeKey(item), item]));
  if (scopes.size === 1) return lead;

  const fingerprint = `set=${fingerprintText([...scopes.keys()].sort().join("\n"))}`;
  scopes.delete(scopeKey(lead));
  const others = [...scopes.values()].map((item) => {
    const title = item.promptTitle ?? item.ruleId;
    const org = item.orgAlias && !title.includes(item.orgAlias) ? ` (${item.orgAlias})` : "";
    const what = item.orgCommand ?? (item.feature === "policies" ? item.subject : undefined);
    return [`${title}${org}`, what].filter(Boolean).join(": ");
  });
  const calls = new Set(decisions.map((item) => item.orgCall ?? scopeKey(item))).size;
  const listed = others.slice(0, MAX_LISTED);
  if (others.length > MAX_LISTED) listed.push(`…and ${others.length - MAX_LISTED} more`);
  return {
    ...lead,
    subject: decisions[0].subject,
    fingerprint,
    reason: `${lead.reason}\n\n${calls === 1 ? "It may instead run as" : "The same call also runs"}:\n${listed.map((item) => `  ${item}`).join("\n")}`,
    approvalScope: {
      fingerprint,
      label:
        calls === 1
          ? `this command against ${others.length + 1} possible orgs`
          : `these ${calls} risky commands together`,
      riskTier: lead.approvalScope?.riskTier,
      operationFamily: lead.approvalScope?.operationFamily,
    },
  };
}

function scopeKey(item: ClassifiedDecision): string {
  return `${item.ruleId}=${item.fingerprint}`;
}
