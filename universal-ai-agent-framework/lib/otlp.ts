/**
 * Minimal OTLP trace decoding (JSON and protobuf) — just the fields AgentTest needs.
 * Protobuf is decoded by hand to avoid shipping the full OTLP proto definitions.
 *
 * Message layout (opentelemetry/proto/collector/trace/v1):
 *   ExportTraceServiceRequest { 1: repeated ResourceSpans }
 *   ResourceSpans { 2: repeated ScopeSpans }
 *   ScopeSpans    { 2: repeated Span }
 *   Span { 1: trace_id, 2: span_id, 4: parent_span_id, 5: name,
 *          7: start_time_unix_nano (fixed64), 8: end_time_unix_nano (fixed64), 9: repeated KeyValue }
 *   KeyValue { 1: key, 2: AnyValue }
 *   AnyValue { 1: string, 2: bool, 3: int64, 4: double, 5: ArrayValue{1: repeated AnyValue},
 *              6: KeyValueList{1: repeated KeyValue}, 7: bytes }
 */

export type OtlpSpan = {
  traceId: string // 32 hex chars
  spanId: string // 16 hex chars
  parentSpanId: string | null
  name: string
  startNs: string
  endNs: string
  attributes: Record<string, unknown>
}

// ── protobuf wire decoding ──────────────────────────────────────────────────

class Reader {
  pos = 0
  constructor(private buf: Uint8Array, private end = buf.length) {}

  done() { return this.pos >= this.end }

  varint(): bigint {
    let result = BigInt(0)
    let shift = BigInt(0)
    for (;;) {
      if (this.pos >= this.end) throw new Error("Truncated varint")
      const b = this.buf[this.pos++]
      result |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return result
      shift += BigInt(7)
      if (shift > BigInt(70)) throw new Error("Varint too long")
    }
  }

  fixed64(): Uint8Array {
    if (this.pos + 8 > this.end) throw new Error("Truncated fixed64")
    const out = this.buf.subarray(this.pos, this.pos + 8)
    this.pos += 8
    return out
  }

  bytes(): Uint8Array {
    const len = Number(this.varint())
    if (this.pos + len > this.end) throw new Error("Truncated field")
    const out = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return out
  }

  skip(wireType: number) {
    switch (wireType) {
      case 0: this.varint(); break
      case 1: this.pos += 8; break
      case 2: this.bytes(); break
      case 5: this.pos += 4; break
      default: throw new Error(`Unsupported wire type ${wireType}`)
    }
  }

  /** Iterates fields: calls fn(fieldNumber, wireType) which must consume or skip the value. */
  fields(fn: (field: number, wireType: number) => boolean | void) {
    while (!this.done()) {
      const tag = Number(this.varint())
      const field = tag >>> 3
      const wire = tag & 7
      if (fn(field, wire) !== true) continue
      this.skip(wire)
    }
  }
}

const utf8 = new TextDecoder()
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")
const u64 = (b: Uint8Array) => Buffer.from(b).readBigUInt64LE(0).toString()
const f64 = (b: Uint8Array) => Buffer.from(b).readDoubleLE(0)

function toSafeNumber(v: bigint): number | string {
  const signed = BigInt.asIntN(64, v)
  return signed <= BigInt(Number.MAX_SAFE_INTEGER) && signed >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(signed) : signed.toString()
}

function decodeAnyValue(buf: Uint8Array): unknown {
  const r = new Reader(buf)
  let value: unknown = null
  r.fields((field, wire) => {
    if (field === 1 && wire === 2) value = utf8.decode(r.bytes())
    else if (field === 2 && wire === 0) value = r.varint() !== BigInt(0)
    else if (field === 3 && wire === 0) value = toSafeNumber(r.varint())
    else if (field === 4 && wire === 1) value = f64(r.fixed64())
    else if (field === 5 && wire === 2) {
      const arr: unknown[] = []
      const ar = new Reader(r.bytes())
      ar.fields((f, w) => { if (f === 1 && w === 2) arr.push(decodeAnyValue(ar.bytes())); else return true })
      value = arr
    } else if (field === 6 && wire === 2) {
      const obj: Record<string, unknown> = {}
      const kr = new Reader(r.bytes())
      kr.fields((f, w) => {
        if (f === 1 && w === 2) { const [k, v] = decodeKeyValue(kr.bytes()); obj[k] = v } else return true
      })
      value = obj
    } else if (field === 7 && wire === 2) value = Buffer.from(r.bytes()).toString("base64")
    else return true
  })
  return value
}

function decodeKeyValue(buf: Uint8Array): [string, unknown] {
  const r = new Reader(buf)
  let key = ""
  let value: unknown = null
  r.fields((field, wire) => {
    if (field === 1 && wire === 2) key = utf8.decode(r.bytes())
    else if (field === 2 && wire === 2) value = decodeAnyValue(r.bytes())
    else return true
  })
  return [key, value]
}

function decodeSpan(buf: Uint8Array): OtlpSpan {
  const r = new Reader(buf)
  const span: OtlpSpan = { traceId: "", spanId: "", parentSpanId: null, name: "", startNs: "0", endNs: "0", attributes: {} }
  r.fields((field, wire) => {
    if (field === 1 && wire === 2) span.traceId = hex(r.bytes())
    else if (field === 2 && wire === 2) span.spanId = hex(r.bytes())
    else if (field === 4 && wire === 2) { const p = hex(r.bytes()); span.parentSpanId = p || null }
    else if (field === 5 && wire === 2) span.name = utf8.decode(r.bytes())
    else if (field === 7 && wire === 1) span.startNs = u64(r.fixed64())
    else if (field === 8 && wire === 1) span.endNs = u64(r.fixed64())
    else if (field === 9 && wire === 2) { const [k, v] = decodeKeyValue(r.bytes()); span.attributes[k] = v }
    else return true
  })
  return span
}

/** Decodes a protobuf ExportTraceServiceRequest. */
export function decodeOtlpProtobuf(buf: Uint8Array): OtlpSpan[] {
  const spans: OtlpSpan[] = []
  const req = new Reader(buf)
  req.fields((f1, w1) => {
    if (f1 !== 1 || w1 !== 2) return true
    const rs = new Reader(req.bytes())
    rs.fields((f2, w2) => {
      if (f2 !== 2 || w2 !== 2) return true
      const ss = new Reader(rs.bytes())
      ss.fields((f3, w3) => {
        if (f3 !== 2 || w3 !== 2) return true
        spans.push(decodeSpan(ss.bytes()))
      })
    })
  })
  return spans
}

// ── JSON decoding (OTLP/HTTP JSON: ids are hex strings, int64s are strings) ──

type JsonAnyValue = {
  stringValue?: string; boolValue?: boolean; intValue?: string | number; doubleValue?: number
  arrayValue?: { values?: JsonAnyValue[] }; kvlistValue?: { values?: { key: string; value?: JsonAnyValue }[] }; bytesValue?: string
}

function jsonValue(v: JsonAnyValue | undefined): unknown {
  if (!v) return null
  if (v.stringValue !== undefined) return v.stringValue
  if (v.boolValue !== undefined) return v.boolValue
  if (v.intValue !== undefined) {
    const n = Number(v.intValue)
    return Number.isSafeInteger(n) ? n : String(v.intValue)
  }
  if (v.doubleValue !== undefined) return v.doubleValue
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(jsonValue)
  if (v.kvlistValue) return Object.fromEntries((v.kvlistValue.values ?? []).map((kv) => [kv.key, jsonValue(kv.value)]))
  if (v.bytesValue !== undefined) return v.bytesValue
  return null
}

/** Base64 ids are also accepted, since some JSON exporters send them that way. */
function normId(id: unknown, hexLen: number): string {
  if (typeof id !== "string" || !id) return ""
  if (new RegExp(`^[0-9a-fA-F]{${hexLen}}$`).test(id)) return id.toLowerCase()
  try { return Buffer.from(id, "base64").toString("hex") } catch { return "" }
}

export function decodeOtlpJson(body: unknown): OtlpSpan[] {
  const spans: OtlpSpan[] = []
  const req = body as { resourceSpans?: { scopeSpans?: { spans?: Record<string, unknown>[] }[] }[] }
  for (const rs of req?.resourceSpans ?? []) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        spans.push({
          traceId: normId(s.traceId, 32),
          spanId: normId(s.spanId, 16),
          parentSpanId: normId(s.parentSpanId, 16) || null,
          name: String(s.name ?? ""),
          startNs: String(s.startTimeUnixNano ?? "0"),
          endNs: String(s.endTimeUnixNano ?? "0"),
          attributes: Object.fromEntries(
            ((s.attributes as { key: string; value?: JsonAnyValue }[]) ?? []).map((kv) => [kv.key, jsonValue(kv.value)])
          ),
        })
      }
    }
  }
  return spans
}
