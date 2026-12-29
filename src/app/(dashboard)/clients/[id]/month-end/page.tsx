"use client";

/** かんたん画面の「月末のまとめ」。その月の収支と、締める前に片づけるもの */

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { ChevronLeft, ChevronRight, CircleCheck } from "lucide-react";
import { getMonthlyIncome, type MonthlyIncome } from "@/actions/monthly-income";
import { shiftMonth } from "@/lib/monthly-income";
import { refreshSimpleWork, useSimpleWork } from "@/lib/simple/use-simple-work";
import { LoadFailed, Panel, SimplePage, Skeleton, StepList, outlineButton, textLink } from "@/components/simple/parts";
import { cn, formatCurrency } from "@/lib/utils";

export default function MonthEndPage() {
  const { id } = useParams<{ id: string }>();
  const { work, loading, failed } = useSimpleWork(id);
  const [month, setMonth] = useState<string | null>(null);
  const [data, setData] = useState<MonthlyIncome | null>(null);
  const [incomeFailed, setIncomeFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setIncomeFailed(false);
    getMonthlyIncome(id, 6, month)
      .then((d) => alive && setData(d))
      .catch(() => alive && setIncomeFailed(true));
    return () => {
      alive = false;
    };
  }, [id, month]);

  const shown = month ?? data?.thisMonth ?? null;
  const row = data?.months.find((m) => m.month === shown);
  const label = shown ? `${shown.slice(0, 4)}年${Number(shown.slice(5))}月` : "";
  const canBack = !!shown && !!data?.firstMonth && shown > data.firstMonth;
  const canNext = !!shown && !!data && shown < data.thisMonth;
  const c = (path: string) => `/clients/${id}${path}`;
  const left = (n: number, rest: string) => (n > 0 ? `${rest}・${n}件` : "残っていません");

  return (
    <SimplePage title="月末のまとめ" lead="月の終わりに、上から順に片づけます。全部「完了」になれば、その月の数字がそろいます。">
      <Panel title="片づけるもの">
        {failed && <LoadFailed onRetry={() => refreshSimpleWork(id)} />}
        {!work && loading ? (
          <Skeleton rows={5} />
        ) : work ? (
          <>
            <StepList
              steps={[
                { key: "u", title: "取り込んだ書類を処理する", note: left(work.unread, "まだ読み取っていません"), href: c("/journals"), done: work.unread === 0 },
                { key: "s", title: "銀行・カード明細を記録にする", note: left(work.statementLines, "まだ記録になっていません"), href: c("/documents?tab=statements"), done: work.statementLines === 0 },
                { key: "r", title: "証拠書類を確かめる", note: left(work.receipts, "確かめたい所があります"), href: c("/documents?tab=received"), done: work.receipts === 0 },
                { key: "j", title: "要確認の記録を片づける", note: left(work.reviewJournals, "確かめるまで収支に入りません"), href: c("/check"), done: work.reviewJournals === 0 },
                { key: "i", title: "入金が遅れている請求書を確かめる", note: left(work.overdueInvoices, "入金の期限を過ぎています"), href: c("/documents?tab=issued"), done: work.overdueInvoices === 0 },
              ]}
            />
            <p className="mt-6 border-t border-border pt-4 [word-break:auto-phrase]">
              まだ入れていないレシートや通帳は、ここでは分かりません。残っていないか手元を見て、あれば
              <Link href={c("/journals")} className={textLink}>
                お金の記録
              </Link>
              から取り込んでください。
            </p>
          </>
        ) : null}
      </Panel>

      <Panel>
        <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-ui-h2">{label ? `${label}の収支` : "収支"}</h2>
          <div className="flex gap-2">
            <button type="button" className={outlineButton} disabled={!canBack} onClick={() => shown && setMonth(shiftMonth(shown, -1))}>
              <ChevronLeft className="size-5" aria-hidden />
              前の月
            </button>
            <button type="button" className={outlineButton} disabled={!canNext} onClick={() => shown && setMonth(shiftMonth(shown, 1))}>
              次の月
              <ChevronRight className="size-5" aria-hidden />
            </button>
          </div>
        </div>
        {incomeFailed ? (
          <p>収支を読み込めませんでした。画面を読み込み直してください。</p>
        ) : !row ? (
          <Skeleton rows={1} />
        ) : (
          <>
            <dl className="grid gap-6 sm:grid-cols-3">
              {[
                ["入ったお金", row.income],
                ["使ったお金", row.expense],
                [row.income - row.expense < 0 ? "差引（赤字）" : "差引", row.income - row.expense],
              ].map(([name, value]) => (
                <div key={name as string}>
                  <dt className="text-muted-foreground">{name}</dt>
                  <dd className={cn("text-ui-metric tabular-nums", (value as number) < 0 && "text-destructive")}>{formatCurrency(value as number)}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-4 flex items-start gap-2 text-muted-foreground">
              {row.review > 0 ? (
                <span>要確認の記録{row.review}件は、まだこの数字に入っていません。</span>
              ) : row.entries === 0 ? (
                <span>この月の記録はまだありません。</span>
              ) : (
                <>
                  <CircleCheck className="mt-1 size-5 shrink-0 text-success" aria-hidden />
                  <span>この月に取り込んだ記録は、全部この数字に入っています。</span>
                </>
              )}
            </p>
          </>
        )}
      </Panel>
    </SimplePage>
  );
}
