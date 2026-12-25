/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Resolver for `generatePromptResponse://X` — Prompt Template invocation.
 *
 * Reads `GenAiPromptTemplate` through the Metadata API, the only API that
 * exposes it. The queryable `Prompt` sObject is unrelated in-app guidance.
 */

import type { Connection } from "@salesforce/core";
import { boundedPromise } from "../../bounded-salesforce-transport.ts";
import type { ActionTarget, TargetResolution, TargetResolver } from "../types.ts";

/** `readMetadata()` accepts at most ten names per call. */
const MAX_NAMES_PER_READ = 10;

interface PromptTemplateRow {
  fullName?: string;
  activeVersionIdentifier?: string;
}

export const promptTemplateResolver: TargetResolver = {
  schemes: ["generatePromptResponse"],
  metadataLabel: "Prompt Template",
  async resolve(conn: Connection, names: readonly string[]) {
    const rows = await readPromptTemplates(conn, names);
    if (!rows) return null;
    return new Set(
      [...rows].filter(([, row]) => row.activeVersionIdentifier).map(([name]) => name),
    );
  },
  async resolveTargets(conn: Connection, targets: readonly ActionTarget[]) {
    const rows = await readPromptTemplates(
      conn,
      targets.map((target) => target.ref_name),
    );
    if (!rows) return null;
    return targets.map(({ ref_name: name }): TargetResolution => {
      const row = rows.get(name);
      if (row?.activeVersionIdentifier) return { status: "ok" };
      if (row) {
        return {
          status: "missing",
          detail: `Prompt Template '${name}' exists but has no active version. Activate a version in Prompt Builder.`,
        };
      }
      // Salesforce-provided templates such as `einstein_gpt__…` read back empty too.
      if (name.includes("__")) {
        return {
          status: "unverifiable",
          detail: `Prompt Template '${name}' has a namespace, and the Metadata API did not return it; cannot confirm it exists.`,
        };
      }
      return { status: "missing", detail: `Prompt Template '${name}' not found in the org.` };
    });
  },
  fixHint(name) {
    return `sf project deploy start -m GenAiPromptTemplate:${name}`;
  },
};

/** Templates the org returned, by name, or null when the org could not be read. */
async function readPromptTemplates(
  conn: Connection,
  names: readonly string[],
): Promise<Map<string, PromptTemplateRow> | null> {
  const metadata = conn.metadata as unknown as {
    read(type: string, names: string[]): Promise<PromptTemplateRow | PromptTemplateRow[]>;
  };
  const unique = [...new Set(names)];
  const rows = new Map<string, PromptTemplateRow>();
  try {
    for (let start = 0; start < unique.length; start += MAX_NAMES_PER_READ) {
      const result = await boundedPromise(
        metadata.read("GenAiPromptTemplate", unique.slice(start, start + MAX_NAMES_PER_READ)),
        "GenAiPromptTemplate metadata read",
      );
      // A name the org does not have comes back as an empty object.
      for (const row of [result].flat()) if (row?.fullName) rows.set(row.fullName, row);
    }
  } catch {
    return null;
  }
  return rows;
}
