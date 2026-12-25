/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Resolve the commands a shell line really runs.
 *
 * Agents rarely issue a bare `sf data update …`: they prefix assignments, use
 * `env` / `timeout` / `xargs`, nest a script in `bash -c`, or type a legacy
 * command id. `effectiveCommands()` removes those layers and rewrites Salesforce
 * CLI calls to their current spelling, so one rule covers every form.
 *
 * Pure string work. Commands assembled at run time (`$CMD`, script files) stay
 * out of reach.
 */
import {
  basename,
  extractTargetOrg,
  type SimpleCommand,
  type TokenizedCommand,
  tokenizeSimpleCommands,
} from "./bash-ast.ts";
import { addTargets, targetsConfiguredBy, targetsExportedBy } from "./shell-targets.ts";

const MAX_DEPTH = 5;
export const SHELL_HEADS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

export type WrapperSpec = {
  optionsWithValue?: readonly string[];
  positionalsToSkip?: number;
  skipAssignments?: boolean;
};

export const COMMAND_WRAPPERS: Record<string, WrapperSpec> = {
  env: { optionsWithValue: ["-u", "--unset", "-C", "--chdir"], skipAssignments: true },
  timeout: { optionsWithValue: ["-k", "--kill-after", "-s", "--signal"], positionalsToSkip: 1 },
  sudo: {
    optionsWithValue: [
      "-u",
      "--user",
      "-g",
      "--group",
      "-h",
      "--host",
      "-p",
      "--prompt",
      "-C",
      "--close-from",
      "-T",
      "--command-timeout",
      "-R",
      "--chroot",
      "-D",
      "--chdir",
    ],
    skipAssignments: true,
  },
  nice: { optionsWithValue: ["-n", "--adjustment"] },
  time: { optionsWithValue: ["-o", "--output", "-f", "--format"] },
  watch: { optionsWithValue: ["-n", "--interval"] },
  nohup: {},
  command: {},
};

/** Wrappers and shell keywords that only matter when looking for the real command. */
const EXTRA_WRAPPERS: Record<string, WrapperSpec> = {
  exec: { optionsWithValue: ["-a"] },
  xargs: {
    optionsWithValue: ["-n", "-I", "-J", "-L", "-P", "-R", "-S", "-a", "-d", "-E", "-s"],
  },
  gtimeout: COMMAND_WRAPPERS.timeout,
  doas: { optionsWithValue: ["-u", "-C"] },
  stdbuf: { optionsWithValue: ["-i", "-o", "-e"] },
  caffeinate: { optionsWithValue: ["-t", "-w"] },
  setsid: {},
  parallel: { optionsWithValue: ["-j", "--jobs", "-n", "-a", "--delay", "--timeout"] },
  "{": {},
  "!": {},
  if: {},
  then: {},
  elif: {},
  else: {},
  while: {},
  until: {},
  do: {},
};

/** Legacy ids whose current spelling is not just the id without `force:`. */
const LEGACY_SF_COMMANDS: Record<string, string> = {
  "force apex execute": "apex run",
  "force data record create": "data create record",
  "force data record update": "data update record",
  "force data record delete": "data delete record",
  "force data bulk upsert": "data upsert bulk",
  "force data bulk delete": "data delete bulk",
  "force data tree import": "data import tree",
  "force source deploy": "project deploy start",
  "force source push": "project deploy start",
  "force mdapi deploy": "project deploy start",
  "deploy metadata quick": "project deploy quick",
  "deploy metadata resume": "project deploy resume",
  "deploy metadata validate": "project deploy validate",
  "deploy metadata preview": "project deploy preview",
  "deploy metadata report": "project deploy report",
  "deploy metadata cancel": "project deploy cancel",
  "deploy metadata": "project deploy start",
  "force source delete": "project delete source",
  "force source tracking clear": "project delete tracking",
  "force source tracking reset": "project reset tracking",
  "force user permsetlicense assign": "org assign permsetlicense",
  "force user permset assign": "org assign permset",
  "force user password generate": "org generate password",
  "force user create": "org create user",
};

const TARGET_ORG_ENV = /^(?:SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)=(.*)$/s;

const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpm", "yarn", "npm"]);

/** An effective command. `call` groups the readings of one typed command. */
export interface EffectiveCommand extends SimpleCommand {
  call?: string;
}

/**
 * Every simple command in `command` with wrappers removed. `source` stays the
 * original text when nothing had to be rewritten.
 *
 * An `sf` call without a target appears once for the default org and once for
 * each target set earlier, in this text or in `targets`.
 */
export function effectiveCommands(
  command: string,
  targets: readonly string[] = [],
): EffectiveCommand[] {
  const shell: ShellState = { targets, exported: [] };
  return tokenizeSimpleCommands(command).flatMap((item) => resolve(item, shell, undefined, 0));
}

/** Targets that `command` may leave in the environment of the shell that runs it. */
export function exportedTargets(command: string): readonly string[] {
  const shell: ShellState = { targets: [], exported: [] };
  for (const item of tokenizeSimpleCommands(command)) resolve(item, shell, undefined, 0);
  return shell.exported;
}

interface ShellState {
  /** Every target that may be in force, newest first. */
  targets: readonly string[];
  /** Those set through the environment, which outlive the call. */
  exported: readonly string[];
}

function resolve(
  item: SimpleCommand,
  shell: ShellState,
  envTarget: string | undefined,
  depth: number,
): EffectiveCommand[] {
  const { head, args } = item.tokens;
  if (depth > MAX_DEPTH) return [item];

  const words = [head, ...args];
  const target = words.map((word) => TARGET_ORG_ENV.exec(word)?.[1]).find(Boolean) ?? envTarget;
  const again = (next: TokenizedCommand) =>
    resolve({ source: quote(next), tokens: next }, shell, target, depth + 1);
  const exported = targetsExportedBy(item.tokens);
  shell.targets = addTargets(shell.targets, exported);
  shell.exported = addTargets(shell.exported, exported);

  if (SHELL_HEADS.has(head)) {
    const index = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
    const script = index >= 0 ? args[index + 1] : undefined;
    return script ? resolveScript(script, shell, target, depth) : [item];
  }
  if (head === "eval") return resolveScript(args.join(" "), shell, target, depth);

  const split = head === "env" ? args.findIndex((arg) => /^(?:-S|--split-string)/.test(arg)) : -1;
  if (split >= 0) {
    const [first, ...rest] = args.slice(split);
    const script = [first.replace(/^(?:-S|--split-string=?)/, ""), ...rest].join(" ");
    return resolveScript(script, shell, target, depth);
  }

  if (head === "find") {
    const index = args.findIndex((arg) => /^-(?:exec|execdir|ok|okdir)$/.test(arg));
    const run = args.slice(index + 1);
    return index >= 0 && run[0] ? again({ head: basename(run[0]), args: run.slice(1) }) : [item];
  }

  if (PACKAGE_RUNNERS.has(head)) {
    const index = args.findIndex((arg) => /^(?:sf|sfdx|@salesforce\/cli(?:@.*)?)$/.test(arg));
    return index >= 0 ? again({ head: "sf", args: args.slice(index + 1) }) : [item];
  }

  const wrapper = isEnvironmentAssignment(head)
    ? { skipAssignments: true }
    : (COMMAND_WRAPPERS[head] ?? EXTRA_WRAPPERS[head]);
  if (wrapper) {
    const index = commandIndexAfterOptions(args, wrapper);
    if (index === undefined) return [item];
    return again({ head: basename(args[index] ?? ""), args: args.slice(index + 1) });
  }

  if (head !== "sf" && head !== "sfdx") return [item];
  const tokens = { head: "sf", args: currentSfArgs(args) };
  const earlier = target || extractTargetOrg(tokens) ? [] : shell.targets;
  if (target && !extractTargetOrg(tokens)) tokens.args.push("--target-org", target);
  const unchanged = depth === 0 && head === "sf" && tokens.args.join("\0") === args.join("\0");
  const plain: EffectiveCommand = unchanged ? { ...item } : { source: quote(tokens), tokens };
  plain.call = plain.source;
  const readings = earlier.map((org) => {
    const directed = { head: "sf", args: [...tokens.args, "--target-org", org] };
    return { source: quote(directed), tokens: directed, call: plain.source };
  });
  shell.targets = addTargets(shell.targets, targetsConfiguredBy(tokens.args));
  return [...readings, plain];
}

function resolveScript(
  script: string,
  shell: ShellState,
  target: string | undefined,
  depth: number,
): EffectiveCommand[] {
  return tokenizeSimpleCommands(script).flatMap((item) => resolve(item, shell, target, depth + 1));
}

/** Rewrite `data:update:record` and legacy `force …` ids to the current spelling. */
function currentSfArgs(args: string[]): string[] {
  const start = args.findIndex((arg) => !arg.startsWith("-"));
  if (start < 0) return args;
  const id = args[start] ?? "";
  const expanded = /^[a-z0-9-]+(?::[a-z0-9-]+)+$/.test(id)
    ? [...args.slice(0, start), ...id.split(":"), ...args.slice(start + 1)]
    : args;

  const words = expanded.slice(start);
  for (let length = Math.min(4, words.length); length >= 2; length -= 1) {
    const current = LEGACY_SF_COMMANDS[words.slice(0, length).join(" ")];
    if (current) {
      return [...expanded.slice(0, start), ...current.split(" "), ...words.slice(length)];
    }
  }
  if (words[0] === "force") return [...expanded.slice(0, start), ...words.slice(1)];
  return expanded;
}

export function commandIndexAfterOptions(args: string[], spec: WrapperSpec): number | undefined {
  const { optionsWithValue = [], skipAssignments = false } = spec;
  let positionalsToSkip = spec.positionalsToSkip ?? 0;
  let parsingOptions = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (parsingOptions && arg === "--") {
      parsingOptions = false;
      continue;
    }
    if (skipAssignments && isEnvironmentAssignment(arg)) continue;
    if (parsingOptions && optionsWithValue.includes(arg)) {
      index += 1;
      continue;
    }
    if (parsingOptions && arg.startsWith("-")) continue;
    if (positionalsToSkip > 0) {
      positionalsToSkip -= 1;
      continue;
    }
    return index;
  }
  return undefined;
}

export function isEnvironmentAssignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
}

/** Render argv as shell text that `tokenize()` reads back unchanged. */
export function quote(tokens: TokenizedCommand): string {
  return [tokens.head, ...tokens.args]
    .map((word) =>
      /^[\w@%+=:,./{}[\]*?~^-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`,
    )
    .join(" ");
}
