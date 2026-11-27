"use client";

/**
 * その会社のクレジットカードを登録する小さな入力欄。
 * カードは会社ごとのものなのに、登録はマイアカウント（全体の設定）の奥にしかなく遠かった。
 * カード取引の画面から、その場で登録できるようにする。
 * 相手の科目（未払金）はアプリが決めるので聞かない（src/actions/cards.ts の createCardAccount）。
 */

import { useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { createCardAccount } from "@/actions/cards";
import { handleFormNav, FORM_SUBMIT_ATTR } from "@/components/ui/form-nav";

const COMPANIES = ["VISA", "Master", "JCB", "AMEX", "Diners", "UnionPay", "other"] as const;
type Company = (typeof COMPANIES)[number];

/** カード番号の下4桁を、半角の数字4桁にそろえる（全角の「１２３４」も「1234」に） */
function last4Of(v: string): string {
  return v.normalize("NFKC").replace(/\D/g, "").slice(0, 4);
}

const field = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground";

export function CardRegisterForm({ clientId, onCreated, onCancel }: { clientId: string; onCreated: (cardId: string) => void; onCancel: () => void }) {
  const [company, setCompany] = useState<Company>("VISA");
  const [name, setName] = useState("");
  const [last4, setLast4] = useState("");
  const [closingDay, setClosingDay] = useState("15");
  const [paymentDay, setPaymentDay] = useState("10");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const day = (v: string) => {
    const n = Number(v.normalize("NFKC"));
    return Number.isInteger(n) && n >= 1 && n <= 31 ? n : null;
  };

  const save = async () => {
    const digits = last4Of(last4);
    const closing = day(closingDay);
    const payment = day(paymentDay);
    if (!name.trim()) return setError("カードの名前を入れてください（例: 法人カード）");
    if (digits.length !== 4) return setError("カード番号の下4桁を入れてください");
    if (!closing || !payment) return setError("締め日・支払日は 1〜31 の数字で入れてください（月末は 31）");
    setSaving(true);
    setError(null);
    try {
      const created = await createCardAccount({
        client_id: clientId,
        card_company: company,
        card_name: name.trim(),
        card_number_masked: `**** **** **** ${digits}`,
        closing_day: closing,
        payment_day: payment,
        provider: "manual",
      });
      onCreated(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "登録できませんでした");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-lg border border-primary/30 bg-primary/5 p-3" onKeyDown={handleFormNav}>
      <p className="text-sm font-bold text-foreground mb-2">カードを登録</p>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
        <label className="text-xs text-muted-foreground">
          カード会社
          <select className={field} value={company} onChange={(e) => setCompany(e.target.value as Company)}>
            {COMPANIES.map((c) => (
              <option key={c} value={c}>{c === "other" ? "その他" : c}</option>
            ))}
          </select>
        </label>
        <label className="text-xs text-muted-foreground">
          カードの名前
          <input className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="例: 法人カード" />
        </label>
        <label className="text-xs text-muted-foreground">
          番号の下4桁
          <input className={field} value={last4} onChange={(e) => setLast4(e.target.value)} inputMode="numeric" placeholder="1234" />
        </label>
        <label className="text-xs text-muted-foreground">
          締め日（月末は31）
          <input className={field} value={closingDay} onChange={(e) => setClosingDay(e.target.value)} inputMode="numeric" />
        </label>
        <label className="text-xs text-muted-foreground">
          支払日
          <input className={field} value={paymentDay} onChange={(e) => setPaymentDay(e.target.value)} inputMode="numeric" />
        </label>
      </div>
      {error && <p className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-2 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={saving}>
          やめる
        </Button>
        <Button size="sm" onClick={save} disabled={saving} {...{ [FORM_SUBMIT_ATTR]: "" }}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
          登録する
        </Button>
      </div>
    </div>
  );
}
