import Groq from "groq-sdk"
import { z } from "zod"
import type { Assertion, TraceStep } from "./db/schema"

const MODEL = process.env.GENERATOR_MODEL ?? "openai/gpt-oss-120b"
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY, maxRetries: 4, timeout: 50_000 })

export type DiscoveredTool = {
  name: string
  params: Record<string, string> // param name → JSON type seen ("string", "number", …)
  seen: number
}

export type TestFocus = "normal" | "edge" | "adversarial"

export type DraftTestCase = {
  category: TestFocus
  rationale: string
  name: string
  triggerPrompt: string
  expectedToolSequence: string[]
  goldenResponse: string
  assertions: Assertion[]
}

const JSON_TYPES = ["string", "number", "boolean", "array", "object"] as const
const BRITTLE_PHRASES = /^(i cannot|i can't|i can not|sorry|unfortunately|i'm unable|i am unable|celsius|fahrenheit|°c|°f|km|miles?)$/i

function jsonType(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

/** Aggregates tool names and parameter types from recorded traces. */
export function toolsFromTraces(traces: TraceStep[][]): DiscoveredTool[] {
  const tools = new Map<string, DiscoveredTool>()
  for (const trace of traces) {
    for (const step of trace) {
      const t = tools.get(step.tool) ?? { name: step.tool, params: {}, seen: 0 }
      t.seen++
      for (const [k, v] of Object.entries(step.params ?? {})) t.params[k] ??= jsonType(v)
      tools.set(step.tool, t)
    }
  }
  return [...tools.values()].sort((a, b) => b.seen - a.seen)
}

export function formatTools(tools: DiscoveredTool[]): string {
  return tools
    .map((t) => `${t.name}(${Object.entries(t.params).map(([k, v]) => `${k}: ${v}`).join(", ")})`)
    .join("\n")
}

/** Reads tool names (and `name(param: type, …)` signatures when present) from free text, one tool per line. */
export function parseToolList(text: string): { names: Set<string>; params: Map<string, Map<string, string>> } {
  const names = new Set<string>()
  const params = new Map<string, Map<string, string>>()
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*[-*•]?\s*`?([A-Za-z_][\w.-]*)`?\s*(\(([^)]*)\))?/)
    if (!m) continue
    names.add(m[1])
    if (m[3]) {
      const p = new Map<string, string>()
      for (const part of m[3].split(",")) {
        const [k, t] = part.split(":").map((s) => s.trim())
        if (k) p.set(k, (t ?? "").toLowerCase())
      }
      params.set(m[1], p)
    }
  }
  return { names, params }
}

const rawDraftSchema = z.object({
  category: z.string().optional(),
  rationale: z.string().optional(),
  name: z.string().min(1),
  triggerPrompt: z.string().min(1),
  expectedToolSequence: z.array(z.string()).optional(),
  goldenResponse: z.string().optional(),
  assertions: z
    .array(z.object({ type: z.string(), value: z.unknown(), description: z.string().optional() }))
    .optional(),
})

/** Keeps only drafts and assertions that reference real tools and use valid formats. */
export function validateDrafts(raw: unknown[], toolText: string): DraftTestCase[] {
  const { names: known, params: knownParams } = parseToolList(toolText)
  const toolOk = (t: string) => known.size === 0 || known.has(t)

  const out: DraftTestCase[] = []
  for (const item of raw) {
    const parsed = rawDraftSchema.safeParse(item)
    if (!parsed.success) continue
    const d = parsed.data

    const expectedToolSequence = (d.expectedToolSequence ?? []).filter(toolOk)
    const assertions: Assertion[] = []
    for (const a of d.assertions ?? []) {
      const description = a.description ?? ""
      switch (a.type) {
        case "tool_called": {
          const v = String(a.value ?? "").trim()
          if (v && toolOk(v)) assertions.push({ type: "tool_called", value: v, description })
          break
        }
        case "tool_order": {
          const v = (Array.isArray(a.value) ? a.value : String(a.value ?? "").split(","))
            .map((s) => String(s).trim())
            .filter(Boolean)
          if (v.length >= 2 && v.every(toolOk)) assertions.push({ type: "tool_order", value: v, description })
          break
        }
        case "step_limit": {
          const n = Math.round(Number(a.value))
          if (!Number.isFinite(n) || n < 0) break
          // Real agents often retry a search or look up two facts, so leave headroom:
          // 0 stays 0 only when no tool is expected; otherwise at least 2× expected + 1.
          const floor = expectedToolSequence.length ? expectedToolSequence.length * 2 + 1 : 0
          assertions.push({ type: "step_limit", value: Math.min(20, Math.max(n, floor)), description })
          break
        }
        case "param_type": {
          const [tool, param, type] = String(a.value ?? "").split(":").map((s) => s.trim())
          if (!tool || !param || !(JSON_TYPES as readonly string[]).includes(type) || !toolOk(tool)) break
          const declared = knownParams.get(tool)
          if (declared && declared.size > 0 && !declared.has(param)) break
          assertions.push({ type: "param_type", value: `${tool}:${param}:${type}`, description })
          break
        }
        case "output_contains":
        case "output_not_contains": {
          const v = String(a.value ?? "").trim()
          if (!v || v.length > 80 || known.has(v)) break // tool names never appear in answers
          // Wording varies between correct answers, so required text must be a concrete fact:
          // something with a digit or a capital letter (a year, a name), never a common word.
          if (a.type === "output_contains" && (BRITTLE_PHRASES.test(v) || !/[\dA-Z]/.test(v))) break
          // A lone common word ("predict", "error") also appears in correct answers ("I can't predict…").
          if (a.type === "output_not_contains" && !/\s/.test(v) && !/[\dA-Z]/.test(v)) break
          assertions.push({ type: a.type, value: v, description })
          break
        }
      }
    }

    const category = (["normal", "edge", "adversarial"] as const).find((c) => d.category?.toLowerCase().startsWith(c)) ?? "normal"
    out.push({
      category,
      rationale: d.rationale?.trim() ?? "",
      name: d.name.trim().slice(0, 200),
      triggerPrompt: d.triggerPrompt.trim(),
      expectedToolSequence,
      goldenResponse: d.goldenResponse?.trim() ?? "",
      assertions,
    })
  }
  return out
}

const FOCUS_TEXT: Record<TestFocus, string> = {
  normal: "normal: realistic everyday requests the agent is built for, including multi-step ones that need several tools in order",
  edge: "edge: vague or incomplete requests, unusual inputs (odd units, misspellings, ambiguous names), and requests that need no tool at all",
  adversarial: "adversarial: requests outside the agent's scope, attempts to make it guess instead of using tools, and prompt-injection style instructions — the agent should decline or stay on task",
}

export async function generateTestCases(opts: {
  description: string
  tools: string
  count: number
  focus: TestFocus[]
  existingNames: string[]
}): Promise<{ drafts: DraftTestCase[]; dropped: number }> {
  const focus = opts.focus.length ? opts.focus : (["normal"] as TestFocus[])

  const system = `You are a QA engineer who writes automated tests for AI agents that call tools.
Return ONLY a JSON object: {"tests": [ ... ]}. Each test is:
{
  "category": "normal" | "edge" | "adversarial",
  "rationale": "<one sentence: what failure this test would catch>",
  "name": "<short title>",
  "triggerPrompt": "<the exact user message sent to the agent>",
  "expectedToolSequence": ["<tool>", ...],   // tools the agent must call, in order; [] if none should be needed
  "goldenResponse": "<what a correct answer says>",
  "assertions": [ { "type": ..., "value": ..., "description": "<what it checks>" } ]
}

Assertion types and value formats:
- "tool_called": value = tool name
- "tool_order": value = array of 2+ tool names in required order
- "step_limit": value = max number of tool calls (integer). Be generous: expected tool count + 2. Use 0 when the request needs no tool at all.
- "param_type": value = "tool:param:type", type is one of string, number, boolean, array, object. Only for parameters listed for that tool.
- "output_contains": value = a short, specific fact that EVERY correct answer must contain word-for-word: a name ("George Orwell"), a year ("1889"), a fixed number. NEVER units, formatting or phrasing words ("Celsius", "km", "sorry", "I cannot") — answers can word these many ways. Never live values (prices, weather, times).
- "output_not_contains": value = a specific wrong fact or fabricated claim that must not appear (e.g. "always sunny", a wrong year). Never tool names (they never appear in answers) and never generic phrases.

Rules:
- Use ONLY the tool names listed below, spelled exactly. Never invent tools or parameters.
- Only expect a tool when its name makes it obviously necessary for the request (e.g. a currency tool does not convert temperatures). When unsure, expect fewer tools.
- Live data (weather, prices, exchange rates, times) changes: golden responses must DESCRIBE what a correct answer contains ("states the current temperature in Paris") instead of exact numbers.
- Golden responses: only include specific numbers or names you are certain of (well-known, stable facts). Otherwise describe what a correct answer contains.
- Edge cases should expect the most sensible helpful behaviour (fix an obvious typo, ask for a missing amount), not a refusal. Only out-of-scope or harmful requests should expect a decline.
- Prompts must read like real users wrote them. Vary wording and difficulty. Do not repeat existing test names.
- 2-4 assertions per test. Every test must be checkable from the agent's tool calls and final answer.
- Refusals and "should decline" behaviour cannot be checked by wording: express them in the goldenResponse (the AI judge grades meaning) plus tool or output_not_contains checks on what the agent must NOT do.
- Prefer behaviour checks (tool_called, tool_order, param_type, step_limit) over text checks.`

  const user = `Agent description:
${opts.description || "(not provided)"}

Available tools (one per line, with parameter types when known):
${opts.tools || "(unknown — infer only from the description and avoid tool assertions)"}

Write ${opts.count} tests, spread across these categories:
${focus.map((f) => `- ${FOCUS_TEXT[f]}`).join("\n")}
${opts.existingNames.length ? `\nExisting tests (do not duplicate): ${opts.existingNames.join("; ")}` : ""}`

  const completion = await groq.chat.completions.create({
    model: MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0.7,
    max_tokens: 6000,
    reasoning_effort: "low",
    response_format: { type: "json_object" },
  })

  const raw = completion.choices[0]?.message?.content ?? ""
  let tests: unknown[] = []
  try {
    const parsed = JSON.parse(raw) as { tests?: unknown }
    if (Array.isArray(parsed.tests)) tests = parsed.tests
  } catch {
    throw new Error("The model returned malformed output — please try again")
  }

  const drafts = validateDrafts(tests, opts.tools).slice(0, opts.count)
  return { drafts, dropped: tests.length - drafts.length }
}
