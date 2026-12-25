"use client";

import { useState, useEffect, useCallback, use, useMemo } from "react";
import { Scale, Loader2, Save, AlertTriangle, Info } from "lucide-react";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { AmountInput } from "@/components/ui/amount-input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  getOpeningBalances,
  getOpeningBalanceState,
  saveOpeningBalances,
  type OpeningBalanceRow,
  type BsCategory,
} from "@/actions/opening-balances";
import { useFiscalPeriods } from "@/lib/use-fiscal-periods";
import { formatCurrency } from "@/lib/utils";

const num = (s: string) => Math.round(Number(s) || 0);

/**
 * 部の中で差し引く科目（資産の部の貸倒引当金・減価償却累計額、純資産の部の自己株式）。
 * 残高は反対側（資産なのに貸方）になる。画面ではマイナス記号を使わず、正の数で入れてもらい「控除」と示す
 */
const isContra = (r: { category: BsCategory; name: string }) =>
  (r.category === "asset" && /引当金|累計額/.test(r.name)) || (r.category === "equity" && /自己株式/.test(r.name));

const inputCls =
  "w-full px-3 py-2 rounded-lg border border-border bg-background text-sm text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-primary/40";

const categoryLabel: Record<BsCategory, string> = {
  asset: "資産",
  liability: "負債",
  equity: "純資産",
};
const categoryOrder: BsCategory[] = ["asset", "liability", "equity"];

export default function OpeningBalancesPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  // 期の選択肢（翌期から過去5期。決算月を変えた年の変則期間は記録どおり）。値は期首日
  const { options, current } = useFiscalPeriods(id, { past: 5, future: 1 });
  const [periodKey, setPeriodKey] = useState("");
  const [rows, setRows] = useState<OpeningBalanceRow[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // 前の年度の仕訳から自動で繰り越されている年度（表示だけ。保存すると二重になる）
  const [carried, setCarried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const selected = options.find((o) => o.key === periodKey) ?? current;
  const fiscalYearStart = selected?.startDate ?? "";

  const fetchData = useCallback(async () => {
    if (!fiscalYearStart) return;
    setLoading(true);
    setSuccess(null);
    try {
      const [data, state] = await Promise.all([getOpeningBalances(id, fiscalYearStart), getOpeningBalanceState(id, fiscalYearStart)]);
      setCarried(state.carried);
      setRows(data);
      const v: Record<string, string> = {};
      for (const r of data) {
        // 差し引く科目は正の数で見せる（保存のときに反対側に戻す）
        const shown = isContra(r) ? -r.balance : r.balance;
        v[r.account_id] = shown !== 0 ? String(shown) : "";
      }
      setValues(v);
    } catch (e) {
      setError(e instanceof Error ? e.message : "読み込みに失敗しました");
    } finally {
      setLoading(false);
    }
  }, [id, fiscalYearStart]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // 借方・貸方合計
  const { debitTotal, creditTotal } = useMemo(() => {
    let d = 0;
    let c = 0;
    for (const r of rows) {
      const v = (isContra(r) ? -1 : 1) * num(values[r.account_id] ?? "");
      if (v === 0) continue;
      if (r.category === "asset") {
        if (v >= 0) d += v;
        else c += -v;
      } else {
        if (v >= 0) c += v;
        else d += -v;
      }
    }
    return { debitTotal: d, creditTotal: c };
  }, [rows, values]);

  const diff = debitTotal - creditTotal;
  const balanced = diff === 0;

  async function handleSave() {
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const items = rows.map((r) => ({
        account_id: r.account_id,
        category: r.category,
        balance: (isContra(r) ? -1 : 1) * num(values[r.account_id] ?? ""),
      }));
      await saveOpeningBalances(id, fiscalYearStart, items);
      // 読み込み直しが知らせを消すので、終わってから出す
      await fetchData();
      setSuccess(`${fiscalYearStart} 時点の期首残高を保存しました。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存に失敗しました");
    } finally {
      setSaving(false);
    }
  }




  const grouped = categoryOrder.map((cat) => ({
    cat,
    rows: rows.filter((r) => r.category === cat),
  }));

  return (
    <div className="space-y-6">
      {/* ヘッダー */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Scale className="size-6 text-primary" />
          <h1 className="text-xl font-bold">期首残高設定</h1>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={selected?.key ?? ""}
            onChange={(e) => setPeriodKey(e.target.value)}
            className="px-3 py-2 rounded-lg border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
          >
            {options.map((o) => (
              <option key={o.key} value={o.key}>
                {o.startDate} 〜 {o.endDate} 期{o.short ? "（変則期間）" : ""}
              </option>
            ))}
          </select>
          {!carried && (
            <Button onClick={handleSave} disabled={saving || loading || !balanced}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
              保存
            </Button>
          )}
        </div>
      </div>

      {carried ? (
        <div className="flex items-start gap-2 p-3 rounded-lg bg-primary/5 border border-primary/20 text-sm">
          <Info className="size-4 mt-0.5 shrink-0 text-primary" />
          <span>
            この年度より前の仕訳がこのソフトに入っているので、<span className="font-medium">{fiscalYearStart}</span> の期首の残高は、
            前の年度の仕訳から<span className="font-medium">自動で繰り越されています</span>（前の年度の損益は繰越利益剰余金に入れています）。
            入力も保存も要りません。下の金額は確かめるための表示です。
          </span>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          このソフトで最初の年度は、前の年度の決算書（貸借対照表）の各科目の残高を入力してください。保存すると
          <span className="font-medium text-foreground"> {fiscalYearStart} </span>
          付の「期首残高（前期繰越）」仕訳を作成し、試算表・帳簿の前期繰越に反映されます。
          決算書で「△」や「-」が付いている残高（赤字がたまっている会社の繰越利益剰余金など）は、
          <span className="font-medium text-foreground">-500000</span> のように先頭に「-」か「△」を付けて入力してください。
          「控除」と付いた科目は、記号を付けずに入力します。
        </p>
      )}

      {error && (
        <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-sm text-destructive">
          {error}
        </div>
      )}
      {success && (
        <div className="p-3 rounded-lg bg-green-500/10 border border-green-500/20 text-sm text-success">
          {success}
        </div>
      )}

      {/* 借方・貸方バランス */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardContent className="py-4">
            <p className="text-xs text-muted-foreground">借方合計（資産）</p>
            <p className="text-lg font-bold tabular-nums">{formatCurrency(debitTotal)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="py-4">
            <p className="text-xs text-muted-foreground">貸方合計（負債・純資産）</p>
            <p className="text-lg font-bold tabular-nums">{formatCurrency(creditTotal)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="py-4">
            <p className="text-xs text-muted-foreground">貸借差額</p>
            <p
              className={
                "text-lg font-bold tabular-nums " +
                (balanced ? "text-success" : "text-destructive")
              }
            >
              {balanced ? "一致" : formatCurrency(Math.abs(diff))}
            </p>
          </CardContent>
        </Card>
      </div>

      {!balanced && (
        <div className="flex items-center gap-2 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-sm text-warning">
          <AlertTriangle className="size-4 shrink-0" />
          貸借が一致していません。差額 {formatCurrency(Math.abs(diff))} を利益剰余金等で調整すると保存できます。
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-10 text-muted-foreground">
          <Loader2 className="size-5 animate-spin mr-2" />
          読み込み中...
        </div>
      ) : (
        <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3">
          {grouped.map(({ cat, rows: catRows }) => (
            <Card key={cat}>
              <CardHeader className="flex-row items-center justify-between gap-2">
                <CardTitle className="text-base">{categoryLabel[cat]}</CardTitle>
                <Badge variant={cat === "asset" ? "muted" : "default"}>
                  {cat === "asset" ? "借方" : "貸方"}
                </Badge>
              </CardHeader>
              <CardContent>
                {catRows.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-4">該当科目がありません。</p>
                ) : (
                  <div className="space-y-2">
                    {catRows.map((r) => (
                      // 科目名が金額の欄に押しつぶされないよう、名前の列と金額の列を分ける
                      <div key={r.account_id} className="grid grid-cols-[minmax(0,1fr)_8.5rem] items-center gap-2">
                        <div className="min-w-0">
                          <div className="text-sm leading-tight break-words">
                            {r.name}
                            {isContra(r) && (
                              <span className="ml-1.5 rounded border border-border px-1 py-0.5 text-[11px] font-medium text-foreground/80">控除</span>
                            )}
                          </div>
                          <div className="text-[11px] text-muted-foreground tabular-nums">{r.code}</div>
                        </div>
                        <AmountInput
                          disabled={carried}
                          // 控除の科目は正の数で入れてもらう（マイナスを許すと反対側に入る）
                          allowNegative={!isContra(r)}
                          value={values[r.account_id] ?? ""}
                          onChange={(v) =>
                            setValues((prev) => ({
                              ...prev,
                              [r.account_id]: v,
                            }))
                          }
                          className={inputCls}
                          placeholder="0"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
