import { randomBytes } from "node:crypto"
import { and, asc, eq, gte, like, lt } from "drizzle-orm"
import { db } from "./db"
import { otelExpectedTraces, otelSpans, type TraceStep } from "./db/schema"
import type { OtlpSpan } from "./otlp"

type StoredSpan = Omit<OtlpSpan, "parentSpanId"> & { parentSpanId: string | null; receivedAt?: Date }

// ── Mapping spans to tool-call steps ────────────────────────────────────────
// Agent frameworks label tool calls differently; each reader returns the tool's
// name, arguments and result when the span is a tool call, otherwise null.

type ToolCall = { tool: string; params: unknown; result: unknown }

const str = (v: unknown) => (typeof v === "string" ? v : undefined)

const TOOL_READERS: ((a: Record<string, unknown>, name: string) => ToolCall | null)[] = [
  // OpenTelemetry GenAI semantic conventions
  (a, name) =>
    a["gen_ai.operation.name"] === "execute_tool" || (a["gen_ai.tool.name"] && name.startsWith("execute_tool"))
      ? {
          tool: str(a["gen_ai.tool.name"]) ?? name.replace(/^execute_tool\s*/, ""),
          params: a["gen_ai.tool.call.arguments"] ?? a["gen_ai.tool.arguments"],
          result: a["gen_ai.tool.call.result"] ?? a["gen_ai.tool.result"],
        }
      : null,
  // OpenInference (Arize Phoenix, LlamaIndex, many LangChain setups)
  (a) =>
    a["openinference.span.kind"] === "TOOL"
      ? { tool: str(a["tool.name"]) ?? "tool", params: a["tool.parameters"] ?? a["input.value"], result: a["output.value"] }
      : null,
  // OpenLLMetry / Traceloop
  (a) =>
    a["traceloop.span.kind"] === "tool"
      ? { tool: str(a["traceloop.entity.name"]) ?? "tool", params: a["traceloop.entity.input"], result: a["traceloop.entity.output"] }
      : null,
  // Vercel AI SDK
  (a, name) =>
    name === "ai.toolCall" || a["ai.toolCall.name"]
      ? { tool: str(a["ai.toolCall.name"]) ?? "tool", params: a["ai.toolCall.args"], result: a["ai.toolCall.result"] }
      : null,
  // LangSmith OpenTelemetry export
  (a, name) =>
    a["langsmith.span.kind"] === "tool"
      ? { tool: str(a["langsmith.span.name"]) ?? name, params: a["gen_ai.prompt"] ?? a["input.value"], result: a["gen_ai.completion"] ?? a["output.value"] }
      : null,
]

function parseParams(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v)
      // OpenLLMetry wraps inputs as {"inputs": {...}} or {"args": [...], "kwargs": {...}}
      if (p && typeof p === "object" && !Array.isArray(p)) {
        if (p.inputs && typeof p.inputs === "object") return p.inputs
        if (p.kwargs && typeof p.kwargs === "object" && Object.keys(p.kwargs).length) return p.kwargs
        return p
      }
      return { input: p }
    } catch {
      return { input: v }
    }
  }
  return v === undefined || v === null ? {} : { input: v }
}

function tokensOf(a: Record<string, unknown>): number {
  const n = (k: string) => Number(a[k]) || 0
  return (
    n("gen_ai.usage.total_tokens") ||
    n("gen_ai.usage.input_tokens") + n("gen_ai.usage.output_tokens") ||
    n("gen_ai.usage.prompt_tokens") + n("gen_ai.usage.completion_tokens") ||
    n("llm.token_count.total") ||
    n("llm.usage.total_tokens") ||
    n("ai.usage.promptTokens") + n("ai.usage.completionTokens")
  )
}

/** Turns a trace's spans into ordered tool-call steps plus total token usage. */
export function spansToTrace(spans: StoredSpan[]): { trace: TraceStep[]; tokenUsage: number } {
  const ordered = [...spans].sort((x, y) => (BigInt(x.startNs) < BigInt(y.startNs) ? -1 : BigInt(x.startNs) > BigInt(y.startNs) ? 1 : 0))

  const trace: TraceStep[] = []
  for (const s of ordered) {
    const call = TOOL_READERS.reduce<ToolCall | null>((found, read) => found ?? read(s.attributes, s.name), null)
    if (!call) continue
    trace.push({
      step: trace.length + 1,
      tool: call.tool,
      params: parseParams(call.params),
      result: typeof call.result === "string" ? call.result : call.result === undefined ? "" : JSON.stringify(call.result),
      timestamp: Math.round(Number(BigInt(s.startNs) / BigInt(1_000_000))),
    })
  }

  // Frameworks often record usage on both a parent span and its child (e.g. ai.generateText
  // and ai.generateText.doGenerate). Count only spans with no usage-carrying descendant.
  const parent = new Map(spans.map((s) => [s.spanId, s.parentSpanId]))
  const withUsage = spans.filter((s) => tokensOf(s.attributes) > 0)
  const hasUsageChild = new Set<string>()
  for (const s of withUsage) {
    let p = s.parentSpanId
    for (let guard = 0; p && guard < 100; guard++) { hasUsageChild.add(p); p = parent.get(p) ?? null }
  }
  const tokenUsage = withUsage.filter((s) => !hasUsageChild.has(s.spanId)).reduce((sum, s) => sum + tokensOf(s.attributes), 0)

  return { trace, tokenUsage }
}

// ── Runner side: trace context and waiting for spans ────────────────────────

export function newTraceContext(): { traceId: string; traceparent: string } {
  const traceId = randomBytes(16).toString("hex")
  const spanId = randomBytes(8).toString("hex")
  return { traceId, traceparent: `00-${traceId}-${spanId}-01` }
}

export async function expectTrace(traceId: string) {
  await db.insert(otelExpectedTraces).values({ traceId }).onConflictDoNothing()
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Waits for an agent's spans to arrive. Exporters batch and send asynchronously, so spans can
 * land a few seconds after the agent replies. Returns once spans have stopped arriving for
 * `settleMs`, or after `maxWaitMs`.
 */
export async function collectSpans(traceId: string, { maxWaitMs = 8000, settleMs = 1500, pollMs = 500 } = {}) {
  const deadline = Date.now() + maxWaitMs
  let lastCount = 0
  let lastChange = Date.now()
  let spans: StoredSpan[] = []
  while (Date.now() < deadline) {
    spans = await db
      .select({
        traceId: otelSpans.traceId, spanId: otelSpans.spanId, parentSpanId: otelSpans.parentSpanId, name: otelSpans.name,
        startNs: otelSpans.startNs, endNs: otelSpans.endNs, attributes: otelSpans.attributes, receivedAt: otelSpans.receivedAt,
      })
      .from(otelSpans)
      .where(eq(otelSpans.traceId, traceId))
      .orderBy(asc(otelSpans.startNs))
    if (spans.length !== lastCount) { lastCount = spans.length; lastChange = Date.now() }
    else if (spans.length > 0 && Date.now() - lastChange >= settleMs) break
    await sleep(pollMs)
  }
  return spans
}

/** Removes trace bookkeeping older than an hour (spans are only needed while a test runs). */
export async function pruneOldTraces() {
  const cutoff = new Date(Date.now() - 60 * 60 * 1000)
  await db.delete(otelSpans).where(lt(otelSpans.receivedAt, cutoff))
  await db.delete(otelExpectedTraces).where(lt(otelExpectedTraces.createdAt, cutoff))
}

// ── Connection-test diagnostics ─────────────────────────────────────────────
// While a connection test runs, the receiver also keeps spans whose trace ID nobody is
// waiting on (stored as "unmatched:<traceId>"). Seeing those tells the user that the
// agent exports spans but did not continue the traceparent it was sent.

const DIAG_PREFIX = "diag:"
export const UNMATCHED_PREFIX = "unmatched:"
const DIAG_WINDOW_MS = 60_000

export async function openDiagnosticWindow(): Promise<string> {
  const id = DIAG_PREFIX + randomBytes(8).toString("hex")
  await db.insert(otelExpectedTraces).values({ traceId: id })
  return id
}

export async function closeDiagnosticWindow(id: string) {
  await db.delete(otelExpectedTraces).where(eq(otelExpectedTraces.traceId, id))
}

export async function diagnosticWindowOpen(): Promise<boolean> {
  const rows = await db
    .select({ id: otelExpectedTraces.traceId })
    .from(otelExpectedTraces)
    .where(and(like(otelExpectedTraces.traceId, `${DIAG_PREFIX}%`), gte(otelExpectedTraces.createdAt, new Date(Date.now() - DIAG_WINDOW_MS))))
    .limit(1)
  return rows.length > 0
}

export async function unmatchedSpansSince(since: Date) {
  return db
    .select({ traceId: otelSpans.traceId, name: otelSpans.name })
    .from(otelSpans)
    .where(and(like(otelSpans.traceId, `${UNMATCHED_PREFIX}%`), gte(otelSpans.receivedAt, since)))
    .limit(50)
}
