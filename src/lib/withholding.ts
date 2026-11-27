/**
 * 報酬・料金の源泉徴収税額（所得税法204条1項1号・2号、復興特別所得税を含む）。
 * 士業・デザイナー・講師・原稿料など、個人に払う報酬が対象（法人への支払いは対象外）。
 *   1回の支払額が100万円以下 … 支払額 × 10.21%
 *   100万円を超える部分       … (支払額 − 100万円) × 20.42% ＋ 102,100円
 * 1円未満は切り捨て。請求書で消費税の額がはっきり分かれていれば、税抜の額で計算してよい。
 * 小数の誤差で1円ずれないよう、整数で計算する。
 */
export function withholdingOnFee(amount: number): number {
  const a = Math.floor(Number(amount) || 0);
  if (a <= 0) return 0;
  if (a <= 1_000_000) return Math.floor((a * 1021) / 10000);
  return 102_100 + Math.floor(((a - 1_000_000) * 2042) / 10000);
}

/** 源泉徴収の対象になりやすい報酬の科目 */
export const FEE_ACCOUNT = /支払報酬|報酬|外注費|講師|原稿料|デザイン料|謝礼/;
/** 源泉徴収税を預かる科目。「預り金（源泉所得税）」があればそれを、無ければ「預り金」を使う */
export function pickWithholdingAccount<T extends { name: string }>(accounts: T[]): T | undefined {
  return accounts.find((a) => /^預り金[（(]源泉/.test(a.name)) ?? accounts.find((a) => a.name === "預り金");
}

/**
 * 「預り金として差し引く」を押したときの、支払う行（普通預金・現金など）の金額を決める。
 *
 * 支払う行は「借方合計 − ほかの貸方の行 − 源泉税」にそろえる。こうすると
 *   - 支払う行が空のまま        … 差し引き後の額（例: 29,937）が入る
 *   - 税込の全額（33,000）を入力済み … 29,937 に直る
 *   - 差し引き後の額を入力済み     … そのまま（二重に引かない）
 * のどれでも同じ結果になり、利用者が自分で計算しなくてよい。
 * 支払う行は、科目が入っている最初の貸方の行。結果が0円以下なら null（借方がまだ足りない）。
 */
export function planWithholdingDeduction(
  debitTotal: number,
  credits: { hasAccount: boolean; amount: number }[],
  tax: number,
): { index: number; amount: number } | null {
  const index = credits.findIndex((c) => c.hasAccount);
  if (index < 0 || tax <= 0) return null;
  const others = credits.reduce((s, c, i) => (i === index ? s : s + (c.amount || 0)), 0);
  const amount = debitTotal - others - tax;
  return amount > 0 ? { index, amount } : null;
}

/**
 * 書類の合計と、仕訳の借方合計が合っているか（1円未満の差は同じとみなす）。
 * 源泉徴収のある請求書は「差引ご請求額 ＋ 源泉税 ＝ 借方合計」になるので、その形も合っているとみなす。
 * 書類の合計が読めていなければ比べようがないので true。
 */
export function amountsMatchDocument(debitTotal: number, docTotal: number | null | undefined, withholding?: number | null): boolean {
  if (docTotal == null) return true;
  const near = (x: number) => Math.abs(debitTotal - x) < 1;
  return near(docTotal) || (withholding != null && withholding > 0 && near(docTotal + withholding));
}

type SuggestedLine = { account_name: string; debit_amount: number; credit_amount: number; tax_category?: string; tax_rate?: number };

/**
 * 請求書に源泉徴収税額が書いてあるのに、AIの仕訳に預り金の行が無いとき、差し引いた形に直す。
 * 書類に書いてある事実なので、利用者に「差し引きますか？」とは聞かない。
 *   - 預り金の行（貸方・源泉税）を足す
 *   - 支払う行（貸方の最初の行）を「借方合計 − ほかの貸方 − 源泉税」にする（planWithholdingDeduction）
 * 借方合計が書類の合計とも「書類の合計＋源泉税」とも合わないとき（読み間違いの疑い）は直さず null。
 * 預り金の行がすでにある・源泉税が0のときも null。
 */
export function addMissingWithholding<L extends SuggestedLine>(
  lines: L[],
  tax: number,
  docTotal: number | null | undefined,
  accountName: string,
): L[] | null {
  if (!(tax > 0) || lines.some((l) => /^預り金/.test(l.account_name) && l.credit_amount > 0)) return null;
  const debitTotal = lines.reduce((s, l) => s + (l.debit_amount || 0), 0);
  if (docTotal == null || !amountsMatchDocument(debitTotal, docTotal, tax)) return null;
  const creditIdx = lines.map((l, i) => (l.credit_amount > 0 ? i : -1)).filter((i) => i >= 0);
  const plan = planWithholdingDeduction(debitTotal, creditIdx.map((i) => ({ hasAccount: true, amount: lines[i].credit_amount })), tax);
  if (!plan) return null;
  const pay = creditIdx[plan.index];
  const fixed = lines.map((l, i) => (i === pay ? { ...l, credit_amount: plan.amount } : l));
  const wh = { ...lines[pay], account_name: accountName, debit_amount: 0, credit_amount: tax, tax_category: undefined, tax_rate: undefined };
  return [...fixed.slice(0, pay + 1), wh as L, ...fixed.slice(pay + 1)];
}
