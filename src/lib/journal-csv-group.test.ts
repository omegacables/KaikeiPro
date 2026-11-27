import { describe, it, expect } from "vitest";
import { groupCsvRows, voucherTotals, type CsvRowEntry } from "./journal-csv-group";

const row = (p: Partial<CsvRowEntry> & { rowIdx: number }): CsvRowEntry => ({
  voucher: null, date: "2026-03-10", description: "", confidence: 0.9, debit: null, credit: null, ...p,
});
const side = (accountCode: string, amount: number, taxCategory: string | null = null) => ({ accountCode, amount, taxCategory });

describe("groupCsvRows", () => {
  it("同じ伝票番号の行を1本の仕訳にまとめる（T2: 研修費＋仮払消費税／現金）", () => {
    const g = groupCsvRows([
      row({ rowIdx: 0, voucher: "101", description: "接客研修 受講料", debit: side("5460", 20000, "purchase_10"), credit: side("1100", 22000) }),
      row({ rowIdx: 1, voucher: "101", description: "接客研修 受講料", debit: side("1700", 2000) }),
      row({ rowIdx: 2, voucher: "102", date: "2026-03-28", description: "テスト商工会 年会費", debit: side("5450", 10000, "purchase_out_of_scope"), credit: side("1100", 10000) }),
    ]);
    expect(g).toHaveLength(2);
    expect(g[0].rowIdxs).toEqual([0, 1]);
    expect(g[0].lines).toEqual([
      { accountCode: "5460", debit: 20000, credit: 0, taxCategory: "purchase_10" },
      { accountCode: "1100", debit: 0, credit: 22000, taxCategory: null },
      { accountCode: "1700", debit: 2000, credit: 0, taxCategory: null },
    ]);
    expect(voucherTotals(g[0])).toEqual({ debit: 22000, credit: 22000, balanced: true });
    expect(g[1]).toMatchObject({ date: "2026-03-28", description: "テスト商工会 年会費", rowIdxs: [2] });
  });

  it("伝票番号が離れた行にあってもまとめる", () => {
    const g = groupCsvRows([
      row({ rowIdx: 0, voucher: "1", debit: side("5320", 1000), credit: side("1100", 1100) }),
      row({ rowIdx: 1, voucher: "2", debit: side("5310", 500), credit: side("1100", 500) }),
      row({ rowIdx: 2, voucher: "1", debit: side("1700", 100) }),
    ]);
    expect(g.map((v) => v.rowIdxs)).toEqual([[0, 2], [1]]);
    expect(g.every((v) => voucherTotals(v).balanced)).toBe(true);
  });

  it("伝票番号が無い表: 貸借が合うまでの続きの行を1本にし、合ったら次の仕訳にする", () => {
    const g = groupCsvRows([
      row({ rowIdx: 0, debit: side("5320", 1000), credit: side("1100", 1100) }),
      row({ rowIdx: 1, date: "", debit: side("1700", 100) }),
      row({ rowIdx: 2, debit: side("5310", 500), credit: side("1100", 500) }),
    ]);
    expect(g.map((v) => v.rowIdxs)).toEqual([[0, 1], [2]]);
  });

  it("伝票番号が無く、どの行も1行で合っていれば1行ずつの仕訳（これまでの形）", () => {
    const g = groupCsvRows([
      row({ rowIdx: 0, debit: side("5320", 1000), credit: side("1100", 1000) }),
      row({ rowIdx: 1, debit: side("5310", 500), credit: side("1100", 500) }),
    ]);
    expect(g).toHaveLength(2);
  });

  it("合わない仕訳はそのまま返す（登録前に知らせる）。確かさはいちばん低い行の値", () => {
    const g = groupCsvRows([
      row({ rowIdx: 0, voucher: "9", confidence: 0.9, debit: side("5320", 1000), credit: side("1100", 1100) }),
      row({ rowIdx: 1, voucher: "9", confidence: 0.4, description: "あとの摘要" }),
    ]);
    expect(voucherTotals(g[0]).balanced).toBe(false);
    expect(g[0].confidence).toBe(0.4);
    expect(g[0].description).toBe("あとの摘要");
  });
});
