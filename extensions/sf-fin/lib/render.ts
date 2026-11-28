/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Human-facing SF Fin Result Card rendering (model text stays in `content`).
 *
 * The card is drawn flat on OMP's own tool tile (no inner box), like the Apex,
 * SOQL, and Flow cards. See fin-card.ts for the card shape and layout.
 */
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { UiNode } from "@oh-my-pi/pi-tui";
import {
  renderSfPiProgressText,
  type SfPiProgress,
} from "../../../lib/common/display/result-card.ts";
import { isRecord } from "./cards/helpers.ts";
import { isFinCard, renderFinCard } from "./fin-card.ts";

type Theme = Pick<ExtensionTheme, "fg" | "bg" | "bold">;

interface FinToolResult {
  content: readonly { type: string; text?: string }[];
  /** OMP hands render hooks the result's details untyped. */
  details?: unknown;
}

export function renderFinResult(
  result: FinToolResult,
  options: { expanded?: boolean; isPartial?: boolean },
  theme: Theme,
): UiNode {
  const details = isRecord(result.details) ? result.details : {};
  if (options.isPartial) {
    const progress = asProgress(details.progress);
    return new UiNode("ansi", {
      text: progress
        ? renderSfPiProgressText(progress, theme)
        : theme.fg("warning", `🐟 ${resultText(result) || "SF Fin running…"}`),
    });
  }
  const card = details.card;
  if (isFinCard(card)) return renderFinCard(card, options.expanded === true, theme);
  // No card (a result saved before cards existed): the model text, previewed when collapsed.
  return new UiNode("ansi", {
    text: theme.fg("toolOutput", resultText(result)),
    preview: options.expanded ? undefined : { lines: 10 },
  });
}

function resultText(result: FinToolResult): string {
  let text = "";
  for (const part of result.content) {
    if (part.type === "text" && part.text) text += `${text ? "\n" : ""}${part.text}`;
  }
  return text;
}

function asProgress(value: unknown): SfPiProgress | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<SfPiProgress>;
  return typeof candidate.phase === "string" ? (candidate as SfPiProgress) : undefined;
}
