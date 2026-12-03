"use client"

import { useState } from "react"
import { Loader2, PlugZap, CheckCircle2, XCircle, AlertTriangle, Info } from "lucide-react"
import { cn } from "@/lib/utils"

type Check = { status: "pass" | "warn" | "fail" | "info"; label: string; detail?: string }
type Result = { ok: boolean; checks: Check[]; prompt: string; response?: string; tools?: string[] }

const ICON = {
  pass: <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 flex-shrink-0 mt-0.5" />,
  warn: <AlertTriangle className="w-3.5 h-3.5 text-amber-500 flex-shrink-0 mt-0.5" />,
  fail: <XCircle className="w-3.5 h-3.5 text-red-500 flex-shrink-0 mt-0.5" />,
  info: <Info className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0 mt-0.5" />,
}

export function ConnectionTester({ config }: {
  config: { agentUrl: string; agentAuthKey?: string; traceMode: string; suiteId?: string }
}) {
  const [loading, setLoading] = useState(false)
  const [prompt, setPrompt] = useState("")
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function run() {
    setLoading(true)
    setResult(null)
    setError(null)
    try {
      const res = await fetch("/api/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...config, agentAuthKey: config.agentAuthKey || undefined, prompt: prompt || undefined }),
      })
      const data = await res.json()
      if (!res.ok) setError(typeof data.error === "string" ? data.error : "Connection test failed")
      else setResult(data)
    } catch {
      setError("Network error — please try again")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="rounded-md border border-border p-3 space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={run}
          disabled={loading || !config.agentUrl.trim()}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-border rounded-md hover:bg-muted disabled:opacity-60 transition-colors"
        >
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5 text-muted-foreground" />}
          {loading ? "Testing…" : "Test connection"}
        </button>
        <input
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Optional test question (use one that needs a tool)"
          className="flex-1 min-w-[200px] h-8 px-2.5 text-xs border border-border rounded-md bg-background text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        />
      </div>
      <p className="text-[11px] text-muted-foreground">
        Sends one question to the agent with the settings above (nothing is saved) and checks it can be tested
        {config.traceMode === "otel" ? ", including whether its OpenTelemetry spans arrive and match." : "."}
        {loading && config.traceMode === "otel" ? " Waiting up to ~10s for spans…" : ""}
      </p>

      {error && <div className="text-xs text-destructive">{error}</div>}

      {result && (
        <div className="space-y-2">
          <div className={cn("text-xs font-semibold", result.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive")}>
            {result.ok ? "Ready to test" : "Not ready yet — fix the item marked ✗"}
          </div>
          <ul className="space-y-1.5">
            {result.checks.map((c, i) => (
              <li key={i} className="flex items-start gap-2 text-xs">
                {ICON[c.status]}
                <div className="min-w-0">
                  <div className="font-medium text-foreground">{c.label}</div>
                  {c.detail && <div className="text-muted-foreground break-words">{c.detail}</div>}
                </div>
              </li>
            ))}
          </ul>
          {result.response && (
            <div className="text-xs">
              <div className="text-muted-foreground mb-0.5">Asked: “{result.prompt}”</div>
              <div className="bg-muted/40 border border-border rounded-md p-2 text-foreground whitespace-pre-wrap break-words">{result.response}</div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
