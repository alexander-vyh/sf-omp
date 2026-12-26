/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Org-aware risk gate.
 *
 * Evaluates shell Safety Subjects against org-aware rules after the command
 * risk gate has had a chance to block, allow, or short-circuit.
 */
import { extractTargetOrg, matches } from "./bash-ast.ts";
import { combineDecisions } from "./combined-decision.ts";
import { effectiveCommands } from "./command-wrappers.ts";
import { fingerprintText } from "./fingerprint.ts";
import { evaluateOrgAware } from "./org-aware-gate.ts";
import { resolveOrgContext, resolveOrgContextWithLookup, type OrgContext } from "./org-context.ts";
import { behaviorToAction, resolveRuleBehavior } from "./rule-behavior.ts";
import { safetyEnvelopeForOrgAware } from "./safety-envelope.ts";
import { defaultPlace } from "./shell-targets.ts";
import type { ClassifiedDecision, GuardrailConfig, ShellCommandSafetySubject } from "./types.ts";

export function evaluateOrgAwareRisk(
  subject: ShellCommandSafetySubject,
  cwd: string,
  config: GuardrailConfig,
): ClassifiedDecision | undefined {
  const decisions: ClassifiedDecision[] = [];
  for (const { source: orgCommand } of effectiveCommands(subject.command, subject.targets)) {
    const org = resolveOrgContext(orgCommand, cwd, config.productionAliases);
    const decision = buildOrgAwareDecision(config, subject.command, orgCommand, org);
    if (decision) decisions.push(decision);
  }

  return combineDecisions(decisions);
}

/** Every org-aware decision in the call, in the order the commands appear. */
export async function evaluateOrgAwareRiskWithOrgLookup(
  subject: ShellCommandSafetySubject,
  cwd: string,
  config: GuardrailConfig,
): Promise<ClassifiedDecision[]> {
  const decisions: ClassifiedDecision[] = [];
  const orgs = new Map<string | undefined, OrgContext>();
  const judged = new Set<string>();
  for (const { source: orgCommand, tokens, call, via } of effectiveCommands(
    subject.command,
    subject.targets,
  )) {
    if (
      !config.orgAwareGate.rules.some(
        (rule) =>
          rule.match.tool === "bash" &&
          rule.enabled !== false &&
          resolveRuleBehavior(rule) !== "off" &&
          matches(tokens, rule.match.ast),
      )
    )
      continue;
    // Check matching risky commands even when the cached default is non-production.
    const target = extractTargetOrg(tokens);
    const org =
      orgs.get(target) ??
      (await resolveOrgContextWithLookup(orgCommand, cwd, config.productionAliases));
    orgs.set(target, org);
    // The default org and a target set earlier are often the same org.
    const reading = `${via}\0${call ?? orgCommand}\0${org.orgId ?? org.alias}`;
    if (judged.has(reading)) continue;
    judged.add(reading);
    // Only the first carries the whole call: copying it into each one is quadratic.
    const shown = decisions.length === 0 ? subject.command : orgCommand;
    const decision = buildOrgAwareDecision(config, shown, orgCommand, org);
    if (!decision) continue;
    if (via !== undefined) {
      decision.fingerprint += `|via=${fingerprintText(via)}`;
      if (decision.approvalScope) decision.approvalScope.fingerprint = decision.fingerprint;
    }
    decision.orgCall = call ?? orgCommand;
    if (decision.orgCall !== orgCommand) {
      decision.reason +=
        target && defaultPlace(target)
          ? `\n\nThe command names no org. Where it runs, that may mean ${target}. Add \`-o\` to say which org.`
          : `\n\nThe command names no org. An earlier SF_TARGET_ORG, \`sf config set\` or environment file may point it at ${target}. Add \`-o\` to say which org, or run \`unset SF_TARGET_ORG\` on its own to clear it.`;
    }
    decisions.push(decision);
  }
  return decisions;
}

function buildOrgAwareDecision(
  config: GuardrailConfig,
  fullCommand: string,
  orgCommand: string,
  org: OrgContext,
): ClassifiedDecision | undefined {
  const outcome = evaluateOrgAware(orgCommand, config.orgAwareGate.rules, org);
  if (!outcome) return undefined;

  const behavior = resolveRuleBehavior(outcome.rule);
  const action = behaviorToAction(behavior);
  if (!action) return undefined;

  const message = renderBlockMessage(outcome.rule.confirmMessage, {
    command: fullCommand,
    orgAlias: org.alias ?? "<unknown>",
    orgType: org.type,
  });
  const scope = safetyEnvelopeForOrgAware(outcome.rule.id, orgCommand, org);
  return {
    ruleId: outcome.rule.id,
    feature: "orgAwareGate",
    action,
    reason: org.guessed
      ? `${message}\n\nNote: sf-guardrail could not verify the target org type and is treating it as production.`
      : message,
    promptTitle: orgAwareTitle(outcome.rule.description, org),
    fingerprint: scope.fingerprint,
    subject: fullCommand,
    approvalScope: scope,
    orgAlias: org.alias,
    orgType: org.type,
    orgId: org.orgId,
    orgUsername: org.username,
    orgResolutionGuessed: org.guessed,
    orgResolutionSource: org.source,
    orgTargetExplicit: org.explicit,
    orgCommand,
  };
}

function orgAwareTitle(description: string | undefined, org: OrgContext): string {
  const tag = org.type.toUpperCase();
  const who = org.alias ? ` (${org.alias})` : "";
  const guessed = org.guessed ? " guessed" : "";
  const d = description ?? "Org-aware gate";
  return `⚠ ${tag}${guessed}${who}: ${d}`;
}

function renderBlockMessage(template: string | undefined, vars: Record<string, string>): string {
  const fallback = `Blocked by sf-guardrail.`;
  const source = template ?? fallback;
  return source.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? `{${name}}`);
}
