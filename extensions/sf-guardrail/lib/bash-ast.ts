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
 * Text that ends inside an open quote or substitution means this parser lost its
 * place, so it also returns the plain operator split. Losing its place may then
 * add a prompt, but not hide the commands that follow.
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

/** A command that runs text as a script. */
const SCRIPT_READER = /(?:^|[\s/;&|(])(?:(?:ba|da|k|z)?sh(?=[\s<]|$)|(?:ssh|eval)\s)/;
/** A command that stores or prints a heredoc, which is then most often prose. */
const TEXT_READER = /(?:^|[;&|(])\s*(?:sudo\s+)?(?:cat|tee|git|gh)\s[^;&|]*<</;
/** The file that a line writes. */
const WRITTEN_FILE = /(?:(?<![\d&])>{1,2}|\btee(?:\s+-\w+)*\s)\s*["']?([^\s"'<>;&|]+)/;
const DOCUMENT = /\.(?!(?:ba|da|k|z)?sh$|command$|env\w*$)\w+$/;

/** Whether the heredoc that `line` opens may run as a script. */
function mayRun(line: string): boolean {
  if (SCRIPT_READER.test(line) || !TEXT_READER.test(line)) return true;
  const file = WRITTEN_FILE.exec(line)?.[1];
  return file !== undefined && !DOCUMENT.test(file);
}

/** Deeper nesting is read as text, which keeps hostile input linear. */
const MAX_NESTING = 20;

/**
 * Split shell text into simple commands while respecting quotes/escapes, so
 * gates inspect `cd force-app && sf project deploy start -o Prod` and multi-line
 * scripts instead of only the leading `cd`.
 *
 * Commands found inside substitutions and heredocs come after the top-level
 * ones, which keeps the first command first.
 */
export function splitSimpleCommands(command: string): string[] {
  return commandGroups(command).flat();
}

/**
 * The same commands, grouped by the line or substitution they share. Only
 * neighbors within a group can feed each other through a pipe.
 */
function commandGroups(command: string, depth = 0, inScript = false): string[][] {
  const source = command.trim();
  if (depth > MAX_NESTING) return source ? [[source]] : [];
  const groups: string[][] = [[]];
  const nested: string[][] = [];
  const heredocs: Heredoc[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let lost = false;
  let afterOperator = false;
  let wordStart = true;
  let lineStart = 0;
  let i = 0;

  // Not `push(...groups)`: a very long script would exceed the argument limit.
  const addNested = (found: string[][]) => {
    for (const group of found) nested.push(group);
  };
  const push = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) groups[groups.length - 1].push(trimmed);
    current = "";
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === "\\" && quote !== "'" && i + 1 < source.length) {
      const continuation = /^\\\r?\n/.exec(source.slice(i, i + 3));
      current += continuation ? " " : ch + source[i + 1];
      i += continuation ? continuation[0].length : 2;
      if (!continuation) wordStart = false;
      continue;
    }

    const substitution = quote === "'" ? undefined : substitutionAt(source, i);
    if (substitution) {
      // `bash -c "$(cat <<EOF …)"` runs what the substitution prints.
      addNested(commandGroups(substitution.body, depth + 1, SCRIPT_READER.test(current)));
      lost ||= !substitution.closed;
      current += source.slice(i, substitution.end);
      i = substitution.end;
      wordStart = false;
      continue;
    }

    const special = quote === "'" ? undefined : expansionEnd(source, i, quote === '"');
    if (special) {
      const text = source.slice(i, special);
      if (text.includes("$(") || text.includes("`")) {
        addNested(commandGroups(text.slice(2, -1), depth + 1));
      }
      current += text;
      i = special;
      wordStart = false;
      continue;
    }
    if (quote !== "'" && ch === "$" && source[i + 1] === "{") lost = true;

    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    const ansi = ansiQuoteEnd(source, i);
    if (ansi) {
      current += source.slice(i, ansi);
      i = ansi;
      wordStart = false;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      wordStart = false;
      continue;
    }

    if (ch === "#" && wordStart) {
      i = lineEnd(source, i);
      continue;
    }

    // `(( x = 1 << 3 ))` shifts; it does not open a heredoc.
    const arithmetic =
      ch === "(" && !current.trim() ? /^\(\([^\n;()`]*\)\)/.exec(source.slice(i, i + 200)) : null;
    if (arithmetic) {
      current += arithmetic[0];
      i += arithmetic[0].length;
      wordStart = false;
      continue;
    }

    const heredoc = heredocAt(source, i);
    if (heredoc) {
      heredocs.push(heredoc);
      current += source.slice(i, i + heredoc.length);
      i += heredoc.length;
      continue;
    }

    if (ch === "\n") {
      // `curl … |` continues on the next line.
      if (!afterOperator || current.trim()) {
        push();
        groups.push([]);
        afterOperator = false;
      }
      const runs = heredocs.length > 0 && (inScript || mayRun(source.slice(lineStart, i)));
      i += 1;
      for (const item of heredocs.splice(0)) {
        const body = readHeredoc(source, i, item, false);
        // Line by line, so a quote in prose cannot swallow the next command. A body
        // that may run is also read whole, to follow its multi-line strings. Nested
        // ones without a delimiter each reach to the end, so only the first are.
        for (const line of joinContinued(body.lines)) addNested(commandGroups(line, depth + 1));
        if (runs && (body.closed || depth < 2))
          addNested(commandGroups(body.lines.join("\n"), depth + 1));
        lost ||= !body.closed;
        i = body.end;
      }
      lineStart = i;
      wordStart = true;
      continue;
    }

    const isRedirect = ch === "&" && (source[i - 1] === ">" || source[i + 1] === ">");
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")" || (ch === "&" && !isRedirect)) {
      push();
      afterOperator = true;
      i += (ch === "|" || ch === "&") && source[i + 1] === ch ? 2 : 1;
      // After `(`, `)` or `|`, a `#` is more often part of a pattern such as
      // `=~ ^(a|b)#` than a comment.
      wordStart = ch === ";" || ch === "&";
      continue;
    }

    current += ch;
    wordStart = ch === " " || ch === "\t";
    i += 1;
  }
  push();
  if (quote || lost) {
    nested.push(splitAtOperators(source));
    if (source.includes("\n")) addNested(source.split("\n").map(splitAtOperators));
  }
  return [...groups, ...nested].filter((group) => group.length > 0);
}

/** Split at `;`, `|`, `||` and `&&` only, without reading substitutions or lines. */
export function splitAtOperators(command: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote: string | null = null;
  const push = (end: number) => {
    const text = command.slice(start, end).trim();
    if (text) out.push(text);
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") i += 1;
    else if (quote) quote = ch === quote ? null : quote;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ";" || ch === "|" || (ch === "&" && command[i + 1] === "&")) {
      push(i);
      if (ch !== ";" && command[i + 1] === ch) i += 1;
      start = i + 1;
    }
  }
  push(command.length);
  return out;
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** Characters taken by `<<EOF` itself. */
  length: number;
}

function heredocAt(source: string, i: number): Heredoc | undefined {
  if (source[i] !== "<" || source[i + 1] !== "<" || source[i - 1] === "<") return undefined;
  const match = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|((?:\\?[^\s\\;&|<>()'"`$])+))/.exec(
    source.slice(i, i + 200),
  );
  if (!match) return undefined;
  const delimiter = match[2] ?? match[3] ?? match[4].replaceAll("\\", "");
  return { delimiter, stripTabs: match[1] === "-", length: match[0].length };
}

/** Read a heredoc body from the start of its first line. */
function readHeredoc(
  source: string,
  start: number,
  { delimiter, stripTabs }: Heredoc,
  inSubstitution: boolean,
): { lines: string[]; end: number; closed: boolean } {
  const lines: string[] = [];
  let i = start;
  while (i < source.length) {
    const end = lineEnd(source, i);
    const line = source.slice(i, end);
    const text = stripTabs ? line.replace(/^\t+/, "") : line;
    if (text === delimiter) return { lines, end: Math.min(end + 1, source.length), closed: true };
    // Bash also ends the body at `EOF)` when that closes a substitution.
    if (inSubstitution && text.startsWith(`${delimiter})`)) {
      return { lines, end: end - text.length + delimiter.length, closed: true };
    }
    lines.push(line);
    i = end + 1;
  }
  return { lines, end: source.length, closed: false };
}

/** End of a `$'…'` string at `i`, where a backslash can escape the quote. */
function ansiQuoteEnd(source: string, i: number): number | undefined {
  if (source[i] !== "$" || source[i + 1] !== "'") return undefined;
  let end = i + 2;
  while (end < source.length && source[end] !== "'") end += source[end] === "\\" ? 2 : 1;
  return end < source.length ? end + 1 : undefined;
}

/** Longer expansions are read as text, which keeps malformed input linear. */
const MAX_EXPANSION = 500;

/** End of a `${…}` or `$$` at `i`. Undefined when there is none or it does not close. */
function expansionEnd(source: string, i: number, inDouble: boolean): number | undefined {
  if (source[i] !== "$") return undefined;
  if (source[i + 1] === "$") return i + 2;
  if (source[i + 1] !== "{") return undefined;
  let quote: string | null = null;
  let depth = 1;
  const limit = Math.min(source.length, i + MAX_EXPANSION);
  for (let end = i + 2; end < limit; end += 1) {
    const ch = source[end];
    if (ch === "\\" && quote !== "'") end += 1;
    else if (quote) quote = ch === quote ? null : quote;
    // Inside "…" a single quote is an ordinary character.
    else if (ch === '"' || (ch === "'" && !inDouble)) quote = ch;
    else if (ch === "$" && source[end + 1] === "{") {
      depth += 1;
      end += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return end + 1;
    }
  }
  return undefined;
}

/** Join lines that end in a backslash with the line they continue on. */
function joinContinued(lines: string[]): string[] {
  const out: string[] = [];
  let open = false;
  for (const line of lines) {
    if (open) out[out.length - 1] += `\n${line}`;
    else out.push(line);
    open = /(?:^|[^\\])(?:\\\\)*\\$/.test(line);
  }
  return out;
}

function lineEnd(source: string, i: number): number {
  const end = source.indexOf("\n", i);
  return end < 0 ? source.length : end;
}

/**
 * The `$(…)` or backtick substitution starting at `start`, if any. `closed` is
 * false when it runs to the end of the text.
 */
function substitutionAt(
  source: string,
  start: number,
  level = 0,
): { body: string; end: number; closed: boolean } | undefined {
  if (source[start] === "`") {
    let end = start + 1;
    while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
    const closed = end < source.length;
    return { body: source.slice(start + 1, end), end: Math.min(end + 1, source.length), closed };
  }
  if (source[start] !== "$" || source[start + 1] !== "(") return undefined;

  const arithmetic = source[start + 2] === "(";
  const heredocs: Heredoc[] = [];
  let depth = 1;
  let wordStart = true;
  let quote: string | null = null;
  let closed = true;
  let i = start + 2;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "\\" && quote !== "'") {
      wordStart = false;
      i += 2;
      continue;
    }
    if (quote !== "'" && level < MAX_NESTING) {
      const inner = substitutionAt(source, i, level + 1);
      if (inner) {
        closed &&= inner.closed;
        i = inner.end;
        wordStart = false;
        continue;
      }
    }
    const special = quote === "'" ? undefined : expansionEnd(source, i, quote === '"');
    if (special) {
      i = special;
      wordStart = false;
      continue;
    }
    if (quote !== "'" && ch === "$" && source[i + 1] === "{") closed = false;
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    const ansi = ansiQuoteEnd(source, i);
    if (ansi) {
      i = ansi;
      wordStart = false;
      continue;
    }
    if (!arithmetic && ch === "#" && wordStart) {
      i = lineEnd(source, i);
      continue;
    }
    const heredoc = arithmetic ? undefined : heredocAt(source, i);
    if (heredoc) {
      heredocs.push(heredoc);
      i += heredoc.length;
      continue;
    }
    if (ch === "\n") {
      i += 1;
      for (const item of heredocs.splice(0)) {
        const body = readHeredoc(source, i, item, true);
        closed &&= body.closed;
        i = body.end;
      }
      wordStart = true;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    wordStart = /[ \t;&]/.test(ch);
    i += 1;
  }
  const end = Math.min(i, source.length);
  return {
    body: source.slice(start + 2, depth === 0 ? end - 1 : end),
    end,
    closed: closed && depth === 0,
  };
}

export function tokenizeSimpleCommands(command: string): SimpleCommand[] {
  return splitSimpleCommands(command)
    .map((source) => ({ source, tokens: tokenizeSimple(source) }))
    .filter((item): item is SimpleCommand => item.tokens !== undefined);
}

/** Commands that share a line or substitution, for pipeline checks. */
export function tokenizeCommandGroups(command: string): TokenizedCommand[][] {
  return commandGroups(command).map((group) => tokenizeAll(group));
}

/** The commands `splitAtOperators()` finds. */
export function tokenizeAtOperators(command: string): TokenizedCommand[] {
  return tokenizeAll(splitAtOperators(command));
}

function tokenizeAll(sources: string[]): TokenizedCommand[] {
  return sources.map(tokenizeSimple).filter((item) => item !== undefined);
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
      if (source[i + 1] === "\n") push();
      else current += source[i + 1];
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
