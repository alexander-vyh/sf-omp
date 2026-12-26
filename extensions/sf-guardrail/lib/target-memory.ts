/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Target orgs that earlier tool calls left in a shell.
 *
 * OMP keeps one shell per agent, and another environment for `eval`, for the
 * life of the session. An allowed call adds its targets at once. A target is
 * forgotten only when a call certainly replaced it, succeeded, and overlapped no
 * other call that sets one, so a doubt costs a prompt, not a miss. The session
 * record says how a call ended; the guardrail itself only acts before a call runs.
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
import { targetsLoadedBy } from "./target-files.ts";

interface RunningCall {
  exported: TargetSetting[];
  /** Saved defaults that this call may write while others are judged. */
  configured: string[];
  /** Variables this call replaces or clears if it succeeds. */
  replaced: string[];
  /** Whether no other call that sets a target shared the shell with it. */
  alone: boolean;
  /** Where its results start in the session record. Some providers reuse call ids. */
  from: number;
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

const TOOLS = ["bash", "eval"];
const shells = new Map<string, Shell>();

export function possibleTargets(session: Session, toolName: string): readonly string[] {
  const running: RunningCall[] = [];
  for (const tool of TOOLS) {
    const shell = shells.get(`${tool}:${session.getSessionId()}`);
    if (!shell) continue;
    settle(shell, session);
    running.push(...shell.running.values());
  }
  const settings = shells.get(`${toolName}:${session.getSessionId()}`)?.settings ?? [];
  return addTargets(
    [],
    // Every tool reads the saved default from the same file.
    [...settings.map(({ org }) => org), ...running.flatMap(({ configured }) => configured)],
  );
}

/** Record a call that is about to run in `cwd`. */
export function callStarted(session: Session, event: ToolCall, cwd: string): void {
  const call = readCall(event.toolName, event.input as Record<string, unknown> | undefined, cwd);
  if (!call || call.exported.length + call.configured.length + call.replaced.length === 0) return;
  const key = `${event.toolName}:${session.getSessionId()}`;
  const shell = shells.get(key) ?? { settings: [], running: new Map() };
  shells.set(key, shell);
  settle(shell, session);
  // Overlapping calls start from the same shell, and the last one to end wins.
  const others = [...shell.running.values()].filter(
    ({ exported, replaced }) => exported.length + replaced.length > 0,
  );
  for (const other of others) other.alone = false;
  shell.running.set(event.toolCallId, {
    ...call,
    alone: others.length === 0,
    from: session.getEntries().length,
    parentId: event.parentToolCallId,
  });
  shell.settings = merge(shell.settings, call.exported);
}

/** A new prompt means that no earlier call is still running, except in the background. */
export function callsAbandoned(session: Session): void {
  for (const tool of TOOLS) {
    const shell = shells.get(`${tool}:${session.getSessionId()}`);
    if (!shell) continue;
    const { background } = settle(shell, session);
    for (const [callId, { parentId = "" }] of shell.running) {
      if (!background.has(callId) && !background.has(parentId)) shell.running.delete(callId);
    }
  }
}

/** Take finished calls off the running list, and forget what they replaced. */
function settle(shell: Shell, session: Session): { background: Set<string> } {
  const background = new Set<string>();
  if (shell.running.size === 0) return { background };
  const ends = new Map<string, { at: number; succeeded: boolean }>();
  for (const [at, entry] of session.getEntries().entries()) {
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const { toolCallId, isError, details } = entry.message;
      // OMP answers for a slow call before it ends, and adds a `job_result` when it does.
      if (jobState(details) === "running") background.add(toolCallId);
      else ends.set(toolCallId, { at, succeeded: !isError });
    } else if (entry.type === "custom" && entry.customType === "job_result") {
      const job = entry.data as { toolCallId?: string; result?: { details?: unknown } } | undefined;
      const succeeded = jobState(job?.result?.details) === "completed";
      if (job?.toolCallId) ends.set(job.toolCallId, { at, succeeded });
    }
  }
  for (const [callId, call] of shell.running) {
    const endOf = (id: string) => {
      const end = ends.get(id);
      return end && end.at >= call.from ? end : undefined;
    };
    const own = endOf(callId);
    // A nested call has no result of its own, so whether it succeeded is unknown.
    if (!own && !endOf(call.parentId ?? "")) continue;
    shell.running.delete(callId);
    if (!own?.succeeded || !call.alone || call.replaced.length === 0) continue;
    const kept = shell.settings.filter(({ variable }) => !call.replaced.includes(variable));
    shell.settings = merge(kept, call.exported);
  }
  return { background };
}

/** `running`, `completed`, `failed` or `cancelled` for a call that moved to the background. */
function jobState(details: unknown): string | undefined {
  return (details as { async?: { state?: string } } | undefined)?.async?.state;
}

function merge(current: TargetSetting[], added: TargetSetting[]): TargetSetting[] {
  const all = new Map<string, TargetSetting>();
  for (const item of [...current, ...added]) {
    const key = `${item.variable}=${item.org}`;
    // Newest last.
    all.delete(key);
    all.set(key, item);
  }
  return [...all.values()];
}

function readCall(
  toolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string,
): Pick<RunningCall, "exported" | "configured" | "replaced"> | undefined {
  if (toolName === "bash" && typeof input?.command === "string") {
    // These run in a shell of their own.
    if (input.async || input.name || input.pty) return undefined;
    return { ...settingsOf([input.command], cwd), replaced: replacedBy(input.command) };
  }
  if (toolName !== "eval" || typeof input?.code !== "string") return undefined;
  const { code, reset, language } = input;
  // `sh()` keeps a shell of its own, apart from the environment of each kernel.
  const inKernel = (variable: string) => `${String(language)}:${variable}`;
  const shell = settingsOf(evalCellCommands(code, String(language)).commands, cwd);
  const cleared = reset ? ["SF_TARGET_ORG", "SFDX_DEFAULTUSERNAME"] : targetsClearedByCell(code);
  const alone = /^\s*(?:await\s+|print\()?sh\(\s*(["'])([^"'\\\n]*)\1\s*\){1,2};?\s*$/.exec(code);
  return {
    exported: [
      ...targetsLastingAfterCell(code).map(({ variable, org }) => ({
        variable: inKernel(variable),
        org,
      })),
      ...shell.exported,
    ],
    configured: shell.configured,
    replaced: [...cleared.map(inKernel), ...(alone ? replacedBy(alone[2]) : [])],
  };
}

function settingsOf(commands: readonly string[], cwd: string) {
  const all = commands.flatMap((command) => [settingsIn(command), targetsLoadedBy(command, cwd)]);
  return {
    exported: all.flatMap(({ exported }) => exported),
    configured: all.flatMap(({ configured }) => configured),
  };
}

/** `export …` or `unset …` as the first statement, which runs whatever follows. */
const LEADING = /^\s*(?:export|unset)\s[^\n;&|<>(){}`]*(?=$|[\n;]|&&|\|\|)/;
/** A single `&` puts its whole list in the background. */
const BACKGROUND = /(?<![&>])&(?![&>])/;

/** Variables that `command` certainly changes in the shell itself when it succeeds. */
function replacedBy(command: string): string[] {
  const text = command.replace(/\\\r?\n/g, " ");
  if (BACKGROUND.test(text)) return [];
  // In a plain `a && b && c` that succeeds, every part ran.
  const plain = !/[;\n|(){}`]/.test(text);
  const statements = tokenizeSimpleCommands(plain ? text : (LEADING.exec(text)?.[0] ?? ""));
  return (plain ? statements : statements.slice(0, 1)).flatMap(({ tokens: { head, args } }) => {
    if ((head !== "export" && head !== "unset") || args.some((arg) => arg.startsWith("-"))) {
      return [];
    }
    return args.flatMap((arg) => {
      const [, variable, org] = TARGET_VARIABLE.exec(arg) ?? [];
      // `export SF_TARGET_ORG` without a value keeps the one it has.
      return variable && (org === undefined) === (head === "unset") ? variable : [];
    });
  });
}
