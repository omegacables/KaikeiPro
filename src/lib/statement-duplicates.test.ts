import { describe, expect, it } from "vitest";
import { findStatementDuplicates, type EntryForDuplicate } from "./statement-duplicates";

const line = (accountCode: string, accountName: string, debit: number, credit: number) => ({ accountCode, accountName, debit, credit, taxCategory: null, subAccount: null });
const entry = (id: string, source: string, date: string, description: string, lines: EntryForDuplicate["lines"]): EntryForDuplicate => ({ id, source, date, description, lines });

const rent = (id: string, source: string, date = "2026-11-27", credit = line("1120", "普通預金", 0, 198_000)) =>
  entry(id, source, date, source === "recurring" ? "事務所家賃" : "ヤチン サンプルフドウサン", [line("5400", "地代家賃", 180_000, 0), line("1700", "仮払消費税", 18_000, 0), credit]);
const pay = (id: string, net: number) =>
  entry(id, "manual", "2026-11-25", `給与 ${id}`, [line("5200", "給料手当", net + 50_000, 0), line("2400", "預り金", 0, 50_000), line("1120", "普通預金", 0, net)]);
const bankPay = entry("b", "bank", "2026-11-25", "キユウヨ フリコミ 3メイ", [line("5200", "給料手当", 710_000, 0), line("1120", "普通預金", 0, 710_000)]);

describe("findStatementDuplicates", () => {
  it("通帳から作った家賃と、あとから作った定期仕訳の家賃を見つける", () => {
    expect(findStatementDuplicates([rent("b", "bank"), rent("r", "recurring")], new Set(["r"]))).toEqual([
      { entryId: "b", date: "2026-11-27", description: "ヤチン サンプルフドウサン", amount: 198_000, sameAs: "事務所家賃" },
    ]);
  });
  it("日付が違えば知らせない", () => {
    expect(findStatementDuplicates([rent("b", "bank", "2026-11-30"), rent("r", "recurring")], new Set(["r"]))).toEqual([]);
  });
  it("手入力の仕訳は、明細の仕訳ではないので数えない", () => {
    expect(findStatementDuplicates([rent("m", "manual"), rent("r", "recurring")], new Set(["r"]))).toEqual([]);
  });
  it("通帳が全員分の1行でも、1人1本の給与の合計が同じなら見つける", () => {
    const r = findStatementDuplicates([bankPay, pay("a", 230_000), pay("c", 240_000), pay("d", 240_000)], new Set(["a", "c", "d"]));
    expect(r).toHaveLength(1);
    expect(r[0].sameAs).toContain("ほか2件");
  });
  it("給与がまだ全員分そろっていなければ知らせない", () => {
    expect(findStatementDuplicates([bankPay, pay("a", 230_000)], new Set(["a"]))).toEqual([]);
  });
  it("カードの利用と、未払金で作った定期仕訳を見つける。普通預金の定期仕訳とは重ねない", () => {
    const card = rent("k", "card", "2026-11-27", line("2300", "未払金", 0, 198_000));
    expect(findStatementDuplicates([card, rent("r", "recurring", "2026-11-27", line("2300", "未払金", 0, 198_000))], new Set(["r"]))).toHaveLength(1);
    expect(findStatementDuplicates([card, rent("r", "recurring")], new Set(["r"]))).toEqual([]);
  });
  it("カードの月次引き落としの仕訳（source が card）は、明細の利用と数えない", () => {
    const payment = entry("p", "card", "2026-11-27", "引き落とし", [line("2300", "未払金", 198_000, 0), line("1120", "普通預金", 0, 198_000)]);
    expect(findStatementDuplicates([payment, rent("r", "recurring")], new Set(["r"]))).toEqual([]);
  });
});
