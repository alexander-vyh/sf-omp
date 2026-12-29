/* SPDX-License-Identifier: Apache-2.0 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { sharedRuntimeRoot } from "../lib/common/runtime-root.ts";

function matchingInputs(checkout: string, primary: string): boolean {
  for (const name of ["package.json", "package-lock.json", ".npmrc"]) {
    const local = path.join(checkout, name);
    const shared = path.join(primary, name);
    if (name === ".npmrc" && !existsSync(local) && !existsSync(shared)) continue;
    if (!existsSync(local) || !existsSync(shared)) return false;
    if (!readFileSync(local).equals(readFileSync(shared))) return false;
  }
  return true;
}

function hasBun(dependencies: string): boolean {
  return existsSync(path.join(dependencies, "bun", "bin", "bun.exe"));
}

/** Borrow only on launch: npm must never see a writable link to the primary install. */
export function ensureWorktreeDependencies(checkout: string): string {
  const local = path.join(checkout, "node_modules");
  const primary = path.dirname(sharedRuntimeRoot(checkout));
  if (checkout === primary) return local;

  if (lstatSync(local, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Remove the worktree's node_modules symlink before launching OMP.");
  }
  if (hasBun(local)) return local;

  // Imports resolve through ancestor node_modules directories, including package
  // exports that Bun can't resolve through NODE_PATH. Outside trees install privately.
  const relative = path.relative(primary, checkout);
  const insidePrimary =
    !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  const shared = path.join(primary, "node_modules");
  if (insidePrimary && hasBun(shared) && matchingInputs(checkout, primary)) {
    // Skipping npm's prepare also skips Husky's ignored shims. Copy them so
    // Git still dispatches to this worktree's tracked hooks.
    const hooks = path.join(checkout, ".husky");
    const shims = path.join(hooks, "_");
    const primaryShims = path.join(primary, ".husky", "_");
    if (
      existsSync(hooks) &&
      !lstatSync(shims, { throwIfNoEntry: false }) &&
      existsSync(primaryShims)
    ) {
      cpSync(primaryShims, shims, { recursive: true, force: false });
    }
    return shared;
  }

  const installed = spawnSync("npm", ["ci", "--prefix", checkout, "--no-audit", "--no-fund"], {
    cwd: checkout,
    stdio: "inherit",
  });
  if (installed.error) throw installed.error;
  if (installed.status !== 0 || !hasBun(local)) {
    throw new Error("Could not install worktree dependencies. Run npm ci in the worktree.");
  }
  return local;
}

// Also callable as an Orca setup command, before the first agent session.
if (import.meta.main) ensureWorktreeDependencies(path.resolve(import.meta.dirname, ".."));
