/* SPDX-License-Identifier: Apache-2.0 */
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** Find the user's executable, ignoring project launchers and the pinned proof CLI. */
export function findNativeOmp(
  root: string,
  searchPath = process.env.PATH ?? "",
): { executable: string; searchPath: string } | undefined {
  const pinned = resolvedIfPresent(
    path.join(root, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
  );
  let executable: string | undefined;
  const entries: string[] = [];
  for (const directory of searchPath.split(path.delimiter)) {
    const candidate = path.resolve(directory, "omp");
    try {
      const target = realpathSync(candidate);
      if (target === pinned || isProjectLauncher(target)) continue;
      if (!executable && statSync(target).isFile()) {
        accessSync(candidate, constants.X_OK);
        executable = candidate;
      }
    } catch {
      // Missing and non-executable entries cannot supply the native command.
    }
    entries.push(directory);
  }
  return executable ? { executable, searchPath: entries.join(path.delimiter) } : undefined;
}

/**
 * True for the launcher of any sf-omp checkout. In a linked worktree direnv puts
 * the main checkout's launcher on PATH too, and each would start the other.
 */
function isProjectLauncher(target: string): boolean {
  const checkout = path.resolve(target, "../../..");
  return (
    target === path.join(checkout, "tools", "bin", "omp") &&
    existsSync(path.join(checkout, "scripts", "native-omp.ts"))
  );
}

function resolvedIfPresent(filename: string): string | undefined {
  try {
    return realpathSync(filename);
  } catch {
    return undefined;
  }
}
