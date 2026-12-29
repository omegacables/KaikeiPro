"use client";

/** かんたん画面の「税務カレンダー」。これから来る税金・決算の期限 */

import { useParams } from "next/navigation";
import Link from "next/link";
import { TAX_SOON_DAYS, daysLabel, type SimpleTaxItem } from "@/lib/simple/tasks";
import { refreshSimpleWork, useSimpleWork } from "@/lib/simple/use-simple-work";
import { LoadFailed, Panel, SimplePage, Skeleton, textLink } from "@/components/simple/parts";
import { cn } from "@/lib/utils";

function explain(t: SimpleTaxItem): string {
  if (t.kind === "settlement") return "この日で今の事業年度が終わります。この日までの売上と経費を記録に入れます。";
  if (t.kind === "filing") return "前の事業年度の申告書を出し、税金を納める期限です。";
  return "";
}

export default function TaxCalendarPage() {
  const { id } = useParams<{ id: string }>();
  const { work, loading, failed } = useSimpleWork(id);
  return (
    <SimplePage title="税務カレンダー" lead="決算と申告はおよそ2か月先まで、毎年決まった届け出は40日先までの期限を出しています。">
      <Panel>
        {failed && <LoadFailed onRetry={() => refreshSimpleWork(id)} />}
        {!work && loading ? (
          <Skeleton />
        ) : work && work.tax.length === 0 ? (
          <p>近い期限はありません。</p>
        ) : (
          <ul className="divide-y divide-border">
            {(work?.tax ?? []).map((t) => {
              const [y, m, d] = t.date.split("-").map(Number);
              const soon = t.daysUntil <= TAX_SOON_DAYS;
              return (
                <li key={t.id} className="flex flex-wrap items-start gap-x-6 gap-y-2 py-4 first:pt-0 last:pb-0">
                  <p className="w-40 shrink-0 tabular-nums">
                    {y}年{m}月{d}日
                  </p>
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="font-medium [word-break:auto-phrase]">{t.title}</p>
                    <p className="text-ui-note text-muted-foreground [word-break:auto-phrase]">{[t.note, explain(t)].filter(Boolean).join("・")}</p>
                  </div>
                  <p className={cn("shrink-0 tabular-nums", soon ? "font-medium text-destructive" : "text-muted-foreground")}>{daysLabel(t.daysUntil)}</p>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
      <p className="[word-break:auto-phrase]">
        この会社に当てはまらない届け出が出ることもあります。迷ったときは税理士に確かめてください。決算の準備は
        <Link href={`/clients/${id}/closing-checklist`} className={textLink}>
          決算前チェック
        </Link>
        で進められます。
      </p>
    </SimplePage>
  );
}
