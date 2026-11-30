import { NextRequest } from "next/server"
import { gunzipSync, inflateSync } from "node:zlib"
import { inArray } from "drizzle-orm"
import { db } from "@/lib/db"
import { otelExpectedTraces, otelSpans } from "@/lib/db/schema"
import { decodeOtlpJson, decodeOtlpProtobuf, type OtlpSpan } from "@/lib/otlp"
import { UNMATCHED_PREFIX, diagnosticWindowOpen, pruneOldTraces } from "@/lib/otel-trace"

export const runtime = "nodejs"

const MAX_BODY_BYTES = 5 * 1024 * 1024
const MAX_ATTR_CHARS = 20_000

/**
 * OTLP/HTTP trace receiver (POST /api/otel/v1/traces), protobuf or JSON, optionally gzipped.
 * Point an agent's exporter here, e.g. OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://<app>/api/otel/v1/traces
 * Only spans belonging to a trace a test run is waiting on are stored; everything else is
 * acknowledged and dropped.
 */
export async function POST(req: NextRequest) {
  const isProto = (req.headers.get("content-type") ?? "").includes("protobuf")
  let spans: OtlpSpan[]
  try {
    let body: Buffer = Buffer.from(await req.arrayBuffer())
    if (body.length > MAX_BODY_BYTES) return otlpError(isProto, 413, "Payload too large")
    const encoding = req.headers.get("content-encoding")
    if (encoding === "gzip") body = gunzipSync(body)
    else if (encoding === "deflate") body = inflateSync(body)
    spans = isProto ? decodeOtlpProtobuf(body) : decodeOtlpJson(JSON.parse(body.toString("utf8")))
  } catch (err) {
    return otlpError(isProto, 400, `Could not decode OTLP payload: ${err instanceof Error ? err.message : String(err)}`)
  }

  const receivedAt = new Date()
  try {
    const traceIds = [...new Set(spans.map((s) => s.traceId).filter(Boolean))]
    if (traceIds.length > 0) {
      const expected = await db
        .select({ traceId: otelExpectedTraces.traceId })
        .from(otelExpectedTraces)
        .where(inArray(otelExpectedTraces.traceId, traceIds))
      const wanted = new Set(expected.map((e) => e.traceId))
      let keep = spans.filter((s) => wanted.has(s.traceId) && s.spanId)
      // During a connection test, keep a sample of unmatched spans so the tester can report
      // "spans arrived, but for a different trace" (traceparent not propagated).
      const unmatched = spans.filter((s) => !wanted.has(s.traceId) && s.spanId)
      if (unmatched.length > 0 && (await diagnosticWindowOpen())) {
        keep = [...keep, ...unmatched.slice(0, 50).map((s) => ({ ...s, traceId: UNMATCHED_PREFIX + s.traceId }))]
      }
      if (keep.length > 0) {
        await db.insert(otelSpans).values(
          keep.map((s) => ({
            traceId: s.traceId,
            spanId: s.spanId,
            parentSpanId: s.parentSpanId,
            name: s.name.slice(0, 500),
            startNs: s.startNs,
            endNs: s.endNs,
            attributes: trimAttributes(s.attributes),
            receivedAt, // app clock, so arrival can be compared with when the agent replied
          }))
        )
      }
    }
    // Cheap housekeeping on ~5% of requests.
    if (Math.random() < 0.05) pruneOldTraces().catch(() => {})
  } catch (err) {
    console.error("POST /api/otel/v1/traces:", err)
    return otlpError(isProto, 500, "Failed to store spans")
  }

  // An empty ExportTraceServiceResponse means full success.
  return isProto
    ? new Response(new Uint8Array(0), { status: 200, headers: { "Content-Type": "application/x-protobuf" } })
    : Response.json({}, { status: 200 })
}

function trimAttributes(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(attrs)) {
    out[k] = typeof v === "string" && v.length > MAX_ATTR_CHARS ? `${v.slice(0, MAX_ATTR_CHARS)}…` : v
  }
  return out
}

function otlpError(isProto: boolean, status: number, message: string) {
  // OTLP clients treat 400/413 as non-retryable; the body is informational.
  return isProto
    ? new Response(message, { status, headers: { "Content-Type": "text/plain" } })
    : Response.json({ error: message }, { status })
}
