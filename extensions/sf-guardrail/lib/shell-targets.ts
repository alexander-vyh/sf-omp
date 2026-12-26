/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Target orgs that commands and eval cells set for the ones after them.
 *
 * `export SF_TARGET_ORG=…` redirects every later `sf` call without `-o`. These
 * readers only collect possibilities: a write that names no org is judged by the
 * default org and by every target that may be in force.
 */
import type { TokenizedCommand } from "./bash-ast.ts";

export interface TargetSetting {
  /** `SF_TARGET_ORG` or its legacy name. They are set and cleared separately. */
  variable: string;
  org: string;
}

export const TARGET_VARIABLE = /^(SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)(?:=(.*))?$/s;
const DECLARATIONS = new Set(["export", "declare", "typeset", "readonly", "local"]);
/** Stands for a target that cannot be read. The `$` makes org lookup fail closed. */
const UNKNOWN = "${SF_TARGET_ORG}";
const MAX_TARGETS = 5;
const MAX_ORG_LENGTH = 200;

/** Stands for what `sf config` saved, once the environment no longer overrides it. */
export const SAVED_DEFAULT = "the saved default org";
const DEFAULT_OF = "the default org of ";

/** Stands for the default org of the project at `directory`. */
export function defaultOrgOf(directory: string): string {
  return `${DEFAULT_OF}${directory}`;
}

/**
 * Where a target that stands for a saved default is saved. Undefined for a named org.
 * An org in OMP's own environment does not count: the shell may have cleared it.
 */
export function defaultPlace(target: string): { directory?: string } | undefined {
  if (target === SAVED_DEFAULT) return {};
  return target.startsWith(DEFAULT_OF) ? { directory: target.slice(DEFAULT_OF.length) } : undefined;
}

/** Targets this command puts in the shell's environment. */
export function targetsExportedBy({ head, args }: TokenizedCommand): TargetSetting[] {
  const words = [head, ...args];
  const assigns = DECLARATIONS.has(head) || words.every((word) => /^\w+=/.test(word));
  const clears = head === "unset" || (head === "export" && args.includes("-n"));
  if (!assigns && !clears) return [];
  return words.flatMap((word) => {
    const [, variable, org] = TARGET_VARIABLE.exec(word) ?? [];
    if (assigns && org) return { variable, org };
    return variable && (clears || org === "") ? targetsUncoveredBy([variable]) : [];
  });
}

/** OMP itself may run with a target. Clearing that variable lets the saved default through. */
export function targetsUncoveredBy(variables: readonly string[]): TargetSetting[] {
  return variables.flatMap((variable) =>
    process.env[variable] ? { variable, org: SAVED_DEFAULT } : [],
  );
}

/** Variables cleared for one command, as in `env -u SF_TARGET_ORG sf …` or `SF_TARGET_ORG= sf …`. */
export function variablesClearedFor({ head, args }: TokenizedCommand): string[] {
  const all =
    head === "env" && args.some((arg) => /^-(?:$|[A-Za-z]*i|-ignore-environment$)/.test(arg));
  if (all) return ["SF_TARGET_ORG", "SFDX_DEFAULTUSERNAME"];
  return [head, ...args].flatMap(
    (word) => /^(?:-u|--unset=)?(SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)=?$/.exec(word)?.[1] ?? [],
  );
}

/** Default targets that this command saves. Later calls read them from disk. */
export function targetsConfiguredBy({ head, args }: TokenizedCommand): string[] {
  const [topic, action, ...names] = args.filter((arg) => !arg.startsWith("-"));
  if (head !== "sf") return [];
  // A new login can become the default. Until it finishes, its org is unknown.
  if ((topic === "org" && action === "login") || topic === "auth") {
    if (!args.some((arg) => /^(?:-s|--set-?default(?:username)?)$/.test(arg))) return [];
    const alias = args.findIndex((arg) => /^(?:-a|--alias|--setalias)$/.test(arg));
    return [args[alias + 1] && alias >= 0 ? args[alias + 1] : UNKNOWN];
  }
  if (topic !== "config") return [];
  const setting = /^(?:target-org|defaultusername)(?:=(.*))?$/s;
  // Without the project's default, the global one applies.
  if (action === "unset") return names.some((name) => setting.test(name)) ? [UNKNOWN] : [];
  if (action !== "set") return [];
  return names.flatMap((name, index) => {
    const match = setting.exec(name);
    return match ? (match[1] ?? names[index + 1]) || [] : [];
  });
}

/** Add orgs, newest first. Too many to check one by one, or an absurd name, count as unknown. */
export function addTargets(
  current: readonly string[],
  added: readonly string[],
): readonly string[] {
  if (added.length === 0) return current;
  const named = [...added].reverse().map((org) => (org.length > MAX_ORG_LENGTH ? UNKNOWN : org));
  const all = [...new Set([...named, ...current])];
  return all.length > MAX_TARGETS ? [UNKNOWN, ...all.slice(0, MAX_TARGETS - 1)] : all;
}

// ─── Eval cells ─────────────────────────────────────────────────────────────────

const NAME = "(SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)";
const VALUE = `(?:["'\`]([^"'\`\\n]+)["'\`]|([\\w.@-]+))?`;
/** Settings that last after the cell, such as `os.environ["SF_TARGET_ORG"] = "x"`. */
const LASTING = [
  `(?:environ\\[\\s*["']|process\\.env(?:\\.|\\[\\s*["']))${NAME}["']?\\s*\\]?\\s*(?:\\?\\?|\\|\\|)?=(?!=)\\s*${VALUE}`,
  `(?:putenv|setdefault|\\benv)\\(\\s*["']${NAME}["']\\s*,\\s*${VALUE}`,
  `environ\\.update\\([^)]{0,1000}?["']?${NAME}["']?\\s*[:=]\\s*${VALUE}`,
  `^[ \\t]*%(?:set_)?env\\s+${NAME}[ \\t=]+${VALUE}`,
].map((source) => new RegExp(source, "gm"));
/** Writes that name the variable elsewhere, such as `os.environ[key] = "x"`. */
const INDIRECT = new RegExp(
  `(?:environ|process\\.env)\\[\\s*[A-Za-z_$][\\w$.]*\\s*\\]\\s*=(?!=)\\s*${VALUE}`,
  "g",
);
/** Writes that copy a whole mapping, such as `os.environ.update(settings)`. */
const COPYING = /environ\.update\(|environ\s*\|=|Object\.assign\(\s*process\.env/;
/** Settings for one child process, such as `env={"SF_TARGET_ORG": "x"}`. */
const PASSING = [
  `["']${NAME}["']\\s*:\\s*${VALUE}`,
  `(?<!["'\\w.])${NAME}\\s*[:=](?!=)\\s*${VALUE}`,
].map((source) => new RegExp(source, "gm"));
const CLEARING = new RegExp(
  `^(?:del\\s+os\\.environ\\[\\s*["']|os\\.environ\\.pop\\(\\s*["']|delete\\s+process\\.env(?:\\.|\\[\\s*["']))${NAME}`,
  "m",
);
/** The same in any position, on a copy too. */
const MAYBE_CLEARING = new RegExp(
  `(?:\\bdel\\s+[\\w.]+\\[\\s*["']|\\.pop\\(\\s*["']|unsetenv\\(\\s*["']|\\bdelete\\s+[\\w.]+?(?:\\.|\\[\\s*["']))${NAME}`,
  "g",
);

export function targetsLastingAfterCell(code: string): TargetSetting[] {
  const text = withoutComments(code);
  return [...readAll(LASTING, text), ...targetsSetIndirectly(text), ...uncoveredByCell(text)];
}

export function targetsPassedInCell(code: string): TargetSetting[] {
  return readAll(PASSING, withoutComments(code));
}

/** Variables that a cell certainly removes when it succeeds. */
export function targetsClearedByCell(code: string): string[] {
  const cleared: string[] = [];
  let before = 0;
  for (let rest = code; ; rest = code.slice(before)) {
    const match = CLEARING.exec(rest);
    if (!match) return cleared;
    // Text in a multi-line string, or code that may not run, clears nothing.
    if (/["']{3}|[`{]|\b(?:return|exit|quit)\b/.test(code.slice(0, before + match.index)))
      return cleared;
    cleared.push(match[1]);
    before += match.index + match[0].length;
  }
}

function targetsSetIndirectly(code: string): TargetSetting[] {
  const variable = /["'`](SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)["'`]/.exec(code)?.[1];
  const passed = readAll(PASSING, code);
  const copied = COPYING.test(code) ? passed : [];
  if (!variable) return copied;
  const assigned = [...code.matchAll(INDIRECT)].map(([, text, word]) => ({
    variable,
    org: text ?? word ?? UNKNOWN,
  }));
  return assigned.length > 0 ? [...assigned, ...passed] : copied;
}

function uncoveredByCell(code: string): TargetSetting[] {
  return targetsUncoveredBy([...code.matchAll(MAYBE_CLEARING)].map(([, variable]) => variable));
}

function readAll(patterns: RegExp[], code: string): TargetSetting[] {
  return patterns.flatMap((pattern) =>
    // A bare word is a variable, which names no org, so its lookup fails closed.
    [...code.matchAll(pattern)].map(([, variable, text, word]) => ({
      variable,
      org: text ?? word ?? UNKNOWN,
    })),
  );
}

function withoutComments(code: string): string {
  return code.replace(/^[ \t]*(?:#|\/\/).*$/gm, "");
}
