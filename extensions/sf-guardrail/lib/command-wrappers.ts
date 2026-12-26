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
import {
  addTargets,
  TARGET_VARIABLE,
  targetsConfiguredBy,
  targetsExportedBy,
  type TargetSetting,
  targetsUncoveredBy,
  variablesClearedFor,
} from "./shell-targets.ts";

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
  parallel: {
    optionsWithValue: ["-j", "--jobs", "-n", "-N", "-L", "-a", "-C", "-I", "-S"].concat([
      "--colsep",
      "--delay",
      "--halt",
      "--joblog",
      "--results",
      "--retries",
      "--timeout",
    ]),
  },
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

/** Commands that run another one named among their arguments, whatever their options are. */
const LAUNCHERS = new Set(
  [
    "arch",
    "aws-vault",
    "direnv",
    "docker",
    "doppler",
    "dotenv",
    "dotenvx",
    "flock",
    "kubectl",
  ].concat([
    "mise",
    "nix",
    "op",
    "podman",
    "retry",
    "screen",
    "script",
    "ssh",
    "tmux",
    "unbuffer",
    "xvfb-run",
  ]),
);
const LAUNCHED = /(?:^|\/)(?:sf|sfdx|npx|env|(?:ba|da|k|z)?sh)$/;
/** After an executable that a variable names, as in `$SF data update …`. */
const SF_TOPIC = /^(?:agent|apex|api|data|deploy|force|org|package|project)(?::|$)/;

const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpm", "yarn", "npm"]);
/** These also accept the whole command as one argument. */
const SCRIPT_WRAPPERS = new Set(["parallel", "watch"]);

/**
 * An effective command. An `sf` call that names no org has one reading for the
 * default org, whose `source` equals `call`, and one for each other target that
 * may be in force.
 */
export interface EffectiveCommand extends SimpleCommand {
  call?: string;
  /** The launcher call that starts it, maybe on another machine. An approval covers that call only. */
  via?: string;
}

/**
 * Every simple command in `command` with wrappers removed. `source` stays the
 * original text when nothing had to be rewritten.
 *
 * `targets` are orgs that earlier calls may have put in force. Targets set
 * anywhere in `command` are added to them.
 */
export function effectiveCommands(
  command: string,
  targets: readonly string[] = [],
): EffectiveCommand[] {
  const plain = resolveScript(command, [], {}, 0);
  const { exported, configured } = settingsOf(plain);
  const all = addTargets(targets, [...exported.map(({ org }) => org), ...configured]);
  return all.length > 0 ? resolveScript(command, all, {}, 0) : plain;
}

/** Targets that `command` sets for later commands. */
export function settingsIn(command: string): {
  exported: TargetSetting[];
  configured: string[];
} {
  return settingsOf(resolveScript(command, [], {}, 0));
}

function settingsOf(commands: EffectiveCommand[]) {
  return {
    exported: commands.flatMap(({ tokens }) => targetsExportedBy(tokens)),
    configured: commands.flatMap(({ tokens }) => targetsConfiguredBy(tokens)),
  };
}

/** Targets given to one command, as in `SF_TARGET_ORG=x sf …`, by variable name. */
type InlineTargets = Record<string, string>;

function resolve(
  item: SimpleCommand,
  inForce: readonly string[],
  outer: InlineTargets,
  depth: number,
): EffectiveCommand[] {
  const { head, args } = item.tokens;
  if (depth > MAX_DEPTH) return [item];

  const uncovered = targetsUncoveredBy(variablesClearedFor(item.tokens));
  const targets = addTargets(
    inForce,
    uncovered.map(({ org }) => org),
  );
  const inline = { ...outer };
  for (const word of [head, ...args]) {
    const [, variable, org] = TARGET_VARIABLE.exec(word) ?? [];
    if (variable && org) inline[variable] = org;
  }
  const again = (next: TokenizedCommand) =>
    resolve({ source: quote(next), tokens: next }, targets, inline, depth + 1);
  const script = (text: string) => resolveScript(text, targets, inline, depth + 1);

  if (SHELL_HEADS.has(head)) {
    const index = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
    const text = index >= 0 ? args[index + 1] : undefined;
    return text ? script(text) : [item];
  }
  if (head === "eval") return script(args.join(" "));

  if (head === "find") {
    const runs = args.flatMap((arg, index) => {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(arg)) return [];
      const end = args.findIndex((word, at) => at > index && (word === ";" || word === "+"));
      const [first, ...rest] = args.slice(index + 1, end < 0 ? undefined : end);
      return first ? again({ head: basename(first), args: rest }) : [];
    });
    return runs.length > 0 ? runs : [item];
  }

  if (PACKAGE_RUNNERS.has(head)) {
    const isPackage = (arg: string) => /^@salesforce\/cli(?:@.*)?$/.test(arg);
    const isCli = (arg: string) => arg === "sf" || arg === "sfdx";
    let index = args.findIndex((arg) => isPackage(arg) || isCli(arg));
    // `npx -p @salesforce/cli sf …` names the package, then the program.
    const next = args.findIndex((arg, at) => at > index && arg !== "--");
    if (index >= 0 && isPackage(args[index]) && isCli(args[next] ?? "")) index = next;
    return index >= 0 ? again({ head: "sf", args: args.slice(index + 1) }) : [item];
  }

  const wrapper = isEnvironmentAssignment(head)
    ? { skipAssignments: true }
    : (COMMAND_WRAPPERS[head] ?? EXTRA_WRAPPERS[head]);
  if (wrapper) {
    let index = commandIndexAfterOptions(args, wrapper);
    // `env $(cat .env) sf …` loads variables.
    while (head === "env" && index !== undefined && /^(?:\$\(|`)/.test(args[index] ?? "")) {
      index = index + 1 < args.length ? index + 1 : undefined;
    }
    // `env -S 'sf …'`, among env's own options only.
    const split = args.slice(0, index).findIndex((arg) => ENV_SPLIT.test(arg));
    if (head === "env" && split >= 0) {
      const [first, ...rest] = args.slice(split);
      return script([first.replace(ENV_SPLIT, ""), ...rest].join(" "));
    }
    if (index === undefined) return [item];
    // `watch "sf …"` and `parallel "sf … {}" ::: a b` take one quoted script.
    if (SCRIPT_WRAPPERS.has(head) && /\s/.test(args[index] ?? "")) return script(args[index] ?? "");
    return again({ head: basename(args[index] ?? ""), args: args.slice(index + 1) });
  }

  if (head !== "sf" && head !== "sfdx") {
    if (/^[$`]/.test(head) && SF_TOPIC.test(args[0] ?? "")) {
      return [item, ...again({ head: "sf", args })];
    }
    return [item, ...launchedBy(item, targets, inline, depth)];
  }
  const tokens = { head: "sf", args: currentSfArgs(args) };
  const directed = (org: string) => {
    const words = { head: "sf", args: [...tokens.args, "--target-org", org] };
    return { source: quote(words), tokens: words };
  };
  if (!extractTargetOrg(tokens)) {
    const { SF_TARGET_ORG: named, SFDX_DEFAULTUSERNAME: legacy } = inline;
    if (named) return [directed(named)];
    // The legacy variable gives way to an exported SF_TARGET_ORG.
    if (legacy) return addTargets(targets, [legacy]).map(directed);
  }
  const unchanged = depth === 0 && head === "sf" && tokens.args.join("\0") === args.join("\0");
  const plain = unchanged ? item : { source: quote(tokens), tokens };
  const others = extractTargetOrg(tokens) ? [] : targets.map(directed);
  return [...others, plain].map((reading) => ({ ...reading, call: plain.source }));
}

/** The `sf` calls that a launcher such as `docker exec` or `op run --` starts. */
function launchedBy(
  { source, tokens: { head, args } }: SimpleCommand,
  targets: readonly string[],
  inline: InlineTargets,
  depth: number,
): EffectiveCommand[] {
  const known = LAUNCHERS.has(head);
  const from = known ? 0 : args.indexOf("--") + 1;
  if (!known && from === 0) return [];
  // `ssh host 'sf …'` takes a quoted script. `op run -- sf …` takes separate words.
  const index = args.findIndex((arg, at) => at >= from && LAUNCHED.test(arg));
  const scripts = known ? args.filter((arg) => /\s/.test(arg) && /\bsf(?:dx)?\s/.test(arg)) : [];
  const tokens = { head: basename(args[index] ?? ""), args: args.slice(index + 1) };
  const run = (inForce: readonly string[]) =>
    index >= 0
      ? resolve({ source: quote(tokens), tokens }, inForce, inline, depth + 1)
      : scripts.flatMap((text) => resolveScript(text, inForce, inline, depth + 1));
  // What the script exports counts inside it only: it may run on another machine.
  const exported = settingsOf(run([])).exported.map(({ org }) => org);
  return run(addTargets(targets, exported))
    .filter(({ tokens: { head: name } }) => name === "sf")
    .map((reading) => ({ ...reading, via: source }));
}

const ENV_SPLIT = /^(?:-[A-Za-z]*S|--split-string=?)/;

function resolveScript(
  text: string,
  targets: readonly string[],
  inline: InlineTargets,
  depth: number,
): EffectiveCommand[] {
  return tokenizeSimpleCommands(text).flatMap((item) => resolve(item, targets, inline, depth));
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
