/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Behavior Proof: a production write without `-o` is judged by the target that a
 * file gives it: an environment file it loads, or the default of the project it
 * enters. It is also judged by the saved default once the environment lets go.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

let globalDefault = "Dev";

vi.mock("../../../lib/common/sf-environment/shared-runtime.ts", () => ({
  getCachedSfEnvironment: () => null,
}));
vi.mock("../../../lib/common/sf-environment/detect.ts", () => ({
  detectConfig: async (cwd: string, { savedOnly = false } = {}) => {
    let project: string | undefined;
    try {
      const at = cwd.slice(0, cwd.indexOf("/", root.length + 1) + 1 || undefined);
      project = JSON.parse(readFileSync(path.join(at, ".sf/config.json"), "utf8"))["target-org"];
    } catch {
      // No default of its own.
    }
    const pinned = savedOnly ? undefined : process.env.SF_TARGET_ORG;
    return { hasTargetOrg: true, targetOrg: pinned ?? project ?? globalDefault };
  },
  detectOrg: async (alias: string) =>
    /^(?:Prod|Dev)$/.test(alias)
      ? {
          detected: true,
          alias,
          orgId: alias,
          orgType: alias === "Prod" ? "production" : "sandbox",
        }
      : { detected: false, orgType: "unknown" },
}));

import { readBundledConfig } from "../lib/config.ts";
import { evaluateSafety } from "../lib/safety-kernel.ts";

const WRITE = "sf data update record -s Account -i 001 -v Name=x";
const root = mkdtempSync(path.join(tmpdir(), "targets-"));

function project(name: string, targetOrg?: string) {
  mkdirSync(path.join(root, name, "force-app"), { recursive: true });
  writeFileSync(path.join(root, name, "sfdx-project.json"), "{}");
  if (!targetOrg) return;
  mkdirSync(path.join(root, name, ".sf"));
  writeFileSync(
    path.join(root, name, ".sf/config.json"),
    JSON.stringify({ "target-org": targetOrg }),
  );
}

beforeAll(() => {
  project("app", "Dev");
  project("live", "Prod");
  project("plain");
  const file = (name: string, text: string) => writeFileSync(path.join(root, "app", name), text);
  file("prod.env", "# target\nexport SF_TARGET_ORG=Prod\n");
  file("dev.env", "SF_TARGET_ORG=Dev\n");
  file("prod.dotenv", "OTHER=1\nSF_TARGET_ORG='Prod'\n");
  file("setup.sh", 'cd "$(dirname "$0")"\nsource prod.env\n');
  file("notes.env", "# SF_TARGET_ORG=Prod\n");
  mkdirSync(path.join(root, "direnv/inner"), { recursive: true });
  writeFileSync(path.join(root, "direnv/.envrc"), "dotenv\n");
  writeFileSync(path.join(root, "direnv/.env"), "SF_TARGET_ORG=Prod\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
  globalDefault = "Dev";
});

function evaluate(source: string, { from = "app", toolName = "bash", language = "py" } = {}) {
  const input = toolName === "bash" ? { command: source } : { language, code: source };
  const cwd = path.join(root, from);
  return evaluateSafety({ toolName, input, cwd, config: readBundledConfig() });
}

describe("a target that comes from a file", () => {
  it.each([
    `source prod.env && ${WRITE}`,
    `. ./prod.env; ${WRITE}`,
    `set -a; source ./prod.dotenv; set +a\n${WRITE}`,
    `source "${root}/app/prod.env" && ${WRITE}`,
    `DIR=${root}/app; source $DIR/prod.env; ${WRITE}`,
    `source setup.sh && ${WRITE}`,
    `export $(cat prod.dotenv | xargs) && ${WRITE}`,
    `export $(grep -v '^#' prod.dotenv) && ${WRITE}`,
    `env $(cat prod.dotenv) ${WRITE}`,
    `bash -c 'source prod.env; ${WRITE}'`,
    `cd force-app && source ../prod.env && ${WRITE}`,
  ])("counts for %s", async (command) => {
    expect(await evaluate(command)).toMatchObject({
      ruleId: "sf-data-mutate-prod",
      orgAlias: "Prod",
    });
  });

  it.each([
    `source dev.env && ${WRITE}`,
    `source notes.env && ${WRITE}`,
    `source missing.env && ${WRITE}`,
    `cat prod.env && ${WRITE}`,
    `source prod.env && ${WRITE} -o Dev`,
    "source prod.env && sf data query -q 'SELECT Id FROM Account'",
  ])("does not for %s", async (command) => {
    expect(await evaluate(command)).toBeUndefined();
  });

  it("counts for an `.envrc`, which OMP loads by itself", async () => {
    expect(await evaluate(WRITE, { from: "direnv/inner" })).toMatchObject({ orgAlias: "Prod" });
  });

  it("counts in an eval cell", async () => {
    const cell = (code: string) => evaluate(code, { toolName: "eval" });
    expect(await cell(`sh("source prod.env")\nsh("${WRITE}")`)).toMatchObject({ orgAlias: "Prod" });
    expect(await cell(`subprocess.run("${WRITE}", shell=True, cwd="../live")`)).toMatchObject({
      orgAlias: "Prod",
    });
    expect(await cell(`subprocess.run("${WRITE}", shell=True, cwd=".")`)).toBeUndefined();
  });
});

describe("a path that cannot be read", () => {
  it("never stops the call", async () => {
    const at = (name: string) => path.join(root, "app", name);
    symlinkSync("loop.env", at("loop.env"));
    mkdirSync(path.join(root, "looping"));
    symlinkSync(".envrc", path.join(root, "looping/.envrc"));
    writeFileSync(at("binary.env"), Buffer.from([0, 255, 254, 10]));
    execFileSync("mkfifo", [at("pipe.env")]);
    for (const command of [
      ". /dev/null",
      "source sfdx-project.json/x",
      `source loop.env && ${WRITE}`,
      `source pipe.env && ${WRITE}`,
      `source binary.env && ${WRITE}`,
      "source $'a\\0b'",
      `cd "$(python3 -c '${"x".repeat(300)}')" && ls`,
      `eval "$(ssh-agent -s)" && grep -E '${"pattern|".repeat(60)}' app.log`,
    ]) {
      await expect(evaluate(command), command).resolves.toBeUndefined();
    }
    await expect(evaluate("sf org list", { from: "looping" })).resolves.toBeUndefined();
    await expect(evaluate(`cd x && ${WRITE}`, { from: "missing" })).resolves.toBeUndefined();
  });

  it("is looked for in reasonable time", async () => {
    const started = performance.now();
    await evaluate("export An=1;".repeat(40_000));
    await evaluate("export ".repeat(40_000));
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("the default org of another project", () => {
  it.each([
    `cd ../live && ${WRITE}`,
    `cd ../live/force-app; ${WRITE}`,
    `(cd ${root}/live && ${WRITE})`,
    `pushd ../live\n${WRITE}`,
    `P=${root}; cd "$P/live" && ${WRITE}`,
    `bash -c 'cd ../live && ${WRITE}'`,
  ])("counts for %s", async (command) => {
    expect(await evaluate(command)).toMatchObject({ orgAlias: "Prod" });
  });

  it("is named in the prompt", async () => {
    const reason = (await evaluate(`cd ../live && ${WRITE}`))?.reason;
    expect(reason).toContain(`the default org of ${root}/live`);
    expect(reason).not.toContain("unset SF_TARGET_ORG");
  });

  it("counts for the global default when the command leaves its project", async () => {
    globalDefault = "Prod";
    expect(await evaluate(WRITE)).toBeUndefined();
    expect(await evaluate(`cd ../plain && ${WRITE}`)).toMatchObject({ orgAlias: "Prod" });
    expect(await evaluate(`cd / && ${WRITE}`)).toMatchObject({ orgAlias: "Prod" });
  });

  it("does not count where the same default applies", async () => {
    expect(await evaluate(`cd force-app && ${WRITE}`)).toBeUndefined();
    expect(await evaluate(`cd ../plain && ${WRITE}`)).toBeUndefined();
    expect(await evaluate(`cd ../missing; ${WRITE}`)).toBeUndefined();
    expect(await evaluate(`cd ../live && ${WRITE} -o Dev`)).toBeUndefined();
  });
});

describe("a target that OMP itself was started with", () => {
  it.each([
    `unset SF_TARGET_ORG; ${WRITE}`,
    `export SF_TARGET_ORG=; ${WRITE}`,
    `SF_TARGET_ORG= ${WRITE}`,
    `env -u SF_TARGET_ORG ${WRITE}`,
    `env --unset=SF_TARGET_ORG ${WRITE}`,
    `env -i HOME=/root ${WRITE}`,
    `export -n SF_TARGET_ORG; ${WRITE}`,
  ])("lets the saved default through after %s", async (command) => {
    globalDefault = "Prod";
    vi.stubEnv("SF_TARGET_ORG", "Dev");
    expect(await evaluate(WRITE, { from: "plain" })).toBeUndefined();
    expect(await evaluate(command, { from: "plain" })).toMatchObject({ orgAlias: "Prod" });
    globalDefault = "Dev";
    expect(await evaluate(command, { from: "plain" })).toBeUndefined();
  });

  it("lets the default of another project through", async () => {
    vi.stubEnv("SF_TARGET_ORG", "Dev");
    expect(await evaluate(`unset SF_TARGET_ORG; cd ../live && ${WRITE}`)).toMatchObject({
      orgAlias: "Prod",
    });
  });

  it("does the same in an eval cell", async () => {
    globalDefault = "Prod";
    vi.stubEnv("SF_TARGET_ORG", "Dev");
    const cell = (code: string) => evaluate(code, { from: "plain", toolName: "eval" });
    const write = `subprocess.run("${WRITE}", shell=True)`;
    expect(await cell(write)).toBeUndefined();
    expect(await cell(`os.environ.pop("SF_TARGET_ORG", None)\n${write}`)).toMatchObject({
      orgAlias: "Prod",
    });
  });
});

describe("a login or a removed default", () => {
  it.each([
    [`sf org login web -a Prod --set-default && ${WRITE}`, "Prod"],
    [`sf org login web --alias Prod -s; ${WRITE}`, "Prod"],
    [`sf org login web -s; ${WRITE}`, "${SF_TARGET_ORG}"],
    [`sf config unset target-org && ${WRITE}`, "${SF_TARGET_ORG}"],
  ])("counts in the same command: %s", async (command, orgAlias) => {
    expect(await evaluate(command)).toMatchObject({ ruleId: "sf-data-mutate-prod", orgAlias });
  });

  it("does not count when the default stays", async () => {
    expect(await evaluate(`sf org login web -a Prod && ${WRITE}`)).toBeUndefined();
    expect(await evaluate(`sf config unset org-api-version && ${WRITE}`)).toBeUndefined();
  });
});
