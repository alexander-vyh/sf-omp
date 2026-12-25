/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Find the shell commands an OMP `eval` cell can start.
 *
 * OMP sends `tool.<name>()` calls made inside a cell through `tool_call` on
 * their own, but `sh()`, `!cmd`, `subprocess` and `Bun.$` start processes no
 * later hook sees. This reads the cell's source for those commands:
 *
 *   - every string or argv list that runs the Salesforce CLI, wherever it is,
 *     because cells often build a command first and run it later;
 *   - any command passed directly to a known process runner.
 *
 * Values only known at run time become `${expr}`. Commands assembled piece by
 * piece, helpers defined in an earlier cell, and script files stay invisible.
 */
import { basename, extractTargetOrg, type TokenizedCommand } from "./bash-ast.ts";
import { effectiveCommands, quote } from "./command-wrappers.ts";

/** One run-time value. The `$` keeps rules from trusting it. */
const VALUE = "${expr}";
/** Any number of run-time arguments, such as `*args`. */
const SPREAD = "${args}";

const RUNNER =
  /(?:^|\.)(?:sh|system|popen|Popen|run|call|check_call|check_output|getoutput|getstatusoutput|create_subprocess_shell|create_subprocess_exec|exec|execSync|execFile|execFileSync|spawn|spawnSync|execa|\$)$/;
const SF_WORD = /(?:^|[\s;&|(/'"`])(?:sf|sfdx)(?=\s|$)|@salesforce\/cli/;

/** After a run-time executable, these first arguments mean the Salesforce CLI. */
const SF_TOPIC = /^(?:agent|apex|api|data|deploy|env|force|org|package|project)(?::|$)/;

type Token =
  { kind: "string"; value: string } | { kind: "word" | "punct"; value: string } | { kind: "line" };

export interface EvalCellCommands {
  /** Shell text for the regular command and org-aware gates. */
  commands: string[];
  /** Salesforce CLI calls whose operation is only known at run time. */
  opaque: string[];
}

export function evalCellCommands(code: string, language: string): EvalCellCommands {
  const found = new Set<string>();
  collect(code, language !== "js", found);

  const commands = new Set<string>();
  const opaque = new Set<string>();
  for (const command of found) {
    commands.add(command);
    for (const { tokens } of effectiveCommands(command)) {
      if (tokens.head !== "sf") continue;
      const args = [...tokens.args];
      const hidesTarget = args.some(
        (arg, index) =>
          arg === SPREAD || (arg.startsWith("${") && !args[index - 1]?.startsWith("-")),
      );
      if (hidesTarget && !extractTargetOrg(tokens)) args.push("--target-org", SPREAD);
      const source = quote({ head: "sf", args });
      const words = args.filter((arg) => !arg.startsWith("-"));
      const hidesRestMethod = words.slice(0, 3).join(" ") === "api request rest";
      if (words.slice(0, 2).some((word) => word.startsWith("${"))) opaque.add(source);
      else if (hidesRestMethod && args.includes(SPREAD)) opaque.add(source);
      else if (hidesTarget) commands.add(source);
    }
  }
  return { commands: [...commands], opaque: [...opaque] };
}

function collect(code: string, python: boolean, found: Set<string>): void {
  const tokens = lex(code, python, found);
  const calls: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const previous = tokens[i - 1];
    if (token.kind === "punct") {
      if ("([{".includes(token.value)) {
        calls.push(token.value === "(" && previous?.kind === "word" ? previous.value : "");
        const argv = token.value === "{" ? undefined : readArgv(tokens, i, calls.at(-1) ?? "");
        if (argv && !ownToolCall(calls)) {
          if (inRunner(calls) || argv.args.concat(argv.head).some((word) => SF_WORD.test(word))) {
            found.add(quote(argv));
          }
        }
      } else if (")]}".includes(token.value)) calls.pop();
      continue;
    }
    if (token.kind !== "string") continue;

    const { value, end } = readConcatenation(tokens, i);
    i = end;
    if (ownToolCall(calls)) continue;
    const tagged = previous?.kind === "word" && RUNNER.test(previous.value);
    // `${SF} data update …`
    const command = value
      .trim()
      .replace(/^\$\{expr\}\s+(?=(\S+))/, (match, next: string) =>
        SF_TOPIC.test(next) ? "sf " : match,
      );
    if (tagged || inRunner(calls) || (SF_WORD.test(command) && /\s/.test(command))) {
      found.add(command);
    }
  }
}

function inRunner(calls: string[]): boolean {
  return calls.some((name) => RUNNER.test(name));
}

/** `tool.bash("…")` is checked when OMP dispatches it, unless a runner is nested inside. */
function ownToolCall(calls: string[]): boolean {
  const tool = calls.map((name) => /^tool\./.test(name)).lastIndexOf(true);
  return tool >= 0 && !inRunner(calls.slice(tool + 1));
}

/** Join `"a" "b"` and `"a" + expr + "b"` into one value. */
function readConcatenation(tokens: Token[], start: number): { value: string; end: number } {
  let value = textAt(tokens, start) ?? "";
  let i = start;
  for (;;) {
    const next = tokens[i + 1];
    const adjacent = next?.kind === "string";
    const plus = next?.kind === "punct" && next.value === "+";
    if (!adjacent && !plus) return { value, end: i };
    const operand = i + (adjacent ? 1 : 2);
    const text = textAt(tokens, operand);
    if (text !== undefined) {
      value += text;
      i = operand;
      continue;
    }
    // Stop before the expression so strings inside it are still read.
    return { value: value + (/\s$/.test(value) ? SPREAD : VALUE), end: i };
  }
}

function textAt(tokens: Token[], index: number): string | undefined {
  const token = tokens[index];
  return token?.kind === "string" ? token.value : undefined;
}

/**
 * Read `["sf", "data", verb, *rest]` or `spawn("sf", ["data", …])` as argv.
 * Returns undefined when the brackets hold something else.
 */
function readArgv(tokens: Token[], open: number, call: string): TokenizedCommand | undefined {
  const bracket = tokens[open];
  const isCall = bracket.kind === "punct" && bracket.value === "(";
  if (isCall && !(RUNNER.test(call) && isPunct(tokens[open + 2], ","))) return undefined;

  const words: string[] = [];
  let i = open + 1;
  let depth = 1;
  while (i < tokens.length && depth > 0) {
    const token = tokens[i];
    if (token.kind === "line" || isPunct(token, ",")) {
      i += 1;
      continue;
    }
    if (isPunct(token, "[") && isCall) {
      depth += 1;
      i += 1;
      continue;
    }
    if (isPunct(token, "]") || isPunct(token, ")")) {
      depth -= 1;
      i += 1;
      // `["sf", "data"] + rest`
      if (depth === 0 && isPunct(tokens[i], "+")) words.push(SPREAD);
      continue;
    }
    // Options objects, keyword arguments, and a mismatched `}` end the argument list.
    if (
      isPunct(token, "{") ||
      isPunct(token, "}") ||
      (token.kind === "word" && isPunct(tokens[i + 1], "="))
    )
      break;

    if (token.kind === "string") {
      const { value, end } = readConcatenation(tokens, i);
      words.push(value);
      i = end + 1;
    } else {
      const spread =
        isPunct(token, "*") || (token.kind === "word" && token.value.startsWith("..."));
      words.push(spread ? SPREAD : VALUE);
    }
    i = skipExpression(tokens, i);
  }

  // A lone string argument is a shell command, read as text by the caller.
  if (words.length === 0 || (isCall && words.length === 1)) return undefined;
  const [first, ...args] = words;
  if (first === SPREAD) return undefined;
  // `[SF_BIN, "data", "update"]`
  if (first === VALUE) return SF_TOPIC.test(args[0] ?? "") ? { head: "sf", args } : undefined;
  const isSf = /^sf(?:dx)?$/.test(basename(first));
  // `cmd = ["sf"]` is extended later.
  return { head: first, args: isSf && args.length === 0 ? [SPREAD] : args };
}

/** Advance to the next `,` or closing bracket at the current depth. */
function skipExpression(tokens: Token[], start: number): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== "punct") continue;
    if ("([{".includes(token.value)) depth += 1;
    else if (")]}".includes(token.value)) {
      if (depth === 0) return i;
      depth -= 1;
    } else if (token.value === "," && depth === 0) return i;
  }
  return tokens.length;
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token?.kind === "punct" && token.value === value;
}

// ─── Lexer ──────────────────────────────────────────────────────────────────────

function lex(code: string, python: boolean, found: Set<string>): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  let i = 0;

  if (python) {
    const script = /^\s*%%(?:bash|sh)\b[^\n]*\n([\s\S]*)$/.exec(code);
    if (script) {
      found.add(script[1]);
      return tokens;
    }
  }

  while (i < code.length) {
    const rest = code.slice(i, i + 400);

    if (python && depth === 0 && (i === 0 || code[i - 1] === "\n")) {
      const shell = /^[ \t]*(?:%\w+[ \t]+|[\w, \t]+=[ \t]*)?!{1,2}((?:\\\r?\n|[^\n])+)/.exec(
        code.slice(i),
      );
      if (shell) {
        found.add(shell[1].replace(/(?<![$\\])\{[^{}\n]*\}/g, VALUE).trim());
        i += shell[0].length;
        continue;
      }
    }

    const ch = code[i];
    if (ch === "\n") {
      if (depth === 0) tokens.push({ kind: "line" });
      i += 1;
      continue;
    }
    if (/\s/.test(ch) || ch === "\\") {
      i += 1;
      continue;
    }
    if (python ? ch === "#" : rest.startsWith("//")) {
      const end = code.indexOf("\n", i);
      i = end < 0 ? code.length : end;
      continue;
    }
    if (!python && rest.startsWith("/*")) {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 ? code.length : end + 2;
      continue;
    }
    if (!python && ch === "/" && startsRegex(tokens)) {
      const regex = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/.exec(code.slice(i));
      if (regex) {
        i += regex[0].length;
        tokens.push({ kind: "word", value: "regex" });
        continue;
      }
    }

    const quoted = python ? /^([rbuft]{0,2})("""|'''|"|')/i.exec(rest) : /^()(["'`])/.exec(rest);
    if (quoted) {
      const start = i + quoted[0].length;
      const text = readString(code, start, quoted[2], quoted[1].toLowerCase(), python, found);
      tokens.push({ kind: "string", value: text.value });
      i = text.end;
      continue;
    }

    const word = /^(?:\.{3})?[\w$]+(?:\??\.[\w$]+)*/.exec(rest) ?? /^\.[\w$]+/.exec(rest);
    if (word) {
      tokens.push({ kind: "word", value: word[0] });
      i += word[0].length;
      continue;
    }
    if ("([{".includes(ch)) depth += 1;
    if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

function startsRegex(tokens: Token[]): boolean {
  const previous = tokens.at(-1);
  if (!previous || previous.kind === "line") return true;
  // `x++ / 2` divides.
  if (
    (isPunct(previous, "+") || isPunct(previous, "-")) &&
    isPunct(tokens.at(-2), previous.value)
  ) {
    return false;
  }
  if (previous.kind === "word") return /^(?:return|typeof|case|in|of|await)$/.test(previous.value);
  return previous.kind === "punct" && !")]}".includes(previous.value);
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\n": "" };

function readString(
  code: string,
  start: number,
  delimiter: string,
  prefix: string,
  python: boolean,
  found: Set<string>,
): { value: string; end: number } {
  const multiline = delimiter.length === 3 || delimiter === "`";
  const opener = delimiter === "`" ? "${" : prefix.includes("f") ? "{" : undefined;
  let value = "";
  let i = start;
  while (i < code.length) {
    if (code.startsWith(delimiter, i)) {
      i += delimiter.length;
      break;
    }
    const ch = code[i];
    // An unterminated literal must not swallow the rest of the cell.
    if (ch === "\n" && !multiline) break;
    if (ch === "\\" && i + 1 < code.length) {
      const next = code[i + 1];
      value += prefix.includes("r") ? ch + next : (ESCAPES[next] ?? next);
      i += 2;
      continue;
    }
    if (opener === "{" && (code.startsWith("{{", i) || code.startsWith("}}", i))) {
      value += ch;
      i += 2;
      continue;
    }
    if (opener && code.startsWith(opener, i)) {
      const end = closingBrace(code, i + opener.length);
      collect(code.slice(i + opener.length, end), python, found);
      value += VALUE;
      i = end + 1;
      continue;
    }
    value += ch;
    i += 1;
  }
  // `"… {}".format(x)` and `"… %s" % x`
  if (python && !opener && SF_WORD.test(value)) {
    value = value.replace(/\{[\w.]*\}|%[sdr]/g, VALUE);
  }
  return { value, end: i };
}

function closingBrace(code: string, start: number): number {
  let depth = 1;
  let quote = "";
  for (let i = start; i < code.length; i += 1) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return i;
  }
  return code.length;
}
