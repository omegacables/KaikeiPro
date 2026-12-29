"use client";

/**
 * 証憑の支払方法を直す画面の部品（顧問先の人の証憑管理だけで使う）。
 *   WaitingList  … 支払方法が書かれていないので、通帳・カードの明細を待っている書類
 *   BulkPayment  … 「人物は銀行振込、オンラインはクレジットカード」のような文で、まとめて直す
 *   PaymentField … 証憑の詳細の中で、1件だけ直す
 */

import { useId, useState } from "react";
import { Check, Clock, Eye, Loader2, Search } from "lucide-react";
import { applyPaymentChanges, proposePaymentChanges, type PaymentChange, type PaymentProposal } from "@/actions/payment-method";
import { runReceipt } from "@/components/ai-inbox/auto-run";
import { outlineButton, primaryButton, textLink } from "@/components/simple/parts";
import { chunk } from "@/lib/inbox";
import { PAYMENT_LABELS, PAYMENT_METHODS, type PaymentMethod } from "@/lib/payment-method";
import { cn, formatCurrency } from "@/lib/utils";

/** 1回の処理で直す件数（本番の時間の上限で切れないように分ける） */
const PER_APPLY = 25;
/** 待っている書類を一度に出す件数 */
const STEP = 5;
/** スマホの幅では、相手の名前の下にまとめて出す列 */
const WIDE = ["日付", "支払方法", "仕訳"];
const OFFLINE = "通信できませんでした。もう一度押してください";

const field = "min-h-10 border border-muted-foreground bg-card px-4 text-ui-body text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:opacity-60 pointer-coarse:min-h-12";

type Outcome = { changed: number; matched: number; made: number; review: number; notMade: number; skipped: { name: string; reason: string }[]; error: string | null };

/** 支払方法を直し、待っていた書類は仕訳まで作る */
async function changePayments(clientId: string, changes: PaymentChange[], companyPaid: boolean, onProgress: (text: string) => void): Promise<Outcome> {
  const out: Outcome = { changed: 0, matched: 0, made: 0, review: 0, notMade: 0, skipped: [], error: null };
  const pending: { id: string; name: string }[] = [];
  for (const part of chunk(changes, PER_APPLY)) {
    if (changes.length > PER_APPLY) onProgress(`直しています…（${out.changed + out.skipped.length}／${changes.length}件）`);
    const r = await applyPaymentChanges(clientId, part, companyPaid).catch(() => ({ ok: false as const, error: OFFLINE }));
    if (!r.ok) {
      out.error = r.error;
      break;
    }
    out.changed += r.data.changed;
    out.matched += r.data.matched;
    out.skipped.push(...r.data.skipped);
    pending.push(...r.data.pending);
  }
  for (const [i, p] of pending.entries()) {
    onProgress(pending.length > 1 ? `仕訳を作っています…（${i + 1}／${pending.length}件）` : "仕訳を作っています…");
    try {
      const results = await runReceipt(p.id, p.name, { resume: true }, () => {});
      const mine = results.find((x) => x.receiptId === p.id);
      if (mine?.itemId) out.review++;
      else if (mine?.journalEntryId) out.made++;
      else out.notMade++;
    } catch (e) {
      console.error("[payment-method] 仕訳を作れませんでした:", e);
      out.notMade++;
    }
  }
  return out;
}

function outcomeText(o: Outcome): string {
  return [
    o.changed ? `${o.changed}件の支払方法を直しました。` : "直した書類はありません。",
    o.matched ? `${o.matched}件は、先に届いている通帳・カードの明細の仕訳とつなぎました。` : "",
    o.made ? `${o.made}件は仕訳にしました。` : "",
    o.review ? `${o.review}件は、確かめたいことがあるので要確認ボックスに入れました。` : "",
    o.notMade ? `${o.notMade}件は仕訳を作れませんでした。書類を開いて「仕訳提案を生成」を押してください。` : "",
  ].join("");
}

function OutcomeNote({ outcome }: { outcome: Outcome }) {
  return (
    <div role="status" className="space-y-2 [word-break:auto-phrase]">
      {(outcome.changed > 0 || !outcome.error) && <p>{outcomeText(outcome)}</p>}
      {outcome.error && <p className="text-destructive">{outcome.error}</p>}
      {outcome.skipped.length > 0 && (
        <div>
          <p className="font-medium">直せなかった書類（{outcome.skipped.length}件）</p>
          <ul className="mt-1 space-y-1">
            {outcome.skipped.map((s, i) => (
              <li key={i}>
                {s.name}：{s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function MethodOptions() {
  return PAYMENT_METHODS.map((m) => (
    <option key={m} value={m}>
      {PAYMENT_LABELS[m]}
    </option>
  ));
}

export type WaitingItem = { id: string; vendor: string; date: string; amount: number; typeLabel: string };

export function WaitingList({ clientId, items, canWrite, onOpen, onChanged }: { clientId: string; items: WaitingItem[]; canWrite: boolean; onOpen: (id: string) => void; onChanged: () => void }) {
  const [limit, setLimit] = useState(STEP);
  const [picked, setPicked] = useState<Record<string, PaymentMethod | "">>({});
  const [busy, setBusy] = useState<{ id: string; text: string } | null>(null);
  // 片づけたものは、一覧の読み直しを待たずにすぐ消す
  const [done, setDone] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const rest = items.filter((i) => !done.includes(i.id));

  const decide = async (id: string) => {
    const to = picked[id];
    if (!to) return;
    setBusy({ id, text: "直しています…" });
    setOutcome(null);
    const r = await changePayments(clientId, [{ receiptId: id, to }], false, (text) => setBusy({ id, text }));
    if (r.changed) setDone((p) => [...p, id]);
    setOutcome(r);
    setBusy(null);
    onChanged();
  };

  if (rest.length === 0 && !outcome) return null;
  return (
    <section aria-labelledby="waiting-list-title" className="mb-6 border border-border bg-card text-ui-body text-foreground">
      <div className="border-b border-border p-4">
        <h2 id="waiting-list-title" className="flex items-center gap-2 text-ui-h2">
          <Clock className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          <span aria-live="polite">明細を待っている書類（{rest.length}件）</span>
        </h2>
        <p className="mt-1 text-muted-foreground [word-break:auto-phrase]">
          支払方法が書かれていないため、まだ仕訳にしていません。通帳・カードの明細を取り込むと、自動で仕訳になります。
          {canWrite && "支払方法が分かるものは、選んで「仕訳にする」を押してください。"}
        </p>
      </div>
      {outcome && (
        <div className="border-b border-border p-4">
          <OutcomeNote outcome={outcome} />
        </div>
      )}
      <ul className="divide-y divide-border">
        {rest.slice(0, limit).map((r) => {
          const [y, m, d] = r.date.split("-").map(Number);
          return (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-4">
              <div className="min-w-0 flex-1 basis-40">
                <p className="text-ui-note text-muted-foreground tabular-nums">
                  {y && m && d ? `${y}年${m}月${d}日` : "日付なし"}・{r.typeLabel}
                </p>
                <p className="font-medium break-words">{r.vendor === "不明" ? "相手の名前が読み取れていません" : r.vendor}</p>
              </div>
              <p className="min-w-28 text-right text-ui-h2 tabular-nums">{r.amount > 0 ? formatCurrency(r.amount) : "金額なし"}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={outlineButton} onClick={() => onOpen(r.id)}>
                  <Eye className="size-5" aria-hidden />
                  書類を開く
                </button>
                {canWrite && (
                  <>
                    <select
                      aria-label={`${r.vendor}の支払方法`}
                      className={field}
                      value={picked[r.id] ?? ""}
                      disabled={busy !== null}
                      onChange={(e) => setPicked((p) => ({ ...p, [r.id]: e.target.value as PaymentMethod | "" }))}
                    >
                      <option value="">支払方法</option>
                      <MethodOptions />
                    </select>
                    <button type="button" className={outlineButton} disabled={busy !== null || !picked[r.id]} onClick={() => decide(r.id)}>
                      {busy?.id === r.id ? <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden /> : <Check className="size-5 text-success" aria-hidden />}
                      {busy?.id === r.id ? busy.text : "仕訳にする"}
                    </button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {rest.length > limit && (
        <div className="border-t border-border p-4">
          <button type="button" className={outlineButton} onClick={() => setLimit((n) => n + STEP * 2)}>
            続きを出す（あと{rest.length - limit}件）
          </button>
        </div>
      )}
    </section>
  );
}

export function BulkPayment({ clientId, onOpen, onChanged }: { clientId: string; onOpen: (id: string) => void; onChanged: () => void }) {
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<PaymentProposal | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const usable = (proposal?.rows ?? []).filter((r) => r.kind !== "blocked");
  const chosen = usable.filter((r) => !off.has(r.receiptId));

  const search = async () => {
    setBusy("当てはまる書類を探しています…");
    setError(null);
    setProposal(null);
    setOutcome(null);
    const r = await proposePaymentChanges(clientId, text).catch(() => ({ ok: false as const, error: OFFLINE }));
    if (r.ok) {
      setProposal(r.data);
      setOff(new Set());
    } else setError(r.error);
    setBusy(null);
  };

  const apply = async () => {
    if (!proposal) return;
    setBusy("直しています…");
    const r = await changePayments(clientId, chosen.map((c) => ({ receiptId: c.receiptId, to: c.to })), proposal.companyPaid, setBusy);
    setOutcome(r);
    setProposal(null);
    if (!r.error) setText("");
    setBusy(null);
    onChanged();
  };

  const toggle = (id: string) =>
    setOff((p) => {
      const n = new Set(p);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  if (!open) {
    return (
      <div className="mb-6">
        <button type="button" className={outlineButton} onClick={() => setOpen(true)}>
          支払方法をまとめて直す
        </button>
      </div>
    );
  }
  return (
    <section aria-labelledby={`${inputId}-title`} className="mb-6 border border-border bg-card text-ui-body text-foreground">
      <form
        className="p-4"
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 id={`${inputId}-title`} className="text-ui-h2">
            支払方法をまとめて直す
          </h2>
          <button type="button" className={cn(textLink, "min-h-10")} disabled={busy !== null} onClick={() => setOpen(false)}>
            閉じる
          </button>
        </div>
        <label htmlFor={inputId} className="mt-4 mb-2 block [word-break:auto-phrase]">
          どの書類を、どの支払方法に直すかを書いてください
        </label>
        <textarea
          id={inputId}
          rows={2}
          maxLength={1000}
          className={cn(field, "w-full py-2")}
          placeholder="例：人物は銀行振込、オンラインのサービスはクレジットカード"
          value={text}
          disabled={busy !== null}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="mt-4 flex flex-wrap items-center gap-4">
          <button type="submit" className={proposal?.rows.length ? outlineButton : primaryButton} disabled={busy !== null || !text.trim()}>
            {busy ? <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden /> : <Search className="size-5" aria-hidden />}
            直す書類を探す
          </button>
          <p role="status" className="text-muted-foreground [word-break:auto-phrase]">
            {busy ?? "押しても、まだ直りません。次に、変更前と変更後の表が出ます。"}
          </p>
        </div>
        {error && (
          <p role="alert" className="mt-4 text-destructive">
            {error}
          </p>
        )}
        {proposal?.reply && <p className="mt-4 [word-break:auto-phrase]">{proposal.reply}</p>}
        {outcome && (
          <div className="mt-4">
            <OutcomeNote outcome={outcome} />
          </div>
        )}
      </form>

      {proposal && proposal.rows.length > 0 && (
        <div className="border-t border-border">
          <div className="space-y-1 p-4 [word-break:auto-phrase]">
            <p>
              {proposal.rows.length}件見つかりました。直したくないものは、左の印を外してください。
              {proposal.companyPaid && "会社のお金で払ったものとして、社長などの立替になっている仕訳も直します。"}
            </p>
            {proposal.limitedTo && <p>書類が多いため、新しいほうから{proposal.limitedTo.toLocaleString()}件の中から探しました。</p>}
          </div>
          {/* スマホの表を横に送る全体の決まり（globals.css）は使わず、折り返して1画面に収める */}
          <div className="isolate max-h-[60vh] overflow-auto border-y border-border">
            <table className="w-full table-fixed border-collapse max-md:table! max-md:[&_td]:whitespace-normal! md:min-w-3xl md:table-auto">
              <thead className="sticky top-0 z-10 bg-muted text-left">
                <tr>
                  <th scope="col" className="w-12 px-4 font-medium">
                    <input
                      type="checkbox"
                      aria-label="全部選ぶ"
                      className="size-5 align-middle accent-primary"
                      checked={chosen.length > 0 && chosen.length === usable.length}
                      disabled={busy !== null || usable.length === 0}
                      onChange={(e) => setOff(e.target.checked ? new Set() : new Set(usable.map((r) => r.receiptId)))}
                    />
                  </th>
                  {["日付", "相手", "金額", "支払方法", "仕訳"].map((h) => (
                    <th key={h} scope="col" className={cn("h-10 px-4 font-medium whitespace-nowrap", h === "金額" && "w-28 text-right md:w-auto", WIDE.includes(h) && "hidden md:table-cell")}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {proposal.rows.map((r) => (
                  <tr key={r.receiptId} className="hover:bg-muted/40">
                    <td className="px-4">
                      <input
                        type="checkbox"
                        aria-label={`${r.date ?? ""} ${r.vendor}を直す`}
                        className="size-5 align-middle accent-primary"
                        checked={r.kind !== "blocked" && !off.has(r.receiptId)}
                        disabled={busy !== null || r.kind === "blocked"}
                        onChange={() => toggle(r.receiptId)}
                      />
                    </td>
                    <td className="hidden h-10 px-4 whitespace-nowrap tabular-nums md:table-cell">{r.date?.replaceAll("-", "/") ?? "日付なし"}</td>
                    <td className="px-4 py-2 md:min-w-48">
                      <button type="button" className={cn(textLink, "text-left break-words")} onClick={() => onOpen(r.receiptId)}>
                        {r.vendor}
                      </button>
                      <div className="text-ui-note md:hidden [word-break:auto-phrase]">
                        <p className="tabular-nums">{r.date?.replaceAll("-", "/") ?? "日付なし"}</p>
                        <p>
                          {r.from ? PAYMENT_LABELS[r.from] : "未設定"} → <span className="font-medium">{PAYMENT_LABELS[r.to]}</span>
                        </p>
                        <p className={cn(r.kind === "blocked" && "text-destructive")}>{r.note}</p>
                      </div>
                    </td>
                    <td className="px-4 text-right whitespace-nowrap tabular-nums">{r.amount ? formatCurrency(r.amount) : "なし"}</td>
                    <td className="hidden px-4 whitespace-nowrap md:table-cell">
                      {r.from ? PAYMENT_LABELS[r.from] : "未設定"} → <span className="font-medium">{PAYMENT_LABELS[r.to]}</span>
                    </td>
                    <td className={cn("hidden min-w-60 px-4 py-2 md:table-cell [word-break:auto-phrase]", r.kind === "blocked" && "text-destructive")}>{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-4 p-4">
            <button type="button" className={primaryButton} disabled={busy !== null || chosen.length === 0} onClick={apply}>
              {busy ? <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden /> : <Check className="size-5" aria-hidden />}
              この{chosen.length}件を直す
            </button>
            <button type="button" className={outlineButton} disabled={busy !== null} onClick={() => setProposal(null)}>
              やめる
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** 証憑の詳細の中の「支払方法」。選んで「保存」を押すと、仕訳のお金の科目も合わせる */
export function PaymentField({ clientId, receiptId, label, value, onChanged }: { clientId: string; receiptId: string; label: string; value: PaymentMethod | null; onChanged: () => void }) {
  const id = useId();
  const [to, setTo] = useState<PaymentMethod | "">(value ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const save = async () => {
    if (!to) return;
    setBusy("直しています…");
    setOutcome(null);
    setOutcome(await changePayments(clientId, [{ receiptId, to }], false, setBusy));
    setBusy(null);
    onChanged();
  };
  return (
    <div className="text-ui-body">
      <label htmlFor={id} className="mb-2 block text-ui-note text-muted-foreground">
        {label}
      </label>
      <div className="flex flex-wrap gap-2">
        <select id={id} className={field} value={to} disabled={busy !== null} onChange={(e) => setTo(e.target.value as PaymentMethod | "")}>
          {!value && <option value="">未設定</option>}
          <MethodOptions />
        </select>
        {(busy || (to && to !== value)) && (
          <button type="button" className={outlineButton} disabled={busy !== null} onClick={save}>
            {busy && <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden />}
            {busy ?? "保存"}
          </button>
        )}
      </div>
      {outcome && (
        <div className="mt-2">
          <OutcomeNote outcome={outcome} />
        </div>
      )}
    </div>
  );
}
