"use client";

/**
 * 銀行との連携（明細書のいちばん上）。使える会社にだけ出る。
 * つなぐ → 名義を確かめて取り込む → あとは毎朝自動で明細が届く。仕訳は、これまでの明細書と同じ流れで作る
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Landmark, Loader2 } from "lucide-react";
import { disconnectBankLink, getBankLink, syncBankLink, type BankLink } from "@/actions/bank-link";
import { runStatement, statementMessage, type StatementRun } from "@/components/ai-inbox/auto-run";
import { DateInput } from "@/components/ui/date-input";
import { outlineButton, primaryButton, textLink } from "@/components/simple/parts";
import { unwrap } from "@/lib/action-result";
import { formatCurrency, formatDate } from "@/lib/utils";

const BANK = "GMOあおぞらネット銀行";

/** 銀行の画面から戻ってきたときの知らせ */
const RETURNED: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "銀行とつながりました。" },
  denied: { ok: false, text: "銀行の画面で許可されなかったため、つないでいません。" },
  expired: { ok: false, text: "時間がたったため、つなげませんでした。もう一度お試しください。" },
  forbidden: { ok: false, text: "この会社の口座をつなぐ権限がありません。" },
  unavailable: { ok: false, text: "この会社では、銀行との連携はまだ使えません。" },
  bad_date: { ok: false, text: "取り込みを始める日を確かめてください。" },
  failed: { ok: false, text: "銀行とつなげませんでした。時間をおいてもう一度お試しください。" },
};

const message = (e: unknown) => (e instanceof Error ? e.message : "うまくいきませんでした。もう一度お試しください");

export function BankLinkPanel({ clientId, canWrite, onChanged }: { clientId: string; canWrite: boolean; onChanged: () => void }) {
  const param = useSearchParams().get("bank");
  const [link, setLink] = useState<BankLink | null>(null);
  const [start, setStart] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!param) return;
    setNote(RETURNED[param] ?? null);
    // 読み込み直したときに、同じ知らせをもう一度出さない
    const u = new URL(window.location.href);
    u.searchParams.delete("bank");
    window.history.replaceState(null, "", u.toString());
  }, [param]);
  const lock = useRef(false);

  const load = useCallback(async () => {
    const data = unwrap(await getBankLink(clientId));
    setLink(data);
    if (data) setStart(data.startDate);
  }, [clientId]);
  useEffect(() => {
    // 読めないときは何も出さない（明細書の一覧は、これまでどおり使える）
    load().catch(() => setLink(null));
  }, [load]);

  const run = async (label: string, job: () => Promise<{ ok: boolean; text: string }>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(label);
    setNote(null);
    try {
      setNote(await job());
    } catch (e) {
      setNote({ ok: false, text: message(e) });
    } finally {
      await load().catch(() => {});
      setBusy(null);
      lock.current = false;
    }
  };

  const sync = () =>
    run("銀行から明細を受け取っています", async () => {
      const r = unwrap(await syncBankLink(clientId));
      if (r.added === 0) return { ok: true, text: "新しい明細はありませんでした。" };
      const sum: StatementRun = { confirmed: 0, review: 0, duplicates: 0, held: 0, errors: [], lineCount: 0 };
      try {
        for (const [i, id] of r.receiptIds.entries()) {
          setBusy(`${r.added}件の明細が届きました。仕訳を作っています（${i + 1}/${r.receiptIds.length}）`);
          const s = await runStatement(id, false, () => {});
          sum.confirmed += s.confirmed;
          sum.review += s.review;
          sum.duplicates += s.duplicates;
          sum.held += s.held;
        }
      } catch (e) {
        return { ok: false, text: `${r.added}件の明細を取り込みましたが、仕訳づくりが途中で止まりました（${message(e)}）。上の「まとめて自動処理する」で続けられます。` };
      } finally {
        onChanged();
      }
      return { ok: true, text: `${r.added}件の明細を取り込みました。${statementMessage(sum)}` };
    });

  const disconnect = () => {
    if (!window.confirm(`${BANK}とのつながりを切ります。取り込んだ明細と仕訳は残ります。よろしいですか？`)) return;
    run("つながりを切っています", async () => {
      unwrap(await disconnectBankLink(clientId));
      return { ok: true, text: "つながりを切りました。" };
    });
  };

  if (!link) return null;
  const authorize = `/api/bank/gmo-aozora/authorize?client_id=${clientId}&start=${start}`;
  const gap = link.accounts.some((a) => a.gap);

  return (
    <section aria-labelledby="bank-link-title" className="mb-6 border border-border bg-card p-4 text-ui-body text-foreground sm:p-6">
      <h2 id="bank-link-title" className="flex items-center gap-2 text-ui-h2">
        <Landmark className="size-5 shrink-0 text-primary" aria-hidden />
        {BANK}との連携
      </h2>

      {note && !busy && (
        <p role={note.ok ? "status" : "alert"} className={`mt-4 border-l-3 px-4 py-2 ${note.ok ? "border-success" : "border-destructive"}`}>
          {note.text}
        </p>
      )}

      {link.state === "preparing" && <p className="mt-2 text-muted-foreground">準備中です。銀行との契約が済むと、ここから口座をつなげます。</p>}

      {link.state === "unlinked" && (
        <>
          <p className="mt-2 text-pretty text-muted-foreground [word-break:auto-phrase]">
            つなぐと、入出金の明細が毎朝自動で届きます。見るだけの連携なので、このソフトから振込はできません。
          </p>
          {canWrite ? (
            <div className="mt-4 flex flex-wrap items-end gap-4">
              <div role="group" aria-labelledby="bank-link-start">
                <p id="bank-link-start" className="mb-2 font-medium">
                  取り込みを始める日
                </p>
                <DateInput value={start} onChange={setStart} className="h-10 w-48 border border-muted-foreground bg-card px-4 pointer-coarse:h-12" />
              </div>
              <a href={authorize} className={primaryButton}>
                銀行の画面へ進む
              </a>
              <p className="basis-full text-ui-note text-muted-foreground">この日より前の明細は取り込みません。前に入れた通帳と重ならない日にしてください。</p>
            </div>
          ) : (
            <p className="mt-2">つなぐには、入力ができる権限が必要です。</p>
          )}
        </>
      )}

      {(link.state === "confirm" || link.state === "linked" || link.state === "reauth") && (
        <>
          <ul className="mt-4 divide-y divide-border border-y border-border">
            {link.accounts.map((a, i) => (
              <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
                <span>
                  <span className="mr-2">{a.name ?? "名義なし"}</span>
                  <span className="text-ui-note text-muted-foreground">
                    {a.branch}
                    {a.last4 && `　口座番号の下4桁 ${a.last4}`}
                  </span>
                </span>
                {a.balance !== null && <span className="tabular-nums">残高 {formatCurrency(a.balance)}</span>}
              </li>
            ))}
          </ul>
          {link.state === "confirm" && (
            <p className="mt-4 text-pretty [word-break:auto-phrase]">
              この会社の口座で合っていれば、取り込んでください。{formatDate(link.startDate)}からの明細が入り、次の日からは毎朝自動で届きます。
            </p>
          )}
          {link.state === "linked" && link.lastSyncedAt && (
            <p className="mt-4 text-muted-foreground">
              最後に取り込んだ日時：{new Date(link.lastSyncedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "medium", timeStyle: "short" })}
            </p>
          )}
          {link.state === "reauth" && <p className="mt-4">銀行の許可の期限が切れているため、自動の取り込みを止めています。もう一度つなぐと、続きから取り込みます。</p>}
          {link.state === "linked" && link.lastError && !note && <p className="mt-2 border-l-3 border-destructive px-4 py-2">前回は取り込めませんでした：{link.lastError}</p>}
          {gap && <p className="mt-2 border-l-3 border-warning px-4 py-2">残高がつながらない所がありました。銀行の画面の明細と見くらべてください。</p>}

          {canWrite && (
            <div className="mt-4 flex flex-wrap items-center gap-4">
              {link.state === "reauth" ? (
                <a href={authorize} className={primaryButton}>
                  もう一度つなぐ
                </a>
              ) : (
                <button type="button" onClick={sync} disabled={!!busy} className={link.state === "confirm" ? primaryButton : outlineButton}>
                  {link.state === "confirm" ? "この口座を取り込む" : "いま取り込む"}
                </button>
              )}
              <button type="button" onClick={disconnect} disabled={!!busy} className={`${textLink} min-h-10 cursor-pointer disabled:opacity-60 pointer-coarse:min-h-12`}>
                つながりを切る
              </button>
            </div>
          )}
        </>
      )}

      {busy && (
        <p role="status" className="mt-4 flex items-center gap-2">
          <Loader2 className="size-5 shrink-0 animate-spin text-primary motion-reduce:animate-none" aria-hidden />
          {busy}。終わるまで、この画面を開いたままにしてください。
        </p>
      )}
    </section>
  );
}
