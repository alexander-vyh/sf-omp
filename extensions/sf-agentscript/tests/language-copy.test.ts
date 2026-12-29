/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Behavior Proof: analysis works when the host gives extension code its own copy of
 * `@sf-agentscript/language`. A second copy cannot read an AST that
 * `@sf-agentscript/agentforce` parsed, so nothing may depend on it at run time.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// A second copy works, except that its class checks reject every node.
vi.mock("@sf-agentscript/language", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sf-agentscript/language")>()),
  decomposeAtMemberExpression: () => null,
  findAllReferences: () => [],
}));

import { findReferences } from "../lib/inspect.ts";
import { runAgentScriptQuality } from "../lib/quality/engine.ts";

const SOURCE = `config:
    agent_name: "Tea"
    agent_type: "AgentforceEmployeeAgent"
    description: "Answers questions about tea."

system:
    instructions: "Help."
    messages:
        welcome: "Hello"
        error: "Error"

subagent primary:
    description: "Tea"
    actions:
        write_line:
            description: "Writes a line"
            outputs:
                text: string
            target: "flow://Write_Line"
    reasoning:
        instructions: ->
            | Answer briefly.
        actions:
            write_line: @actions.write_line

start_agent main:
    description: "Entry"
    before_reasoning:
        transition to @subagent.primary
    reasoning:
        instructions: ->
            | Route.
`;

const directory = mkdtempSync(path.join(tmpdir(), "agentscript-"));
const agentFile = path.join(directory, "Tea.agent");
writeFileSync(agentFile, SOURCE);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("with a second copy of the language package", () => {
  it("sees that a subagent is reached and an action is used", async () => {
    const { findings } = await runAgentScriptQuality(SOURCE);
    const rules = findings.map((finding) => finding.rule_id);
    expect(rules).not.toContain("unreachable-subagent");
    expect(rules).not.toContain("unused-action");
  });

  it("finds references", async () => {
    expect(await findReferences(agentFile, "@actions.write_line")).toMatchObject({ total: 1 });
  });
});
