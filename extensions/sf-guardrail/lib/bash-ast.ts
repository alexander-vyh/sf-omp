/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Minimal shell-command tokenizer + structural matcher.
 *
 * Why hand-rolled instead of a package:
 *   We only need three things from the bash input:
 *     1. head word          → "sf"
 *     2. positional args    → ["project", "deploy", "start"]
 *     3. flag values        → { "-o": "Prod", "--method": "DELETE" }
 *   `shell-parse` is abandoned (deps published 2012). `shell-quote` is the
 *   maintained equivalent but its API shape doesn't fit ours any better than
 *   60 lines of tokenizer. Zero runtime deps is strictly nicer for a safety
 *   extension that runs on every tool_call.
 *
 * `splitSimpleCommands()` separates `;`, `&`, `&&`, `|`, `||`, newlines and
 * subshell parentheses, and also returns the commands inside `$(…)`, backticks
 * and heredoc bodies. Heredoc lines count as commands even when the reader is
 * not a shell: a false positive only asks for confirmation.
 *
 * What we do NOT attempt to model: variable expansion, functions, aliases, and
 * script files.
 *
 * Matching semantics are documented on ShellAstMatch in types.ts.
 */
import type { ShellAstMatch } from "./types.ts";

export interface TokenizedCommand {
  /** The first non-empty token, stripped of its path (`/usr/bin/sf` → `sf`). */
  head: string;
  /** Every token after the head, in order, including flags. */
  args: string[];
}

export interface SimpleCommand {
  /** Source for this simple command, trimmed and quote-preserving. */
  source: string;
  /** Parsed head + args for this simple command. */
  tokens: TokenizedCommand;
}

/**
 * Tokenize the first simple command of a shell line into words, respecting
 * single quotes, double quotes, and backslash escapes.
 *
 * Returns `undefined` when the input has no head word (empty or whitespace).
 */
export function tokenize(command: string): TokenizedCommand | undefined {
  const first = splitSimpleCommands(command)[0];
  return first ? tokenizeSimple(first) : undefined;
}

/**
 * Split shell text into simple commands while respecting quotes/escapes, so
 * gates inspect `cd force-app && sf project deploy start -o Prod` and multi-line
 * scripts instead of only the leading `cd`.
 *
 * Commands found inside substitutions and heredocs come after the top-level
 * ones, which keeps pipeline neighbors adjacent and the first command first.
 */
export function splitSimpleCommands(command: string): string[] {
  const source = command.replace(/\\\r?\n/g, " ").trim();
  const out: string[] = [];
  const nested: string[] = [];
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let i = 0;

  const push = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) out.push(trimmed);
    current = "";
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === "\\" && quote !== "'" && i + 1 < source.length) {
      current += ch + source[i + 1];
      i += 2;
      continue;
    }

    const substitution = quote === "'" ? undefined : substitutionAt(source, i);
    if (substitution) {
      nested.push(...splitSimpleCommands(substitution.body));
      current += source.slice(i, substitution.end);
      i = substitution.end;
      continue;
    }

    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "#" && (i === 0 || /[\s;&|()]/.test(source[i - 1]))) {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    const heredoc = /^<<(-?)[ \t]*(["']?)([\w.-]+)\2/.exec(source.slice(i, i + 200));
    if (heredoc && source[i - 1] !== "<") {
      heredocs.push({ delimiter: heredoc[3], stripTabs: heredoc[1] === "-" });
      current += heredoc[0];
      i += heredoc[0].length;
      continue;
    }

    if (ch === "\n") {
      push();
      i += 1;
      for (const { delimiter, stripTabs } of heredocs.splice(0)) {
        while (i < source.length) {
          const end = source.indexOf("\n", i);
          const line = source.slice(i, end < 0 ? source.length : end);
          i = end < 0 ? source.length : end + 1;
          if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
          // One line at a time: prose quotes must not swallow the next command.
          nested.push(...splitSimpleCommands(line));
        }
      }
      continue;
    }

    const isRedirect = ch === "&" && (source[i - 1] === ">" || source[i + 1] === ">");
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")" || (ch === "&" && !isRedirect)) {
      push();
      i += (ch === "|" || ch === "&") && source[i + 1] === ch ? 2 : 1;
      continue;
    }

    current += ch;
    i += 1;
  }
  push();
  return [...out, ...nested];
}

/** The `$(…)` or backtick substitution starting at `start`, if any. */
function substitutionAt(source: string, start: number): { body: string; end: number } | undefined {
  if (source[start] === "`") {
    let end = start + 1;
    while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
    return { body: source.slice(start + 1, end), end: Math.min(end + 1, source.length) };
  }
  if (source[start] !== "$" || source[start + 1] !== "(") return undefined;

  let depth = 1;
  let quote: string | null = null;
  let i = start + 2;
  for (; i < source.length && depth > 0; i += 1) {
    const ch = source[i];
    if (ch === "\\" && quote !== "'") i += 1;
    else if (quote) quote = ch === quote ? null : quote;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
  }
  return { body: source.slice(start + 2, depth === 0 ? i - 1 : i), end: i };
}

export function tokenizeSimpleCommands(command: string): SimpleCommand[] {
  return splitSimpleCommands(command)
    .map((source) => ({ source, tokens: tokenizeSimple(source) }))
    .filter((item): item is SimpleCommand => item.tokens !== undefined);
}

export function hasShellChain(command: string): boolean {
  return splitSimpleCommands(command).length > 1;
}

function tokenizeSimple(source: string): TokenizedCommand | undefined {
  if (source.length === 0) return undefined;

  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let i = 0;

  const push = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };

  while (i < source.length) {
    const ch = source[i];

    const substitution = quote === "'" ? undefined : substitutionAt(source, i);
    if (substitution) {
      current += source.slice(i, substitution.end);
      i = substitution.end;
      continue;
    }

    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < source.length) {
        current += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < source.length) {
      current += source[i + 1];
      i += 2;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\n") {
      push();
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }
  push();

  if (tokens.length === 0) return undefined;
  const headRaw = tokens.shift();
  if (!headRaw) return undefined;
  return { head: basename(headRaw), args: tokens };
}

export function basename(p: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(p)) return p;
  const idx = p.lastIndexOf("/");
  return idx >= 0 ? p.slice(idx + 1) : p;
}

/**
 * Walk the non-flag positional args of the tokenized command in order, and
 * test them against the matcher's `subCmd`. Each matcher entry is either a
 * literal ("project") or an array of alternatives (["delete","update"]).
 *
 * Flags and their values are skipped during the walk so a rule like
 * `["apex","run"]` still matches `sf --json apex run -f script.apex`.
 */
export function matches(tokens: TokenizedCommand, spec: ShellAstMatch): boolean {
  if (tokens.head !== spec.cmd) return false;

  if (spec.subCmd && spec.subCmd.length > 0) {
    const positionals = extractPositionals(tokens.args);
    if (positionals.length < spec.subCmd.length) return false;
    for (let i = 0; i < spec.subCmd.length; i++) {
      const expected = spec.subCmd[i];
      const actual = positionals[i];
      if (Array.isArray(expected)) {
        if (!expected.includes(actual)) return false;
      } else if (expected !== actual) {
        return false;
      }
    }
  }

  const flags = extractFlags(tokens.args);
  if (spec.flagIn) {
    for (const [flagName, allowed] of Object.entries(spec.flagIn)) {
      const value = flags.get(flagName);
      if (value === undefined) return false;
      if (!allowed.includes(value)) return false;
    }
  }
  if (spec.anyFlag) {
    return spec.anyFlag.some(({ names, values }) =>
      names.some((name) => {
        const value = flags.get(name);
        if (value === undefined) return false;
        // A shell variable hides the value, so it counts as a match.
        return !values || values.includes(value) || value.includes("$");
      }),
    );
  }

  return true;
}

/**
 * Return every non-flag token in order.
 *
 * We deliberately do NOT try to distinguish "boolean flag" from "value-taking
 * flag" because that would require a per-command schema. Instead we rely on
 * the fact that every sf/git invocation we care about places its subcommand
 * chain (`project deploy start`, `apex run`, `api request rest`) before any flag. So
 * "drop tokens starting with `-`" leaves the subcommand chain plus the tail
 * of positional values (file paths, URLs, aliases); the matcher only checks
 * the first N positions of `subCmd`, so trailing values are harmless.
 *
 * This sidesteps the `--json apex run` footgun where a positional walker that
 * assumes `--json` takes a value would consume `apex` and miss the match.
 */
function extractPositionals(args: string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    out.push(arg);
  }
  return out;
}

/**
 * Return a map of flag name → string value for every `--flag value`,
 * `--flag=value`, `-o value`, `-ovalue` pair found. Boolean flags map to the
 * literal string `""`.
 *
 * The map key is the full flag token as it appeared on the command
 * line (`--method` / `-o`). Callers decide whether to match short vs long.
 */
function extractFlags(args: string[]): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        out.set(arg.slice(0, eq), arg.slice(eq + 1));
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          out.set(arg, next);
          i += 2;
          continue;
        }
        out.set(arg, "");
      }
      i += 1;
      continue;
    }
    if (/^-[A-Za-z]./.test(arg)) {
      out.set(arg.slice(0, 2), arg.slice(2).replace(/^=/, ""));
      i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        out.set(arg, next);
        i += 2;
        continue;
      }
      out.set(arg, "");
      i += 1;
      continue;
    }
    i += 1;
  }
  return out;
}

// ─── Target-org extraction (Salesforce-specific helper) ─────────────────────────

/**
 * Parse the target-org alias from a tokenized sf command. Recognizes both
 * `-o <alias>` and `--target-org <alias>` (and the `--target-org=<alias>`
 * shorthand), plus the legacy `-u` / `--targetusername`. Returns `undefined` when the flag is absent so callers can
 * fall back to the default-org alias from the env cache.
 */
export function extractTargetOrg(tokens: TokenizedCommand): string | undefined {
  const flags = extractFlags(tokens.args);
  return (
    flags.get("-o") ||
    flags.get("--target-org") ||
    flags.get("--targetusername") ||
    flags.get("-u") ||
    undefined
  );
}
