"use client";

/**
 * 明細書のいちばん上に出す「確かめる明細」。左のメニューの赤い数字と同じ行を、ここに全部出す。
 * 人が決めないといけないものを先に、もう帳簿にあるもの（押すだけで片づくもの）を後にまとめる
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CircleCheck, Loader2, TriangleAlert } from "lucide-react";
import { fixStatementLine, getStatementReview, linkBookedLines, recordStatementLine, skipStatementLine, type StatementReviewItem } from "@/actions/statement-review";
import { outlineButton, Skeleton } from "@/components/simple/parts";
import { AmountInput } from "@/components/ui/amount-input";
import { DateInput } from "@/components/ui/date-input";
import { unwrap } from "@/lib/action-result";
import { cn, formatCurrency } from "@/lib/utils";

/** 一度に出す件数 */
const STEP = 10;
const inputBox = "h-10 w-48 border border-muted-foreground bg-card px-4 text-ui-body pointer-coarse:h-12";

const message = (e: unknown) => (e instanceof Error ? e.message : "うまくいきませんでした。もう一度押してください");
const dateLabel = (date: string | null) => {
  const [y, m, d] = (date ?? "").split("-").map(Number);
  return y && m && d ? `${y}年${m}月${d}日` : "日付なし";
};
const dayLabel = (date: string) => `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;

/** 何を見ればよいか。noun はかんたん画面では「記録」、プロ画面では「仕訳」 */
function guide(item: StatementReviewItem, noun: string): string {
  const c = item.check;
  if (c.kind === "unreadable") return "日付か金額が読み取れていません。明細書を見て入れてください。";
  if (c.kind === "booked") return `帳簿の${noun}：${dayLabel(c.date)}「${c.description}」`;
  if (c.kind === "new") return c.note ? `まだ${noun}になっていません（${c.note.replace(/仕訳/g, noun)}）。` : `まだ${noun}になっていません。`;
  const names = c.entries.slice(0, 3).map((e) => `${dayLabel(e.date)}「${e.description}」`);
  const list = names.join("、") + (c.entries.length > 3 ? ` ほか${c.entries.length - 3}件` : "");
  if (c.reason === "sameDay") return `同じ日・同じ金額の${noun}があります：${list}。同じ取引かどうかを確かめてください。`;
  if (c.reason === "sum") return `同じ日の${noun}の合計が、この金額と同じです：${list}。同じ取引かどうかを確かめてください。`;
  return `近い日に、同じ金額の${noun}があります：${list}。同じ取引かどうかを確かめてください。`;
}

export function StatementReviewList({
  clientId,
  canWrite,
  simple,
  token,
  onOpen,
  onChanged,
  onCount,
}: {
  clientId: string;
  canWrite: boolean;
  simple: boolean;
  /** 変わったら読み直す（取り込みや、明細書の中での操作のあと） */
  token: string;
  onOpen: (receiptId: string) => void;
  onChanged: () => void;
  onCount: (n: number) => void;
}) {
  const noun = simple ? "記録" : "仕訳";
  const [items, setItems] = useState<StatementReviewItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(STEP);
  const [bookedLimit, setBookedLimit] = useState(STEP);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [done, setDone] = useState("");
  const run = useRef(0);

  const load = useCallback(async () => {
    const mine = ++run.current;
    try {
      const list = unwrap(await getStatementReview(clientId));
      if (mine !== run.current) return;
      setItems(list);
      setFailed(false);
      onCount(list.length);
    } catch {
      if (mine === run.current) setFailed(true);
    }
  }, [clientId, onCount]);
  useEffect(() => {
    void load();
  }, [load, token]);

  const act = async (key: string, job: () => Promise<string>) => {
    if (busy) return;
    setBusy(key);
    setErrors((p) => ({ ...p, [key]: "" }));
    setDone("");
    try {
      setDone(await job());
      onChanged();
    } catch (e) {
      setErrors((p) => ({ ...p, [key]: message(e) }));
    }
    // 失敗したときも、途中まで片づいたものや、ほかの人が片づけたものを一覧に反映する
    await load();
    setBusy(null);
  };

  if (failed)
    return (
      <div role="alert" className="mb-6 flex flex-wrap items-center gap-4 border-l-3 border-destructive bg-card px-4 py-3 text-ui-body text-foreground">
        <p>確かめる明細を読み込めませんでした。</p>
        <button type="button" className={outlineButton} onClick={() => void load()}>
          もう一度読み込む
        </button>
      </div>
    );
  if (items === null) return <div className="mb-6"><Skeleton rows={2} /></div>;

  const ask = items.filter((i) => i.check.kind !== "booked");
  const booked = items.filter((i) => i.check.kind === "booked");
  const notice = done && (
    <p role="status" className="mb-4 flex items-center gap-2 border border-border bg-card p-4 text-ui-body text-foreground">
      <CircleCheck className="size-5 shrink-0 text-success" aria-hidden />
      {done}
    </p>
  );

  if (items.length === 0)
    return (
      <div className="mb-6">
        {notice}
        <p className="flex items-center gap-2 border border-border bg-card p-4 text-ui-body text-foreground">
          <CircleCheck className="size-5 shrink-0 text-success" aria-hidden />
          確かめる明細はありません。
        </p>
      </div>
    );

  const record = (i: StatementReviewItem) =>
    act(i.id, async () => (unwrap(await recordStatementLine(clientId, i.id)).review ? `${noun}にしました。何のお金かを、${simple ? "「お金の記録」の要確認" : "要確認ボックス"}で聞いています。` : `${noun}にしました。`));
  const skip = (i: StatementReviewItem, reason: "booked" | "unneeded") =>
    act(i.id, async () => {
      unwrap(await skipStatementLine(clientId, i.id, reason));
      return reason === "booked" ? `もう帳簿にあるものとして片づけました。` : `${noun}にしないものとして片づけました。`;
    });

  const row = (i: StatementReviewItem) => (
    <li key={i.id} className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <p className="text-ui-note text-muted-foreground tabular-nums">
            {dateLabel(i.date)}・{i.direction === "deposit" ? "入金" : "出金"}
          </p>
          <p className="font-medium break-words">{i.title || "摘要なし"}</p>
          {i.detail && i.check.kind !== "booked" && <p className="text-ui-note break-words text-muted-foreground">{i.detail}</p>}
          <p className={cn("mt-1 break-words [word-break:auto-phrase]", i.check.kind === "booked" ? "text-ui-note text-muted-foreground" : "text-destructive")}>{guide(i, noun)}</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-4 gap-y-3">
          <p className="min-w-28 text-right text-ui-h2 tabular-nums">{i.amount ? formatCurrency(Math.abs(i.amount)) : "金額なし"}</p>
          <div className="flex flex-wrap justify-end gap-2">
            {i.check.kind !== "booked" && (
              <button type="button" className={outlineButton} onClick={() => onOpen(i.receiptId)}>
                明細書を開く
              </button>
            )}
            {canWrite && i.check.kind === "maybe" && (
              <button type="button" className={outlineButton} disabled={busy !== null} onClick={() => void skip(i, "booked")}>
                同じ取引なので片づける
              </button>
            )}
            {canWrite && i.check.kind !== "unreadable" && (
              <button type="button" className={outlineButton} disabled={busy !== null} onClick={() => void record(i)}>
                {busy === i.id && <Loader2 className="size-5 animate-spin" aria-hidden />}
                {i.check.kind === "new" ? `${noun}にする` : `別の取引なので${noun}にする`}
              </button>
            )}
            {canWrite && (i.check.kind === "new" || i.check.kind === "unreadable") && (
              <button type="button" className={outlineButton} disabled={busy !== null} onClick={() => void skip(i, "unneeded")}>
                {noun}にしない
              </button>
            )}
          </div>
        </div>
      </div>
      {canWrite && i.check.kind === "unreadable" && (
        <FixForm
          item={i}
          busy={busy !== null}
          onSave={(date, amount, direction) =>
            act(i.id, async () => {
              unwrap(await fixStatementLine(clientId, i.id, date, amount, direction));
              return "日付と金額を保存しました。";
            })
          }
        />
      )}
      {errors[i.id] && (
        <p role="alert" className="mt-2 text-destructive">
          {errors[i.id].replace(/仕訳/g, noun)}
        </p>
      )}
    </li>
  );

  const more = (rest: number, onClick: () => void) =>
    rest > 0 && (
      <div className="border-t border-border p-4">
        <button type="button" className={outlineButton} onClick={onClick}>
          続きを出す（あと{rest}件）
        </button>
      </div>
    );

  return (
    <div className="mb-6 space-y-4 text-ui-body text-foreground">
      {notice}
      {ask.length > 0 && (
        <section aria-labelledby="statement-ask-title" className="border border-border border-l-3 border-l-notice bg-card">
          <div className="border-b border-border p-4">
            <h2 id="statement-ask-title" className="flex items-center gap-2 text-ui-h2">
              <TriangleAlert className="size-5 shrink-0 text-destructive" aria-hidden />
              確かめる明細（{ask.length}件）
            </h2>
            <p className="mt-1 text-muted-foreground [word-break:auto-phrase]">
              {canWrite ? "1件ずつ見て、当てはまるボタンを押してください。" : `まだ${noun}になっていない明細です。`}
            </p>
          </div>
          <ul className="divide-y divide-border">{ask.slice(0, limit).map(row)}</ul>
          {more(ask.length - limit, () => setLimit((n) => n + STEP))}
        </section>
      )}
      {booked.length > 0 && (
        <section aria-labelledby="statement-booked-title" className="border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-4 p-4">
            <div className="min-w-0 flex-1 basis-72">
              <h2 id="statement-booked-title" className="flex items-center gap-2 text-ui-h2">
                <CircleCheck className="size-5 shrink-0 text-success" aria-hidden />
                もう帳簿にある明細（{booked.length}件）
              </h2>
              <p className="mt-1 text-muted-foreground [word-break:auto-phrase]">
                同じ日・同じ金額の{noun}が、もう帳簿にあります。直す所はありません。
                {canWrite && "ボタンを押すと片づきます。帳簿の数字は変わりません。"}
              </p>
            </div>
            {canWrite && (
              <button
                type="button"
                className={outlineButton}
                disabled={busy !== null}
                onClick={() =>
                  void act("booked", async () => {
                    const n = unwrap(await linkBookedLines(clientId, booked.map((i) => i.id)));
                    return `${n}件を片づけました。`;
                  })
                }
              >
                {busy === "booked" ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <Check className="size-5 text-success" aria-hidden />}
                {booked.length}件をまとめて片づける
              </button>
            )}
          </div>
          {errors.booked && (
            <p role="alert" className="px-4 pb-4 text-destructive">
              {errors.booked}
            </p>
          )}
          <details className="border-t border-border">
            <summary className="flex min-h-10 cursor-pointer items-center px-4 text-primary underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary pointer-coarse:min-h-12">
              中身を1件ずつ見る
            </summary>
            <ul className="divide-y divide-border border-t border-border">{booked.slice(0, bookedLimit).map(row)}</ul>
            {more(booked.length - bookedLimit, () => setBookedLimit((n) => n + STEP * 5))}
          </details>
        </section>
      )}
    </div>
  );
}

function FixForm({ item, busy, onSave }: { item: StatementReviewItem; busy: boolean; onSave: (date: string, amount: number, direction: "deposit" | "withdrawal") => void }) {
  const [date, setDate] = useState(item.date ?? "");
  const [amount, setAmount] = useState(item.amount ? String(Math.abs(item.amount)) : "");
  const [direction, setDirection] = useState(item.direction);
  return (
    <form
      className="mt-4 flex flex-wrap items-end gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(date, Number(amount), direction);
      }}
    >
      <label className="block">
        <span className="mb-2 block font-medium">日付</span>
        <DateInput value={date} onChange={setDate} allowEmpty className={inputBox} />
      </label>
      <label className="block">
        <span className="mb-2 block font-medium">金額</span>
        <AmountInput value={amount} onChange={setAmount} className={cn(inputBox, "text-right")} />
      </label>
      <label className="block">
        <span className="mb-2 block font-medium">入金・出金</span>
        <select value={direction} onChange={(e) => setDirection(e.target.value as "deposit" | "withdrawal")} className={inputBox}>
          <option value="deposit">入金</option>
          <option value="withdrawal">出金</option>
        </select>
      </label>
      <button type="submit" className={outlineButton} disabled={busy || !date || !(Number(amount) > 0)}>
        保存する
      </button>
    </form>
  );
}
