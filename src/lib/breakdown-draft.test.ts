import { describe, it, expect } from "vitest";
import { draftItemsFromBooks, type SubBalance } from "./breakdown-draft";
import { findItemFormSpec } from "./breakdown-items";
import type { BalanceAccount } from "./breakdown";

const acc = (id: string, name: string, category: BalanceAccount["category"], currentBalance: number): BalanceAccount => ({
  id,
  code: id,
  name,
  category,
  plClassification: null,
  currentBalance,
});
let n = 0;
const newId = () => `id${++n}`;
const sub = (accountId: string, name: string, amount: number, partner = true): SubBalance => ({
  accountId,
  subAccountId: `s-${name}`,
  subAccountName: name,
  partner: partner ? { id: `p-${name}`, name, address: `${name}の住所`, registrationNumber: "T1234567890123" } : null,
  amount,
});

// 株式会社テストの2025年度末
const balances = [
  acc("1120", "普通預金", "asset", 17_181_100),
  acc("1150", "売掛金", "asset", 2_211_000),
  acc("1300", "棚卸資産", "asset", 1_800_000),
  acc("2100", "買掛金", "liability", -1_100_000),
  acc("2300", "未払金", "liability", -119_590),
  acc("2310", "未払費用", "liability", -140_000),
  acc("2400", "預り金", "liability", -190_000),
  acc("5400", "地代家賃", "expense", 2_400_000),
];

describe("draftItemsFromBooks", () => {
  it("③売掛金: 取引先ごとの補助科目の残高と、補助科目のない残りを分けて行にする（合計は科目の残高）", () => {
    const items = draftItemsFromBooks(findItemFormSpec("3")!, balances, [sub("1150", "株式会社みほん百貨", 2_200_000)], newId);
    expect(items.map((i) => [i.name, i.amount, i.partnerId, i.address, i.note])).toEqual([
      ["株式会社みほん百貨", 2_200_000, "p-株式会社みほん百貨", "株式会社みほん百貨の住所", ""],
      ["", 11_000, null, "", "相手先の分からない分"],
    ]);
    expect(items.reduce((s, i) => s + i.amount, 0)).toBe(2_211_000);
    expect(items.every((i) => i.accountId === "1150" && i.section === "main")).toBe(true);
  });

  it("⑨買掛金・未払金・未払費用: 負債は貸方の残高を正の金額にする。補助科目が無ければ科目ごとに1行", () => {
    const items = draftItemsFromBooks(findItemFormSpec("9")!, balances, [sub("2100", "株式会社ダミー工芸", -1_100_000)], newId);
    expect(items.map((i) => [i.accountId, i.name, i.amount])).toEqual([
      ["2100", "株式会社ダミー工芸", 1_100_000],
      ["2300", "", 119_590],
      ["2310", "", 140_000],
    ]);
  });

  it("残高が 0 の補助科目・科目は行にしない。補助科目が残高とちょうど合えば残りの行も無い", () => {
    const items = draftItemsFromBooks(
      findItemFormSpec("3")!,
      balances,
      [sub("1150", "株式会社みほん百貨", 2_211_000), sub("1150", "株式会社サンプル商店", 0)],
      newId
    );
    expect(items.map((i) => i.name)).toEqual(["株式会社みほん百貨"]);
  });

  it("⑤棚卸資産・⑮地代家賃: 補助科目が無い科目は残高（当期の額）の1行", () => {
    expect(draftItemsFromBooks(findItemFormSpec("5")!, balances, [], newId).map((i) => [i.accountId, i.amount])).toEqual([["1300", 1_800_000]]);
    expect(draftItemsFromBooks(findItemFormSpec("15-1")!, balances, [], newId).map((i) => [i.accountId, i.amount])).toEqual([["5400", 2_400_000]]);
  });

  it("①預貯金: 科目名を「種類」欄に入れる（銀行名・支店・口座番号は人が入れる）", () => {
    const [row] = draftItemsFromBooks(findItemFormSpec("1")!, balances, [], newId);
    expect(row.amount).toBe(17_181_100);
    expect(row.details).toEqual({ kind: "普通預金", bank: "", branch: "", account_no: "" });
  });

  it("相手先の名前が取引先マスタに無い補助科目は、補助科目の名前を使う", () => {
    const [row] = draftItemsFromBooks(findItemFormSpec("10-1")!, balances, [sub("2400", "従業員 預り分", -190_000, false)], newId);
    expect([row.name, row.partnerId, row.amount]).toEqual(["従業員 預り分", null, 190_000]);
  });
});
