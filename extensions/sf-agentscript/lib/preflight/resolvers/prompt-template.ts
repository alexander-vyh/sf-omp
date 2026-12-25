/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Resolver for `generatePromptResponse://X` — Prompt Template invocation.
 *
 * The org's invocable-action list says which templates an action can call. A
 * template it does not list is looked up by name for the reason, and is reported
 * missing only when that lookup agrees: either source alone can be wrong about a
 * template the org runs, and a missing target blocks a publish.
 *
 * The queryable `Prompt` sObject is unrelated in-app guidance.
 */

import type { Connection } from "@salesforce/core";
import { boundedRestRequest } from "../../bounded-salesforce-transport.ts";
import type { ActionTarget, TargetResolution, TargetResolver } from "../types.ts";

export const promptTemplateResolver: TargetResolver = {
  schemes: ["generatePromptResponse"],
  metadataLabel: "Prompt Template",
  async resolve(conn: Connection, names: readonly string[]) {
    const verdicts = await resolveTemplates(conn, names);
    if ([...verdicts.values()].some(({ status }) => status === "unverifiable")) return null;
    return new Set(names.filter((name) => verdicts.get(name)?.status === "ok"));
  },
  async resolveTargets(conn: Connection, targets: readonly ActionTarget[]) {
    const verdicts = await resolveTemplates(
      conn,
      targets.map((target) => target.ref_name),
    );
    return targets.map(({ ref_name: name }) => verdicts.get(name) ?? unconfirmed(name));
  },
  fixHint(name) {
    return `sf project deploy start -m GenAiPromptTemplate:${name}`;
  },
};

async function resolveTemplates(
  conn: Connection,
  names: readonly string[],
): Promise<Map<string, TargetResolution>> {
  const unique = [...new Set(names)];
  if (unique.length === 0) return new Map();
  const invocable = await readInvocableNames(conn);
  const verdicts = await Promise.all(
    unique.map((name): TargetResolution | Promise<TargetResolution> =>
      invocable?.has(name.toLowerCase())
        ? { status: "ok" }
        : explainUnlisted(conn, name, invocable !== undefined),
    ),
  );
  return new Map(unique.map((name, index) => [name, verdicts[index]]));
}

/** Lowercased names, because Salesforce resolves them without regard to case. */
async function readInvocableNames(conn: Connection): Promise<Set<string> | undefined> {
  const body = await get<{ actions?: Array<{ name?: string } | null> }>(
    conn,
    "/actions/custom/generatePromptResponse",
  );
  if (!Array.isArray(body.value?.actions)) return undefined;
  return new Set(body.value.actions.map((item) => String(item?.name).toLowerCase()));
}

async function explainUnlisted(
  conn: Connection,
  name: string,
  listRead: boolean,
): Promise<TargetResolution> {
  const body = await get<{ fields?: { IsActive?: { value?: unknown } } }>(
    conn,
    `/einstein/prompt-templates/${encodeURIComponent(name)}`,
  );
  const active = body.value?.fields?.IsActive?.value;
  if (active === true && !listRead) return { status: "ok" };
  if (active === false && listRead) {
    return {
      status: "missing",
      detail: `Prompt Template '${name}' exists but is not active. Activate a version in Prompt Builder.`,
    };
  }
  if (body.errorCode === "TEMPLATE_NOT_FOUND" && listRead) {
    return { status: "missing", detail: `Prompt Template '${name}' not found in the org.` };
  }
  return unconfirmed(name);
}

function unconfirmed(name: string): TargetResolution {
  return {
    status: "unverifiable",
    detail: `Salesforce did not confirm whether Prompt Template '${name}' can be called.`,
  };
}

async function get<T>(conn: Connection, path: string): Promise<{ value?: T; errorCode?: string }> {
  try {
    const response = await boundedRestRequest<T>(conn, path, "GET");
    if (response.ok === true) return { value: response.body };
    const [error] = [response.body].flat() as Array<{ errorCode?: string } | undefined>;
    return { errorCode: error?.errorCode };
  } catch {
    return {};
  }
}
