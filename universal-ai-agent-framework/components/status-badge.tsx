import { cn } from "@/lib/utils"

type Status = "passed" | "failed" | "running" | "pending" | "completed"

const CONFIG: Record<Status, { label: string; dot: string }> = {
  passed: {
    label: "passed",
    dot: "bg-emerald-500",
  },
  failed: {
    label: "failed",
    dot: "bg-red-500",
  },
  running: {
    label: "running",
    dot: "bg-primary",
  },
  pending: {
    label: "pending",
    dot: "bg-muted-foreground",
  },
  completed: {
    label: "completed",
    dot: "bg-emerald-500",
  },
}

type Props = {
  status: Status
  className?: string
}

export function StatusBadge({ status, className }: Props) {
  const cfg = CONFIG[status] ?? CONFIG.pending
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-xs text-muted-foreground",
        className
      )}
    >
      <span className={cn("w-1.5 h-1.5 rounded-full flex-shrink-0", cfg.dot)} />
      {cfg.label}
    </span>
  )
}
