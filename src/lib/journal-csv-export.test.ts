import { describe, it, expect } from "vitest";
import { journalLineCsvRows } from "./journal-csv-export";

const line = (o: Partial<Parameters<typeof journalLineCsvRows>[0][number]["lines"][number]>) => ({
  debitAccount: "", debitCode: "", debitAmount: 0, creditAccount: "", creditCode: "", creditAmount: 0, debitTax: null, creditTax: null, ...o,
});

describe("journalLineCsvRows", () => {
  it("複合仕訳を明細ごとに1行ずつ、同じ伝票番号で出す", () => {
    const rows = journalLineCsvRows([
      {
        date: "2026-03-31",
        id: "abc12345",
        description: "ご返済 テスト銀行",
        lines: [
          line({ debitAccount: "長期借入金", debitCode: "2500", debitAmount: 50000, creditAccount: "普通預金", creditCode: "1120", creditAmount: 54083 }),
          line({ debitAccount: "支払利息", debitCode: "7100", debitAmount: 4083 }),
        ],
      },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].slice(0, 4)).toEqual(["abc12345", "2026-03-31", "2500", "長期借入金"]);
    expect(rows[1][3]).toBe("支払利息");
    expect(rows[1][9]).toBe("");
    expect(rows.every((r) => r[0] === "abc12345")).toBe(true);
  });
});
