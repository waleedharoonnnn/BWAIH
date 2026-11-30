"use client"

import { useSyncExternalStore } from "react"
import { cn } from "@/lib/utils"

const noopSubscribe = () => () => {}

const OPTIONS = [
  {
    value: "response",
    label: "From the agent's reply",
    hint: "The agent includes its tool calls in its JSON response (AgentTest, OpenAI, Anthropic or LangChain format).",
  },
  {
    value: "otel",
    label: "OpenTelemetry",
    hint: "The agent replies with just its answer and reports tool calls as OpenTelemetry spans. Works with most agent frameworks.",
  },
] as const

export function TraceSourceField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const origin = useSyncExternalStore(noopSubscribe, () => window.location.origin, () => "https://<this-app>")

  return (
    <div>
      <label className="block text-sm font-medium text-foreground mb-1.5">Where do tool calls come from?</label>
      <div className="grid sm:grid-cols-2 gap-1.5">
        {OPTIONS.map((o) => (
          <button
            key={o.value}
            type="button"
            onClick={() => onChange(o.value)}
            className={cn(
              "text-left px-3 py-2 rounded-md border transition-colors",
              value === o.value ? "border-primary/50 bg-primary/5 ring-1 ring-primary/30" : "border-border hover:bg-muted/40"
            )}
          >
            <div className={cn("text-sm font-medium", value === o.value ? "text-primary" : "text-foreground")}>{o.label}</div>
            <div className="text-xs text-muted-foreground mt-0.5">{o.hint}</div>
          </button>
        ))}
      </div>
      {value === "otel" && (
        <div className="mt-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground space-y-1.5">
          <p className="text-foreground font-medium">Point your agent&apos;s OpenTelemetry exporter here:</p>
          <pre className="font-mono text-[11px] bg-background border border-border rounded p-2 overflow-x-auto text-foreground">
{`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${origin}/api/otel/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf   # or http/json`}
          </pre>
          <p>
            Each test request carries a <code className="font-mono">traceparent</code> header. Your agent must continue that
            trace (OpenTelemetry HTTP server instrumentation does this automatically) and flush spans before replying.
            Supported span styles: OpenTelemetry GenAI, OpenInference, OpenLLMetry, Vercel AI SDK, LangSmith.
          </p>
        </div>
      )}
    </div>
  )
}
