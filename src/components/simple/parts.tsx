import Link from "next/link";
import { ChevronLeft, Check } from "lucide-react";
import { cn } from "@/lib/utils";

/** かんたん画面の共通の部品。大きさ・余白・角は Renaxis 共通の「UIの基準」、色はこのソフトの色 */

const BUTTON = "inline-flex min-h-10 shrink-0 cursor-pointer items-center justify-center gap-2 px-4 text-ui-body whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:min-h-12";
/** 塗りのボタン（1つの画面に1つ） */
export const primaryButton = cn(BUTTON, "bg-primary text-primary-foreground hover:bg-primary-dark focus-visible:outline-foreground");
export const outlineButton = cn(BUTTON, "border border-muted-foreground bg-card text-foreground hover:bg-muted/40 focus-visible:outline-primary");
export const textLink = "font-medium text-primary underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-primary";

export function SimplePage({ title, lead, back, children }: { title: string; lead?: React.ReactNode; back?: { href: string; label: string }; children: React.ReactNode }) {
  return (
    <div className="space-y-8 pb-8 text-ui-body text-foreground">
      <div>
        {back && (
          <Link href={back.href} className={cn(textLink, "mb-2 inline-flex min-h-10 items-center gap-1")}>
            <ChevronLeft className="size-5" aria-hidden />
            {back.label}
          </Link>
        )}
        <h1 className="text-ui-h1 text-balance [word-break:auto-phrase]">{title}</h1>
        {lead && <p className="mt-2 text-pretty text-muted-foreground [word-break:auto-phrase]">{lead}</p>}
      </div>
      {children}
    </div>
  );
}

export function Panel({ title, children, className }: { title?: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("border border-border bg-card p-4 sm:p-6", className)}>
      {title && <h2 className="mb-4 text-ui-h2">{title}</h2>}
      {children}
    </section>
  );
}

/** 中身の形をした灰色の枠（読み込み中） */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" aria-label="読み込み中" className="space-y-4">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-12 animate-pulse bg-muted/40 motion-reduce:animate-none" />
      ))}
    </div>
  );
}

export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-4 border-l-3 border-destructive bg-card px-4 py-3">
      <p>残っている件数を読み込めませんでした。</p>
      <button type="button" onClick={onRetry} className={outlineButton}>
        もう一度読み込む
      </button>
    </div>
  );
}

export type StepRow = { key: string; title: string; note?: React.ReactNode; href: string; done: boolean; action?: string };

/** 番号つきのやることの一覧。塗りのボタンは、まだ終わっていない最初の1つだけ */
export function StepList({ steps }: { steps: StepRow[] }) {
  const first = steps.find((s) => !s.done)?.key;
  return (
    <ol className="divide-y divide-border">
      {steps.map((s, i) => (
        <li key={s.key} className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 first:pt-0 last:pb-0">
          <span aria-hidden className={cn("flex size-8 shrink-0 items-center justify-center rounded-full border text-ui-note tabular-nums", s.done ? "border-border text-muted-foreground" : "border-primary font-medium text-primary")}>
            {i + 1}
          </span>
          <div className="min-w-0 flex-1 basis-32">
            <p className={cn("font-medium [word-break:auto-phrase]", s.done && "text-muted-foreground line-through")}>{s.title}</p>
            {s.note && <p className="text-ui-note text-muted-foreground [word-break:auto-phrase]">{s.note}</p>}
          </div>
          {s.done ? (
            <span className="inline-flex min-h-10 shrink-0 items-center gap-2 bg-primary/10 px-4 text-success">
              <Check className="size-5" aria-hidden />
              完了
            </span>
          ) : (
            <Link href={s.href} aria-label={`${s.title}：開く`} className={s.key === first ? primaryButton : outlineButton}>
              {s.action ?? "開く"}
            </Link>
          )}
        </li>
      ))}
    </ol>
  );
}
