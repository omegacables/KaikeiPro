import { cn } from "@/lib/utils";

/** 残っている件数を知らせる赤い印（左のメニュー用） */
export function CountBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span className={cn("min-w-6 shrink-0 rounded-full bg-notice px-2 text-center text-ui-note font-medium tabular-nums text-notice-foreground", className)}>
      {count > 999 ? "999+" : count}
      <span className="sr-only">件</span>
    </span>
  );
}
