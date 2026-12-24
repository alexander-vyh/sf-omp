/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Behavior Proof: org-aware rules see the Salesforce command an agent really
 * runs, however the shell line wraps or spells it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgInfo } from "../../../lib/common/sf-environment/types.ts";

const ORG_TYPES: Record<string, OrgInfo["orgType"]> = { Prod: "production", Dev: "sandbox" };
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

function evaluate(command: string) {
  return evaluateSafety({
    toolName: "bash",
    input: { command },
    cwd: "/project",
    config: readBundledConfig(),
  });
}

const UPDATE = "sf data update record -s Account -i 001 -v Name=x -o Prod";

beforeEach(() => {
  // A sandbox default proves the command's own target is the one resolved.
  defaultOrg = "Dev";
});

describe("wrapped Salesforce writes", () => {
  it.each([
    ["a later line", `cd app\n${UPDATE}`],
    ["a line continuation", UPDATE.replace("data update", "data \\\n  update")],
    ["an apostrophe in a comment", `# don't stop\n${UPDATE}`],
    ["a background job", `sleep 1 & ${UPDATE}`],
    ["a loop", `for id in 1 2; do ${UPDATE}; done`],
    ["a condition", `if true; then ${UPDATE}; fi`],
    ["a subshell", `(cd app && ${UPDATE})`],
    ["a substitution", `echo "$(${UPDATE})"`],
    ["backticks", `echo \`${UPDATE}\``],
    ["bash -c", `bash -c "${UPDATE}"`],
    ["bash -lc", `bash -lc '${UPDATE}'`],
    ["a heredoc script", `bash <<'EOF'\necho "it's fine"\n${UPDATE}\nEOF`],
    ["a command after a heredoc", `cat > note.md <<EOF\nit's prose\nEOF\n${UPDATE}`],
    ["an assignment", `SF_LOG_LEVEL=error ${UPDATE}`],
    ["env", `env -u HOME A=b ${UPDATE}`],
    ["timeout", `timeout -k 5 30 ${UPDATE}`],
    ["nested wrappers", `nohup env A=b timeout 30 bash -c "${UPDATE}"`],
    ["xargs", `cat ids.txt | xargs -n 1 ${UPDATE}`],
    ["npx", `npx --yes @salesforce/cli@latest ${UPDATE.slice(3)}`],
    ["an attached -o value", UPDATE.replace("-o Prod", "-oProd")],
    ["colon ids", UPDATE.replace("data update record", "data:update:record")],
    ["sfdx ids", "sfdx force:data:record:update -s Account -i 001 -v Name=x -u Prod"],
    ["spaced legacy ids", UPDATE.replace("data update", "force data record update")],
    ["SF_TARGET_ORG", "SF_TARGET_ORG=Prod sf data update record -s Account -i 001 -v Name=x"],
    ["a substitution in a value", UPDATE.replace("Name=x", '"Name=$(date)"')],
  ])("confirms a production data write behind %s", async (_label, command) => {
    expect(await evaluate(command)).toMatchObject({
      action: "confirm",
      ruleId: "sf-data-mutate-prod",
      orgAlias: "Prod",
      orgResolutionGuessed: false,
    });
  });

  it("keeps sandbox writes prompt-free through wrappers", async () => {
    defaultOrg = "Prod";
    for (const command of [
      `cd app\n${UPDATE.replace("Prod", "Dev")}`,
      `(${UPDATE.replace("Prod", "Dev")})`,
      `bash -c "${UPDATE.replace("Prod", "Dev")}"`,
      "sfdx force:data:record:update -s Account -i 001 -v Name=x -u Dev",
      "SF_TARGET_ORG=Dev sf data update record -s Account -i 001 -v Name=x",
    ]) {
      expect(await evaluate(command), command).toBeUndefined();
    }
  });

  it("treats a target it cannot read as production", async () => {
    expect(await evaluate(UPDATE.replace("Prod", '"$TARGET"'))).toMatchObject({
      ruleId: "sf-data-mutate-prod",
      orgResolutionGuessed: true,
    });
  });

  it("ignores Salesforce commands that are only text", async () => {
    for (const command of [
      `echo "${UPDATE}"`,
      "grep -rn 'sf data update' docs",
      'git commit -m "sf data update docs"',
      `true # ${UPDATE}`,
    ]) {
      expect(await evaluate(command), command).toBeUndefined();
    }
  });

  it("applies command-gate rules to legacy Salesforce ids", async () => {
    expect((await evaluate("sfdx force:package:uninstall -p 04t -u Prod"))?.ruleId).toBe(
      "sf-package-uninstall",
    );
  });
});

describe("Salesforce API and access writes", () => {
  it.each([
    ["sf api request rest /x -X PATCH -b '{}' -o Prod", "sf-org-api-destructive-prod"],
    ["sf api request rest /x -XDELETE -o Prod", "sf-org-api-destructive-prod"],
    ["sf api request rest /x --method=POST -o Prod", "sf-org-api-destructive-prod"],
    ['sf api request rest /x -X "$METHOD" -o Prod', "sf-org-api-destructive-prod"],
    ["sf api request rest --file request.json -o Prod", "sf-org-api-destructive-prod"],
    ["sf api request graphql --body mutation.graphql -o Prod", "sf-api-graphql-prod"],
    ["sf org assign permset -n Example -o Prod", "sf-org-access-prod"],
    ["sf org assign permsetlicense -n Example -o Prod", "sf-org-access-prod"],
    ["sf org create user -o Prod", "sf-org-access-prod"],
    ["sfdx force:user:permset:assign -n Example -u Prod", "sf-org-access-prod"],
  ])("confirms %s", async (command, ruleId) => {
    expect(await evaluate(command)).toMatchObject({ action: "confirm", ruleId });
  });

  it.each([
    "sf api request rest /limits -o Prod",
    "sf api request rest /query -X GET -o Prod",
    "sf api request rest /x -X PATCH -o Dev",
    "sf org assign permset -n Example -o Dev",
    "sf org display -o Prod",
    'sf data query -q "SELECT Id\nFROM Account" -o Prod',
  ])("leaves %s alone", async (command) => {
    expect(await evaluate(command)).toBeUndefined();
  });
});
