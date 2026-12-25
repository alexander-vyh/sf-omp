/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Resolver for `generatePromptResponse://X` — Prompt Template invocation.
 *
 * Asks the Connect API for each template. It resolves names the way the runtime
 * does, covers Salesforce-provided templates, and reports activation. Neither
 * alternative does: the queryable `Prompt` sObject is unrelated in-app guidance,
 * and `GenAiPromptTemplate` metadata can lack an active version for a template
 * the org runs.
 */

import type { Connection } from "@salesforce/core";
import { boundedRestRequest } from "../../bounded-salesforce-transport.ts";
import type { ActionTarget, TargetResolution, TargetResolver } from "../types.ts";

type TemplateState = "active" | "inactive" | "absent" | "unknown";

export const promptTemplateResolver: TargetResolver = {
  schemes: ["generatePromptResponse"],
  metadataLabel: "Prompt Template",
  async resolve(conn: Connection, names: readonly string[]) {
    const states = await readTemplateStates(conn, names);
    if ([...states.values()].includes("unknown")) return null;
    return new Set(names.filter((name) => states.get(name) === "active"));
  },
  async resolveTargets(conn: Connection, targets: readonly ActionTarget[]) {
    const states = await readTemplateStates(
      conn,
      targets.map((target) => target.ref_name),
    );
    return targets.map(({ ref_name: name }): TargetResolution => {
      switch (states.get(name)) {
        case "active":
          return { status: "ok" };
        case "inactive":
          return {
            status: "missing",
            detail: `Prompt Template '${name}' exists but is not active. Activate a version in Prompt Builder.`,
          };
        case "absent":
          return { status: "missing", detail: `Prompt Template '${name}' not found in the org.` };
        default:
          return {
            status: "unverifiable",
            detail: `Prompt Template lookup failed; cannot confirm '${name}' exists.`,
          };
      }
    });
  },
  fixHint(name) {
    return `sf project deploy start -m GenAiPromptTemplate:${name}`;
  },
};

async function readTemplateStates(
  conn: Connection,
  names: readonly string[],
): Promise<Map<string, TemplateState>> {
  const unique = [...new Set(names)];
  const states = await Promise.all(unique.map((name) => readTemplateState(conn, name)));
  return new Map(unique.map((name, index) => [name, states[index]]));
}

async function readTemplateState(conn: Connection, name: string): Promise<TemplateState> {
  try {
    const response = await boundedRestRequest<{ fields?: { IsActive?: { value?: unknown } } }>(
      conn,
      `/einstein/prompt-templates/${encodeURIComponent(name)}`,
      "GET",
    );
    if (response.ok === false) {
      const [error] = [response.body].flat() as Array<{ errorCode?: string } | undefined>;
      return error?.errorCode === "TEMPLATE_NOT_FOUND" ? "absent" : "unknown";
    }
    const active = response.body.fields?.IsActive?.value;
    return typeof active === "boolean" ? (active ? "active" : "inactive") : "unknown";
  } catch {
    return "unknown";
  }
}
