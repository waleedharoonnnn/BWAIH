import { notFound } from "next/navigation"
import { eq } from "drizzle-orm"
import { db } from "@/lib/db"
import { testSuites } from "@/lib/db/schema"
import { GenerateTestsForm } from "./form"

export default async function GenerateTestsPage(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params
  const [suite] = await db.select().from(testSuites).where(eq(testSuites.id, id))
  if (!suite) notFound()

  return (
    <GenerateTestsForm
      suiteId={suite.id}
      suiteName={suite.name}
      initialDescription={suite.description ?? ""}
    />
  )
}
