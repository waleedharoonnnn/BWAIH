import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Context } from "@opentelemetry/api"
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto"

/**
 * OpenTelemetry instrumentation for the built-in demo agent, using the official OTel SDK and
 * OTLP/protobuf exporter — exactly what a real agent would run. Spans follow the OpenTelemetry
 * GenAI semantic conventions (invoke_agent → chat / execute_tool).
 */

const providers = new Map<string, TracerProvider>()

function providerFor(endpoint: string): TracerProvider {
  let p = providers.get(endpoint)
  if (!p) {
    p = new TracerProvider({
      spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: endpoint }) })],
    })
    providers.set(endpoint, p)
  }
  return p
}

/** Continues the caller's trace from a W3C `traceparent` header, if present. */
function parentContext(traceparent: string | null): Context {
  const m = traceparent?.trim().match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/)
  if (!m) return ROOT_CONTEXT
  return trace.setSpanContext(ROOT_CONTEXT, { traceId: m[1], spanId: m[2], traceFlags: parseInt(m[3], 16), isRemote: true })
}

type Usage = { usage?: { prompt_tokens?: number | null; completion_tokens?: number | null } | null }

export function createAgentTelemetry(opts: { traceparent: string | null; endpoint: string; model: string; agentName: string }) {
  const provider = providerFor(opts.endpoint)
  const tracer = provider.getTracer("agenttest-demo-agent", "1.0.0")
  const parent = parentContext(opts.traceparent)
  const root = tracer.startSpan(
    `invoke_agent ${opts.agentName}`,
    { kind: SpanKind.SERVER, attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": opts.agentName } },
    parent
  )
  const ctx = trace.setSpan(parent, root)

  return {
    async chat<T extends Usage>(call: () => Promise<T>): Promise<T> {
      const span = tracer.startSpan(
        `chat ${opts.model}`,
        { kind: SpanKind.CLIENT, attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": opts.model, "gen_ai.provider.name": "groq" } },
        ctx
      )
      try {
        const res = await call()
        span.setAttributes({
          "gen_ai.usage.input_tokens": res.usage?.prompt_tokens ?? 0,
          "gen_ai.usage.output_tokens": res.usage?.completion_tokens ?? 0,
        })
        return res
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) })
        throw err
      } finally {
        span.end()
      }
    },

    async tool(name: string, args: Record<string, unknown>, run: () => Promise<string>): Promise<string> {
      const span = tracer.startSpan(
        `execute_tool ${name}`,
        {
          kind: SpanKind.INTERNAL,
          attributes: {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": name,
            "gen_ai.tool.call.arguments": JSON.stringify(args),
          },
        },
        ctx
      )
      try {
        const result = await run()
        span.setAttribute("gen_ai.tool.call.result", result.slice(0, 10_000))
        return result
      } finally {
        span.end()
      }
    },

    /** Ends the agent span and sends everything before the serverless function returns. */
    async end() {
      root.end()
      await provider.forceFlush()
    },
  }
}
