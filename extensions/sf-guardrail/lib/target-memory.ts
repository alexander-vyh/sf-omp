/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Target orgs that earlier tool calls left in a shell.
 *
 * OMP keeps one shell per agent, and another environment for `eval`, for the
 * life of the session. An allowed call adds its targets at once. A target is
 * forgotten only when a call that ran alone and succeeded certainly replaced it,
 * so a doubt costs a prompt, not a miss. The session record says how a call
 * ended; the guardrail itself only acts before a call runs.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { tokenizeSimpleCommands } from "./bash-ast.ts";
import { settingsIn } from "./command-wrappers.ts";
import { evalCellCommands } from "./eval-cell.ts";
import {
  addTargets,
  TARGET_VARIABLE,
  targetsClearedByCell,
  targetsLastingAfterCell,
  type TargetSetting,
} from "./shell-targets.ts";

interface RunningCall {
  exported: TargetSetting[];
  /** Saved defaults that this call may write while others are judged. */
  configured: string[];
  /** Variables this call replaces or clears if it succeeds. */
  replaced: string[];
  /** Whether no other call shared the shell with it. */
  alone: boolean;
  /** The `eval` call that made this one, whose result covers it. */
  parentId?: string;
}

interface Shell {
  settings: TargetSetting[];
  running: Map<string, RunningCall>;
}

/** The parts of the session record that say how earlier calls ended. */
type Session = Pick<ExtensionContext["sessionManager"], "getSessionId" | "getEntries">;

interface ToolCall {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input?: unknown;
}

const shells = new Map<string, Shell>();

export function possibleTargets(session: Session, toolName: string): readonly string[] {
  const shell = shells.get(`${toolName}:${session.getSessionId()}`);
  if (!shell) return [];
  settle(shell, session);
  const configured = [...shell.running.values()].flatMap((call) => call.configured);
  return addTargets([], [...shell.settings.map(({ org }) => org), ...configured]);
}

/** Record a call that is about to run. */
export function callStarted(session: Session, event: ToolCall): void {
  const call = readCall(event.toolName, event.input as Record<string, unknown> | undefined);
  if (!call) return;
  const key = `${event.toolName}:${session.getSessionId()}`;
  const shell = shells.get(key) ?? { settings: [], running: new Map() };
  const relevant = call.exported.length + call.configured.length + call.replaced.length > 0;
  if (!relevant && shell.settings.length === 0) return;
  shells.set(key, shell);
  settle(shell, session);
  // Calls in one message start from the same shell and end in no known order.
  for (const other of shell.running.values()) other.alone = false;
  shell.running.set(event.toolCallId, {
    ...call,
    alone: shell.running.size === 0,
    parentId: event.parentToolCallId,
  });
  shell.settings = merge(shell.settings, call.exported);
}

/** A new prompt means that no earlier call is still running. */
export function callsAbandoned(session: Session): void {
  for (const toolName of ["bash", "eval"]) {
    const shell = shells.get(`${toolName}:${session.getSessionId()}`);
    if (!shell) continue;
    settle(shell, session);
    shell.running.clear();
  }
}

/** Take finished calls off the running list, and forget what they replaced. */
function settle(shell: Shell, session: Session): void {
  if (shell.running.size === 0) return;
  const succeeded = new Map<string, boolean>();
  for (const entry of session.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    succeeded.set(entry.message.toolCallId, !entry.message.isError);
  }
  for (const [callId, call] of shell.running) {
    const own = succeeded.get(callId);
    // A nested call has no result of its own, so whether it succeeded is unknown.
    if (own === undefined && !succeeded.has(call.parentId ?? "")) continue;
    shell.running.delete(callId);
    if (!own || !call.alone || call.replaced.length === 0) continue;
    const kept = shell.settings.filter(({ variable }) => !call.replaced.includes(variable));
    shell.settings = merge(kept, call.exported);
  }
}

function merge(current: TargetSetting[], added: TargetSetting[]): TargetSetting[] {
  const same = (a: TargetSetting, b: TargetSetting) => a.variable === b.variable && a.org === b.org;
  return [...current.filter((item) => !added.some((next) => same(item, next))), ...added];
}

function readCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
): Omit<RunningCall, "alone"> | undefined {
  if (toolName === "bash" && typeof input?.command === "string") {
    // These run in a shell of their own.
    if (input.async || input.name || input.pty) return undefined;
    return { ...settingsIn(input.command), replaced: replacedBy(input.command) };
  }
  if (toolName !== "eval" || typeof input?.code !== "string") return undefined;
  const shell = evalCellCommands(input.code, String(input.language)).commands.map(settingsIn);
  return {
    exported: [
      ...targetsLastingAfterCell(input.code),
      ...shell.flatMap(({ exported }) => exported),
    ],
    configured: shell.flatMap(({ configured }) => configured),
    replaced: input.reset
      ? ["SF_TARGET_ORG", "SFDX_DEFAULTUSERNAME"]
      : targetsClearedByCell(input.code),
  };
}

/** `export …` or `unset …` as the first statement, which runs whatever follows. */
const LEADING = /^\s*(?:export|unset)\s[^\n;&|<>()`]*(?=$|[\n;]|&&|\|\|)/;
/** A single `&` puts its whole list in the background. */
const BACKGROUND = /(?<![&>])&(?![&>])/;

/** Variables that `command` certainly changes in the shell itself when it succeeds. */
function replacedBy(command: string): string[] {
  const text = command.replace(/\\\r?\n/g, " ");
  if (BACKGROUND.test(text)) return [];
  // In a plain `a && b && c` that succeeds, every part ran.
  const statements = /[;\n|(){}`]/.test(text) ? LEADING.exec(text) : text.split("&&");
  return [...(statements ?? [])].flatMap((statement) => {
    const { head, args } = tokenizeSimpleCommands(statement)[0]?.tokens ?? { head: "", args: [] };
    if ((head !== "export" && head !== "unset") || args.some((arg) => arg.startsWith("-"))) {
      return [];
    }
    return args.flatMap((arg) => {
      const [, variable, org] = TARGET_VARIABLE.exec(arg) ?? [];
      // `export SF_TARGET_ORG` without a value keeps the one it has.
      return variable && (head === "unset" || org !== undefined) ? variable : [];
    });
  });
}
