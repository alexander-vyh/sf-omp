/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Behavior Proof: commands an OMP `eval` cell starts outside `tool.*` get the
 * same decisions as the same command sent through `bash`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgInfo } from "../../../lib/common/sf-environment/types.ts";

const ORG_TYPES: Record<string, OrgInfo["orgType"]> = {
  Prod: "production",
  OtherProd: "production",
  Dev: "sandbox",
};
let defaultOrg: string | undefined;

vi.mock("../../../lib/common/sf-environment/shared-runtime.ts", () => ({
  getCachedSfEnvironment: () => null,
}));
vi.mock("../../../lib/common/sf-environment/detect.ts", () => ({
  detectConfig: async () =>
    defaultOrg
      ? { hasTargetOrg: true, targetOrg: defaultOrg, location: "Global" }
      : { hasTargetOrg: false },
  detectOrg: async (alias: string) =>
    ORG_TYPES[alias]
      ? { detected: true, alias, orgId: `00D${alias}`, orgType: ORG_TYPES[alias] }
      : { detected: false, orgType: "unknown" },
}));

import { readBundledConfig } from "../lib/config.ts";
import { evaluateSafety } from "../lib/safety-kernel.ts";
import sfGuardrail from "../index.ts";

function evaluate(language: "py" | "js", code: string) {
  return evaluateSafety({
    toolName: "eval",
    input: { language, code },
    cwd: "/project",
    config: readBundledConfig(),
  });
}

const UPDATE = "sf data update record -s Account -i 001 -v Name=x -o Prod";
const ARGV = `["sf", "data", "update", "record", "-s", "Account", "-i", "001", "-o", "Prod"]`;

beforeEach(() => {
  defaultOrg = "Dev";
});

describe("production writes started by an eval cell", () => {
  it.each<["py" | "js", string, string]>([
    ["py", "sh()", `print(sh("${UPDATE}"))`],
    ["py", "a ! line", `!${UPDATE}`],
    ["py", "an assigned ! line", `out = !${UPDATE}`],
    ["py", "a %%bash cell", `%%bash\ncd app\n${UPDATE}`],
    ["py", "subprocess argv", `import subprocess\nsubprocess.run(${ARGV}, text=True)`],
    [
      "py",
      "multi-line argv",
      `run([\n  "sf",  # it's the CLI\n  "data", "update",\n  "-o", "Prod",\n])`,
    ],
    ["py", "a shell string", `subprocess.run("${UPDATE}", shell=True)`],
    ["py", "os.system", `import os; os.system('${UPDATE}')`],
    ["py", "a command stored first", `cmd = "${UPDATE}"\nsubprocess.run(cmd, shell=True)`],
    ["py", "stored argv", `cmd = ${ARGV}\nsubprocess.run(cmd)`],
    ["py", "a triple-quoted script", `sh("""\ncd app\n${UPDATE}\n""")`],
    ["py", "implicit concatenation", `sh("sf data " "update record -s A -i 1 "\n  "-o Prod")`],
    ["py", "bash -c argv", `subprocess.run(["bash", "-lc", "${UPDATE}"])`],
    [
      "py",
      "a full path",
      `subprocess.run(["/opt/homebrew/bin/sf", "data", "delete", "record", "-o", "Prod"])`,
    ],
    [
      "py",
      "a named executable",
      `SF = which("sf")\nsubprocess.run([SF, "data", "delete", "record", "-o", "Prod"])`,
    ],
    ["py", "an f-string", `sh(f"sf data update record -s {obj} -i {row['Id']} -o Prod")`],
    ["py", "a tool call holding a runner", `tool.write(content=sh("${UPDATE}"), path="x")`],
    ["js", "Bun.$", `const r = await Bun.$\`${UPDATE}\`.nothrow()`],
    ["js", "tagged sh", `await sh\`${UPDATE}\``],
    ["js", "Bun.spawn", `Bun.spawn(${ARGV})`],
    [
      "js",
      "execFile with argv",
      `execFileSync("sf", ["data", "update", "record", "-o", "Prod"], { cwd })`,
    ],
    ["js", "a quote inside a regex", `const clean = s.replace(/'/g, "");\nawait sh('${UPDATE}')`],
    ["js", "a nested template", `log(\`done \${await sh("${UPDATE}")}\`)`],
  ])("%s: confirms %s", async (language, _label, code) => {
    expect(await evaluate(language, code)).toMatchObject({
      action: "confirm",
      ruleId: "sf-data-mutate-prod",
      orgAlias: "Prod",
    });
  });

  it.each<["py" | "js", string]>([
    ["py", `sh(f"sf data update record -s Account -i 1 -o {org}")`],
    ["py", `sh("sf data update record -s Account -i 1 -o " + org)`],
    ["py", `sh("sf data update record -s Account -i 1 -o %s" % org)`],
    ["py", `subprocess.run(["sf", "data", "update", "record", *rest])`],
    ["py", `subprocess.run(["sf", "data", "update", "record"] + rest)`],
    ["js", "await Bun.$`sf data update record ${rest}`"],
  ])(
    "does not fall back to a sandbox default when the target is hidden: %s %s",
    async (lang, code) => {
      expect(await evaluate(lang, code)).toMatchObject({
        ruleId: "sf-data-mutate-prod",
        orgResolutionGuessed: true,
      });
    },
  );

  it.each<["py" | "js", string]>([
    ["py", `def sf(*a): return subprocess.run(["sf", *a, "-o", "Prod"])`],
    ["py", `cmd = ["sf"]\ncmd.extend(parts)`],
    ["py", `sh("sf " + command)`],
    ["py", `subprocess.run(["sf", "api", "request", "rest", path, *extra, "-o", "Prod"])`],
    ["js", "await Bun.$`sf ${args}`"],
    ["js", `spawn("sf", args)`],
  ])("asks when the operation is only known at run time: %s %s", async (language, code) => {
    expect((await evaluate(language, code))?.ruleId).toBe("eval-sf-opaque-prod");
  });

  it("applies dangerous-command rules to process runners", async () => {
    expect((await evaluate("py", `subprocess.run(["rm", "-rf", "/data/x"])`))?.ruleId).toBe(
      "rm-rf",
    );
    expect((await evaluate("py", "!git push --force"))?.ruleId).toBe("git-force-push");
  });

  it.each([
    ["the default org changed", `sh("sf data update record -s Account -i 001 -v Name=x")`],
    ["a kernel variable may have changed", `sh(f"sf data update record -s Account -o {org}")`],
    ["the operation is hidden", `subprocess.run(["sf", *args])`],
  ])("asks again for identical code because %s", async (_label, code) => {
    type Handler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean } | undefined>;
    const handlers = new Map<string, Handler>();
    sfGuardrail({
      events: { on: vi.fn(), emit: vi.fn() },
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
    } as never);
    // Take the broadest approval offered.
    const select = vi.fn(
      async (_title: string, choices: string[]) =>
        choices.find((choice) => /session/i.test(choice)) ?? choices[0],
    );
    const ctx = {
      cwd: "/project",
      hasUI: true,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "eval-approval" },
      ui: { select, notify: vi.fn(), setStatus: vi.fn() },
    };
    const call = { toolName: "eval", input: { language: "py", code } };

    defaultOrg = "Prod";
    expect(await handlers.get("tool_call")?.(call, ctx)).toBeUndefined();
    defaultOrg = "OtherProd";
    expect(await handlers.get("tool_call")?.(call, ctx)).toBeUndefined();

    expect(select).toHaveBeenCalledTimes(2);
  });

  it("scopes approval to the whole cell and names every gated command", async () => {
    const remove = "sf data delete record -s Account -i 001 -o Prod";
    const one = await evaluate("py", `sh("${UPDATE}")`);
    const both = await evaluate("py", `sh("${UPDATE}")\nsh("${remove}")`);
    expect(both?.reason).toContain(remove);
    expect(both?.fingerprint).not.toBe(one?.fingerprint);
  });

  it("is led by the production command, which auto-approval settings judge", async () => {
    expect(await evaluate("py", `sh("rm -rf build/out")\nsh("${UPDATE}")`)).toMatchObject({
      orgType: "production",
      orgAlias: "Prod",
    });
  });

  it("lets a block rule win over an earlier confirm rule", async () => {
    const config = readBundledConfig();
    const rule = config.orgAwareGate.rules.find((item) => item.id === "sf-apex-run-prod");
    if (rule) rule.behavior = "block";
    const decision = await evaluateSafety({
      toolName: "eval",
      input: { language: "py", code: `sh("${UPDATE}")\nsh("sf apex run -f x.apex -o Prod")` },
      cwd: "/project",
      config,
    });
    expect(decision).toMatchObject({ action: "block", ruleId: "sf-apex-run-prod" });
  });
});

describe("eval cells that stay prompt-free", () => {
  it.each<["py" | "js", string, string]>([
    ["py", "reads", `sh('sf data query -q "SELECT Id FROM Account" -o Prod')`],
    ["py", "argv reads", `subprocess.run(["sf", "data", "query", "-q", soql, "-o", org])`],
    ["py", "reads with extra args", `subprocess.run(["sf", "org", "display", *extra])`],
    ["py", "sandbox writes", `sh("${UPDATE.replace("Prod", "Dev")}")`],
    ["py", "tool.bash, checked on dispatch", `await tool.bash(command="${UPDATE}", i="x")`],
    ["py", "prose", `print("Next: run sf data update record on Prod")`],
    ["py", "comments", `# ${UPDATE}\nx = 1`],
    [
      "py",
      "ordinary code",
      `data = {"update": [1, 2]}\nrows = [name, "data", "update"][0]\nx != y`,
    ],
    ["py", "danger words outside a runner", `labels = ["shutdown", "reboot", "sudo"]`],
    [
      "js",
      "ordinary code",
      `const m = /(["'])x\\1/.exec(s); const t = \`\${a / b}\`; // it's fine`,
    ],
  ])("%s: %s", async (language, _label, code) => {
    expect(await evaluate(language, code)).toBeUndefined();
  });
});

describe("eval cells the lexer misreads", () => {
  it.each<["py" | "js", string]>([
    ["py", "rows = [1, 2}"],
    ["py", 'x = {"out": run("a", "b"}'],
    ["js", 'const o = { args: ["a", "b" };'],
    ["js", "const y = { a: [n++ / 2, 1], b: 3 / 4 };"],
    ["js", "if (ok) { run(a, b++ / 2); c = d / 2 }"],
  ])("returns instead of looping: %s %s", async (language, code) => {
    expect(await evaluate(language, code)).toBeUndefined();
  });

  it("still finds a write after a mismatched bracket", async () => {
    expect((await evaluate("py", `rows = [1, 2}\nsh("${UPDATE}")`))?.ruleId).toBe(
      "sf-data-mutate-prod",
    );
    expect(
      (await evaluate("js", `const y = [n++ / 2, 1]; await sh("${UPDATE}"); 3 / 4`))?.ruleId,
    ).toBe("sf-data-mutate-prod");
  });
});
