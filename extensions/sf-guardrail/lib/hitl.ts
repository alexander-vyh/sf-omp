/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Human-in-the-loop confirmation for sf-guardrail.
 *
 *   - Interactive mode uses OMP's approval dialog, with session approval only
 *     when the Safety Envelope permits it. Timeout equals block.
 *   - Operator auto-approve mode → env-only process opt-in allows confirm-class
 *     decisions with audit in both interactive and headless sessions.
 *   - Headless mode → env escape hatch allows pass-through with an audit
 *     warning; otherwise block. Never fail-open silently.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionApprovalAnswer,
  ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

export type ConfirmResult =
  | { outcome: "allow_once" }
  | { outcome: "allow_session" }
  | { outcome: "operator_auto_approve" }
  | { outcome: "block"; reason: string }
  | { outcome: "timeout"; reason: string }
  | { outcome: "cancel"; reason: string }
  | { outcome: "headless_pass" }
  | { outcome: "headless_block"; reason: string };

export interface ConfirmOptions {
  title: string;
  detail: string;
  timeoutMs: number;
  escapeHatchEnv: string;
  signal?: AbortSignal;
  allowSession?: boolean;
}

export const OPERATOR_AUTO_APPROVE_ENV = "SF_GUARDRAIL_OPERATOR_AUTO_APPROVE";
export const OPERATOR_AUTO_APPROVE_VALUE = "allow-confirm-actions-for-this-process";

const ALLOW_ONCE_LABEL = "Allow once";
const ALLOW_SESSION_LABEL = "Allow for this session";
const BLOCK_LABEL = "Block";

export async function confirmDecision(
  ctx: ExtensionContext,
  options: ConfirmOptions,
): Promise<ConfirmResult> {
  if (isOperatorAutoApproveEnabled()) {
    return { outcome: "operator_auto_approve" };
  }

  if (!ctx.hasUI) {
    const envValue = process.env[options.escapeHatchEnv];
    if (envValue && envValue !== "0" && envValue.toLowerCase() !== "false") {
      return { outcome: "headless_pass" };
    }
    return {
      outcome: "headless_block",
      reason:
        `${options.title}\n\n${options.detail}\n\n` +
        `Blocked by sf-guardrail in headless mode. Set ${options.escapeHatchEnv}=1 to opt in.`,
    };
  }

  const timeoutSeconds = Math.ceil(options.timeoutMs / 1000);
  const header = `${options.title}\n\n${options.detail}\n\nApproval timeout: ${timeoutSeconds}s.`;
  const allowSession = options.allowSession !== false;
  const ui: typeof ctx.ui & Pick<ExtensionUIContext, "approve"> = ctx.ui;
  ui.setStatus?.("sf-guardrail", `Approval required: ${options.title}`);
  ui.notify?.(`sf-guardrail approval required: ${options.title}`, "warning");

  try {
    let timedOut = false;
    let answer: ExtensionApprovalAnswer | undefined;
    if (ui.approve) {
      answer = await ui.approve(
        {
          full: header,
          compact: header,
          ...(allowSession ? { session: ALLOW_SESSION_LABEL } : {}),
        },
        {
          timeout: options.timeoutMs,
          signal: options.signal,
          onTimeout: () => {
            timedOut = true;
          },
        },
      );
    } else {
      const choices = allowSession
        ? [ALLOW_ONCE_LABEL, ALLOW_SESSION_LABEL, BLOCK_LABEL]
        : [ALLOW_ONCE_LABEL, BLOCK_LABEL];
      // OMP's generic selector submits its highlighted choice on timeout.
      // Cancel the dialog instead of asking it to time out.
      const deadline = AbortSignal.timeout(Math.ceil(options.timeoutMs));
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      const picked = await ui.select(header, choices, { signal });
      timedOut = deadline.aborted;
      if (picked === ALLOW_ONCE_LABEL) answer = "once";
      if (picked === ALLOW_SESSION_LABEL) answer = "session";
      if (picked === BLOCK_LABEL) answer = "deny";
    }

    if (timedOut) {
      return {
        outcome: "timeout",
        reason: detailedBlockReason(
          `Approval expired after ${timeoutSeconds}s with no response`,
          options,
        ),
      };
    }
    if (options.signal?.aborted || answer === undefined) {
      return {
        outcome: "cancel",
        reason: detailedBlockReason("Approval was cancelled", options),
      };
    }
    if (answer === "once") return { outcome: "allow_once" };
    if (answer === "session" && allowSession) return { outcome: "allow_session" };
    return {
      outcome: "block",
      reason: detailedBlockReason(
        answer === "deny" ? "Blocked by user" : "Invalid approval",
        options,
      ),
    };
  } finally {
    ui.setStatus?.("sf-guardrail", undefined);
  }
}

export function isOperatorAutoApproveEnabled(): boolean {
  return process.env[OPERATOR_AUTO_APPROVE_ENV] === OPERATOR_AUTO_APPROVE_VALUE;
}

function detailedBlockReason(summary: string, options: ConfirmOptions): string {
  return `${summary} by sf-guardrail.\n\n${options.title}\n\n${options.detail}\n\nRun /sf-guardrail audit to inspect recent decisions, then retry if appropriate.`;
}
