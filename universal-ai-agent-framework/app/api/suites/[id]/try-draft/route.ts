import { NextRequest } from "next/server"
import { z } from "zod"
import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { testSuites } from "@/lib/db/schema"
import { runAttempt } from "@/lib/run-attempt"

export const runtime = "nodejs"
export const maxDuration = 120

const bodySchema = z.object({
  triggerPrompt: z.string().min(1),
  expectedToolSequence: z.array(z.string()).optional(),
  goldenResponse: z.string().optional(),
  assertions: z
    .array(z.object({
      type: z.enum(["tool_called", "tool_order", "step_limit", "param_type", "output_contains", "output_not_contains"]),
      value: z.union([z.string(), z.number(), z.array(z.string())]),
      description: z.string(),
    }))
    .optional(),
})

/** Runs an unsaved draft test once against the suite's agent. Nothing is stored. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})))
    if (!parsed.success) return Response.json({ error: parsed.error.flatten() }, { status: 400 })

    const [suite] = await db.select().from(testSuites).where(eq(testSuites.id, id))
    if (!suite) return Response.json({ error: "Suite not found" }, { status: 404 })

    const d = parsed.data
    const r = await runAttempt(
      {
        id: "draft",
        triggerPrompt: d.triggerPrompt,
        expectedToolSequence: d.expectedToolSequence?.length ? d.expectedToolSequence : null,
        goldenResponse: d.goldenResponse?.trim() || null,
        assertions: d.assertions?.length ? d.assertions : null,
      },
      suite,
      suite.agentUrl
    )
    return Response.json({
      passed: r.passed,
      failureReason: r.failureReason,
      tools: r.trace?.map((s) => s.tool) ?? [],
      stepCount: r.stepCount,
      tokenUsage: r.tokenUsage,
      semanticScore: r.semanticScore,
      response: r.rawResponse,
    })
  } catch (err) {
    console.error("POST /api/suites/[id]/try-draft:", err)
    return Response.json({ error: "Could not run the draft" }, { status: 500 })
  }
}
