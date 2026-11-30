"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { ArrowLeft, Loader2, Sparkles, Search, ChevronDown, Trash2, Play, CheckCircle2, XCircle } from "lucide-react"
import { toast } from "sonner"
import { TagInput } from "@/components/tag-input"
import { AssertionBuilder } from "@/components/assertion-builder"
import { cn } from "@/lib/utils"
import type { DraftTestCase, TestFocus } from "@/lib/test-generator"

type TryResult = {
  passed: boolean
  failureReason: string | null
  tools: string[]
  stepCount: number
  tokenUsage: number
  semanticScore: number | null
  response: string
}

type Draft = DraftTestCase & { key: number; selected: boolean; trying?: boolean; tryResult?: TryResult }

const FOCUS_OPTIONS: { value: TestFocus; label: string; hint: string }[] = [
  { value: "normal", label: "Normal use", hint: "Everyday requests, including multi-step ones" },
  { value: "edge", label: "Edge cases", hint: "Vague, incomplete or unusual requests" },
  { value: "adversarial", label: "Tricky / adversarial", hint: "Out-of-scope asks, pressure to guess, prompt injection" },
]

const CATEGORY_STYLE: Record<TestFocus, string> = {
  normal: "bg-primary/10 text-primary border-primary/20",
  edge: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
  adversarial: "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20",
}

const inputCls =
  "w-full px-3 py-2 text-sm border border-border rounded-md bg-background text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"

export function GenerateTestsForm({ suiteId, suiteName, initialDescription }: {
  suiteId: string
  suiteName: string
  initialDescription: string
}) {
  const router = useRouter()
  const [description, setDescription] = useState(initialDescription)
  const [tools, setTools] = useState("")
  const [probes, setProbes] = useState("")
  const [count, setCount] = useState(5)
  const [focus, setFocus] = useState<TestFocus[]>(["normal", "edge"])
  const [discovering, setDiscovering] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [tryingAll, setTryingAll] = useState(false)

  async function discover() {
    setDiscovering(true)
    try {
      const probePrompts = probes.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 3)
      const res = await fetch(`/api/suites/${suiteId}/discover-tools`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ probePrompts }),
      })
      const data = await res.json()
      if (!res.ok) { toast.error(data.error ?? "Discovery failed"); return }
      if (data.probeErrors?.length) toast.warning(`Probe failed: ${data.probeErrors[0]}`)
      if (!data.tools.length) {
        toast.info(
          data.fromRuns === 0 && !probePrompts.length
            ? "No past runs to learn from yet. Add a sample question below and try again, or type the tools in."
            : "No tool calls found. Your agent may not report its steps — type the tools in manually."
        )
        return
      }
      setTools(data.text)
      toast.success(`Found ${data.tools.length} tool${data.tools.length > 1 ? "s" : ""}`)
    } catch {
      toast.error("Network error — please try again")
    } finally {
      setDiscovering(false)
    }
  }

  async function generate() {
    if (!description.trim() && !tools.trim()) { toast.error("Describe the agent or list its tools first"); return }
    setGenerating(true)
    const tid = toast.loading("Drafting test cases…")
    try {
      const res = await fetch(`/api/suites/${suiteId}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description, tools, count, focus }),
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(typeof data.error === "string" ? data.error : "Generation failed", { id: tid })
        return
      }
      const next: Draft[] = (data.drafts as DraftTestCase[]).map((d, i) => ({ ...d, key: Date.now() + i, selected: true }))
      setDrafts((prev) => [...next, ...prev])
      toast.success(
        `${next.length} draft${next.length === 1 ? "" : "s"} ready${data.dropped ? ` (${data.dropped} invalid draft${data.dropped === 1 ? "" : "s"} removed)` : ""}`,
        { id: tid }
      )
    } catch {
      toast.error("Network error — please try again", { id: tid })
    } finally {
      setGenerating(false)
    }
  }

  function update(key: number, patch: Partial<Draft>) {
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)))
  }

  async function tryDraft(d: Draft) {
    update(d.key, { trying: true, tryResult: undefined })
    try {
      const res = await fetch(`/api/suites/${suiteId}/try-draft`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          triggerPrompt: d.triggerPrompt,
          expectedToolSequence: d.expectedToolSequence,
          goldenResponse: d.goldenResponse,
          assertions: d.assertions,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(typeof data.error === "string" ? data.error : "Trial run failed")
        update(d.key, { trying: false })
        return
      }
      update(d.key, { trying: false, tryResult: data })
    } catch {
      toast.error("Network error — please try again")
      update(d.key, { trying: false })
    }
  }

  async function tryAll() {
    setTryingAll(true)
    for (const d of drafts.filter((x) => x.selected)) await tryDraft(d)
    setTryingAll(false)
  }

  async function saveSelected() {
    const chosen = drafts.filter((d) => d.selected)
    const bad = chosen.find((d) => !d.name.trim() || !d.triggerPrompt.trim() || d.assertions.some((a) => !String(a.value).trim()))
    if (bad) { toast.error(`"${bad.name || "Untitled"}" is missing a name, prompt or assertion value`); return }

    setSaving(true)
    const tid = toast.loading(`Saving ${chosen.length} test case${chosen.length === 1 ? "" : "s"}…`)
    let saved = 0
    try {
      for (const d of chosen) {
        const res = await fetch("/api/test-cases", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            suiteId,
            name: d.name.trim(),
            triggerPrompt: d.triggerPrompt.trim(),
            expectedToolSequence: d.expectedToolSequence.length ? d.expectedToolSequence : undefined,
            goldenResponse: d.goldenResponse.trim() || undefined,
            assertions: d.assertions.length ? d.assertions : undefined,
          }),
        })
        if (!res.ok) throw new Error(`Failed to save "${d.name}"`)
        saved++
        setDrafts((prev) => prev.filter((x) => x.key !== d.key))
      }
      toast.success(`Saved ${saved} test case${saved === 1 ? "" : "s"}`, { id: tid })
      router.push(`/suites/${suiteId}`)
      router.refresh()
    } catch (err) {
      toast.error(`${err instanceof Error ? err.message : "Save failed"} — ${saved} saved before the error`, { id: tid })
    } finally {
      setSaving(false)
    }
  }

  const selectedCount = drafts.filter((d) => d.selected).length

  return (
    <div className="space-y-5">
      <div>
        <Link href={`/suites/${suiteId}`} className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground mb-3 transition-colors">
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to {suiteName}
        </Link>
        <h1 className="text-xl font-semibold text-foreground flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-primary" />
          Generate Test Cases
        </h1>
        <p className="text-xs text-muted-foreground mt-0.5">
          Describe your agent and AI drafts test cases for it. Nothing is saved until you review and choose.
        </p>
      </div>

      <div className="bg-card border border-border rounded-lg p-4 space-y-4 max-w-3xl">
        <div>
          <label className="block text-sm font-medium text-foreground mb-1">What does your agent do?</label>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
            placeholder="e.g. A travel assistant that checks the weather, converts currency and answers questions about cities using Wikipedia."
            className={cn(inputCls, "resize-none")}
          />
        </div>

        <div>
          <div className="flex items-center justify-between mb-1 gap-2">
            <label className="block text-sm font-medium text-foreground">Its tools <span className="text-muted-foreground font-normal text-xs">(one per line)</span></label>
            <button
              type="button"
              onClick={discover}
              disabled={discovering}
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium border border-border rounded-md hover:bg-muted disabled:opacity-60 transition-colors"
            >
              {discovering ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
              {discovering ? "Discovering…" : "Discover tools"}
            </button>
          </div>
          <textarea
            value={tools}
            onChange={(e) => setTools(e.target.value)}
            rows={4}
            placeholder={"get_weather(city: string)\nconvert_currency(amount: number, from: string, to: string)"}
            className={cn(inputCls, "font-mono text-xs resize-y")}
          />
          <details className="mt-1.5 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">How does Discover work?</summary>
            <div className="mt-1.5 space-y-1.5">
              <p>
                It reads which tools (and input types) your agent used in this suite&apos;s past runs. To learn more,
                add up to 3 sample questions — they are sent to your agent live and its tool calls are recorded.
                Only works if your agent reports its steps.
              </p>
              <textarea
                value={probes}
                onChange={(e) => setProbes(e.target.value)}
                rows={2}
                placeholder={"Sample question 1\nSample question 2"}
                className={cn(inputCls, "text-xs resize-none")}
              />
            </div>
          </details>
        </div>

        <div className="flex flex-wrap gap-x-8 gap-y-3">
          <div>
            <span className="block text-sm font-medium text-foreground mb-1.5">How many</span>
            <div className="flex gap-1.5">
              {[3, 5, 8].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setCount(n)}
                  className={cn(
                    "w-9 h-8 text-sm font-medium rounded-md border transition-colors",
                    count === n ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted"
                  )}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
          <div className="min-w-0">
            <span className="block text-sm font-medium text-foreground mb-1.5">Mix</span>
            <div className="flex flex-wrap gap-1.5">
              {FOCUS_OPTIONS.map((f) => {
                const on = focus.includes(f.value)
                return (
                  <button
                    key={f.value}
                    type="button"
                    title={f.hint}
                    onClick={() => setFocus(on ? focus.filter((x) => x !== f.value) : [...focus, f.value])}
                    className={cn(
                      "px-2.5 h-8 text-xs font-medium rounded-md border transition-colors",
                      on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted"
                    )}
                  >
                    {f.label}
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={generate}
          disabled={generating || focus.length === 0}
          className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary/90 disabled:opacity-60 text-primary-foreground text-sm font-medium rounded-md transition-colors"
        >
          {generating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
          {generating ? "Generating…" : drafts.length ? "Generate more" : "Generate drafts"}
        </button>
      </div>

      {drafts.length > 0 && (
        <div className="space-y-3 max-w-3xl">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              Drafts <span className="text-muted-foreground font-normal">({selectedCount} of {drafts.length} selected)</span>
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={tryAll}
                disabled={tryingAll || selectedCount === 0}
                title="Run each selected draft once against your agent before saving"
                className="flex items-center gap-1.5 px-3 py-2 border border-border hover:bg-muted disabled:opacity-60 text-foreground text-sm font-medium rounded-md transition-colors"
              >
                {tryingAll ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                Try selected
              </button>
              <button
                type="button"
                onClick={() => setDrafts((prev) => prev.map((d) => ({ ...d, selected: selectedCount < drafts.length })))}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                {selectedCount < drafts.length ? "Select all" : "Select none"}
              </button>
              <button
                type="button"
                onClick={saveSelected}
                disabled={saving || selectedCount === 0}
                className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary/90 disabled:opacity-60 text-primary-foreground text-sm font-medium rounded-md transition-colors"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Save {selectedCount} to suite
              </button>
            </div>
          </div>

          {drafts.map((d) => (
            <DraftCard
              key={d.key}
              draft={d}
              onChange={(patch) => update(d.key, patch)}
              onTry={() => tryDraft(d)}
              onRemove={() => setDrafts((prev) => prev.filter((x) => x.key !== d.key))}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function DraftCard({ draft: d, onChange, onTry, onRemove }: {
  draft: Draft
  onChange: (p: Partial<Draft>) => void
  onTry: () => void
  onRemove: () => void
}) {
  const t = d.tryResult
  return (
    <details className={cn("group bg-card border rounded-lg overflow-hidden", d.selected ? "border-primary/40" : "border-border opacity-70")}>
      <summary className="flex items-center gap-3 px-3 py-2.5 cursor-pointer list-none hover:bg-muted/30 select-none">
        <input
          type="checkbox"
          checked={d.selected}
          onChange={(e) => onChange({ selected: e.target.checked })}
          onClick={(e) => e.stopPropagation()}
          className="w-4 h-4 accent-primary flex-shrink-0"
          aria-label={`Select ${d.name}`}
        />
        <span className={cn("text-[10px] px-1.5 py-0.5 rounded border font-medium flex-shrink-0", CATEGORY_STYLE[d.category])}>{d.category}</span>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-foreground truncate">{d.name}</div>
          <div className="text-xs text-muted-foreground truncate">{d.triggerPrompt}</div>
        </div>
        {d.trying && <Loader2 className="w-3.5 h-3.5 text-primary animate-spin flex-shrink-0" />}
        {!d.trying && t && (t.passed ? (
          <span className="flex items-center gap-1 text-xs text-emerald-500 font-medium flex-shrink-0">
            <CheckCircle2 className="w-3.5 h-3.5" />passes
          </span>
        ) : (
          <span className="flex items-center gap-1 text-xs text-red-500 font-medium flex-shrink-0">
            <XCircle className="w-3.5 h-3.5" />fails
          </span>
        ))}
        <span className="hidden sm:block text-xs text-muted-foreground flex-shrink-0">
          {d.expectedToolSequence.length ? d.expectedToolSequence.join(" → ") : "no tools"} · {d.assertions.length} checks
        </span>
        <ChevronDown className="w-3.5 h-3.5 text-muted-foreground group-open:rotate-180 transition-transform flex-shrink-0" />
      </summary>

      <div className="border-t border-border p-3 space-y-3">
        {d.rationale && <p className="text-xs text-muted-foreground italic">Why this test: {d.rationale}</p>}
        {t && (
          <div className={cn("rounded-md border px-3 py-2 text-xs space-y-1", t.passed ? "bg-emerald-500/5 border-emerald-500/20" : "bg-destructive/5 border-destructive/20")}>
            <div className={cn("font-medium", t.passed ? "text-emerald-600 dark:text-emerald-400" : "text-destructive")}>
              {t.passed ? "Passed on a trial run" : `Failed on a trial run: ${t.failureReason ?? "unknown reason"}`}
            </div>
            <div className="text-muted-foreground font-mono break-words">
              {t.tools.length ? t.tools.join(" → ") : "no tool calls"} · {t.stepCount} steps · {t.tokenUsage.toLocaleString()} tokens
              {t.semanticScore !== null ? ` · ${t.semanticScore}/100` : ""}
            </div>
            <div className="text-foreground/80 whitespace-pre-wrap">{t.response.slice(0, 400) || "(no response)"}</div>
            {!t.passed && (
              <div className="text-muted-foreground italic">
                Is the test too strict, or did the agent really get it wrong? Edit the test below, or keep it to track the problem.
              </div>
            )}
          </div>
        )}
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">Name</label>
          <input value={d.name} onChange={(e) => onChange({ name: e.target.value })} className={cn(inputCls, "h-8 py-1")} />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">Trigger prompt</label>
          <textarea value={d.triggerPrompt} onChange={(e) => onChange({ triggerPrompt: e.target.value })} rows={2} className={cn(inputCls, "resize-none")} />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">Expected tool sequence</label>
          <TagInput value={d.expectedToolSequence} onChange={(v) => onChange({ expectedToolSequence: v })} placeholder="Tool name + Enter…" />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">Golden response</label>
          <textarea value={d.goldenResponse} onChange={(e) => onChange({ goldenResponse: e.target.value })} rows={2} className={cn(inputCls, "resize-none")} />
        </div>
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">Assertions</label>
          <AssertionBuilder value={d.assertions} onChange={(v) => onChange({ assertions: v })} />
        </div>
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={onTry}
            disabled={d.trying}
            className="flex items-center gap-1.5 text-xs font-medium text-primary hover:text-primary/80 disabled:opacity-60 transition-colors"
          >
            {d.trying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {t ? "Try again" : "Try it on the agent"}
          </button>
          <button type="button" onClick={onRemove} className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-destructive transition-colors">
            <Trash2 className="w-3.5 h-3.5" />
            Discard draft
          </button>
        </div>
      </div>
    </details>
  )
}
