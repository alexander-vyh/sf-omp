/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Normalize Pi tool calls into SF Guardrail Safety Subjects.
 *
 * This keeps tool-shape knowledge out of the Safety Kernel and lower-level risk
 * gates. It is intentionally narrow: file-path tools, bash commands, OMP eval
 * cells, and known native tools are safety subjects today.
 */
import { filesNamedBy } from "../../../lib/common/tool-files.ts";
import { resolveMcpTargetType, type McpTargetType } from "./mcp-target-context.ts";
import { parseMcpToolIdentity } from "./mcp-tool-identity.ts";
import { classifyNativeToolRisk } from "./native-tool-risk-registry.ts";
import type { SafetySubject } from "./types.ts";

const FILE_PATH_TOOLS = new Set(["read", "write", "edit", "ast_edit", "grep", "find", "ls"]);

export interface SafetySubjectContext {
  sessionId?: string;
  cwd?: string;
  projectTrusted?: boolean;
  mcpTargetType?: McpTargetType;
}

export function normalizeSafetySubject(
  toolName: string,
  input: Record<string, unknown>,
  context: SafetySubjectContext = {},
): SafetySubject | undefined {
  if (FILE_PATH_TOOLS.has(toolName)) {
    const paths = pathsIn(toolName, input);
    if (paths.length > 1) return { kind: "file", toolName, path: paths[0], paths };
    if (paths.length === 1) return { kind: "file", toolName, path: paths[0] };
    return undefined;
  }

  if (toolName === "bash" && typeof input.command === "string") {
    return { kind: "shellCommand", toolName, command: input.command };
  }

  if (toolName === "eval" && typeof input.code === "string") {
    return { kind: "evalCell", toolName, language: String(input.language), code: input.code };
  }

  const serverName = parseMcpToolIdentity(toolName)?.serverName;
  const mcpTargetType = serverName
    ? resolveMcpTargetType(context.cwd, serverName, context.projectTrusted)
    : context.mcpTargetType;
  return classifyNativeToolRisk(toolName, input, { ...context, mcpTargetType });
}

/** Every file that the call may touch, as the file policies should see it. */
function pathsIn(toolName: string, input: Record<string, unknown>): string[] {
  // `ast_edit` takes a list of paths as text.
  const named = typeof input.paths === "string" ? [input.paths] : filesNamedBy({ toolName, input });
  if (named.length === 0 && toolName === "edit" && typeof input.input === "string") {
    // An edit format that OMP's reader does not know still names its files somewhere.
    const words = input.input.split(/\s+/).map((word) => word.replace(/^["'`]+|["'`]+$/g, ""));
    return [...new Set(words.filter((word) => /[./]/.test(word) && word.length < 1000))];
  }
  const paths = named
    // `src;.env` lists paths, and `!.env` leaves one out.
    .flatMap((path) => (path.includes(";") ? [path, ...path.split(";")] : path))
    // `.env:1-20` reads lines of `.env`.
    .flatMap((path) => (path.includes(":") ? [path, path.slice(0, path.indexOf(":"))] : path))
    .map((path) => path.trim())
    .filter((path) => path !== "" && !path.startsWith("!"));
  return [...new Set(paths)];
}
