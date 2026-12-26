/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Target orgs that come from files: an environment file that a command loads,
 * the `.envrc` that OMP loads for it, and the default org of another project that
 * it enters.
 *
 * Reads small local files only. A path that is built at run time is not followed.
 */
import { readFileSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { effectiveCommands, settingsIn } from "./command-wrappers.ts";
import { defaultOrgOf, type TargetSetting } from "./shell-targets.ts";

const MAX_BYTES = 256 * 1024;
/** Arguments of one command that may name files. */
const MAX_ARGUMENTS = 50;
/** Files that load other files. */
const MAX_DEPTH = 3;

const NAMES_TARGET = /SF_TARGET_ORG|SFDX_DEFAULTUSERNAME|target-org|defaultusername/;
const RUNS_SF = /(?:^|[^\w.-])(?:sf|sfdx)(?=$|[^\w.-])|@salesforce\/cli/;
/** Any word that `follow()` acts on. */
const MOVES_OR_LOADS = /\b(?:cd|pushd|source\w*|dotenv\w*|export|env|eval)\b|(?:^|[\s;&|(])\.\s/;
/** `export $(cat .env)` and similar, which load what another command prints. */
const LOADS_OUTPUT = /\b(?:export|env|eval)\s[^\n;&|]{0,1000}(?:\$\(|`)/;
const LOADERS = new Set([".", "source", "source_env", "source_env_if_exists"]);
const DOTENV_LOADERS = new Set(["dotenv", "dotenv_if_exists", "dotenvx"]);
const PRINTERS = new Set(["cat", "grep", "sed", "awk"]);

interface Loaded {
  exported: TargetSetting[];
  configured: string[];
}

/** Targets that `command` loads into its shell, as in `source prod.env`. */
export function targetsLoadedBy(command: string, cwd: string): Loaded {
  return load(follow(command, cwd).files, 1);
}

/** Targets that apply to `sf` calls in `command` because of where they run. */
export function targetsAround(command: string, cwd: string): string[] {
  if (!RUNS_SF.test(command)) return [];
  const { directories, files } = follow(command, cwd);
  const environment = directories.flatMap((directory) => nearest(directory, ".envrc") ?? []);
  const { exported, configured } = load([...environment, ...files], 1);
  return [...defaultsOf(directories, cwd), ...exported.map(({ org }) => org), ...configured];
}

/** The defaults that apply in `directories` when they are not the one of `cwd`. */
export function defaultsOf(directories: readonly string[], cwd: string): string[] {
  const own = projectWithDefault(cwd);
  const found = new Map<string | undefined, string>();
  for (const directory of directories) {
    const project = projectWithDefault(path.resolve(cwd, directory));
    if (project !== own) found.set(project, defaultOrgOf(path.resolve(cwd, directory)));
  }
  return [...found.values()];
}

/** The directories that a command works in, and the files that it loads. */
function follow(command: string, cwd: string): { directories: string[]; files: string[] } {
  const directories = [cwd];
  const files: string[] = [];
  if (!MOVES_OR_LOADS.test(command)) return { directories, files };

  const values = new Map<string, string>();
  const loadsOutput = LOADS_OUTPUT.test(command);
  const locate = (word: string, exists: (file: string) => boolean): string | undefined => {
    const text = word
      .replace(/^~(?=\/|$)/, homedir())
      .replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, braced?: string, plain?: string) => {
        const name = braced ?? plain ?? "";
        return values.get(name) ?? process.env[name] ?? all;
      });
    // Relative to where the command is now, or to where it began.
    return [directories.at(-1) ?? cwd, cwd]
      .map((from) => path.resolve(from, text))
      .find((file) => exists(file));
  };
  const isDirectory = (file: string) => stat(file)?.isDirectory() ?? false;
  for (const { tokens } of effectiveCommands(command)) {
    const { head } = tokens;
    const args = tokens.args.filter((arg) => !arg.startsWith("-")).slice(0, MAX_ARGUMENTS);
    if (head === "export" || /^\w+=/.test(head)) {
      for (const word of [head, ...args]) {
        const [, name, value] = /^(\w+)=(.*)$/s.exec(word) ?? [];
        if (name) values.set(name, value);
      }
    }
    if (head === "cd" || head === "pushd") {
      const directory = locate(args[0] ?? "~", isDirectory);
      if (directory) directories.push(directory);
    } else if (LOADERS.has(head)) {
      files.push(locate(args[0] ?? "", isFile) ?? locate(`${args[0]}/.envrc`, isFile) ?? "");
    } else if (head === "source_up" || head === "source_up_if_exists") {
      files.push(nearest(path.dirname(cwd), ".envrc") ?? "");
    } else if (DOTENV_LOADERS.has(head)) {
      files.push(...[...args, ".env"].map((arg) => locate(arg, isFile) ?? ""));
    } else if (loadsOutput && PRINTERS.has(head)) {
      files.push(...args.map((arg) => locate(arg, isFile) ?? ""));
    }
  }
  return { directories: [...new Set(directories)], files: files.filter(Boolean) };
}

function load(files: readonly string[], depth: number): Loaded {
  const loaded: Loaded = { exported: [], configured: [] };
  for (const file of new Set(files)) {
    const text = read(file);
    if (NAMES_TARGET.test(text)) {
      const { exported, configured } = settingsIn(text);
      loaded.exported.push(...exported);
      loaded.configured.push(...configured);
    }
    if (depth >= MAX_DEPTH) continue;
    const inner = load(follow(text, path.dirname(file)).files, depth + 1);
    loaded.exported.push(...inner.exported);
    loaded.configured.push(...inner.configured);
  }
  return loaded;
}

/** The Salesforce project around `directory`, if it saves a configuration of its own. */
function projectWithDefault(directory: string): string | undefined {
  const manifest = nearest(directory, "sfdx-project.json");
  const project = manifest && path.dirname(manifest);
  const saved = [".sf/config.json", ".sfdx/sfdx-config.json"];
  return project && saved.some((file) => isFile(path.join(project, file))) ? project : undefined;
}

function nearest(directory: string, name: string): string | undefined {
  for (let at = directory; ; at = path.dirname(at)) {
    const file = path.join(at, name);
    if (isFile(file)) return file;
    if (at === path.dirname(at)) return undefined;
  }
}

function read(file: string): string {
  try {
    return (stat(file)?.size ?? 0) > MAX_BYTES ? "" : readFileSync(file, "utf8");
  } catch {
    // Unreadable for the guardrail means unreadable for the command, which runs as the same user.
    return "";
  }
}

function isFile(file: string): boolean {
  return stat(file)?.isFile() ?? false;
}

/** Undefined for any path that cannot be read, such as one below a file or in a symlink loop. */
function stat(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}
