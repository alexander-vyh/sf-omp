/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Tokenizer and AST matcher tests.
 *
 * Focus areas:
 *   - Quoting and escape handling — a string literal must not pollute tokens.
 *   - Flag-vs-positional detection for both `-o MyOrg` and `--target-org=MyOrg`.
 *   - Subcommand walking through an arbitrary number of leading flags.
 *   - Pipeline termination so we only consider the first simple command.
 */
import { describe, expect, it } from "vitest";
import {
  extractTargetOrg,
  matches,
  splitSimpleCommands,
  tokenize,
  tokenizeSimpleCommands,
} from "../lib/bash-ast.ts";

describe("tokenize", () => {
  it("strips path from head word", () => {
    const tokens = tokenize("/usr/local/bin/sf project deploy start");
    expect(tokens?.head).toBe("sf");
  });

  it("preserves path-valued environment assignments before a command", () => {
    const tokens = tokenize("PI_CODING_AGENT_DIR=/tmp/pi-test pi auth check");
    expect(tokens).toEqual({
      head: "PI_CODING_AGENT_DIR=/tmp/pi-test",
      args: ["pi", "auth", "check"],
    });
  });

  it("respects single quotes", () => {
    const tokens = tokenize("echo 'sf org delete prod'");
    expect(tokens?.head).toBe("echo");
    expect(tokens?.args).toEqual(["sf org delete prod"]);
  });

  it("respects double quotes and backslash escapes", () => {
    const tokens = tokenize(
      'sf data query --query "SELECT Id FROM Account WHERE Name = \\"ACME\\""',
    );
    expect(tokens?.head).toBe("sf");
    expect(tokens?.args[0]).toBe("data");
    expect(tokens?.args[3]).toBe('SELECT Id FROM Account WHERE Name = "ACME"');
  });

  it("stops at pipeline and && terminators", () => {
    expect(tokenize("sf project deploy start && echo done")?.args).toEqual([
      "project",
      "deploy",
      "start",
    ]);
    expect(tokenize("sf org list --all | grep prod")?.args).toEqual(["org", "list", "--all"]);
  });

  it("splits shell chains into simple commands without splitting quoted text", () => {
    expect(splitSimpleCommands("cd force-app && sf project deploy start -o Prod")).toEqual([
      "cd force-app",
      "sf project deploy start -o Prod",
    ]);
    expect(
      tokenizeSimpleCommands("echo 'a && b'; sf org list").map((item) => item.tokens.head),
    ).toEqual(["echo", "sf"]);
  });

  it("returns undefined for empty input", () => {
    expect(tokenize("")).toBeUndefined();
    expect(tokenize("   ")).toBeUndefined();
  });
});

describe("splitSimpleCommands", () => {
  it("reads each heredoc line a few times at most, however many are open", () => {
    const lines = 2_000;
    const nested = Array.from({ length: lines }, (_, i) => `bash <<A${i}`).join("\n");
    expect(splitSimpleCommands(nested).length).toBeLessThan(10 * lines);
    const code = 'std::cout << "it\'s " << x << "\\n";\n'.repeat(lines);
    expect(splitSimpleCommands(`bash <<'EOF'\n${code}EOF`).length).toBeLessThan(10 * lines);
  });

  it("finds the last command of a very long malformed script", () => {
    const script = `${"echo $(date\n".repeat(40_000)}rm -rf build/out`;
    expect(splitSimpleCommands(script).includes("rm -rf build/out")).toBe(true);
  });
});

describe("matches (AST)", () => {
  it("matches a simple subCmd chain", () => {
    const tokens = tokenize("sf project deploy start -o MyOrg")!;
    expect(matches(tokens, { cmd: "sf", subCmd: ["project", "deploy"] })).toBe(true);
    expect(matches(tokens, { cmd: "sf", subCmd: ["project", "retrieve"] })).toBe(false);
  });

  it("supports alternatives in a subCmd position", () => {
    const tokens = tokenize("sf data upsert --file x.csv -o prod")!;
    expect(matches(tokens, { cmd: "sf", subCmd: ["data", ["delete", "update", "upsert"]] })).toBe(
      true,
    );
    expect(matches(tokens, { cmd: "sf", subCmd: ["data", ["delete"]] })).toBe(false);
  });

  it("skips over leading flags", () => {
    const tokens = tokenize("sf --json apex run -f script.apex -o MyOrg")!;
    expect(matches(tokens, { cmd: "sf", subCmd: ["apex", "run"] })).toBe(true);
  });

  it("enforces flagIn constraints", () => {
    const del = tokenize("sf org api /custom --method DELETE -o prod")!;
    const get = tokenize("sf org api /custom --method GET -o prod")!;
    const spec = {
      cmd: "sf",
      subCmd: ["org", "api"],
      flagIn: { "--method": ["DELETE", "PATCH", "PUT"] },
    };
    expect(matches(del, spec)).toBe(true);
    expect(matches(get, spec)).toBe(false);
  });

  it("flag values work with = shorthand", () => {
    const tokens = tokenize("sf org api /x --method=PUT -o prod")!;
    expect(
      matches(tokens, {
        cmd: "sf",
        subCmd: ["org", "api"],
        flagIn: { "--method": ["PUT"] },
      }),
    ).toBe(true);
  });
});

describe("extractTargetOrg", () => {
  it("prefers -o over --target-org when both are present", () => {
    const tokens = tokenize("sf project deploy start -o Alias1 --target-org Alias2")!;
    expect(extractTargetOrg(tokens)).toBe("Alias1");
  });

  it("accepts --target-org=Alias shorthand", () => {
    const tokens = tokenize("sf project deploy start --target-org=Prod")!;
    expect(extractTargetOrg(tokens)).toBe("Prod");
  });

  it("returns undefined when no target-org flag is present", () => {
    const tokens = tokenize("sf project deploy start")!;
    expect(extractTargetOrg(tokens)).toBeUndefined();
  });
});
