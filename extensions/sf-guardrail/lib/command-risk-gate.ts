/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Command risk gate.
 *
 * Owns strict temp-cleanup auto-allow and dangerous-command matching for shell
 * Safety Subjects. Custom allowedPatterns intentionally short-circuit later
 * command/org-aware gates to preserve existing commandGate semantics.
 */
import { matches } from "./bash-ast.ts";
import { fingerprintCommand, fingerprintPath } from "./fingerprint.ts";
import { evaluateCommand } from "./command-gate.ts";
import { effectiveCommands } from "./command-wrappers.ts";
import {
  resolveAgentBrowserOrgContext,
  resolveAgentBrowserOrgContextWithLookup,
  resolveOrgContext,
  resolveOrgContextWithLookup,
} from "./org-context.ts";
import { behaviorToAction, resolveRuleBehavior } from "./rule-behavior.ts";
import { safetyEnvelopeForCommand } from "./safety-envelope.ts";
import { detectSafeTempCleanup } from "./temp-cleanup.ts";
import type { ClassifiedDecision, GuardrailConfig, ShellCommandSafetySubject } from "./types.ts";

const ORG_DELETE = { cmd: "sf", subCmd: ["org", "delete"] };

export type CommandRiskResult =
  { kind: "decision"; decision: ClassifiedDecision } | { kind: "allowListed" };

export function evaluateCommandRisk(
  subject: ShellCommandSafetySubject,
  cwd: string,
  config: GuardrailConfig,
  sessionId?: string,
): CommandRiskResult | undefined {
  const safeCleanup = detectSafeTempCleanup(subject.command);
  if (safeCleanup) {
    return {
      kind: "decision",
      decision: {
        ruleId: "safe-temp-cleanup",
        feature: "commandGate",
        action: "allow",
        reason: `Strict OS temp cleanup auto-allowed: ${safeCleanup.path}`,
        promptTitle: "Strict OS temp cleanup",
        fingerprint: fingerprintPath(safeCleanup.realPath),
        subject: subject.command,
      },
    };
  }

  const outcome = evaluateCommand(subject.command, config.commandGate);
  if (!outcome) return undefined;
  if (outcome.action === "allow") return { kind: "allowListed" };

  const behavior = outcome.action === "autodeny" ? "block" : resolveRuleBehavior(outcome.matched);
  const action = behaviorToAction(behavior);
  if (!action) return undefined;

  if (action === "block") {
    return {
      kind: "decision",
      decision: {
        ruleId: outcome.matched.id,
        feature: "commandGate",
        action,
        reason: `Blocked: ${outcome.matched.description ?? outcome.matched.pattern}`,
        fingerprint: fingerprintCommand(subject.command),
        subject: subject.command,
      },
    };
  }

  const orgDeletes =
    outcome.matched.id === "sf-org-delete"
      ? effectiveCommands(subject.command, subject.targets).filter(({ tokens }) =>
          matches(tokens, ORG_DELETE),
        )
      : [];
  const orgCommand = orgDeletes[0]?.source ?? subject.command;
  const org =
    outcome.matched.id === "sf-org-delete"
      ? resolveOrgContext(orgCommand, cwd, config.productionAliases)
      : outcome.matched.id === "agent-browser-direct"
        ? resolveAgentBrowserOrgContext(subject.command, cwd, config.productionAliases, sessionId)
        : undefined;
  // An approval for "deleting this org" must not carry other risky commands along.
  const others = outcome.action === "confirm" ? outcome.others : [];
  const deletesNamed = subject.command.match(/\borg[\s:]+delete\b/g)?.length ?? 0;
  const alone = others.length === 0 && orgDeletes.length === 1 && deletesNamed === 1;
  const scope = safetyEnvelopeForCommand(
    outcome.matched.id,
    alone ? orgCommand : subject.command,
    alone ? org : undefined,
  );
  return {
    kind: "decision",
    decision: {
      ruleId: outcome.matched.id,
      feature: "commandGate",
      action: "confirm",
      reason: [
        `Dangerous command: ${outcome.matched.description ?? outcome.matched.pattern}`,
        ...others.map((item) => `Also: ${item.description ?? item.pattern}`),
        ...orgDeletes.slice(1).map((item) => `Also deletes an org: ${item.source}`),
      ].join("\n"),
      promptTitle: `⚠ ${outcome.matched.description ?? outcome.matched.pattern}`,
      fingerprint: scope.fingerprint,
      subject: subject.command,
      approvalScope: scope,
      orgAlias: org?.alias,
      orgType: org?.type,
      orgId: org?.orgId,
      orgUsername: org?.username,
      orgResolutionGuessed: org?.guessed,
      orgResolutionSource: org?.source,
      orgTargetExplicit: org?.explicit,
      orgCommand: org ? orgCommand : undefined,
    },
  };
}

export async function evaluateCommandRiskWithOrgLookup(
  subject: ShellCommandSafetySubject,
  cwd: string,
  config: GuardrailConfig,
  sessionId?: string,
): Promise<CommandRiskResult | undefined> {
  const fast = evaluateCommandRisk(subject, cwd, config, sessionId);
  if (fast?.kind !== "decision") return fast;

  const decision = fast.decision;
  if (
    (decision.ruleId !== "sf-org-delete" && decision.ruleId !== "agent-browser-direct") ||
    !decision.orgResolutionGuessed ||
    !decision.orgCommand
  ) {
    return fast;
  }

  const refinedOrg =
    decision.ruleId === "agent-browser-direct"
      ? await resolveAgentBrowserOrgContextWithLookup(
          decision.orgCommand,
          cwd,
          config.productionAliases,
          sessionId,
        )
      : await resolveOrgContextWithLookup(decision.orgCommand, cwd, config.productionAliases);
  const scope =
    decision.approvalScope?.riskTier === "local_dangerous_exact"
      ? decision.approvalScope
      : safetyEnvelopeForCommand(decision.ruleId, decision.orgCommand, refinedOrg);
  return {
    kind: "decision",
    decision: {
      ...decision,
      fingerprint: scope.fingerprint,
      approvalScope: scope,
      orgAlias: refinedOrg.alias,
      orgType: refinedOrg.type,
      orgId: refinedOrg.orgId,
      orgUsername: refinedOrg.username,
      orgResolutionGuessed: refinedOrg.guessed,
      orgResolutionSource: refinedOrg.source,
      orgTargetExplicit: refinedOrg.explicit,
    },
  };
}
