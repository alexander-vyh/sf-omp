/* SPDX-License-Identifier: Apache-2.0 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
const nodeDirectory = path.dirname(
  execFileSync("/usr/bin/which", ["node"], { encoding: "utf8" }).trim(),
);

/** Launcher sources every checkout runs from its own tree. */
const LAUNCHER_FILES = [
  "tools/bin/omp",
  "scripts/native-omp.ts",
  "scripts/omp.ts",
  "scripts/omp-auth.ts",
  "scripts/omp-auth-broker.ts",
  "scripts/omp-runtime.ts",
  "scripts/worktree-dependencies.ts",
  "lib/common/runtime-root.ts",
  "package.json",
];
const DEPENDENCIES = ["bun", "@oh-my-pi/pi-ai", "@oh-my-pi/pi-utils", "@oh-my-pi/pi-coding-agent"];

/** Every entry below `directory` with its mtime, so any write or new file shows up. */
function snapshot(directory: string): string[] {
  const entries: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (current === directory && [".git", ".runtime", ".worktrees"].includes(entry.name))
        continue;
      const full = path.join(current, entry.name);
      entries.push(`${path.relative(directory, full)}:${lstatSync(full).mtimeMs}`);
      if (entry.isDirectory()) visit(full);
    }
  };
  visit(directory);
  return entries.sort();
}

describe("native OMP launcher", () => {
  let root: string;
  let checkoutFixture: string;
  let workspace: string;
  let native: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sf-omp-launcher-")));
    checkoutFixture = path.join(root, "sf-omp");
    workspace = path.join(root, "consumer/nested");
    native = path.join(root, "native/omp");
    const shared = path.join(checkoutFixture, "tools/bin");
    const consumer = path.join(root, "consumer/tools/bin");
    const modules = path.join(checkoutFixture, "node_modules");
    const npmBin = path.join(modules, ".bin");
    for (const dir of [
      shared,
      consumer,
      workspace,
      npmBin,
      path.join(modules, "@oh-my-pi"),
      path.join(checkoutFixture, "scripts"),
      path.join(checkoutFixture, "lib/common"),
      path.dirname(native),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const file of LAUNCHER_FILES) {
      copyFileSync(path.join(checkout, file), path.join(checkoutFixture, file));
    }
    chmodSync(path.join(shared, "omp"), 0o755);
    symlinkSync("../../../sf-omp/tools/bin/omp", path.join(consumer, "omp"));
    for (const dep of DEPENDENCIES) {
      symlinkSync(path.join(checkout, "node_modules", dep), path.join(modules, dep), "dir");
    }
    symlinkSync("../@oh-my-pi/pi-coding-agent/dist/cli.js", path.join(npmBin, "omp"));
    writeFileSync(
      native,
      `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const versionFile = __dirname + "/version";
const args = process.argv.slice(2);
// Side channel so launch output (and existing expectations) stay unchanged.
writeFileSync(__dirname + "/path.txt", process.env.PATH ?? "");
if (args.length === 1 && args[0] === "update") writeFileSync(versionFile, "99.2.0");
const version = readFileSync(versionFile, "utf8");
const config = args.indexOf("--config");
console.log(JSON.stringify({
  args, version, cwd: process.cwd(),
  ompOnPath: execFileSync("/usr/bin/which", ["omp"], { encoding: "utf8" }).trim(),
  agentDir: process.env.PI_CODING_AGENT_DIR ?? null,
  authOverlay: config === -1 ? null : JSON.parse(readFileSync(args[config + 1], "utf8")),
}));
if (args.includes("--force")) process.exitCode = 42;
`,
      { mode: 0o755 },
    );
    writeFileSync(path.join(path.dirname(native), "version"), "99.1.0");
    env = {
      HOME: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: [
        consumer,
        shared,
        npmBin,
        path.dirname(native),
        nodeDirectory,
        "/usr/bin",
        "/bin",
      ].join(path.delimiter),
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function launch(cwd: string, launcher: string, ...args: string[]) {
    return spawnSync(launcher, args, { cwd, env, encoding: "utf8", timeout: 5000 });
  }

  function git(...args: string[]) {
    return execFileSync("git", ["-C", checkoutFixture, ...args], { env, encoding: "utf8" });
  }

  /** The agent database the auth helper opens; created once with the primary's own Bun. */
  function createAgentDatabase() {
    execFileSync(
      path.join(checkout, "node_modules/bun/bin/bun.exe"),
      [
        "-e",
        `import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
const db = getAgentDbPath();
mkdirSync(dirname(db), { recursive: true, mode: 0o700 });
const store = await SqliteAuthCredentialStore.open(db);
store.close();`,
      ],
      { cwd: checkoutFixture, env },
    );
  }

  it.each(["--check", "--canary", "--stable", "--plugins", "--help", "--force"])(
    "forwards native update %s with the original cwd and exit status",
    (flag) => {
      const result = launch(workspace, "omp", "update", flag);
      expect(result.status, result.stderr).toBe(flag === "--force" ? 42 : 0);
      expect(JSON.parse(result.stdout)).toEqual({
        args: ["update", flag],
        cwd: workspace,
        ompOnPath: native,
        agentDir: null,
        authOverlay: null,
        version: "99.1.0",
      });
      expect(existsSync(path.join(checkoutFixture, ".runtime"))).toBe(false);
    },
  );

  it("does not fall back to the npm proof binary when native OMP is missing", () => {
    env.PATH = env
      .PATH!.split(path.delimiter)
      .filter((directory) => directory !== path.dirname(native))
      .join(path.delimiter);
    const result = launch(workspace, "omp", "--version");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Native omp is not on PATH");
    expect(existsSync(path.join(checkoutFixture, ".runtime"))).toBe(false);
  });

  it("skips another checkout's launcher that direnv leaves on PATH", () => {
    // A linked worktree's .envrc sources the main checkout's, so both are on PATH.
    const other = path.join(root, "main");
    mkdirSync(path.join(other, "tools/bin"), { recursive: true });
    mkdirSync(path.join(other, "scripts"));
    copyFileSync(
      path.join(checkout, "scripts/native-omp.ts"),
      path.join(other, "scripts/native-omp.ts"),
    );
    writeFileSync(path.join(other, "tools/bin/omp"), "#!/bin/sh\necho other-launcher\n", {
      mode: 0o755,
    });
    env.PATH = [
      path.join(checkoutFixture, "tools/bin"),
      path.join(other, "tools/bin"),
      path.dirname(native),
      nodeDirectory,
      "/usr/bin",
      "/bin",
    ].join(path.delimiter);

    const result = launch(workspace, "omp", "update", "--check");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("other-launcher");
    expect(JSON.parse(result.stdout)).toMatchObject({ ompOnPath: native, version: "99.1.0" });
  });

  it("uses the upgraded native binary for both projects without touching local edits", () => {
    const changed = path.join(checkoutFixture, "tracked");
    const untracked = path.join(checkoutFixture, "local");
    git("init", "-q", "-b", "main");
    writeFileSync(changed, "original\n");
    git("add", "tracked");
    git(
      "-c",
      "user.name=Launcher Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "Initial",
    );
    writeFileSync(changed, "edited\n");
    writeFileSync(untracked, "untracked\n");
    const head = git("rev-parse", "HEAD");
    createAgentDatabase();
    const status = git("status", "--porcelain");
    const shared = path.join(checkoutFixture, "tools/bin/omp");

    const update = launch(checkoutFixture, shared, "update");
    expect(update.status, update.stderr).toBe(0);
    expect(JSON.parse(update.stdout).version).toBe("99.2.0");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe(status);
    expect(readFileSync(changed, "utf8")).toBe("edited\n");
    expect(readFileSync(untracked, "utf8")).toBe("untracked\n");

    for (const [cwd, launcher] of [
      [checkoutFixture, shared],
      [workspace, "omp"],
    ] as const) {
      const result = launch(cwd, launcher, "--mode", "rpc");
      expect(result.status, result.stderr).toBe(0);
      const invocation = JSON.parse(result.stdout);
      expect(invocation).toMatchObject({
        cwd,
        ompOnPath: native,
        version: "99.2.0",
        agentDir: path.join(checkoutFixture, ".runtime/omp/agent"),
        authOverlay: { auth: { accountPolicies: [] } },
      });
      expect(invocation.args).toEqual([
        "--no-extensions",
        "-e",
        checkoutFixture,
        "--config",
        expect.any(String),
        "--mode",
        "rpc",
      ]);
      expect(existsSync(invocation.args[4])).toBe(false);
    }
    // Six child processes (git, Bun SQLite, three launches) exceed Vitest's 5s
    // default on loaded CI runners; each launch keeps its own 5s bound.
  }, 30_000);

  describe("dependencies in a linked Git worktree", () => {
    let branch: string;
    let npmCalls: string;
    const modules = () => path.join(checkoutFixture, "node_modules");

    beforeEach(() => {
      // The primary checkout owns the manifest, lockfile, and .npmrc the branch starts from.
      writeFileSync(path.join(checkoutFixture, "package-lock.json"), '{"lockfileVersion":3}\n');
      writeFileSync(path.join(checkoutFixture, ".npmrc"), "legacy-peer-deps=true\n");
      git("init", "-q", "-b", "main");
      git("add", "package.json", "package-lock.json", ".npmrc");
      git(
        "-c",
        "user.name=Launcher Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "Initial",
      );
      branch = path.join(checkoutFixture, ".worktrees", "sf-omp-branch");
      git("worktree", "add", "-q", "-b", "feature", branch);
      for (const file of LAUNCHER_FILES) {
        mkdirSync(path.dirname(path.join(branch, file)), { recursive: true });
        copyFileSync(path.join(checkout, file), path.join(branch, file));
      }
      chmodSync(path.join(branch, "tools/bin/omp"), 0o755);
      createAgentDatabase();

      // An offline npm that records where it ran and installs a minimal tree there.
      npmCalls = path.join(root, "npm-calls.jsonl");
      const npmDirectory = path.join(root, "fake-npm");
      mkdirSync(npmDirectory);
      writeFileSync(
        path.join(npmDirectory, "npm"),
        `#!/usr/bin/env node
const { appendFileSync, mkdirSync, symlinkSync } = require("node:fs");
const path = require("node:path");
appendFileSync(${JSON.stringify(npmCalls)}, JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
}) + "\\n");
const modules = path.join(process.cwd(), "node_modules");
mkdirSync(path.join(modules, "@oh-my-pi"), { recursive: true });
for (const dep of ${JSON.stringify(DEPENDENCIES)}) {
  symlinkSync(path.join(${JSON.stringify(checkout)}, "node_modules", dep), path.join(modules, dep), "dir");
}
`,
        { mode: 0o755 },
      );
      env.PATH = `${npmDirectory}${path.delimiter}${env.PATH}`;
    });

    const installs = () =>
      existsSync(npmCalls)
        ? readFileSync(npmCalls, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];

    it("borrows matching primary dependencies without a link and keeps branch code, cwd, and auth", () => {
      const primaryTree = snapshot(checkoutFixture);

      const result = launch(workspace, path.join(branch, "tools/bin/omp"), "--mode", "rpc");
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      const invocation = JSON.parse(result.stdout);
      expect(invocation).toMatchObject({
        cwd: workspace,
        ompOnPath: native,
        // Settings and sessions are the primary's; the extension is the branch's own tree.
        agentDir: path.join(checkoutFixture, ".runtime/omp/agent"),
        authOverlay: { auth: { accountPolicies: [] } },
      });
      expect(invocation.args.slice(0, 3)).toEqual(["--no-extensions", "-e", branch]);

      const childPath = readFileSync(path.join(path.dirname(native), "path.txt"), "utf8");
      expect(childPath.split(path.delimiter)).toContain(path.join(modules(), ".bin"));
      // Borrowed at runtime only: nothing is linked into or installed beside the branch.
      expect(existsSync(path.join(branch, "node_modules"))).toBe(false);
      expect(installs()).toEqual([]);
      expect(snapshot(checkoutFixture)).toEqual(primaryTree);
    }, 30_000);

    it("installs privately in the branch when its lockfile differs, leaving the primary untouched", () => {
      writeFileSync(
        path.join(branch, "package-lock.json"),
        '{"lockfileVersion":3,"packages":{}}\n',
      );
      const primaryTree = snapshot(checkoutFixture);

      const result = launch(workspace, path.join(branch, "tools/bin/omp"), "--mode", "rpc");
      expect(result.status, result.stderr).toBe(0);
      expect(installs()).toEqual([
        {
          cwd: branch,
          args: ["ci", "--prefix", branch, "--no-audit", "--no-fund"],
        },
      ]);
      const privateModules = path.join(branch, "node_modules");
      expect(lstatSync(privateModules).isDirectory()).toBe(true);
      expect(lstatSync(privateModules).isSymbolicLink()).toBe(false);

      const invocation = JSON.parse(result.stdout);
      expect(invocation).toMatchObject({
        cwd: workspace,
        agentDir: path.join(checkoutFixture, ".runtime/omp/agent"),
        authOverlay: { auth: { accountPolicies: [] } },
      });
      expect(invocation.args.slice(0, 3)).toEqual(["--no-extensions", "-e", branch]);
      expect(snapshot(checkoutFixture)).toEqual(primaryTree);
    }, 30_000);

    it("never installs into the main checkout", () => {
      rmSync(modules(), { recursive: true, force: true });
      const primaryTree = snapshot(checkoutFixture);

      const result = launch(
        workspace,
        path.join(checkoutFixture, "tools/bin/omp"),
        "--mode",
        "rpc",
      );
      expect(result.status).not.toBe(0);
      expect(installs()).toEqual([]);
      expect(existsSync(modules())).toBe(false);
      expect(snapshot(checkoutFixture)).toEqual(primaryTree);
    });
  });
});
