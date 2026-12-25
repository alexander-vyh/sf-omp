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
  let sessions = 0;

  function session(answer = "Allow once") {
    const handlers = new Map<string, Handler>();
    sfGuardrail({
      events: { on: vi.fn(), emit: vi.fn() },
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
    } as never);
    const id = `targets-${(sessions += 1)}`;
    const select = vi.fn(async (_title: string, _choices: string[]) => answer);
    const ctx = {
      cwd: "/project",
      hasUI: true,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => id, getEntries: () => [] },
      ui: { select, notify: vi.fn(), setStatus: vi.fn() },
    };
    /** Run one call and return the prompt it raised, if any. */
    return async (toolName: "bash" | "eval", source: string) => {
      select.mockClear();
      const input = toolName === "bash" ? { command: source } : { language: "py", code: source };
      await handlers.get("tool_call")?.({ toolName, input }, ctx);
      return select.mock.calls[0]?.[0];
    };
  }

  it("is remembered until the shell clearly changes it", async () => {
    const run = session();
    expect(await run("bash", "export SF_TARGET_ORG=Prod")).toBeUndefined();
    expect(await run("bash", WRITE)).toContain("PRODUCTION");
    expect(await run("bash", `cd app && ${WRITE}`)).toContain("PRODUCTION");

    // Set inside a block or eval, it still changes this shell.
    for (const change of [
      "{ export SF_TARGET_ORG=Prod; }",
      "eval 'export SF_TARGET_ORG=Prod'",
      "f() { export SF_TARGET_ORG=Prod; }; f",
    ]) {
      await run("bash", "unset SF_TARGET_ORG");
      await run("bash", change);
      expect(await run("bash", WRITE), change).toContain("PRODUCTION");
    }

    // In a subshell, background job or branch, this may not have happened.
    for (const unsure of [
      "(export SF_TARGET_ORG=Dev)",
      "export SF_TARGET_ORG=Dev &",
      "export SF_TARGET_ORG=Dev | cat",
      "false && export SF_TARGET_ORG=Dev",
      "cat > env.sh <<'EOF'\nexport SF_TARGET_ORG=Dev\nEOF",
      "export SF_TARGET_ORG",
      'export NOTE="see SF_TARGET_ORG=Dev"',
    ]) {
      await run("bash", unsure);
      expect(await run("bash", WRITE), unsure).toContain("PRODUCTION");
    }

    await run("bash", "export SF_TARGET_ORG=Dev; echo ok");
    expect(await run("bash", WRITE)).toBeUndefined();
    await run("bash", "export SF_TARGET_ORG=Prod");
    await run("bash", "unset SF_TARGET_ORG");
    expect(await run("bash", WRITE)).toBeUndefined();
  });

  it("follows the saved default instead of remembering it", async () => {
    const run = session();
    await run("bash", "sf config set target-org Prod");
    defaultOrg = "Prod";
    expect(await run("bash", WRITE)).toContain("PRODUCTION");
    await run("bash", "sf config set target-org Dev");
    defaultOrg = "Dev";
    expect(await run("bash", WRITE)).toBeUndefined();
  });

  it("reaches a sub-agent, whose shell starts as a copy", async () => {
    const parent = session();
    await parent("bash", "export SF_TARGET_ORG=Prod");
    const child = session();
    expect(await child("bash", WRITE)).toContain("PRODUCTION");
    await child("bash", "export SF_TARGET_ORG=Dev");
    expect(await child("bash", WRITE)).toBeUndefined();
    expect(await parent("bash", WRITE)).toContain("PRODUCTION");
    await parent("bash", "unset SF_TARGET_ORG");
  });

  it("is not remembered from a call that was blocked", async () => {
    const run = session("Block");
    expect(await run("bash", "export SF_TARGET_ORG=Prod && rm -rf build/out")).toBeDefined();
    expect(await run("bash", WRITE)).toBeUndefined();
  });

  it("counts across eval cells, separately from bash", async () => {
    const run = session();
    await run("eval", 'import os\nos.environ["SF_TARGET_ORG"] = "Prod"');
    expect(await run("eval", `sh("${WRITE}")`)).toContain("PRODUCTION");
    expect(await run("bash", WRITE)).toBeUndefined();
  });
});

describe("a target set in an eval cell", () => {
  it.each([
    ["py", `os.environ["SF_TARGET_ORG"] = "Prod"\nsubprocess.run("${WRITE}", shell=True)`],
    ["py", `subprocess.run("${WRITE}", shell=True, env={**os.environ, "SF_TARGET_ORG": "Prod"})`],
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
