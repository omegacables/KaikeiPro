"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Loader2, Building2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { handleFormNav } from "@/components/ui/form-nav";
import { getClient, updateClientProfile } from "@/actions/clients";
import type { ClientProfileInput } from "@/lib/client-profile";

const inputCls =
  "w-full px-3 py-2 rounded-lg border border-border bg-background text-[17px] focus:outline-none focus:ring-2 focus:ring-primary/40";

const empty: ClientProfileInput = {
  name: "",
  business_type: "",
  postal_code: "",
  address: "",
  telephone: "",
  email: "",
  invoice_registration_number: "",
  capital_amount: "",
};

/**
 * 顧問先の基本情報（会社名・住所・電話・インボイス登録番号・資本金など）。
 *
 * ここの値は請求書の発行元・決算書の表紙・e-Tax のファイル・交際費や法人税の判定（資本金）で使う。
 * 登録した後で事務所側から直せる場所が無かったため、設定の最初のタブにまとめた。
 */
export function BasicSettingsContent() {
  const { id } = useParams<{ id: string }>();

  const [form, setForm] = useState<ClientProfileInput>(empty);
  const [isIndividual, setIsIndividual] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    getClient(id)
      .then((c) => {
        setIsIndividual(c.entity_type === "individual");
        setForm({
          name: c.name,
          business_type: c.business_type ?? "",
          postal_code: c.postal_code ?? "",
          address: c.address ?? "",
          telephone: c.telephone ?? "",
          email: c.email ?? "",
          invoice_registration_number: c.invoice_registration_number ?? "",
          capital_amount: c.capital_amount == null ? "" : Number(c.capital_amount).toLocaleString(),
        });
      })
      .catch((e) => setErrors([e instanceof Error ? e.message : "読み込みに失敗しました"]))
      .finally(() => setLoading(false));
  }, [id]);

  const set = (key: keyof ClientProfileInput, value: string) => setForm((f) => ({ ...f, [key]: value }));

  async function handleSave() {
    setSaving(true);
    setErrors([]);
    setMessage(null);
    try {
      const result = await updateClientProfile(id, form);
      if (!result.ok) {
        setErrors(result.errors);
        return;
      }
      const c = result.client;
      // 保存した形（「T」を大文字に、資本金にカンマ など）を画面にも戻す
      setForm({
        name: c.name,
        business_type: c.business_type ?? "",
        postal_code: c.postal_code ?? "",
        address: c.address ?? "",
        telephone: c.telephone ?? "",
        email: c.email ?? "",
        invoice_registration_number: c.invoice_registration_number ?? "",
        capital_amount: c.capital_amount == null ? "" : Number(c.capital_amount).toLocaleString(),
      });
      setMessage("保存しました。会社名を変えた場合は、画面を読み込み直すと上のメニューにも反映されます。");
    } catch (e) {
      setErrors([e instanceof Error ? e.message : "保存に失敗しました"]);
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-[17px] text-foreground">
        <Loader2 className="size-5 animate-spin" />
        読み込み中...
      </div>
    );
  }

  const field = (key: keyof ClientProfileInput, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div>
      <label htmlFor={`basic-${key}`} className="block text-[15px] font-medium text-foreground mb-1">
        {label}
      </label>
      <input id={`basic-${key}`} className={inputCls} value={form[key]} onChange={(e) => set(key, e.target.value)} {...props} />
    </div>
  );

  return (
    <Card>
      {/* Enter で次の欄へ、最後の欄からは保存ボタンへ（仕訳入力と同じ操作感） */}
      <CardContent className="py-5 space-y-4 max-w-2xl" onKeyDown={handleFormNav}>
        <div className="flex items-center gap-2">
          <Building2 className="size-5 text-primary" />
          <h2 className="text-lg font-bold">基本情報</h2>
        </div>

        <p className="text-[17px] text-foreground">
          請求書の発行元、決算書の表紙、e-Tax のファイルに載る情報です。
          {!isIndividual && "資本金は交際費の上限や法人税の税率の判定にも使います。"}
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {field("name", isIndividual ? "屋号・氏名" : "会社名")}
          {field("business_type", "業種（例: 雑貨の卸売業）")}
          {field("postal_code", "郵便番号", { placeholder: "100-0001", inputMode: "numeric" })}
          {field("telephone", "電話番号", { placeholder: "03-0000-0000", inputMode: "tel" })}
          <div className="sm:col-span-2">{field("address", "住所")}</div>
          {field("email", "メールアドレス", { type: "email", inputMode: "email" })}
          {field("invoice_registration_number", "インボイス登録番号", { placeholder: "T1234567890123" })}
          {!isIndividual && field("capital_amount", "資本金（円）", { placeholder: "10,000,000", inputMode: "numeric" })}
        </div>

        <p className="text-[15px] text-foreground/80">
          インボイス登録番号は「T」と数字13桁です。全角やハイフン入りで入れても、保存するときにそろえます。
          {!isIndividual && "資本金を空欄にすると「未登録」になり、中小法人として扱います。"}
          決算月・消費税・代表者名などは、それぞれのタブで設定します。
        </p>

        {errors.length > 0 && (
          <ul className="text-[17px] text-destructive space-y-1">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
        {message && <p className="text-[17px] text-primary">{message}</p>}

        <Button data-form-submit onClick={handleSave} disabled={saving}>
          {saving && <Loader2 className="size-4 animate-spin" />}
          保存
        </Button>
      </CardContent>
    </Card>
  );
}
