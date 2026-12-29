/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Which files a file tool call names or changed.
 *
 * OMP's `edit` has no `path` input. Its text names the files, in a format that depends
 * on the edit mode and OMP version, so OMP's own reader finds them. The result of a
 * finished call lists them.
 */
import { getEditInputPaths } from "@oh-my-pi/pi-coding-agent/tools/details/edit";

interface FileToolCall {
  toolName: string;
  input?: unknown;
  details?: unknown;
  isError?: boolean;
}

/** Files that a call names, before it runs. */
export function filesNamedBy({ toolName, input }: FileToolCall): string[] {
  const { path, input: text } = (input ?? {}) as { path?: unknown; input?: unknown };
  if (typeof path === "string" && path.trim() !== "") return [path];
  return toolName === "edit" && typeof text === "string" ? [...getEditInputPaths(text)] : [];
}

/** Files that a finished `write` or `edit` changed. */
export function filesChangedBy(event: FileToolCall): string[] {
  if (event.isError || (event.toolName !== "write" && event.toolName !== "edit")) return [];
  const { path, perFileResults } = (event.details ?? {}) as {
    path?: unknown;
    perFileResults?: Array<{ path?: unknown; isError?: boolean }>;
  };
  const listed = Array.isArray(perFileResults)
    ? perFileResults.filter((file) => !file.isError).map((file) => file.path)
    : [path];
  const changed = listed.filter((file) => typeof file === "string" && file.trim() !== "");
  return changed.length > 0 ? [...new Set(changed as string[])] : filesNamedBy(event);
}

/**
 * Let `handle` extend the result of a `write` or `edit` for each file it changed. Each
 * call sees what the ones before it added.
 */
export async function extendResultPerFile<Event extends FileToolCall, Update extends object>(
  event: Event,
  handle: (event: Event, file: string) => Promise<Update | undefined>,
): Promise<Update | undefined> {
  let update: Update | undefined;
  for (const file of filesChangedBy(event)) {
    update = (await handle({ ...event, ...update }, file)) ?? update;
  }
  return update;
}
