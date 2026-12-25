/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Target orgs that a command sets for the ones after it.
 *
 * `export SF_TARGET_ORG=…` redirects every later `sf` call without `-o`. OMP keeps
 * one shell per agent, and another for `eval`, so that lasts across tool calls.
 * Each function here only collects possibilities: a later write is judged by the
 * default org and by every target that may be in force.
 */
import type { TokenizedCommand } from "./bash-ast.ts";

export const TARGET_VARIABLE = /^(?:SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)(?:=(.*))?$/s;
const DECLARATIONS = new Set(["export", "declare", "typeset", "readonly", "local"]);
/** Stands for a target that cannot be read. The `$` makes org lookup fail closed. */
const UNKNOWN = "${SF_TARGET_ORG}";
const MAX_TARGETS = 10;

/** Targets this command puts in the shell's environment. */
export function targetsExportedBy({ head, args }: TokenizedCommand): string[] {
  const words = [head, ...args];
  const assigns = DECLARATIONS.has(head) || words.every((word) => /^\w+=/.test(word));
  return assigns ? words.flatMap((word) => TARGET_VARIABLE.exec(word)?.[1] || []) : [];
}

/** Default targets that these `sf` arguments save. Later calls read them from disk. */
export function targetsConfiguredBy(sfArgs: readonly string[]): string[] {
  const [topic, action, ...names] = sfArgs.filter((arg) => !arg.startsWith("-"));
  if (topic !== "config" || action !== "set") return [];
  return names.flatMap((name, index) => {
    const setting = /^(?:target-org|defaultusername)(?:=(.*))?$/s.exec(name);
    return setting ? (setting[1] ?? names[index + 1]) || [] : [];
  });
}

/** Add targets, newest first. Too many to check one by one count as unknown. */
export function addTargets(
  current: readonly string[],
  added: readonly string[],
): readonly string[] {
  if (added.length === 0) return current;
  const all = [...new Set([...[...added].reverse(), ...current])];
  return all.length > MAX_TARGETS ? [UNKNOWN, ...all.slice(0, MAX_TARGETS - 1)] : all;
}

/** Targets an `eval` cell puts in its environment, such as `os.environ["SF_TARGET_ORG"] = "x"`. */
export function targetsSetInCell(code: string): string[] {
  const assignment =
    /(?:SF_TARGET_ORG|SFDX_DEFAULTUSERNAME)["']?\]?\s*[:=,](?!=)\s*(?:["']([^"'\n]+)["']|([\w.@-]+))?/g;
  // A bare word is a shell value or a variable. A variable names no org, so it fails closed.
  return [...code.matchAll(assignment)].map(([, text, word]) => text ?? word ?? UNKNOWN);
}
