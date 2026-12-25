/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Behavior Proof: a production write without `-o` is judged by the target org
 * that an earlier command, tool call, or eval cell put in force.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgInfo } from "../../../lib/common/sf-environment/types.ts";

const ORG_TYPES: Record<string, OrgInfo["orgType"]> = {
  Prod: "production",
  ProdTwin: "production",
  Dev: "sandbox",
  OtherDev: "sandbox",
  ThirdDev: "sandbox",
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
      ? {
          detected: true,
          alias,
          orgId: `00D${alias.replace("Twin", "")}`,
          orgType: ORG_TYPES[alias],
        }
      : { detected: false, orgType: "unknown" },
}));

import { readBundledConfig } from "../lib/config.ts";
import { evaluateSafety } from "../lib/safety-kernel.ts";
import sfGuardrail from "../index.ts";

const WRITE = "sf data update record -s Account -i 001 -v Name=x";

beforeEach(() => {
  defaultOrg = "Dev";
});

function evaluate(toolName: "bash" | "eval", source: string, language = "py") {
  const input = toolName === "bash" ? { command: source } : { language, code: source };
  return evaluateSafety({ toolName, input, cwd: "/project", config: readBundledConfig() });
}

describe("a target set earlier in the same call", () => {
  it.each([
    ["export &&", `export SF_TARGET_ORG=Prod && ${WRITE}`],
    ["export on its own line", `export SF_TARGET_ORG=Prod\n${WRITE}`],
    ["export among others", `export A=1 SF_TARGET_ORG="Prod" B=2; ${WRITE}`],
    ["declare -x", `declare -x SF_TARGET_ORG=Prod; ${WRITE}`],
    ["an assignment and a later export", `SF_TARGET_ORG=Prod\nexport SF_TARGET_ORG\n${WRITE}`],
    ["the legacy variable", `export SFDX_DEFAULTUSERNAME=Prod && ${WRITE}`],
    ["sf config set", `sf config set target-org Prod && ${WRITE}`],
    ["sf config set =", `sf config set target-org=Prod --global; ${WRITE}`],
    ["a legacy config set", `sfdx force:config:set defaultusername=Prod && ${WRITE}`],
    ["a script", `bash <<'EOF'\nexport SF_TARGET_ORG=Prod\n${WRITE}\nEOF`],
    ["bash -c", `bash -c 'export SF_TARGET_ORG=Prod; ${WRITE}'`],
    ["a later substitution", `export SF_TARGET_ORG=Prod; x=$(${WRITE})`],
    ["a branch", `if true; then export SF_TARGET_ORG=Prod; fi; ${WRITE}`],
    ["a config set in a substitution", `x=$(sf config set target-org Prod --json); ${WRITE}`],
    ["a config set in a script", `bash <<'EOF'\nsf config set target-org Prod\nEOF\n${WRITE}`],
    [
      "an export the legacy variable cannot override",
      `export SF_TARGET_ORG=Prod; SFDX_DEFAULTUSERNAME=Dev ${WRITE}`,
    ],
    ["one of two exports", `export SF_TARGET_ORG=Prod; export SF_TARGET_ORG=OtherDev; ${WRITE}`],
  ])("counts after %s", async (_label, command) => {
    expect(await evaluate("bash", command)).toMatchObject({
      action: "confirm",
      ruleId: "sf-data-mutate-prod",
      orgAlias: "Prod",
    });
  });

  it("says where the target came from", async () => {
    const reason = async (command: string) => (await evaluate("bash", command))?.reason;
    expect(await reason(`export SF_TARGET_ORG=Prod && ${WRITE}`)).toContain("SF_TARGET_ORG");
    expect(await reason(`${WRITE} -o Prod`)).not.toContain("SF_TARGET_ORG");
  });

  it("counts for an org delete", async () => {
    expect(
      await evaluate("bash", "export SF_TARGET_ORG=OtherDev && sf org delete sandbox --no-prompt"),
    ).toMatchObject({ ruleId: "sf-org-delete", orgAlias: "OtherDev" });
  });

  it("fails closed on a target it cannot read, or on very many", async () => {
    expect(await evaluate("bash", `export SF_TARGET_ORG="$ORG" && ${WRITE}`)).toMatchObject({
      orgResolutionGuessed: true,
    });
    const many = Array.from({ length: 30 }, (_, i) => `export SF_TARGET_ORG=Sandbox${i}`);
    ORG_TYPES.Sandbox0 = "sandbox";
    expect((await evaluate("bash", [...many, WRITE].join("\n")))?.action).toBe("confirm");
  });

  it("does not override a target the write names itself", async () => {
    for (const command of [
      `export SF_TARGET_ORG=Prod && ${WRITE} -o Dev`,
      `export SF_TARGET_ORG=Prod && SF_TARGET_ORG=Dev ${WRITE}`,
      "export SF_TARGET_ORG=Prod && sf data query -q 'SELECT Id FROM Account'",
      `export SF_TARGET_ORG=OtherDev && ${WRITE}`,
      `echo SF_TARGET_ORG=Prod && ${WRITE}`,
      `sf config get target-org && ${WRITE}`,
    ]) {
      expect(await evaluate("bash", command), command).toBeUndefined();
    }
  });

  it("still judges the default org, and names one org once", async () => {
    defaultOrg = "Prod";
    expect(await evaluate("bash", `export SF_TARGET_ORG=Dev && ${WRITE}`)).toMatchObject({
      orgAlias: "Prod",
    });
    const same = await evaluate("bash", `export SF_TARGET_ORG=ProdTwin && ${WRITE}`);
    expect(same?.approvalScope?.label).toBe("this exact org-aware command");
  });
});

describe("a write behind a less common launcher", () => {
  const PROD = `${WRITE} -o Prod`;
  it.each([
    `caffeinate -i ${PROD}`,
    `stdbuf -oL ${PROD}`,
    `doas -u me ${PROD}`,
    `setsid ${PROD}`,
    `parallel -j 2 ${PROD} ::: 1 2`,
    `env -S "${PROD}"`,
    `env A=b -S '${PROD}'`,
    `find . -name '*.csv' -exec ${PROD} \\;`,
    `dash -c "${PROD}"`,
    `bunx @salesforce/cli ${PROD.slice(3)}`,
    `pnpm dlx @salesforce/cli@latest ${PROD.slice(3)}`,
    `pnpm exec sf ${PROD.slice(3)}`,
    `npm exec -- sf ${PROD.slice(3)}`,
    `yarn sf ${PROD.slice(3)}`,
    `npx -p @salesforce/cli sf ${PROD.slice(3)}`,
    `npm exec --package @salesforce/cli -- sf ${PROD.slice(3)}`,
    `parallel "${PROD} {}" ::: a b`,
    `parallel --halt now,fail=1 ${PROD}`,
    `watch -n 5 "${PROD}"`,
    `watch -n 5 bash -lc 'exec ${PROD}'`,
    `find . -exec echo {} \\; -exec ${PROD} \\;`,
    `env -iS "${PROD}"`,
    `env FOO=1 xargs -S 2048 -I{} ${PROD}`,
  ])("prompts for %s", async (command) => {
    expect(await evaluate("bash", command)).toMatchObject({
      ruleId: "sf-data-mutate-prod",
      orgAlias: "Prod",
    });
  });

  it("leaves ordinary package and find commands alone", async () => {
    for (const command of [
      "npm install -g @salesforce/cli",
      "pnpm add -D @salesforce/cli",
      "find . -name '*.ts' -exec grep -l sf {} +",
      "caffeinate -i npm test",
    ]) {
      expect(await evaluate("bash", command), command).toBeUndefined();
    }
  });
});

describe("a target set by an earlier call", () => {
  type Handler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean } | undefined>;
  type Tool = "bash" | "eval";
  let sessions = 0;

  function session(answer = "Allow once") {
    const handlers = new Map<string, Handler>();
    sfGuardrail({
      events: { on: vi.fn(), emit: vi.fn() },
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      appendEntry: vi.fn(),
    } as never);
    const id = `targets-${(sessions += 1)}`;
    const entries: unknown[] = [];
    const select = vi.fn(async (_title: string, choices: string[]) =>
      answer === "session" ? (choices.find((item) => /session/i.test(item)) ?? choices[0]) : answer,
    );
    const ctx = {
      cwd: "/project",
      hasUI: true,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => id, getEntries: () => entries },
      ui: { select, notify: vi.fn(), setStatus: vi.fn() },
    };
    let calls = 0;
    /** Judge one call and return its id and the prompt it raised, if any. */
    const judge = async (toolName: Tool, input: object) => {
      select.mockClear();
      const toolCallId = `${id}-${(calls += 1)}`;
      await handlers.get("tool_call")?.({ toolName, toolCallId, input }, ctx);
      return { toolCallId, prompt: select.mock.calls[0]?.[0] };
    };
    const finish = (toolCallId: string, isError = false) =>
      entries.push({ type: "message", message: { role: "toolResult", toolCallId, isError } });
    const inputFor = (toolName: Tool, source: string) =>
      toolName === "bash" ? { command: source } : { language: "py", code: source };
    /** One call that runs to its end. */
    const run = async (toolName: Tool, source: string, isError = false, extra = {}) => {
      const { toolCallId, prompt } = await judge(toolName, {
        ...inputFor(toolName, source),
        ...extra,
      });
      finish(toolCallId, isError);
      return prompt;
    };
    return { run, judge, finish };
  }

  it.each([
    ["export", "export SF_TARGET_ORG=Prod"],
    ["the legacy variable", "export SFDX_DEFAULTUSERNAME=Prod"],
    ["a block", "{ export SF_TARGET_ORG=Prod; }"],
    ["eval", "eval 'export SF_TARGET_ORG=Prod'"],
    ["a function", "f() { export SF_TARGET_ORG=Prod; }; f"],
    ["two steps", "SF_TARGET_ORG=Prod"],
  ])("is remembered after %s", async (_label, change) => {
    const { run } = session();
    expect(await run("bash", change)).toBeUndefined();
    await run("bash", "export SF_TARGET_ORG");
    expect(await run("bash", WRITE)).toContain("PRODUCTION");
    expect(await run("bash", `cd app && ${WRITE}`)).toContain("PRODUCTION");
    expect(await run("bash", `SFDX_DEFAULTUSERNAME=Dev ${WRITE}`)).toContain("PRODUCTION");
    expect(await run("bash", `${WRITE} -o Dev`)).toBeUndefined();
  });

  it.each([
    "export SF_TARGET_ORG=Dev",
    'export SF_TARGET_ORG="Dev"; echo ok',
    "cd app && export SF_TARGET_ORG=Dev && ls",
    "unset SF_TARGET_ORG",
    "unset SF_TARGET_ORG SFDX_DEFAULTUSERNAME && echo cleared",
  ])("is forgotten once this succeeds: %s", async (change) => {
    const { run } = session();
    await run("bash", "export SF_TARGET_ORG=Prod");
    await run("bash", change, true);
    expect(await run("bash", WRITE), "after it failed").toContain("PRODUCTION");
    await run("bash", change);
    expect(await run("bash", WRITE)).toBeUndefined();
  });

  it.each([
    "(export SF_TARGET_ORG=Dev)",
    "export SF_TARGET_ORG=Dev &",
    "export SF_TARGET_ORG=Dev && npm run watch &",
    "export SF_TARGET_ORG=Dev \\\n | cat",
    "unset SF_TARGET_ORG || true &",
    "unset -f SF_TARGET_ORG",
    "unset SFDX_DEFAULTUSERNAME",
    "export SFDX_DEFAULTUSERNAME=Dev",
    "false && export SF_TARGET_ORG=Dev; true",
    "cat > env.sh <<'EOF'\nexport SF_TARGET_ORG=Dev\nEOF",
    "export SF_TARGET_ORG",
    'export NOTE="see SF_TARGET_ORG=Dev"',
  ])("is not forgotten after %s", async (change) => {
    const { run } = session();
    await run("bash", "export SF_TARGET_ORG=Prod");
    await run("bash", change);
    expect(await run("bash", WRITE)).toContain("PRODUCTION");
  });

  it("counts for calls in the same message, whose order is unknown", async () => {
    const saved = session();
    const config = await saved.judge("bash", { command: "sf config set target-org Prod" });
    expect((await saved.judge("bash", { command: WRITE })).prompt).toContain("PRODUCTION");
    saved.finish(config.toolCallId);

    const exported = session();
    await exported.run("bash", "export SF_TARGET_ORG=Prod");
    const change = await exported.judge("bash", { command: "export SF_TARGET_ORG=Dev" });
    expect((await exported.judge("bash", { command: WRITE })).prompt).toContain("PRODUCTION");
    exported.finish(change.toolCallId);
    expect(await exported.run("bash", WRITE)).toContain("PRODUCTION");
  });

  it("follows the saved default instead of remembering it", async () => {
    const { run } = session();
    await run("bash", "sf config set target-org Prod");
    defaultOrg = "Prod";
    expect(await run("bash", WRITE)).toContain("PRODUCTION");
    await run("bash", "sf config set target-org Dev");
    defaultOrg = "Dev";
    expect(await run("bash", WRITE)).toBeUndefined();
  });

  it("stays in the shell that has it", async () => {
    const { run } = session();
    await run("bash", "export SF_TARGET_ORG=Prod", false, { async: true });
    expect(await run("bash", WRITE)).toBeUndefined();
    await run("bash", "export SF_TARGET_ORG=Prod");
    await run("bash", "export SF_TARGET_ORG=Dev", false, { pty: true });
    expect(await run("bash", WRITE)).toContain("PRODUCTION");
    expect(await run("eval", `sh("${WRITE}")`)).toBeUndefined();
    expect(await session().run("bash", WRITE)).toBeUndefined();
  });

  it("is not remembered from a call that was blocked", async () => {
    const { run } = session("Block");
    expect(await run("bash", "export SF_TARGET_ORG=Prod && rm -rf build/out")).toBeDefined();
    expect(await run("bash", WRITE)).toBeUndefined();
  });

  it("keeps an org-delete approval tied to the org", async () => {
    const { run } = session("session");
    const remove = "sf org delete scratch --no-prompt";
    await run("bash", "(export SF_TARGET_ORG=OtherDev; ls)");
    expect(await run("bash", remove)).toBeDefined();
    expect(await run("bash", remove)).toBeUndefined();
    defaultOrg = "ThirdDev";
    expect(await run("bash", remove)).toBeDefined();
  });

  it("ignores a call without input", async () => {
    const { judge } = session();
    await expect(judge("bash", undefined as never)).resolves.toBeDefined();
  });

  it.each([
    'os.environ["SF_TARGET_ORG"] = "Prod"',
    'os.environ[ "SF_TARGET_ORG" ] = "Prod"',
    'os.environ.update({"SF_TARGET_ORG": "Prod"})',
    'os.environ.setdefault("SF_TARGET_ORG", "Prod")',
    "%env SF_TARGET_ORG=Prod",
    "%set_env SF_TARGET_ORG Prod",
    'process.env.SF_TARGET_ORG ??= "Prod"',
    'sh("export SF_TARGET_ORG=Prod")',
  ])("counts across eval cells: %s", async (cell) => {
    const { run } = session();
    await run("eval", cell);
    expect(await run("eval", `sh("${WRITE}")`)).toContain("PRODUCTION");
    await run("eval", 'del os.environ["SF_TARGET_ORG"]');
    expect(await run("eval", `sh("${WRITE}")`)).toBeUndefined();
  });

  it.each([
    'for flag in ("SF_STATE_FOLDER", "SF_TARGET_ORG", "SFDX_DEFAULTUSERNAME"): os.environ.pop(flag, None)',
    'print(os.environ.get("SF_TARGET_ORG", ""))',
    'console.log("SF_TARGET_ORG:", process.env.SF_TARGET_ORG)',
    "# SF_TARGET_ORG=Prod\nx = 1",
    `sh("SF_TARGET_ORG=Prod sf data query -q 'SELECT Id FROM Account'")`,
    'subprocess.run(["ls"], env={**os.environ, "SF_TARGET_ORG": "Prod"})',
  ])("is not invented from an eval cell: %s", async (cell) => {
    const { run } = session();
    await run("eval", cell);
    expect(await run("eval", `sh("${WRITE}")`)).toBeUndefined();
  });

  it("is cleared by an eval reset", async () => {
    const { run } = session();
    await run("eval", 'os.environ["SF_TARGET_ORG"] = "Prod"');
    await run("eval", "x = 1", false, { reset: true });
    expect(await run("eval", `sh("${WRITE}")`)).toBeUndefined();
  });
});

describe("a target set in an eval cell", () => {
  it.each([
    ["py", `os.environ["SF_TARGET_ORG"] = "Prod"\nsubprocess.run("${WRITE}", shell=True)`],
    ["py", `subprocess.run("${WRITE}", shell=True, env={**os.environ, "SF_TARGET_ORG": "Prod"})`],
    ["py", `sh("sf config set target-org Prod")\nsh("${WRITE}")`],
    ["py", `sh("export SF_TARGET_ORG=Prod")\nsh("${WRITE}")`],
    ["js", `process.env.SF_TARGET_ORG = "Prod";\nawait Bun.$\`${WRITE}\``],
  ])("counts in %s: %s", async (language, code) => {
    expect(await evaluate("eval", code, language)).toMatchObject({ orgAlias: "Prod" });
  });

  it("fails closed on a variable and ignores a comparison", async () => {
    expect(
      await evaluate("eval", `os.environ["SF_TARGET_ORG"] = org\nsh("${WRITE}")`),
    ).toMatchObject({ orgResolutionGuessed: true });
    expect(
      await evaluate("eval", `ok = os.environ["SF_TARGET_ORG"] == "Prod"\nsh("${WRITE}")`),
    ).toBeUndefined();
  });
});
