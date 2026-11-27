/**
 * 仕訳帳のCSVを「明細を1行ずつ」の形で書き出す（他の会計ソフトへ取り込む用）。
 *
 * 画面どおりのCSVは1件1行で、複合仕訳の科目を「長期借入金・支払利息」のようにつないでいる。
 * それでは他のソフトで取り込めないので、伝票番号ごとに借方・貸方の明細を1行ずつ出す。
 * 同じ伝票番号の行が1本の仕訳になる（一般的な会計ソフトの取込形式）。
 */

import { taxCategoryInfo } from "@/lib/tax-category";

type Line = {
  debitAccount: string;
  debitCode: string;
  debitAmount: number;
  creditAccount: string;
  creditCode: string;
  creditAmount: number;
  debitTax: string | null;
  creditTax: string | null;
};

type Entry = { date: string; id: string; description: string; lines: Line[] };

export const JOURNAL_LINE_CSV_HEADERS = [
  "伝票番号",
  "日付",
  "借方科目コード",
  "借方科目",
  "借方税区分",
  "借方金額",
  "貸方科目コード",
  "貸方科目",
  "貸方税区分",
  "貸方金額",
  "摘要",
];

const taxName = (code: string | null) => (code ? taxCategoryInfo(code)?.name ?? code : "");

export function journalLineCsvRows(entries: Entry[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const e of entries) {
    for (const l of e.lines) {
      if (!l.debitAmount && !l.creditAmount) continue;
      rows.push([
        e.id,
        e.date,
        l.debitAmount ? l.debitCode : "",
        l.debitAmount ? l.debitAccount : "",
        l.debitAmount ? taxName(l.debitTax) : "",
        l.debitAmount || "",
        l.creditAmount ? l.creditCode : "",
        l.creditAmount ? l.creditAccount : "",
        l.creditAmount ? taxName(l.creditTax) : "",
        l.creditAmount || "",
        e.description,
      ]);
    }
  }
  return rows;
}
