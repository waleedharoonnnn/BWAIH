import type { Assertion, AssertionResult, TraceStep } from "./db/schema"
import { runTestCase, AgentRunnerError } from "./agent-runner"
import { runAssertions } from "./assertions"
import { judgeSemanticSimilarity } from "./groq-judge"
import { collectSpans, expectTrace, newTraceContext, spansToTrace } from "./otel-trace"

export const SEMANTIC_THRESHOLD = 50

/** The parts of a test case needed to run it (a saved row or an unsaved draft). */
export type RunnableTest = {
  id: string
  triggerPrompt: string
  expectedToolSequence: string[] | null
  goldenResponse: string | null
  assertions: Assertion[] | null
}

type SuiteConfig = { agentAuthKey: string | null; judgeModel: string | null; traceMode?: string | null }

export type AttemptResult = {
  passed: boolean
  failureReason: string | null
  trace: TraceStep[] | null
  tokenUsage: number
  stepCount: number
  rawResponse: string
  semanticScore: number | null
  judgeReasoning: string | null
  assertionResults: AssertionResult[] | null
}

/** Runs one test once against the agent: call it, check assertions, judge the answer. */
export async function runAttempt(
  tc: RunnableTest,
  suite: SuiteConfig,
  agentUrl: string,
  attempt = 1,
  emit: (event: string, data: unknown) => void = () => {}
): Promise<AttemptResult> {
  const result: AttemptResult = {
    passed: false, failureReason: null, trace: null, tokenUsage: 0, stepCount: 0,
    rawResponse: "", semanticScore: null, judgeReasoning: null, assertionResults: null,
  }

  try {
    // OpenTelemetry mode: tag the request with a W3C trace context, then read the tool calls
    // from the spans the agent exports instead of from its reply.
    const otel = suite.traceMode === "otel" ? newTraceContext() : null
    if (otel) await expectTrace(otel.traceId)

    const agent = await runTestCase(agentUrl, suite.agentAuthKey, tc.triggerPrompt, otel ? { traceparent: otel.traceparent } : {})

    if (otel) {
      const spans = await collectSpans(otel.traceId)
      if (spans.length === 0) {
        result.rawResponse = agent.response
        result.failureReason =
          "No OpenTelemetry spans arrived for this test. Check that the agent exports traces to /api/otel/v1/traces " +
          "and propagates the incoming traceparent header."
        return result
      }
      const fromSpans = spansToTrace(spans)
      agent.trace = fromSpans.trace
      agent.stepCount = fromSpans.trace.length
      agent.tokenUsage = agent.tokenUsage || fromSpans.tokenUsage
    }

    result.trace = agent.trace
    result.tokenUsage = agent.tokenUsage
    result.stepCount = agent.stepCount
    result.rawResponse = agent.response
    emit("trace_captured", { testCaseId: tc.id, attempt, trace: agent.trace, stepCount: agent.stepCount })

    const assertions: Assertion[] = [
      ...(tc.expectedToolSequence?.length
        ? [{ type: "tool_order" as const, value: tc.expectedToolSequence, description: "Expected tool sequence" }]
        : []),
      ...(tc.assertions ?? []),
    ]
    let assertionsPassed = true
    if (assertions.length > 0) {
      const results = runAssertions(assertions, { trace: agent.trace, response: agent.response, stepCount: agent.stepCount })
      result.assertionResults = results
      assertionsPassed = results.every((r) => r.passed)
      result.failureReason = results.find((r) => !r.passed)?.message ?? null
      emit("assertions_evaluated", { testCaseId: tc.id, attempt, passed: assertionsPassed, results })
    }

    if (tc.goldenResponse) {
      const judge = await judgeSemanticSimilarity(
        tc.goldenResponse,
        agent.response,
        tc.triggerPrompt,
        suite.judgeModel ?? undefined,
        agent.trace.map((s) => `${s.tool}(${JSON.stringify(s.params)}) → ${s.result}`).join("\n")
      )
      result.semanticScore = judge.score
      result.judgeReasoning = judge.reasoning
      emit("semantic_scored", { testCaseId: tc.id, attempt, score: judge.score, reasoning: judge.reasoning, hallucinated: judge.hallucinated })
      if (!result.failureReason && judge.score < SEMANTIC_THRESHOLD) {
        result.failureReason = `Semantic score ${judge.score} below threshold (${SEMANTIC_THRESHOLD})${
          judge.hallucinated ? " — judge flagged possible hallucination" : ""
        }`
      }
    }

    result.passed = assertionsPassed && (result.semanticScore === null || result.semanticScore >= SEMANTIC_THRESHOLD)
    if (result.passed) result.failureReason = null
  } catch (err) {
    result.failureReason = err instanceof AgentRunnerError
      ? err.message
      : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`
  }
  return result
}

