/**
 * Raqto AI（受発注）の請求書・受注・発注から作る仕訳の明細。純粋関数（actions/raqto-sync.ts で使う）。
 * Raqto AI 側から送る連携（Raqto AI の frontend/src/lib/kaikei/sync.ts）と同じ組み立て方にそろえている。
 *
 *   - 売上高・仕入高の行は税率ごとに分ける。明細が無いときは帳票合計を10%の1行にする
 *   - 値引き・返金（マイナスの金額）は、逆の側に正の数で立てる。
 *     売上の値引き・返金＝売上高の借方、返金の請求書＝売掛金の貸方（仕入はその逆）。
 *     消費税の集計は、売上の科目の借方を「対価の返還」、仕入の科目の貸方を「仕入返還」として数える（lib/tax-summary-table.ts）。
 *     仕訳の決まり（借方・貸方は0以上で、どちらか一方だけ。actions/journals.ts）にも合う
 *   - 0円の行は作らない。合計0円で何も残らないときは空の配列（仕訳を作らない）
 */

export type RaqtoAmountItem = { tax_rate: number; subtotal: number; tax_amount: number };

export type RaqtoJournalLine = {
  account_id: string;
  debit_amount: number;
  credit_amount: number;
  tax_category?: string;
  tax_rate?: number;
  sort_order: number;
};

/** 税区分コード（tax_categories.code）。売上/仕入 × 税率（Raqto AI は 10・8・0 の百分率）で決める */
export function raqtoTaxCategory(kind: "sales" | "purchase", rate: number): { code: string; rate: number } {
  const prefix = kind === "sales" ? "sales" : "purchase";
  if (rate === 8) return { code: `${prefix}_08_reduced`, rate: 0.08 };
  if (rate === 0) return { code: `${prefix}_exempt`, rate: 0 };
  return { code: `${prefix}_10`, rate: 0.1 };
}

/**
 * 明細を税率ごとの税込額にまとめる。値引き・返金で合計がマイナスになった税率も、その税率の行として残す
 * （マイナスを別の税率に混ぜない）。明細が無い・どの税率も0円なら、帳票合計を10%の1行にする。
 * 明細の合計が帳票合計と違う（PDF取込で原本の合計を優先した・端数の違い等）ときは、
 * 差額を金額（絶対値）の最も大きい税率に寄せて帳票合計に合わせる（8%だけの請求書を10%にしない）。
 * 寄せた結果、その行の向き（プラス・マイナス）が変わる・0になるほどの差なら、帳票合計1行にまとめる。
 */
export function raqtoAmountsByRate(items: RaqtoAmountItem[], total: number): Array<{ rate: number; amount: number }> {
  const groups = new Map<number, number>();
  for (const item of items) {
    const rate = Number(item.tax_rate);
    groups.set(rate, (groups.get(rate) ?? 0) + Number(item.subtotal) + Number(item.tax_amount));
  }
  const rows = [...groups.entries()]
    .filter(([, amount]) => amount !== 0)
    .sort((a, b) => b[0] - a[0])
    .map(([rate, amount]) => ({ rate, amount }));
  if (rows.length === 0) return [{ rate: 10, amount: total }];
  const diff = total - rows.reduce((acc, r) => acc + r.amount, 0);
  if (diff !== 0) {
    const largest = rows.reduce((a, b) => (Math.abs(b.amount) > Math.abs(a.amount) ? b : a));
    const before = largest.amount;
    largest.amount += diff;
    if (Math.sign(largest.amount) !== Math.sign(before)) return [{ rate: largest.rate, amount: total }];
  }
  return rows;
}

/** 仕訳の1行の借方・貸方。金額がプラスならいつもの側（normal）、マイナスなら逆の側に絶対値で立てる */
export function journalSide(amount: number, normal: "debit" | "credit"): { debit_amount: number; credit_amount: number } {
  const value = Math.abs(amount);
  const onDebit = (normal === "debit") === amount >= 0;
  return onDebit ? { debit_amount: value, credit_amount: 0 } : { debit_amount: 0, credit_amount: value };
}

/**
 * 売上（売掛金 / 売上高）または仕入（仕入高 / 買掛金）の仕訳明細。
 * 売上高・仕入高の行は税率ごとに分ける。0円の行は入れない（何も残らなければ空の配列）。
 */
export function raqtoJournalLines(
  kind: "sales" | "purchase",
  accounts: { taxed: string; counter: string },
  total: number,
  items: RaqtoAmountItem[]
): RaqtoJournalLine[] {
  const taxedLines = raqtoAmountsByRate(items, total).map(({ rate, amount }) => {
    const tax = raqtoTaxCategory(kind, rate);
    return {
      account_id: accounts.taxed,
      ...journalSide(amount, kind === "sales" ? "credit" : "debit"),
      tax_category: tax.code,
      tax_rate: tax.rate,
    };
  });
  const counterLine = { account_id: accounts.counter, ...journalSide(total, kind === "sales" ? "debit" : "credit") };
  // 売上は 売掛金 → 売上高、仕入は 仕入高 → 買掛金 の順（今までと同じ並び）
  const lines = kind === "sales" ? [counterLine, ...taxedLines] : [...taxedLines, counterLine];
  return lines
    .filter((line) => line.debit_amount !== 0 || line.credit_amount !== 0)
    .map((line, i) => ({ ...line, sort_order: i }));
}
