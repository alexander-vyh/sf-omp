/* SPDX-License-Identifier: Apache-2.0 */
/** Behavior Proof: the files of an edit are found in its text and in its result. */
import { describe, expect, it } from "vitest";
import { extendResultPerFile, filesChangedBy, filesNamedBy } from "../tool-files.ts";

const PATCH = "*** Begin Patch\n*** Update File: a.cls\n@@\n-x\n+y\n*** End Patch";
const edit = (details: object, input: object = { input: "text" }) => ({
  toolName: "edit",
  input,
  details,
});

describe("files of a tool call", () => {
  it("are named by a path or by the text of an edit", () => {
    expect(filesNamedBy({ toolName: "write", input: { path: "a.cls" } })).toEqual(["a.cls"]);
    expect(filesNamedBy({ toolName: "edit", input: { input: PATCH } })).toEqual(["a.cls"]);
    expect(filesNamedBy({ toolName: "write", input: { input: PATCH } })).toEqual([]);
    expect(filesNamedBy({ toolName: "edit" })).toEqual([]);
  });

  it("are listed by the result of a finished edit", () => {
    expect(filesChangedBy(edit({ path: "/p/a.cls" }))).toEqual(["/p/a.cls"]);
    const perFileResults = [
      { path: "/p/a.cls" },
      { path: "/p/b.cls", isError: true },
      { path: "/p/c.cls" },
    ];
    expect(filesChangedBy(edit({ perFileResults }))).toEqual(["/p/a.cls", "/p/c.cls"]);
    expect(filesChangedBy(edit({}, { path: "a.cls" }))).toEqual(["a.cls"]);
    expect(filesChangedBy({ ...edit({ path: "/p/a.cls" }), isError: true })).toEqual([]);
    expect(filesChangedBy({ toolName: "read", input: { path: "a.cls" } })).toEqual([]);
  });

  it("each extend the same result", async () => {
    const event = {
      ...edit({ perFileResults: [{ path: "a" }, { path: "b" }, { path: "c" }] }),
      content: ["edited"],
    };
    const update = await extendResultPerFile(event, async ({ content }, file) =>
      file === "b" ? undefined : { content: [...content, file] },
    );
    expect(update).toEqual({ content: ["edited", "a", "c"] });
  });
});
