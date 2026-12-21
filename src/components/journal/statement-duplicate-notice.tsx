"use client";

import { AlertTriangle } from "lucide-react";
import { JournalLink } from "@/components/journal/journal-link";
import { formatCurrency } from "@/lib/utils";
import type { StatementDuplicate } from "@/lib/statement-duplicates";

/** 定期仕訳・給与から作った仕訳が、通帳・カードの明細から作った仕訳と二重かもしれないときの知らせ */
export function StatementDuplicateNotice({ clientId, items }: { clientId: string; items: StatementDuplicate[] }) {
  if (items.length === 0) return null;
  return (
    <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
      <p className="flex items-start gap-2 font-bold text-warning">
        <AlertTriangle className="size-4 shrink-0 mt-0.5" />
        二重になっているかもしれません（{items.length}件）
      </p>
      <p className="mt-1">通帳・カードの明細から作った仕訳に、同じ日・同じ金額のものがあります。</p>
      <ul className="mt-1.5 space-y-1">
        {items.map((d) => (
          <li key={d.entryId}>
            ・{d.date.replace(/-/g, "/")} {formatCurrency(d.amount)}　{d.sameAs || "摘要なし"} ／ 明細から作った仕訳：
            <JournalLink clientId={clientId} entryId={d.entryId} date={d.date} className="font-bold text-primary underline underline-offset-2">
              {d.description || "摘要なし"}
            </JournalLink>
          </li>
        ))}
      </ul>
      <p className="mt-1.5">
        同じ支払いなら、明細から作った仕訳を仕訳帳で消してください。通帳の写真・PDFから作ったものは、そのあと証憑管理の「明細書」で、その行を「除外する」にします。別の支払いなら、このままでかまいません。
      </p>
    </div>
  );
}
