/* SPDX-License-Identifier: Apache-2.0 */
import type { SfapResponse } from "./sfap.ts";
import type { EvalApiResponse, EvalOutput, EvalStep, EvalTest, TestResult } from "./types.ts";

type SelectorToken = string | number | "*";
interface Reference {
  index: number;
  suffix: string;
  tokens: SelectorToken[];
}

function reference(value: string): Reference | undefined {
  if (!value.includes("$.outputs")) return undefined;
  const head = /^\$\.outputs\[(0|[1-9]\d*)\]/.exec(value);
  if (!head) throw new Error(`Unsupported evaluation reference: ${value}`);
  const suffix = value.slice(head[0].length);
  const tokens: SelectorToken[] = [];
  let rest = suffix;
  while (rest) {
    const property = /^\.([A-Za-z_$][\w$]*)/.exec(rest)?.[1];
    const index = /^\[(0|[1-9]\d*|\*)\]/.exec(rest);
    if (property) {
      tokens.push(property);
      rest = rest.slice(property.length + 1);
    } else if (index) {
      tokens.push(index[1] === "*" ? "*" : Number(index[1]));
      rest = rest.slice(index[0].length);
    } else {
      throw new Error(`Unsupported evaluation reference: ${value}`);
    }
  }
  return { index: Number(head[1]), suffix, tokens };
}

function select(value: unknown, tokens: SelectorToken[], path: string): unknown {
  const [token, ...tail] = tokens;
  if (token === undefined) {
    if (value === undefined) throw new Error(`Unresolved evaluation reference: ${path}`);
    return value;
  }
  if (token === "*") {
    if (!Array.isArray(value)) throw new Error(`Wildcard requires an array: ${path}`);
    // A wildcard is a list projection, including zero/one matches. Never coerce
    // it to text or collapse a singleton list.
    return value.flatMap((item) => {
      const selected = select(item, tail, path);
      return tail.includes("*") ? (selected as unknown[]) : [selected];
    });
  }
  if (
    value === null ||
    typeof value !== "object" ||
    (typeof token === "number" && !Array.isArray(value)) ||
    !Object.hasOwn(value, token)
  )
    throw new Error(`Unresolved evaluation reference: ${path}`);
  return select((value as Record<string | number, unknown>)[token], tail, path);
}

function mapValues(value: unknown, visit: (value: string) => unknown): unknown {
  if (typeof value === "string") return visit(value);
  if (Array.isArray(value)) return value.map((item) => mapValues(item, visit));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapValues(item, visit)]),
    );
  }
  return value;
}

export function needsEvalSegmentation(test: EvalTest): boolean {
  return test.steps.filter((step) => step.type === "agent.send_message").length > 1;
}

interface Segment {
  steps: EvalStep[];
  outputStart: number;
}

interface SegmentPlan {
  sessionStepId: string;
  segments: [Segment, ...Segment[]];
}

function plan(test: EvalTest): SegmentPlan {
  const ids = test.steps.map((step) => step.id);
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    throw new Error(`Segmented scenario '${test.id}' requires unique step ids.`);
  }
  const sessions = test.steps.filter((step) => step.type === "agent.create_session");
  const [session] = sessions;
  if (!session || sessions.length !== 1 || test.steps[0] !== session) {
    throw new Error(`Segmented scenario '${test.id}' requires one initial create_session.`);
  }
  let segment: Segment = { steps: [], outputStart: 0 };
  const segments: SegmentPlan["segments"] = [segment];
  const outputSteps: EvalStep[] = [];
  let outputCount = 0;
  let hasMessage = false;
  for (const step of test.steps) {
    if (step.type === "agent.send_message") {
      if (hasMessage) {
        segment = { steps: [], outputStart: outputCount };
        segments.push(segment);
      }
      hasMessage = true;
    }
    if (step.type === "agent.send_message" || step.type === "agent.get_state") {
      const sessionRef =
        typeof step.session_id === "string" ? reference(step.session_id) : undefined;
      if (
        !sessionRef ||
        sessionRef.suffix !== ".session_id" ||
        !["agent.create_session", "agent.send_message", "agent.get_state"].includes(
          outputSteps[sessionRef.index]?.type ?? "",
        )
      ) {
        throw new Error(`Step '${step.id}' must reference the scenario's created session.`);
      }
    }
    // Validate every selector and dependency before creating the session. Output
    // references can only name operations preceding this step, never a future one.
    mapValues(step, (value) => {
      const ref = reference(value);
      if (ref && ref.index >= outputCount) {
        throw new Error(`Forward or missing evaluation reference: ${value}`);
      }
      return value;
    });
    segment.steps.push(step);
    if (!step.type.startsWith("evaluator.")) {
      outputCount++;
      outputSteps.push(step);
    }
  }
  return { sessionStepId: session.id, segments };
}

function materialize(test: EvalTest, segment: Segment, outputs: EvalOutput[]): EvalTest {
  return {
    ...test,
    steps: segment.steps.map(
      (step) =>
        mapValues(step, (value) => {
          const ref = reference(value);
          if (!ref) return value;
          if (ref.index < segment.outputStart) {
            return select(outputs[ref.index], ref.tokens, value);
          }
          return `$.outputs[${ref.index - segment.outputStart}]${ref.suffix}`;
        }) as EvalStep,
    ),
  };
}

function orderedRows<T extends { id?: string }>(
  expected: EvalStep[],
  rows: T[],
  label: string,
): T[] {
  if (rows.length !== expected.length || new Set(rows.map((row) => row.id)).size !== rows.length) {
    throw new Error(`Missing or duplicate ${label} in evaluation segment.`);
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  return expected.map((step) => {
    const row = byId.get(step.id);
    if (!row) throw new Error(`Missing ${label} '${step.id}' in evaluation segment.`);
    return row;
  });
}

export interface SegmentFailure {
  status: number;
  test_ids: string[];
  body: unknown;
}

type SegmentedResult = TestResult &
  Required<Pick<TestResult, "outputs" | "evaluation_results" | "errors">>;

interface BatchEntry {
  test: EvalTest;
  turn?: { plan: SegmentPlan; segment: Segment };
}

/** Execute turn-bounded phases under the caller's existing batch semaphore.
 * Only derived rows are merged; the caller retains every wire request/response.
 */
export async function executeSegmentedBatch(
  batch: EvalTest[],
  request: (tests: EvalTest[], phase: number) => Promise<SfapResponse<EvalApiResponse>>,
): Promise<{ results: TestResult[]; failures: SegmentFailure[] }> {
  const aggregates = new Map<string, SegmentedResult>();
  const singleResults = new Map<string, TestResult[]>();
  const unexpectedResults: TestResult[] = [];
  const failures: SegmentFailure[] = [];
  let active: BatchEntry[] = batch.map((test) => {
    if (!needsEvalSegmentation(test)) return { test };
    const planned = plan(test);
    return { test, turn: { plan: planned, segment: planned.segments[0] } };
  });
  let phase = 0;
  while (active.length > 0) {
    const ready: typeof active = [];
    const tests: EvalTest[] = [];
    for (const entry of active) {
      const { test, turn } = entry;
      try {
        tests.push(
          turn ? materialize(test, turn.segment, aggregates.get(test.id)?.outputs ?? []) : test,
        );
        ready.push(entry);
      } catch (error) {
        fail(entry.test.id, error);
      }
    }
    if (tests.length === 0) break;
    const response = await request(tests, phase);
    if (response.status < 200 || response.status >= 300) {
      failures.push({
        status: response.status,
        test_ids: tests.map((test) => test.id),
        body: response.body,
      });
      for (const test of tests)
        markIncomplete(
          test.id,
          `Evaluation segment ${phase + 1} failed with HTTP ${response.status}.`,
        );
      break;
    }
    const rows = response.body.results ?? [];
    const extraRows = rows.filter((row) => !tests.some((test) => test.id === row.id));
    unexpectedResults.push(...extraRows);
    const unexpected = extraRows.length > 0;
    const next: typeof active = [];
    for (const entry of ready) {
      const matches = rows.filter((row) => row.id === entry.test.id);
      const { turn } = entry;
      if (!turn) {
        // Preserve the existing fast path for single-turn tests sharing this batch.
        singleResults.set(entry.test.id, matches);
        continue;
      }
      const [row, duplicate] = matches;
      if (!row || duplicate || unexpected) {
        fail(
          entry.test.id,
          new Error("Missing, duplicate or unexpected scenario result in evaluation segment."),
        );
        continue;
      }
      const aggregate = aggregates.get(entry.test.id) ?? {
        id: entry.test.id,
        outputs: [],
        evaluation_results: [],
        errors: [],
      };
      aggregates.set(entry.test.id, aggregate);
      // Retain actual rows even when incomplete; never synthesize successful output.
      aggregate.outputs.push(...(row.outputs ?? []));
      aggregate.evaluation_results.push(...(row.evaluation_results ?? []));
      aggregate.errors.push(...(row.errors ?? []));
      if (row.platform_guard) aggregate.platform_guard = row.platform_guard;
      try {
        const { steps } = turn.segment;
        const outputs = orderedRows(
          steps.filter((step) => !step.type.startsWith("evaluator.")),
          row.outputs ?? [],
          "output",
        );
        const evaluations = orderedRows(
          steps.filter((step) => step.type.startsWith("evaluator.")),
          row.evaluation_results ?? [],
          "evaluator result",
        );
        const sessionId = aggregate.outputs.find(
          (output) => output.id === turn.plan.sessionStepId,
        )?.session_id;
        if (
          typeof sessionId !== "string" ||
          sessionId.length === 0 ||
          outputs.some(
            (output) => output.session_id !== undefined && output.session_id !== sessionId,
          )
        ) {
          throw new Error("Evaluation segment returned missing or inconsistent session evidence.");
        }
        if ((row.errors?.length ?? 0) > 0)
          throw new Error("Evaluation segment returned step errors.");
        if (
          evaluations.some(
            (evaluation) =>
              evaluation.error_message ||
              (typeof evaluation.is_pass !== "boolean" && typeof evaluation.score !== "number"),
          )
        ) {
          throw new Error("Evaluation segment returned incomplete evaluator evidence.");
        }
        aggregate.outputs.splice(
          aggregate.outputs.length - outputs.length,
          outputs.length,
          ...outputs,
        );
        aggregate.evaluation_results.splice(
          aggregate.evaluation_results.length - evaluations.length,
          evaluations.length,
          ...evaluations,
        );
        const segment = turn.plan.segments[phase + 1];
        if (segment) next.push({ test: entry.test, turn: { plan: turn.plan, segment } });
      } catch (error) {
        fail(entry.test.id, error);
      }
    }
    active = next;
    phase++;
  }
  return {
    results: [
      ...batch.flatMap((test) => singleResults.get(test.id) ?? aggregates.get(test.id) ?? []),
      ...unexpectedResults,
    ],
    failures,
  };

  function markIncomplete(id: string, message: string): void {
    const aggregate = aggregates.get(id);
    if (aggregate) aggregate.errors.push({ error_message: message });
  }
  function fail(id: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    markIncomplete(id, message);
    failures.push({ status: 0, test_ids: [id], body: { segment_index: phase, error: message } });
  }
}
