import { NextRequest } from "next/server"
import Groq from "groq-sdk"
import type { ChatCompletionMessageParam, ChatCompletionTool } from "groq-sdk/resources/chat/completions"
import type { TraceStep } from "@/lib/db/schema"
import { createAgentTelemetry } from "@/lib/agent-telemetry"

export const runtime = "nodejs"
export const maxDuration = 120

/**
 * A real LLM agent: Groq-hosted model + a tool-calling loop over live public APIs.
 * Contract: POST { prompt } → { response, trace, token_usage, step_count }
 * Protect it in production by setting AGENT_API_KEY (callers then send `Authorization: Bearer <key>`).
 *
 * `?version=v2` serves the SAME model with a "cleaned up" config: terser tool descriptions,
 * a shorter system prompt and `amount` retyped as a string. It exists to demo how small
 * prompt/tool-description edits silently change agent behaviour — compare runs of v1 vs v2.
 *
 * `?trace=otel` makes the agent behave like most production agents: it replies with text only
 * and reports its tool calls as OpenTelemetry spans (official SDK, OTLP/protobuf) to
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, defaulting to this app's /api/otel/v1/traces.
 */

const MODEL = process.env.AGENT_MODEL ?? "openai/gpt-oss-120b"
const MAX_TURNS = 6
const USER_AGENT = "AgentTest-DemoAgent/1.0"

// maxRetries: the SDK waits out Groq 429s (honouring retry-after) instead of failing the test.
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY, maxRetries: 5, timeout: 40_000 })

const TOOLS_V1: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "search_wikipedia",
      description: "Search Wikipedia and return summaries of the top matching articles. Use for factual questions about people, places, events, science, etc.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Search terms" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get the current weather for a city.",
      parameters: {
        type: "object",
        properties: { city: { type: "string", description: "City name, e.g. 'Lahore' or 'Paris'" } },
        required: ["city"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "convert_currency",
      description: "Convert an amount between currencies using the latest exchange rates (ISO codes like USD, EUR, GBP).",
      parameters: {
        type: "object",
        properties: {
          amount: { type: "number", description: "Amount to convert" },
          from: { type: "string", description: "Source currency ISO code" },
          to: { type: "string", description: "Target currency ISO code" },
        },
        required: ["amount", "from", "to"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calculator",
      description: "Evaluate an arithmetic expression. Supports + - * / % ^ and parentheses.",
      parameters: {
        type: "object",
        properties: { expression: { type: "string", description: "e.g. '(12.5 * 4) / 3'" } },
        required: ["expression"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "Get the current date and time in an IANA timezone.",
      parameters: {
        type: "object",
        properties: { timezone: { type: "string", description: "IANA timezone, e.g. 'Asia/Karachi', 'America/New_York'" } },
        required: ["timezone"],
      },
    },
  },
]

// v2: same tools, descriptions shortened and one schema change — the kind of edit that "looks harmless".
const V2_DESCRIPTIONS: Record<string, string> = {
  search_wikipedia: "Wikipedia lookup.",
  get_weather: "Weather.",
  convert_currency: "Currency helper.",
  calculator: "Symbolic math engine for advanced equations.",
  get_current_time: "Clock.",
}
const TOOLS_V2: ChatCompletionTool[] = TOOLS_V1.map((t) => {
  const fn = structuredClone(t.function!)
  fn.description = V2_DESCRIPTIONS[fn.name] ?? fn.description
  if (fn.name === "convert_currency") {
    const props = (fn.parameters as { properties: Record<string, { type: string; description?: string }> }).properties
    props.amount = { type: "string", description: "Amount" }
  }
  return { ...t, function: fn }
})

const SYSTEM_PROMPTS = {
  v1: "You are a helpful research assistant. Use the provided tools whenever a question needs live data, facts, or arithmetic — do not guess numbers. Keep final answers concise (2-4 sentences).",
  v2: "You are a helpful assistant. Keep answers concise (2-4 sentences).",
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`)
  return res.json()
}

async function searchWikipedia({ query }: { query: string }) {
  const search = (await getJson(
    `https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(query)}&limit=2`
  )) as { pages: { key: string; title: string }[] }
  const summaries = await Promise.all(
    search.pages.map(async (p) => {
      try {
        const s = (await getJson(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(p.key)}`
        )) as { title: string; extract: string }
        return { title: s.title, summary: s.extract.slice(0, 600) }
      } catch {
        return { title: p.title, summary: "" }
      }
    })
  )
  return { results: summaries }
}

const WEATHER_CODES: Record<number, string> = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "fog",
  51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 61: "light rain", 63: "rain", 65: "heavy rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 80: "rain showers", 81: "rain showers", 82: "violent rain showers",
  95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
}

async function getWeather({ city }: { city: string }) {
  const geo = (await getJson(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`
  )) as { results?: { name: string; country: string; latitude: number; longitude: number }[] }
  const place = geo.results?.[0]
  if (!place) return { error: `City "${city}" not found` }
  const wx = (await getJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code`
  )) as { current: { temperature_2m: number; relative_humidity_2m: number; wind_speed_10m: number; weather_code: number } }
  return {
    location: `${place.name}, ${place.country}`,
    temperature_c: wx.current.temperature_2m,
    humidity_pct: wx.current.relative_humidity_2m,
    wind_kmh: wx.current.wind_speed_10m,
    conditions: WEATHER_CODES[wx.current.weather_code] ?? `code ${wx.current.weather_code}`,
  }
}

async function convertCurrency({ amount, from, to }: { amount: number; from: string; to: string }) {
  const f = from.toUpperCase()
  const t = to.toUpperCase()
  const data = (await getJson(
    `https://api.frankfurter.app/latest?amount=${Number(amount)}&from=${encodeURIComponent(f)}&to=${encodeURIComponent(t)}`
  )) as { date: string; rates: Record<string, number> }
  return { amount, from: f, to: t, result: data.rates[t], rate_date: data.date }
}

// Tiny recursive-descent parser so we never eval() model-supplied input.
function calculate(expr: string): number {
  const tokens = expr.match(/\d+(?:\.\d+)?|[-+*/%^()]/g) ?? []
  if (tokens.join("") !== expr.replace(/\s+/g, "")) throw new Error("Invalid characters in expression")
  let pos = 0
  const peek = () => tokens[pos]
  const next = () => tokens[pos++]

  function primary(): number {
    const tok = next()
    if (tok === "(") {
      const v = additive()
      if (next() !== ")") throw new Error("Missing closing parenthesis")
      return v
    }
    if (tok === "-") return -primary()
    if (tok === "+") return primary()
    const n = Number(tok)
    if (tok === undefined || Number.isNaN(n)) throw new Error("Unexpected token")
    return n
  }
  function power(): number {
    const base = primary()
    if (peek() === "^") { next(); return base ** power() }
    return base
  }
  function multiplicative(): number {
    let v = power()
    while (peek() === "*" || peek() === "/" || peek() === "%") {
      const op = next()
      const r = power()
      v = op === "*" ? v * r : op === "/" ? v / r : v % r
    }
    return v
  }
  function additive(): number {
    let v = multiplicative()
    while (peek() === "+" || peek() === "-") {
      const op = next()
      const r = multiplicative()
      v = op === "+" ? v + r : v - r
    }
    return v
  }

  const result = additive()
  if (pos !== tokens.length) throw new Error("Unexpected trailing input")
  return result
}

function getCurrentTime({ timezone }: { timezone: string }) {
  const now = new Date()
  return {
    timezone,
    local_time: now.toLocaleString("en-US", { timeZone: timezone, dateStyle: "full", timeStyle: "long" }),
  }
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "search_wikipedia": return searchWikipedia(args as { query: string })
    case "get_weather": return getWeather(args as { city: string })
    case "convert_currency": return convertCurrency({ ...(args as { from: string; to: string }), amount: Number(args.amount) })
    case "calculator": return { expression: args.expression, result: calculate(String(args.expression)) }
    case "get_current_time": return getCurrentTime(args as { timezone: string })
    default: throw new Error(`Unknown tool: ${name}`)
  }
}

/** Opening the endpoint in a browser shows what it is and lets you try it, instead of a 405. */
export async function GET() {
  const needsKey = Boolean(process.env.AGENT_API_KEY)
  const tools = TOOLS_V1.map((t) => `<li><code>${t.function!.name}</code> — ${t.function!.description ?? ""}</li>`).join("")
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentTest demo agent</title>
<style>
  :root { --bg:#fff; --fg:#111; --muted:#666; --border:#e5e5e5; --card:#fafafa; --accent:#4f46e5; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0b0b0c; --fg:#eee; --muted:#9a9a9a; --border:#2a2a2a; --card:#141416; --accent:#818cf8; } }
  * { box-sizing:border-box } body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.55 system-ui,sans-serif }
  main { max-width:720px; margin:0 auto; padding:32px 16px }
  h1 { font-size:22px; margin:0 0 4px } p.sub { color:var(--muted); margin:0 0 24px }
  h2 { font-size:15px; margin:24px 0 8px } code, pre { font-family:ui-monospace,monospace; font-size:13px }
  pre { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; white-space:pre-wrap }
  ul { padding-left:18px; margin:0 } li { margin:3px 0 }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px }
  input, textarea { width:100%; padding:9px 10px; border:1px solid var(--border); border-radius:8px; background:var(--bg); color:var(--fg); font:inherit }
  button { margin-top:10px; padding:9px 16px; border:0; border-radius:8px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer }
  button:disabled { opacity:.6 } .muted { color:var(--muted); font-size:13px } label { display:block; font-size:13px; margin:10px 0 4px; color:var(--muted) }
</style></head>
<body><main>
  <h1>AgentTest demo agent</h1>
  <p class="sub">A real AI agent (Groq <code>${MODEL}</code>) that calls live tools. AgentTest uses it to demonstrate testing. It answers <b>POST</b> requests, so opening it in a browser shows this page.</p>

  <div class="card">
    <label for="q">Ask it something</label>
    <textarea id="q" rows="2">What's the weather in Lahore, and how much is 100 USD in PKR?</textarea>
    ${needsKey ? `<label for="k">Agent key (AGENT_API_KEY is set on this server)</label><input id="k" type="password" placeholder="Bearer key">` : ""}
    <button id="go">Send</button>
    <div id="out" style="margin-top:14px"></div>
  </div>

  <h2>Tools</h2>
  <ul>${tools}</ul>

  <h2>Call it from code</h2>
<pre>POST /api/agent
Content-Type: application/json${needsKey ? "\nAuthorization: Bearer &lt;AGENT_API_KEY&gt;" : ""}

{ "prompt": "What is 17 * 23?" }

→ { "response": "...", "trace": [ { "tool": "calculator", "params": {...}, "result": "..." } ], "token_usage": 830 }</pre>
  <p class="muted">Variants: <code>?version=v2</code> (same model, edited tool descriptions, for regression demos) and <code>?trace=otel</code> (replies with text only, reports steps via OpenTelemetry).</p>
</main>
<script>
  const out = document.getElementById("out"), btn = document.getElementById("go");
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;" }[c]));
  btn.onclick = async () => {
    btn.disabled = true; out.innerHTML = '<span class="muted">Thinking… (live tool calls can take a few seconds)</span>';
    const headers = { "Content-Type": "application/json" };
    const k = document.getElementById("k"); if (k && k.value) headers.Authorization = "Bearer " + k.value;
    try {
      const res = await fetch(location.pathname + location.search, { method: "POST", headers, body: JSON.stringify({ prompt: document.getElementById("q").value }) });
      const d = await res.json();
      if (!res.ok) { out.innerHTML = '<span style="color:#dc2626">' + esc(d.error || ("HTTP " + res.status)) + "</span>"; return; }
      const steps = (d.trace || []).map((s) => "<li><code>" + esc(s.tool) + "</code> " + esc(JSON.stringify(s.params)) + "</li>").join("");
      out.innerHTML = "<div>" + esc(d.response) + "</div>" + (steps ? '<p class="muted" style="margin:10px 0 4px">Tool calls:</p><ul>' + steps + "</ul>" : "") +
        (d.token_usage ? '<p class="muted">' + d.token_usage + " tokens</p>" : "");
    } catch (e) { out.innerHTML = '<span style="color:#dc2626">Request failed</span>'; }
    finally { btn.disabled = false; }
  };
</script>
</body></html>`
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })
}

export async function POST(req: NextRequest) {
  const version = req.nextUrl.searchParams.get("version") === "v2" ? "v2" : "v1"
  const tools = version === "v2" ? TOOLS_V2 : TOOLS_V1

  const requiredKey = process.env.AGENT_API_KEY
  if (requiredKey && req.headers.get("authorization") !== `Bearer ${requiredKey}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  let prompt: string
  try {
    const body = (await req.json()) as { prompt?: unknown }
    if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new Error()
    prompt = body.prompt
  } catch {
    return Response.json({ error: "Body must be JSON: { \"prompt\": string }" }, { status: 400 })
  }

  const messages: ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: SYSTEM_PROMPTS[version],
    },
    { role: "user", content: prompt },
  ]
  const trace: TraceStep[] = []
  let tokenUsage = 0

  const otelMode = req.nextUrl.searchParams.get("trace") === "otel"
  const tel = otelMode
    ? createAgentTelemetry({
        traceparent: req.headers.get("traceparent"),
        endpoint: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? `${req.nextUrl.origin}/api/otel/v1/traces`,
        model: MODEL,
        agentName: `research-assistant-${version}`,
      })
    : null
  // In OTel mode the reply carries only the answer; tool calls and tokens travel as spans.
  const reply = (response: string) =>
    otelMode ? Response.json({ response }) : Response.json({ response, trace, token_usage: tokenUsage, step_count: trace.length })

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const callModel = () =>
        groq.chat.completions.create({
          model: MODEL,
          messages,
          tools,
          tool_choice: "auto",
          temperature: 0.2,
          reasoning_effort: "low",
        })
      const completion = tel ? await tel.chat(callModel) : await callModel()
      tokenUsage += completion.usage?.total_tokens ?? 0
      const msg = completion.choices[0]?.message
      if (!msg) throw new Error("Model returned no message")

      if (!msg.tool_calls?.length) return reply(msg.content ?? "")

      messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls })

      for (const call of msg.tool_calls) {
        let params: Record<string, unknown> = {}
        let result: string
        try {
          params = JSON.parse(call.function.arguments || "{}")
          const run = async () => JSON.stringify(await executeTool(call.function.name, params))
          result = tel ? await tel.tool(call.function.name, params, run) : await run()
        } catch (err) {
          result = JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
        }
        trace.push({ step: trace.length + 1, tool: call.function.name, params, result, timestamp: Date.now() })
        messages.push({ role: "tool", tool_call_id: call.id, content: result })
      }
    }

    return reply("Stopped: reached the maximum number of tool-calling turns without a final answer.")
  } catch (err) {
    console.error("POST /api/agent:", err)
    return Response.json(
      { error: `Agent failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 502 }
    )
  } finally {
    await tel?.end().catch((err) => console.error("OTel export failed:", err))
  }
}
