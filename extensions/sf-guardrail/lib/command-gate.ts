/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Dangerous-command matcher.
 *
 * For each `bash` tool_call, test the command against the configured
 * command-gate patterns. Patterns can be simple substrings ("rm -rf") or
 * full regex. The matcher also inspects the tokenized form so substring
 * matches inside string literals (e.g. `echo "rm -rf is bad"`) don't
 * misfire — we only return true when the head word or an arg contains the
 * substring, not arbitrary content inside a quoted literal.
 *
 * The ordering of evaluation is: allowedPatterns → autoDenyPatterns →
 * patterns. `allowedPatterns` short-circuits to allow; `autoDenyPatterns`
 * short-circuits to block (no prompt); everything else requires user
 * confirmation.
 */
import {
  basename,
  type TokenizedCommand,
  tokenizeAtOperators,
  tokenizeCommandGroups,
  tokenizeSimpleCommands,
} from "./bash-ast.ts";
import {
  COMMAND_WRAPPERS,
  commandIndexAfterOptions,
  effectiveCommands,
  isEnvironmentAssignment,
  SHELL_HEADS,
} from "./command-wrappers.ts";
import { resolveRuleBehavior } from "./rule-behavior.ts";
import type { CommandGateConfig, CommandPattern } from "./types.ts";

export type CommandGateOutcome =
  | { action: "allow"; matched?: CommandPattern }
  | { action: "confirm"; matched: CommandPattern; others: CommandPattern[] }
  | { action: "autodeny"; matched: CommandPattern };

export function evaluateCommand(
  command: string,
  gate: CommandGateConfig,
): CommandGateOutcome | undefined {
  if (!command || command.trim().length === 0) return undefined;

  const groups = tokenizeCommandGroups(command);
  const commands = [
    ...expandCommands(groups.flat()),
    ...effectiveCommands(command).map((item) => item.tokens),
  ];

  // An allow rule skips every later gate, so it has to match a command typed at
  // the top level. One inside a substitution, subshell or comment does not count.
  const typed = tokenizeAtOperators(command);
  const [allowed] = findMatches(
    command,
    findMatches(command, gate.allowedPatterns, groups, commands),
    [typed],
    expandCommands(typed),
  );
  if (allowed) return { action: "allow", matched: allowed };

  // Auto-deny: any match → block without prompting.
  const [autodeny] = findMatches(command, gate.autoDenyPatterns, groups, commands);
  if (autodeny) return { action: "autodeny", matched: autodeny };

  // Dangerous patterns: any match → confirm. A block rule, then an org delete,
  // speaks for the call, because the caller judges it by that rule.
  const matches = findMatches(command, gate.patterns, groups, commands);
  const matched =
    matches.find((item) => resolveRuleBehavior(item) === "block") ??
    matches.find((item) => item.id === "sf-org-delete") ??
    matches[0];
  if (!matched) return undefined;
  return { action: "confirm", matched, others: matches.filter((item) => item !== matched) };
}

function findMatches(
  command: string,
  patterns: CommandPattern[],
  groups: TokenizedCommand[][],
  commands: TokenizedCommand[],
): CommandPattern[] {
  const tokens = commands.flatMap((item) => [item.head, ...item.args]);
  return patterns.filter(
    (item) =>
      resolveRuleBehavior(item) !== "off" &&
      patternMatches(command, groups, commands, tokens, item.pattern),
  );
}

function patternMatches(
  command: string,
  groups: TokenizedCommand[][],
  commands: TokenizedCommand[],
  tokens: string[],
  pattern: string,
): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) return false;

  if (trimmed === "dd of=") {
    return commands.some(
      (item) => item.head === "dd" && item.args.some((token) => token.startsWith("of=")),
    );
  }
  if (trimmed === "mkfs.*") {
    return tokens.some((token) => token === "mkfs" || token.startsWith("mkfs."));
  }
  if (trimmed === "remote-script-to-shell") {
    return groups.some((group) => hasPipeToShell(group, new Set(["curl", "wget"])));
  }
  if (trimmed === "base64-decode-to-shell") {
    return groups.some(hasBase64DecodeToShell);
  }
  if (trimmed === "pi-auth-credential-output") {
    return hasPiCredentialOutput(commands);
  }
  if (trimmed === "pi-auth-credential-change") {
    return hasPiCredentialChange(commands);
  }
  if (trimmed === "find -delete") {
    return commands.some((item) => item.head === "find" && item.args.includes("-delete"));
  }
  if (trimmed === "find -exec rm") {
    return commands.some(
      (item) =>
        item.head === "find" &&
        item.args.includes("-exec") &&
        item.args.some((arg, index) => arg === "rm" && index > item.args.indexOf("-exec")),
    );
  }

  const words = trimmed.split(/\s+/).filter(Boolean);

  // Multi-word pattern: require N consecutive tokens that equal the N pattern
  // words. This intentionally does NOT match content inside a quoted string
  // literal, because the tokenizer leaves those as a single token. Example:
  // `echo "sf org delete"` tokenizes to ["echo", "sf org delete"], and no
  // sliding window over those two tokens can equal ["sf","org","delete"].
  if (words.length > 1) {
    for (let i = 0; i + words.length <= tokens.length; i++) {
      let ok = true;
      for (let j = 0; j < words.length; j++) {
        if (tokens[i + j] !== words[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  // Single-word pattern: match against any individual token.
  if (tokens.includes(trimmed)) return true;

  // Fallback: if the tokenizer failed (empty/unparseable), do a whole-string
  // substring check so we never silently miss on exotic shell syntax.
  if (tokens.length === 0 && command.includes(trimmed)) return true;

  return false;
}

const WRAPPER_HEADS = new Set(["sudo", "env", "timeout", "nohup", "nice", "time", "watch"]);
const NPX_SCRIPT_OPTIONS = new Set(["--call", "-c"]);
const NPX_OPTIONS_WITH_VALUE = new Set(["--package", "-p", "--node-options"]);

function expandCommands(commands: TokenizedCommand[], depth = 0): TokenizedCommand[] {
  if (depth > 3) return commands;
  const out: TokenizedCommand[] = [];
  for (const command of commands) {
    out.push(command);
    for (const nested of nestedCommands(command)) {
      out.push(...expandCommands([nested], depth + 1));
    }
  }
  return out;
}

function nestedCommands(command: TokenizedCommand): TokenizedCommand[] {
  if (SHELL_HEADS.has(command.head)) {
    const index = command.args.indexOf("-c");
    const nested = index >= 0 ? command.args[index + 1] : undefined;
    return nested ? tokenizeSimpleCommands(nested).map((item) => item.tokens) : [];
  }

  if (command.head === "eval") {
    return tokenizeSimpleCommands(command.args.join(" ")).map((item) => item.tokens);
  }

  if (command.head === "xargs") {
    const index = command.args.findIndex((arg) => !arg.startsWith("-"));
    if (index >= 0)
      return [{ head: basename(command.args[index] ?? ""), args: command.args.slice(index + 1) }];
  }

  if (WRAPPER_HEADS.has(command.head)) {
    const index = command.args.findIndex((arg) => !arg.startsWith("-") && !arg.includes("="));
    if (index >= 0)
      return [{ head: basename(command.args[index] ?? ""), args: command.args.slice(index + 1) }];
  }

  return [];
}

function hasPipeToShell(commands: TokenizedCommand[], downloaders: Set<string>): boolean {
  for (let i = 0; i < commands.length - 1; i++) {
    const left = commands[i];
    const right = commands[i + 1];
    if (left && right && downloaders.has(left.head) && SHELL_HEADS.has(right.head)) return true;
  }
  return false;
}

function hasBase64DecodeToShell(commands: TokenizedCommand[]): boolean {
  for (let i = 0; i < commands.length - 1; i++) {
    const left = commands[i];
    const right = commands[i + 1];
    if (!left || !right || left.head !== "base64" || !SHELL_HEADS.has(right.head)) continue;
    if (left.args.includes("-d") || left.args.includes("--decode")) return true;
  }
  return false;
}

function hasPiCredentialOutput(commands: TokenizedCommand[]): boolean {
  return commands.some((command) => {
    const args = piCommandArgs(command);
    if (!args || args[0] !== "auth") return false;
    const action = args[1];
    if (action === "check") return args.includes("--credentials");
    return action === "print-api-key" || action === "print-bearer-token";
  });
}

// Pi 1.5.1+ `pi auth login|logout` replaces or removes stored provider
// credentials without a prompt in non-interactive shells.
function hasPiCredentialChange(commands: TokenizedCommand[]): boolean {
  return commands.some((command) => {
    const args = piCommandArgs(command);
    return args?.[0] === "auth" && (args[1] === "login" || args[1] === "logout");
  });
}

function piCommandArgs(command: TokenizedCommand): string[] | undefined {
  const head = normalizedExecutable(command.head);
  if (head === "npx") return npxPiCommandArgs(command.args);
  if (head === "pi" || command.head === "$PI" || command.head === "${PI}") {
    return command.args;
  }
  if (SHELL_HEADS.has(head)) {
    const commandIndex = command.args.indexOf("-c");
    const script = commandIndex >= 0 ? command.args[commandIndex + 1] : undefined;
    return script ? piArgsFromScript(script) : undefined;
  }
  if (head === "eval") return piArgsFromScript(command.args.join(" "));

  const nested = unwrapPiCommand(command, head);
  return nested ? piCommandArgs(nested) : undefined;
}

function unwrapPiCommand(command: TokenizedCommand, head: string): TokenizedCommand | undefined {
  if (command.head === "{" || command.head === "(") return commandAt(command.args, 0);

  const wrapper = isEnvironmentAssignment(command.head)
    ? { skipAssignments: true }
    : COMMAND_WRAPPERS[head];
  if (!wrapper) return undefined;

  const commandIndex = commandIndexAfterOptions(command.args, wrapper);
  return commandIndex === undefined ? undefined : commandAt(command.args, commandIndex);
}

function commandAt(args: string[], index: number): TokenizedCommand | undefined {
  const executable = args[index];
  return executable
    ? { head: normalizedExecutable(executable), args: args.slice(index + 1) }
    : undefined;
}

function npxPiCommandArgs(args: string[]): string[] | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--") continue;
    if (NPX_SCRIPT_OPTIONS.has(arg)) {
      const script = args[index + 1];
      return script ? piArgsFromScript(script) : undefined;
    }
    if (NPX_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (isPiPackage(arg) || normalizedExecutable(arg) === "pi") return args.slice(index + 1);
    return undefined;
  }
  return undefined;
}

function piArgsFromScript(script: string): string[] | undefined {
  for (const nested of tokenizeSimpleCommands(script)) {
    const args = piCommandArgs(nested.tokens);
    if (args) return args;
  }
  return undefined;
}

function isPiPackage(value: string): boolean {
  const packageName = "@earendil-works/pi-coding-agent";
  return value === packageName || value.startsWith(`${packageName}@`);
}

function normalizedExecutable(value: string): string {
  return basename(value).replace(/^[({]+|[)}]+$/g, "");
}
