"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { FilePlus2, Loader2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { buttonVariants } from "@/components/ui/button";
import { getMonthlyIncome, type MonthlyIncome } from "@/actions/monthly-income";
import { niceTicks, type MonthIncome } from "@/lib/monthly-income";
import { cn, formatCurrency } from "@/lib/utils";

/**
 * 今月の収支（収入・支出・差引）と、今月までの6か月の棒グラフ。
 * グラフの月を押すと、左の数字がその月に変わる。
 */
export function IncomeSummary({ clientId, clients, onSelectClient }: { clientId: string; clients: { id: string; name: string }[]; onSelectClient: (id: string) => void }) {
  const [data, setData] = useState<MonthlyIncome | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    if (!clientId) return;
    let alive = true;
    setData(null);
    setFailed(false);
    setPicked(null);
    getMonthlyIncome(clientId)
      .then((d) => alive && setData(d))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [clientId]);

  const months = data?.months ?? [];
  const thisMonth = months[months.length - 1];
  const shown = months.find((m) => m.month === picked) ?? thisMonth;
  const balance = shown ? shown.income - shown.expense : 0;
  // 今月の仕訳がまだ無いときに見てもらう、仕訳のある最新の月
  const latest = [...months].reverse().find((m) => m.entries > 0);

  return (
    <Card className="p-5 sm:p-6 max-w-6xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="text-lg font-bold text-foreground">
            {!shown || shown === thisMonth ? "今月の収支" : `${shown.month.slice(0, 4)}年${shown.label}の収支`}
            {shown && shown === thisMonth && <span className="ml-1.5 text-sm font-normal text-muted-foreground">{shown.label}</span>}
          </h2>
          {clients.length > 1 && (
            <select
              aria-label="会社を選ぶ"
              value={clientId}
              onChange={(e) => onSelectClient(e.target.value)}
              className="h-8 max-w-56 truncate rounded-md border border-border bg-background px-2 text-sm text-foreground"
            >
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
        </div>
        {clientId && (
          <Link href={`/clients/${clientId}/journals`} className={buttonVariants({ size: "sm" })}>
            <FilePlus2 className="size-4" />
            レシート・明細を取り込む
          </Link>
        )}
      </div>

      {failed ? (
        <p className="py-10 text-center text-sm text-muted-foreground">収支を読み込めませんでした。画面を読み込み直してください。</p>
      ) : !data || !shown ? (
        <div className="flex items-center justify-center py-16">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : (
        <div className="mt-4 grid gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="min-w-0">
            <Figure color="var(--color-chart-income)" label="収入" value={shown.income} />
            <Figure color="var(--color-chart-expense)" label="支出" value={shown.expense} />
            <div className="border-t border-border pt-3">
              <p className="text-sm text-muted-foreground">差引{balance < 0 ? "（赤字）" : balance > 0 ? "（黒字）" : ""}</p>
              <p className={cn("text-2xl font-bold tabular-nums", balance < 0 ? "text-destructive" : "text-foreground")}>{formatCurrency(balance)}</p>
            </div>

            {shown.entries === 0 && (
              <p className="mt-3 text-sm text-foreground">
                {shown === thisMonth ? "今月" : shown.label}の仕訳はまだありません。
                {latest && latest !== shown ? (
                  <button onClick={() => setPicked(latest.month)} className="ml-1 font-bold text-primary underline underline-offset-2">
                    {latest.label}の収支を見る
                  </button>
                ) : data.latestBefore ? (
                  <span className="ml-1">最後の仕訳は{data.latestBefore.replace(/-/g, "/")}です。</span>
                ) : null}
              </p>
            )}
            {shown.review > 0 && (
              <p className="mt-3 text-sm text-foreground">
                要確認の仕訳{shown.review}件は入っていません。
                <Link href={`/clients/${clientId}/ledgers?tab=journal&filter=review`} className="ml-1 font-bold text-primary underline underline-offset-2">
                  確かめる
                </Link>
              </p>
            )}
            <Link href={`/clients/${clientId}/statements?tab=monthly_trend`} className="mt-3 inline-block text-sm text-primary hover:underline">
              月ごとの内訳を詳しく見る
            </Link>
          </div>
          <IncomeChart months={months} selected={shown.month} onSelect={setPicked} />
        </div>
      )}
    </Card>
  );
}

function Figure({ color, label, value }: { color: string; label: string; value: number }) {
  return (
    <div className="mb-3">
      <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <span className="inline-block size-2.5 rounded-full" style={{ background: color }} />
        {label}
      </p>
      <p className="text-2xl font-bold tabular-nums text-foreground">{formatCurrency(value)}</p>
    </div>
  );
}

function IncomeChart({ months, selected, onSelect }: { months: MonthIncome[]; selected: string; onSelect: (month: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const ticks = niceTicks(Math.max(...months.flatMap((m) => [m.income, m.expense]), 0));
  const top = ticks[ticks.length - 1] ?? 0;
  const pct = (v: number) => (top > 0 ? Math.max(0, (v / top) * 100) : 0);
  const tip = months.find((m) => m.month === hover);
  const tipAt = months.findIndex((m) => m.month === hover);

  return (
    <div className="min-w-0">
      <div className="mb-2 flex justify-end gap-4 text-sm text-muted-foreground">
        {(
          [
            ["収入", "var(--color-chart-income)"],
            ["支出", "var(--color-chart-expense)"],
          ] as const
        ).map(([name, color]) => (
          <span key={name} className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-full" style={{ background: color }} />
            {name}
          </span>
        ))}
      </div>
      <div className="flex gap-2" onMouseLeave={() => setHover(null)}>
        {/* 縦の目盛り */}
        <div className="relative h-44 w-[5.5rem] shrink-0 text-right text-xs tabular-nums text-muted-foreground" aria-hidden>
          {(ticks.length ? ticks : [0]).map((t) => (
            <span key={t} className="absolute right-0 translate-y-1/2" style={{ bottom: `${pct(t)}%` }}>
              {t.toLocaleString("ja-JP")}
            </span>
          ))}
        </div>
        <div className="relative min-w-0 flex-1">
          <div className="relative h-44 border-b border-border">
            {ticks.slice(1).map((t) => (
              <div key={t} className="absolute inset-x-0 border-t border-border/50" style={{ bottom: `${pct(t)}%` }} aria-hidden />
            ))}
            <div className="absolute inset-0 grid" style={{ gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))` }}>
              {months.map((m) => (
                <button
                  key={m.month}
                  type="button"
                  onClick={() => onSelect(m.month)}
                  onMouseEnter={() => setHover(m.month)}
                  onFocus={() => setHover(m.month)}
                  onBlur={() => setHover(null)}
                  aria-pressed={m.month === selected}
                  aria-label={`${m.label} 収入 ${formatCurrency(m.income)} 支出 ${formatCurrency(m.expense)}`}
                  className={cn("flex h-full cursor-pointer items-end justify-center gap-0.5 rounded-t-md", m.month === selected ? "bg-muted/40" : "hover:bg-muted/25")}
                >
                  <span className="w-[26%] max-w-6 rounded-t" style={{ height: `${pct(m.income)}%`, background: "var(--color-chart-income)" }} />
                  <span className="w-[26%] max-w-6 rounded-t" style={{ height: `${pct(m.expense)}%`, background: "var(--color-chart-expense)" }} />
                </button>
              ))}
            </div>
            {tip && (
              <div
                className="pointer-events-none absolute top-0 z-10 whitespace-nowrap rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground shadow-lg"
                style={{ left: `${((tipAt + 0.5) / months.length) * 100}%`, transform: tipAt < 2 ? "translateX(0)" : tipAt > months.length - 3 ? "translateX(-100%)" : "translateX(-50%)" }}
              >
                <p className="mb-1 font-bold">
                  {tip.month.slice(0, 4)}年{tip.label}
                </p>
                <p className="tabular-nums">収入 {formatCurrency(tip.income)}</p>
                <p className="tabular-nums">支出 {formatCurrency(tip.expense)}</p>
                <p className="tabular-nums">差引 {formatCurrency(tip.income - tip.expense)}</p>
              </div>
            )}
          </div>
          <div className="mt-1.5 grid text-center text-sm text-muted-foreground" style={{ gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))` }}>
            {months.map((m) => (
              <span key={m.month} className={cn(m.month === selected && "font-bold text-foreground")}>
                {m.label}
              </span>
            ))}
          </div>
        </div>
      </div>
      {/* グラフと同じ数字の表（読み上げ・コピー用） */}
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-right text-muted-foreground hover:text-foreground">表で見る</summary>
        <table className="mt-2 w-full text-right tabular-nums">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              <th className="py-1 text-left font-normal">月</th>
              <th className="py-1 font-normal">収入</th>
              <th className="py-1 font-normal">支出</th>
              <th className="py-1 font-normal">差引</th>
            </tr>
          </thead>
          <tbody>
            {months.map((m) => (
              <tr key={m.month} className="border-b border-border/50 last:border-0">
                <td className="py-1 text-left">
                  {m.month.slice(0, 4)}年{m.label}
                </td>
                <td className="py-1">{formatCurrency(m.income)}</td>
                <td className="py-1">{formatCurrency(m.expense)}</td>
                <td className="py-1">{formatCurrency(m.income - m.expense)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
