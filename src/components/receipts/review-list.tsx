"use client";

/** 証憑管理のいちばん上に出す「確かめる書類」。どのタブの書類でも、ここに全部まとめて出す */

import { useState } from "react";
import { Check, CircleCheck, Eye, Loader2, TriangleAlert } from "lucide-react";
import { approveReceipt } from "@/actions/receipt-review";
import { reviewReasonGuides, type ReviewReason } from "@/lib/receipt-review";
import { outlineButton } from "@/components/simple/parts";
import { formatCurrency } from "@/lib/utils";

export type ReviewItem = { id: string; vendor: string; date: string; amount: number; typeLabel: string; reasons: ReviewReason[]; hasJournal: boolean };

/** 一度に出す件数 */
const STEP = 10;

export function ReviewList({ clientId, items, canWrite, showEmpty, onOpen, onApproved }: { clientId: string; items: ReviewItem[]; canWrite: boolean; showEmpty: boolean; onOpen: (id: string) => void; onApproved: () => void }) {
  const [limit, setLimit] = useState(STEP);
  const [busy, setBusy] = useState<string | null>(null);
  // 片づけたものは、一覧の読み直しを待たずにすぐ消す
  const [approved, setApproved] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const rest = items.filter((i) => !approved.includes(i.id));

  const approve = async (id: string) => {
    setBusy(id);
    setErrors((p) => ({ ...p, [id]: "" }));
    const r = await approveReceipt(clientId, id).catch(() => ({ ok: false as const, error: "通信できませんでした。もう一度押してください" }));
    if (r.ok) {
      setApproved((p) => [...p, id]);
      onApproved();
    } else setErrors((p) => ({ ...p, [id]: r.error }));
    setBusy(null);
  };

  if (rest.length === 0) {
    if (!showEmpty && approved.length === 0) return null;
    return (
      <p role="status" className="mb-6 flex items-center gap-2 border border-border bg-card p-4 text-ui-body text-foreground">
        <CircleCheck className="size-5 shrink-0 text-success" aria-hidden />
        確かめる書類はありません。
      </p>
    );
  }

  return (
    <section aria-labelledby="review-list-title" className="mb-6 border border-border border-l-3 border-l-notice bg-card text-ui-body text-foreground">
      <div className="border-b border-border p-4">
        <h2 id="review-list-title" className="flex items-center gap-2 text-ui-h2">
          <TriangleAlert className="size-5 shrink-0 text-destructive" aria-hidden />
          <span aria-live="polite">確かめる書類（{rest.length}件）</span>
        </h2>
        <p className="mt-1 text-muted-foreground [word-break:auto-phrase]">{canWrite ? "書類を開いて中身を見て、合っていれば「これでよい」を押してください。" : "読み取った内容に、確かめたい所がある書類です。"}</p>
      </div>
      <ul className="divide-y divide-border">
        {rest.slice(0, limit).map((r) => {
          const [y, m, d] = r.date.split("-").map(Number);
          return (
            <li key={r.id} className="p-4">
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
                <div className="min-w-0 flex-1 basis-72">
                  <p className="text-ui-note text-muted-foreground tabular-nums">
                    {y && m && d ? `${y}年${m}月${d}日` : "日付なし"}・{r.typeLabel}
                  </p>
                  <p className="font-medium break-words">{r.vendor === "不明" ? "相手の名前が読み取れていません" : r.vendor}</p>
                  <ul className="mt-1">
                    {r.reasons.map((x) => (
                      <li key={x} className="text-destructive [word-break:auto-phrase]">
                        {reviewReasonGuides[x]}
                      </li>
                    ))}
                  </ul>
                  {!r.hasJournal && <p className="text-muted-foreground [word-break:auto-phrase]">この書類からの仕訳は、まだありません。</p>}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-3">
                  <p className="min-w-28 text-right text-ui-h2 tabular-nums">{r.amount > 0 ? formatCurrency(r.amount) : "金額なし"}</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={outlineButton} onClick={() => onOpen(r.id)}>
                      <Eye className="size-5" aria-hidden />
                      書類を開く
                    </button>
                    {canWrite && (
                      <button type="button" className={outlineButton} disabled={busy !== null} onClick={() => approve(r.id)}>
                        {busy === r.id ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <Check className="size-5 text-success" aria-hidden />}
                        これでよい
                      </button>
                    )}
                  </div>
                </div>
              </div>
              {errors[r.id] && (
                <p role="alert" className="mt-2 text-destructive">
                  {errors[r.id]}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {rest.length > limit && (
        <div className="border-t border-border p-4">
          <button type="button" className={outlineButton} onClick={() => setLimit((n) => n + STEP)}>
            続きを出す（あと{rest.length - limit}件）
          </button>
        </div>
      )}
    </section>
  );
}
