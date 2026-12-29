import { Panel } from "@/components/simple/parts";
import { cn } from "@/lib/utils";
import type { ConsultUsage } from "@/lib/ai-consult/service";

/** 使った割合の棒。80％から注意、使い切ったら赤 */
export function UsageBar({ percent, label }: { percent: number; label: string }) {
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-2 w-full bg-muted">
      <div className={cn("h-full", percent >= 100 ? "bg-destructive" : percent >= 80 ? "bg-warning" : "bg-primary")} style={{ width: `${percent}%` }} />
    </div>
  );
}

export function UsagePanel({ usage }: { usage: ConsultUsage }) {
  const rows: [string, string][] = [
    ["相談した回数", `${usage.questions.toLocaleString("ja-JP")}回`],
    ["AIが読んだ量", `${usage.inputTokens.toLocaleString("ja-JP")}トークン`],
    ["AIが書いた量", `${usage.outputTokens.toLocaleString("ja-JP")}トークン`],
  ];
  return (
    <Panel title="今月の利用率">
      <p className="mb-2 text-ui-metric tabular-nums">{usage.percent}%</p>
      <UsageBar percent={usage.percent} label="今月の利用率" />
      {usage.percent >= 80 && <p className="mt-2 font-medium text-warning">{usage.overLimit ? "今月の枠を使い切りました。" : "残りが少なくなっています。"}</p>}
      <dl className="mt-4 space-y-2 text-ui-note">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-ui-note text-muted-foreground [word-break:auto-phrase]">会社全体で使った分です。毎月1日に0%に戻ります。トークンは、AIが読み書きする文字の量の単位です。</p>
    </Panel>
  );
}
