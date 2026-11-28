/* SPDX-License-Identifier: Apache-2.0 */
/**
 * SF Fin loads its Salesforce modules lazily, so boot stays free of the
 * Salesforce SDK. Each loader shares one import promise, so parallel sf_fin
 * salesforce calls (readiness and observe in one batch) start a module's load
 * once and every caller gets the whole module. These tests call the lazy
 * loaders at the same time.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// The real SDK would read the developer's ~/.sfdx and macOS login keychain; under
// a temporary HOME it tries to create a login keychain and macOS prompts. Stop
// at the org lookup, which is as far as this test needs to get.
vi.mock("@salesforce/core", () => ({
  ConfigAggregator: {
    create: async () => ({ getInfo: () => undefined }),
    clearInstance: async () => undefined,
  },
  Org: {
    create: async ({ aliasOrUsername }: { aliasOrUsername?: string }) => {
      throw new Error(`No authorization information found for ${aliasOrUsername}.`);
    },
  },
}));

import { lazyOnce, loadFinSalesforceOrg, loadSfConn } from "../lib/lazy-imports.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("SF Fin lazy Salesforce imports", () => {
  it("give every concurrent caller a fully initialized module", async () => {
    const results = await Promise.allSettled([
      loadSfConn(),
      loadSfConn(),
      loadSfConn(),
      loadFinSalesforceOrg(),
      loadFinSalesforceOrg(),
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(5).fill("fulfilled"));
    const [a, b, c] = results.slice(0, 3).map((r) => (r as PromiseFulfilledResult<unknown>).value);
    // One shared module, not three partly evaluated copies.
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it("let concurrent callers use the module right away (parallel readiness + observe)", async () => {
    // connectSalesforce reads module constants on its first line. On a partly
    // initialized module that throws "Cannot access … before initialization"
    // before any org lookup; a whole module gets as far as "no such org".
    const results = await Promise.allSettled(
      [1, 2, 3].map(() =>
        loadSfConn().then((m) =>
          m.connectSalesforce({ cwd: here, targetOrg: "sf-fin-no-such-org-alias" }),
        ),
      ),
    );
    const messages = results.map((r) =>
      r.status === "rejected" ? String((r.reason as Error).message) : "connected",
    );
    expect(messages.filter((m) => /before initialization/u.test(m))).toEqual([]);
    expect(messages).toEqual(
      Array(3).fill("No authorization information found for sf-fin-no-such-org-alias."),
    );
  });

  it("start the import once and let a failed import be retried", async () => {
    let calls = 0;
    const flaky = lazyOnce(async () => {
      calls += 1;
      if (calls === 1) throw new Error("first load failed");
      return { ok: true };
    });
    await expect(Promise.all([flaky(), flaky()])).rejects.toThrow("first load failed");
    expect(calls).toBe(1);
    await expect(flaky()).resolves.toEqual({ ok: true });
    await expect(flaky()).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  });
});
