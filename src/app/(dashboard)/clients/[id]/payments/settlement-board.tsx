"use client";

/**
 * 突き合わせの表。左がお金の動き（入金・支払い）、右が書類（請求書・領収書）。
 * 金額が同じ組は上に候補として出し、残りは左の行を右の行へドラッグするか、両方を選んで消し込む。
 */

import { useState } from "react";
import { ArrowRight, Link2, Loader2, Undo2, X } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { JournalLink } from "@/components/journal/journal-link";
import { settlePairs, undoPair, type BoardDoc, type BoardMoney, type SettlementBoard } from "@/actions/settlement";
import { setPaymentPartner } from "@/actions/payments";
import { createPartner } from "@/actions/partners";
import { unwrap } from "@/lib/action-result";
import { transferFee, type Direction } from "@/lib/settlement";
import { cn, formatCurrency } from "@/lib/utils";
import { NEW_PARTNER, type PartnerOption } from "./deposit-import";

const day = (d: string) => d.replace(/-/g, "/");
/** 最初に出す行数。多い会社では通帳の行が何百件にもなる */
const PAGE = 30;

const WORDS = {
  in: { money: "入金", doc: "請求書", none: "未入金の請求書はありません。", waiting: "消し込んでいない入金はありません。" },
  out: { money: "支払い", doc: "請求書・領収書", none: "未払いの請求書はありません。", waiting: "消し込んでいない支払いはありません。" },
} as const;

export function SettlementBoardView({
  clientId,
  direction,
  board,
  partners,
  onPartnersChanged,
  onChanged,
}: {
  clientId: string;
  direction: Direction;
  board: SettlementBoard;
  partners: PartnerOption[];
  onPartnersChanged: () => Promise<void>;
  onChanged: (message?: string) => void;
}) {
  const w = WORDS[direction];
  const [moneyId, setMoneyId] = useState<string | null>(null);
  const [docId, setDocId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moneyLimit, setMoneyLimit] = useState(PAGE);
  const [docLimit, setDocLimit] = useState(PAGE);

  const openDocs = board.docs.filter((d) => d.open);
  // 通帳から入れた行は、相手の書類が無いもの（現金売上など）も多い。未払い・未入金の書類が無いときは、たたんでおく
  const fromStatement = board.moneys.filter((m) => m.kind === "entry").length;
  const [showStatement, setShowStatement] = useState<boolean | null>(null);
  const statementShown = showStatement ?? openDocs.length > 0;
  const moneys = board.moneys.filter((m) => m.kind === "payment" || statementShown);

  const moneyOf = new Map(board.moneys.map((m) => [m.id, m]));
  const docOf = new Map(board.docs.map((d) => [d.id, d]));
  const pairs = board.pairs.flatMap((p) => {
    const m = moneyOf.get(p.moneyId);
    const d = docOf.get(p.docId);
    return m && d ? [{ ...p, m, d }] : [];
  });
  const sure = pairs.filter((p) => p.sure && p.kind === "settle");
  const money = moneyId ? moneyOf.get(moneyId) : undefined;
  const doc = docId ? docOf.get(docId) : undefined;

  async function run(key: string, work: () => Promise<string | undefined>) {
    setBusy(key);
    setError(null);
    try {
      const message = await work();
      setMoneyId(null);
      setDocId(null);
      onChanged(message);
    } catch (e) {
      setError(e instanceof Error ? e.message : "消込に失敗しました");
    } finally {
      setBusy(null);
    }
  }

  // 選んだ入金が請求書より少し少ないだけなら、差額を振込手数料にできる
  const fee = money && doc ? transferFee({ ...money, direction }, doc.remaining, "settle") ?? 0 : 0;
  const [feeOff, setFeeOff] = useState(false);

  const settle = (key: string, list: { moneyId: string; docId: string; fee: number }[]) =>
    run(key, async () => {
      const r = unwrap(await settlePairs(clientId, list.map((p) => ({ moneyId: p.moneyId, docId: p.docId, withFee: p.fee > 0 }))));
      if (r.done === 0) throw new Error(r.errors.join("／"));
      if (r.errors.length) setError(r.errors.join("／"));
      return `${r.done}件を消し込みました。`;
    });

  const total = (list: { amount: number }[]) => formatCurrency(list.reduce((s, x) => s + x.amount, 0));

  return (
    <div className="space-y-6">
      {error && (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </p>
      )}

      {pairs.length > 0 && (
        <Card className="p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-bold text-foreground">{direction === "in" ? "金額が合う組み合わせ" : "金額が同じ組み合わせ"}（{pairs.length}件）</h2>
            {sure.length > 1 && (
              <Button size="sm" disabled={busy !== null} onClick={() => settle("all", sure.slice(0, 50))}>
                {busy === "all" ? <Loader2 className="size-4 animate-spin" /> : <Link2 className="size-4" />}
                名前も同じ{sure.length}件をまとめて消し込む
              </Button>
            )}
          </div>
          <ul className="divide-y divide-border">
            {pairs.slice(0, 50).map((p) => (
              <li key={p.moneyId} className="grid grid-cols-1 items-center gap-x-4 gap-y-2 py-3 sm:grid-cols-[1fr_auto_1fr_auto]">
                <MoneyText m={p.m} />
                <ArrowRight className="hidden size-4 text-muted-foreground sm:block" />
                <div className="min-w-0">
                  <DocText d={p.d} />
                  {p.fee > 0 && <p className="text-sm text-foreground">差額 {formatCurrency(p.fee)} は振込手数料にします</p>}
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  <Badge variant={p.sure ? "success" : "default"}>{p.kind === "same" ? "同じ取引" : p.sure ? "名前も同じ" : "名前を確認"}</Badge>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy !== null}
                    title={p.kind === "same" ? "領収書の仕訳と明細の仕訳を1本にまとめ、明細の仕訳に領収書を付けます" : undefined}
                    onClick={() => settle(p.moneyId, [p])}
                  >
                    {busy === p.moneyId && <Loader2 className="size-4 animate-spin" />}
                    {p.kind === "same" ? "1つにまとめる" : "消し込む"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="overflow-hidden p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-bold text-foreground">まだ消し込んでいない{w.money}</h2>
            <p className="text-sm text-foreground">
              {moneys.length}件　<span className="font-bold tabular-nums">{total(moneys)}</span>
            </p>
          </div>
          {fromStatement > 0 && (
            <label className="mb-2 flex w-fit items-center gap-2 text-sm text-foreground">
              <input type="checkbox" checked={statementShown} onChange={(e) => setShowStatement(e.target.checked)} />
              通帳・カードの明細から入れた{w.money}も出す（{fromStatement}件）
            </label>
          )}
          {moneys.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{w.waiting}</p>
          ) : (
            <ul className="divide-y divide-border">
              {moneys.slice(0, moneyLimit).map((m) => (
                <li
                  key={m.id}
                  draggable={!m.locked && busy === null}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "link";
                    e.dataTransfer.setData("text/plain", m.id);
                    setMoneyId(m.id);
                  }}
                  className={cn("flex items-center gap-3 px-2 py-2.5", m.locked ? "opacity-60" : "cursor-grab", moneyId === m.id && "bg-primary/10")}
                >
                  <input
                    type="radio"
                    name="money"
                    aria-label={`${m.label} ${formatCurrency(m.amount)} を選ぶ`}
                    disabled={m.locked}
                    checked={moneyId === m.id}
                    onChange={() => setMoneyId(m.id)}
                  />
                  <button type="button" disabled={m.locked} onClick={() => setMoneyId(moneyId === m.id ? null : m.id)} className="min-w-0 flex-1 text-left">
                    <MoneyText m={m} />
                  </button>
                  {m.undecided && (
                    <select
                      aria-label={`${m.label} の取引先を決める`}
                      value=""
                      disabled={busy !== null}
                      onChange={(e) => {
                        const partnerId = e.target.value;
                        run(m.id, async () => {
                          const isNew = partnerId === NEW_PARTNER;
                          const target = isNew ? (await createPartner({ client_id: clientId, name: m.label, type: "customer" })).id : partnerId;
                          const r = unwrap(await setPaymentPartner(clientId, m.id, target));
                          if (isNew) await onPartnersChanged();
                          return r.matched ? "取引先を決めて、請求書と消し込みました。" : "取引先を決めて、仕訳にしました。";
                        });
                      }}
                      className="h-9 w-36 shrink-0 rounded-md border border-border bg-card px-2 text-sm"
                    >
                      <option value="">取引先を決める</option>
                      <option value={NEW_PARTNER}>「{m.label}」を新しく登録</option>
                      {partners.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  )}
                </li>
              ))}
            </ul>
          )}
          <More shown={moneyLimit} total={moneys.length} onMore={() => setMoneyLimit((n) => n + 100)} />
        </Card>

        <Card className="overflow-hidden p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-bold text-foreground">{direction === "in" ? "未入金の請求書" : "未払いの請求書・領収書"}</h2>
            <p className="text-sm text-foreground">
              {openDocs.length}件　<span className="font-bold tabular-nums">{total(openDocs.map((d) => ({ amount: d.remaining })))}</span>
            </p>
          </div>
          {openDocs.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">{w.none}</p>
          ) : (
            <ul className="divide-y divide-border">
              {openDocs.slice(0, docLimit).map((d) => (
                <li
                  key={d.id}
                  onDragOver={(e) => {
                    if (!moneyId || d.locked) return;
                    e.preventDefault();
                    setDropTarget(d.id);
                  }}
                  onDragLeave={() => setDropTarget((t) => (t === d.id ? null : t))}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDropTarget(null);
                    setDocId(d.id);
                  }}
                  className={cn(
                    "flex items-center gap-3 px-2 py-2.5",
                    d.locked && "opacity-60",
                    docId === d.id && "bg-primary/10",
                    dropTarget === d.id && "outline-2 outline-dashed outline-primary"
                  )}
                >
                  <input
                    type="radio"
                    name="doc"
                    aria-label={`${d.name} ${formatCurrency(d.remaining)} を選ぶ`}
                    disabled={d.locked}
                    checked={docId === d.id}
                    onChange={() => setDocId(d.id)}
                  />
                  <button type="button" disabled={d.locked} onClick={() => setDocId(docId === d.id ? null : d.id)} className="min-w-0 flex-1 text-left">
                    <DocText d={d} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <More shown={docLimit} total={openDocs.length} onMore={() => setDocLimit((n) => n + 100)} />
        </Card>
      </div>

      {(money || doc) && (
        <Card className="sticky bottom-3 z-10 border-primary p-4 shadow-lg">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <div className="min-w-0 flex-1 basis-48">{money ? <MoneyText m={money} /> : <p className="text-sm text-muted-foreground">左の{w.money}を選んでください</p>}</div>
            <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 basis-48">{doc ? <DocText d={doc} /> : <p className="text-sm text-muted-foreground">右の{w.doc}を選ぶか、行をドラッグしてください</p>}</div>
            <div className="flex items-center gap-2">
              <Button disabled={!money || !doc || busy !== null} onClick={() => money && doc && settle("manual", [{ moneyId: money.id, docId: doc.id, fee: feeOff ? 0 : fee }])}>
                {busy === "manual" ? <Loader2 className="size-4 animate-spin" /> : <Link2 className="size-4" />}
                消し込む
              </Button>
              <IconButton
                unstyled
                label="選択をやめる"
                onClick={() => {
                  setMoneyId(null);
                  setDocId(null);
                }}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-5" />
              </IconButton>
            </div>
          </div>
          {fee > 0 && (
            <label className="mt-2 flex w-fit items-center gap-2 text-sm text-foreground">
              <input type="checkbox" checked={!feeOff} onChange={(e) => setFeeOff(!e.target.checked)} />
              差額 {formatCurrency(fee)} を振込手数料にして、請求書を入金済にする
            </label>
          )}
          {money && doc && Math.abs(money.amount - doc.remaining) >= 1 && (fee === 0 || feeOff) && (
            <p className="mt-2 text-sm text-warning">
              {money.amount > doc.remaining
                ? `${w.money}のほうが${formatCurrency(money.amount - doc.remaining)}多いため、消し込めません。`
                : `金額が違います。消し込むと、書類に${formatCurrency(doc.remaining - money.amount)}が残ります。`}
            </p>
          )}
          {doc?.unbooked && <p className="mt-2 text-sm text-foreground">この請求書はまだ計上していません。計上して仕訳を作ってから消し込みます。</p>}
        </Card>
      )}

      {board.done.length > 0 && (
        <Card className="p-4 sm:p-5">
          <h2 className="mb-3 text-lg font-bold text-foreground">消し込んだもの</h2>
          <ul className="divide-y divide-border text-sm">
            {board.done.map((r, i) => (
              <li key={`${r.undo.id}-${i}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5">
                <span className="tabular-nums text-foreground">{day(r.date)}</span>
                <span className="min-w-0 flex-1 basis-40 break-words text-foreground">
                  {r.money} <span className="text-muted-foreground">→</span> {r.doc}
                </span>
                <span className="text-foreground">
                  {r.fee > 0 && `うち手数料 ${formatCurrency(r.fee)}　`}
                  <span className="font-mono font-bold tabular-nums">{formatCurrency(r.amount)}</span>
                </span>
                <span className="flex items-center gap-3">
                  {r.undo.type === "entry" && (
                    <JournalLink clientId={clientId} entryId={r.undo.id} date={r.date} className="text-primary underline underline-offset-2">
                      仕訳を見る
                    </JournalLink>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() =>
                      run(`undo-${i}`, async () => {
                        unwrap(await undoPair(clientId, r.undo));
                        return r.undo.type === "entry" ? "消込を取り消し、仕訳を元の科目に戻しました。" : "消込を取り消しました。登録した入金は残っています。";
                      })
                    }
                  >
                    {busy === `undo-${i}` ? <Loader2 className="size-4 animate-spin" /> : <Undo2 className="size-4" />}
                    取り消す
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function MoneyText({ m }: { m: BoardMoney }) {
  return (
    <span className="flex flex-wrap items-baseline justify-between gap-x-3">
      <span className="min-w-0">
        <span className="block break-words text-sm font-medium text-foreground">{m.label}</span>
        <span className="block text-sm text-muted-foreground">
          {day(m.date)}・{m.kind === "payment" ? "入金消込で登録" : m.source === "card" ? "カード明細" : "通帳"}
          {m.locked && "・締めた年度"}
        </span>
      </span>
      <span className="font-mono text-sm font-bold tabular-nums text-foreground">{formatCurrency(m.amount)}</span>
    </span>
  );
}

function DocText({ d }: { d: BoardDoc }) {
  const overdue = d.open && d.dueDate !== null && d.dueDate < new Date().toLocaleDateString("sv-SE");
  return (
    <span className="flex flex-wrap items-baseline justify-between gap-x-3">
      <span className="min-w-0">
        <span className="block break-words text-sm font-medium text-foreground">{d.name}</span>
        <span className="block text-sm text-muted-foreground">
          <span className={cn(overdue && "font-bold text-destructive")}>{d.dueDate ? `期限 ${day(d.dueDate)}` : day(d.date)}</span>・<span className="break-all">{d.title}</span>
          {d.unbooked && "・未計上"}
          {d.locked && "・締めた年度"}
        </span>
      </span>
      <span className="text-right font-mono text-sm font-bold tabular-nums text-foreground">
        {formatCurrency(d.remaining)}
        {d.total - d.remaining >= 1 && <span className="block font-sans text-sm font-normal text-muted-foreground">請求 {formatCurrency(d.total)} の残り</span>}
      </span>
    </span>
  );
}

function More({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  if (total <= shown) return null;
  return (
    <Button size="sm" variant="ghost" onClick={onMore} className="mt-2 w-full">
      続きを出す（残り{total - shown}件）
    </Button>
  );
}
