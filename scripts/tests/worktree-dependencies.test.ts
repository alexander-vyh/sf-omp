/* SPDX-License-Identifier: Apache-2.0 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureWorktreeDependencies } from "../worktree-dependencies.ts";

/** Every entry below `directory` with its mtime, so any write or new file shows up. */
function snapshot(directory: string): string[] {
  const entries: string[] = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (current === directory && [".git", ".worktrees"].includes(entry.name)) continue;
      const full = path.join(current, entry.name);
      entries.push(`${path.relative(directory, full)}:${lstatSync(full).mtimeMs}`);
      if (entry.isDirectory()) visit(full);
    }
  };
  visit(directory);
  return entries.sort();
}

/** A dependency tree whose Bun file runs, as a finished install leaves it. */
function installBun(checkout: string) {
  const bin = path.join(checkout, "node_modules/bun/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "bun.exe"), "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
}

describe("ensureWorktreeDependencies", () => {
  let root: string;
  let primary: string;
  let branch: string;
  let npmCalls: string;
  let originalPath: string | undefined;

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", primary, ...args], {
      env: { ...process.env, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    });
  const installs = (): { cwd: string; args: string[] }[] =>
    existsSync(npmCalls)
      ? readFileSync(npmCalls, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sf-omp-worktree-deps-")));
    primary = path.join(root, "primary");
    branch = path.join(primary, ".worktrees", "branch");
    mkdirSync(primary);
    writeFileSync(path.join(primary, "package.json"), '{"name":"fixture"}\n');
    writeFileSync(path.join(primary, "package-lock.json"), '{"lockfileVersion":3}\n');
    writeFileSync(path.join(primary, ".npmrc"), "legacy-peer-deps=true\n");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git(
      "-c",
      "user.name=Dependency Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "Initial",
    );
    git("worktree", "add", "-q", "-b", "feature", branch);
    installBun(primary);

    // An offline npm that records where it ran and installs a working Bun there.
    npmCalls = path.join(root, "npm-calls.jsonl");
    const npmDirectory = path.join(root, "fake-npm");
    mkdirSync(npmDirectory);
    writeFileSync(
      path.join(npmDirectory, "npm"),
      `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
appendFileSync(${JSON.stringify(npmCalls)}, JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
}) + "\\n");
const bin = path.join(process.cwd(), "node_modules/bun/bin");
mkdirSync(bin, { recursive: true });
writeFileSync(path.join(bin, "bun.exe"), "#!/bin/sh\\necho 1.0.0\\n", { mode: 0o755 });
`,
      { mode: 0o755 },
    );
    originalPath = process.env.PATH;
    process.env.PATH = `${npmDirectory}${path.delimiter}${originalPath ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  });

  it("prefers the checkout's own working dependencies", () => {
    installBun(branch);
    expect(ensureWorktreeDependencies(branch)).toBe(path.join(branch, "node_modules"));
    expect(installs()).toEqual([]);
  });

  it("keeps Git hooks running the worktree's scripts without a private install", () => {
    git("config", "core.hooksPath", ".husky/_");
    mkdirSync(path.join(primary, ".husky/_"), { recursive: true });
    writeFileSync(
      path.join(primary, ".husky/_/pre-commit"),
      "#!/bin/sh\nexec sh .husky/pre-commit\n",
      { mode: 0o755 },
    );
    mkdirSync(path.join(branch, ".husky"));
    writeFileSync(path.join(branch, ".husky/pre-commit"), "printf worktree > hook-ran\n");
    const before = snapshot(primary);

    expect(ensureWorktreeDependencies(branch)).toBe(path.join(primary, "node_modules"));
    git("-C", branch, "hook", "run", "pre-commit");
    expect(readFileSync(path.join(branch, "hook-ran"), "utf8")).toBe("worktree");
    expect(existsSync(path.join(branch, "node_modules"))).toBe(false);
    expect(installs()).toEqual([]);
    expect(snapshot(primary)).toEqual(before);
  });

  it("borrows when the primary has no .npmrc and neither does the branch", () => {
    rmSync(path.join(primary, ".npmrc"));
    rmSync(path.join(branch, ".npmrc"));
    expect(ensureWorktreeDependencies(branch)).toBe(path.join(primary, "node_modules"));
    expect(installs()).toEqual([]);
  });

  it("borrows past a branch node_modules that has no working Bun", () => {
    mkdirSync(path.join(branch, "node_modules/leftover"), { recursive: true });
    expect(ensureWorktreeDependencies(branch)).toBe(path.join(primary, "node_modules"));
    expect(installs()).toEqual([]);
    expect(readdirSync(path.join(branch, "node_modules"))).toEqual(["leftover"]);
  });

  it.each([
    ["package.json differs", (checkout: string) => appendFileSync(checkout + "/package.json", " ")],
    [
      "package-lock.json differs",
      (checkout: string) => appendFileSync(checkout + "/package-lock.json", " "),
    ],
    [".npmrc differs", (checkout: string) => appendFileSync(checkout + "/.npmrc", "# local\n")],
    [".npmrc exists only in the primary", () => rmSync(path.join(branch, ".npmrc"))],
    [".npmrc exists only in the branch", () => rmSync(path.join(primary, ".npmrc"))],
  ])("installs privately in the branch when %s", (_name, change) => {
    // Edit the branch's copy, except where the case removes a file from one side.
    change(branch);
    const before = snapshot(primary);

    const modules = ensureWorktreeDependencies(branch);
    expect(modules).toBe(path.join(branch, "node_modules"));
    expect(installs()).toEqual([
      { cwd: branch, args: ["ci", "--prefix", branch, "--no-audit", "--no-fund"] },
    ]);
    expect(lstatSync(modules).isSymbolicLink()).toBe(false);
    expect(existsSync(path.join(modules, "bun/bin/bun.exe"))).toBe(true);
    expect(snapshot(primary)).toEqual(before);
  });

  it("installs privately when matching primary dependencies have no working Bun", () => {
    rmSync(path.join(primary, "node_modules"), { recursive: true });
    mkdirSync(path.join(primary, "node_modules"));
    const before = snapshot(primary);

    expect(ensureWorktreeDependencies(branch)).toBe(path.join(branch, "node_modules"));
    expect(installs()).toEqual([
      { cwd: branch, args: ["ci", "--prefix", branch, "--no-audit", "--no-fund"] },
    ]);
    expect(snapshot(primary)).toEqual(before);
  });

  it("installs privately outside the primary even when the lockfile matches", () => {
    const outside = path.join(root, "outside");
    git("worktree", "add", "-q", "-b", "outside", outside);
    const before = snapshot(primary);

    const modules = ensureWorktreeDependencies(outside);
    expect(modules).toBe(path.join(outside, "node_modules"));
    expect(existsSync(path.join(modules, "bun/bin/bun.exe"))).toBe(true);
    expect(snapshot(primary)).toEqual(before);
  });

  it("does not install through an existing node_modules symlink", () => {
    const target = path.join(primary, "node_modules");
    const local = path.join(branch, "node_modules");
    symlinkSync(target, local, "dir");
    const before = snapshot(primary);

    expect(() => ensureWorktreeDependencies(branch)).toThrow("node_modules symlink");
    expect(installs()).toEqual([]);
    expect(snapshot(primary)).toEqual(before);
  });
});
