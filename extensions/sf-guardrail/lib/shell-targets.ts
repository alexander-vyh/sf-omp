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

/** Targets this command puts in the shell's environment. */
export function targetsExportedBy({ head, args }: TokenizedCommand): TargetSetting[] {
  const words = [head, ...args];
  if (!DECLARATIONS.has(head) && !words.every((word) => /^\w+=/.test(word))) return [];
  return words.flatMap((word) => {
    const [, variable, org] = TARGET_VARIABLE.exec(word) ?? [];
    return org ? { variable, org } : [];
  });
}

/** Default targets that this command saves with `sf config set`. Later calls read them from disk. */
export function targetsConfiguredBy({ head, args }: TokenizedCommand): string[] {
  const [topic, action, ...names] = args.filter((arg) => !arg.startsWith("-"));
  if (head !== "sf" || topic !== "config" || action !== "set") return [];
  return names.flatMap((name, index) => {
    const setting = /^(?:target-org|defaultusername)(?:=(.*))?$/s.exec(name);
    return setting ? (setting[1] ?? names[index + 1]) || [] : [];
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
  `(?:putenv|setdefault)\\(\\s*["']${NAME}["']\\s*,\\s*${VALUE}`,
  `environ\\.update\\([^)]*?["']?${NAME}["']?\\s*[:=]\\s*${VALUE}`,
  `^\\s*%(?:set_)?env\\s+${NAME}[ \\t=]+${VALUE}`,
].map((source) => new RegExp(source, "gm"));
/** Settings for one child process, such as `env={"SF_TARGET_ORG": "x"}`. */
const PASSING = [
  `["']${NAME}["']\\s*:\\s*${VALUE}`,
  `(?<!["'\\w.])${NAME}\\s*[:=](?!=)\\s*${VALUE}`,
].map((source) => new RegExp(source, "gm"));
const CLEARING = new RegExp(
  `^(?:del\\s+os\\.environ\\[\\s*["']|os\\.environ\\.pop\\(\\s*["']|os\\.unsetenv\\(\\s*["']|delete\\s+process\\.env(?:\\.|\\[\\s*["']))${NAME}`,
  "gm",
);

export function targetsLastingAfterCell(code: string): TargetSetting[] {
  return readAll(LASTING, withoutComments(code));
}

export function targetsPassedInCell(code: string): TargetSetting[] {
  return readAll(PASSING, withoutComments(code));
}

/** Variables that a cell removes at its top level. */
export function targetsClearedByCell(code: string): string[] {
  return [...code.matchAll(CLEARING)].map(([, variable]) => variable);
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
  return code.replace(/^\s*(?:#|\/\/).*$/gm, "");
}
