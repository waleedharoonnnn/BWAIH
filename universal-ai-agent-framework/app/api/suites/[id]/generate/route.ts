import { NextRequest } from "next/server"
import { z } from "zod"
import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { testCases, testSuites } from "@/lib/db/schema"
import { generateTestCases } from "@/lib/test-generator"

export const runtime = "nodejs"
export const maxDuration = 120

const bodySchema = z.object({
  description: z.string().max(4000).default(""),
  tools: z.string().max(8000).default(""),
  count: z.number().int().min(1).max(10).default(5),
  focus: z.array(z.enum(["normal", "edge", "adversarial"])).default(["normal"]),
})

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})))
    if (!parsed.success) return Response.json({ error: parsed.error.flatten() }, { status: 400 })
    if (!parsed.data.description.trim() && !parsed.data.tools.trim()) {
      return Response.json({ error: "Describe the agent or list its tools first" }, { status: 400 })
    }

    const [suite] = await db.select({ id: testSuites.id }).from(testSuites).where(eq(testSuites.id, id))
    if (!suite) return Response.json({ error: "Suite not found" }, { status: 404 })

    const existing = await db.select({ name: testCases.name }).from(testCases).where(eq(testCases.suiteId, id))
    const result = await generateTestCases({ ...parsed.data, existingNames: existing.map((e) => e.name) })
    return Response.json(result)
  } catch (err) {
    console.error("POST /api/suites/[id]/generate:", err)
    const message = err instanceof Error ? err.message : "Generation failed"
    const rateLimited = /rate limit|429/i.test(message)
    return Response.json(
      { error: rateLimited ? "The AI model is rate-limited right now — wait a minute and try again" : message },
      { status: rateLimited ? 429 : 500 }
    )
  }
}
