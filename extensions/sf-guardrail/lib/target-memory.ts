/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Target orgs left in a shell by earlier tool calls.
 *
 * Lives as long as the process, keyed by session and tool. It forgets a target
 * only when a call certainly replaces it, so a doubt costs a prompt, not a miss.
 */
import { tokenizeSimpleCommands } from "./bash-ast.ts";
import { exportedTargets } from "./command-wrappers.ts";
import { addTargets, TARGET_VARIABLE, targetsSetInCell } from "./shell-targets.ts";

/** A first statement that runs in the shell itself, not in a subshell or branch. */
const LEADING = /^\s*(?:export|unset)\s[^\n;&|<>()`]*(?:$|[\n;]|&&|\|\|)/;

/** Whether a call certainly replaces or clears the target before anything else runs. */
function replacesTarget(source: string): boolean {
  const first = LEADING.test(source) ? tokenizeSimpleCommands(source)[0] : undefined;
  return !!first?.tokens.args.some((arg) => {
    const variable = TARGET_VARIABLE.exec(arg);
    // `export SF_TARGET_ORG` without a value keeps the one it has.
    return variable && (first.tokens.head === "unset" || variable[1] !== undefined);
  });
}

const remembered = new Map<string, readonly string[]>();

export function rememberedTargets(sessionId: string, toolName: string): readonly string[] {
  const own = remembered.get(`${toolName}:${sessionId}`);
  if (own || toolName !== "bash") return own ?? [];
  // A sub-agent's shell starts as a copy of its parent's.
  return [...remembered].reduce<readonly string[]>(
    (all, [key, targets]) => (key.startsWith("bash:") ? addTargets(all, targets) : all),
    [],
  );
}

/** Record what an allowed `bash` call or `eval` cell leaves behind. */
export function rememberTargets(sessionId: string, toolName: string, source: string): void {
  const current = rememberedTargets(sessionId, toolName);
  const kept = toolName === "bash" && replacesTarget(source) ? [] : current;
  const added = toolName === "bash" ? exportedTargets(source) : targetsSetInCell(source);
  if (added.length > 0 || kept !== current) {
    remembered.set(`${toolName}:${sessionId}`, addTargets(kept, added));
  }
}
