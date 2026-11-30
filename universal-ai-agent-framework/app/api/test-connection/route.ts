import { NextRequest } from "next/server"
import { z } from "zod"
import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { testSuites } from "@/lib/db/schema"
import { runTestCase, AgentRunnerError, type AgentReply } from "@/lib/agent-runner"
import {
  closeDiagnosticWindow, collectSpans, expectTrace, newTraceContext, openDiagnosticWindow,
  spansToTrace, unmatchedSpansSince,
} from "@/lib/otel-trace"

export const runtime = "nodejs"
export const maxDuration = 120

const DEFAULT_PROMPT = "Hi! In one short sentence, what can you help me with?"

const bodySchema = z.object({
  agentUrl: z.string().min(1),
  agentAuthKey: z.string().optional(),
  suiteId: z.string().uuid().optional(), // when editing: use the stored key if none was typed
  traceMode: z.enum(["response", "otel"]).default("response"),
  prompt: z.string().max(1000).optional(),
})

type Check = { status: "pass" | "warn" | "fail" | "info"; label: string; detail?: string }

/**
 * Sends one question to an agent and diagnoses the setup: reachability, auth, reply format,
 * tool calls and — for OpenTelemetry suites — whether spans arrive, belong to the right trace,
 * arrive before the reply, and look like tool calls.
 */
export async function POST(req: NextRequest) {
  const parsed = bodySchema.safeParse(await req.json().catch(() => ({})))
  if (!parsed.success) return Response.json({ error: "agentUrl is required" }, { status: 400 })
  const { agentUrl, suiteId, traceMode } = parsed.data
  const prompt = parsed.data.prompt?.trim() || DEFAULT_PROMPT

  let authKey = parsed.data.agentAuthKey?.trim() || null
  if (!authKey && suiteId) {
    const [suite] = await db.select({ key: testSuites.agentAuthKey }).from(testSuites).where(eq(testSuites.id, suiteId))
    authKey = suite?.key ?? null
  }

  const checks: Check[] = []
  const otel = traceMode === "otel" ? newTraceContext() : null
  let diagId: string | null = null

  try {
    let windowStart: Date | null = null
    if (otel) {
      await expectTrace(otel.traceId)
      diagId = await openDiagnosticWindow()
      windowStart = new Date()
    }

    const started = Date.now()
    let reply: AgentReply
    try {
      reply = await runTestCase(agentUrl, authKey, prompt, otel ? { traceparent: otel.traceparent } : {})
    } catch (err) {
      checks.push(describeRunnerError(err, Boolean(authKey)))
      return Response.json({ ok: false, checks, prompt })
    }
    const latencyMs = Date.now() - started

    checks.push({ status: "pass", label: "Reached the agent", detail: `Replied in ${(latencyMs / 1000).toFixed(1)}s${authKey ? ", auth key accepted" : ""}` })
    checks.push({ status: "pass", label: "Reply understood", detail: `Format: ${reply.format}` })
    if (!reply.response.trim()) {
      checks.push({ status: "warn", label: "No answer text found", detail: "The reply had no text AgentTest recognises, so text checks and semantic scoring will have nothing to grade." })
    }

    let tools = reply.trace.map((s) => s.tool)
    let tokens = reply.tokenUsage

    if (!otel) {
      if (tools.length) {
        checks.push({ status: "pass", label: "Tool calls found in the reply", detail: tools.join(" → ") })
      } else {
        checks.push({
          status: "warn",
          label: "No tool calls in the reply",
          detail:
            "Fine if this question needs no tools. If it should have used one, the agent may not report its steps in its reply — " +
            "try a question that needs a tool, or switch the trace source to OpenTelemetry.",
        })
      }
    } else {
      const replyAt = new Date()
      const spans = await collectSpans(otel.traceId)
      if (spans.length > 0) {
        checks.push({ status: "pass", label: "OpenTelemetry spans received", detail: `${spans.length} span${spans.length === 1 ? "" : "s"} for this request` })

        const lateMs = Math.max(...spans.map((s) => (s.receivedAt ? s.receivedAt.getTime() - replyAt.getTime() : 0)))
        if (lateMs > 1000) {
          checks.push({
            status: "warn",
            label: `Spans arrived ${(lateMs / 1000).toFixed(1)}s after the reply`,
            detail:
              "Serverless platforms (Vercel, AWS Lambda, Cloud Run) can freeze the function right after it replies and lose these. " +
              "Call your tracer provider's forceFlush() before returning the response.",
          })
        } else {
          checks.push({ status: "pass", label: "Spans sent before the reply" })
        }

        const fromSpans = spansToTrace(spans)
        tools = fromSpans.trace.map((s) => s.tool)
        tokens = tokens || fromSpans.tokenUsage
        if (tools.length) {
          checks.push({ status: "pass", label: "Tool calls recognised in spans", detail: tools.join(" → ") })
        } else {
          const names = [...new Set(spans.map((s) => s.name))].slice(0, 6).join(", ")
          checks.push({
            status: "warn",
            label: "No spans look like tool calls",
            detail:
              `Received: ${names}. Fine if this question needs no tools. Otherwise make sure tool spans use a supported style: ` +
              "OpenTelemetry GenAI (gen_ai.operation.name = execute_tool), OpenInference (TOOL), OpenLLMetry, Vercel AI SDK (ai.toolCall) or LangSmith.",
          })
        }
      } else {
        const strays = windowStart ? await unmatchedSpansSince(windowStart) : []
        if (strays.length > 0) {
          const names = [...new Set(strays.map((s) => s.name))].slice(0, 5).join(", ")
          checks.push({
            status: "fail",
            label: "Spans arrived, but for a different trace",
            detail:
              `The agent exported ${strays.length} span${strays.length === 1 ? "" : "s"} (${names}) but did not continue the traceparent header AgentTest sent, ` +
              "so they can't be matched to the test. Enable OpenTelemetry HTTP server instrumentation (it continues incoming traces automatically), " +
              "or check that a proxy or gateway isn't stripping the traceparent header.",
          })
        } else {
          checks.push({
            status: "fail",
            label: "No OpenTelemetry spans arrived",
            detail:
              `Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${req.nextUrl.origin}/api/otel/v1/traces in the agent (protocol http/protobuf or http/json). ` +
              "On serverless platforms also call forceFlush() before replying — spans still queued when the function freezes are lost.",
          })
        }
      }
    }

    if (tokens > 0) checks.push({ status: "info", label: "Token usage", detail: `${tokens.toLocaleString()} tokens` })

    return Response.json({
      ok: !checks.some((c) => c.status === "fail"),
      checks,
      prompt,
      response: reply.response.slice(0, 600),
      tools,
      latencyMs,
    })
  } catch (err) {
    console.error("POST /api/test-connection:", err)
    return Response.json({ error: "Connection test failed unexpectedly" }, { status: 500 })
  } finally {
    if (diagId) await closeDiagnosticWindow(diagId).catch(() => {})
  }
}

function describeRunnerError(err: unknown, hadKey: boolean): Check {
  if (!(err instanceof AgentRunnerError)) {
    return { status: "fail", label: "Unexpected error", detail: err instanceof Error ? err.message : String(err) }
  }
  switch (err.code) {
    case "AUTH_ERROR":
      return {
        status: "fail",
        label: "The agent rejected the request (401/403)",
        detail: hadKey
          ? "The auth key was sent as 'Authorization: Bearer <key>' and refused. Check the key is correct."
          : "The agent needs an auth key. Add it in the Agent Auth Key field.",
      }
    case "TIMEOUT":
      return { status: "fail", label: "The agent did not reply in time", detail: err.message }
    case "FORBIDDEN_HOST":
      return { status: "fail", label: "This address isn't allowed", detail: `${err.message}. Agents must be on a public address.` }
    case "INVALID_RESPONSE":
      return { status: "fail", label: "Reached the agent, but couldn't read its reply", detail: err.message }
    default:
      return {
        status: "fail",
        label: /HTTP \d/.test(err.message) ? "The agent returned an error" : "Couldn't reach the agent",
        detail: `${err.message}. Check the URL is correct and the agent accepts POST requests.`,
      }
  }
}
