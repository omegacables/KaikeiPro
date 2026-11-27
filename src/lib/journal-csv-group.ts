/**
 * 他の会計ソフトから書き出した仕訳の表を、1本ずつの仕訳（伝票）にまとめる。
 *
 * freee・弥生・マネーフォワードなどの書き出しは、1本の仕訳が何行にもまたがるのがふつう。
 *   伝票番号 101: 研修費 20,000 ／ 現金 22,000
 *   伝票番号 101: 仮払消費税 2,000 ／ （空）
 * AIには「1行の中身（借方・貸方・税区分・伝票番号）」だけを読ませ、まとめるのはここで決まりどおりに行う。
 *   - 伝票番号がある行: 同じ伝票番号・同じ日付の行を1本にまとめる（離れた行でもまとめる）
 *   - 伝票番号が無い行: 直前の仕訳がまだ貸借の合っていない途中なら、その続きとみなす（日付が空か同じとき）。
 *     合っていれば、新しい仕訳を始める
 */

export type CsvSide = { accountCode: string; amount: number; taxCategory: string | null };

/** 表の1行をAIが読んだ結果 */
export type CsvRowEntry = {
  rowIdx: number;
  voucher: string | null;
  date: string;
  description: string;
  confidence: number;
  debit: CsvSide | null;
  credit: CsvSide | null;
};

export type CsvLine = { accountCode: string; debit: number; credit: number; taxCategory: string | null };

/** まとめた1本の仕訳 */
export type CsvVoucher = {
  /** 表の中で、この仕訳を作った行（0始まり） */
  rowIdxs: number[];
  voucher: string | null;
  date: string;
  description: string;
  /** 行ごとの読み取りの確かさのうち、いちばん低いもの */
  confidence: number;
  lines: CsvLine[];
};

export function voucherTotals(v: Pick<CsvVoucher, "lines">): { debit: number; credit: number; balanced: boolean } {
  const debit = v.lines.reduce((s, l) => s + l.debit, 0);
  const credit = v.lines.reduce((s, l) => s + l.credit, 0);
  return { debit, credit, balanced: debit > 0 && debit === credit };
}

function toLines(r: CsvRowEntry): CsvLine[] {
  const out: CsvLine[] = [];
  const amt = (n: number) => Math.round(Number(n) || 0);
  if (r.debit && r.debit.accountCode.trim() && amt(r.debit.amount) > 0) {
    out.push({ accountCode: r.debit.accountCode.trim(), debit: amt(r.debit.amount), credit: 0, taxCategory: r.debit.taxCategory || null });
  }
  if (r.credit && r.credit.accountCode.trim() && amt(r.credit.amount) > 0) {
    out.push({ accountCode: r.credit.accountCode.trim(), debit: 0, credit: amt(r.credit.amount), taxCategory: r.credit.taxCategory || null });
  }
  return out;
}

export function groupCsvRows(rows: CsvRowEntry[]): CsvVoucher[] {
  const groups: CsvVoucher[] = [];
  const byVoucher = new Map<string, CsvVoucher>();
  let last: CsvVoucher | null = null;

  for (const r of [...rows].sort((a, b) => a.rowIdx - b.rowIdx)) {
    const voucher = r.voucher?.trim() || null;
    const date = r.date?.trim() ?? "";
    let g: CsvVoucher | undefined;

    if (voucher) {
      g = byVoucher.get(`${voucher}|${date}`) ?? (date === "" ? [...byVoucher.entries()].find(([k]) => k.startsWith(`${voucher}|`))?.[1] : undefined);
    } else if (last && !last.voucher && (date === "" || date === last.date) && !voucherTotals(last).balanced) {
      g = last;
    }

    if (!g) {
      g = { rowIdxs: [], voucher, date, description: "", confidence: 1, lines: [] };
      groups.push(g);
      if (voucher) byVoucher.set(`${voucher}|${date}`, g);
    }
    g.rowIdxs.push(r.rowIdx);
    if (!g.date && date) g.date = date;
    if (!g.description && r.description?.trim()) g.description = r.description.trim();
    g.confidence = Math.min(g.confidence, Number.isFinite(r.confidence) ? r.confidence : 0.5);
    g.lines.push(...toLines(r));
    last = g;
  }
  return groups;
}
