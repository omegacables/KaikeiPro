"use client";

/**
 * かんたん画面の「要確認の記録」。AIが迷った仕訳を、借方・貸方の表ではなく1件ずつの札で見せ、
 * 「これでよい」か「直す」で片づける。中身の修正は、プロ画面の仕訳帳と同じパネルを使う。
 */

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Check, CircleCheck, Loader2, Paperclip, Pencil } from "lucide-react";
import { getPendingReviews, type PendingReviewEntry } from "@/actions/pending-reviews";
import { approveEntry } from "@/actions/receipt-review";
import { unwrap } from "@/lib/action-result";
import { getAccounts } from "@/actions/accounts";
import { getSubAccounts, type SubAccount } from "@/actions/sub-accounts";
import { getReceipt } from "@/actions/receipts";
import { getReceiptImageUrl } from "@/actions/receipt-storage";
import { JournalEntryPanel } from "@/components/journal/journal-entry-panel";
import type { AccountOption } from "@/components/ui/account-lookup";
import { useClientRole } from "@/lib/use-client-role";
import { describeEntry, withoutTaxAccounts } from "@/lib/simple/tasks";
import { refreshSimpleWork } from "@/lib/simple/use-simple-work";
import { SimplePage, Skeleton, outlineButton } from "@/components/simple/parts";
import { formatCurrency } from "@/lib/utils";

/** 一度に出す件数。多いと、どこまで見たか分からなくなる */
const STEP = 20;

export default function CheckPage() {
  const { id } = useParams<{ id: string }>();
  const canWrite = useClientRole(id)?.canWrite ?? false;
  const [items, setItems] = useState<PendingReviewEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [subAccounts, setSubAccounts] = useState<SubAccount[]>([]);
  const [limit, setLimit] = useState(STEP);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [done, setDone] = useState(0);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(() => {
    setFailed(false);
    return getPendingReviews(id)
      .then((rows) => setItems([...rows].sort((a, b) => a.date.localeCompare(b.date))))
      .catch(() => setFailed(true));
  }, [id]);

  useEffect(() => {
    load();
    getAccounts(id)
      .then((data) =>
        setAccounts(
          (data ?? []).map((a) => {
            const cat = a.account_categories as unknown as { type: string; name: string } | null;
            return { id: a.id, code: a.code, name: a.name, categoryType: cat?.type ?? "", categoryName: cat?.name ?? "" };
          })
        )
      )
      .catch(() => {});
    getSubAccounts(id).then(setSubAccounts).catch(() => {});
  }, [id, load]);

  const typeOf = (names: string) => accounts.find((a) => a.name === names.split("・")[0])?.categoryType;

  const approve = async (e: PendingReviewEntry) => {
    setBusy(e.journalEntryId);
    setErrors((prev) => ({ ...prev, [e.journalEntryId]: "" }));
    try {
      unwrap(await approveEntry(e.journalEntryId));
      setItems((prev) => prev?.filter((x) => x.journalEntryId !== e.journalEntryId) ?? null);
      setDone((n) => n + 1);
      refreshSimpleWork(id);
    } catch (err) {
      setErrors((prev) => ({ ...prev, [e.journalEntryId]: err instanceof Error ? err.message : "登録できませんでした。もう一度押してください" }));
    } finally {
      setBusy(null);
    }
  };

  const showReceipt = async (receiptId: string, key: string) => {
    // 待ってから開くとブラウザに止められるので、先に空のタブを開いておく
    const tab = window.open("", "_blank");
    try {
      const receipt = await getReceipt(receiptId);
      if (!receipt?.image_path) throw new Error();
      const url = await getReceiptImageUrl(receipt.image_path);
      if (!url || !tab) throw new Error();
      tab.opener = null;
      tab.location.href = url;
    } catch {
      tab?.close();
      setErrors((prev) => ({ ...prev, [key]: "書類を開けませんでした" }));
    }
  };

  return (
    <SimplePage
      title="要確認の記録"
      lead="AIが迷った記録です。合っていれば「これでよい」、違っていれば「直す」を押してください。片づけたものから収支と決算書に入ります。"
      back={{ href: "/dashboard", label: "ホームへ戻る" }}
    >
      <p aria-live="polite" className="font-medium">
        {items && (items.length > 0 || done > 0) ? `残り${items.length}件${done > 0 ? `・${done}件を片づけました` : ""}` : ""}
      </p>
      {failed ? (
        <div className="flex flex-wrap items-center gap-4 border-l-3 border-destructive bg-card px-4 py-3">
          <p>記録を読み込めませんでした。</p>
          <button type="button" onClick={load} className={outlineButton}>
            もう一度読み込む
          </button>
        </div>
      ) : !items ? (
        <Skeleton rows={4} />
      ) : items.length === 0 ? (
        <p className="flex items-center gap-2 border border-border bg-card p-4 sm:p-6">
          <CircleCheck className="size-5 shrink-0 text-success" aria-hidden />
          要確認の記録はありません。
        </p>
      ) : (
        <ul className="divide-y divide-border border border-border bg-card">
          {items.slice(0, limit).map((e) => {
            const debit = withoutTaxAccounts(e.debitAccount);
            const credit = withoutTaxAccounts(e.creditAccount);
            const d = describeEntry({ debit, credit, debitType: typeOf(debit), creditType: typeOf(credit) });
            const [y, m, day] = e.date.split("-").map(Number);
            const error = errors[e.journalEntryId];
            return (
              <li key={e.journalEntryId} className="p-4 sm:px-6">
                <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
                  <div className="min-w-0 flex-1 basis-72">
                    <p className="text-ui-note text-muted-foreground tabular-nums">
                      {y}年{m}月{day}日・{d.label}
                    </p>
                    <p className="font-medium break-words">{e.description || "（内容の書き込みなし）"}</p>
                    <dl className="mt-1 flex flex-wrap gap-x-6">
                      {d.parts.map((p) => (
                        <div key={p.label} className="flex min-w-0 gap-2">
                          <dt className="shrink-0 text-muted-foreground">{p.label}</dt>
                          <dd className="min-w-0 break-words">{p.value}</dd>
                        </div>
                      ))}
                    </dl>
                    {e.memo && <p className="mt-1 text-muted-foreground">メモ：{e.memo}</p>}
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-3">
                    <p className="min-w-28 text-right text-ui-h2 tabular-nums">{formatCurrency(e.debitAmount)}</p>
                    <div className="flex flex-wrap gap-2">
                      {e.receiptId && (
                        <button type="button" className={outlineButton} onClick={() => showReceipt(e.receiptId!, e.journalEntryId)}>
                          <Paperclip className="size-5" aria-hidden />
                          書類
                        </button>
                      )}
                      <button type="button" className={outlineButton} onClick={() => setOpen(e.journalEntryId)}>
                        <Pencil className="size-5" aria-hidden />
                        {canWrite ? "直す" : "中身を見る"}
                      </button>
                      {canWrite && (
                        <button type="button" className={outlineButton} disabled={busy !== null} onClick={() => approve(e)}>
                          {busy === e.journalEntryId ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <Check className="size-5 text-success" aria-hidden />}
                          これでよい
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                {error && (
                  <p role="alert" className="mt-2 text-destructive">
                    {error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {items && items.length > limit && (
        <button type="button" className={outlineButton} onClick={() => setLimit((n) => n + STEP)}>
          続きを出す（あと{items.length - limit}件）
        </button>
      )}
      {open && (
        <JournalEntryPanel
          clientId={id}
          entryId={open}
          accounts={accounts}
          subAccounts={subAccounts}
          onClose={() => setOpen(null)}
          onSaved={() => {
            load();
            refreshSimpleWork(id);
          }}
        />
      )}
    </SimplePage>
  );
}
