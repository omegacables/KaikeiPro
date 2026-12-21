"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { CheckCircle, Loader2, Plus } from "lucide-react";
import { Card } from "@/components/ui/card";
import { AmountInput } from "@/components/ui/amount-input";
import { Button } from "@/components/ui/button";
import { DateInput } from "@/components/ui/date-input";
import { createPayment } from "@/actions/payments";
import { getPartners } from "@/actions/partners";
import { getSettlementBoard } from "@/actions/settlement";
import { unwrap } from "@/lib/action-result";
import { handleBarKeyNav } from "@/lib/key-nav";
import type { Direction } from "@/lib/settlement";
import { useData } from "@/lib/use-data";
import { cn } from "@/lib/utils";
import { DepositImport, type PartnerOption } from "./deposit-import";
import { SettlementBoardView } from "./settlement-board";

const TABS: { key: Direction; label: string }[] = [
  { key: "in", label: "入金（請求書を出した側）" },
  { key: "out", label: "支払い（請求書・領収書を受け取った側）" },
];

export default function PaymentsPage() {
  const { id } = useParams<{ id: string }>();
  const [tab, setTab] = useState<Direction>("in");
  const [showNewForm, setShowNewForm] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [partners, setPartners] = useState<PartnerOption[]>([]);

  const loadPartners = useCallback(async () => {
    const list = await getPartners(id).catch(() => []);
    setPartners(list.map((p) => ({ id: p.id, name: p.name })));
  }, [id]);
  useEffect(() => {
    loadPartners();
  }, [loadPartners]);

  const { data: result, refetch } = useData(() => getSettlementBoard(id, tab), null, [id, tab]);

  function changed(text?: string) {
    setMessage(text ?? null);
    refetch();
  }

  return (
    <>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">入金消込</h1>
          <p className="mt-1 text-sm text-muted-foreground">通帳・カードの明細と、請求書・領収書を突き合わせます。どちらを先に入れても、あとから入れたときに自動で探します。</p>
        </div>
        {tab === "in" && (
          <Button variant="outline" onClick={() => setShowNewForm(!showNewForm)}>
            <Plus className="size-4" />
            入金を1件ずつ登録
          </Button>
        )}
      </div>

      <div role="group" aria-label="入金か支払いか" className="mb-5 flex w-fit max-w-full flex-wrap rounded-md border border-border bg-card p-0.5">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            aria-pressed={tab === t.key}
            onClick={() => {
              setTab(t.key);
              setMessage(null);
            }}
            className={cn("h-9 rounded px-4 text-sm", tab === t.key ? "bg-muted font-bold text-foreground" : "text-muted-foreground hover:text-foreground")}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "in" && showNewForm && (
        <NewPaymentForm
          clientId={id}
          partners={partners}
          onClose={() => setShowNewForm(false)}
          onSaved={(text) => {
            setShowNewForm(false);
            changed(text);
          }}
        />
      )}

      {tab === "in" ? (
        <DepositImport clientId={id} partners={partners} onPartnersChanged={loadPartners} onDone={changed} />
      ) : (
        <p className="mb-6 text-sm text-foreground">
          通帳・カードの明細と、受け取った請求書・領収書は{" "}
          <Link href={`/clients/${id}/documents`} className="text-primary underline underline-offset-2">
            証憑管理
          </Link>{" "}
          に入れてください（どちらが先でもかまいません）。CSVは{" "}
          <Link href={`/clients/${id}/journals`} className="text-primary underline underline-offset-2">
            仕訳入力
          </Link>{" "}
          から取り込めます。
        </p>
      )}

      {message && (
        <p role="status" className="mb-6 flex items-start gap-2 rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-foreground">
          <CheckCircle className="mt-0.5 size-4 shrink-0 text-success" />
          {message}
        </p>
      )}

      {result === null ? (
        <div className="flex justify-center py-16">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : result.ok ? (
        <SettlementBoardView key={tab} clientId={id} direction={tab} board={result.data} partners={partners} onPartnersChanged={loadPartners} onChanged={changed} />
      ) : (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {result.error}
        </p>
      )}
    </>
  );
}

function NewPaymentForm({ clientId, partners, onClose, onSaved }: { clientId: string; partners: PartnerOption[]; onClose: () => void; onSaved: (message: string) => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ payment_date: "", amount: "", business_partner_id: "", payment_method: "bank_transfer", memo: "" });
  const field = "w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const r = unwrap(
        await createPayment({
          client_id: clientId,
          payment_date: form.payment_date,
          amount: Number(form.amount),
          business_partner_id: form.business_partner_id,
          payment_method: form.payment_method,
          memo: form.memo || undefined,
        })
      );
      onSaved(r.matched ? "入金を登録し、請求書と消し込みました。" : "入金を登録しました。請求書を選ぶと消し込めます。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "登録に失敗しました");
      setSaving(false);
    }
  }

  return (
    <Card className="mb-6 p-5">
      <h2 className="mb-4 text-lg font-bold text-foreground">入金を1件ずつ登録</h2>
      <form onSubmit={submit} onKeyDown={handleBarKeyNav} className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <label className="text-sm text-foreground">
          入金日（必須）
          <DateInput allowEmpty value={form.payment_date} onChange={(v) => setForm({ ...form, payment_date: v })} className={field} />
        </label>
        <label className="text-sm text-foreground">
          金額（必須）
          <AmountInput value={form.amount} onChange={(v) => setForm({ ...form, amount: v })} className={cn(field, "text-right")} />
        </label>
        <label className="text-sm text-foreground">
          取引先（必須）
          <select required value={form.business_partner_id} onChange={(e) => setForm({ ...form, business_partner_id: e.target.value })} className={field}>
            <option value="">選択してください</option>
            {partners.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm text-foreground">
          入金の方法
          <select value={form.payment_method} onChange={(e) => setForm({ ...form, payment_method: e.target.value })} className={field}>
            <option value="bank_transfer">銀行振込</option>
            <option value="cash">現金</option>
            <option value="card">カード</option>
            <option value="e_money">電子マネー</option>
          </select>
        </label>
        <label className="text-sm text-foreground md:col-span-2">
          メモ
          <input type="text" value={form.memo} onChange={(e) => setForm({ ...form, memo: e.target.value })} className={field} />
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive md:col-span-2">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 md:col-span-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            キャンセル
          </Button>
          <Button type="submit" disabled={saving}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {saving ? "登録しています" : "登録"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
