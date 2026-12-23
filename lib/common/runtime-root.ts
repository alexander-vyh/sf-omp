/* SPDX-License-Identifier: Apache-2.0 */
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The ignored `.runtime` directory holding a checkout's OMP settings, sessions,
 * and toolchains. A linked Git worktree uses its main checkout's, so every
 * worktree starts with the same setup while running its own extension code.
 */
export function sharedRuntimeRoot(checkout: string): string {
  return path.join(mainCheckout(checkout), ".runtime");
}

function mainCheckout(checkout: string): string {
  try {
    // `.git` is a file only in linked worktrees and submodules; only worktrees have `commondir`.
    const pointer = readFileSync(path.join(checkout, ".git"), "utf8");
    const gitDir = path.resolve(checkout, pointer.replace(/^gitdir:/, "").trim());
    const common = path.resolve(
      gitDir,
      readFileSync(path.join(gitDir, "commondir"), "utf8").trim(),
    );
    // A bare repository has worktrees but no main checkout.
    return path.basename(common) === ".git" ? path.dirname(common) : checkout;
  } catch {
    return checkout;
  }
}
