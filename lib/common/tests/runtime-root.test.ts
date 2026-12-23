/* SPDX-License-Identifier: Apache-2.0 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sharedRuntimeRoot } from "../runtime-root.ts";

describe("sharedRuntimeRoot", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sf-omp-runtime-root-")));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function git(cwd: string, ...args: string[]): void {
    // Hooks export GIT_DIR and friends, which would redirect these commands.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    execFileSync(
      "git",
      ["-c", "user.name=Runtime Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "ignore" },
    );
  }

  it("gives linked worktrees their main checkout's runtime, wherever they live", () => {
    const main = path.join(root, "main");
    const nested = path.join(main, ".worktrees", "nested");
    const outside = path.join(root, "elsewhere", "outside");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "Initial");
    git(main, "worktree", "add", "-q", "-b", "nested", nested);
    git(main, "worktree", "add", "-q", "-b", "outside", outside);

    for (const checkout of [main, nested, outside])
      expect(sharedRuntimeRoot(checkout)).toBe(path.join(main, ".runtime"));
  });

  it("keeps the checkout's own runtime when there is no main checkout", () => {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "bare");
    const worktree = path.join(root, "worktree");
    const plain = path.join(root, "plain");
    for (const directory of [seed, plain]) mkdirSync(directory);
    git(seed, "init", "-q");
    git(seed, "commit", "-q", "--allow-empty", "-m", "Initial");
    git(root, "clone", "-q", "--bare", seed, bare);
    git(bare, "worktree", "add", "-q", "-b", "linked", worktree);

    for (const checkout of [worktree, plain])
      expect(sharedRuntimeRoot(checkout)).toBe(path.join(checkout, ".runtime"));
  });
});
