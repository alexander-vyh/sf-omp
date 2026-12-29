/* SPDX-License-Identifier: Apache-2.0 */
/**
 * Behavior Proof: a protected file stays protected however a file tool names it.
 */
import { describe, expect, it, vi } from "vitest";

// The rule for secret files applies only to files that exist.
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  existsSync: () => true,
}));

import { readBundledConfig } from "../lib/config.ts";
import { evaluateSafety } from "../lib/safety-kernel.ts";

/** An edit in the format of OMP 19.8, which the pinned OMP cannot read. */
const edit = (...files: string[]) => ({
  input: files.map((file) => `@@:open ${file}\n@@:find\nold\n@@:rep\nnew\n`).join(""),
});
const patch = (file: string) => ({
  input: `*** Begin Patch\n*** Update File: ${file}\n@@\n-old\n+new\n*** End Patch`,
});

function evaluate(toolName: string, input: Record<string, unknown>) {
  return evaluateSafety({ toolName, input, cwd: "/project", config: readBundledConfig() });
}

describe("a protected file", () => {
  it.each([
    ["edit", edit(".env")],
    ["edit", edit("src/a.ts", "config/.env")],
    ["edit", edit("/project/.env")],
    ["edit", edit("'.env'")],
    ["edit", patch(".env")],
    ["edit", { path: ".env" }],
    ["read", { path: ".env:1-20" }],
    ["read", { path: ".env:raw" }],
    ["grep", { path: "src;.env", pattern: "KEY" }],
    ["ast_edit", { paths: "src/*.ts;.env" }],
    ["read", { path: ".env", paths: "src" }],
    ["read", { path: ".env", paths: "" }],
    ["read", { path: "src", paths: ["a.ts", ".env"] }],
    ["edit", { path: ".env", paths: "src", old_text: "A", new_text: "B" }],
    ["edit", { path: "notes.txt", ...edit(".env") }],
    ["edit", { paths: "notes.txt", ...edit(".env") }],
    ["edit", edit("notes.txt", "'.env'")],
    ["edit", edit("notes.txt", ".env all")],
    ["edit", { input: `*** Edit File: notes.txt\n${edit(".env").input}` }],
    ["edit", edit("my dir/.env")],
    ["read", { path: "!x/.env" }],
    ["read", { path: ":./.env" }],
    ["read", { path: "@/project/.env" }],
    ["write", { path: "file:///project/.env", content: "x" }],
    ["read", { path: "FILE:///project/.env:1-3" }],
    ["edit", edit("~/project/.env")],
  ])("asks before %s %j", async (toolName, input) => {
    expect(await evaluate(toolName, input)).toMatchObject({
      action: "confirm",
      ruleId: "secret-files",
    });
  });

  it("may be read, but not edited, when it is read-only", async () => {
    expect(await evaluate("edit", edit(".forceignore"))).toMatchObject({
      ruleId: "sf-forceignore",
    });
    expect(await evaluate("read", { path: ".forceignore:1-5" })).toBeUndefined();
  });

  it("is not approved along with another one", async () => {
    const one = await evaluate("edit", edit(".env"));
    const two = await evaluate("edit", edit(".env", ".env.local"));
    expect(two?.reason).toContain(".env.local");
    expect(two?.fingerprint).not.toBe(one?.fingerprint);
  });

  it.each([
    ["edit", edit("src/a.ts")],
    ["edit", { input: `${edit("src/env.ts").input}// see process.env and .env.example\n` }],
    ["grep", { path: "src;!.env", pattern: "KEY" }],
    ["read", { path: "src/a.ts:1-20" }],
    ["read", { path: "https://example.com/a" }],
    ["edit", { input: "" }],
  ])("is not seen in %s %j", async (toolName, input) => {
    expect(await evaluate(toolName, input)).toBeUndefined();
  });
});
