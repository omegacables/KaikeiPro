"use client";

/** かんたん画面の「お金の記録をつける」。借方・貸方を使わずに、使ったお金・入ったお金を1件ずつ入れる */

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { CircleCheck, Loader2 } from "lucide-react";
import { createSimpleEntry } from "@/actions/simple-entry";
import { loadClients } from "@/lib/client-cache";
import { useClientRole } from "@/lib/use-client-role";
import { PURPOSES, defaultTaxChoice, entryProblem, methodsOf, type Entity, type EntryKind, type TaxChoice } from "@/lib/simple/entry";
import { AmountInput } from "@/components/ui/amount-input";
import { Panel, SimplePage, primaryButton, textLink } from "@/components/simple/parts";
import { cn, formatCurrency } from "@/lib/utils";

const FIELD = "h-10 w-full border border-muted-foreground bg-card px-4 text-ui-body text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary pointer-coarse:h-12";

function todayText() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export default function RecordPage() {
  const { id } = useParams<{ id: string }>();
  const role = useClientRole(id);
  const [entity, setEntity] = useState<Entity>(null);
  const [kind, setKind] = useState<EntryKind>("out");
  const [date, setDate] = useState(todayText);
  const [amount, setAmount] = useState("");
  const [account, setAccount] = useState("");
  const [method, setMethod] = useState("");
  const [tax, setTax] = useState<TaxChoice>("10");
  const [memo, setMemo] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const amountRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    loadClients().then((cs) => setEntity(cs.find((c) => c.id === id)?.entity_type ?? null));
  }, [id]);

  const changeKind = (k: EntryKind) => {
    setKind(k);
    setAccount("");
    setMethod("");
    setTax("10");
    setError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const input = { kind, date, amount: Number(amount || 0), account, method, tax, memo };
    const problem = entryProblem(input, entity);
    setSaved(null);
    setError(problem);
    if (problem) return;
    setSaving(true);
    try {
      const r = await createSimpleEntry(id, input);
      if (!r.ok) return setError(r.error);
      setSaved(`${kind === "in" ? "入ったお金" : "使ったお金"} ${formatCurrency(input.amount)}（${memo.trim() || PURPOSES[kind].find((p) => p.account === account)?.label}）を記録しました。続けて入力できます。`);
      setAmount("");
      setMemo("");
      amountRef.current?.focus();
    } catch {
      setError("記録できたか確かめられませんでした。二重に入れないよう、帳簿を見てからもう一度押してください");
    } finally {
      setSaving(false);
    }
  };

  const back = { href: "/dashboard", label: "ホームへ戻る" };
  if (role && !role.canWrite) {
    return (
      <SimplePage title="お金の記録をつける" back={back}>
        <Panel>
          <p>このアカウントは見るだけの設定のため、記録は入れられません。</p>
        </Panel>
      </SimplePage>
    );
  }

  return (
    <SimplePage
      title="お金の記録をつける"
      back={back}
      lead={
        <>
          レシートや通帳が手元にあれば、
          <Link href={`/clients/${id}/journals`} className={textLink}>
            写真やファイルを取り込む
          </Link>
          だけで記録できます。無いときに、ここで1件ずつ入れてください。
        </>
      }
    >
      <Panel className="max-w-2xl">
        <form onSubmit={submit} className="space-y-6" noValidate>
          <fieldset>
            <legend className="mb-2 font-medium">どちらのお金ですか</legend>
            <div className="grid grid-cols-2">
              {(["out", "in"] as const).map((k) => (
                <label
                  key={k}
                  className={cn(
                    "flex min-h-12 cursor-pointer items-center justify-center border px-4 has-focus-visible:outline-2 has-focus-visible:outline-primary",
                    kind === k ? "border-primary bg-primary/10 font-medium" : "border-border hover:bg-muted/40"
                  )}
                >
                  <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => changeKind(k)} className="sr-only" />
                  {k === "out" ? "使ったお金" : "入ったお金"}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid gap-6 sm:grid-cols-2">
            <label className="block">
              <span className="mb-2 block font-medium">日付</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={FIELD} />
            </label>
            <label className="block">
              <span className="mb-2 block font-medium">金額（税込・円）</span>
              <AmountInput value={amount} onChange={setAmount} inputRef={(el) => { amountRef.current = el; }} className={cn(FIELD, "text-right tabular-nums")} placeholder="例: 1,100" />
            </label>
            <label className="block">
              <span className="mb-2 block font-medium">{kind === "in" ? "内容" : "使いみち"}</span>
              <select
                value={account}
                onChange={(e) => {
                  setAccount(e.target.value);
                  if (e.target.value) setTax(defaultTaxChoice(kind, e.target.value));
                }}
                className={FIELD}
              >
                <option value="">選んでください</option>
                {PURPOSES[kind].map((p) => (
                  <option key={p.account} value={p.account}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-2 block font-medium">{kind === "in" ? "受け取り方" : "支払い方"}</span>
              <select value={method} onChange={(e) => setMethod(e.target.value)} className={FIELD}>
                <option value="">選んでください</option>
                {methodsOf(kind, entity).map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-2 block font-medium">消費税</span>
              <select value={tax} onChange={(e) => setTax(e.target.value as TaxChoice)} className={FIELD}>
                <option value="10">10%</option>
                <option value="8">8%（食べ物・飲み物など）</option>
                <option value="none">かからない</option>
              </select>
            </label>
            <label className="block">
              <span className="mb-2 block font-medium">相手・メモ（書かなくてもよい）</span>
              <input value={memo} onChange={(e) => setMemo(e.target.value)} maxLength={200} placeholder="例: ○○文具店 コピー用紙" className={FIELD} />
            </label>
          </div>

          <div aria-live="polite">
            {error && <p className="border-l-3 border-destructive pl-4 text-destructive">{error}</p>}
            {saved && (
              <p className="flex items-start gap-2 border-l-3 border-success pl-4">
                <CircleCheck className="mt-1 size-5 shrink-0 text-success" aria-hidden />
                {saved}
              </p>
            )}
          </div>
          <button type="submit" disabled={saving} className={primaryButton}>
            {saving && <Loader2 className="size-5 animate-spin" aria-hidden />}
            記録する
          </button>
        </form>
      </Panel>
      <p>
        当てはまる使いみちが無いときや、1件を2つ以上に分けたいときは、
        <Link href={`/clients/${id}/journals?manual=1`} className={textLink}>
          借方・貸方で入力
        </Link>
        できます。
      </p>
    </SimplePage>
  );
}
