/* SPDX-License-Identifier: Apache-2.0 */
import { once } from "node:events";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { describe, expect, it } from "vitest";
import {
  OPERATOR_AUTO_APPROVE_ENV,
  OPERATOR_AUTO_APPROVE_VALUE,
  confirmDecision,
  isOperatorAutoApproveEnabled,
} from "../lib/hitl.ts";

type ConfirmContext = Parameters<typeof confirmDecision>[0];

function ctxWithApproval(approve: NonNullable<ExtensionUIContext["approve"]>): ConfirmContext {
  return {
    hasUI: true,
    ui: { approve },
  } as unknown as ConfirmContext;
}

function ctxWithSelection(
  selection: string | undefined,
  hasUI = true,
  onChoices?: (choices: string[]) => void,
): ConfirmContext {
  return {
    hasUI,
    ui: {
      select: async (_title: string, choices: string[]) => {
        onChoices?.(choices);
        return selection;
      },
      notify: () => undefined,
      setStatus: () => undefined,
    },
  } as unknown as ConfirmContext;
}

describe("confirmDecision", () => {
  const base = {
    title: "Test gate",
    detail: "Dangerous command: rm -rf tmp",
    timeoutMs: 120000,
    escapeHatchEnv: "SF_GUARDRAIL_ALLOW_HEADLESS_TEST",
  };

  it("allows once when selected", async () => {
    await expect(confirmDecision(ctxWithSelection("Allow once"), base)).resolves.toEqual({
      outcome: "allow_once",
    });
  });

  it("allows for the current session when selected", async () => {
    const result = await confirmDecision(ctxWithSelection("Allow for this session"), base);
    expect(result.outcome).toBe("allow_session");
  });

  it("returns actionable block reason when blocked", async () => {
    const result = await confirmDecision(ctxWithSelection("Block"), base);
    expect(result.outcome).toBe("block");
    if (result.outcome === "block") {
      expect(result.reason).toContain("Test gate");
      expect(result.reason).toContain("/sf-guardrail audit");
    }
  });

  it("omits the session approval option when the envelope is allow-once only", async () => {
    let renderedChoices: string[] = [];
    await confirmDecision(
      ctxWithSelection("Allow once", true, (choices) => (renderedChoices = choices)),
      {
        ...base,
        allowSession: false,
      },
    );
    expect(renderedChoices).toEqual(["Allow once", "Block"]);
  });

  it("audits an expired OMP approval as a timeout even if the UI returns an allow", async () => {
    const detail = "Dangerous command\n\nSubject:\n- fixture --target example";
    const ctx = ctxWithApproval(async (prompt, options) => {
      expect(prompt.compact).toContain(detail);
      expect(options?.timeout).toBe(base.timeoutMs);
      options?.onTimeout?.();
      return "once";
    });

    await expect(confirmDecision(ctx, { ...base, detail })).resolves.toMatchObject({
      outcome: "timeout",
      reason: expect.stringContaining("Approval expired"),
    });
  });

  it("cancels a selector on expiry instead of letting it submit the highlighted choice", async () => {
    const ctx = {
      hasUI: true,
      ui: {
        select: async (_title, [highlighted], options) => {
          // Generic selectors may auto-submit when given a timeout or
          // deliver a queued selection as their cancellation arrives.
          const signal = options?.signal;
          if (options?.timeout === undefined && signal && !signal.aborted) {
            await once(signal, "abort");
          }
          return highlighted;
        },
      },
    } satisfies { hasUI: boolean; ui: Pick<ConfirmContext["ui"], "select"> };

    await expect(
      confirmDecision(ctx as ConfirmContext, { ...base, timeoutMs: 5 }),
    ).resolves.toMatchObject({ outcome: "timeout" });
  });

  it("blocks a late OMP approval after the calling tool is cancelled", async () => {
    const call = new AbortController();
    const ctx = ctxWithApproval(async () => {
      call.abort();
      return "once";
    });

    await expect(confirmDecision(ctx, { ...base, signal: call.signal })).resolves.toMatchObject({
      outcome: "cancel",
    });
  });

  it("accepts explicit OMP session approval only for a session-scoped envelope", async () => {
    const ctx = ctxWithApproval(async () => "session");

    await expect(confirmDecision(ctx, base)).resolves.toEqual({ outcome: "allow_session" });
    await expect(confirmDecision(ctx, { ...base, allowSession: false })).resolves.toMatchObject({
      outcome: "block",
    });
  });

  it("operator auto-approve bypasses interactive prompts with an audited outcome", async () => {
    process.env[OPERATOR_AUTO_APPROVE_ENV] = OPERATOR_AUTO_APPROVE_VALUE;
    try {
      let renderedChoices: string[] | undefined;
      const result = await confirmDecision(
        ctxWithSelection("Block", true, (choices) => (renderedChoices = choices)),
        base,
      );
      expect(result.outcome).toBe("operator_auto_approve");
      expect(renderedChoices).toBeUndefined();
      expect(isOperatorAutoApproveEnabled()).toBe(true);
    } finally {
      delete process.env[OPERATOR_AUTO_APPROVE_ENV];
    }
  });

  it("operator auto-approve requires the exact opt-in value", () => {
    process.env[OPERATOR_AUTO_APPROVE_ENV] = "1";
    try {
      expect(isOperatorAutoApproveEnabled()).toBe(false);
    } finally {
      delete process.env[OPERATOR_AUTO_APPROVE_ENV];
    }
  });

  it("headless blocks without escape hatch", async () => {
    delete process.env.SF_GUARDRAIL_ALLOW_HEADLESS_TEST;
    const result = await confirmDecision(ctxWithSelection(undefined, false), base);
    expect(result.outcome).toBe("headless_block");
  });

  it("headless passes with escape hatch", async () => {
    process.env.SF_GUARDRAIL_ALLOW_HEADLESS_TEST = "1";
    try {
      const result = await confirmDecision(ctxWithSelection(undefined, false), base);
      expect(result.outcome).toBe("headless_pass");
    } finally {
      delete process.env.SF_GUARDRAIL_ALLOW_HEADLESS_TEST;
    }
  });
});
