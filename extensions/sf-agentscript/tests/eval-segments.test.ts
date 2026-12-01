/* SPDX-License-Identifier: Apache-2.0 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EvalStep, EvalTest, GetStateResponse, TestResult } from "../lib/eval/types.ts";
import type * as EvalClient from "../lib/eval/eval-client.ts";

const mocks = vi.hoisted(() => ({
  normal: {
    instanceUrl: "https://example.invalid",
    identity: async () => ({ user_id: "005", organization_id: "00D" }),
  },
  named: { instanceUrl: "https://example.invalid" },
  callEval: vi.fn(),
  connForAgentApi: vi.fn(),
}));
vi.mock("../lib/agent-api-auth.ts", () => ({ connForAgentApi: mocks.connForAgentApi }));
vi.mock("../lib/eval/eval-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof EvalClient>()),
  callEval: mocks.callEval,
}));
import { runEval } from "../lib/eval/orchestrator.ts";

function conversation(id = "slack-phone", turns = 4): EvalTest {
  const steps: EvalStep[] = [
    {
      id: "session",
      type: "agent.create_session",
      agent_id: "0Xx",
      agent_version_id: "0X9",
    },
  ];
  for (let turn = 1; turn <= turns; turn++) {
    const sendIndex = 2 * turn - 1;
    steps.push(
      {
        id: `turn${turn}`,
        type: "agent.send_message",
        session_id: "$.outputs[0].session_id",
        utterance: `message ${turn}`,
      },
      { id: `state${turn}`, type: "agent.get_state", session_id: "$.outputs[0].session_id" },
      {
        id: `masked${turn}`,
        type: "evaluator.string_assertion",
        actual: `$.outputs[${sendIndex + 1}].response.planner_response.sessionContext.stateVariables.masked`,
        expected: "true",
        operator: "equals",
      },
    );
    if (turn > 1) {
      steps.push({
        id: `semantic${turn - 1}`,
        type: "evaluator.bot_response_rating",
        actual: `$.outputs[${sendIndex - 2}].response`,
        expected: `Assess original reply ${turn - 1}.`,
        threshold: 0.9,
      });
    }
  }
  return { id, steps };
}

function wire(tests: EvalTest[]) {
  return {
    status: 200,
    endpoint: "" as const,
    body: {
      results: tests.map((test): TestResult => ({
        id: test.id,
        outputs: test.steps
          .filter((step) => !step.type.startsWith("evaluator."))
          .map((step) => ({
            id: step.id,
            type: step.type,
            session_id: `session-${test.id}`,
            ...(step.type === "agent.send_message" ? { response: `Reply &amp; ${step.id}` } : {}),
            ...(step.type === "agent.get_state"
              ? {
                  response: {
                    planner_response: {
                      lastExecution: { invokedActions: ["MaskPhone", "Search"] },
                      sessionContext: { stateVariables: { masked: "true" } },
                    },
                  },
                }
              : {}),
          })),
        evaluation_results: test.steps
          .filter((step) => step.type.startsWith("evaluator."))
          .map((step) => ({
            id: step.id,
            type: step.type,
            is_pass: true,
            score: 1,
          })),
      })),
    },
  };
}

function run(tests = [conversation()], signal?: AbortSignal) {
  return runEval({
    conn: mocks.normal as never,
    targetOrg: "test-org",
    cwd: process.cwd(),
    noPersist: true,
    tracesMode: "off",
    concurrency: 2,
    spec: { tests },
    signal,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.connForAgentApi.mockResolvedValue({ conn: mocks.named });
  mocks.callEval.mockImplementation(async (_conn, tests) => wire(tests));
});

describe("turn-bounded Evaluation API requests", () => {
  it("executes all four turns once in one session and counts all seven original assertions once", async () => {
    const original = conversation();
    const result = await run([original]);
    const requests = mocks.callEval.mock.calls.map((call) => call[1] as EvalTest[]);
    expect(requests).toHaveLength(4);
    expect(
      requests
        .flatMap((tests) => tests.flatMap((test) => test.steps))
        .filter((step) => step.type === "agent.create_session"),
    ).toHaveLength(1);
    expect(
      requests.map((tests) =>
        tests[0]!.steps.filter((step) => step.type === "agent.send_message").map((step) => step.id),
      ),
    ).toEqual([["turn1"], ["turn2"], ["turn3"], ["turn4"]]);
    expect(
      requests
        .slice(1)
        .flatMap((tests) => tests[0]!.steps.filter((step) => step.type.startsWith("agent.")))
        .every((step) => step.session_id === "session-slack-phone"),
    ).toBe(true);
    expect(requests[1]![0]!.steps.find((step) => step.id === "semantic1")).toMatchObject({
      actual: "Reply &amp; turn1",
      threshold: 0.9,
    });
    expect(requests[1]![0]!.steps.find((step) => step.id === "masked2")).toMatchObject({
      actual: "$.outputs[1].response.planner_response.sessionContext.stateVariables.masked",
    });
    expect(result.merged.results?.[0]?.outputs?.map((row) => row.id)).toEqual(
      original.steps.filter((step) => !step.type.startsWith("evaluator.")).map((step) => step.id),
    );
    expect(result.merged.results?.[0]?.evaluation_results?.map((row) => row.id)).toEqual(
      original.steps.filter((step) => step.type.startsWith("evaluator.")).map((step) => step.id),
    );
    expect(result.metadata).toMatchObject({
      evidence_verdict: "passed",
      tests_count: 1,
      returned_tests_count: 1,
    });
    expect(result.totals).toMatchObject({ tests: 1, evals: 7 });
    expect(result.merged.segment_evidence).toHaveLength(4);
    expect(result.merged.segment_evidence?.[0]?.body).toEqual(wire(requests[0]!).body);
    expect(result.merged.results?.[0]?.outputs?.[1]?.response).toBe("Reply & turn1");
    expect(mocks.callEval.mock.calls.every((call) => call[3].maxRetries === 0)).toBe(true);
  });

  it("resolves wildcard arrays, numeric indexes, object properties, and nested field values without coercion", async () => {
    const test = conversation();
    const second = test.steps.find((step) => step.id === "semantic1")!;
    second.actual = "$.outputs[2].response.planner_response.lastExecution.invokedActions[*]";
    second.extra = {
      first: "$.outputs[2].response.planner_response.lastExecution.invokedActions[0]",
      list: ["$.outputs[1].response"],
    };
    const result = await run([test]);
    const request = mocks.callEval.mock.calls[1]![1][0] as EvalTest;
    expect(request.steps.find((step) => step.id === "semantic1")).toMatchObject({
      actual: ["MaskPhone", "Search"],
      extra: { first: "MaskPhone", list: ["Reply &amp; turn1"] },
    });
    expect(result.failed_batches).toBe(0);
  });

  it("retains array shape for zero and one wildcard matches", async () => {
    const test = conversation();
    test.steps.find((step) => step.id === "semantic1")!.actual =
      "$.outputs[2].response.planner_response.lastExecution.invokedActions[*]";
    for (const actions of [[], ["MaskPhone"]]) {
      mocks.callEval.mockClear();
      mocks.callEval.mockImplementation(async (_conn, tests) => {
        const response = wire(tests);
        for (const row of response.body.results[0]!.outputs ?? []) {
          if (row.type === "agent.get_state") {
            (row.response as GetStateResponse).planner_response!.lastExecution!.invokedActions =
              actions;
          }
        }
        return response;
      });
      await run([test]);
      expect(
        mocks.callEval.mock.calls[1]![1][0].steps.find((step: EvalStep) => step.id === "semantic1")
          .actual,
      ).toEqual(actions);
    }
  });

  it("remaps same-segment references even when a prior global output has the same local index", async () => {
    const test = conversation();
    const semantic = test.steps.find((step) => step.id === "semantic1")!;
    semantic.actual = "$.outputs[3].response";
    await run([test]);
    expect(
      mocks.callEval.mock.calls[1]![1][0].steps.find((step: EvalStep) => step.id === "semantic1")
        .actual,
    ).toBe("$.outputs[0].response");
  });

  it.each([
    "$.outputs[2].response..invokedActions",
    "$.outputs[2]['response']",
    "$.outputs[2].response[?(@.id)]",
    "prefix $.outputs[2].response",
    "$.outputs[99].response",
  ])("rejects unsupported or forward selectors before executing: %s", async (selector) => {
    const test = conversation();
    test.steps.find((step) => step.id === "semantic1")!.actual = selector;
    await expect(run([test])).rejects.toThrow(/reference/i);
    expect(mocks.callEval).not.toHaveBeenCalled();
  });

  it("stops before a dependent message when a prior field is unresolved", async () => {
    const test = conversation();
    test.steps.find((step) => step.id === "turn2")!.utterance = "$.outputs[1].missing";
    const result = await run([test]);
    expect(mocks.callEval).toHaveBeenCalledOnce();
    expect(result.metadata.evidence_verdict).toBe("incomplete");
    expect(result.failed_batches).toBe(1);
    expect(result.merged.results?.[0]?.errors?.[0]?.error_message).toMatch(/Unresolved/);
  });

  it.each([
    "missing output",
    "duplicate output",
    "missing evaluator",
    "duplicate evaluator",
    "step error",
    "evaluator error",
    "empty evaluator",
    "missing scenario",
    "duplicate scenario",
  ])("fails closed and never sends later turns on %s", async (failure) => {
    mocks.callEval.mockImplementation(async (_conn, tests) => {
      const response = wire(tests);
      const row = response.body.results[0]!;
      if (failure === "missing output") row.outputs!.pop();
      if (failure === "duplicate output") row.outputs!.push(row.outputs![0]!);
      if (failure === "missing evaluator") row.evaluation_results!.pop();
      if (failure === "duplicate evaluator")
        row.evaluation_results!.push(row.evaluation_results![0]!);
      if (failure === "step error") row.errors = [{ id: "turn1", error_message: "planner failed" }];
      if (failure === "evaluator error")
        row.evaluation_results![0]!.error_message = "grader failed";
      if (failure === "empty evaluator") row.evaluation_results = [{ id: "masked1" }];
      if (failure === "missing scenario") response.body.results = [];
      if (failure === "duplicate scenario") response.body.results.push(row);
      return response;
    });
    const result = await run();
    expect(mocks.callEval).toHaveBeenCalledOnce();
    expect(result.metadata.evidence_verdict).toBe("incomplete");
    expect(result.failed_batches).toBe(1);
    expect(result.merged.segment_evidence).toHaveLength(1);
  });

  it.each([422, 500, 504])(
    "retains prior actual rows and raw HTTP %s without replay or later sends",
    async (status) => {
      mocks.callEval.mockImplementation(async (_conn, tests) =>
        mocks.callEval.mock.calls.length === 2
          ? { status, endpoint: "", body: { detail: "phase failed" } }
          : wire(tests),
      );
      const result = await run();
      expect(mocks.callEval).toHaveBeenCalledTimes(2);
      expect(result.merged.results?.[0]?.outputs?.map((row) => row.id)).toEqual([
        "session",
        "turn1",
        "state1",
      ]);
      expect(result.merged.results?.[0]?.evaluation_results).toHaveLength(1);
      expect(result.merged.segment_evidence?.map((row) => row.status)).toEqual([200, status]);
      expect(result.metadata).toMatchObject({
        evidence_verdict: "incomplete",
        execution_state: "infrastructure_failed",
      });
    },
  );

  it("retries only a rejected later phase on 401, preserving the original session and all earlier sends", async () => {
    mocks.callEval.mockImplementation(async (conn, tests) =>
      conn === mocks.normal && tests[0].steps[0].id === "turn2"
        ? { status: 401, endpoint: "", body: { error: "rejected credential" } }
        : wire(tests),
    );
    const result = await run();
    expect(mocks.callEval).toHaveBeenCalledTimes(5);
    expect(
      mocks.callEval.mock.calls.map(
        (call) => call[1][0].steps.find((step: EvalStep) => step.type === "agent.send_message").id,
      ),
    ).toEqual(["turn1", "turn2", "turn2", "turn3", "turn4"]);
    expect(mocks.callEval.mock.calls.slice(2).every((call) => call[0] === mocks.named)).toBe(true);
    expect(mocks.callEval.mock.calls[1]![1]).toEqual(mocks.callEval.mock.calls[2]![1]);
    expect(mocks.connForAgentApi).toHaveBeenCalledOnce();
    expect(
      result.merged.segment_evidence?.map((row) => [row.segment_index, row.attempt, row.status]),
    ).toEqual([
      [0, 0, 200],
      [1, 0, 401],
      [1, 1, 200],
      [2, 0, 200],
      [3, 0, 200],
    ]);
    expect(result.metadata.evidence_verdict).toBe("passed");
  });

  it("does not continue when the named-user retry is also rejected", async () => {
    mocks.callEval.mockImplementation(async (_conn, tests) =>
      tests[0].steps[0].id === "turn2"
        ? { status: 401, endpoint: "", body: { error: "rejected" } }
        : wire(tests),
    );
    const result = await run();
    expect(mocks.callEval).toHaveBeenCalledTimes(3);
    expect(result.metadata.evidence_verdict).toBe("incomplete");
    expect(result.merged.results?.[0]?.outputs).toHaveLength(3);
  });

  it("preserves raw attempts on cancellation and never sends another phase", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "eval-segment-cancel-"));
    const controller = new AbortController();
    mocks.callEval.mockImplementation(async (_conn, tests) => {
      const response = wire(tests);
      controller.abort();
      return response;
    });
    try {
      await expect(
        runEval({
          conn: mocks.normal as never,
          targetOrg: "test-org",
          cwd: base,
          runBase: base,
          runId: "cancelled",
          tracesMode: "off",
          spec: { tests: [conversation()] },
          signal: controller.signal,
        }),
      ).rejects.toThrow(/cancelled/i);
      expect(mocks.callEval).toHaveBeenCalledOnce();
      const evidence = JSON.parse(
        await readFile(path.join(base, "cancelled", "eval-segments.json"), "utf8"),
      );
      expect(evidence).toHaveLength(1);
      expect(evidence[0].body.results[0].outputs[1].response).toBe("Reply &amp; turn1");
      expect(
        JSON.parse(await readFile(path.join(base, "cancelled", "status.json"), "utf8")).status,
      ).toBe("cancelled");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("keeps standalone single-turn requests and their transport options unchanged", async () => {
    const test = conversation("single", 1);
    const result = await run([test]);
    expect(mocks.callEval).toHaveBeenCalledOnce();
    expect(mocks.callEval.mock.calls[0]![1][0].steps).toMatchObject(test.steps);
    expect(mocks.callEval.mock.calls[0]![3]).not.toHaveProperty("maxRetries");
    expect(result.merged).not.toHaveProperty("segment_evidence");
    expect(result.metadata.evidence_verdict).toBe("passed");
  });

  it("keeps mixed batches bounded to five tests, one send per test per phase, original scenario ordering and totals", async () => {
    const tests = [
      conversation("multi1"),
      conversation("single1", 1),
      conversation("multi2", 2),
      conversation("single2", 1),
      conversation("single3", 1),
      conversation("multi3", 3),
    ];
    let inFlight = 0;
    let maximum = 0;
    mocks.callEval.mockImplementation(async (_conn, batch) => {
      inFlight++;
      maximum = Math.max(maximum, inFlight);
      await Promise.resolve();
      inFlight--;
      return wire(batch);
    });
    const result = await run(tests);
    expect(maximum).toBeLessThanOrEqual(2);
    expect(
      mocks.callEval.mock.calls.every(
        (call) =>
          call[1].length <= 5 &&
          call[1].every(
            (test: EvalTest) =>
              test.steps.filter((step) => step.type === "agent.send_message").length <= 1,
          ),
      ),
    ).toBe(true);
    expect(result.merged.results?.map((row) => row.id)).toEqual(tests.map((test) => test.id));
    expect(result.totals.tests).toBe(6);
    expect(result.metadata.evidence_verdict).toBe("passed");
    expect(result.merged.results?.flatMap((row) => row.evaluation_results ?? [])).toHaveLength(
      tests.flatMap((test) => test.steps.filter((step) => step.type.startsWith("evaluator.")))
        .length,
    );
  });

  it("restores logical output/evaluator order without altering raw response order", async () => {
    mocks.callEval.mockImplementation(async (_conn, tests) => {
      const response = wire(tests);
      for (const row of response.body.results) {
        row.outputs!.reverse();
        row.evaluation_results!.reverse();
      }
      return response;
    });
    const result = await run();
    expect(result.merged.results?.[0]?.outputs?.slice(0, 3).map((row) => row.id)).toEqual([
      "session",
      "turn1",
      "state1",
    ]);
    expect(result.merged.segment_evidence?.[0]?.body).toMatchObject({
      results: [{ outputs: [{ id: "state1" }, { id: "turn1" }, { id: "session" }] }],
    });
    expect(result.metadata.evidence_verdict).toBe("passed");
  });

  it("retains a real failed assertion and still executes remaining logical turns exactly once", async () => {
    mocks.callEval.mockImplementation(async (_conn, tests) => {
      const response = wire(tests);
      if (tests[0].steps.some((step: EvalStep) => step.id === "turn1")) {
        response.body.results[0]!.evaluation_results![0]!.is_pass = false;
      }
      return response;
    });
    const result = await run();
    expect(mocks.callEval).toHaveBeenCalledTimes(4);
    expect(result.failed_batches).toBe(0);
    expect(result.metadata.evidence_verdict).toBe("failed");
    expect(result.merged.results?.[0]?.evaluation_results).toHaveLength(7);
    expect(result.merged.results?.[0]?.evaluation_results?.[0]?.is_pass).toBe(false);
  });

  it("stops only incomplete scenarios and reports failed original batches once", async () => {
    mocks.callEval.mockImplementation(async (_conn, tests) => {
      const response = wire(tests);
      for (const row of response.body.results) {
        if (row.id !== "healthy") row.outputs!.pop();
      }
      return response;
    });
    const result = await run([
      conversation("broken1"),
      conversation("healthy"),
      conversation("broken2"),
    ]);
    expect(mocks.callEval).toHaveBeenCalledTimes(4);
    expect(
      mocks.callEval.mock.calls
        .slice(1)
        .every((call) => call[1].map((test: EvalTest) => test.id).join() === "healthy"),
    ).toBe(true);
    expect(result.failed_batches).toBe(1);
    expect(result.batch_failures).toHaveLength(2);
    expect(result.merged.results?.map((row) => row.id)).toEqual(["broken1", "healthy", "broken2"]);
    expect(result.metadata.evidence_verdict).toBe("incomplete");
  });

  it("rejects a second session or a send using an unrelated session before any operation", async () => {
    const secondSession = conversation();
    secondSession.steps.splice(4, 0, { id: "another-session", type: "agent.create_session" });
    await expect(run([secondSession])).rejects.toThrow(/one initial create_session/);
    const foreignSession = conversation();
    foreignSession.steps.find((step) => step.id === "turn2")!.session_id = "unrelated-session";
    await expect(run([foreignSession])).rejects.toThrow(/created session/);
    expect(mocks.callEval).not.toHaveBeenCalled();
  });

  it("stops if a phase returns a different session", async () => {
    mocks.callEval.mockImplementation(async (_conn, tests) => {
      const response = wire(tests);
      if (mocks.callEval.mock.calls.length === 2)
        response.body.results[0]!.outputs![0]!.session_id = "foreign";
      return response;
    });
    const result = await run();
    expect(mocks.callEval).toHaveBeenCalledTimes(2);
    expect(result.metadata.evidence_verdict).toBe("incomplete");
    expect(result.merged.results?.[0]?.errors).toEqual(
      expect.arrayContaining([
        { error_message: "Evaluation segment returned missing or inconsistent session evidence." },
      ]),
    );
  });
});
