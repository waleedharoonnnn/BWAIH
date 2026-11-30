import { NextRequest } from "next/server"
import { z } from "zod"
import { desc, eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { testResults, testRuns, testSuites, type TraceStep } from "@/lib/db/schema"
import { runTestCase, AgentRunnerError } from "@/lib/agent-runner"
import { formatTools, toolsFromTraces } from "@/lib/test-generator"
import { collectSpans, expectTrace, newTraceContext, spansToTrace } from "@/lib/otel-trace"

export const runtime = "nodejs"
export const maxDuration = 120

const bodySchema = z.object({
  probePrompts: z.array(z.string().min(1).max(500)).max(3).optional(),
})

/**
 * Learns which tools the suite's agent uses (and their parameter types) from
 * traces of past runs, plus optional live probe prompts sent to the agent.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})))
    if (!parsed.success) return Response.json({ error: parsed.error.flatten() }, { status: 400 })

    const [suite] = await db.select().from(testSuites).where(eq(testSuites.id, id))
    if (!suite) return Response.json({ error: "Suite not found" }, { status: 404 })

    const past = await db
      .select({ trace: testResults.trace })
      .from(testResults)
      .innerJoin(testRuns, eq(testResults.runId, testRuns.id))
      .where(eq(testRuns.suiteId, id))
      .orderBy(desc(testResults.createdAt))
      .limit(200)
    const traces: TraceStep[][] = past.map((r) => r.trace ?? []).filter((t) => t.length > 0)
    const fromRuns = traces.length

    const probeErrors: string[] = []
    for (const prompt of parsed.data.probePrompts ?? []) {
      try {
        const otel = suite.traceMode === "otel" ? newTraceContext() : null
        if (otel) await expectTrace(otel.traceId)
        const r = await runTestCase(suite.agentUrl, suite.agentAuthKey, prompt, otel ? { traceparent: otel.traceparent } : {})
        if (otel) r.trace = spansToTrace(await collectSpans(otel.traceId)).trace
        if (r.trace.length) traces.push(r.trace)
      } catch (err) {
        probeErrors.push(err instanceof AgentRunnerError ? err.message : String(err))
      }
    }

    const tools = toolsFromTraces(traces)
    return Response.json({ tools, text: formatTools(tools), fromRuns, probed: parsed.data.probePrompts?.length ?? 0, probeErrors })
  } catch (err) {
    console.error("POST /api/suites/[id]/discover-tools:", err)
    return Response.json({ error: "Tool discovery failed" }, { status: 500 })
  }
}
