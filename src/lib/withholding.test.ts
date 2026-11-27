import { describe, it, expect } from "vitest";
import { withholdingOnFee, pickWithholdingAccount, planWithholdingDeduction, amountsMatchDocument, addMissingWithholding } from "./withholding";

describe("withholdingOnFee", () => {
  it("100万円以下は10.21%（1円未満切り捨て）", () => {
    expect(withholdingOnFee(100_000)).toBe(10_210);
    expect(withholdingOnFee(55_555)).toBe(5_672); // 5,672.1655
    expect(withholdingOnFee(1_000_000)).toBe(102_100);
  });
  it("100万円を超える部分は20.42%", () => {
    expect(withholdingOnFee(1_500_000)).toBe(204_200); // 102,100 + 102,100
    expect(withholdingOnFee(1_000_001)).toBe(102_100); // 0.2042 は切り捨て
  });
  it("0や負の数は0", () => {
    expect(withholdingOnFee(0)).toBe(0);
    expect(withholdingOnFee(-5)).toBe(0);
  });
});

describe("pickWithholdingAccount", () => {
  it("預り金（源泉所得税）を先に使う", () => {
    expect(pickWithholdingAccount([{ name: "預り金" }, { name: "預り金（源泉所得税）" }])?.name).toBe("預り金（源泉所得税）");
    expect(pickWithholdingAccount([{ name: "預り金" }, { name: "預り金（住民税）" }])?.name).toBe("預り金");
    expect(pickWithholdingAccount([{ name: "未払金" }])).toBeUndefined();
  });
});

describe("planWithholdingDeduction", () => {
  // 借方: 支払報酬 30,000 ＋ 仮払消費税 3,000、源泉税 3,063
  const tax = 3_063;
  it("支払う行が空なら、差し引き後の額を入れる", () => {
    expect(planWithholdingDeduction(33_000, [{ hasAccount: true, amount: 0 }], tax)).toEqual({ index: 0, amount: 29_937 });
  });
  it("税込の全額が入っていても、差し引き後の額に直す", () => {
    expect(planWithholdingDeduction(33_000, [{ hasAccount: true, amount: 33_000 }], tax)).toEqual({ index: 0, amount: 29_937 });
  });
  it("差し引き後の額が入っていれば、二重に引かない", () => {
    expect(planWithholdingDeduction(33_000, [{ hasAccount: true, amount: 29_937 }], tax)).toEqual({ index: 0, amount: 29_937 });
  });
  it("ほかの貸方の行（振込手数料の相殺など）の分も引いて合わせる", () => {
    expect(
      planWithholdingDeduction(33_000, [{ hasAccount: true, amount: 0 }, { hasAccount: true, amount: 660 }], tax),
    ).toEqual({ index: 0, amount: 29_277 });
  });
  it("科目の入った貸方の行が無い・借方が足りないときは null", () => {
    expect(planWithholdingDeduction(33_000, [{ hasAccount: false, amount: 0 }], tax)).toBeNull();
    expect(planWithholdingDeduction(3_000, [{ hasAccount: true, amount: 0 }], tax)).toBeNull();
  });
});

describe("amountsMatchDocument", () => {
  it("借方合計が書類の合計と同じなら合っている", () => {
    expect(amountsMatchDocument(1_100_000, 1_100_000)).toBe(true);
  });
  it("源泉徴収のある請求書は、差引請求額＋源泉税で合っている（P2: 99,790＋10,210＝110,000）", () => {
    expect(amountsMatchDocument(110_000, 99_790, 10_210)).toBe(true);
    expect(amountsMatchDocument(110_000, 99_790)).toBe(false);
  });
  it("合わないとき・読めていないとき", () => {
    expect(amountsMatchDocument(120_000, 99_790, 10_210)).toBe(false);
    expect(amountsMatchDocument(120_000, null)).toBe(true);
  });
});

describe("addMissingWithholding", () => {
  const ai = [
    { account_name: "広告宣伝費", debit_amount: 100_000, credit_amount: 0, tax_category: "purchase_10", tax_rate: 0.1 },
    { account_name: "仮払消費税", debit_amount: 10_000, credit_amount: 0 },
    { account_name: "未払金", debit_amount: 0, credit_amount: 110_000 },
  ];
  it("預り金の行を足し、支払う行を差し引き後の額にする", () => {
    const r = addMissingWithholding(ai, 10_210, 99_790, "預り金（源泉所得税）")!;
    expect(r.map((l) => [l.account_name, l.debit_amount, l.credit_amount])).toEqual([
      ["広告宣伝費", 100_000, 0],
      ["仮払消費税", 10_000, 0],
      ["未払金", 0, 99_790],
      ["預り金（源泉所得税）", 0, 10_210],
    ]);
    expect(r[3].tax_category).toBeUndefined();
  });
  it("書類の合計を税込の総額（110,000）で読んでいても同じ結果", () => {
    expect(addMissingWithholding(ai, 10_210, 110_000, "預り金")?.[2].credit_amount).toBe(99_790);
  });
  it("預り金の行がすでにあれば直さない", () => {
    const done = [ai[0], ai[1], { account_name: "未払金", debit_amount: 0, credit_amount: 99_790 }, { account_name: "預り金（源泉所得税）", debit_amount: 0, credit_amount: 10_210 }];
    expect(addMissingWithholding(done, 10_210, 99_790, "預り金（源泉所得税）")).toBeNull();
  });
  it("借方合計が書類と合わない（読み間違いの疑い）・源泉税が無いときは直さない", () => {
    expect(addMissingWithholding(ai, 10_210, 50_000, "預り金")).toBeNull();
    expect(addMissingWithholding(ai, 0, 99_790, "預り金")).toBeNull();
  });
});
