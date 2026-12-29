/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Normalize Pi tool calls into SF Guardrail Safety Subjects.
 *
 * This keeps tool-shape knowledge out of the Safety Kernel and lower-level risk
 * gates. It is intentionally narrow: file-path tools, bash commands, OMP eval
 * cells, and known native tools are safety subjects today.
 */
import { homedir } from "node:os";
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
    const files = filesIn(toolName, input);
    if (files.length === 0) return undefined;
    const subject = { kind: "file" as const, toolName, path: files[0][0] };
    return files.length > 1 || files[0].length > 1 ? { ...subject, files } : subject;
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

/** Every file that the call may touch, each with the ways to spell it. */
function filesIn(toolName: string, input: Record<string, unknown>): string[][] {
  const named = filesNamedBy({ toolName, input });
  const text = toolName === "edit" && typeof input.input === "string" ? input.input : "";
  // OMP's reader may not know every edit format. Header lines name the files, and if it
  // finds none at all, any word may.
  const headers = text.match(/^[ \t]*(?:@@|\*{3}).*$/gm) ?? [];
  const words = (named.length > 0 ? headers.join("\n") : text)
    .split(/\s+/)
    .map((word) => word.replace(/^["'`]+|["'`]+$/g, ""))
    .filter((word) => /[./]/.test(word) && word.length < 1000);
  const titles = headers.map((line) => line.replace(/^[ \t]*(?:@@\S*|\*{3}[^:]*:)[ \t]*/, ""));
  // `src;.env` lists paths, and `src;!.env` leaves one out.
  const parts = [...named, ...titles, ...words].flatMap((name) => [
    name,
    ...(name.includes(";") ? name.split(";").filter((part) => !part.trim().startsWith("!")) : []),
  ]);
  return [...new Set(parts)].map(spellings).filter((names) => names.length > 0);
}

/** `name` as given, without the prefixes that OMP accepts, and without a selector such as `:1-20`. */
function spellings(name: string): string[] {
  const plain = name
    .trim()
    .replace(/^[:@]+/, "")
    .replace(/^file:\/\//i, "")
    .replace(/^~(?=\/)/, homedir());
  return [...new Set([name, plain, plain.replace(/:.*$/s, "")])].filter(
    (path) => path.trim() !== "",
  );
}
